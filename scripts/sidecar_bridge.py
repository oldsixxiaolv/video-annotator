#!/usr/bin/env python3
"""JSON CLI bridge invoked by the Node.js Antigravity Sidecar to reuse Python core logic."""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.exporter import export_annotations, render_markdown, render_srt
from core.probe import probe_video
from core.registry import SharedSessionRegistry
from core.store import AnnotationStore, CorruptAnnotationsError

VIDEO_EXTS = {".mp4", ".mov", ".webm", ".m4v", ".mkv"}
SKIP_DIRS = {"node_modules", ".git", "venv", ".venv", "__pycache__", "Library", "Applications", "Trash", ".Trash"}
SAFE_CONV_RE = re.compile(r"^[A-Za-z0-9_-]{8,80}$")


def _fmt_tc(seconds: float) -> str:
    sec = max(0.0, float(seconds or 0.0))
    mins = int(sec // 60)
    rem = sec - mins * 60
    return f"{mins:02d}:{rem:06.3f}"


def _build_anchor(ann: dict[str, Any]) -> str:
    ann_id = str(ann.get("id") or "ann")
    t_start = _fmt_tc(float(ann.get("time") or 0.0))
    frame = int(ann.get("frame") or 0)
    if ann.get("end_time") is not None and ann.get("end_frame") is not None:
        tc = f"{t_start} -> {_fmt_tc(float(ann['end_time']))} (F{frame}-F{int(ann['end_frame'])})"
    else:
        tc = f"{t_start} (Frame {frame})"
    box = ann.get("box")
    if isinstance(box, dict):
        bx = float(box.get("x") or 0.0)
        by = float(box.get("y") or 0.0)
        bw = float(box.get("w") or 0.0)
        bh = float(box.get("h") or 0.0)
        return f"[{ann_id}] {tc} · Box({bx:.2f}, {by:.2f}, {bw:.2f}x{bh:.2f})"
    return f"[{ann_id}] {tc}"


def sync_comment_sheet(
    entry: dict[str, Any],
    doc: dict[str, Any],
    conversation_id: str | None = None,
) -> dict[str, Any]:
    """Write a companion UTF-8 Markdown artifact sheet so addArtifactComment anchors cleanly."""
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
    if custom_data_dir:
        sheet_dir = Path(custom_data_dir).expanduser().resolve() / "sheets"
        sheet_dir.mkdir(parents=True, exist_ok=True)
        sheet_path = sheet_dir / f"{sid}.md"
    elif conv and SAFE_CONV_RE.match(conv) and (app_data / "brain" / conv).is_dir():
        sheet_dir = (app_data / "brain" / conv).resolve()
        sheet_path = sheet_dir / "video_annotations.md"
        is_brain_artifact = True
    else:
        sheet_dir = (app_data / "plugin_data" / "video-annotator" / "sheets").resolve()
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
        tmp_path = sheet_path.with_suffix(".md.tmp")
        tmp_path.write_text(content, encoding="utf-8")
        os.replace(tmp_path, sheet_path)

        if is_brain_artifact:
            now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            meta_path = sheet_dir / "video_annotations.md.metadata.json"
            meta_tmp = sheet_dir / "video_annotations.md.metadata.json.tmp"
            meta_payload = {
                "summary": f"Live video review annotations for {vname} ({vpath})",
                "updatedAt": now_iso,
                "userFacing": True,
            }
            meta_tmp.write_text(json.dumps(meta_payload, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(meta_tmp, meta_path)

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
        s = urllib.parse.unquote(parsed.path)
    p = Path(s).expanduser()
    try:
        resolved = p.resolve()
        return resolved if resolved.exists() else None
    except OSError:
        return None


def discover_videos(roots: list[str], limit: int = 25) -> list[dict[str, Any]]:
    candidates: list[Path] = []
    seen_roots: set[str] = set()
    for r in roots:
        rp = _uri_to_path(r)
        if rp and rp.is_dir() and str(rp) not in seen_roots:
            seen_roots.add(str(rp))
            candidates.append(rp)

    for fallback in [
        Path.home() / "Desktop",
        Path.home() / "Developer",
        Path.home() / "Movies",
        Path.home() / "Downloads",
    ]:
        if fallback.is_dir() and str(fallback) not in seen_roots:
            seen_roots.add(str(fallback))
            candidates.append(fallback)

    found: dict[str, tuple[float, int, Path]] = {}
    for root in candidates:
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [
                d for d in dirnames
                if not d.startswith(".") and not d.startswith("_") and d not in SKIP_DIRS
            ]
            try:
                depth = len(Path(dirpath).relative_to(root).parts)
            except ValueError:
                depth = 99
            if depth > 3:
                dirnames[:] = []
                continue
            for fname in filenames:
                if fname.startswith("."):
                    continue
                fpath = Path(dirpath) / fname
                if fpath.suffix.lower() not in VIDEO_EXTS:
                    continue
                try:
                    st = fpath.stat()
                    if st.st_size < 4096:
                        continue
                    resolved_str = str(fpath.resolve())
                    found[resolved_str] = (st.st_mtime, st.st_size, fpath.resolve())
                except OSError:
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


def main() -> None:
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

        if cmd == "browse-dir":
            payload = json.loads(sys.stdin.read() or "{}")
            raw_dir = str(payload.get("dir") or "").strip()
            target = _uri_to_path(raw_dir) if raw_dir else (Path.home() / "Desktop")
            if not target or not target.is_dir():
                target = Path.home()
            entries_dirs: list[dict[str, Any]] = []
            entries_videos: list[dict[str, Any]] = []
            try:
                for child in sorted(target.iterdir(), key=lambda p: p.name.lower()):
                    if child.name.startswith("."):
                        continue
                    try:
                        if child.is_dir():
                            entries_dirs.append({"name": child.name, "path": str(child.resolve())})
                        elif child.is_file() and child.suffix.lower() in VIDEO_EXTS:
                            st = child.stat()
                            entries_videos.append(
                                {
                                    "name": child.name,
                                    "path": str(child.resolve()),
                                    "size_bytes": st.st_size,
                                }
                            )
                    except OSError:
                        continue
            except PermissionError as exc:
                print(json.dumps({"error": f"无权限访问该目录: {exc}", "status": 403}, ensure_ascii=False))
                return

            parent_dir = str(target.parent.resolve()) if target != target.parent else None
            shortcuts = [
                {"label": "桌面", "path": str((Path.home() / "Desktop").resolve())},
                {"label": "下载", "path": str((Path.home() / "Downloads").resolve())},
                {"label": "开发", "path": str((Path.home() / "Developer").resolve())},
                {"label": "影片", "path": str((Path.home() / "Movies").resolve())},
                {"label": "家目录", "path": str(Path.home().resolve())},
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
            import subprocess
            script = (
                'tell application "Finder"\n'
                '  activate\n'
                '  set chosenFile to choose file of type {"public.movie", "mp4", "mov", "webm", "m4v", "mkv"} '
                'with prompt "选择要批注的本地视频文件"\n'
                '  return POSIX path of chosenFile\n'
                'end tell'
            )
            proc = subprocess.run(
                ["osascript", "-e", script],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=90,
                check=False,
            )
            if proc.returncode != 0:
                # User cancelled (-128) or dialog closed
                print(json.dumps({"cancelled": True}, ensure_ascii=False))
                return
            chosen = proc.stdout.strip()
            if not chosen:
                print(json.dumps({"cancelled": True}, ensure_ascii=False))
                return
            conv_id = sys.argv[2] if len(sys.argv) > 2 else ""
            entry = reg.register_video(chosen, conversation_id=conv_id or None)
            meta_dict = entry["meta"]
            store = AnnotationStore(entry["video_path"], fps=float(meta_dict.get("fps") or 30.0))
            doc = store.load_document()
            sheet_info = sync_comment_sheet(entry, doc, conversation_id=conv_id or None)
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
            videos = discover_videos([str(r) for r in roots if isinstance(r, str)])
            print(json.dumps({"videos": videos}, ensure_ascii=False))
            return

        if cmd == "open":
            payload = json.loads(sys.stdin.read() or "{}")
            raw_input = str(payload.get("video_path") or "").strip().strip("'\"")
            if raw_input.startswith("file://"):
                parsed = urllib.parse.urlparse(raw_input)
                raw_input = urllib.parse.unquote(parsed.path)
            if not raw_input:
                raise ValueError("请输入或选择本地视频文件路径")
            conv_id = str(payload.get("conversation_id") or "").strip() or None
            entry = reg.register_video(raw_input, conversation_id=conv_id)
            meta_dict = entry["meta"]
            store = AnnotationStore(entry["video_path"], fps=float(meta_dict.get("fps") or 30.0))
            doc = store.load_document()
            sheet_info = sync_comment_sheet(entry, doc, conversation_id=conv_id)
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
            # Re-probe fast metadata if needed, or return cached meta with refreshed size
            meta = probe_video(entry["video_path"]).to_dict()
            print(json.dumps(meta, ensure_ascii=False))
            return

        if cmd == "get-annotations":
            sid = sys.argv[2] if len(sys.argv) > 2 else ""
            conv_id = sys.argv[3] if len(sys.argv) > 3 else ""
            entry = reg.get_session(sid or None)
            if not entry:
                print(json.dumps({"error": "Session not found", "status": 404}))
                sys.exit(0)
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
            fps = float((entry.get("meta") or {}).get("fps") or 30.0)
            store = AnnotationStore(entry["video_path"], fps=fps)
            doc = store.replace_all(items)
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
            entry = reg.get_session(sid or None)
            if not entry:
                print(json.dumps({"error": "Session not found", "status": 404}))
                sys.exit(0)
            fps = float((entry.get("meta") or {}).get("fps") or 30.0)
            store = AnnotationStore(entry["video_path"], fps=fps)
            submit_info = store.mark_submitted()
            doc = store.load_document()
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
                text = render_srt(items)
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
