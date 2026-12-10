# Video Annotator

**English** | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml/badge.svg)](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/oldsixxiaolv/video-annotator)](https://github.com/oldsixxiaolv/video-annotator/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933.svg)](https://nodejs.org/)
[![Mentioned in Awesome Antigravity Plugins](https://awesome.re/mentioned-badge.svg)](https://github.com/biTQ-m/awesome-antigravity-plugins)

Frame-accurate video review plugin & local workbench for **Google Antigravity, Claude Code, and OpenAI Codex CLI** — draw boxes & arrows on exact frames, send visual evidence packs to AI, and A/B split-compare renders locally. Pure Node.js (`>= 20`), zero npm/Python dependencies, and **one-click user-confirmed portable FFmpeg setup** on **Windows, macOS, and Linux**.

![Video Annotator Live Workflow Demo](./assets/demo-live.webp)

*Real Antigravity session: open `Plugins > Video Annotator` → box exact frames → `Send to AI` → agent renders `v2` & self-verifies → split-screen A/B compare → `✓ Approve` + Premiere/Resolve shortcuts.*

---

## ✨ Highlights

- **One-Click Portable FFmpeg (`Windows / macOS / Linux`, User-Confirmed)** — Uses your existing system `ffmpeg` if installed (`< 1 ms`). If missing, prompts you in the panel before downloading and SHA-512 verifying standalone portable binaries into `<plugin_data>/bin/` (never installs binaries silently), or lets you copy a manual install command. No `brew`, `winget`, `7z`, admin privileges, or `PATH` setup required.
- **Universal Codec Playback (`0` Black Screens, `0` Long Sockets)** — Plays standard H.264/WebM at `0%` CPU overhead, and seamlessly transcodes non-browser codecs (**HEVC / `hev1`, Apple ProRes `.mov`, 10-bit, `.mkv`, `.avi`, AC3/EAC3/DTS/PCM**, odd dimensions) on demand via stateless MSE fMP4 segments with bounded server-side LRU caching.
- **Frame-Accurate Canvas, Clipping Waveform & Premiere-Style Zoombar** — Draw & drag-resize bounding boxes (`▭ Box`) and directional arrows (`↗ Arrow`) on exact frames, loop `[In, Out]` spans (`🔁`), spot `>= -1 dBFS` clipping peaks in red on the HD waveform, resize/pan the timeline with the Premiere-style zoombar (zoom up to ~30 frames on screen), smooth scroll/pinch zoom, click timecode/frame to jump directly, and `Cmd/Ctrl + Z` (`30`-step) undo/redo.
- **Closed-Loop `v1 ↔ v2` & In-Place Overwrite A/B Acceptance** — Automatically snapshots pre-render videos (`COPYFILE_FICLONE`) so even in-place re-renders (`out/demo.mp4`) hot-reload and open A/B compare with `Δ` GPU pixel-diff highlight and `±1f` time-offset slip (`Needs Review → ✓ Approve`).
- **Multimodal AI Evidence Pack + Self-Verification MCP** — Integrated right-pane review workbench (`EN / 中文` + 1-click Markdown/SRT/Burned MP4 export) and 5 MCP tools (`open_video_annotator`, `list_annotations`, `extract_annotation_frames` with automatic 1:1 `crop_path`, 4-frame `filmstrip_path`, and `BEFORE|AFTER|DIFF` `diff_path`, batch `update_annotation_status`, `export_annotations`).

---

## 🚀 Install

### Google Antigravity (Native Right-Pane Sidecar — Desktop / IDE)

*Note: The native right-pane Sidecar is available in the **Antigravity Desktop / IDE** app. In terminal-only CLI sessions, use the standalone localhost mode (`node bin/video-annotator.mjs open ./demo.mp4`) below.*

**Option 1 — Paste One Sentence into Antigravity Chat (Recommended)**
> Install this repository into my Antigravity global plugins directory and enable its Sidecar: `https://github.com/oldsixxiaolv/video-annotator`

**Option 2 — CLI or Release ZIP**
```bash
agy plugin install https://github.com/oldsixxiaolv/video-annotator
```
*(Or download `video-annotator-v0.8.0.zip` from [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest) and extract to `~/.gemini/config/plugins/video-annotator/` on macOS/Linux, or `%USERPROFILE%\.gemini\config\plugins\video-annotator\` on Windows.)*

### Claude Code, Claude Desktop & OpenAI Codex (CLI + Desktop App)

**Option A — Claude Code Native Plugin (Marketplace)**
```bash
claude plugin marketplace add oldsixxiaolv/video-annotator
claude plugin install video-annotator@video-annotator
```

**Option B — Built-in Setup CLI (Claude Code, Claude Desktop, and Codex CLI + Desktop)**

Clone or download this repository, then run the zero-dependency setup CLI (registers the user-scoped MCP server with an absolute `node` path so GUI desktop apps work without shell `PATH`, and installs the `video-annotator` skill; supports `--dry-run`, `--force`, and `--uninstall`):

```bash
git clone https://github.com/oldsixxiaolv/video-annotator.git
cd video-annotator

# Configure Claude Code, Claude Desktop, Codex (CLI + Desktop), or all at once:
node bin/video-annotator.mjs setup claude
node bin/video-annotator.mjs setup claude-desktop
node bin/video-annotator.mjs setup codex
# or configure everything detected on your machine:
node bin/video-annotator.mjs setup all
```

> **Choose one method per host (do not mix):** For Claude Code, use **either** the native plugin (`claude plugin install`, Option A) **or** `setup claude` (Option B) — installing both registers duplicate `video-annotator` MCP servers, skills, and hooks (`setup claude` auto-detects an installed Claude plugin and skips by default; run `node bin/video-annotator.mjs setup claude --uninstall` if switching). Likewise, for Codex, use either `setup codex` or the `.codex-plugin/` manifest.

- **Standalone Localhost Mode (any agent, CLI-only Antigravity, or manual review)**:
  ```bash
  node bin/video-annotator.mjs open ./demo.mp4
  ```
- **Data Directory**: Standalone mode stores sessions, caches, and optional portable FFmpeg binaries in your OS app-data directory (`~/Library/Application Support/video-annotator` on macOS, `~/.local/share/video-annotator` on Linux, `%LOCALAPPDATA%\video-annotator` on Windows), reuses `<plugin_data>` if Antigravity already created one, and can be overridden with `VIDEO_ANNOTATOR_DATA_DIR`.

---

## 🎬 3-Step Workflow

1. **Open Video** — In **Antigravity Desktop / IDE**, click **`+` → `Plugins > Video Annotator`** in the right pane; in **Codex Desktop**, it opens directly inside Codex's built-in In-App Browser (`codex://threads/<id>?browserUrl=...`); in **Claude / terminal CLI** (including CLI-only Antigravity), `open_video_annotator` (or `node bin/video-annotator.mjs open ./demo.mp4 --wait`) opens the local workbench (`http://127.0.0.1:<port>`).
2. **Annotate & 1-Click Send** — Pause on any frame (`Space` or `←`/`→`), drag on the video to draw a **Box / Arrow**, write your edit note, and click **`Send to AI`**: Antigravity sends via Sidecar SDK; **Codex / Claude** live waiters wake up immediately, and in **Codex Desktop** clicking **Send to Codex** anytime also projects the prompt directly into your active thread composer (`codex://threads/<id>?prompt=...`) with **zero copy-paste**.
3. **Verify A/B** — AI inspects your exact annotated PNG frames (`image_path`, `crop_path`, `filmstrip_path`), edits or renders `v2`, self-verifies via `BEFORE | AFTER | 4x DIFF`, and marks items **`Needs Review`**. Drag the `⇄` A/B split slider to verify and click **`✓ Approve`**.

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

- **Antigravity Marketplace / CLI** — Updates are managed cleanly by the Antigravity Marketplace (or via `agy plugin install https://github.com/oldsixxiaolv/video-annotator` / downloading the latest ZIP from [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest)). Video Annotator never self-modifies its plugin files or makes background update checks. Your annotations, caches, and user-approved portable FFmpeg binaries live in `<plugin_data>` and are preserved across upgrades.

## License

MIT
