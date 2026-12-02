"""Bounded-memory streaming audio waveform peak extraction via FFmpeg PCM pipe."""

from __future__ import annotations

import array
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from core.filelock import atomic_replace


def extract_waveform_peaks(
    video_path: str | Path,
    num_bars: int = 160,
    cache_dir: str | Path | None = None,
) -> dict[str, Any]:
    """Extract normalized [0..1] amplitude bars in streaming 16 KiB chunks (<256 KB RAM)."""
    vp = Path(video_path).expanduser().resolve()
    if not vp.is_file():
        raise FileNotFoundError(f"Video file not found: {vp}")

    bars = max(16, min(512, int(num_bars)))
    st = vp.stat()
    cache_file: Path | None = None
    if cache_dir is not None:
        cdir = Path(cache_dir).expanduser().resolve()
        cdir.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256(f"{vp}:{st.st_size}:{st.st_mtime_ns}:{bars}".encode("utf-8")).hexdigest()[:24]
        cache_file = cdir / f"wf_{digest}.json"
        if cache_file.is_file():
            try:
                cached = json.loads(cache_file.read_text(encoding="utf-8"))
                if isinstance(cached, dict) and isinstance(cached.get("peaks"), list):
                    return cached
            except (OSError, json.JSONDecodeError):
                pass

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return {"has_audio": False, "bars": bars, "peaks": []}

    cmd = [
        ffmpeg,
        "-v",
        "quiet",
        "-i",
        str(vp),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "1000",
        "-f",
        "s16le",
        "-",
    ]

    block_peaks: list[int] = []
    carry = b""
    deadline = time.monotonic() + 90.0
    timed_out = False

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        assert proc.stdout is not None
        while True:
            if time.monotonic() > deadline:
                timed_out = True
                proc.kill()
                break
            chunk = proc.stdout.read(16384)
            if not chunk:
                break
            buf = carry + chunk
            if len(buf) % 2 == 1:
                carry = buf[-1:]
                buf = buf[:-1]
            else:
                carry = b""
            if not buf:
                continue
            arr = array.array("h")
            arr.frombytes(buf)
            if sys.byteorder != "little":
                arr.byteswap()
            lo = min(arr)
            hi = max(arr)
            block_peaks.append(max(abs(int(lo)), abs(int(hi))))
    finally:
        if proc.stdout is not None:
            proc.stdout.close()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)

    if timed_out or proc.returncode != 0 or not block_peaks:
        result: dict[str, Any] = {"has_audio": False, "bars": bars, "peaks": []}
    else:
        total = len(block_peaks)
        raw_peaks: list[int] = []
        for i in range(bars):
            start = (i * total) // bars
            end = ((i + 1) * total) // bars
            if end <= start:
                end = min(total, start + 1)
            raw_peaks.append(max(block_peaks[start:end], default=0))
        ceiling = max(max(raw_peaks, default=0), 1200)
        peaks = [round(min(1.0, p / ceiling), 3) for p in raw_peaks]
        has_signal = any(p > 0.005 for p in peaks)
        result = {"has_audio": has_signal, "bars": len(peaks), "peaks": peaks if has_signal else []}

    if cache_file is not None and not timed_out:
        fd, tmp_name = tempfile.mkstemp(prefix=".wf_", suffix=".tmp", dir=str(cache_file.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(result, fh)
                fh.flush()
                os.fsync(fh.fileno())
            atomic_replace(tmp_name, cache_file)
        except OSError:
            pass
        finally:
            if os.path.exists(tmp_name):
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass

    return result
