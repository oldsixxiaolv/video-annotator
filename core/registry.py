"""Shared cross-process session registry stored in Antigravity's plugin_data directory."""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from core.probe import probe_video


def _default_registry_path() -> Path:
    env_dir = os.environ.get("VIDEO_ANNOTATOR_DATA_DIR", "").strip()
    if env_dir:
        base = Path(env_dir).expanduser().resolve()
    else:
        app_data = os.environ.get("ANTIGRAVITY_APP_DATA_DIR", "").strip()
        if app_data:
            base = Path(app_data).expanduser().resolve() / "plugin_data" / "video-annotator"
        else:
            base = Path.home() / ".gemini" / "antigravity" / "plugin_data" / "video-annotator"
    base.mkdir(parents=True, exist_ok=True)
    return base / "sessions.json"


def deterministic_session_id(video_path: str | Path) -> str:
    resolved = str(Path(video_path).expanduser().resolve())
    return hashlib.sha256(f"video-annotator:v1:{resolved}".encode("utf-8")).hexdigest()[:32]


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class SharedSessionRegistry:
    """File-locked registry shared between the MCP server and the Antigravity Sidecar."""

    def __init__(self, registry_path: str | Path | None = None) -> None:
        self.path = Path(registry_path).expanduser().resolve() if registry_path else _default_registry_path()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.lock_path = self.path.with_suffix(".json.lock")

    def _read_unlocked(self) -> dict[str, Any]:
        if not self.path.exists():
            return {"latest_session_id": None, "conversations": {}, "sessions": {}}
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("sessions"), dict):
                raw.setdefault("conversations", {})
                return raw
        except (OSError, json.JSONDecodeError):
            pass
        return {"latest_session_id": None, "conversations": {}, "sessions": {}}

    def _write_unlocked(self, doc: dict[str, Any]) -> None:
        payload = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
        fd, tmp_name = tempfile.mkstemp(prefix=".sessions_", suffix=".tmp", dir=str(self.path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_name, self.path)
        finally:
            if os.path.exists(tmp_name):
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass

    def register_video(
        self,
        video_path: str | Path,
        session_id: str | None = None,
        conversation_id: str | None = None,
    ) -> dict[str, Any]:
        resolved = Path(video_path).expanduser().resolve()
        meta = probe_video(resolved)
        sid = session_id or deterministic_session_id(resolved)
        entry = {
            "session_id": sid,
            "video_path": str(resolved),
            "meta": meta.to_dict(),
            "opened_at": _now_iso(),
        }
        with open(self.lock_path, "a+", encoding="utf-8") as lockf:
            fcntl.flock(lockf.fileno(), fcntl.LOCK_EX)
            try:
                doc = self._read_unlocked()
                doc.setdefault("sessions", {})[sid] = entry
                doc["latest_session_id"] = sid
                if conversation_id and str(conversation_id).strip():
                    doc.setdefault("conversations", {})[str(conversation_id).strip()] = sid
                doc["updated_at"] = entry["opened_at"]
                self._write_unlocked(doc)
            finally:
                fcntl.flock(lockf.fileno(), fcntl.LOCK_UN)
        return entry

    def get_session(self, session_id: str | None = None) -> dict[str, Any] | None:
        with open(self.lock_path, "a+", encoding="utf-8") as lockf:
            fcntl.flock(lockf.fileno(), fcntl.LOCK_SH)
            try:
                doc = self._read_unlocked()
            finally:
                fcntl.flock(lockf.fileno(), fcntl.LOCK_UN)
        sid = session_id or doc.get("latest_session_id")
        if not sid:
            return None
        entry = doc.get("sessions", {}).get(sid)
        if not isinstance(entry, dict):
            return None
        vpath = Path(entry.get("video_path", ""))
        if not vpath.is_file():
            return None
        # Refresh size_bytes in case the video was re-rendered in place
        meta = dict(entry.get("meta") or {})
        try:
            meta["size_bytes"] = vpath.stat().st_size
        except OSError:
            pass
        return {**entry, "meta": meta}

    def list_sessions(self, conversation_id: str | None = None) -> dict[str, Any]:
        with open(self.lock_path, "a+", encoding="utf-8") as lockf:
            fcntl.flock(lockf.fileno(), fcntl.LOCK_SH)
            try:
                doc = self._read_unlocked()
            finally:
                fcntl.flock(lockf.fileno(), fcntl.LOCK_UN)
        sessions_map = doc.get("sessions") or {}
        convs_map = doc.get("conversations") or {}
        valid: list[dict[str, Any]] = []
        valid_ids: set[str] = set()
        for sid, entry in sessions_map.items():
            if not isinstance(entry, dict):
                continue
            vpath = Path(entry.get("video_path", ""))
            if not vpath.is_file():
                continue
            valid_ids.add(sid)
            m = entry.get("meta") or {}
            valid.append(
                {
                    "session_id": sid,
                    "video_path": str(vpath),
                    "name": m.get("name") or vpath.name,
                    "duration": m.get("duration", 0),
                    "fps": m.get("fps", 30),
                    "width": m.get("width", 1920),
                    "height": m.get("height", 1080),
                    "opened_at": entry.get("opened_at", ""),
                }
            )
        valid.sort(key=lambda x: x.get("opened_at", ""))
        latest = doc.get("latest_session_id")
        if latest and latest not in valid_ids:
            latest = valid[-1]["session_id"] if valid else None
        conv_key = str(conversation_id or "").strip()
        conv_sid = convs_map.get(conv_key) if conv_key else None
        if conv_sid and conv_sid not in valid_ids:
            conv_sid = None
        return {
            "latest_session_id": latest,
            "conversation_session_id": conv_sid,
            "updated_at": doc.get("updated_at"),
            "sessions": valid,
        }
