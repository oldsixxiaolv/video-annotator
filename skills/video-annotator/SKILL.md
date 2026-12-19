---
name: video-annotator
description: Local frame-accurate video verification, contact-sheet inspection, and v1/v2 visual diff MCP for coding agents.
---

Remotion / HyperFrames generate the video. Video Annotator verifies the pixels.

Use `video-annotator` MCP tools and CLI for local renders:
- Render gate: `verify_video_render` or `npx video-annotator check <video> --against <prev> --events <events.json> --trace <trace.zip>`
- Temporal defects: `detect_temporal_defects` (flicker, stall, jump + optional trace/events correlation)
- Human markup: `open_video_annotator` -> `extract_annotation_frames` (adds 3-frame `start | mid | end` strip for ranged spans) -> `update_annotation_status`
- Autonomous review/diff: `inspect_video_frames`, `compare_videos`, `inspect_video_qc`
- Report export: `export_annotations` (`format: "html"` single-file offline review report)
- Quick CLI (`v1.0.1`): `npx video-annotator demo`, `npx video-annotator watch <dir>`
