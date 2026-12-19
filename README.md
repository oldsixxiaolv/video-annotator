<div align="center">
  <a href="https://github.lvyihang.top/video-annotator/">
    <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/logo.svg" width="76" alt="Video Annotator Logo" />
  </a>

  <h1>Video Annotator</h1>

  <p>
    <strong>Give coding agents eyes on video.</strong><br />
    Draw on any frame, send real pixels and offsets to Claude, Cursor, or Codex over MCP, and compare v1 vs v2 side by side.<br />
    <sub>Remotion / HyperFrames / Playwright generate the video. Video Annotator verifies the pixels.</sub>
  </p>

  <p>
    Works with <b>Claude Code</b>, <b>Cursor</b>, <b>Codex</b>, <b>VS Code</b>, <b>Windsurf</b>, and <b>Antigravity</b> · 100% local (<code>127.0.0.1</code>) · Node.js 20+ · Zero dependencies.
  </p>

  <p>
    <a href="https://www.npmjs.com/package/video-annotator"><img src="https://img.shields.io/npm/v/video-annotator?style=flat-square&color=3b82f6&label=npm" alt="npm version" /></a>
    <a href="https://github.com/oldsixxiaolv/video-annotator/releases/latest"><img src="https://img.shields.io/github/v/release/oldsixxiaolv/video-annotator?style=flat-square&label=Releases" alt="Latest release" /></a>
    <a href="https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/oldsixxiaolv/video-annotator/ci.yml?style=flat-square&label=CI" alt="CI" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square&label=License" alt="License: MIT" /></a>
  </p>

  <h4>
    <a href="https://github.lvyihang.top/video-annotator/">Try Online (No Install)</a> ·
    <a href="#quick-start">10 Seconds</a> ·
    <a href="#connect-agents">Connect</a> ·
    <a href="#how-it-works">How It Works</a> ·
    <a href="./README.zh-CN.md">简体中文</a>
  </h4>

  <br />

  <a href="https://github.lvyihang.top/video-annotator/">
    <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/hero-demo.webp" alt="Real Codex + Video Annotator recording: draw box and arrow on video frames, click Send to Codex, and drag the A/B split curtain to reveal the brighter room and new spaceship" width="100%" />
  </a>
  <p>
    <sub>Real Codex + Video Annotator session (15.6s, cropped from 4K60) · <a href="./docs/assets/demo-12s.mp4">Watch HD MP4</a></sub>
  </p>
</div>

---

<a id="quick-start"></a>

## 10 seconds

Works in any empty directory — no sample video required:

```bash
npx video-annotator demo     # Opens with a built-in v1/v2 sample clip
npx video-annotator          # Opens empty so you can pick any local video
```

Already have a clip or two renders? Run contact sheets or visual regression diff from the terminal:

```bash
npx video-annotator frames ./video.mp4                                                  # 1 deduplicated contact-sheet PNG
npx video-annotator diff ./v1.mp4 ./v2.mp4 --fail-on localized_change,widespread_change # Exit 1 on visual regression
```

---

<a id="connect-agents"></a>

## Connect

<p>
  <a href="https://cursor.com/en/install-mcp?name=video-annotator&amp;config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInZpZGVvLWFubm90YXRvciIsIm1jcCJdLCJlbnYiOnsiVklERU9fQU5OT1RBVE9SX01PREUiOiJzdGFuZGFsb25lIn19"><img src="https://img.shields.io/badge/Install_in-Cursor-0f172a?style=for-the-badge&amp;logo=cursor&amp;logoColor=white" alt="Install in Cursor" /></a>
  <a href="https://github.lvyihang.top/video-annotator/install.html?client=vscode"><img src="https://img.shields.io/badge/Install_in-VS_Code-007ACC?style=for-the-badge&amp;logo=visualstudiocode&amp;logoColor=white" alt="Install in VS Code" /></a>
</p>

| Client | Setup | Optional Native Plugin |
| :--- | :--- | :--- |
| **Claude Code** | `npx video-annotator setup claude` *(MCP + `UserPromptSubmit` hook)* | `claude plugin marketplace add oldsixxiaolv/video-annotator && claude plugin install video-annotator@video-annotator` |
| **Cursor** | Click **Install in Cursor** above, or `npx video-annotator setup cursor` | Writes `~/.cursor/mcp.json` |
| **OpenAI Codex** | `npx video-annotator setup codex` *(writes `~/.codex/config.toml`)* | `codex plugin marketplace add oldsixxiaolv/video-annotator && codex plugin add video-annotator@video-annotator` |
| **Antigravity** | `agy plugin install https://github.com/oldsixxiaolv/video-annotator` | Right-pane Sidecar + MCP + hook |
| **VS Code** | Click **Install in VS Code** above, or `npx video-annotator setup vscode` | Writes VS Code `User/mcp.json` |
| **Windsurf** | `npx video-annotator setup windsurf` | Writes Windsurf `mcp_config.json` |

Restart your client once after setup. Pass `--dry-run` to preview or `--uninstall` to remove cleanly.

---

<a id="how-it-works"></a>

## How it works

<table>
  <tr>
    <td width="33.3%" valign="top">
      <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/step-1-draw.png" alt="1. Draw on the exact frame" width="100%" />
      <br />
      <b>1. Draw on the frame</b><br />
      <sub>Step frame by frame, place a box, target move-to box, or arrow on what's wrong, and add a 1-line note.</sub>
    </td>
    <td width="33.3%" valign="top">
      <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/step-2-agent-mcp.png" alt="2. Send real pixels to Claude or Cursor" width="100%" />
      <br />
      <b>2. Send to your AI</b><br />
      <sub>Over stdio MCP, your agent gets the marked frame, a 1:1 crop of the boxed region, pixel offsets, and a 4× diff self-check.</sub>
    </td>
    <td width="33.3%" valign="top">
      <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/step-3-ab-compare.png" alt="3. Compare v1 vs v2 side by side" width="100%" />
      <br />
      <b>3. Compare v1 vs v2</b><br />
      <sub>After re-rendering, drag the frame-locked A/B split across before and after, verify the fix, and click Approve.</sub>
    </td>
  </tr>
</table>

---

<details>
<summary>MCP tools, shortcuts &amp; verification CLI</summary>

- **10 stdio MCP tools in `v1.0.1`** (plus `VIDEO_ANNOTATOR_MCP_TOOLS=lean` 5-tool mode): `open_video_annotator`, `list_annotations`, `extract_annotation_frames`, `update_annotation_status`, `inspect_video_frames`, `compare_videos`, `inspect_video_qc`, `export_annotations`, `detect_temporal_defects`, `verify_video_render`.
- **Verification &amp; reporting:** unified render gate (`check --against --events --trace`, event schema in [`examples/events-schema/`](./examples/events-schema/), 2-command Remotion `$49 → $48` PR regression fixture in [`examples/remotion-regression-pr/`](./examples/remotion-regression-pr/)), ranged span 3-frame strip (`start | mid | end`) in `extract_annotation_frames`, temporal UI defect detection (`defects --trace <trace.zip>`, see [`examples/playwright-flicker-demo/`](./examples/playwright-flicker-demo/)), single-file HTML review reports (`export --format html`), PR diff GitHub Action ([`action.yml`](./action.yml)), `doctor` diagnostics, and reproducible benchmarks ([`benchmarks/README.md`](./benchmarks/README.md)).

<p>
  <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/report-preview.png" alt="Single-file HTML review report generated by export --format html" width="100%" />
</p>
- **Watch a render folder:** `npx video-annotator watch ./out` auto-loads new renders and links the previous cut for A/B compare.
- **Export &amp; QC:** local FFmpeg checks (black frames, frozen frames, silence, LUFS, scene cuts), opt-in local Whisper (`VIDEO_ANNOTATOR_WHISPER_MODEL=/path/to/ggml.bin`), and export to Markdown, SRT, `.edl`, `.fcpxml`, or burned-in MP4.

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
<summary>Local-only privacy &amp; Send mechanics</summary>

- **100% local (`127.0.0.1`):** zero uploads, zero telemetry. The directory browser is confined to allowlisted workspace and media roots (use the native System Dialog for files elsewhere).
- **MCP path (zero OS permissions):** when `open_video_annotator` is waiting with `wait_for_submit`, clicking **Send** returns notes directly over stdio — no clipboard, no OS automation, no Accessibility permission.
- **Clipboard fallback:** when no MCP waiter is active, **Send** copies notes to your clipboard and focuses your host app. Optional macOS auto-paste checks `frontmostApplication.bundleIdentifier` first and can be disabled via `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1`.
- **No silent downloads:** portable FFmpeg is only downloaded if missing and explicitly confirmed; updates come from `npm`, `git pull`, or [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest).

</details>

---

## License

MIT
