# Video Annotator

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml/badge.svg)](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/oldsixxiaolv/video-annotator)](https://github.com/oldsixxiaolv/video-annotator/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Mentioned in Awesome Antigravity Plugins](https://awesome.re/mentioned-badge.svg)](https://github.com/biTQ-m/awesome-antigravity-plugins)

Stop screenshotting frames to explain video edits to your AI.

Pause on the exact frame, draw a box or arrow, write what's wrong, and hit **Send**. Works in **Google Antigravity**, **OpenAI Codex**, **Claude** (Desktop & Code), and **Cursor** — with 1-click composer delivery (`Prefill` or `Auto-send`). Pure Node.js 20+, zero dependencies.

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

Restart Codex once. In **Codex Desktop**, videos open inside the built-in browser (you can also drag & drop local video files right into the pane) and clicking **Send to Codex ▾** drops your notes straight into the active thread composer (`Prefill` or `Auto-send`) with 1-click approval notify.

### Claude (Desktop & Code) & Cursor

```bash
git clone https://github.com/oldsixxiaolv/video-annotator.git
cd video-annotator
node bin/video-annotator.mjs setup claude          # Claude Code (MCP + skill + UserPromptSubmit hook)
node bin/video-annotator.mjs setup claude-desktop  # Claude Desktop
node bin/video-annotator.mjs setup cursor          # Cursor (~/.cursor/mcp.json + skill)
# Or configure every detected host at once:
node bin/video-annotator.mjs setup all
```

Restart the app once (pass `--uninstall` anytime to remove cleanly). Clicking **Send to Claude ▾** or **Send to Cursor ▾** delivers directly into the active conversation composer with the same two-option split button (`Prefill composer` or `Send immediately`) plus 1-click `✓ Approve`. *(On macOS, grant Accessibility once when prompted if you want auto-paste / auto-send.)*

### Standalone (any editor or manual review)

```bash
node bin/video-annotator.mjs open ./demo.mp4
```

## What's inside

- **Precision visual markup** — draw/resize boxes (`B`), drag a green **Move-To** ghost box (`G`) for exact pixel offsets & scale, draw arrows (`A`) or freehand sketches (`P`), sample exact `#HEX` colors (`E`), paste reference images (`⌘/Ctrl+V`), mark `[In, Out]` spans, and undo/redo (`⌘/Ctrl+Z`).
- **Auto-QC radar** — 1-click FFmpeg check (and `inspect_video_qc` MCP tool) flags black flashes, frozen frames, silence gaps, LUFS loudness, and scene cuts (`Shift+[`/`]`), and turns any issue into an AI note in one click.
- **Real visual context for the AI** — sends annotated frames, pixel `move_delta`, 1:1 crop zooms, 4-frame filmstrips, and pasted reference images over MCP; after re-rendering, the agent self-checks with `BEFORE | AFTER | DIFF` and `inspect_video_qc`.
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
| `B` / `G` / `A` / `P` / `E` | Box / Move-To / Arrow / Pen / Eyedropper |
| `I` / `O` / `X` | Set In / Out / Clear range |
| `[` `]` / `Shift+[` `]` / `C` | Prev/Next note / Prev/Next scene cut / Peek A/B |
| `Wheel` / `Pinch` / `=` `-` `\` | Zoom timeline / Reset `1×` |
| `⌘/Ctrl + Z` / `⇧Z` | Undo / Redo |
| `Esc` / `⌘/Ctrl + ↵` | Cancel / Submit note |

</details>

## Notes

- **Data directory:** Reuses Antigravity `<plugin_data>` if it exists, otherwise stores cache/sessions in your OS app-data folder (`~/Library/Application Support/video-annotator`, `~/.local/share/video-annotator`, or `%LOCALAPPDATA%\video-annotator`). Override with `VIDEO_ANNOTATOR_DATA_DIR`.
- **No silent downloads or self-updates:** Updates come from Antigravity Marketplace, `git pull`, or [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest).

## License

MIT
