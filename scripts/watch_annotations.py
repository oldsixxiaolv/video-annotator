#!/usr/bin/env python3
"""Block until the user explicitly clicks 'Submit to AI' in the Video Annotator workbench.

Adding/editing individual annotations saves quietly to disk without interrupting the
agent. Only an explicit batch submission (`POST /api/session/<sid>/submit`) updates
`last_submit.submit_id`, waking this watcher and returning all open annotations.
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


def _read_doc(ann_path: Path) -> dict[str, Any]:
    if not ann_path.exists():
        return {}
    try:
        raw = json.loads(ann_path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except Exception:
        return {}


def _submit_id(doc: dict[str, Any]) -> str | None:
    ls = doc.get("last_submit")
    if isinstance(ls, dict) and ls.get("submit_id"):
        return str(ls["submit_id"])
    return None


def watch_next_submit(
    video_path: str | Path,
    poll_interval: float = 0.25,
    timeout: float = 3600.0,
) -> dict[str, Any]:
    ann_path = annotations_path_for(video_path)
    baseline_id = _submit_id(_read_doc(ann_path))
    deadline = time.monotonic() + timeout

    while time.monotonic() < deadline:
        time.sleep(poll_interval)
        doc = _read_doc(ann_path)
        current_id = _submit_id(doc)
        if current_id and current_id != baseline_id:
            items = doc.get("annotations", [])
            open_items = [a for a in items if isinstance(a, dict) and a.get("status", "open") == "open"]
            return {
                "event": "submitted",
                "annotations_path": str(ann_path),
                "submit": doc.get("last_submit"),
                "open_count": len(open_items),
                "total": len(items),
                "annotations": open_items,
            }

    return {
        "event": "timeout",
        "annotations_path": str(ann_path),
        "submit": None,
        "open_count": 0,
        "total": len(_read_doc(ann_path).get("annotations", [])),
        "annotations": [],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Wait for an explicit batch Submit from Video Annotator.")
    parser.add_argument("video_path", help="Path to the video file being annotated.")
    parser.add_argument("--interval", type=float, default=0.25, help="Poll interval in seconds (default: 0.25).")
    parser.add_argument("--timeout", type=float, default=3600.0, help="Max wait seconds (default: 3600).")
    args = parser.parse_args()

    result = watch_next_submit(args.video_path, poll_interval=args.interval, timeout=args.timeout)
    print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)


if __name__ == "__main__":
    main()
