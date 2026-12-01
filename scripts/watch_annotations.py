#!/usr/bin/env python3
"""Block until a new or updated annotation is saved for a video, then print JSON and exit.

Designed for Antigravity's reactive background-task wakeup: run this script in the
background while the user annotates in the built-in browser; the moment they submit
a comment, this process exits with the exact new/updated annotation payload so the
agent immediately wakes up and surfaces the annotation in chat.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.store import annotations_path_for


def _snapshot(ann_path: Path) -> dict[str, dict[str, Any]]:
    if not ann_path.exists():
        return {}
    try:
        raw = json.loads(ann_path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    items = raw.get("annotations", []) if isinstance(raw, dict) else (raw if isinstance(raw, list) else [])
    out: dict[str, dict[str, Any]] = {}
    for item in items:
        if isinstance(item, dict) and item.get("id"):
            out[str(item["id"])] = item
    return out


def watch_next_change(
    video_path: str | Path,
    poll_interval: float = 0.25,
    timeout: float = 3600.0,
) -> dict[str, Any]:
    ann_path = annotations_path_for(video_path)
    baseline = _snapshot(ann_path)
    deadline = time.monotonic() + timeout

    while time.monotonic() < deadline:
        time.sleep(poll_interval)
        current = _snapshot(ann_path)
        added = [item for aid, item in current.items() if aid not in baseline]
        updated = [
            item
            for aid, item in current.items()
            if aid in baseline
            and (
                item.get("text") != baseline[aid].get("text")
                or item.get("time") != baseline[aid].get("time")
                or item.get("end_time") != baseline[aid].get("end_time")
                or item.get("box") != baseline[aid].get("box")
                or item.get("status") != baseline[aid].get("status")
            )
        ]
        deleted = [aid for aid in baseline if aid not in current]

        if added or updated or deleted:
            return {
                "event": "changed",
                "annotations_path": str(ann_path),
                "added": added,
                "updated": updated,
                "deleted": deleted,
                "total": len(current),
            }

    return {
        "event": "timeout",
        "annotations_path": str(ann_path),
        "added": [],
        "updated": [],
        "deleted": [],
        "total": len(baseline),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Wait for the next annotation change on a video.")
    parser.add_argument("video_path", help="Path to the video file being annotated.")
    parser.add_argument("--interval", type=float, default=0.25, help="Poll interval in seconds (default: 0.25).")
    parser.add_argument("--timeout", type=float, default=3600.0, help="Max wait seconds (default: 3600).")
    args = parser.parse_args()

    result = watch_next_change(args.video_path, poll_interval=args.interval, timeout=args.timeout)
    print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)


if __name__ == "__main__":
    main()
