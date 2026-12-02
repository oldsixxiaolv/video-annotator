# Video Annotator Plugin Design (`v0.4.1`)

## Goal

Provide a frame-accurate, human-in-the-loop local video annotation workbench built for **Google Antigravity** (Desktop App & CLI) via native right-pane Sidecar (`sidecar://video-annotator/workbench/`), `PreInvocation` lifecycle hook (`hooks.json`), and stdio MCP server (`mcp_server/server.py`).

## Core Principles

1. **Human-driven timeline**: Opening a video starts with a clean annotation state (`<video_stem>.annotations.json`) — never unsolicited AI guesses.
2. **Zero third-party Python dependencies**: Core probe, cross-platform file locking, streaming waveform peak extraction, exporter, HTTP Range server, and stdio MCP server run on Python 3.10+ standard library + local `ffmpeg`/`ffprobe` + `node`.
3. **Zero-subprocess fast Sidecar & connection-pool safety**: Node Sidecar serves `/api/sessions`, `/api/session-meta`, `/api/discover`, `/api/session-annotations`, and `/api/sync-state` natively in `<1 ms` with zero idle Python subprocess spawns, and caps open-ended HTTP `206` video `Range` responses to `4 MiB` chunks so multi-GB 4K videos never starve Chromium's 6-connection HTTP/1.1 pool across multiple windows.
4. **Security & confinement**:
   - Both `sidecars/workbench/main.mjs` and `server/web.py` bind strictly to `127.0.0.1`, enforce loopback `Host` (`400`), reject foreign `Origin` (`403`), reject symlinks, and enforce `ANTIGRAVITY_SIDECAR_UI_TOKEN` / `Sec-Fetch-Site` across all routes.
   - Sessions use unguessable 128-bit random capability tokens (`secrets.token_hex(16)`) deduplicated per video path, with `forCompare` isolation so A/B comparison never clobbers the active conversation's bound video.
   - Directory browsing (`browse-dir`) and bounded discovery (`discover`) are confined to active workspace roots, explicitly opened session directories, and user media folders — blocking bare `$HOME`, `/`, symlinks, and hidden dot-directories, with pure `.textContent` DOM rendering in the UI.
   - Export outputs are confined to the video's parent directory and prevent overwriting the source video.

## Module Boundaries

- `core/probe.py`: Parses `ffprobe` JSON metadata (exact rational FPS + `fps_estimated` fallback flag, display-matrix `90°/270°` rotation swap, duration, dimensions, audio presence).
- `core/filelock.py`: Cross-platform advisory file locking (`fcntl.flock` on macOS/Linux, `msvcrt.locking` on Windows) and `atomic_replace`.
- `core/registry.py`: Shared cross-process session registry (`sessions.json`) with 128-bit random tokens, per-conversation & `for_compare` isolation, and shared hook delivery fingerprinting (`hook_delivered.json`).
- `core/store.py`: Atomic JSON persistence (`<video_stem>.annotations.json`) with microsecond `updated_at`, spatial `box` and directional `arrow` normalization, and status lifecycle (`open` / `resolved`).
- `core/waveform.py`: Bounded-memory (`<256 KB` RAM) streaming mono PCM audio peak extraction via FFmpeg pipe with disk caching.
- `core/exporter.py`: Exports Markdown (`HH:MM:SS.mmm` / `MM:SS.mmm`), rollover-safe SRT, EOF-safe annotated keyframe PNGs (red boxes + directional arrows via FFmpeg filter scripts), and even-padded `yuv420p` burned-in review MP4s.
- `sidecars/workbench/main.mjs` & `web/index.html`: Right-pane Antigravity Sidecar with `4 MiB` chunked HTTP 206 `Range` streaming, self-healing `↻` refresh recovery, Premiere/Resolve NLE keyboard shortcuts + `?` modal, A/B frame-locked split-slider comparison, waveform timeline, exact inscribed `fitVideoFrame` sizing, box/arrow drawing, reopen-with-reply, and `zh`/`en` i18n.
- `scripts/run_python.mjs`, `scripts/pre_invocation_hook.py` & `scripts/sidecar_bridge.py`: Cross-platform Python 3.10+ UTF-8 launcher, deduplicated `PreInvocation` context injection, and CLI bridge (`macOS` / `Linux` / `Windows`).
- `mcp_server/server.py`: Stdio JSON-RPC 2.0 MCP server (`v0.4.1`) exposing `open_video_annotator`, `list_annotations`, `save_annotations`, `extract_annotation_frames`, `update_annotation_status`, and `export_annotations`.
