"""Video metadata probing via ffprobe (zero third-party dependencies)."""

from __future__ import annotations

import json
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

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def parse_fps(rate_str: str | None) -> float:
    """Parse an ffprobe rational frame-rate string such as '60/1' or '30000/1001'."""
    if not rate_str or rate_str in ("0/0", "N/A"):
        return 30.0
    try:
        val = float(Fraction(rate_str))
        if val <= 0 or val > 1000:
            return 30.0
        return round(val, 6)
    except (ValueError, ZeroDivisionError):
        return 30.0


def probe_video(video_path: str | Path) -> VideoMetadata:
    """Probe a local video file with ffprobe and return structured metadata."""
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
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"ffprobe failed ({proc.returncode}): {proc.stderr.strip()}")

    data = json.loads(proc.stdout or "{}")
    streams = data.get("streams", [])
    fmt = data.get("format", {})

    video_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
    if not video_stream:
        raise ValueError(f"No video stream found in: {path}")

    has_audio = any(s.get("codec_type") == "audio" for s in streams)

    fps_raw = video_stream.get("avg_frame_rate")
    if not fps_raw or fps_raw == "0/0":
        fps_raw = video_stream.get("r_frame_rate") or "30/1"
    fps = parse_fps(fps_raw)

    duration_raw = video_stream.get("duration") or fmt.get("duration") or "0"
    try:
        duration = float(duration_raw)
    except ValueError:
        duration = 0.0

    nb_frames_raw = video_stream.get("nb_frames")
    if nb_frames_raw and str(nb_frames_raw).isdigit():
        total_frames = int(nb_frames_raw)
    else:
        total_frames = max(0, int(round(duration * fps)))

    width = int(video_stream.get("width") or 0)
    height = int(video_stream.get("height") or 0)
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
    )
