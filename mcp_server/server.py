#!/usr/bin/env python3
"""Zero-dependency stdio MCP server + SEP-1865 MCP App host for Antigravity Video Annotator."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

# Ensure repo root is importable when invoked as a standalone script.
REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.exporter import export_annotations, extract_annotation_frames
from core.probe import VideoMetadata, probe_video
from core.registry import SharedSessionRegistry, clear_hook_delivered_for_session, resolve_data_dir
from core.store import AnnotationStore
from server.web import WEB_DIR, WorkbenchManager

SERVER_NAME = "video-annotator"
SERVER_VERSION = "0.4.0"
PROTOCOL_VERSION = "2025-11-25"
SUPPORTED_PROTOCOL_VERSIONS = {"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"}
MAX_MESSAGE_BYTES = 1024 * 1024  # 1 MiB cap on incoming JSON-RPC frames

UI_RESOURCE_URI = "ui://video-annotator/workbench.html"
UI_MIME_TYPE = "text/html;profile=mcp-app"

TOOLS: list[dict[str, Any]] = [
    {
        "name": "open_video_annotator",
        "description": (
            "Optional helper to pre-load a specific local video into the right-pane Video Annotator "
            "Sidecar when the user explicitly names a video in chat. Normally the user opens "
            "Plugins > Video Annotator directly in the right pane and selects any video themselves."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {
                    "type": "string",
                    "description": "Absolute path to a local video file (.mp4, .mov, .webm, etc.).",
                }
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "list_annotations",
        "description": (
            "Read structured frame-accurate annotations saved for a local video. "
            "Optionally filter by status ('open' or 'resolved')."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {
                    "type": "string",
                    "description": "Absolute path to the annotated local video file.",
                },
                "status": {
                    "type": "string",
                    "enum": ["open", "resolved"],
                    "description": "Optional status filter.",
                },
            },
            "required": ["video_path"],
            "additionalProperties": False,
        },
    },
    {
        "name": "save_annotations",
        "description": (
            "Persist the normalized annotation list for a local video (used by the embedded "
            "Video Annotator MCP App over postMessage)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {
                    "type": "string",
                    "description": "Absolute path to the local video file.",
                },
                "annotations": {
                    "type": "array",
                    "items": {"type": "object"},
                    "description": "Full annotation array to save atomically.",
                },
            },
            "required": ["video_path", "annotations"],
            "additionalProperties": False,
        },
        "_meta": {
            "ui": {
                "visibility": ["app"],
            }
        },
    },
    {
        "name": "extract_annotation_frames",
        "description": (
            "Extract exact keyframe PNGs (with red bounding boxes and directional arrows drawn when present, "
            "where arrow=(x1,y1)->(x2,y2) points from tail to target tip) for the video's annotations "
            "so the agent can visually inspect each marked region via read_file."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {
                    "type": "string",
                    "description": "Absolute path to the local video file.",
                },
                "annotation_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional subset of annotation IDs to extract; omit to extract open annotations.",
                },
                "status": {
                    "type": "string",
                    "enum": ["open", "resolved", "all"],
                    "description": "Which annotations to extract when annotation_ids is omitted (default: 'open').",
                },
                "output_dir": {
                    "type": "string",
                    "description": "Optional directory path inside the video's parent directory to save PNG frames.",
                },
            },
            "required": ["video_path"],
            "additionalProperties": False,
        },
    },
    {
        "name": "update_annotation_status",
        "description": (
            "Mark a specific video annotation as 'resolved' or 'open' and optionally attach a resolution note."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {
                    "type": "string",
                    "description": "Absolute path to the local video file.",
                },
                "annotation_id": {
                    "type": "string",
                    "description": "ID of the annotation to update.",
                },
                "status": {
                    "type": "string",
                    "enum": ["open", "resolved"],
                    "description": "New annotation status.",
                },
                "resolution_note": {
                    "type": "string",
                    "description": "Optional note summarizing what was fixed or decided.",
                },
            },
            "required": ["video_path", "annotation_id", "status"],
            "additionalProperties": False,
        },
    },
    {
        "name": "export_annotations",
        "description": (
            "Export a video's annotations to 'markdown', 'srt', or 'burned_mp4' (review MP4 with red boxes, directional arrows, and matching SRT)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {
                    "type": "string",
                    "description": "Absolute path to the local video file.",
                },
                "format": {
                    "type": "string",
                    "enum": ["markdown", "srt", "burned_mp4"],
                    "description": "Target export format.",
                },
                "output_path": {
                    "type": "string",
                    "description": "Optional explicit output file path inside the video's parent directory.",
                },
            },
            "required": ["video_path", "format"],
            "additionalProperties": False,
        },
    },
]


class FrameError(Exception):
    """Structured JSON-RPC frame error that keeps the MCP stdio loop alive."""

    def __init__(self, code: int, message: str, use_ndjson: bool = True) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.use_ndjson = use_ndjson


class VideoAnnotatorMCP:
    """Stateless-tool + shared-workbench + SEP-1865 MCP App request dispatcher."""

    def __init__(self, port: int = 0) -> None:
        self.workbench = WorkbenchManager(port=port)

    def _ui_resource_meta(self) -> dict[str, Any]:
        # Ensure loopback server is bound so CSP can whitelist its exact origin.
        port = self.workbench.ensure_started()
        loopback_origin = f"http://127.0.0.1:{port}"
        return {
            "ui": {
                "prefersBorder": False,
                "csp": {
                    "connectDomains": [loopback_origin],
                    "resourceDomains": [loopback_origin],
                },
            },
            "com.google.antigravity/ui": {
                "entrypoints": [
                    {"type": "aux_pane", "title": "Video Annotator"},
                ]
            },
        }

    def handle_request(self, req: Any) -> dict[str, Any] | None:
        if not isinstance(req, dict):
            return self._error(None, -32600, "Invalid Request: message must be a JSON object")

        if req.get("jsonrpc") != "2.0" or not isinstance(req.get("method"), str):
            return self._error(req.get("id"), -32600, "Invalid Request: expected jsonrpc '2.0' and string method")

        method = req["method"]
        is_notification = "id" not in req
        req_id = req.get("id")
        if not is_notification and req_id is not None and (
            isinstance(req_id, bool) or not isinstance(req_id, (str, int, float))
        ):
            return self._error(None, -32600, "Invalid Request: 'id' must be a string, number, or null")

        params = req.get("params")
        if params is None:
            params = {}
        elif not isinstance(params, dict):
            if is_notification:
                return None
            return self._error(req_id, -32602, "Invalid params: expected JSON object")

        # Notifications have no 'id' member and expect no response.
        if is_notification:
            return None

        if method == "initialize":
            client_proto = params.get("protocolVersion")
            negotiated = PROTOCOL_VERSION
            if client_proto is not None:
                if not isinstance(client_proto, str) or client_proto not in SUPPORTED_PROTOCOL_VERSIONS:
                    return self._error(
                        req_id,
                        -32602,
                        f"Unsupported protocolVersion '{client_proto}'. Supported: {sorted(SUPPORTED_PROTOCOL_VERSIONS)}",
                    )
                negotiated = client_proto
            return self._ok(
                req_id,
                {
                    "protocolVersion": negotiated,
                    "capabilities": {
                        "tools": {"listChanged": False},
                        "resources": {"listChanged": False},
                    },
                    "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                },
            )

        if method == "ping":
            return self._ok(req_id, {})

        if method == "tools/list":
            return self._ok(req_id, {"tools": TOOLS})

        if method == "resources/list":
            return self._ok(
                req_id,
                {
                    "resources": [
                        {
                            "uri": UI_RESOURCE_URI,
                            "name": "Video Annotator Workbench",
                            "description": "Frame-accurate video annotation studio UI (SEP-1865 MCP App).",
                            "mimeType": UI_MIME_TYPE,
                            "_meta": self._ui_resource_meta(),
                        }
                    ]
                },
            )

        if method == "resources/read":
            uri = params.get("uri")
            if uri != UI_RESOURCE_URI:
                return self._error(req_id, -32602, f"Unknown resource URI: {uri}")
            html_text = (WEB_DIR / "index.html").read_text(encoding="utf-8")
            return self._ok(
                req_id,
                {
                    "contents": [
                        {
                            "uri": UI_RESOURCE_URI,
                            "mimeType": UI_MIME_TYPE,
                            "text": html_text,
                            "_meta": self._ui_resource_meta(),
                        }
                    ]
                },
            )

        if method == "tools/call":
            name = params.get("name")
            arguments = params.get("arguments") or {}
            if not isinstance(arguments, dict):
                return self._error(req_id, -32602, "Invalid params: tool arguments must be an object")
            call_meta = params.get("_meta") if isinstance(params.get("_meta"), dict) else {}
            conv_id = str(call_meta.get("antigravity.google/conversation_id") or "").strip() or None
            try:
                result = self._call_tool(str(name), arguments, conv_id=conv_id)
                return self._ok(
                    req_id,
                    {
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps(result, ensure_ascii=False, indent=2),
                            }
                        ],
                        "structuredContent": result,
                        "isError": False,
                    },
                )
            except Exception as exc:
                return self._ok(
                    req_id,
                    {
                        "content": [{"type": "text", "text": f"Error: {exc}"}],
                        "isError": True,
                    },
                )

        return self._error(req_id, -32601, f"Method not found: {method}")

    def _call_tool(self, name: str, args: dict[str, Any], conv_id: str | None = None) -> dict[str, Any]:
        if name == "open_video_annotator":
            reg = SharedSessionRegistry()
            video_path = args.get("video_path")
            if not video_path:
                latest = reg.get_session(None)
                if not latest:
                    return {
                        "sidecar_url": "sidecar://video-annotator/workbench/",
                        "session_id": None,
                        "video": None,
                        "existing_annotation_count": 0,
                    }
                video_path = latest["video_path"]
            shared_entry = reg.register_video(video_path, conversation_id=conv_id)
            cached_meta = VideoMetadata.from_dict(shared_entry["meta"])
            opened = self.workbench.open_video(
                shared_entry["video_path"],
                session_id=shared_entry["session_id"],
                meta=cached_meta,
            )
            opened["sidecar_url"] = "sidecar://video-annotator/workbench/"
            opened["shared_session_id"] = shared_entry["session_id"]
            opened["watcher_script"] = str(REPO_ROOT / "scripts" / "watch_annotations.py")
            return opened

        if name == "list_annotations":
            video_path = args.get("video_path")
            if not video_path:
                raise ValueError("video_path is required")
            meta = probe_video(video_path)
            store = AnnotationStore(video_path, fps=meta.fps)
            status = args.get("status")
            items = store.list(status=status)
            return {
                "video": meta.to_dict(),
                "annotations_path": str(store.path),
                "count": len(items),
                "annotations": items,
            }

        if name == "save_annotations":
            video_path = args.get("video_path")
            annotations = args.get("annotations")
            if not video_path or not isinstance(annotations, list):
                raise ValueError("video_path and annotations list are required")
            meta = probe_video(video_path)
            store = AnnotationStore(video_path, fps=meta.fps)
            doc = store.replace_all(annotations)
            return {
                "ok": True,
                "count": len(doc["annotations"]),
                "annotations_path": str(store.path),
                "document": doc,
            }

        if name == "extract_annotation_frames":
            video_path = args.get("video_path")
            if not video_path:
                raise ValueError("video_path is required")
            meta = probe_video(video_path)
            store = AnnotationStore(video_path, fps=meta.fps)
            ids = args.get("annotation_ids")
            status = args.get("status", "open")
            if ids:
                items = store.list()
            elif status == "all":
                items = store.list()
            else:
                items = store.list(status=status)
            out_dir = Path(args["output_dir"]) if args.get("output_dir") else None
            frames = extract_annotation_frames(
                meta,
                items,
                output_dir=out_dir,
                annotation_ids=ids,
                allow_external_output=False,
            )
            return {
                "video": meta.name,
                "extracted_count": len(frames),
                "frames": frames,
            }

        if name == "update_annotation_status":
            video_path = args.get("video_path")
            ann_id = args.get("annotation_id")
            status = args.get("status")
            note = args.get("resolution_note", "")
            if not video_path or not ann_id or not status:
                raise ValueError("video_path, annotation_id, and status are required")
            meta = probe_video(video_path)
            store = AnnotationStore(video_path, fps=meta.fps)
            updated = store.update_status(str(ann_id), str(status), str(note))
            if str(status) == "resolved" and not store.list(status="open"):
                reg = SharedSessionRegistry()
                resolved_vp = str(Path(video_path).expanduser().resolve())
                for s in reg.list_sessions().get("sessions", []):
                    if s.get("video_path") == resolved_vp and s.get("session_id"):
                        clear_hook_delivered_for_session(str(s["session_id"]), resolve_data_dir())
            return {
                "ok": True,
                "annotations_path": str(store.path),
                "annotation": updated,
            }

        if name == "export_annotations":
            video_path = args.get("video_path")
            fmt = args.get("format")
            if not video_path or not fmt:
                raise ValueError("video_path and format are required")
            meta = probe_video(video_path)
            store = AnnotationStore(video_path, fps=meta.fps)
            return export_annotations(
                meta,
                store.list(),
                str(fmt),
                args.get("output_path"),
                allow_external_output=False,
            )

        raise ValueError(f"Unknown tool: {name}")

    def _ok(self, req_id: Any, result: dict[str, Any]) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "result": result}

    def _error(self, req_id: Any, code: int, message: str) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}


def _read_exact(stream: Any, length: int) -> bytes:
    """Read exactly length bytes from a buffered stream unless true EOF occurs."""
    chunks: list[bytes] = []
    remaining = length
    while remaining > 0:
        piece = stream.read(min(65536, remaining))
        if not piece:
            break
        chunks.append(piece)
        remaining -= len(piece)
    return b"".join(chunks)


def _read_message(stdin: Any) -> tuple[Any, bool, bool]:
    """Read one MCP JSON-RPC message; returns (obj, use_ndjson, is_eof).

    Supports both NDJSON and RFC 822 Content-Length framing (in any header order)
    over buffered binary pipes without short-read truncation.
    """
    while True:
        line = stdin.readline(MAX_MESSAGE_BYTES + 1)
        if not line:
            return None, True, True
        if len(line) > MAX_MESSAGE_BYTES:
            while line and not line.endswith(b"\n"):
                line = stdin.readline(65536)
            raise FrameError(-32600, f"Message exceeds {MAX_MESSAGE_BYTES} byte limit", use_ndjson=True)
        stripped = line.strip()
        if not stripped:
            continue

        # Detect RFC 822 header block (e.g. Content-Length or Content-Type first)
        if not stripped.startswith((b"{", b"[")) and b":" in stripped:
            header_name = stripped.split(b":", 1)[0].strip().lower()
            if header_name in (b"content-length", b"content-type"):
                headers: dict[bytes, bytes] = {}
                k0, v0 = stripped.split(b":", 1)
                headers[k0.strip().lower()] = v0.strip()
                while True:
                    hdr = stdin.readline(65536)
                    if not hdr or hdr in (b"\r\n", b"\n"):
                        break
                    if b":" in hdr:
                        hk, hv = hdr.split(b":", 1)
                        headers[hk.strip().lower()] = hv.strip()
                if b"content-length" not in headers:
                    raise FrameError(-32700, "Missing Content-Length header", use_ndjson=False)
                try:
                    length = int(headers[b"content-length"])
                except ValueError as exc:
                    raise FrameError(-32700, "Invalid Content-Length header", use_ndjson=False) from exc
                if length < 0 or length > MAX_MESSAGE_BYTES:
                    if 0 < length <= 16 * MAX_MESSAGE_BYTES:
                        _read_exact(stdin, length)
                    raise FrameError(
                        -32600,
                        f"Content-Length {length} out of bounds (max {MAX_MESSAGE_BYTES})",
                        use_ndjson=False,
                    )
                body = _read_exact(stdin, length)
                if len(body) < length:
                    return None, False, True
                try:
                    return json.loads(body.decode("utf-8")), False, False
                except Exception as exc:
                    raise FrameError(-32700, f"Parse error: {exc}", use_ndjson=False) from exc

        try:
            return json.loads(stripped.decode("utf-8")), True, False
        except Exception as exc:
            raise FrameError(-32700, f"Parse error: {exc}", use_ndjson=True) from exc


def _write_message(stdout: Any, msg: dict[str, Any], use_ndjson: bool) -> None:
    payload = json.dumps(msg, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if use_ndjson:
        stdout.write(payload + b"\n")
    else:
        header = f"Content-Length: {len(payload)}\r\n\r\n".encode("utf-8")
        stdout.write(header + payload)
    stdout.flush()


def main() -> None:
    raw_in = sys.stdin.buffer
    raw_out = sys.stdout.buffer
    port = int(os.environ.get("VIDEO_ANNOTATOR_PORT", "0"))
    server = VideoAnnotatorMCP(port=port)
    try:
        while True:
            try:
                msg, use_ndjson, is_eof = _read_message(raw_in)
            except FrameError as err:
                _write_message(raw_out, server._error(None, err.code, err.message), err.use_ndjson)
                continue
            if is_eof:
                break
            resp = server.handle_request(msg)
            if resp is not None:
                _write_message(raw_out, resp, use_ndjson)
    finally:
        server.workbench.shutdown()


if __name__ == "__main__":
    main()
