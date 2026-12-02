# Video Annotator — Antigravity Plugin

Frame-accurate, human-in-the-loop local video annotation workbench built for **Google Antigravity**.

Scrub any local video frame by frame directly inside Antigravity's right-hand **Side Panel** (`Plugins > Video Annotator`), pick any local video without prompting the AI first, drag red spatial bounding boxes locked to exact integer frames, mark optional time spans, and submit review comments straight to your agent in one click (or simply type in the chat box).

## Prerequisites

- **Python 3.10+** (standard library only — **zero third-party Python packages** required)
- **`ffmpeg` and `ffprobe`** available in `PATH`:
  - **macOS**: `brew install ffmpeg`
  - **Ubuntu / Debian**: `sudo apt-get install ffmpeg`
  - **Windows**: `winget install Gyan.FFmpeg`

## Installation (Antigravity Desktop App & CLI)

All methods below install into the shared `~/.gemini/config/plugins/video-annotator/` directory — **installing once activates the plugin in both the Antigravity Desktop App and Antigravity CLI automatically** (no app restart required).

### Option 1: One-Sentence Prompt in Antigravity Desktop App (Zero CLI)

Paste the following prompt directly into any **Antigravity Desktop App** conversation:

> 帮我把这个仓库安装到 Antigravity 全局插件目录并启用 Sidecar：`https://github.com/oldsixxiaolv/video-annotator`

*(English)*:
> Install `https://github.com/oldsixxiaolv/video-annotator` into `~/.gemini/config/plugins/video-annotator` and enable its `video-annotator/workbench` sidecar.

### Option 2: Download Release ZIP (Pure GUI / Drag & Drop)

1. Download **`video-annotator-v0.3.2.zip`** from the [**Latest GitHub Release**](https://github.com/oldsixxiaolv/video-annotator/releases/latest).
2. Extract the `video-annotator` folder into your global plugins directory:
   - **macOS / Linux**: `~/.gemini/config/plugins/video-annotator/`
   - **Windows**: `%USERPROFILE%\.gemini\config\plugins\video-annotator\`
3. Open **Customizations > Installed** in the Antigravity App to confirm **Video Annotator** is enabled, then open **`+` → `Plugins > Video Annotator`** in the right-hand Side Panel.

### Option 3: Install via Antigravity CLI (Syncs to Desktop App)

```bash
agy plugin install https://github.com/oldsixxiaolv/video-annotator
```

### Option 4: Install from a Local Clone

```bash
git clone https://github.com/oldsixxiaolv/video-annotator.git
agy plugin validate --strict ./video-annotator
agy plugin install ./video-annotator
```

*(For local development with live symlinks, you can also run `./scripts/install_local.sh`.)*

## How It Works (Native Right-Pane Sidecar + Lifecycle Hook + MCP Tools)

1. **Open Anywhere**: In any Antigravity window, click **`+`** in the right-hand Side Panel → **`Plugins > Video Annotator`** (`sidecar://video-annotator/workbench/`), then select any local video via the built-in folder browser, recent workspace list, or macOS Finder dialog. *(Or ask the agent to open a specific video path via `open_video_annotator`.)*
2. **Annotate**:
   - Play/pause (`Space` / `K`), step exact integer frames (`←` / `→` or `,` / `.`), jump ±1s (`J` / `L`), or scrub the pointer-captured timeline.
   - Drag directly on any paused frame to draw a red bounding box (strictly integer-frame-locked — disappears immediately when you move to another frame).
   - Optionally click **+ 标成时间段** to mark a multi-frame span.
   - Press `Cmd/Ctrl + Enter` (or **加入批注**) to record each annotation into `<video_stem>.annotations.json`.
3. **Send to Agent**:
   - **One-Click Wakeup**: Click **发送给 AI (N)** inside the workbench (`window.sidecar.agent.sendMessage`) to post all open annotations directly into the active conversation and wake the agent immediately; **or**
   - **Type in Chat Box**: Simply type your follow-up message in Antigravity's left-hand chat input box — the bundled `PreInvocation` hook (`hooks.json`) automatically attaches any newly added/updated open annotations for this window's video.
4. **Inspect & Act**: Antigravity calls `list_annotations` and `extract_annotation_frames` (rendering exact keyframe PNGs with clamped red bounding boxes), visually inspects each marked frame, applies edits or exports deliverables, and marks handled items `resolved` via `update_annotation_status` (live-synced back into the right-pane UI).

## MCP Tools

| Tool | Purpose |
|---|---|
| `open_video_annotator(video_path)` | Probes the video via `ffprobe`, registers an unguessable 128-bit session in the local Range HTTP workbench, and returns `{ url, session_id, video, annotations_path, watcher_script }`. |
| `list_annotations(video_path, status?)` | Reads structured annotations (`open` / `resolved` / all) from `<video_stem>.annotations.json`. |
| `extract_annotation_frames(video_path, annotation_ids?, status?, output_dir?)` | Extracts exact PNG keyframes with clamped red bounding boxes via FFmpeg `drawbox`. |
| `update_annotation_status(video_path, annotation_id, status, resolution_note?)` | Marks an annotation `resolved` or `open` with a resolution note. |
| `export_annotations(video_path, format, output_path?)` | Exports `markdown`, `srt`, or `burned_mp4` (with matching sidecar `.srt`). |

## Security Architecture

- **Loopback-only binding**: Local HTTP server binds strictly to `127.0.0.1`.
- **DNS rebinding & CSRF defense**: Every route validates `Host` (`400`), rejects `Sec-Fetch-Site` in `{cross-site, same-site}` (`403`), and rejects non-local `Origin` headers (`403`).
- **Opaque session whitelist**: Sessions use 128-bit `secrets.token_hex(16)` tokens; arbitrary filesystem paths are never accepted over HTTP.
- **Confinement & header hygiene**: Export outputs are confined to the video's parent directory; download filenames use sanitized RFC 5987 `Content-Disposition`.
- **Concurrency & corruption safety**: Sidecar JSON writes use exclusive `fcntl.flock` + in-process locking + `fsync` + atomic `os.replace`; corrupt sidecar files raise HTTP `422` and lock writes instead of overwriting with an empty list.

## Development & Validation

```bash
# Run unit & integration tests
python3 -m unittest discover -s tests -v

# Run Antigravity strict plugin validation
agy plugin validate --strict .

# Launch standalone workbench without MCP
python3 server/web.py /path/to/video.mp4 --port 8766
```

## License

MIT
