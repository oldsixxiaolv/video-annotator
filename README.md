# Video Annotator

**English** | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml/badge.svg)](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/oldsixxiaolv/video-annotator)](https://github.com/oldsixxiaolv/video-annotator/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933.svg)](https://nodejs.org/)

Frame-accurate video review plugin for **Google Antigravity** — draw boxes & arrows on exact frames, send visual evidence packs to AI, and A/B split-compare renders locally. Pure Node.js (`>= 20`), zero npm/Python dependencies, and **one-click user-confirmed portable FFmpeg setup** on **Windows, macOS, and Linux**.

![Video Annotator Live Workflow Demo](./assets/demo-live.webp)

*Real Antigravity session: open `Plugins > Video Annotator` → box exact frames → `Send to AI` → agent renders `v2` & self-verifies → split-screen A/B compare → `✓ Approve` + Premiere/Resolve shortcuts.*

---

## ✨ Highlights

- **One-Click Portable FFmpeg (`Windows / macOS / Linux`, User-Confirmed)** — Uses your existing system `ffmpeg` if installed (`< 1 ms`). If missing, prompts you in the panel before downloading and SHA-512 verifying standalone portable binaries into `<plugin_data>/bin/` (never installs binaries silently), or lets you copy a manual install command. No `brew`, `winget`, `7z`, admin privileges, or `PATH` setup required.
- **Universal Codec Playback (`0` Black Screens, `0` Long Sockets)** — Plays standard H.264/WebM at `0%` CPU overhead, and seamlessly transcodes non-browser codecs (**HEVC / `hev1`, Apple ProRes `.mov`, 10-bit, `.mkv`, `.avi`, AC3/EAC3/DTS/PCM**, odd dimensions) on demand via stateless MSE fMP4 segments with bounded server-side LRU caching.
- **Frame-Accurate Canvas, Clipping Waveform & Premiere-Style Zoombar** — Draw & drag-resize bounding boxes (`▭ Box`) and directional arrows (`↗ Arrow`) on exact frames, loop `[In, Out]` spans (`🔁`), spot `>= -1 dBFS` clipping peaks in red on the HD waveform, resize/pan the timeline with the Premiere-style zoombar (zoom up to ~30 frames on screen), smooth scroll/pinch zoom, click timecode/frame to jump directly, and `Cmd/Ctrl + Z` (`30`-step) undo/redo.
- **Closed-Loop `v1 ↔ v2` & In-Place Overwrite A/B Acceptance** — Automatically snapshots pre-render videos (`COPYFILE_FICLONE`) so even in-place re-renders (`out/demo.mp4`) hot-reload and open A/B compare with `Δ` GPU pixel-diff highlight and `±1f` time-offset slip (`Needs Review → ✓ Approve`).
- **Multimodal AI Evidence Pack + Self-Verification MCP** — Integrated right-pane review workbench (`EN / 中文` + 1-click Markdown/SRT/Burned MP4 export) and 7 MCP tools (`open_video_annotator`, `list_annotations`, `extract_annotation_frames` with automatic 1:1 `crop_path`, 4-frame `filmstrip_path`, and `BEFORE|AFTER|DIFF` `diff_path`, batch `update_annotation_status`, `export_annotations`, `check_for_updates`, `apply_update`).

---

## 🚀 Install (Google Antigravity)

### Option 1 — Paste One Sentence into Antigravity Chat (Recommended)
> Install this repository into my Antigravity global plugins directory and enable its Sidecar: `https://github.com/oldsixxiaolv/video-annotator`

### Option 2 — CLI or Release ZIP
```bash
agy plugin install https://github.com/oldsixxiaolv/video-annotator
```
*(Or download `video-annotator-v0.7.4.zip` from [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest) and extract to `~/.gemini/config/plugins/video-annotator/` on macOS/Linux, or `%USERPROFILE%\.gemini\config\plugins\video-annotator\` on Windows.)*

---

## 🎬 3-Step Workflow

1. **Open Video** — Click **`+` → `Plugins > Video Annotator`** in the right pane and pick any local video (active workspace, external SSD/USB drive, folder browser, or native file dialog).
2. **Annotate Frames** — Pause on any frame (`Space` or `←`/`→`), drag on the video to draw a **Box / Arrow**, write your edit note, and click **`Send to AI`**.
3. **Verify A/B** — AI inspects your exact annotated PNG frames, edits or renders `v2`, and marks items **`Needs Review`**. Drag the `⇄` A/B split slider to verify and click **`✓ Approve`**.

---

## ⌨️ Shortcuts (Press `?` in Workbench)

| Shortcut | Action |
| :--- | :--- |
| `Space` / `K` | Play / Pause |
| `←` `→` or `,` `.` | Step `-1` / `+1` frame (hold `Shift` for `±5` frames) |
| `J` / `L` | Back `1s` / Ramp playback speed `1× → 4×` |
| `Wheel / Pinch / = - \` | Smooth zoom, drag zoombar handles to resize or middle to pan, `\` resets `1×` |
| `B` / `A` / `M` | Box tool / Arrow tool / Pause & focus note |
| `I` / `O` / `X` | Set In / Set Out / Clear time span |
| `[` / `]` / `C` | Prev / Next annotation / Peek A/B split compare |
| `⌘/Ctrl + Z` / `⇧Z` | Undo / Redo canvas & annotations |
| `Esc` / `⌘/Ctrl + ↵` | Clear selection or dialog / Submit note |

## 🔄 Updates

- **One-Click In-Panel Update** — Video Annotator checks `latest.json` at most once every 6h in the background (5 s timeout, silent offline, or immediately when clicking **Refresh**). Click **Update Now** in the banner (works on both ZIP and `agy plugin install` / `.git` installs while protecting uncommitted local dev edits) to download, verify SHA-256, atomically update files on Windows/macOS/Linux, and close & reopen the panel to apply — with one-click **Rollback** inside Release Notes.
- **Ask AI to Update** — Tell your Antigravity agent *"Update Video Annotator"* (`check_for_updates` → `apply_update`). Your annotations, caches, and FFmpeg live in `<plugin_data>` and are never modified.

## License

MIT
