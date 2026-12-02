#!/usr/bin/env python3
"""JSON CLI bridge invoked by the Node.js Antigravity Sidecar to reuse Python core logic."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.exporter import export_annotations, format_timecode, render_markdown, render_srt
from core.filelock import atomic_replace
from core.probe import probe_video
from core.registry import (
    SharedSessionRegistry,
    clear_hook_delivered,
    compute_open_fingerprint,
    record_hook_delivered,
    resolve_data_dir,
)
from core.store import AnnotationStore, CorruptAnnotationsError
from core.waveform import extract_waveform_peaks

VIDEO_EXTS = {".mp4", ".mov", ".webm", ".m4v", ".mkv"}
SKIP_DIRS = {
    "node_modules",
    ".git",
    "venv",
    ".venv",
    "__pycache__",
    "Library",
    "Applications",
    "Trash",
    ".Trash",
    "AppData",
    "System",
    "Windows",
}
SAFE_CONV_RE = re.compile(r"^[A-Za-z0-9_-]{8,80}$")


def _atomic_write_text(target: Path, content: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}_", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        atomic_replace(tmp_name, target)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def _build_anchor(ann: dict[str, Any]) -> str:
    ann_id = str(ann.get("id") or "ann")
    t_start = format_timecode(float(ann.get("time") or 0.0))
    frame = int(ann.get("frame") or 0)
    if ann.get("end_time") is not None and ann.get("end_frame") is not None:
        tc = f"{t_start} -> {format_timecode(float(ann['end_time']))} (F{frame}-F{int(ann['end_frame'])})"
    else:
        tc = f"{t_start} (Frame {frame})"
    suffix = ""
    box = ann.get("box")
    if isinstance(box, dict):
        bx = float(box.get("x") or 0.0)
        by = float(box.get("y") or 0.0)
        bw = float(box.get("w") or 0.0)
        bh = float(box.get("h") or 0.0)
        suffix += f" · Box({bx:.2f}, {by:.2f}, {bw:.2f}x{bh:.2f})"
    arrow = ann.get("arrow")
    if isinstance(arrow, dict):
        suffix += (
            f" · Arrow({float(arrow.get('x1') or 0):.2f},{float(arrow.get('y1') or 0):.2f}"
            f"->{float(arrow.get('x2') or 0):.2f},{float(arrow.get('y2') or 0):.2f})"
        )
    return f"[{ann_id}] {tc}{suffix}"


def sync_comment_sheet(
    entry: dict[str, Any],
    doc: dict[str, Any],
    conversation_id: str | None = None,
) -> dict[str, Any]:
    """Write a companion UTF-8 Markdown artifact sheet using unique mkstemp files."""
    sid = str(entry.get("session_id") or "default")
    vpath = str(entry.get("video_path") or "")
    meta = entry.get("meta") or {}
    vname = str(meta.get("name") or Path(vpath).name or "Video")
    fps = meta.get("fps") or 30
    width = meta.get("width") or 0
    height = meta.get("height") or 0

    custom_data_dir = (os.environ.get("VIDEO_ANNOTATOR_DATA_DIR") or "").strip()
    app_data = Path((os.environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip() or (Path.home() / ".gemini" / "antigravity"))
    conv = (conversation_id or "").strip()

    is_brain_artifact = False
    if custom_data_dir or (os.environ.get("PLUGIN_DATA") or "").strip():
        sheet_dir = resolve_data_dir() / "sheets"
        sheet_dir.mkdir(parents=True, exist_ok=True)
        sheet_path = sheet_dir / f"{sid}.md"
    elif conv and SAFE_CONV_RE.match(conv) and (app_data / "brain" / conv).is_dir():
        sheet_dir = (app_data / "brain" / conv).resolve()
        sheet_path = sheet_dir / "video_annotations.md"
        is_brain_artifact = True
    else:
        sheet_dir = resolve_data_dir() / "sheets"
        sheet_dir.mkdir(parents=True, exist_ok=True)
        sheet_path = sheet_dir / f"{sid}.md"

    annotations = doc.get("annotations") if isinstance(doc, dict) else []
    if not isinstance(annotations, list):
        annotations = []

    anchors: dict[str, str] = {}
    lines = [
        f"# Video Annotations — {vname}",
        "",
        f"- **Video Path**: `{vpath}`",
        f"- **Resolution / FPS**: `{width}x{height} @ {fps} fps`",
        f"- **Session ID**: `{sid}`",
        "",
        "## Items",
        "",
    ]
    if not annotations:
        lines.append("_(No annotations recorded yet.)_")
    else:
        for ann in annotations:
            if not isinstance(ann, dict):
                continue
            ann_id = str(ann.get("id") or "")
            anchor = _build_anchor(ann)
            if ann_id:
                anchors[ann_id] = anchor
            status = str(ann.get("status") or "open")
            text = str(ann.get("text") or "").replace("\n", " ").strip()
            lines.append(f"- `{anchor}` [{status}] {text}")

    lines.append("")
    content = "\n".join(lines)
    existing = ""
    if sheet_path.exists():
        try:
            existing = sheet_path.read_text(encoding="utf-8")
        except OSError:
            existing = ""

    if existing != content:
        _atomic_write_text(sheet_path, content)
        if is_brain_artifact:
            now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            meta_path = sheet_dir / "video_annotations.md.metadata.json"
            meta_payload = {
                "summary": f"Live video review annotations for {vname} ({vpath})",
                "updatedAt": now_iso,
                "userFacing": True,
            }
            _atomic_write_text(meta_path, json.dumps(meta_payload, ensure_ascii=False, indent=2))

    return {
        "comment_sheet_path": str(sheet_path),
        "comment_sheet_uri": sheet_path.as_uri(),
        "comment_anchors": anchors,
    }


def _uri_to_path(uri_or_path: str) -> Path | None:
    s = uri_or_path.strip()
    if not s:
        return None
    if s.startswith("file://"):
        parsed = urllib.parse.urlparse(s)
        raw_path = urllib.parse.unquote(parsed.path)
        if os.name == "nt" and re.match(r"^/[A-Za-z]:/", raw_path):
            raw_path = raw_path[1:]
        s = raw_path
    p = Path(s).expanduser()
    if p.is_symlink():
        return None
    try:
        resolved = p.resolve()
        return resolved if resolved.exists() else None
    except OSError:
        return None


def _has_forbidden_segments(p: Path) -> bool:
    home_resolved = Path.home().resolve()
    try:
        rel = p.relative_to(home_resolved)
        parts = rel.parts
    except ValueError:
        parts = p.parts[1:] if len(p.parts) > 1 else p.parts
    return any(part.startswith(".") or part in SKIP_DIRS for part in parts)


def _pick_native_video_file() -> str | None:
    """Open a native OS file picker across macOS, Windows, and Linux."""
    if sys.platform == "darwin":
        script = (
            'tell application "Finder"\n'
            "  activate\n"
            '  set chosenFile to choose file of type {"public.movie", "mp4", "mov", "webm", "m4v", "mkv"} '
            'with prompt "Select a local video file / 选择本地视频文件"\n'
            "  return POSIX path of chosenFile\n"
            "end tell"
        )
        proc = subprocess.run(
            ["osascript", "-e", script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=90,
            check=False,
        )
        return proc.stdout.strip() if proc.returncode == 0 and proc.stdout.strip() else None

    if os.name == "nt":
        ps_script = (
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$dlg = New-Object System.Windows.Forms.OpenFileDialog; "
            "$dlg.Title = 'Select a local video file'; "
            "$dlg.Filter = 'Video Files (*.mp4;*.mov;*.webm;*.m4v;*.mkv)|*.mp4;*.mov;*.webm;*.m4v;*.mkv|All Files (*.*)|*.*'; "
            "if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { "
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $dlg.FileName }"
        )
        ps_bin = shutil.which("powershell") or shutil.which("pwsh") or "powershell"
        proc = subprocess.run(
            [ps_bin, "-NoProfile", "-STA", "-Command", ps_script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=90,
            check=False,
        )
        return proc.stdout.strip() if proc.returncode == 0 and proc.stdout.strip() else None

    for cmd in (
        ["zenity", "--file-selection", "--title=Select a local video file", "--file-filter=Videos | *.mp4 *.mov *.webm *.m4v *.mkv"],
        ["kdialog", "--getopenfilename", str(Path.home()), "*.mp4 *.mov *.webm *.m4v *.mkv | Video Files"],
    ):
        if shutil.which(cmd[0]):
            proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", timeout=90, check=False)
            if proc.returncode == 0 and proc.stdout.strip():
                return proc.stdout.strip()
    return None


def _registered_session_dirs(reg: SharedSessionRegistry) -> list[Path]:
    dirs: list[Path] = []
    seen: set[str] = set()
    home_resolved = Path.home().resolve()
    for item in reg.list_sessions().get("sessions", []):
        vp = Path(str(item.get("video_path") or ""))
        if vp.is_symlink() or not vp.is_file():
            continue
        parent = vp.parent.resolve()
        if parent == parent.parent or parent == home_resolved or _has_forbidden_segments(parent):
            continue
        key = str(parent)
        if key not in seen:
            seen.add(key)
            dirs.append(parent)
    return dirs


def _resolve_allowed_roots(workspace_uris: list[str], reg: SharedSessionRegistry) -> list[tuple[str, Path]]:
    """Build confined root whitelist: active workspace(s), safe registered session folders, and media folders."""
    allowed: list[tuple[str, Path]] = []
    seen: set[str] = set()
    home_resolved = Path.home().resolve()

    def _add(label: str, p: Path | None, check_segments: bool = False) -> None:
        if not p or p.is_symlink() or not p.is_dir():
            return
        rp = p.resolve()
        if rp == rp.parent or rp == home_resolved:
            return
        if check_segments and _has_forbidden_segments(rp):
            return
        key = str(rp)
        if key not in seen:
            seen.add(key)
            allowed.append((label, rp))

    for uri in workspace_uris:
        wp = _uri_to_path(uri)
        if wp and wp.is_dir():
            _add(f"Workspace ({wp.name})", wp, check_segments=False)

    for sdir in _registered_session_dirs(reg):
        _add(sdir.name, sdir, check_segments=True)

    for label, media_dir in (
        ("Desktop", Path.home() / "Desktop"),
        ("Movies", Path.home() / "Movies"),
        ("Videos", Path.home() / "Videos"),
        ("Downloads", Path.home() / "Downloads"),
    ):
        _add(label, media_dir, check_segments=True)

    return allowed


def _match_allowed_root(target: Path, allowed: list[tuple[str, Path]]) -> Path | None:
    if target.is_symlink():
        return None
    resolved = target.resolve()
    matched: Path | None = None
    for _, root in allowed:
        try:
            rel = resolved.relative_to(root)
        except ValueError:
            continue
        if any(part.startswith(".") or part in SKIP_DIRS for part in rel.parts):
            continue
        if matched is None or len(root.parts) > len(matched.parts):
            matched = root
    return matched


def discover_videos(
    roots: list[str],
    reg: SharedSessionRegistry | None = None,
    limit: int = 25,
) -> list[dict[str, Any]]:
    candidates: list[Path] = []
    seen_roots: set[str] = set()
    home_resolved = Path.home().resolve()

    for r in roots:
        rp = _uri_to_path(r)
        if rp and rp.is_dir() and rp != home_resolved and rp != rp.parent:
            key = str(rp)
            if key not in seen_roots:
                seen_roots.add(key)
                candidates.append(rp)

    if reg is not None:
        for sdir in _registered_session_dirs(reg):
            key = str(sdir)
            if key not in seen_roots:
                seen_roots.add(key)
                candidates.append(sdir)

    if not candidates:
        for fallback in (Path.home() / "Desktop", Path.home() / "Movies", Path.home() / "Videos"):
            if not fallback.is_symlink() and fallback.is_dir():
                key = str(fallback.resolve())
                if key not in seen_roots:
                    seen_roots.add(key)
                    candidates.append(fallback.resolve())

    found: dict[str, tuple[float, int, Path]] = {}
    deadline = time.monotonic() + 1.5
    scanned_entries = 0
    max_entries = 4000
    stop_scan = False
    for root in candidates:
        if stop_scan:
            break
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            if time.monotonic() > deadline or scanned_entries > max_entries:
                stop_scan = True
                break
            dirnames[:] = [
                d for d in dirnames
                if not d.startswith(".")
                and not d.startswith("_")
                and d not in SKIP_DIRS
                and not (Path(dirpath) / d).is_symlink()
            ]
            try:
                depth = len(Path(dirpath).relative_to(root).parts)
            except ValueError:
                depth = 99
            if depth > 3:
                dirnames[:] = []
                continue
            for fname in filenames:
                scanned_entries += 1
                if scanned_entries > max_entries:
                    stop_scan = True
                    break
                if fname.startswith("."):
                    continue
                fpath = Path(dirpath) / fname
                if fpath.is_symlink() or fpath.suffix.lower() not in VIDEO_EXTS:
                    continue
                try:
                    resolved_f = fpath.resolve()
                    resolved_f.relative_to(root)
                    st = resolved_f.stat()
                    if st.st_size < 4096:
                        continue
                    found[str(resolved_f)] = (st.st_mtime, st.st_size, resolved_f)
                except (OSError, ValueError):
                    continue

    ranked = sorted(found.values(), key=lambda x: x[0], reverse=True)[:limit]
    return [
        {
            "path": str(p),
            "name": p.name,
            "parent": str(p.parent),
            "size_bytes": size,
            "mtime": round(mtime, 3),
        }
        for mtime, size, p in ranked
    ]


def _validate_video_file_input(raw_input: str) -> Path:
    s = raw_input.strip().strip("'\"")
    if s.startswith("file://"):
        parsed = urllib.parse.urlparse(s)
        raw_path = urllib.parse.unquote(parsed.path)
        if os.name == "nt" and re.match(r"^/[A-Za-z]:/", raw_path):
            raw_path = raw_path[1:]
        s = raw_path
    if not s:
        raise ValueError("Please enter or select a local video file path")
    p = Path(s).expanduser()
    if p.is_symlink():
        raise ValueError("Refusing to open symbolic link as video file")
    resolved = p.resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f"Video file not found: {resolved}")
    if resolved.suffix.lower() not in VIDEO_EXTS:
        raise ValueError(f"Unsupported video extension '{resolved.suffix}'. Expected one of {sorted(VIDEO_EXTS)}.")
    return resolved


def main() -> None:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if len(sys.argv) < 2:
        print(json.dumps({"error": "missing subcommand"}))
        sys.exit(1)

    cmd = sys.argv[1]
    reg = SharedSessionRegistry()

    try:
        if cmd == "sessions":
            conv_id = sys.argv[2] if len(sys.argv) > 2 else ""
            print(json.dumps(reg.list_sessions(conversation_id=conv_id or None), ensure_ascii=False))
            return

        if cmd == "bind":
            sid = sys.argv[2].strip() if len(sys.argv) > 2 else ""
            conv_id = sys.argv[3].strip() if len(sys.argv) > 3 else ""
            entry = reg.get_session(sid or None)
            if not entry:
                print(json.dumps({"error": "Session not found", "status": 404}))
                sys.exit(0)
            if conv_id:
                reg.bind_conversation(conv_id, entry["session_id"])
            print(json.dumps({"ok": True, "session_id": entry["session_id"]}, ensure_ascii=False))
            return

        if cmd == "browse-dir":
            payload = json.loads(sys.stdin.read() or "{}")
            raw_dir = str(payload.get("dir") or "").strip()
            ws_uris = [str(r) for r in (payload.get("workspaceUris") or []) if isinstance(r, str)]
            allowed = _resolve_allowed_roots(ws_uris, reg)
            if not allowed:
                print(
                    json.dumps(
                        {
                            "error": "No workspace or media folders available. Use System Dialog to select a video.",
                            "status": 403,
                        },
                        ensure_ascii=False,
                    )
                )
                return

            if not raw_dir:
                target = allowed[0][1]
            else:
                resolved_req = _uri_to_path(raw_dir)
                if not resolved_req or not resolved_req.is_dir():
                    print(json.dumps({"error": f"Directory not found: {raw_dir}", "status": 404}, ensure_ascii=False))
                    return
                target = resolved_req

            matched_root = _match_allowed_root(target, allowed)
            if matched_root is None:
                print(
                    json.dumps(
                        {
                            "error": "Access restricted to active workspace and media folders. Use System Dialog for external paths.",
                            "status": 403,
                        },
                        ensure_ascii=False,
                    )
                )
                return

            entries_dirs: list[dict[str, Any]] = []
            entries_videos: list[dict[str, Any]] = []
            try:
                for child in sorted(target.iterdir(), key=lambda p: p.name.lower()):
                    if child.name.startswith(".") or child.name in SKIP_DIRS or child.is_symlink():
                        continue
                    try:
                        resolved_child = child.resolve()
                        if _match_allowed_root(resolved_child, allowed) is None:
                            continue
                        if resolved_child.is_dir():
                            entries_dirs.append({"name": child.name, "path": str(resolved_child)})
                        elif resolved_child.is_file() and resolved_child.suffix.lower() in VIDEO_EXTS:
                            st = resolved_child.stat()
                            entries_videos.append(
                                {
                                    "name": child.name,
                                    "path": str(resolved_child),
                                    "size_bytes": st.st_size,
                                }
                            )
                    except OSError:
                        continue
            except PermissionError as exc:
                print(json.dumps({"error": f"Permission denied: {exc}", "status": 403}, ensure_ascii=False))
                return

            parent_dir: str | None = None
            if target.resolve() != matched_root and target != target.parent:
                if _match_allowed_root(target.parent, allowed) is not None:
                    parent_dir = str(target.parent.resolve())

            shortcuts = [
                {"key": label.lower(), "label": label, "path": str(root_path)}
                for label, root_path in allowed
            ]
            print(
                json.dumps(
                    {
                        "current_dir": str(target.resolve()),
                        "parent_dir": parent_dir,
                        "shortcuts": shortcuts,
                        "dirs": entries_dirs,
                        "videos": entries_videos,
                    },
                    ensure_ascii=False,
                )
            )
            return

        if cmd == "pick-file":
            chosen = _pick_native_video_file()
            if not chosen:
                print(json.dumps({"cancelled": True}, ensure_ascii=False))
                return
            validated = _validate_video_file_input(chosen)
            conv_id = sys.argv[2] if len(sys.argv) > 2 else ""
            for_compare = (sys.argv[3] == "compare") if len(sys.argv) > 3 else False
            entry = reg.register_video(
                validated,
                conversation_id=None if for_compare else (conv_id or None),
                for_compare=for_compare,
            )
            meta_dict = entry["meta"]
            store = AnnotationStore(entry["video_path"], fps=float(meta_dict.get("fps") or 30.0))
            doc = store.load_document()
            sheet_info = (
                {}
                if for_compare
                else sync_comment_sheet(entry, doc, conversation_id=conv_id or None)
            )
            print(
                json.dumps(
                    {
                        "cancelled": False,
                        "session_id": entry["session_id"],
                        "video_path": entry["video_path"],
                        "meta": meta_dict,
                        "annotations_doc": doc,
                        **sheet_info,
                    },
                    ensure_ascii=False,
                )
            )
            return

        if cmd == "discover":
            payload = json.loads(sys.stdin.read() or "{}")
            roots = payload.get("workspaceUris") or []
            videos = discover_videos([str(r) for r in roots if isinstance(r, str)], reg=reg)
            print(json.dumps({"videos": videos}, ensure_ascii=False))
            return

        if cmd == "open":
            payload = json.loads(sys.stdin.read() or "{}")
            validated = _validate_video_file_input(str(payload.get("video_path") or ""))
            for_compare = bool(payload.get("for_compare"))
            conv_id = None if for_compare else (str(payload.get("conversation_id") or "").strip() or None)
            entry = reg.register_video(validated, conversation_id=conv_id, for_compare=for_compare)
            meta_dict = entry["meta"]
            store = AnnotationStore(entry["video_path"], fps=float(meta_dict.get("fps") or 30.0))
            doc = store.load_document()
            sheet_info = {} if for_compare else sync_comment_sheet(entry, doc, conversation_id=conv_id)
            print(
                json.dumps(
                    {
                        "session_id": entry["session_id"],
                        "video_path": entry["video_path"],
                        "meta": meta_dict,
                        "annotations_doc": doc,
                        **sheet_info,
                    },
                    ensure_ascii=False,
                )
            )
            return

        if cmd == "meta":
            sid = sys.argv[2] if len(sys.argv) > 2 else ""
            entry = reg.get_session(sid or None)
            if not entry:
                print(json.dumps({"error": "Session not found", "status": 404}))
                sys.exit(0)
            meta = probe_video(entry["video_path"]).to_dict()
            print(json.dumps(meta, ensure_ascii=False))
            return

        if cmd == "waveform":
            sid = sys.argv[2] if len(sys.argv) > 2 else ""
            entry = reg.get_session(sid or None)
            if not entry:
                print(json.dumps({"error": "Session not found", "status": 404}))
                sys.exit(0)
            wf = extract_waveform_peaks(entry["video_path"], num_bars=160, cache_dir=resolve_data_dir() / "waveforms")
            print(json.dumps(wf, ensure_ascii=False))
            return

        if cmd == "get-annotations":
            sid = sys.argv[2] if len(sys.argv) > 2 else ""
            conv_id = sys.argv[3].strip() if len(sys.argv) > 3 else ""
            entry = reg.get_session(sid or None)
            if not entry:
                print(json.dumps({"error": "Session not found", "status": 404}))
                sys.exit(0)
            if conv_id:
                reg.bind_conversation(conv_id, entry["session_id"])
            fps = float((entry.get("meta") or {}).get("fps") or 30.0)
            store = AnnotationStore(entry["video_path"], fps=fps)
            doc = store.load_document()
            sheet_info = sync_comment_sheet(entry, doc, conversation_id=conv_id or None)
            print(json.dumps({**doc, **sheet_info}, ensure_ascii=False))
            return

        if cmd == "put-annotations":
            payload = json.loads(sys.stdin.read() or "{}")
            sid = str(payload.get("sid") or "")
            conv_id = str(payload.get("conversation_id") or "").strip() or None
            entry = reg.get_session(sid or None)
            if not entry:
                print(json.dumps({"error": "Session not found", "status": 404}))
                sys.exit(0)
            items = payload.get("annotations")
            if not isinstance(items, list):
                raise ValueError("'annotations' must be a JSON array")
            if conv_id:
                reg.bind_conversation(conv_id, entry["session_id"])
            fps = float((entry.get("meta") or {}).get("fps") or 30.0)
            store = AnnotationStore(entry["video_path"], fps=fps)
            doc = store.replace_all(items)
            if conv_id:
                open_items = [
                    a for a in (doc.get("annotations") or [])
                    if isinstance(a, dict) and a.get("status") != "resolved"
                ]
                if not open_items:
                    clear_hook_delivered(conv_id, resolve_data_dir())
            sheet_info = sync_comment_sheet(entry, doc, conversation_id=conv_id)
            print(
                json.dumps(
                    {
                        "ok": True,
                        "count": len(doc["annotations"]),
                        "document": doc,
                        **sheet_info,
                    },
                    ensure_ascii=False,
                )
            )
            return

        if cmd == "submit":
            sid = sys.argv[2] if len(sys.argv) > 2 else ""
            conv_id = sys.argv[3].strip() if len(sys.argv) > 3 else ""
            entry = reg.get_session(sid or None)
            if not entry:
                print(json.dumps({"error": "Session not found", "status": 404}))
                sys.exit(0)
            if conv_id:
                reg.bind_conversation(conv_id, entry["session_id"])
            fps = float((entry.get("meta") or {}).get("fps") or 30.0)
            store = AnnotationStore(entry["video_path"], fps=fps)
            submit_info = store.mark_submitted()
            doc = store.load_document()
            if conv_id:
                open_items = [
                    a for a in (doc.get("annotations") or [])
                    if isinstance(a, dict) and a.get("status") != "resolved"
                ]
                if open_items:
                    fp = compute_open_fingerprint(entry["session_id"], open_items)
                    record_hook_delivered(conv_id, fp, resolve_data_dir())
                else:
                    clear_hook_delivered(conv_id, resolve_data_dir())
            print(json.dumps({"ok": True, "last_submit": submit_info, "document": doc}, ensure_ascii=False))
            return

        if cmd == "render-export":
            sid = sys.argv[2] if len(sys.argv) > 2 else ""
            fmt = sys.argv[3] if len(sys.argv) > 3 else "markdown"
            entry = reg.get_session(sid or None)
            if not entry:
                print(json.dumps({"error": "Session not found", "status": 404}))
                sys.exit(0)
            meta = probe_video(entry["video_path"])
            store = AnnotationStore(entry["video_path"], fps=meta.fps)
            items = store.list()
            if fmt == "markdown":
                text = render_markdown(meta, items)
                filename = f"{Path(meta.path).stem}_annotations.md"
                mime = "text/markdown; charset=utf-8"
            elif fmt == "srt":
                text = render_srt(meta, items)
                filename = f"{Path(meta.path).stem}_annotations.srt"
                mime = "application/x-subrip; charset=utf-8"
            elif fmt == "burned_mp4":
                out = export_annotations(meta, items, "burned_mp4", allow_external_output=False)
                print(json.dumps({"ok": True, **out}, ensure_ascii=False))
                return
            else:
                raise ValueError(f"Unsupported format: {fmt}")
            print(json.dumps({"ok": True, "filename": filename, "mime": mime, "content": text}, ensure_ascii=False))
            return

        raise ValueError(f"Unknown command: {cmd}")
    except CorruptAnnotationsError as exc:
        print(json.dumps({"error": str(exc), "status": 422}, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"error": str(exc), "status": 400}, ensure_ascii=False))


if __name__ == "__main__":
    main()
