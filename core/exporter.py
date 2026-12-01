"""Export annotations to Markdown, SRT, annotated keyframe PNGs, and burned-in MP4."""

from __future__ import annotations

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
        tag = (a.get("tag") or "").strip()
        tag_prefix = f"[{tag}] " if tag else ""
        text = f"{status_prefix}{tag_prefix}{a.get('text', '')}".strip()
        blocks.append(f"{idx}\n{format_srt_time(start)} --> {format_srt_time(end)}\n{text}\n")
    return "\n".join(blocks)


def _require_ffmpeg() -> str:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found in PATH. Please install ffmpeg.")
    return ffmpeg


def _box_to_drawbox_filter(box: dict[str, float], width: int, height: int) -> str:
    x = int(round(box["x"] * width))
    y = int(round(box["y"] * height))
    w = max(2, int(round(box["w"] * width)))
    h = max(2, int(round(box["h"] * height)))
    thickness = max(4, int(round(min(width, height) * 0.005)))
    # Outer red frame + subtle translucent fill
    return (
        f"drawbox=x={x}:y={y}:w={w}:h={h}:color=red@0.15:t=fill,"
        f"drawbox=x={x}:y={y}:w={w}:h={h}:color=red@0.95:t={thickness}"
    )


def extract_annotation_frames(
    meta: VideoMetadata,
    annotations: list[dict[str, Any]],
    output_dir: Path | None = None,
    annotation_ids: list[str] | None = None,
) -> list[dict[str, Any]]:
    """Extract exact keyframe PNGs (with red bounding boxes when present) for annotations."""
    ffmpeg = _require_ffmpeg()
    video_path = Path(meta.path)
    out_dir = output_dir or (video_path.parent / f".{video_path.stem}_annotated_frames")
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
        if a.get("box") and meta.width > 0 and meta.height > 0:
            cmd.extend(["-vf", _box_to_drawbox_filter(a["box"], meta.width, meta.height)])
        cmd.append(str(out_file))

        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            raise RuntimeError(f"ffmpeg frame extract failed for {a['id']}: {proc.stderr.strip()}")

        results.append(
            {
                "annotation_id": a["id"],
                "time": t,
                "timecode": format_timecode(t),
                "frame": frame,
                "tag": a.get("tag", "其他"),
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
) -> Path:
    """Render a review MP4 with red bounding boxes burned in at annotated intervals (plus SRT sidecar)."""
    ffmpeg = _require_ffmpeg()
    video_path = Path(meta.path)
    out_mp4 = output_path or video_path.with_name(f"{video_path.stem}_annotated.mp4")

    filters: list[str] = []
    for a in annotations:
        box = a.get("box")
        if not box or meta.width <= 0 or meta.height <= 0:
            continue
        start = float(a["time"])
        end = float(a["end_time"]) if a.get("end_time") else min(meta.duration or (start + 2.5), start + 2.5)
        if end <= start:
            end = start + 0.5
        x = int(round(box["x"] * meta.width))
        y = int(round(box["y"] * meta.height))
        w = max(2, int(round(box["w"] * meta.width)))
        h = max(2, int(round(box["h"] * meta.height)))
        thickness = max(4, int(round(min(meta.width, meta.height) * 0.005)))
        enable = f"between(t\\,{start:.3f}\\,{end:.3f})"
        filters.append(f"drawbox=x={x}:y={y}:w={w}:h={h}:color=red@0.15:t=fill:enable='{enable}'")
        filters.append(f"drawbox=x={x}:y={y}:w={w}:h={h}:color=red@0.95:t={thickness}:enable='{enable}'")

    cmd = [ffmpeg, "-y", "-i", str(video_path)]
    if filters:
        cmd.extend(["-vf", ",".join(filters), "-c:v", "libx264", "-crf", "18", "-preset", "fast", "-c:a", "copy"])
    else:
        cmd.extend(["-c", "copy"])
    cmd.append(str(out_mp4))

    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg burned export failed: {proc.stderr.strip()}")

    # Also write matching SRT beside the review MP4 so players show comment captions cleanly.
    srt_path = out_mp4.with_suffix(".srt")
    srt_path.write_text(render_srt(meta, annotations), encoding="utf-8")
    return out_mp4


def export_annotations(
    meta: VideoMetadata,
    annotations: list[dict[str, Any]],
    fmt: str,
    output_path: str | Path | None = None,
) -> dict[str, Any]:
    """Export annotations to 'markdown', 'srt', or 'burned_mp4'."""
    video_path = Path(meta.path)
    fmt_norm = fmt.strip().lower()
    if fmt_norm in ("md", "markdown"):
        target = Path(output_path).expanduser().resolve() if output_path else video_path.with_name(f"{video_path.stem}_annotations.md")
        content = render_markdown(meta, annotations)
        target.write_text(content, encoding="utf-8")
        return {"format": "markdown", "output_path": str(target), "count": len(annotations)}

    if fmt_norm == "srt":
        target = Path(output_path).expanduser().resolve() if output_path else video_path.with_name(f"{video_path.stem}_annotations.srt")
        content = render_srt(meta, annotations)
        target.write_text(content, encoding="utf-8")
        return {"format": "srt", "output_path": str(target), "count": len(annotations)}

    if fmt_norm in ("burned_mp4", "mp4"):
        target = Path(output_path).expanduser().resolve() if output_path else video_path.with_name(f"{video_path.stem}_annotated.mp4")
        out_mp4 = export_burned_mp4(meta, annotations, target)
        return {
            "format": "burned_mp4",
            "output_path": str(out_mp4),
            "sidecar_srt": str(out_mp4.with_suffix(".srt")),
            "count": len(annotations),
        }

    raise ValueError(f"Unsupported export format '{fmt}'. Expected: markdown, srt, burned_mp4.")
