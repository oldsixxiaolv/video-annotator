#!/usr/bin/env python3
"""Block until the user explicitly clicks 'Send to AI' in the Video Annotator workbench.

Adding/editing individual annotations saves quietly to disk without interrupting the
agent. Only an explicit batch submission (`POST /api/session/<sid>/submit`) updates
`last_submit.submit_id`, waking this watcher (exit code 0) with all open annotations.
Exits with code 2 on timeout.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.store import annotations_path_for


def _read_doc(ann_path: Path) -> dict[str, Any] | None:
    """Read sidecar JSON; returns None on transient read/JSON errors so watcher retries safely."""
    if not ann_path.exists():
        return {}
    try:
        raw = json.loads(ann_path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return None


def _safe_annotations_list(doc: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not isinstance(doc, dict):
        return []
    raw_items = doc.get("annotations")
    if not isinstance(raw_items, list):
        return []
    return [a for a in raw_items if isinstance(a, dict)]


def _submit_id(doc: dict[str, Any] | None) -> str | None:
    if not isinstance(doc, dict):
        return None
    ls = doc.get("last_submit")
    if isinstance(ls, dict) and ls.get("submit_id"):
        return str(ls["submit_id"])
    return None


def watch_next_submit(
    video_path: str | Path,
    poll_interval: float = 0.25,
    timeout: float = 3600.0,
) -> dict[str, Any]:
    if not math.isfinite(poll_interval) or poll_interval <= 0:
        raise ValueError("poll_interval must be finite and > 0")
    if not math.isfinite(timeout) or timeout < 0:
        raise ValueError("timeout must be finite and >= 0")

    ann_path = annotations_path_for(video_path)
    deadline = time.monotonic() + timeout
    initial_doc = _read_doc(ann_path)
    while initial_doc is None and time.monotonic() < deadline:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(poll_interval, remaining))
        initial_doc = _read_doc(ann_path)
    baseline_id = _submit_id(initial_doc)

    while time.monotonic() < deadline:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(poll_interval, remaining))
        doc = _read_doc(ann_path)
        if doc is None:
            continue
        current_id = _submit_id(doc)
        if current_id and current_id != baseline_id:
            items = _safe_annotations_list(doc)
            open_items = [a for a in items if a.get("status", "open") == "open"]
            return {
                "event": "submitted",
                "annotations_path": str(ann_path),
                "submit": doc.get("last_submit"),
                "open_count": len(open_items),
                "total": len(items),
                "annotations": open_items,
            }

    final_items = _safe_annotations_list(_read_doc(ann_path))
    return {
        "event": "timeout",
        "annotations_path": str(ann_path),
        "submit": None,
        "open_count": len([a for a in final_items if a.get("status", "open") == "open"]),
        "total": len(final_items),
        "annotations": [],
    }


def _positive_float(raw: str) -> float:
    val = float(raw)
    if not math.isfinite(val) or val <= 0:
        raise argparse.ArgumentTypeError("must be finite and > 0")
    return val


def _nonneg_float(raw: str) -> float:
    val = float(raw)
    if not math.isfinite(val) or val < 0:
        raise argparse.ArgumentTypeError("must be finite and >= 0")
    return val


def main() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description="Wait for an explicit batch Submit from Video Annotator.")
    parser.add_argument("video_path", help="Path to the video file being annotated.")
    parser.add_argument(
        "--interval",
        type=_positive_float,
        default=0.25,
        help="Poll interval in seconds, > 0 (default: 0.25).",
    )
    parser.add_argument(
        "--timeout",
        type=_nonneg_float,
        default=3600.0,
        help="Max wait seconds, >= 0 (default: 3600).",
    )
    args = parser.parse_args()

    result = watch_next_submit(args.video_path, poll_interval=args.interval, timeout=args.timeout)
    print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)
    if result.get("event") != "submitted":
        sys.exit(2)


if __name__ == "__main__":
    main()
