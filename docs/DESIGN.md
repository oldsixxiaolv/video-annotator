# Video Annotator Plugin Design

## Goal

Provide a frame-accurate, human-in-the-loop local video annotation plugin built for the Antigravity Marketplace (`plugin.json` + local stdio MCP server + built-in browser workbench + Agent Skill).

## Core Principles

1. **Human-driven timeline**: Opening a new video always starts with a clean, empty annotation list—never unsolicited AI guesses.
2. **Zero third-party Python dependencies**: Core probe, storage, HTTP Range server, and stdio MCP server run on Python 3 standard library + local `ffmpeg`/`ffprobe`.
3. **Security first**:
   - Local HTTP workbench binds strictly to `127.0.0.1`.
   - Every HTTP request validates the `Host` header (`127.0.0.1:<port>` or `localhost:<port>`) to prevent DNS rebinding.
   - Only videos explicitly registered into an active session via MCP/CLI can be streamed or queried; arbitrary filesystem access via HTTP is rejected.
4. **Tight Human → Agent feedback loop**:
   - Human annotates exact frame (`time`, `frame`), optional end range (`end_time`, `end_frame`), optional normalized spatial box (`box: {x, y, w, h}`), tag, and note.
   - Agent reads structured annotations via MCP, extracts exact video frames with red bounding-box overlays, performs edits/deliverables, and marks handled items `resolved` with a resolution note.

## Module Boundaries

- `core/probe.py`: Parses `ffprobe` JSON metadata (exact FPS from `r_frame_rate`/`avg_frame_rate`, duration, dimensions, audio streams).
- `core/store.py`: Atomic JSON persistence (`<video_stem>.annotations.json`, schema `v1`), CRUD operations, sorting, status filtering (`open`/`resolved`).
- `core/exporter.py`: Exports Markdown, SRT, annotated keyframe PNGs (with red boxes rendered via ffmpeg `drawbox`—no `freetype` dependency required!), and burned-in review MP4s.
- `server/web.py` & `web/index.html`: Multi-session threaded HTTP server with RFC 7233 `Range` (206 Partial Content) video streaming + self-contained responsive UI (single-frame stepping, `I`/`O` range markers, canvas box drawing, status filter, keyboard shortcuts).
- `mcp_server/server.py`: Standard stdio JSON-RPC 2.0 MCP server managing the background workbench server and exposing 5 tools:
  - `open_video_annotator`
  - `list_annotations`
  - `extract_annotation_frames`
  - `update_annotation_status`
  - `export_annotations`
- `skills/video-annotator/SKILL.md`: Concise agent workflow instructions tying MCP tools and Antigravity's built-in browser together.
