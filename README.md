<div align="center">
  <a href="https://oldsixxiaolv.github.io/video-annotator/">
    <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/logo.svg" width="76" alt="Video Annotator Logo" />
  </a>

  <h1>Video Annotator</h1>

  <p>
    <strong>Point directly on a video frame to show what's wrong, send it to your coding agent, and compare before vs after side by side.</strong>
  </p>

  <p>
    Built for editing and iterating on videos with <b>Claude Code</b>, <b>Cursor</b>, <b>Codex</b>, <b>VS Code</b>, <b>Windsurf</b>, or <b>Antigravity</b> — whether you're working on screen recordings, product demos, AI-generated clips, Manim, or Remotion.<br />
    100% local (<code>127.0.0.1</code>). Pure Node.js 20+, zero dependencies.
  </p>

  <p>
    <a href="https://www.npmjs.com/package/video-annotator"><img src="https://img.shields.io/npm/v/video-annotator?style=flat-square&color=3b82f6&label=npm" alt="npm version" /></a>
    <a href="https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/oldsixxiaolv/video-annotator/ci.yml?style=flat-square&label=CI" alt="CI" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" alt="License: MIT" /></a>
  </p>

  <h4>
    <a href="https://oldsixxiaolv.github.io/video-annotator/">▶ Try Online (No Install)</a> ·
    <a href="#-try-it-in-10-seconds">Try Locally</a> ·
    <a href="#-the-3-step-loop">How It Works</a> ·
    <a href="./README.zh-CN.md">简体中文</a>
  </h4>

  <br />

  <a href="https://oldsixxiaolv.github.io/video-annotator/">
    <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/hero-demo.webp" alt="1. Draw right on the exact frame -> 2. Send real pixels to Claude / Cursor -> 3. Compare v1 vs v2 side by side" width="100%" />
  </a>
</div>

---

## ⚡ Try It in 10 Seconds

Works in **any empty directory** — no sample file required:

```bash
npx video-annotator demo     # Opens immediately with a built-in v1/v2 sample clip
npx video-annotator          # Or open empty and pick any local video
```

### Connect to Claude Code, Cursor, or Codex

<p>
  <a href="cursor://anysphere.cursor-deeplink/mcp/install?name=video-annotator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInZpZGVvLWFubm90YXRvciIsIm1jcCJdLCJlbnYiOnsiVklERU9fQU5OT1RBVE9SX01PREUiOiJzdGFuZGFsb25lIn19"><img src="https://img.shields.io/badge/Install_in-Cursor-0f172a?style=for-the-badge&logo=cursor&logoColor=white" alt="Install in Cursor" /></a>
  <a href="https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%3A%2522video-annotator%2522%2C%2522command%2522%3A%2522npx%2522%2C%2522args%2522%3A%255B%2522-y%2522%2C%2522video-annotator%2522%2C%2522mcp%2522%255D%2C%2522env%2522%3A%257B%2522VIDEO_ANNOTATOR_MODE%2522%3A%2522standalone%2522%257D%257D"><img src="https://img.shields.io/badge/Install_in-VS_Code-007ACC?style=for-the-badge&logo=visualstudiocode&logoColor=white" alt="Install in VS Code" /></a>
</p>

```bash
npx video-annotator setup claude          # Claude Code (MCP + UserPromptSubmit hook)
npx video-annotator setup claude-desktop  # Claude Desktop
npx video-annotator setup cursor          # Cursor (~/.cursor/mcp.json)
npx video-annotator setup codex           # Codex
```

Restart once after setup (pass `--uninstall` anytime to remove cleanly).

<details>
<summary>Other clients (VS Code, Windsurf, Antigravity, local clone)</summary>

- **VS Code / Windsurf:** `npx video-annotator setup vscode` or `npx video-annotator setup windsurf` (or `setup all` for every detected host).
- **Antigravity (right-pane Sidecar):** `agy plugin install https://github.com/oldsixxiaolv/video-annotator`, then open `+ → Plugins > Video Annotator`.
- **Codex Marketplace plugin:** `codex plugin marketplace add oldsixxiaolv/video-annotator && codex plugin add video-annotator@video-annotator`.
- **From a local clone:** `git clone https://github.com/oldsixxiaolv/video-annotator.git && node video-annotator/bin/video-annotator.mjs demo`.

</details>

---

## 🎯 The 3-Step Loop

Stop pausing a video, taking screenshots, and typing *"around 0:12, move that pill a little left and fix the dark card."*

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

---

## 👁️ Autonomous Agent Vision &amp; Visual Diff (Zero Human Annotations Required)

Even when nobody draws a box first — such as inspecting a failed **Playwright `.webm` recording**, checking a freshly rendered clip, or gating visual regressions in CI — your agent can watch and diff videos on its own:

- **1-Image Smart Contact Sheet (`inspect_video_frames` / `frames`):** deduplicates static UI padding via FFmpeg `mpdecimate`, injects motion/flash peaks, burns `#NN MM:SS.ms F<frame>` badges onto each tile, extracts embedded subtitles, supports 1:1 native-pixel ROI crop zoom, and returns the sheet directly inline as an MCP `image` block.
- **Typo-Sensitive, Re-Encode-Safe Video Diff (`compare_videos` / `diff`):** catches `14×10 px` glyph edits on `1280×720` (`gblur` + overlapping `8×8` block diff) while ignoring CRF re-encoding noise, auto-detects temporal trim shifts (`retime_only`), renders a `BEFORE | AFTER | 4× DIFF` sheet, and overlays red diff boxes + timeline markers directly inside the A/B workbench.

```bash
npx video-annotator frames ./test-results/login-fail/video.webm
npx video-annotator diff ./out/v1.mp4 ./out/v2.mp4 --fail-on localized_change,widespread_change
```

---

<details>
<summary>🛠 More tools, MCP reference &amp; keyboard shortcuts (press <code>?</code> in workbench)</summary>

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
