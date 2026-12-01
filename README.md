# Video Annotator — Antigravity Plugin

Frame-accurate local video annotation workbench built for the **Antigravity Plugin Marketplace**.

Scrub local videos frame by frame in Antigravity's built-in browser, draw red spatial bounding boxes, mark single frames or `[in → out]` time ranges, and feed structured annotations + annotated keyframe PNGs directly back to your agent via MCP.

## Features

- **Zero third-party Python dependencies** — runs on Python 3 stdlib + local `ffmpeg`/`ffprobe`.
- **Automatic video probing** — detects exact FPS (24/25/30/59.94/60), resolution, duration, and audio streams.
- **Human-first workbench** — clean empty timeline on new videos, single-frame stepping (`←`/`→`), `±1s` (`J`/`L`), `I`/`O` range markers, canvas bounding boxes, `open`/`resolved` status workflow, responsive split-pane layout.
- **Security by design** — binds strictly to `127.0.0.1`, validates `Host` headers against DNS rebinding, and enforces an opaque session whitelist (never serves arbitrary paths).
- **5 MCP tools**:
  - `open_video_annotator(video_path)`
  - `list_annotations(video_path, status?)`
  - `extract_annotation_frames(video_path, annotation_ids?, status?, output_dir?)`
  - `update_annotation_status(video_path, annotation_id, status, resolution_note?)`
  - `export_annotations(video_path, format, output_path?)` (`markdown` | `srt` | `burned_mp4`)

## Local Installation (Antigravity)

```bash
chmod +x scripts/install_local.sh
./scripts/install_local.sh
```

This installs the plugin into `~/.gemini/config/plugins/video-annotator` with an absolute-path `mcp_config.json` discovered automatically by Antigravity (without modifying your global `~/.gemini/config/mcp_config.json`). Reload Antigravity to activate the MCP tools.

## Standalone CLI Usage

```bash
python3 server/web.py /path/to/video.mp4 --port 8766
```

## Running Tests

```bash
python3 -m unittest discover -s tests -v
```

## License

MIT
