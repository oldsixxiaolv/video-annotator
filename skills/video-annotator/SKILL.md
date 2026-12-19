---
name: video-annotator
description: Local frame-accurate video review, contact-sheet inspection, and v1/v2 visual diff MCP for coding agents.
---

Use `video-annotator` MCP tools and CLI for local videos:
- Human markup: `open_video_annotator` -> `extract_annotation_frames` -> `update_annotation_status`
- Autonomous review/diff: `inspect_video_frames`, `compare_videos`, `inspect_video_qc`
- Export (single-file offline report on `main`): `export_annotations` (`format: "html"`, `compare`, `status`, `qc`)
- Temporal defects + Playwright trace (`main`): `detect_temporal_defects` (optional `trace_path`), or CLI `node bin/video-annotator.mjs defects <video> --trace <trace.zip>`
- Quick CLI (`v1.0.0` on npm): `npx video-annotator demo`, `npx video-annotator watch <dir>`
