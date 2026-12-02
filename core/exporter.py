"""Export annotations to Markdown, SRT, annotated keyframe PNGs, and burned-in MP4."""

from __future__ import annotations

import math
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from core.probe import VideoMetadata

_FILTER_FLAG_CACHE: dict[str, str] = {}


def _split_time_ms(seconds: float) -> tuple[int, int, int, int]:
    total_ms = int(round(max(0.0, float(seconds or 0.0)) * 1000.0))
    ms = total_ms % 1000
    total_s = total_ms // 1000
    s = total_s % 60
    total_m = total_s // 60
    m = total_m % 60
    h = total_m // 60
    return h, m, s, ms


def format_timecode(seconds: float) -> str:
    h, m, s, ms = _split_time_ms(seconds)
    if h > 0:
        return f"{h:02d}:{m:02d}:{s:02d}.{ms:03d}"
    return f"{m:02d}:{s:02d}.{ms:03d}"


def format_srt_time(seconds: float) -> str:
    h, m, s, ms = _split_time_ms(seconds)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def _collapse_srt_text(text: str) -> str:
    """Collapse newlines/excess whitespace so multi-line notes never break SRT cue boundaries."""
    return re.sub(r"\s+", " ", str(text or "")).strip()


def confine_to_parent(target_path: str | Path, base_dir: Path) -> Path:
    """Resolve target_path and enforce that it resides strictly inside base_dir."""
    raw_target = Path(target_path).expanduser()
    if raw_target.is_symlink():
        raise ValueError(f"Output path must not be a symbolic link: {raw_target}")
    resolved_base = base_dir.expanduser().resolve()
    resolved_target = raw_target.resolve()
    if resolved_target == resolved_base:
        raise ValueError(f"Output path must be a file inside {resolved_base}, not the directory itself.")
    try:
        resolved_target.relative_to(resolved_base)
    except ValueError as exc:
        raise ValueError(
            f"Output path must stay inside the video directory ({resolved_base}): {resolved_target}"
        ) from exc
    return resolved_target


def _format_region_label(a: dict[str, Any]) -> str:
    parts: list[str] = []
    box = a.get("box")
    if isinstance(box, dict):
        parts.append(f"x={box['x']:.2f}, y={box['y']:.2f}, w={box['w']:.2f}, h={box['h']:.2f}")
    arrow = a.get("arrow")
    if isinstance(arrow, dict):
        parts.append(
            f"Arrow({arrow['x1']:.2f},{arrow['y1']:.2f} → {arrow['x2']:.2f},{arrow['y2']:.2f})"
        )
    return " ; ".join(parts) if parts else "—"


def render_markdown(meta: VideoMetadata, annotations: list[dict[str, Any]]) -> str:
    lines = [
        f"# Video Annotations — {meta.name}",
        "",
        f"- **Resolution**: {meta.width}×{meta.height} @ {meta.fps:g} fps",
        f"- **Duration**: {format_timecode(meta.duration)} ({meta.total_frames} frames)",
        f"- **Total Annotations**: {len(annotations)}",
        "",
        "| # | Timecode | Frame | Status | Box / Arrow | Comment |",
        "|---:|---|---:|---|---|---|",
    ]
    for idx, a in enumerate(annotations, 1):
        tc = format_timecode(a["time"])
        if a.get("end_time"):
            tc = f"{tc} → {format_timecode(a['end_time'])}"
        fr = str(a["frame"])
        if a.get("end_frame"):
            fr = f"{fr}–{a['end_frame']}"
        region_str = _format_region_label(a)
        text = a.get("text", "").replace("\n", "<br>").replace("|", "\\|")
        note = a.get("resolution_note", "").replace("\n", "<br>").replace("|", "\\|")
        if note:
            text = f"{text}<br>*(Resolved: {note})*"
        lines.append(
            f"| {idx} | `{tc}` | `{fr}` | `{a.get('status', 'open')}` | `{region_str}` | {text} |"
        )
    lines.append("")
    return "\n".join(lines)


def render_srt(meta: VideoMetadata, annotations: list[dict[str, Any]]) -> str:
    blocks: list[str] = []
    for idx, a in enumerate(annotations, 1):
        start = float(a["time"])
        end = float(a["end_time"]) if a.get("end_time") else min(meta.duration or (start + 2.5), start + 2.5)
        if end <= start:
            end = start + 0.5
        status_prefix = "[已解决] " if a.get("status") == "resolved" else ""
        tag = _collapse_srt_text(a.get("tag") or "")
        tag_prefix = f"[{tag}] " if tag else ""
        body = _collapse_srt_text(a.get("text", ""))
        text = f"{status_prefix}{tag_prefix}{body}".strip() or "(empty)"
        blocks.append(f"{idx}\n{format_srt_time(start)} --> {format_srt_time(end)}\n{text}\n")
    return "\n".join(blocks)


def _require_ffmpeg() -> str:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found in PATH. Please install ffmpeg.")
    return ffmpeg


def _resolve_filter_file_flag(ffmpeg: str) -> str:
    """Return '-filter_script:v' on FFmpeg 4-6 or '-/vf' on FFmpeg 7-9+ (avoids OS ARG_MAX limits)."""
    cached = _FILTER_FLAG_CACHE.get(ffmpeg)
    if cached:
        return cached
    proc = subprocess.run(
        [ffmpeg, "-v", "quiet", "-h", "long"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=10,
        check=False,
    )
    flag = "-filter_script:v" if "filter_script" in (proc.stdout or "") else "-/vf"
    _FILTER_FLAG_CACHE[ffmpeg] = flag
    return flag


def clamp_box_pixels(box: dict[str, float], width: int, height: int) -> tuple[int, int, int, int, int]:
    """Convert normalized box into clamped pixel geometry guaranteeing x+w <= width and y+h <= height."""
    if width < 2 or height < 2:
        raise ValueError(f"Invalid video dimensions: {width}x{height}")
    x = min(width - 2, max(0, int(round(box["x"] * width))))
    y = min(height - 2, max(0, int(round(box["y"] * height))))
    w = max(2, int(round(box["w"] * width)))
    h = max(2, int(round(box["h"] * height)))
    w = min(w, width - x)
    h = min(h, height - y)
    thickness = max(2, min(w // 2, h // 2, max(4, int(round(min(width, height) * 0.005)))))
    return x, y, w, h, thickness


def _box_to_drawbox_filters(box: dict[str, float], width: int, height: int, enable: str | None = None) -> list[str]:
    x, y, w, h, thickness = clamp_box_pixels(box, width, height)
    en_suffix = f":enable='{enable}'" if enable else ""
    return [
        f"drawbox=x={x}:y={y}:w={w}:h={h}:color=red@0.15:t=fill{en_suffix}",
        f"drawbox=x={x}:y={y}:w={w}:h={h}:color=red@0.95:t={thickness}{en_suffix}",
    ]


def arrow_to_drawbox_filters(
    arrow: dict[str, float],
    width: int,
    height: int,
    enable: str | None = None,
) -> list[str]:
    """Render a crisp directional red arrow using overlapping FFmpeg drawbox stamps (zero lib deps)."""
    if width < 4 or height < 4:
        return []
    px1 = max(0.0, min(float(width - 1), float(arrow["x1"]) * width))
    py1 = max(0.0, min(float(height - 1), float(arrow["y1"]) * height))
    px2 = max(0.0, min(float(width - 1), float(arrow["x2"]) * width))
    py2 = max(0.0, min(float(height - 1), float(arrow["y2"]) * height))

    dx = px2 - px1
    dy = py2 - py1
    dist = math.hypot(dx, dy)
    if dist < 2.0:
        return []

    stamp = max(3, min(width // 2, height // 2, int(round(min(width, height) * 0.007))))
    en_suffix = f":enable='{enable}'" if enable else ""
    filters: list[str] = []
    seen: set[tuple[int, int]] = set()

    def _stamp_line(ax: float, ay: float, bx: float, by: float, max_steps: int) -> None:
        seg_len = math.hypot(bx - ax, by - ay)
        steps = max(4, min(max_steps, int(round(seg_len / max(1.5, stamp * 0.6)))))
        for idx in range(steps + 1):
            frac = idx / steps
            cx = ax + (bx - ax) * frac
            cy = ay + (by - ay) * frac
            sx = min(width - stamp, max(0, int(round(cx - stamp / 2))))
            sy = min(height - stamp, max(0, int(round(cy - stamp / 2))))
            if (sx, sy) not in seen:
                seen.add((sx, sy))
                filters.append(f"drawbox=x={sx}:y={sy}:w={stamp}:h={stamp}:color=red@0.95:t=fill{en_suffix}")

    _stamp_line(px1, py1, px2, py2, max_steps=44)

    angle = math.atan2(dy, dx)
    head_len = max(10.0, min(dist * 0.45, min(width, height) * 0.055))
    spread = math.radians(28.0)
    for sign in (-1.0, 1.0):
        wx = px2 - head_len * math.cos(angle + sign * spread)
        wy = py2 - head_len * math.sin(angle + sign * spread)
        _stamp_line(px2, py2, wx, wy, max_steps=14)

    return filters


def _annotation_visual_filters(
    a: dict[str, Any],
    width: int,
    height: int,
    enable: str | None = None,
) -> list[str]:
    out: list[str] = []
    if width < 2 or height < 2:
        return out
    if isinstance(a.get("box"), dict):
        out.extend(_box_to_drawbox_filters(a["box"], width, height, enable=enable))
    if isinstance(a.get("arrow"), dict):
        out.extend(arrow_to_drawbox_filters(a["arrow"], width, height, enable=enable))
    return out


def extract_annotation_frames(
    meta: VideoMetadata,
    annotations: list[dict[str, Any]],
    output_dir: Path | None = None,
    annotation_ids: list[str] | None = None,
    allow_external_output: bool = False,
) -> list[dict[str, Any]]:
    """Extract exact keyframe PNGs (with clamped red bounding boxes and/or arrows) for annotations."""
    ffmpeg = _require_ffmpeg()
    video_path = Path(meta.path).expanduser().resolve()
    if output_dir is not None:
        out_dir = Path(output_dir).expanduser().resolve() if allow_external_output else confine_to_parent(output_dir, video_path.parent)
    else:
        out_dir = video_path.parent / f".{video_path.stem}_annotated_frames"
    out_dir.mkdir(parents=True, exist_ok=True)

    selected = annotations
    if annotation_ids:
        id_set = set(annotation_ids)
        selected = [a for a in annotations if a["id"] in id_set]

    results: list[dict[str, Any]] = []
    for idx, a in enumerate(selected, 1):
        t = float(a["time"])
        frame = int(a["frame"])
        safe_id = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in a["id"])
        out_file = (out_dir / f"{idx:02d}_f{frame:06d}_{safe_id}.png").resolve()
        if out_file.exists():
            out_file.unlink()

        seek_t = max(0.0, t)
        if meta.duration > 0:
            seek_t = max(0.0, min(seek_t, max(0.0, meta.duration - (1.25 / max(meta.fps, 1.0)))))

        vf_parts = _annotation_visual_filters(a, meta.width, meta.height)
        vf_args = ["-vf", ",".join(vf_parts)] if vf_parts else []

        cmd = [ffmpeg, "-y", "-ss", f"{seek_t:.6f}", "-i", str(video_path), "-frames:v", "1", *vf_args, str(out_file)]
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            check=False,
        )

        # If seeking at exact EOF decoded 0 frames, fall back to -sseof -0.1
        if proc.returncode != 0 or not out_file.is_file() or out_file.stat().st_size == 0:
            eof_cmd = [ffmpeg, "-y", "-sseof", "-0.1", "-i", str(video_path), "-frames:v", "1", *vf_args, str(out_file)]
            proc = subprocess.run(
                eof_cmd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
                check=False,
            )

        if proc.returncode != 0 or not out_file.is_file() or out_file.stat().st_size == 0:
            raise RuntimeError(f"ffmpeg frame extract failed for {a['id']}: {proc.stderr.strip()}")

        results.append(
            {
                "annotation_id": a["id"],
                "time": t,
                "timecode": format_timecode(t),
                "frame": frame,
                "status": a.get("status", "open"),
                "text": a.get("text", ""),
                "box": a.get("box"),
                "arrow": a.get("arrow"),
                "image_path": str(out_file),
            }
        )
    return results


def export_burned_mp4(
    meta: VideoMetadata,
    annotations: list[dict[str, Any]],
    output_path: Path | None = None,
    allow_external_output: bool = False,
) -> Path:
    """Render a review MP4 with clamped red bounding boxes and arrows burned in (plus matching SRT)."""
    ffmpeg = _require_ffmpeg()
    video_path = Path(meta.path).expanduser().resolve()
    if output_path is not None:
        out_mp4 = Path(output_path).expanduser().resolve() if allow_external_output else confine_to_parent(output_path, video_path.parent)
    else:
        out_mp4 = video_path.with_name(f"{video_path.stem}_annotated.mp4").resolve()

    if out_mp4.suffix.lower() != ".mp4":
        raise ValueError(f"Burned video output_path must end with '.mp4': {out_mp4}")
    if out_mp4 == video_path or out_mp4.with_suffix(".srt").resolve() == video_path:
        raise ValueError("Refusing to overwrite the source video file in-place.")

    filters: list[str] = []
    for a in annotations:
        if meta.width < 2 or meta.height < 2:
            continue
        if not a.get("box") and not a.get("arrow"):
            continue
        start = float(a["time"])
        end = float(a["end_time"]) if a.get("end_time") else min(meta.duration or (start + 2.5), start + 2.5)
        if end <= start:
            end = start + 0.5
        enable = f"between(t\\,{start:.3f}\\,{end:.3f})"
        filters.extend(_annotation_visual_filters(a, meta.width, meta.height, enable=enable))

    can_stream_copy = (
        not filters
        and video_path.suffix.lower() in (".mp4", ".m4v")
        and meta.codec in ("h264", "hevc")
    )

    filter_tmp_path: str | None = None
    try:
        cmd = [ffmpeg, "-y", "-i", str(video_path)]
        if can_stream_copy:
            cmd.extend(["-c", "copy", "-movflags", "+faststart"])
        else:
            # Ensure even dimensions for libx264 yuv420p compatibility (QuickTime / Safari / iOS)
            full_filters = [*filters, "pad=ceil(iw/2)*2:ceil(ih/2)*2"]
            vf_text = ",".join(full_filters)
            fd, filter_tmp_path = tempfile.mkstemp(prefix=".va_vf_", suffix=".txt")
            with os.fdopen(fd, "w", encoding="utf-8") as vf_fh:
                vf_fh.write(vf_text)
            vf_flag = _resolve_filter_file_flag(ffmpeg)
            audio_args = ["-c:a", "aac"] if meta.has_audio else ["-an"]
            cmd.extend(
                [
                    vf_flag,
                    filter_tmp_path,
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-crf",
                    "18",
                    "-preset",
                    "fast",
                    "-movflags",
                    "+faststart",
                    *audio_args,
                ]
            )
        cmd.append(str(out_mp4))

        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=540,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"ffmpeg burned export failed: {proc.stderr.strip()}")
    finally:
        if filter_tmp_path and os.path.exists(filter_tmp_path):
            try:
                os.unlink(filter_tmp_path)
            except OSError:
                pass

    srt_path = out_mp4.with_suffix(".srt")
    srt_path.write_text(render_srt(meta, annotations), encoding="utf-8")
    return out_mp4


def export_annotations(
    meta: VideoMetadata,
    annotations: list[dict[str, Any]],
    fmt: str,
    output_path: str | Path | None = None,
    allow_external_output: bool = False,
) -> dict[str, Any]:
    """Export annotations to 'markdown', 'srt', or 'burned_mp4' (confined to video dir by default)."""
    video_path = Path(meta.path).expanduser().resolve()
    fmt_norm = fmt.strip().lower()

    def _resolve_target(default_name: str, allowed_exts: tuple[str, ...]) -> Path:
        if output_path is None:
            target = video_path.with_name(default_name).resolve()
        elif allow_external_output:
            target = Path(output_path).expanduser().resolve()
        else:
            target = confine_to_parent(output_path, video_path.parent)
        if target == video_path:
            raise ValueError("Refusing to overwrite the source video file.")
        if target.suffix.lower() not in allowed_exts:
            raise ValueError(f"Output path extension must be one of {allowed_exts}: {target}")
        return target

    if fmt_norm in ("md", "markdown"):
        target = _resolve_target(f"{video_path.stem}_annotations.md", (".md", ".markdown"))
        target.write_text(render_markdown(meta, annotations), encoding="utf-8")
        return {"format": "markdown", "output_path": str(target), "count": len(annotations)}

    if fmt_norm == "srt":
        target = _resolve_target(f"{video_path.stem}_annotations.srt", (".srt",))
        target.write_text(render_srt(meta, annotations), encoding="utf-8")
        return {"format": "srt", "output_path": str(target), "count": len(annotations)}

    if fmt_norm in ("burned_mp4", "mp4"):
        target = _resolve_target(f"{video_path.stem}_annotated.mp4", (".mp4",))
        out_mp4 = export_burned_mp4(meta, annotations, target, allow_external_output=allow_external_output)
        return {
            "format": "burned_mp4",
            "output_path": str(out_mp4),
            "sidecar_srt": str(out_mp4.with_suffix(".srt")),
            "count": len(annotations),
        }

    raise ValueError(f"Unsupported export format '{fmt}'. Expected: markdown, srt, burned_mp4.")
