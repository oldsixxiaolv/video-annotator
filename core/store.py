"""Persistent JSON storage for frame-accurate video annotations with cross-process locking."""

from __future__ import annotations

import contextlib
import json
import math
import os
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from core.filelock import atomic_replace, file_lock

SCHEMA_VERSION = "1.0"
VALID_STATUSES = {"open", "resolved"}

_INPROC_LOCKS_GUARD = threading.Lock()
_INPROC_LOCKS: dict[str, threading.Lock] = {}


class CorruptAnnotationsError(ValueError):
    """Raised when an existing annotations sidecar file contains invalid JSON."""


def _thread_lock_for(path: Path) -> threading.Lock:
    key = str(path.resolve())
    with _INPROC_LOCKS_GUARD:
        lock = _INPROC_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _INPROC_LOCKS[key] = lock
        return lock


def annotations_path_for(video_path: str | Path) -> Path:
    """Return the canonical sidecar annotation JSON path for a video file."""
    vp = Path(video_path).expanduser().resolve()
    return vp.with_name(f"{vp.stem}.annotations.json")


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _parse_finite_float(value: Any, field_name: str) -> float:
    if isinstance(value, bool):
        raise ValueError(f"Field '{field_name}' must be a number, not boolean.")
    try:
        f = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Field '{field_name}' must be a finite number.") from exc
    if not math.isfinite(f):
        raise ValueError(f"Field '{field_name}' must be finite.")
    return f


def _parse_nonneg_int(value: Any, field_name: str) -> int:
    if isinstance(value, bool):
        raise ValueError(f"Field '{field_name}' must be an integer, not boolean.")
    try:
        iv = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Field '{field_name}' must be an integer.") from exc
    if iv < 0:
        raise ValueError(f"Field '{field_name}' must be non-negative.")
    return iv


def _clamp01(value: Any, field_name: str) -> float:
    f = _parse_finite_float(value, field_name)
    return round(min(1.0, max(0.0, f)), 6)


def normalize_box(box: Any) -> dict[str, float] | None:
    """Validate and normalize a spatial bounding box to [0, 1] coordinates."""
    if box is None:
        return None
    if not isinstance(box, dict):
        raise ValueError("Field 'box' must be an object or null.")
    x = _clamp01(box.get("x"), "box.x")
    y = _clamp01(box.get("y"), "box.y")
    w = _clamp01(box.get("w"), "box.w")
    h = _clamp01(box.get("h"), "box.h")
    if w <= 0.0 or h <= 0.0:
        return None
    w = round(min(w, 1.0 - x), 6)
    h = round(min(h, 1.0 - y), 6)
    if w <= 0.0 or h <= 0.0:
        return None
    return {"x": x, "y": y, "w": w, "h": h}


def normalize_arrow(arrow: Any) -> dict[str, float] | None:
    """Validate and normalize a directional arrow (x1,y1 -> x2,y2) to [0, 1] coordinates."""
    if arrow is None:
        return None
    if not isinstance(arrow, dict):
        raise ValueError("Field 'arrow' must be an object or null.")
    x1 = _clamp01(arrow.get("x1"), "arrow.x1")
    y1 = _clamp01(arrow.get("y1"), "arrow.y1")
    x2 = _clamp01(arrow.get("x2"), "arrow.x2")
    y2 = _clamp01(arrow.get("y2"), "arrow.y2")
    if math.hypot(x2 - x1, y2 - y1) < 0.002:
        return None
    return {"x1": x1, "y1": y1, "x2": x2, "y2": y2}


def normalize_annotation(item: dict[str, Any], fps: float = 30.0) -> dict[str, Any]:
    """Validate and normalize an annotation record into the canonical v1 schema."""
    if not isinstance(item, dict):
        raise ValueError("Each annotation must be a JSON object.")

    start_raw = item.get("time", 0.0)
    start_time = max(0.0, round(_parse_finite_float(start_raw, "time"), 3))

    frame_raw = item.get("frame")
    if frame_raw is None:
        frame = int(round(start_time * fps))
    else:
        frame = _parse_nonneg_int(frame_raw, "frame")

    end_time_raw = item.get("end_time")
    end_time: float | None = None
    end_frame: int | None = None
    if end_time_raw is not None and end_time_raw != "":
        et = round(_parse_finite_float(end_time_raw, "end_time"), 3)
        if et > start_time:
            end_time = et
            ef_raw = item.get("end_frame")
            end_frame = _parse_nonneg_int(ef_raw, "end_frame") if ef_raw is not None else int(round(et * fps))

    status_raw = item.get("status")
    status = str(status_raw or "open").lower()
    if status not in VALID_STATUSES:
        raise ValueError(f"Invalid status '{status}'. Expected one of {sorted(VALID_STATUSES)}.")

    now = _utc_now()
    ann_id = str(item.get("id") or f"ann-{int(time.time() * 1000)}-{uuid.uuid4().hex[:6]}").strip()
    if not ann_id:
        ann_id = f"ann-{int(time.time() * 1000)}-{uuid.uuid4().hex[:6]}"

    return {
        "id": ann_id,
        "time": start_time,
        "frame": frame,
        "end_time": end_time,
        "end_frame": end_frame,
        "tag": str(item.get("tag") or "").strip(),
        "text": str(item.get("text") or "").strip(),
        "box": normalize_box(item.get("box")),
        "arrow": normalize_arrow(item.get("arrow")),
        "status": status,
        "resolution_note": str(item.get("resolution_note") or "").strip(),
        "created_at": str(item.get("created_at") or now),
        "updated_at": str(item.get("updated_at") or now),
    }


class AnnotationStore:
    """Manages locked, atomic reading and writing of a video's annotation JSON file."""

    def __init__(self, video_path: str | Path, fps: float = 30.0) -> None:
        self.video_path = Path(video_path).expanduser().resolve()
        self.fps = fps if fps > 0 else 30.0
        self.path = annotations_path_for(self.video_path)
        self._lock_path = self.path.with_name(f".{self.path.name}.lock")

    @contextlib.contextmanager
    def _exclusive_lock(self) -> Iterator[None]:
        """Serialize both in-process threads and separate processes across POSIX and Windows."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tlock = _thread_lock_for(self.path)
        with tlock:
            with file_lock(self._lock_path, exclusive=True):
                yield

    def _load_unlocked(self) -> dict[str, Any]:
        if not self.path.exists():
            return self._empty_document()

        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise CorruptAnnotationsError(
                f"Corrupt annotation sidecar JSON at {self.path} (left untouched): {exc}"
            ) from exc

        if isinstance(raw, list):
            items = [normalize_annotation(x, self.fps) for x in raw]
            doc = self._empty_document()
            doc["annotations"] = sorted(items, key=lambda a: (a["time"], a["created_at"]))
            return doc

        if not isinstance(raw, dict):
            raise CorruptAnnotationsError(
                f"Corrupt annotation sidecar at {self.path}: root JSON must be an object or list."
            )

        raw_items = raw.get("annotations", [])
        if not isinstance(raw_items, list):
            raise CorruptAnnotationsError(
                f"Corrupt annotation sidecar at {self.path}: 'annotations' must be a list."
            )
        items = [normalize_annotation(x, self.fps) for x in raw_items]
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

    @contextlib.contextmanager
    def _shared_read_lock(self) -> Iterator[None]:
        """Acquire a shared read lock when possible; fall back cleanly on read-only directories."""
        tlock = _thread_lock_for(self.path)
        with tlock:
            try:
                with file_lock(self._lock_path, exclusive=False):
                    yield
                    return
            except PermissionError:
                pass
            except OSError as exc:
                import errno
                if exc.errno not in (errno.EROFS, errno.EACCES, errno.EPERM):
                    raise
            yield

    def load_document(self) -> dict[str, Any]:
        """Load the full v1 annotation document; returns an empty document if none exists."""
        if not self.path.exists():
            return self._empty_document()
        with self._shared_read_lock():
            return self._load_unlocked()

    def list(self, status: str | None = None) -> list[dict[str, Any]]:
        """List annotations, optionally filtered by status ('open' or 'resolved')."""
        items = self.load_document()["annotations"]
        if status and status in VALID_STATUSES:
            return [a for a in items if a["status"] == status]
        return items

    def replace_all(self, annotations: list[dict[str, Any]]) -> dict[str, Any]:
        """Validate, normalize, sort, and atomically persist the full annotation list under lock."""
        if not isinstance(annotations, list):
            raise ValueError("Annotations payload must be a list.")
        normalized = [normalize_annotation(x, self.fps) for x in annotations]
        normalized.sort(key=lambda a: (a["time"], a["created_at"]))

        with self._exclusive_lock():
            existing = self._load_unlocked() if self.path.exists() else {}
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
        """Record an explicit batch-submit event under exclusive lock."""
        with self._exclusive_lock():
            doc = self._load_unlocked()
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
        """Update status ('open' or 'resolved') and optional resolution_note under lock."""
        if status not in VALID_STATUSES:
            raise ValueError(f"Invalid status '{status}'. Expected one of {sorted(VALID_STATUSES)}.")

        with self._exclusive_lock():
            doc = self._load_unlocked()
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
                f.flush()
                os.fsync(f.fileno())
            atomic_replace(tmp_name, self.path)
        except Exception:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
            raise
