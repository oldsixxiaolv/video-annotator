"""Shared cross-process session registry stored in Antigravity's plugin_data directory."""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from core.filelock import atomic_replace, file_lock
from core.probe import probe_video

SESSION_TOKEN_RE = re.compile(r"^[a-f0-9]{16,64}$")


def resolve_data_dir() -> Path:
    for env_key in ("VIDEO_ANNOTATOR_DATA_DIR", "PLUGIN_DATA"):
        val = (os.environ.get(env_key) or "").strip()
        if val:
            base = Path(val).expanduser().resolve()
            base.mkdir(parents=True, exist_ok=True)
            return base
    app_data = (os.environ.get("ANTIGRAVITY_APP_DATA_DIR") or "").strip()
    if app_data:
        base = Path(app_data).expanduser().resolve() / "plugin_data" / "video-annotator"
    else:
        base = Path.home() / ".gemini" / "antigravity" / "plugin_data" / "video-annotator"
    base.mkdir(parents=True, exist_ok=True)
    return base


def _default_registry_path() -> Path:
    return resolve_data_dir() / "sessions.json"


def mint_session_id() -> str:
    """Generate an unguessable 128-bit random hex capability token."""
    return secrets.token_hex(16)


def compute_open_fingerprint(sid: str, open_items: list[dict[str, Any]]) -> str:
    """Compute a deterministic fingerprint of open annotations for hook/submit deduplication."""
    fp_src = json.dumps(
        [
            {
                "id": a.get("id"),
                "time": a.get("time"),
                "frame": a.get("frame"),
                "end_time": a.get("end_time"),
                "end_frame": a.get("end_frame"),
                "tag": a.get("tag"),
                "box": a.get("box"),
                "arrow": a.get("arrow"),
                "text": a.get("text"),
            }
            for a in open_items
        ],
        ensure_ascii=False,
        sort_keys=True,
    )
    return f"{sid}:{hashlib.sha256(fp_src.encode('utf-8')).hexdigest()[:16]}"


def _write_hook_state_unlocked(ddir: Path, state_file: Path, delivered: dict[str, str]) -> None:
    payload = json.dumps(delivered, ensure_ascii=False, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".hook_", suffix=".tmp", dir=str(ddir))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        atomic_replace(tmp_name, state_file)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def read_hook_delivered(data_dir: Path | None = None) -> dict[str, str]:
    ddir = data_dir or resolve_data_dir()
    state_file = ddir / "hook_delivered.json"
    lock_path = ddir / "hook_delivered.json.lock"
    if not state_file.exists():
        return {}
    with file_lock(lock_path, exclusive=False):
        try:
            loaded = json.loads(state_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                return {str(k): str(v) for k, v in loaded.items()}
        except (OSError, json.JSONDecodeError):
            pass
    return {}


def record_hook_delivered(conv_id: str, fingerprint: str, data_dir: Path | None = None) -> None:
    clean_conv = str(conv_id or "").strip()
    if not clean_conv:
        return
    ddir = data_dir or resolve_data_dir()
    ddir.mkdir(parents=True, exist_ok=True)
    state_file = ddir / "hook_delivered.json"
    lock_path = ddir / "hook_delivered.json.lock"
    with file_lock(lock_path, exclusive=True):
        delivered: dict[str, str] = {}
        if state_file.exists():
            try:
                loaded = json.loads(state_file.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    delivered = {str(k): str(v) for k, v in loaded.items()}
            except (OSError, json.JSONDecodeError):
                delivered = {}
        delivered[clean_conv] = fingerprint
        _write_hook_state_unlocked(ddir, state_file, delivered)


def clear_hook_delivered(conv_id: str, data_dir: Path | None = None) -> None:
    """Clear stored hook fingerprint for conv_id when open annotations drop to zero."""
    clean_conv = str(conv_id or "").strip()
    if not clean_conv:
        return
    ddir = data_dir or resolve_data_dir()
    state_file = ddir / "hook_delivered.json"
    if not state_file.exists():
        return
    lock_path = ddir / "hook_delivered.json.lock"
    with file_lock(lock_path, exclusive=True):
        try:
            loaded = json.loads(state_file.read_text(encoding="utf-8"))
            if not isinstance(loaded, dict) or clean_conv not in loaded:
                return
            delivered = {str(k): str(v) for k, v in loaded.items() if str(k) != clean_conv}
        except (OSError, json.JSONDecodeError):
            return
        _write_hook_state_unlocked(ddir, state_file, delivered)


def clear_hook_delivered_for_session(sid: str, data_dir: Path | None = None) -> None:
    """Clear stored fingerprints matching `<sid>:*` when a session's open items hit zero."""
    clean_sid = str(sid or "").strip()
    if not clean_sid:
        return
    ddir = data_dir or resolve_data_dir()
    state_file = ddir / "hook_delivered.json"
    if not state_file.exists():
        return
    prefix = f"{clean_sid}:"
    lock_path = ddir / "hook_delivered.json.lock"
    with file_lock(lock_path, exclusive=True):
        try:
            loaded = json.loads(state_file.read_text(encoding="utf-8"))
            if not isinstance(loaded, dict):
                return
            delivered = {
                str(k): str(v)
                for k, v in loaded.items()
                if not str(v).startswith(prefix)
            }
            if len(delivered) == len(loaded):
                return
        except (OSError, json.JSONDecodeError):
            return
        _write_hook_state_unlocked(ddir, state_file, delivered)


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
            atomic_replace(tmp_name, self.path)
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
        for_compare: bool = False,
    ) -> dict[str, Any]:
        raw_p = Path(video_path).expanduser()
        if raw_p.is_symlink():
            raise ValueError(f"Refusing to register symbolic link as video session: {raw_p}")
        resolved = raw_p.resolve()
        resolved_str = str(resolved)
        meta = probe_video(resolved)
        now = _now_iso()

        with file_lock(self.lock_path, exclusive=True):
            doc = self._read_unlocked()
            sessions_map = doc.setdefault("sessions", {})
            sid = session_id if (session_id and SESSION_TOKEN_RE.match(session_id)) else None
            if not sid:
                for existing_sid, existing_entry in sessions_map.items():
                    if (
                        isinstance(existing_entry, dict)
                        and existing_entry.get("video_path") == resolved_str
                        and SESSION_TOKEN_RE.match(str(existing_sid))
                    ):
                        sid = str(existing_sid)
                        break
            if not sid:
                sid = mint_session_id()
                while sid in sessions_map:
                    sid = mint_session_id()

            entry = {
                "session_id": sid,
                "video_path": resolved_str,
                "meta": meta.to_dict(),
                "opened_at": now,
            }
            sessions_map[sid] = entry
            if not for_compare:
                doc["latest_session_id"] = sid
                if conversation_id and str(conversation_id).strip():
                    doc.setdefault("conversations", {})[str(conversation_id).strip()] = sid
            doc["updated_at"] = now
            self._write_unlocked(doc)
        return entry

    def bind_conversation(self, conversation_id: str, session_id: str) -> None:
        """Bind a conversation ID to an already-registered session ID under lock."""
        clean_conv = str(conversation_id or "").strip()
        clean_sid = str(session_id or "").strip()
        if not clean_conv or not SESSION_TOKEN_RE.match(clean_sid):
            return
        with file_lock(self.lock_path, exclusive=True):
            doc = self._read_unlocked()
            if clean_sid not in (doc.get("sessions") or {}):
                return
            convs = doc.setdefault("conversations", {})
            if convs.get(clean_conv) == clean_sid:
                return
            convs[clean_conv] = clean_sid
            doc["updated_at"] = _now_iso()
            self._write_unlocked(doc)

    def get_conversation_session(self, conversation_id: str) -> dict[str, Any] | None:
        """Look up the active session entry bound to conversation_id under shared lock."""
        clean_conv = str(conversation_id or "").strip()
        if not clean_conv:
            return None
        with file_lock(self.lock_path, exclusive=False):
            doc = self._read_unlocked()
        sid = (doc.get("conversations") or {}).get(clean_conv)
        if not sid:
            return None
        entry = (doc.get("sessions") or {}).get(sid)
        if not isinstance(entry, dict):
            return None
        vpath = Path(entry.get("video_path", ""))
        if vpath.is_symlink() or not vpath.is_file():
            return None
        return {**entry, "session_id": sid}

    def get_session(self, session_id: str | None = None) -> dict[str, Any] | None:
        with file_lock(self.lock_path, exclusive=False):
            doc = self._read_unlocked()
        sid = session_id or doc.get("latest_session_id")
        if not sid:
            return None
        entry = doc.get("sessions", {}).get(sid)
        if not isinstance(entry, dict):
            return None
        vpath = Path(entry.get("video_path", ""))
        if vpath.is_symlink() or not vpath.is_file():
            return None
        meta = dict(entry.get("meta") or {})
        try:
            meta["size_bytes"] = vpath.stat().st_size
        except OSError:
            pass
        return {**entry, "meta": meta}

    def list_sessions(self, conversation_id: str | None = None) -> dict[str, Any]:
        with file_lock(self.lock_path, exclusive=False):
            doc = self._read_unlocked()
        sessions_map = doc.get("sessions") or {}
        convs_map = doc.get("conversations") or {}
        valid: list[dict[str, Any]] = []
        valid_ids: set[str] = set()
        for sid, entry in sessions_map.items():
            if not isinstance(entry, dict):
                continue
            vpath = Path(entry.get("video_path", ""))
            if vpath.is_symlink() or not vpath.is_file():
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
