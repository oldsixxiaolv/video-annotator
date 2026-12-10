# Video Annotator

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml/badge.svg)](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/oldsixxiaolv/video-annotator)](https://github.com/oldsixxiaolv/video-annotator/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Mentioned in Awesome Antigravity Plugins](https://awesome.re/mentioned-badge.svg)](https://github.com/biTQ-m/awesome-antigravity-plugins)

Stop screenshotting frames to explain video edits to your AI.

Pause on the exact frame, draw a box or arrow, write what's wrong, and hit **Send**. Works in **Google Antigravity** (right-pane Sidecar) and **OpenAI Codex** (built-in browser + direct composer delivery). Pure Node.js 20+, zero dependencies.

![Video Annotator demo](./assets/demo-live.webp)

## Quick Start

### Antigravity (Desktop / IDE)

```bash
agy plugin install https://github.com/oldsixxiaolv/video-annotator
```

Or paste the repo URL into Antigravity chat and ask it to install the plugin. Open it from the right pane: **`+` → `Plugins > Video Annotator`**.
*(The right-pane Sidecar is Desktop/IDE only; in terminal-only sessions, use Standalone mode below.)*

### Codex (Desktop & CLI)

Install directly as a native Codex plugin:

```bash
codex plugin marketplace add oldsixxiaolv/video-annotator
codex plugin add video-annotator@video-annotator
```

Or from a local clone (use one method, not both):

```bash
git clone https://github.com/oldsixxiaolv/video-annotator.git
cd video-annotator
node bin/video-annotator.mjs setup codex
```

Restart Codex once. In **Codex Desktop**, videos open inside the built-in browser (you can also drag & drop local video files right into the pane) and clicking **Send to Codex** drops your notes straight into the active thread composer — no copy-paste, with optional auto-send and 1-click approval notify.

### Standalone (any editor or manual review)

```bash
node bin/video-annotator.mjs open ./demo.mp4
```

## What's inside

- **Frame-accurate markup** — draw/resize boxes (`B`) and arrows (`A`), mark `[In, Out]` ranges (`I`/`O`), loop spans, and undo/redo (`⌘/Ctrl+Z`).
- **Real visual context for the AI** — sends annotated frames, 1:1 crop zooms, and 4-frame filmstrips over MCP; after re-rendering, the agent self-checks with a `BEFORE | AFTER | DIFF` image.
- **A/B split compare** — drag the `⇄` divider to compare `v1` vs `v2` (works even when a render overwrites the same file), toggle `Δ` pixel-diff, slip `±1f`, and click **Approve**.
- **Plays anything, zero setup** — native playback for H.264/WebM; on-demand playback for HEVC, ProRes `.mov`, 10-bit, MKV, and AVI. Missing `ffmpeg`? The UI asks before downloading a portable binary (Windows / macOS / Linux).
- **Audio & export** — HD waveform with red clipping markers (`>= -1 dBFS`), Premiere-style zoombar, EN/中文 UI, and 1-click export to Markdown, SRT, or burned-in MP4.

<details>
<summary>Keyboard shortcuts (press <code>?</code> in the workbench)</summary>

| Key | Action |
| :--- | :--- |
| `Space` / `K` | Play / Pause |
| `←` `→` or `,` `.` | Step ±1 frame (`Shift` = ±5) |
| `J` / `L` | Back 1s / Speed ramp `1× → 4×` |
| `B` / `A` / `M` | Box / Arrow / Focus note |
| `I` / `O` / `X` | Set In / Out / Clear range |
| `[` / `]` / `C` | Prev / Next note / Peek A/B compare |
| `Wheel` / `Pinch` / `=` `-` `\` | Zoom timeline / Reset `1×` |
| `⌘/Ctrl + Z` / `⇧Z` | Undo / Redo |
| `Esc` / `⌘/Ctrl + ↵` | Cancel / Submit note |

</details>

## Notes

- **Data directory:** Reuses Antigravity `<plugin_data>` if it exists, otherwise stores cache/sessions in your OS app-data folder (`~/Library/Application Support/video-annotator`, `~/.local/share/video-annotator`, or `%LOCALAPPDATA%\video-annotator`). Override with `VIDEO_ANNOTATOR_DATA_DIR`.
- **No silent downloads or self-updates:** Updates come from Antigravity Marketplace, `git pull`, or [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest).

## License

MIT
