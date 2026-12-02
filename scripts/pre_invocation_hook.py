#!/usr/bin/env python3
"""PreInvocation lifecycle hook: auto-attaches open video annotations for the active conversation."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.exporter import format_timecode
from core.registry import (
    SharedSessionRegistry,
    clear_hook_delivered,
    compute_open_fingerprint,
    read_hook_delivered,
    record_hook_delivered,
    resolve_data_dir,
)
from core.store import AnnotationStore


def _format_item_line(idx: int, item: dict[str, Any]) -> str:
    t0 = format_timecode(float(item.get("time") or 0.0))
    f0 = int(item.get("frame") or 0)
    if item.get("end_time") is not None and item.get("end_frame") is not None:
        tc = f"{t0} -> {format_timecode(float(item['end_time']))} (F{f0}-F{int(item['end_frame'])})"
    else:
        tc = f"{t0} (Frame {f0})"
    extras = ""
    box = item.get("box")
    if isinstance(box, dict):
        extras += (
            f" · Box(x={float(box.get('x') or 0):.2f}, y={float(box.get('y') or 0):.2f}, "
            f"w={float(box.get('w') or 0):.2f}, h={float(box.get('h') or 0):.2f})"
        )
    arrow = item.get("arrow")
    if isinstance(arrow, dict):
        extras += (
            f" · Arrow({float(arrow.get('x1') or 0):.2f},{float(arrow.get('y1') or 0):.2f}"
            f" -> {float(arrow.get('x2') or 0):.2f},{float(arrow.get('y2') or 0):.2f})"
        )
    text = str(item.get("text") or "").strip()
    return f"{idx}. [{tc}{extras}] {text}"


def main() -> None:
    try:
        if hasattr(sys.stdin, "reconfigure"):
            sys.stdin.reconfigure(encoding="utf-8", errors="replace")
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        raw_in = sys.stdin.read()
        payload = json.loads(raw_in) if raw_in.strip() else {}
        conv_id = str(payload.get("conversationId") or "").strip()
        if not conv_id:
            print("{}")
            return

        data_dir = resolve_data_dir()
        sessions_file = data_dir / "sessions.json"
        if not sessions_file.exists():
            print("{}")
            return

        reg = SharedSessionRegistry(sessions_file)
        entry = reg.get_conversation_session(conv_id)
        if not isinstance(entry, dict):
            print("{}")
            return

        sid = str(entry.get("session_id") or "").strip()
        video_path = str(entry.get("video_path") or "").strip()
        if not sid or not video_path:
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
            # Clear stale delivered state so any reopened annotation re-injects properly!
            clear_hook_delivered(conv_id, data_dir)
            print("{}")
            return

        fingerprint = compute_open_fingerprint(sid, open_items)
        delivered = read_hook_delivered(data_dir)

        if delivered.get(conv_id) == fingerprint:
            print("{}")
            return

        last_input = str(payload.get("lastUserInput") or "")
        if "请处理我在视频中提交的" in last_input or "Please address the video annotations" in last_input:
            record_hook_delivered(conv_id, fingerprint, data_dir)
            print("{}")
            return

        lines = [_format_item_line(i + 1, item) for i, item in enumerate(open_items)]
        count = len(open_items)
        plural = "Comment" if count == 1 else "Comments"
        sys_msg = (
            f"[💬 {count} {plural} · {video_name}]\n"
            f"The user has {count} open video annotation(s) in Video Annotator for `{video_path}`:\n"
            + "\n".join(lines)
            + "\n\nCall `list_annotations` and `extract_annotation_frames` to inspect the exact frames, red boxes, and arrows, "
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
        serialized = json.dumps(out, ensure_ascii=False)
        sys.stdout.write(serialized + "\n")
        sys.stdout.flush()
        record_hook_delivered(conv_id, fingerprint, data_dir)
    except Exception:
        # Never block or fail a user turn on hook error
        print("{}")


if __name__ == "__main__":
    main()
