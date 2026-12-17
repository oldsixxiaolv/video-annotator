<div align="center">
  <a href="https://github.lvyihang.top/video-annotator/">
    <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/logo.svg" width="76" alt="Video Annotator Logo" />
  </a>

  <h1>Video Annotator</h1>

  <p>
    <strong>Give coding agents eyes on video — draw on any frame to show what's wrong, let AI inspect &amp; diff renders on its own, and compare before vs after side by side.</strong>
  </p>

  <p>
    Works with <b>Claude Code</b>, <b>Cursor</b>, <b>Codex</b>, <b>VS Code</b>, <b>Windsurf</b>, and <b>Antigravity</b> — for screen recordings, Playwright tests, product demos, Manim, or Remotion.<br />
    100% local (<code>127.0.0.1</code>) · Pure Node.js 20+ · Zero dependencies.
  </p>

  <p>
    <a href="https://www.npmjs.com/package/video-annotator"><img src="https://img.shields.io/npm/v/video-annotator?style=flat-square&color=3b82f6&label=npm" alt="npm version" /></a>
    <a href="https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/oldsixxiaolv/video-annotator/ci.yml?style=flat-square&label=CI" alt="CI" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square&label=License" alt="License: MIT" /></a>
  </p>

  <h4>
    <a href="https://github.lvyihang.top/video-annotator/">▶ Try Online (No Install)</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#connect-agents">Connect Your Agent</a> ·
    <a href="#how-it-works">How It Works</a> ·
    <a href="./README.zh-CN.md">简体中文</a>
  </h4>

  <br />

  <a href="https://github.lvyihang.top/video-annotator/">
    <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/hero-demo.webp" alt="1. Draw right on the exact frame -> 2. Send real pixels to Claude / Cursor -> 3. Compare v1 vs v2 side by side" width="100%" />
  </a>
</div>

---

<a id="quick-start"></a>

## ⚡ Try It in 10 Seconds

Works in **any empty directory** — no sample video required:

```bash
npx video-annotator demo     # Opens immediately with a built-in v1/v2 sample clip
npx video-annotator          # Or open empty and pick any local video
```

Already have a clip or two renders? Run autonomous inspection or visual CI diff right from the terminal:

```bash
npx video-annotator frames ./video.mp4                                                  # 1 smart contact-sheet PNG
npx video-annotator diff ./v1.mp4 ./v2.mp4 --fail-on localized_change,widespread_change # Exit 1 on visual regression
```

---

<a id="connect-agents"></a>

## 🔌 Connect to Your Coding Agent

<p>
  <a href="https://cursor.com/en/install-mcp?name=video-annotator&amp;config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInZpZGVvLWFubm90YXRvciIsIm1jcCJdLCJlbnYiOnsiVklERU9fQU5OT1RBVE9SX01PREUiOiJzdGFuZGFsb25lIn19"><img src="https://img.shields.io/badge/Install_in-Cursor-0f172a?style=for-the-badge&amp;logo=cursor&amp;logoColor=white" alt="Install in Cursor" /></a>
  <a href="https://github.lvyihang.top/video-annotator/install.html?client=vscode"><img src="https://img.shields.io/badge/Install_in-VS_Code-007ACC?style=for-the-badge&amp;logo=visualstudiocode&amp;logoColor=white" alt="Install in VS Code" /></a>
</p>

| Client | Recommended Setup | Native Plugin (Optional) |
| :--- | :--- | :--- |
| **Claude Code** | `npx video-annotator setup claude` *(MCP + `UserPromptSubmit` hook)* | `claude plugin marketplace add oldsixxiaolv/video-annotator && claude plugin install video-annotator@video-annotator` |
| **Cursor** | Click **Install in Cursor** above, or `npx video-annotator setup cursor` | Writes `~/.cursor/mcp.json` |
| **OpenAI Codex** | `npx video-annotator setup codex` *(writes `~/.codex/config.toml`)* | `codex plugin marketplace add oldsixxiaolv/video-annotator && codex plugin add video-annotator@video-annotator` |
| **Antigravity** | `agy plugin install https://github.com/oldsixxiaolv/video-annotator` | Right-pane Sidecar + MCP + hook (enable in **Customizations → Installed**) |
| **VS Code / Windsurf** | Click **Install in VS Code** above, or `npx video-annotator setup vscode` / `windsurf` | Writes VS Code `User/mcp.json` or Windsurf `mcp_config.json` |
| **Claude Desktop / All** | `npx video-annotator setup claude-desktop` or `npx video-annotator setup all` | Configures every detected client at once |

Restart your client once after setup. Pass `--dry-run` to preview or `--uninstall` anytime to remove cleanly.  
Prefer running from source? `git clone https://github.com/oldsixxiaolv/video-annotator.git && node video-annotator/bin/video-annotator.mjs demo`.

---

<a id="how-it-works"></a>

## 🎯 Two Core Workflows

### 1. Visual Frame Pinpointing (Human → Agent)

Stop pausing a video, pasting blurry screenshots, and typing *"around 0:12, move that pill left and brighten the dark card."*

<table>
  <tr>
    <td width="33.3%" valign="top">
      <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/step-1-draw.png" alt="1. Draw right on the exact frame" width="100%" />
      <br />
      <b>1. Draw on the frame</b><br />
      <sub>Step frame by frame, draw a box, move-to target, or arrow directly on what's wrong, and add a 1-line note.</sub>
    </td>
    <td width="33.3%" valign="top">
      <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/step-2-agent-mcp.png" alt="2. Send real pixels to Claude or Cursor" width="100%" />
      <br />
      <b>2. Send to your AI</b><br />
      <sub>Over stdio MCP, your agent receives the marked frame, a 1:1 crop of the boxed region, pixel offsets, and a 4× diff self-check.</sub>
    </td>
    <td width="33.3%" valign="top">
      <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/step-3-ab-compare.png" alt="3. Compare v1 vs v2 side by side" width="100%" />
      <br />
      <b>3. Compare v1 vs v2</b><br />
      <sub>After re-rendering, drag the frame-locked A/B curtain across before &amp; after, confirm the fix, and click Approve.</sub>
    </td>
  </tr>
</table>

### 2. Autonomous Agent Vision &amp; Visual Diff (Zero Human Drawing Needed)

Even when nobody draws a box first — such as inspecting a failed **Playwright `.webm` recording**, verifying a freshly rendered clip, or gating visual regressions in CI — your agent can watch and diff videos by itself:

- **1-Image Smart Contact Sheet (`inspect_video_frames` / `frames`):** deduplicates static UI padding via FFmpeg `mpdecimate`, injects motion/flash peaks, burns `#NN MM:SS.ms F<frame>` badges onto each tile, extracts embedded subtitles, supports 1:1 native-pixel ROI crop zoom, and returns the sheet inline as an MCP `image` block.
- **Typo-Sensitive, Re-Encode-Safe Video Diff (`compare_videos` / `diff`):** catches `14×10 px` glyph edits on `1280×720` (`gblur` + overlapping `8×8` block diff) while ignoring CRF re-encoding noise, auto-detects temporal trim shifts (`retime_only`), renders a `BEFORE | AFTER | 4× DIFF` sheet, and overlays red diff boxes + timeline markers directly inside the A/B workbench.

---

<details>
<summary>🛠 More tools, 8 MCP tools &amp; keyboard shortcuts (press <code>?</code> in workbench)</summary>

- **Watch a render folder:** `npx video-annotator watch ./out` auto-loads new renders and links the previous cut for A/B compare.
- **Extra markup tools:** Move-To target box (`G`), freehand pen (`P`), `#HEX` eyedropper (`E`), paste reference images (`⌘/Ctrl+V`), 12×12 alignment grid (`Shift+G`), undo/redo (`⌘/Ctrl+Z`).
- **Auto-QC, subtitles &amp; export:** optional local FFmpeg checks (black frames, frozen frames, silence gaps, LUFS loudness, scene cuts), opt-in local Whisper transcription (`VIDEO_ANNOTATOR_WHISPER_MODEL=/path/to/ggml.bin`, never auto-downloaded), HD audio waveform, and export to Markdown, SRT, DaVinci Resolve `.edl`, Final Cut / Premiere `.fcpxml`, or burned-in MP4.
- **8 stdio MCP tools (plus `VIDEO_ANNOTATOR_MCP_TOOLS=lean` ~1,670-token 5-tool mode):** `open_video_annotator`, `list_annotations`, `extract_annotation_frames`, `update_annotation_status`, `inspect_video_frames`, `compare_videos`, `inspect_video_qc`, `export_annotations`.

| Key | Action |
| :--- | :--- |
| `Space` / `K` | Play / Pause |
| `←` `→` or `,` `.` | Step ±1 frame (`Shift` = ±5) |
| `J` / `L` | Back 1s / Speed `1× → 4×` |
| `B` / `G` / `A` / `P` / `E` | Box / Target box / Arrow / Pen / Eyedropper |
| `I` / `O` / `X` | Set In / Out / Clear range |
| `[` `]` / `C` | Prev/Next note / Toggle A/B compare |
| `⌘/Ctrl + Z` / `⇧Z` | Undo / Redo |
| `Esc` / `⌘/Ctrl + ↵` | Cancel / Add note |

</details>

<details>
<summary>🔒 Local-only privacy, Send mechanics &amp; macOS Accessibility</summary>

- **100% local (`127.0.0.1`):** nothing is uploaded to any server; zero telemetry; directory browser is confined to strict allowlisted workspace/media roots (use the native System Dialog for files anywhere else).
- **MCP path (recommended, zero OS permissions):** when an MCP call (`open_video_annotator` with `wait_for_submit`) is waiting, clicking **Send** returns notes directly over stdio — no clipboard, no OS automation, no Accessibility permission.
- **Best-effort clipboard / focus fallback:** when no MCP waiter is active, **Send** copies notes to your clipboard and focuses your host app. Optional macOS auto-paste checks `frontmostApplication.bundleIdentifier` first and can be disabled anytime via `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1` or by not granting Accessibility. In Claude Code, the `UserPromptSubmit` hook injects open notes automatically with zero OS permissions.
- **No silent downloads or self-updates:** portable FFmpeg is only downloaded if missing and explicitly confirmed; updates come from `npm`, `git pull`, or [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest). Data is stored in your OS app-data folder (override with `VIDEO_ANNOTATOR_DATA_DIR`).

</details>

---

## Acknowledgments

Autonomous contact-sheet inspection, visual regression diffing, and MCP token-budget ideas were informed by open-source work in [`mcp-video-analyzer`](https://github.com/guimatheus92/mcp-video-analyzer), [`claudeclip`](https://github.com/gulkoa/claudeclip), [`hyperframes`](https://github.com/heygen-com/hyperframes), and high-level signal-processing concepts discussed in [`lampo`](https://github.com/lampo-vr/lampo) (all Video Annotator code is an independent zero-dependency MIT implementation).

## License

MIT
