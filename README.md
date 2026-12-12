# Video Annotator

> Mark the exact frame, tell your coding agent what to fix, and compare v1 vs v2 side by side.

English | [简体中文](./README.zh-CN.md)

I was making videos with Remotion and Claude Code, and got tired of pausing, taking screenshots, and typing *"at 0:12, move the logo 20px left and fix that dark frame."*

So I built a local workbench for it: pause on the exact frame, draw a box or arrow, send the marked frames straight to your coding agent (**Claude Code**, **Cursor**, **Codex**, **VS Code**, **Windsurf**, or **Antigravity**), and compare v1 vs v2 side by side after re-rendering. Pure Node.js 20+, zero dependencies.

https://github.com/user-attachments/assets/149b8aca-daa7-4820-a04a-797a602a0047

## Try it in one command

Open any local video (Remotion render, Manim clip, Playwright `.webm`, or screen recording):

```bash
npx video-annotator open ./demo.mp4
```

### Connect to Claude Code or Cursor

```bash
npx video-annotator setup claude          # Claude Code (MCP + UserPromptSubmit hook)
npx video-annotator setup claude-desktop  # Claude Desktop
npx video-annotator setup cursor          # Cursor (~/.cursor/mcp.json)
```

[![Install in Cursor](https://img.shields.io/badge/Cursor-Install_MCP-000000?style=flat-square&logo=cursor&logoColor=white)](cursor://anysphere.cursor-deeplink/mcp/install?name=video-annotator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInZpZGVvLWFubm90YXRvciIsIm1jcCJdLCJlbnYiOnsiVklERU9fQU5OT1RBVE9SX01PREUiOiJzdGFuZGFsb25lIn19)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_MCP-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%3A%2522video-annotator%2522%2C%2522command%2522%3A%2522npx%2522%2C%2522args%2522%3A%255B%2522-y%2522%2C%2522video-annotator%2522%2C%2522mcp%2522%255D%2C%2522env%2522%3A%257B%2522VIDEO_ANNOTATOR_MODE%2522%3A%2522standalone%2522%257D%257D)

Restart once (pass `--uninstall` anytime to remove cleanly).

<details>
<summary>Other editors (Codex, VS Code, Windsurf, Antigravity, local clone)</summary>

- **Codex:** `codex plugin marketplace add oldsixxiaolv/video-annotator && codex plugin add video-annotator@video-annotator` (or `npx video-annotator setup codex`, pick one).
- **VS Code / Windsurf:** `npx video-annotator setup vscode` or `npx video-annotator setup windsurf` (or `setup all` to configure every detected host).
- **Antigravity (Desktop / IDE right pane):** `agy plugin install https://github.com/oldsixxiaolv/video-annotator`, then open `+ → Plugins > Video Annotator`.
- **From a local clone:** `git clone https://github.com/oldsixxiaolv/video-annotator.git && node video-annotator/bin/video-annotator.mjs open ./demo.mp4`.

</details>

## What it does

1. **Draw directly on a frame** — step frame by frame, draw a box, arrow, or destination box, and add a short note (or mark an `[In, Out]` range).
2. **Send real visual context to your agent** — over MCP, the agent reads your notes and extracts the annotated PNG, a 1:1 crop of the boxed area, pixel move offsets, and a 4-frame strip for ranges so it sees what you mean instead of guessing.
3. **Compare v1 vs v2 side by side** — after a re-render, drag the split-screen slider or toggle pixel diff, then mark notes approved.

<details>
<summary>More features & keyboard shortcuts (press <code>?</code> in the workbench)</summary>

- **Watch a render folder:** `npx video-annotator watch ./out` (works with Remotion `./out`, Manim `./media/videos`, Playwright `./test-results`, Blender `./renders`) automatically loads new renders and links the previous cut for A/B compare.
- **Extra markup tools:** freehand pen (`P`), color eyedropper for `#HEX` (`E`), paste reference images (`⌘/Ctrl+V`), undo/redo (`⌘/Ctrl+Z`).
- **FFmpeg checks (`QC` / `inspect_video_qc`):** flags black frames, frozen frames, silence gaps, LUFS loudness, and scene cuts (`Shift+[`/`]`).
- **Playback & export:** plays H.264/WebM natively and HEVC/ProRes/MKV/AVI on demand (prompts before downloading portable FFmpeg if missing), HD audio waveform, EN/中文 UI, and export to Markdown, SRT, DaVinci Resolve `.edl`, Final Cut / Premiere `.fcpxml`, or burned-in MP4.

| Key | Action |
| :--- | :--- |
| `Space` / `K` | Play / Pause |
| `←` `→` or `,` `.` | Step ±1 frame (`Shift` = ±5) |
| `J` / `L` | Back 1s / Speed `1× → 4×` |
| `B` / `G` / `A` / `P` / `E` | Box / Target box / Arrow / Pen / Eyedropper |
| `Shift + G` | Toggle 12×12 fine alignment grid (`Shift` drag to snap) |
| `I` / `O` / `X` | Set In / Out / Clear range |
| `[` `]` / `Shift+[` `]` / `C` | Prev/Next note / Prev/Next cut / Toggle A/B |
| `Wheel` / `Pinch` / `=` `-` `\` | Zoom timeline / Reset `1×` |
| `⌘/Ctrl + Z` / `⇧Z` | Undo / Redo |
| `Esc` / `⌘/Ctrl + ↵` | Cancel / Add note |

</details>

## How Send works (and macOS Accessibility)

- **When an MCP call is waiting** (`open_video_annotator` with `wait_for_submit`): clicking **Send** returns your notes directly over stdio MCP. No clipboard, no OS automation, no system permissions.
- **When no MCP call is waiting:** clicking **Send** copies the formatted notes to your clipboard and switches focus to your host app (or opens a `codex://` thread link in Codex).
  - If you want the workbench to also paste (`⌘V`) or press `Return` automatically on macOS, it checks `NSWorkspace.frontmostApplication.bundleIdentifier` first so keystrokes only fire when the target app (Claude, Cursor, Codex, VS Code, Windsurf, or your terminal) is actually in front.
  - **How to turn it off:** you don't have to grant Accessibility at all — or set `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1` to disable all OS keystroke automation. Decline or revoke it in *System Settings → Privacy & Security → Accessibility*, or keep the dropdown on **Prefill** and paste manually. In Claude Code, the `UserPromptSubmit` hook also injects open notes automatically with zero OS permissions.

## Notes

- **Local only:** everything runs on `127.0.0.1`; nothing is uploaded to any server.
- **Data directory:** stored in your OS app-data folder (`~/Library/Application Support/video-annotator`, `~/.local/share/video-annotator`, or `%LOCALAPPDATA%\video-annotator`), or reuses Antigravity `<plugin_data>` if already present. Override with `VIDEO_ANNOTATOR_DATA_DIR`.
- **No silent downloads or self-updates:** FFmpeg is only downloaded if missing and explicitly confirmed; updates come from `npm`, `git pull`, or [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest).

## License

MIT

[![CI](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml/badge.svg)](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/oldsixxiaolv/video-annotator)](https://github.com/oldsixxiaolv/video-annotator/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Mentioned in Awesome Antigravity Plugins](https://awesome.re/mentioned-badge.svg)](https://github.com/biTQ-m/awesome-antigravity-plugins)
[![Agentic Awesome Skills](https://img.shields.io/badge/Agentic_Awesome_Skills-Included-blueviolet.svg)](https://github.com/sickn33/agentic-awesome-skills/tree/main/skills/video-annotator)
[![Glama MCP Server](https://glama.ai/mcp/servers/oldsixxiaolv/video-annotator/badges/score.svg)](https://glama.ai/mcp/servers/oldsixxiaolv/video-annotator)
