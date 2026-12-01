"""Persistent JSON storage for frame-accurate video annotations."""

from __future__ import annotations

import json
import os
import tempfile
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "1.0"
VALID_STATUSES = {"open", "resolved"}


def annotations_path_for(video_path: str | Path) -> Path:
    """Return the canonical sidecar annotation JSON path for a video file."""
    vp = Path(video_path).expanduser().resolve()
    return vp.with_name(f"{vp.stem}.annotations.json")


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _clamp01(value: Any) -> float:
    try:
        f = float(value)
    except (TypeError, ValueError):
        return 0.0
    return round(min(1.0, max(0.0, f)), 6)


def normalize_box(box: Any) -> dict[str, float] | None:
    """Validate and normalize a spatial bounding box to [0, 1] coordinates."""
    if not isinstance(box, dict):
        return None
    x = _clamp01(box.get("x"))
    y = _clamp01(box.get("y"))
    w = _clamp01(box.get("w"))
    h = _clamp01(box.get("h"))
    if w <= 0.0 or h <= 0.0:
        return None
    w = round(min(w, 1.0 - x), 6)
    h = round(min(h, 1.0 - y), 6)
    if w <= 0.0 or h <= 0.0:
        return None
    return {"x": x, "y": y, "w": w, "h": h}


def normalize_annotation(item: dict[str, Any], fps: float = 30.0) -> dict[str, Any]:
    """Normalize an annotation record into the canonical v1 schema."""
    start_time = max(0.0, round(float(item.get("time", 0.0)), 3))
    frame = item.get("frame")
    if frame is None:
        frame = int(round(start_time * fps))
    else:
        frame = max(0, int(frame))

    end_time_raw = item.get("end_time")
    end_time: float | None = None
    end_frame: int | None = None
    if end_time_raw is not None and end_time_raw != "":
        et = round(float(end_time_raw), 3)
        if et > start_time:
            end_time = et
            ef_raw = item.get("end_frame")
            end_frame = int(ef_raw) if ef_raw is not None else int(round(et * fps))

    status = str(item.get("status") or "open").lower()
    if status not in VALID_STATUSES:
        status = "open"

    now = _utc_now()
    ann_id = str(item.get("id") or f"ann-{int(time.time() * 1000)}-{uuid.uuid4().hex[:6]}")

    return {
        "id": ann_id,
        "time": start_time,
        "frame": frame,
        "end_time": end_time,
        "end_frame": end_frame,
        "tag": str(item.get("tag") or "").strip(),
        "text": str(item.get("text") or "").strip(),
        "box": normalize_box(item.get("box")),
        "status": status,
        "resolution_note": str(item.get("resolution_note") or "").strip(),
        "created_at": str(item.get("created_at") or now),
        "updated_at": str(item.get("updated_at") or now),
    }


class AnnotationStore:
    """Manages reading and atomic writing of a video's annotation JSON file."""

    def __init__(self, video_path: str | Path, fps: float = 30.0) -> None:
        self.video_path = Path(video_path).expanduser().resolve()
        self.fps = fps if fps > 0 else 30.0
        self.path = annotations_path_for(self.video_path)

    def load_document(self) -> dict[str, Any]:
        """Load the full v1 annotation document; returns an empty document if none exists."""
        if not self.path.exists():
            return self._empty_document()

        raw = json.loads(self.path.read_text(encoding="utf-8"))
        # Support migrating a plain list (e.g., from legacy JSON) cleanly.
        if isinstance(raw, list):
            items = [normalize_annotation(x, self.fps) for x in raw if isinstance(x, dict)]
            doc = self._empty_document()
            doc["annotations"] = sorted(items, key=lambda a: (a["time"], a["created_at"]))
            return doc

        if not isinstance(raw, dict):
            return self._empty_document()

        raw_items = raw.get("annotations", [])
        items = [normalize_annotation(x, self.fps) for x in raw_items if isinstance(x, dict)]
        items.sort(key=lambda a: (a["time"], a["created_at"]))
        return {
            "schema_version": SCHEMA_VERSION,
            "video": {
                "name": self.video_path.name,
                "path": str(self.video_path),
                "fps": self.fps,
            },
            "updated_at": str(raw.get("updated_at") or _utc_now()),
            "last_submit": raw.get("last_submit"),
            "annotations": items,
        }

    def list(self, status: str | None = None) -> list[dict[str, Any]]:
        """List annotations, optionally filtered by status ('open' or 'resolved')."""
        items = self.load_document()["annotations"]
        if status and status in VALID_STATUSES:
            return [a for a in items if a["status"] == status]
        return items

    def replace_all(self, annotations: list[dict[str, Any]]) -> dict[str, Any]:
        """Validate, normalize, sort, and atomically persist the full annotation list."""
        existing = self.load_document() if self.path.exists() else {}
        normalized = [normalize_annotation(x, self.fps) for x in annotations if isinstance(x, dict)]
        normalized.sort(key=lambda a: (a["time"], a["created_at"]))
        doc = {
            "schema_version": SCHEMA_VERSION,
            "video": {
                "name": self.video_path.name,
                "path": str(self.video_path),
                "fps": self.fps,
            },
            "updated_at": _utc_now(),
            "last_submit": existing.get("last_submit"),
            "annotations": normalized,
        }
        self._atomic_write(doc)
        return doc

    def mark_submitted(self, note: str = "") -> dict[str, Any]:
        """Record an explicit batch-submit event so the agent wakes up only when the user clicks Submit."""
        doc = self.load_document()
        open_items = [a for a in doc["annotations"] if a["status"] == "open"]
        submit_info = {
            "submit_id": f"sub-{int(time.time() * 1000)}-{uuid.uuid4().hex[:6]}",
            "submitted_at": _utc_now(),
            "open_count": len(open_items),
            "annotation_ids": [a["id"] for a in open_items],
            "note": note.strip(),
        }
        doc["last_submit"] = submit_info
        doc["updated_at"] = submit_info["submitted_at"]
        self._atomic_write(doc)
        return submit_info

    def update_status(
        self,
        annotation_id: str,
        status: str,
        resolution_note: str = "",
    ) -> dict[str, Any]:
        """Update status ('open' or 'resolved') and optional resolution_note for one annotation."""
        if status not in VALID_STATUSES:
            raise ValueError(f"Invalid status '{status}'. Expected one of {sorted(VALID_STATUSES)}.")

        doc = self.load_document()
        found = None
        for item in doc["annotations"]:
            if item["id"] == annotation_id:
                item["status"] = status
                if resolution_note is not None:
                    item["resolution_note"] = resolution_note.strip()
                item["updated_at"] = _utc_now()
                found = item
                break

        if found is None:
            raise KeyError(f"Annotation not found: {annotation_id}")

        doc["updated_at"] = _utc_now()
        self._atomic_write(doc)
        return found

    def _empty_document(self) -> dict[str, Any]:
        return {
            "schema_version": SCHEMA_VERSION,
            "video": {
                "name": self.video_path.name,
                "path": str(self.video_path),
                "fps": self.fps,
            },
            "updated_at": _utc_now(),
            "last_submit": None,
            "annotations": [],
        }

    def _atomic_write(self, doc: dict[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
        fd, tmp_name = tempfile.mkstemp(prefix=".ann_", suffix=".tmp", dir=str(self.path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(payload)
            os.replace(tmp_name, self.path)
        except Exception:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
            raise
