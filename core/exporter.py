"""Export annotations to Markdown, SRT, annotated keyframe PNGs, and burned-in MP4."""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from core.probe import VideoMetadata


def format_timecode(seconds: float) -> str:
    sec = max(0.0, float(seconds))
    m = int(sec // 60)
    s = int(sec % 60)
    ms = int(round((sec - int(sec)) * 1000))
    if ms == 1000:
        s += 1
        ms = 0
    if s == 60:
        m += 1
        s = 0
    return f"{m:02d}:{s:02d}.{ms:03d}"


def format_srt_time(seconds: float) -> str:
    sec = max(0.0, float(seconds))
    h = int(sec // 3600)
    m = int((sec % 3600) // 60)
    s = int(sec % 60)
    ms = int(round((sec - int(sec)) * 1000))
    if ms == 1000:
        s += 1
        ms = 0
    if s == 60:
        m += 1
        s = 0
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def _collapse_srt_text(text: str) -> str:
    """Collapse newlines/excess whitespace so multi-line notes never break SRT cue boundaries."""
    return re.sub(r"\s+", " ", str(text or "")).strip()


def confine_to_parent(target_path: str | Path, base_dir: Path) -> Path:
    """Resolve target_path and enforce that it resides inside base_dir (prevents arbitrary overwrite)."""
    resolved_base = base_dir.expanduser().resolve()
    resolved_target = Path(target_path).expanduser().resolve()
    try:
        resolved_target.relative_to(resolved_base)
    except ValueError as exc:
        raise ValueError(
            f"Output path must stay inside the video directory ({resolved_base}): {resolved_target}"
        ) from exc
    return resolved_target


def render_markdown(meta: VideoMetadata, annotations: list[dict[str, Any]]) -> str:
    lines = [
        f"# Video Annotations — {meta.name}",
        "",
        f"- **Resolution**: {meta.width}×{meta.height} @ {meta.fps:g} fps",
        f"- **Duration**: {format_timecode(meta.duration)} ({meta.total_frames} frames)",
        f"- **Total Annotations**: {len(annotations)}",
        "",
        "| # | Timecode | Frame | Status | Box | Comment |",
        "|---:|---|---:|---|---|---|",
    ]
    for idx, a in enumerate(annotations, 1):
        tc = format_timecode(a["time"])
        if a.get("end_time"):
            tc = f"{tc} → {format_timecode(a['end_time'])}"
        fr = str(a["frame"])
        if a.get("end_frame"):
            fr = f"{fr}–{a['end_frame']}"
        box = a.get("box")
        box_str = (
            f"x={box['x']:.2f}, y={box['y']:.2f}, w={box['w']:.2f}, h={box['h']:.2f}"
            if box
            else "—"
        )
        text = a.get("text", "").replace("\n", "<br>").replace("|", "\\|")
        note = a.get("resolution_note", "").replace("\n", "<br>").replace("|", "\\|")
        if note:
            text = f"{text}<br>*(Resolved: {note})*"
        lines.append(
            f"| {idx} | `{tc}` | `{fr}` | `{a.get('status', 'open')}` | `{box_str}` | {text} |"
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


def _box_to_drawbox_filter(box: dict[str, float], width: int, height: int) -> str:
    x, y, w, h, thickness = clamp_box_pixels(box, width, height)
    return (
        f"drawbox=x={x}:y={y}:w={w}:h={h}:color=red@0.15:t=fill,"
        f"drawbox=x={x}:y={y}:w={w}:h={h}:color=red@0.95:t={thickness}"
    )


def extract_annotation_frames(
    meta: VideoMetadata,
    annotations: list[dict[str, Any]],
    output_dir: Path | None = None,
    annotation_ids: list[str] | None = None,
    allow_external_output: bool = False,
) -> list[dict[str, Any]]:
    """Extract exact keyframe PNGs (with clamped red bounding boxes) for annotations."""
    ffmpeg = _require_ffmpeg()
    video_path = Path(meta.path)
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
        out_file = out_dir / f"{idx:02d}_f{frame:06d}_{safe_id}.png"

        cmd = [ffmpeg, "-y", "-ss", f"{t:.6f}", "-i", str(video_path), "-frames:v", "1"]
        if a.get("box") and meta.width >= 2 and meta.height >= 2:
            cmd.extend(["-vf", _box_to_drawbox_filter(a["box"], meta.width, meta.height)])
        cmd.append(str(out_file))

        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        if proc.returncode != 0:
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
    """Render a review MP4 with clamped red bounding boxes burned in (plus matching SRT sidecar)."""
    ffmpeg = _require_ffmpeg()
    video_path = Path(meta.path)
    if output_path is not None:
        out_mp4 = Path(output_path).expanduser().resolve() if allow_external_output else confine_to_parent(output_path, video_path.parent)
    else:
        out_mp4 = video_path.with_name(f"{video_path.stem}_annotated.mp4")

    filters: list[str] = []
    for a in annotations:
        box = a.get("box")
        if not box or meta.width < 2 or meta.height < 2:
            continue
        start = float(a["time"])
        end = float(a["end_time"]) if a.get("end_time") else min(meta.duration or (start + 2.5), start + 2.5)
        if end <= start:
            end = start + 0.5
        x, y, w, h, thickness = clamp_box_pixels(box, meta.width, meta.height)
        enable = f"between(t\\,{start:.3f}\\,{end:.3f})"
        filters.append(f"drawbox=x={x}:y={y}:w={w}:h={h}:color=red@0.15:t=fill:enable='{enable}'")
        filters.append(f"drawbox=x={x}:y={y}:w={w}:h={h}:color=red@0.95:t={thickness}:enable='{enable}'")

    cmd = [ffmpeg, "-y", "-i", str(video_path)]
    if filters:
        cmd.extend(["-vf", ",".join(filters), "-c:v", "libx264", "-crf", "18", "-preset", "fast", "-c:a", "copy"])
    else:
        cmd.extend(["-c", "copy"])
    cmd.append(str(out_mp4))

    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg burned export failed: {proc.stderr.strip()}")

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
    video_path = Path(meta.path)
    fmt_norm = fmt.strip().lower()

    def _resolve_target(default_name: str) -> Path:
        if output_path is None:
            return video_path.with_name(default_name)
        if allow_external_output:
            return Path(output_path).expanduser().resolve()
        return confine_to_parent(output_path, video_path.parent)

    if fmt_norm in ("md", "markdown"):
        target = _resolve_target(f"{video_path.stem}_annotations.md")
        target.write_text(render_markdown(meta, annotations), encoding="utf-8")
        return {"format": "markdown", "output_path": str(target), "count": len(annotations)}

    if fmt_norm == "srt":
        target = _resolve_target(f"{video_path.stem}_annotations.srt")
        target.write_text(render_srt(meta, annotations), encoding="utf-8")
        return {"format": "srt", "output_path": str(target), "count": len(annotations)}

    if fmt_norm in ("burned_mp4", "mp4"):
        target = _resolve_target(f"{video_path.stem}_annotated.mp4")
        out_mp4 = export_burned_mp4(meta, annotations, target, allow_external_output=allow_external_output)
        return {
            "format": "burned_mp4",
            "output_path": str(out_mp4),
            "sidecar_srt": str(out_mp4.with_suffix(".srt")),
            "count": len(annotations),
        }

    raise ValueError(f"Unsupported export format '{fmt}'. Expected: markdown, srt, burned_mp4.")
