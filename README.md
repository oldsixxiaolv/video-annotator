# Video Annotator — Antigravity Plugin

Frame-accurate, human-in-the-loop local video annotation workbench built for **Google Antigravity** (Desktop App & CLI).

![Video Annotator Workflow Demo](./assets/hero-demo.svg)

Scrub any local video frame by frame directly inside Antigravity's right-hand **Side Panel** (`Plugins > Video Annotator`), inspect the **audio waveform timeline**, drag **red bounding boxes** or **directional arrows** locked to exact integer frames, run **frame-locked A/B split-slider version comparisons**, and send structured feedback straight to your agent in one click (`中 / EN` bilingual UI).

## Key Highlights (`v0.4.1`)

- **Native Right-Pane Sidecar + Zero-Pin Multi-Window Sync**: Reads sessions, metadata, directory discovery, and annotations natively in Node (`<1 ms`) with bounded `4 MiB` HTTP `206` Range chunks and zero-pin `/api/sync-state` checks — never starving Chromium's 6-connection HTTP/1.1 pool even on multi-GB 4K videos across multiple open windows.
- **Premiere Pro / DaVinci Resolve / Frame.io Shortcuts + `?` Panel**: Full zero-conflict NLE shortcut suite (`Space`/`K`, `J`/`L` `1×→4×` shuttle, `←`/`→` & `,`/`.` frame-step, `Shift+←/→` 5-frame step, `I`/`O`/`X` In/Out range, `B`/`A` box/arrow tools, `M` marker focus, `[`/`]` prev/next note, `C` compare peek, `Esc` cancel, `Shift+R` refresh) with IME protection and a 1-click toggle inside `?`.
- **Self-Healing Refresh (`↻`)**: Recover from transient disconnects or reload re-rendered videos in place without restarting Antigravity — automatically preserving your current timestamp and unsaved draft.
- **A/B Version Split-Slider Comparison (`对比 / Compare`)**: Load a previous or newly rendered cut (`B`) over your active video (`A`) locked frame-for-frame on play, pause, scrub, and frame-step, with a draggable vertical wipe divider and `C` quick-peek toggle.
- **Audio Waveform Timeline**: Streaming low-memory (`<256 KB` RAM) FFmpeg PCM peak bar visualization rendered directly behind timeline pins and time spans for effortless cut/beat spotting.
- **Boxes + Directional Arrows + Reopen & Reply**: Draw spatial boxes (`▭`), directional arrows (`↗`), or both on the same frame — burned into extracted keyframe PNGs and review MP4s via pure FFmpeg filter scripts. One-click **复开追评 / Reopen & Reply** when an AI edit needs another pass.
- **Cross-Platform (`macOS` / `Linux` / `Windows`) + Bilingual (`中 / EN`)**: Cross-platform advisory file locking (`fcntl` on POSIX, `msvcrt` on Windows), Node Python 3.10+ UTF-8 launcher (`scripts/run_python.mjs`), native file dialogs (`osascript` / PowerShell `OpenFileDialog` / `zenity`/`kdialog` / Tkinter), and auto-detected Chinese/English UI.

## Prerequisites

- **Python 3.10+** (standard library only — **zero third-party Python packages** required)
- **`ffmpeg` and `ffprobe`** available in `PATH`:
  - **macOS**: `brew install ffmpeg`
  - **Ubuntu / Debian**: `sudo apt-get install ffmpeg`
  - **Windows**: `winget install Gyan.FFmpeg`

## Installation (Antigravity Desktop App & CLI)

All methods below install into the shared `~/.gemini/config/plugins/video-annotator/` directory — **installing once activates the plugin in both the Antigravity Desktop App and Antigravity CLI automatically**.

### Option 1: One-Sentence Prompt in Antigravity Desktop App (Zero CLI)

Paste the following prompt directly into any **Antigravity Desktop App** conversation:

> 帮我把这个仓库安装到 Antigravity 全局插件目录并启用 Sidecar：`https://github.com/oldsixxiaolv/video-annotator`

*(English)*:
> Install `https://github.com/oldsixxiaolv/video-annotator` into `~/.gemini/config/plugins/video-annotator` and enable its `video-annotator/workbench` sidecar.

### Option 2: Download Release ZIP (Pure GUI / Drag & Drop)

1. Download the latest **`video-annotator-v0.4.1.zip`** from [**GitHub Releases**](https://github.com/oldsixxiaolv/video-annotator/releases/latest).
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

*(For local development with live symlinks across `sidecars`, `hooks.json`, `rules`, `skills`, `core`, `server`, `web`, and `mcp_server`, run `./scripts/install_local.sh`.)*

## How It Works

1. **Open Anywhere**: Click **`+`** in Antigravity's right-hand Side Panel → **`Plugins > Video Annotator`** (`sidecar://video-annotator/workbench/`), then select any local video via the folder browser, recent workspace list, or native OS file dialog.
2. **Annotate & Compare**:
   - Play/pause (`Space` / `K`), shuttle `1×→4×` (`L`) or jump `-1s` (`J`), step 1 frame (`←`/`→` or `,`/`.`) or 5 frames (`Shift+←/→`), set In/Out range (`I`/`O`/`X`), jump between notes (`[`/`]`), or press `?` for the full shortcut cheat sheet.
   - Drag on any paused frame using **▭ Box (`B`)** or **↗ Arrow (`A`)** (press `Esc` anytime to cancel selection), and press `M` to pause & focus the note composer.
   - Click **Compare / 对比** (or press `C` to peek-toggle) anytime to verify AI re-renders side-by-side with a frame-locked split wipe, or click **`↻`** (`Shift+R`) to refresh & recover in place.
3. **Send to Agent (Zero Duplicate Injection)**:
   - **One-Click Wakeup**: Click **Send to AI / 发送给 AI** (`window.sidecar.agent.sendMessage`) to post all open annotations directly into the active chat and record the delivery fingerprint so `PreInvocation` never double-sends; **or**
   - **Type in Chat Box**: Simply type your message in Antigravity's chat box — the `PreInvocation` hook (`hooks.json`) automatically attaches open annotations once per change.
4. **Inspect & Act**: Antigravity calls `list_annotations` and `extract_annotation_frames` (rendering exact keyframe PNGs with red boxes and arrows), applies the edits, and marks items `resolved` via `update_annotation_status` (automatically synced back to the UI).

## MCP Tools

| Tool | Purpose |
|---|---|
| `open_video_annotator(video_path?)` | Probes the video via `ffprobe`, registers an unguessable 128-bit random session token, and returns `{ sidecar_url, url, video_stream_url, session_id, video, annotations_path, watcher_script }`. |
| `list_annotations(video_path, status?)` | Reads structured annotations (`open` / `resolved` / all) from `<video_stem>.annotations.json`. |
| `extract_annotation_frames(video_path, annotation_ids?, status?, output_dir?)` | Extracts exact PNG keyframes with clamped red bounding boxes and directional arrows via FFmpeg `drawbox`. |
| `update_annotation_status(video_path, annotation_id, status, resolution_note?)` | Marks an annotation `resolved` or `open` with a resolution note. |
| `export_annotations(video_path, format, output_path?)` | Exports `markdown`, `srt`, or `burned_mp4` (with matching sidecar `.srt`). |

## Security Architecture

- **Loopback-only binding**: Local HTTP & Sidecar servers bind strictly to `127.0.0.1`.
- **DNS rebinding, CSRF & token defense**: Both `server/web.py` and `sidecars/workbench/main.mjs` enforce loopback `Host` (`400`), reject non-local `Origin` (`403`), and require `ANTIGRAVITY_SIDECAR_UI_TOKEN` (or same-origin `Sec-Fetch-Site` in standalone mode) across API, SSE, and export routes.
- **Unguessable 128-bit session tokens**: Both `SharedSessionRegistry` and `SessionRegistry` mint random `secrets.token_hex(16)` tokens while deduplicating per local video path; raw filesystem paths are never accepted on streaming routes.
- **Confinement & atomic locking**: Export outputs are confined to the video's parent directory; sidecar JSON writes use cross-platform file locks (`core/filelock.py`) + `fsync` + atomic `os.replace`, returning HTTP `422` on corrupt JSON instead of overwriting user data.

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
