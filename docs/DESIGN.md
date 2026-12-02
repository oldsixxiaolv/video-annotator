# Video Annotator Plugin Design (`v0.4.0`)

## Goal

Provide a frame-accurate, human-in-the-loop local video annotation workbench built for **Google Antigravity** (Desktop App & CLI) via native right-pane Sidecar (`sidecar://video-annotator/workbench/`), `PreInvocation` lifecycle hook (`hooks.json`), and stdio MCP server (`mcp_server/server.py`).

## Core Principles

1. **Human-driven timeline**: Opening a video starts with a clean annotation state (`<video_stem>.annotations.json`) — never unsolicited AI guesses.
2. **Zero third-party Python dependencies**: Core probe, cross-platform file locking, waveform peak extraction, exporter, HTTP Range server, and stdio MCP server run on Python 3.10+ standard library + local `ffmpeg`/`ffprobe`.
3. **Zero-polling real-time Sidecar**: Node Sidecar reads session and annotation JSON natively (`<1 ms`) and pushes updates over `fs.watch` Server-Sent Events (`/api/events`, `<50 ms`) with zero idle Python subprocess spawns.
4. **Security & confinement**:
   - Both `sidecars/workbench/main.mjs` and `server/web.py` bind strictly to `127.0.0.1`, enforce loopback `Host` (`400`), reject foreign `Origin` (`403`), and enforce `ANTIGRAVITY_SIDECAR_UI_TOKEN` / `Sec-Fetch-Site` across API, SSE, and export routes.
   - Sessions use unguessable 128-bit random capability tokens (`secrets.token_hex(16)`) deduplicated per video path.
   - Directory browsing (`browse-dir`) and discovery (`discover`) are confined to active workspace roots, explicitly opened session directories, and user media folders — blocking bare `$HOME`, `/`, and hidden dot-directories, with pure `.textContent` DOM rendering in the UI.
   - Export outputs are confined to the video's parent directory.

## Module Boundaries

- `core/probe.py`: Parses `ffprobe` JSON metadata (exact rational FPS + `fps_estimated` fallback flag, duration, dimensions, audio presence).
- `core/filelock.py`: Cross-platform advisory file locking (`fcntl.flock` on macOS/Linux, `msvcrt.locking` on Windows).
- `core/registry.py`: Shared cross-process session registry (`sessions.json`) with 128-bit random tokens, per-conversation isolation, and shared hook delivery fingerprinting (`hook_delivered.json`).
- `core/store.py`: Atomic JSON persistence (`<video_stem>.annotations.json`), spatial `box` and directional `arrow` normalization, status lifecycle (`open` / `resolved`).
- `core/waveform.py`: Fast mono PCM audio peak extraction via FFmpeg pipe with disk caching.
- `core/exporter.py`: Exports Markdown (`HH:MM:SS.mmm` / `MM:SS.mmm`), rollover-safe SRT, annotated keyframe PNGs (red boxes + directional arrows via FFmpeg `drawbox`), and burned-in review MP4s.
- `sidecars/workbench/main.mjs` & `web/index.html`: Right-pane Antigravity Sidecar with HTTP 206 `Range` video streaming, SSE live sync, A/B frame-locked split-slider version comparison, waveform timeline, box/arrow drawing, reopen-with-reply, and `zh`/`en` i18n.
- `scripts/pre_invocation_hook.py` & `scripts/sidecar_bridge.py`: Deduplicated `PreInvocation` context injection and cross-platform CLI bridge (`macOS` / `Linux` / `Windows`).
- `mcp_server/server.py`: Stdio JSON-RPC 2.0 MCP server (`v0.4.0`) exposing `open_video_annotator`, `list_annotations`, `save_annotations`, `extract_annotation_frames`, `update_annotation_status`, and `export_annotations`.
