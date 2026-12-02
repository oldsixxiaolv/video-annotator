"""Video metadata probing via ffprobe (zero third-party dependencies)."""

from __future__ import annotations

import dataclasses
import json
import math
import re
import shutil
import subprocess
from dataclasses import asdict, dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class VideoMetadata:
    path: str
    name: str
    width: int
    height: int
    fps: float
    fps_rational: str
    duration: float
    total_frames: int
    codec: str
    has_audio: bool
    size_bytes: int
    fps_estimated: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> VideoMetadata:
        known = {f.name for f in dataclasses.fields(cls)}
        filtered = {k: v for k, v in (data or {}).items() if k in known}
        return cls(
            path=str(filtered.get("path") or ""),
            name=str(filtered.get("name") or ""),
            width=int(filtered.get("width") or 0),
            height=int(filtered.get("height") or 0),
            fps=float(filtered.get("fps") or 30.0),
            fps_rational=str(filtered.get("fps_rational") or "30/1"),
            duration=float(filtered.get("duration") or 0.0),
            total_frames=int(filtered.get("total_frames") or 0),
            codec=str(filtered.get("codec") or "unknown"),
            has_audio=bool(filtered.get("has_audio", False)),
            size_bytes=int(filtered.get("size_bytes") or 0),
            fps_estimated=bool(filtered.get("fps_estimated", False)),
        )


def parse_fps_with_flag(rate_str: str | None) -> tuple[float, bool]:
    """Parse an ffprobe rational frame-rate string and return (fps, is_estimated_fallback)."""
    if not rate_str or rate_str in ("0/0", "N/A"):
        return 30.0, True
    try:
        val = float(Fraction(rate_str))
        # Reject >= 1000 so Matroska/WebM 1/1000 timebase ('1000/1') falls back cleanly
        if not math.isfinite(val) or val <= 0 or val >= 1000:
            return 30.0, True
        return round(val, 6), False
    except (ValueError, ZeroDivisionError):
        return 30.0, True


def parse_fps(rate_str: str | None) -> float:
    """Parse an ffprobe rational frame-rate string such as '60/1' or '30000/1001'."""
    fps, _ = parse_fps_with_flag(rate_str)
    return fps


def _parse_positive_duration(raw: Any) -> float:
    if raw is None:
        return 0.0
    s = str(raw).strip()
    if not s or s.upper() == "N/A":
        return 0.0
    try:
        v = float(s)
        if math.isfinite(v) and v > 0:
            return v
    except ValueError:
        pass
    # Fallback for Matroska HH:MM:SS.nnnnnnnnn tags.DURATION
    m = re.match(r"^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$", s)
    if m:
        val = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
        if math.isfinite(val) and val > 0:
            return val
    return 0.0


def _extract_rotation_degrees(video_stream: dict[str, Any]) -> int:
    for sd in video_stream.get("side_data_list") or []:
        if isinstance(sd, dict) and sd.get("rotation") is not None:
            try:
                return int(round(abs(float(sd["rotation"])))) % 360
            except (TypeError, ValueError):
                pass
    tags = video_stream.get("tags") or {}
    if isinstance(tags, dict):
        rot_tag = tags.get("rotate") or tags.get("ROTATE")
        if rot_tag is not None:
            try:
                return int(round(abs(float(rot_tag)))) % 360
            except (TypeError, ValueError):
                pass
    return 0


def _probe_packet_duration_fallback(ffprobe: str, path: Path) -> tuple[float, int]:
    """Recover exact duration and packet count on headerless MediaRecorder WebM/MKV (<512 MiB)."""
    try:
        if path.stat().st_size > 512 * 1024 * 1024:
            return 0.0, 0
    except OSError:
        return 0.0, 0
    cmd = [
        ffprobe,
        "-v",
        "quiet",
        "-select_streams",
        "v:0",
        "-show_entries",
        "packet=pts_time,duration_time",
        "-of",
        "csv=p=0",
        str(path),
    ]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return 0.0, 0
    if proc.returncode != 0 or not proc.stdout:
        return 0.0, 0
    max_end = 0.0
    pkt_count = 0
    for line in proc.stdout.splitlines():
        parts = line.strip().split(",")
        if not parts or not parts[0]:
            continue
        pkt_count += 1
        pts = _parse_positive_duration(parts[0])
        dur = _parse_positive_duration(parts[1]) if len(parts) > 1 else 0.0
        if pts + dur > max_end:
            max_end = pts + dur
    return max_end, pkt_count


def probe_video(video_path: str | Path) -> VideoMetadata:
    """Probe a local video file with ffprobe and return structured display-oriented metadata."""
    path = Path(video_path).expanduser().resolve()
    if not path.exists() or not path.is_file():
        raise FileNotFoundError(f"Video file not found: {path}")

    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        raise RuntimeError("ffprobe not found in PATH. Please install ffmpeg.")

    cmd = [
        ffprobe,
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(path),
    ]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"ffprobe failed ({proc.returncode}): {proc.stderr.strip()}")

    data = json.loads(proc.stdout or "{}")
    streams = data.get("streams", [])
    fmt = data.get("format", {})

    # Prefer real video tracks over embedded static cover art (disposition.attached_pic == 1)
    video_stream = next(
        (
            s
            for s in streams
            if s.get("codec_type") == "video" and not (s.get("disposition") or {}).get("attached_pic")
        ),
        None,
    ) or next((s for s in streams if s.get("codec_type") == "video"), None)
    if not video_stream:
        raise ValueError(f"No video stream found in: {path}")

    has_audio = any(s.get("codec_type") == "audio" for s in streams)

    avg_raw = video_stream.get("avg_frame_rate")
    r_raw = video_stream.get("r_frame_rate")
    fps, est_avg = parse_fps_with_flag(avg_raw)
    if est_avg:
        fps, est_r = parse_fps_with_flag(r_raw)
        fps_estimated = est_r
        fps_raw = r_raw if not est_r else (avg_raw or r_raw or "0/0")
    else:
        fps_estimated = False
        fps_raw = avg_raw

    v_tags = video_stream.get("tags") if isinstance(video_stream.get("tags"), dict) else {}
    f_tags = fmt.get("tags") if isinstance(fmt.get("tags"), dict) else {}
    duration = (
        _parse_positive_duration(video_stream.get("duration"))
        or _parse_positive_duration(fmt.get("duration"))
        or _parse_positive_duration(v_tags.get("DURATION") or v_tags.get("duration"))
        or _parse_positive_duration(f_tags.get("DURATION") or f_tags.get("duration"))
    )

    pkt_count = 0
    if duration <= 0.0:
        duration, pkt_count = _probe_packet_duration_fallback(ffprobe, path)

    nb_frames_raw = video_stream.get("nb_frames")
    if nb_frames_raw and str(nb_frames_raw).isdigit():
        total_frames = int(nb_frames_raw)
    elif pkt_count > 0:
        total_frames = pkt_count
    else:
        total_frames = max(0, int(round(duration * fps)))

    width = int(video_stream.get("width") or 0)
    height = int(video_stream.get("height") or 0)
    if _extract_rotation_degrees(video_stream) % 180 == 90:
        width, height = height, width

    codec = str(video_stream.get("codec_name") or "unknown")

    return VideoMetadata(
        path=str(path),
        name=path.name,
        width=width,
        height=height,
        fps=fps,
        fps_rational=str(fps_raw),
        duration=round(duration, 6),
        total_frames=total_frames,
        codec=codec,
        has_audio=has_audio,
        size_bytes=path.stat().st_size,
        fps_estimated=fps_estimated,
    )
