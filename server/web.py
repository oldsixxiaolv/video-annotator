"""Threaded local HTTP Range server with Host/Origin/Fetch-Site checks and unguessable sessions."""

from __future__ import annotations

import argparse
import http.server
import json
import mimetypes
import re
import secrets
import socketserver
import sys
import threading
import urllib.parse
from dataclasses import dataclass
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.exporter import render_markdown, render_srt
from core.probe import VideoMetadata, probe_video
from core.registry import resolve_data_dir
from core.store import AnnotationStore, CorruptAnnotationsError
from core.waveform import extract_waveform_peaks

WEB_DIR = Path(__file__).resolve().parent.parent / "web"
RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
SESSION_ID_RE = r"[a-f0-9]{16,64}"
MAX_VIDEO_RANGE_CHUNK = 4 * 1024 * 1024  # 4 MiB bounded HTTP 206 chunk prevents HTTP/1.1 socket starvation


def build_content_disposition(filename: str) -> str:
    """Build a safe RFC 5987 Content-Disposition header immune to header injection & Unicode loss."""
    clean = re.sub(r"[\r\n\"\\]+", "_", filename).strip() or "annotations"
    ascii_fallback = re.sub(r"[^\x20-\x7e]+", "_", clean).strip("_")
    if not ascii_fallback or ascii_fallback.startswith("."):
        ext = Path(clean).suffix
        ascii_fallback = f"annotations{ext}"
    encoded = urllib.parse.quote(clean, safe="")
    return f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{encoded}'


@dataclass
class VideoSession:
    session_id: str
    meta: VideoMetadata
    store: AnnotationStore


class SessionRegistry:
    """Thread-safe whitelist registry mapping unguessable session tokens to local videos."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._sessions: dict[str, VideoSession] = {}
        self._path_to_sid: dict[str, str] = {}
        self._latest_id: str | None = None

    def register(
        self,
        video_path: str | Path,
        session_id: str | None = None,
        meta: VideoMetadata | None = None,
    ) -> VideoSession:
        raw_p = Path(video_path).expanduser()
        if raw_p.is_symlink():
            raise ValueError(f"Refusing to register symbolic link as video session: {raw_p}")
        resolved = raw_p.resolve()
        key = str(resolved)
        probed_meta = meta or probe_video(resolved)
        store = AnnotationStore(resolved, fps=probed_meta.fps)
        with self._lock:
            sid = session_id or self._path_to_sid.get(key) or secrets.token_hex(16)
            session = VideoSession(session_id=sid, meta=probed_meta, store=store)
            self._sessions[sid] = session
            self._path_to_sid[key] = sid
            self._latest_id = sid
        return session

    def get(self, session_id: str | None) -> VideoSession | None:
        with self._lock:
            if not session_id:
                return self._sessions.get(self._latest_id) if self._latest_id else None
            return self._sessions.get(session_id)

    def list_sessions(self) -> list[dict[str, Any]]:
        with self._lock:
            return [
                {
                    "session_id": s.session_id,
                    "name": s.meta.name,
                    "duration": s.meta.duration,
                    "fps": s.meta.fps,
                    "width": s.meta.width,
                    "height": s.meta.height,
                }
                for s in self._sessions.values()
            ]


class AnnotatorHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], registry: SessionRegistry) -> None:
        self.registry = registry
        super().__init__(server_address, AnnotatorRequestHandler)

    @property
    def bound_port(self) -> int:
        return int(self.server_address[1])

    def allowed_hosts(self) -> set[str]:
        p = self.bound_port
        return {
            f"127.0.0.1:{p}",
            f"localhost:{p}",
            f"[::1]:{p}",
            "127.0.0.1",
            "localhost",
            "[::1]",
        }

    def allowed_origins(self) -> set[str]:
        p = self.bound_port
        return {
            f"http://127.0.0.1:{p}",
            f"http://localhost:{p}",
            f"http://[::1]:{p}",
        }


class AnnotatorRequestHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30
    server: AnnotatorHTTPServer

    def log_message(self, format: str, *args: Any) -> None:
        return

    def _validate_request_origin(self, allow_capability_media: bool = False) -> bool:
        """Protect against DNS rebinding and cross-site CSRF on every route.

        Read-only video streaming (/api/session/<128-bit-token>/video) uses an unguessable
        capability token and is permitted from sandboxed MCP App iframes (Origin: null / host
        sandbox); all state-mutating routes and metadata/export routes enforce strict same-origin.
        """
        host = (self.headers.get("Host") or "").strip().lower()
        if host not in self.server.allowed_hosts():
            self._send_json(400, {"error": "Invalid Host header"})
            return False

        if allow_capability_media:
            return True

        fetch_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
        if fetch_site in {"cross-site", "same-site"}:
            self._send_json(403, {"error": "Cross-site requests are forbidden"})
            return False

        origin = (self.headers.get("Origin") or "").strip().lower()
        if origin and origin not in self.server.allowed_origins():
            self._send_json(403, {"error": "Origin not allowed"})
            return False

        return True

    def _send_bytes(
        self,
        code: int,
        body: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
        head_only: bool = False,
    ) -> None:
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        if not head_only:
            self.wfile.write(body)

    def _send_json(self, code: int, obj: Any, head_only: bool = False) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send_bytes(code, body, "application/json; charset=utf-8", head_only=head_only)

    def do_HEAD(self) -> None:
        self._handle_read(head_only=True)

    def do_GET(self) -> None:
        self._handle_read(head_only=False)

    def _handle_read(self, head_only: bool) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        is_media_route = bool(re.match(rf"^/api/session/({SESSION_ID_RE})/video$", path))
        if not self._validate_request_origin(allow_capability_media=is_media_route):
            return

        if path in ("/", "/index.html"):
            html = (WEB_DIR / "index.html").read_bytes()
            self._send_bytes(200, html, "text/html; charset=utf-8", head_only=head_only)
            return

        if path == "/api/health":
            self._send_json(200, {"ok": True, "sessions": len(self.server.registry.list_sessions())}, head_only=head_only)
            return

        if path == "/api/sessions":
            self._send_json(200, {"sessions": self.server.registry.list_sessions()}, head_only=head_only)
            return

        m = re.match(
            rf"^/api/session/({SESSION_ID_RE})/(meta|waveform|annotations|video|export/markdown|export/srt)$",
            path,
        )
        if m:
            sid, action = m.group(1), m.group(2)
            session = self.server.registry.get(sid)
            if not session:
                self._send_json(404, {"error": f"Unknown session: {sid}"}, head_only=head_only)
                return

            if action == "meta":
                payload = session.meta.to_dict()
                payload["session_id"] = session.session_id
                payload["annotations_path"] = str(session.store.path)
                self._send_json(200, payload, head_only=head_only)
                return

            if action == "waveform":
                wf = extract_waveform_peaks(session.meta.path, num_bars=160, cache_dir=resolve_data_dir() / "waveforms")
                self._send_json(200, wf, head_only=head_only)
                return

            if action == "annotations":
                try:
                    doc = session.store.load_document()
                except CorruptAnnotationsError as exc:
                    self._send_json(422, {"error": str(exc)}, head_only=head_only)
                    return
                self._send_json(200, doc, head_only=head_only)
                return

            if action == "video":
                self._serve_video(session.meta.path, head_only=head_only)
                return

            if action == "export/markdown":
                try:
                    items = session.store.list()
                except CorruptAnnotationsError as exc:
                    self._send_json(422, {"error": str(exc)}, head_only=head_only)
                    return
                md = render_markdown(session.meta, items).encode("utf-8")
                disp = build_content_disposition(f"{Path(session.meta.name).stem}_annotations.md")
                self._send_bytes(
                    200,
                    md,
                    "text/markdown; charset=utf-8",
                    {"Content-Disposition": disp},
                    head_only=head_only,
                )
                return

            if action == "export/srt":
                try:
                    items = session.store.list()
                except CorruptAnnotationsError as exc:
                    self._send_json(422, {"error": str(exc)}, head_only=head_only)
                    return
                srt = render_srt(session.meta, items).encode("utf-8")
                disp = build_content_disposition(f"{Path(session.meta.name).stem}_annotations.srt")
                self._send_bytes(
                    200,
                    srt,
                    "text/plain; charset=utf-8",
                    {"Content-Disposition": disp},
                    head_only=head_only,
                )
                return

        self._send_json(404, {"error": "Not found"}, head_only=head_only)

    def do_PUT(self) -> None:
        self._handle_write()

    def do_POST(self) -> None:
        self._handle_write()

    def _handle_write(self) -> None:
        if not self._validate_request_origin():
            return

        parsed = urllib.parse.urlsplit(self.path)
        m = re.match(rf"^/api/session/({SESSION_ID_RE})/(annotations|submit)$", parsed.path)
        if not m:
            self._send_json(404, {"error": "Not found"})
            return

        sid, action = m.group(1), m.group(2)
        session = self.server.registry.get(sid)
        if not session:
            self._send_json(404, {"error": f"Unknown session: {sid}"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"error": "Invalid Content-Length"})
            return

        if length < 0 or length > 10 * 1024 * 1024:
            self._send_json(413, {"error": "Payload too large"})
            return

        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            data = json.loads(raw.decode("utf-8")) if raw.strip() else {}
        except Exception as exc:
            self._send_json(400, {"error": f"Invalid JSON: {exc}"})
            return

        if action == "submit":
            note = str(data.get("note") or "") if isinstance(data, dict) else ""
            try:
                submit_info = session.store.mark_submitted(note=note)
            except CorruptAnnotationsError as exc:
                self._send_json(422, {"error": str(exc)})
                return
            self._send_json(200, {"ok": True, "submit": submit_info})
            return

        items = data.get("annotations") if isinstance(data, dict) else data
        if not isinstance(items, list):
            self._send_json(400, {"error": "Expected a list or {annotations: [...]}"})
            return

        try:
            doc = session.store.replace_all(items)
        except CorruptAnnotationsError as exc:
            self._send_json(422, {"error": str(exc)})
            return
        except ValueError as exc:
            self._send_json(400, {"error": f"Invalid annotation field: {exc}"})
            return

        self._send_json(
            200,
            {
                "ok": True,
                "count": len(doc["annotations"]),
                "annotations_path": str(session.store.path),
                "document": doc,
            },
        )

    def _serve_video(self, video_path_str: str, head_only: bool = False) -> None:
        video_path = Path(video_path_str)
        if video_path.is_symlink() or not video_path.exists() or not video_path.is_file():
            self._send_json(404, {"error": "Video file no longer exists on disk"}, head_only=head_only)
            return

        file_size = video_path.stat().st_size
        if file_size <= 0:
            self._send_json(404, {"error": "Video file is empty"}, head_only=head_only)
            return
        mime_type, _ = mimetypes.guess_type(video_path.name)
        content_type = mime_type or "video/mp4"

        range_header = self.headers.get("Range")
        start = 0
        end = file_size - 1
        status = 200

        if range_header:
            m = RANGE_RE.match(range_header.strip())
            if not m:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{file_size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            g_start, g_end = m.group(1), m.group(2)
            if g_start == "" and g_end == "":
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{file_size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            if g_start == "":
                suffix = int(g_end)
                start = max(0, file_size - suffix)
                end = file_size - 1
            else:
                start = int(g_start)
                end = int(g_end) if g_end else min(file_size - 1, start + MAX_VIDEO_RANGE_CHUNK - 1)

            end = min(end, file_size - 1)
            if start > end or start >= file_size:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{file_size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            status = 206

        chunk_len = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(chunk_len))
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
        self.end_headers()

        if head_only:
            return

        with video_path.open("rb") as f:
            f.seek(start)
            remaining = chunk_len
            buf_size = 256 * 1024
            while remaining > 0:
                chunk = f.read(min(buf_size, remaining))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    break
                remaining -= len(chunk)


class WorkbenchManager:
    """Manages a single background AnnotatorHTTPServer instance shared across tool calls."""

    def __init__(self, port: int = 0) -> None:
        self._port = port
        self._lock = threading.Lock()
        self.registry = SessionRegistry()
        self._httpd: AnnotatorHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def ensure_started(self) -> int:
        with self._lock:
            if self._httpd is None:
                self._httpd = AnnotatorHTTPServer(("127.0.0.1", self._port), self.registry)
                self._thread = threading.Thread(
                    target=self._httpd.serve_forever,
                    name="video-annotator-http",
                    daemon=True,
                )
                self._thread.start()
            return self._httpd.bound_port

    def open_video(
        self,
        video_path: str | Path,
        session_id: str | None = None,
        meta: VideoMetadata | None = None,
    ) -> dict[str, Any]:
        session = self.registry.register(video_path, session_id=session_id, meta=meta)
        port = self.ensure_started()
        base_url = f"http://127.0.0.1:{port}"
        url = f"{base_url}/?session={session.session_id}"
        return {
            "url": url,
            "base_url": base_url,
            "video_stream_url": f"{base_url}/api/session/{session.session_id}/video",
            "session_id": session.session_id,
            "video": session.meta.to_dict(),
            "annotations_path": str(session.store.path),
            "existing_annotation_count": len(session.store.list()),
        }

    def current_base_url(self) -> str | None:
        with self._lock:
            if self._httpd is None:
                return None
            return f"http://127.0.0.1:{self._httpd.bound_port}"

    def shutdown(self) -> None:
        with self._lock:
            if self._httpd is not None:
                self._httpd.shutdown()
                self._httpd.server_close()
                self._httpd = None
                self._thread = None


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the Video Annotator local web workbench.")
    parser.add_argument("videos", nargs="+", help="One or more local video file paths to register.")
    parser.add_argument("--port", type=int, default=8766, help="Local TCP port on 127.0.0.1 (default: 8766).")
    args = parser.parse_args()

    registry = SessionRegistry()
    sessions = [registry.register(v) for v in args.videos]
    with AnnotatorHTTPServer(("127.0.0.1", args.port), registry) as httpd:
        port = httpd.bound_port
        for s in sessions:
            print(
                f"Video Annotator ready: http://127.0.0.1:{port}/?session={s.session_id}  ({s.meta.name})",
                flush=True,
            )
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
