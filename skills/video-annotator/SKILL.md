---
name: video-annotator
description: Local frame-accurate video verification, contact-sheet inspection, and v1/v2 visual diff MCP for coding agents.
---

Remotion / HyperFrames generate the video. Video Annotator verifies the pixels.

Use `video-annotator` MCP tools and CLI for local renders:
- Render gate (`main`): `verify_video_render` or `node bin/video-annotator.mjs check <video> --against <prev> --events <events.json> --trace <trace.zip>`
- Temporal defects (`main`): `detect_temporal_defects` (flicker, stall, jump + optional trace/events correlation)
- Human markup: `open_video_annotator` -> `extract_annotation_frames` (adds 3-frame `start | mid | end` strip for ranged spans) -> `update_annotation_status`
- Autonomous review/diff: `inspect_video_frames`, `compare_videos`, `inspect_video_qc`
- Report export (`main`): `export_annotations` (`format: "html"` single-file offline review report)
- Quick CLI (`v1.0.0` on npm): `npx video-annotator demo`, `npx video-annotator watch <dir>`
