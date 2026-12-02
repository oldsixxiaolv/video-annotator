#!/usr/bin/env python3
"""PreInvocation lifecycle hook: auto-attaches open video annotations for the active conversation."""

from __future__ import annotations

import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.store import AnnotationStore


def _resolve_data_dir() -> Path:
    for env_key in ("VIDEO_ANNOTATOR_DATA_DIR", "PLUGIN_DATA"):
        val = (os.environ.get(env_key) or "").strip()
        if val:
            return Path(val).expanduser().resolve()
    app_data = (os.environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip()
    base = Path(app_data).expanduser() if app_data else (Path.home() / ".gemini" / "antigravity")
    return (base / "plugin_data" / "video-annotator").resolve()


def _fmt_tc(seconds: float) -> str:
    sec = max(0.0, float(seconds or 0.0))
    mins = int(sec // 60)
    rem = sec - mins * 60
    return f"{mins:02d}:{rem:06.3f}"


def _format_item_line(idx: int, item: dict[str, Any]) -> str:
    t0 = _fmt_tc(float(item.get("time") or 0.0))
    f0 = int(item.get("frame") or 0)
    if item.get("end_time") is not None and item.get("end_frame") is not None:
        tc = f"{t0} -> {_fmt_tc(float(item['end_time']))} (F{f0}-F{int(item['end_frame'])})"
    else:
        tc = f"{t0} (Frame {f0})"
    box = item.get("box")
    box_str = ""
    if isinstance(box, dict):
        box_str = (
            f" · Box(x={float(box.get('x') or 0):.2f}, y={float(box.get('y') or 0):.2f}, "
            f"w={float(box.get('w') or 0):.2f}, h={float(box.get('h') or 0):.2f})"
        )
    text = str(item.get("text") or "").strip()
    return f"{idx}. [{tc}{box_str}] {text}"


def main() -> None:
    try:
        raw_in = sys.stdin.read()
        payload = json.loads(raw_in) if raw_in.strip() else {}
        conv_id = str(payload.get("conversationId") or "").strip()
        if not conv_id:
            print("{}")
            return

        data_dir = _resolve_data_dir()
        sessions_file = data_dir / "sessions.json"
        if not sessions_file.exists():
            print("{}")
            return

        reg_doc = json.loads(sessions_file.read_text(encoding="utf-8"))
        sid = (reg_doc.get("conversations") or {}).get(conv_id)
        if not sid:
            print("{}")
            return

        entry = (reg_doc.get("sessions") or {}).get(sid)
        if not isinstance(entry, dict):
            print("{}")
            return

        video_path = str(entry.get("video_path") or "").strip()
        if not video_path or not Path(video_path).exists():
            print("{}")
            return

        meta = entry.get("meta") or {}
        fps = float(meta.get("fps") or 30.0)
        video_name = str(meta.get("name") or Path(video_path).name)

        store = AnnotationStore(video_path, fps=fps)
        doc = store.load_document()
        open_items = [
            a for a in (doc.get("annotations") or [])
            if isinstance(a, dict) and a.get("status") != "resolved"
        ]
        if not open_items:
            print("{}")
            return

        fp_src = json.dumps(
            [
                {
                    "id": a.get("id"),
                    "frame": a.get("frame"),
                    "end_frame": a.get("end_frame"),
                    "box": a.get("box"),
                    "text": a.get("text"),
                }
                for a in open_items
            ],
            ensure_ascii=False,
            sort_keys=True,
        )
        fingerprint = f"{sid}:{hashlib.sha256(fp_src.encode('utf-8')).hexdigest()[:16]}"

        state_file = data_dir / "hook_delivered.json"
        delivered: dict[str, str] = {}
        if state_file.exists():
            try:
                loaded = json.loads(state_file.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    delivered = {str(k): str(v) for k, v in loaded.items()}
            except Exception:
                delivered = {}

        last_input = str(payload.get("lastUserInput") or "")
        # If the user clicked "发送给 AI" directly, the user message already carries the annotations.
        if "请处理我在视频中提交的" in last_input:
            delivered[conv_id] = fingerprint
            data_dir.mkdir(parents=True, exist_ok=True)
            state_file.write_text(json.dumps(delivered, ensure_ascii=False, indent=2), encoding="utf-8")
            print("{}")
            return

        if delivered.get(conv_id) == fingerprint:
            print("{}")
            return

        delivered[conv_id] = fingerprint
        data_dir.mkdir(parents=True, exist_ok=True)
        tmp_state = state_file.with_suffix(".json.tmp")
        tmp_state.write_text(json.dumps(delivered, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp_state, state_file)

        lines = [_format_item_line(i + 1, item) for i, item in enumerate(open_items)]
        count = len(open_items)
        plural = "Comment" if count == 1 else "Comments"
        sys_msg = (
            f"[💬 {count} {plural} · {video_name}]\n"
            f"The user has {count} open video annotation(s) in Video Annotator for `{video_path}`:\n"
            + "\n".join(lines)
            + "\n\nCall `list_annotations` and `extract_annotation_frames` to inspect the exact frames and red boxes, "
            "apply the requested changes if asked, and mark completed items `resolved` via `update_annotation_status`."
        )

        out = {
            "injectSteps": [
                {
                    "systemMessage": {
                        "systemMessage": sys_msg,
                    }
                }
            ]
        }
        print(json.dumps(out, ensure_ascii=False))
    except Exception:
        # Never block or fail a user turn on hook error
        print("{}")


if __name__ == "__main__":
    main()
