<div align="center">
  <a href="https://github.lvyihang.top/video-annotator/">
    <img src="./logo.svg" width="76" alt="Video Annotator Logo" />
  </a>

  <h1>Video Annotator</h1>

  <p>
    <strong>Visual Feedback &amp; Video Diff MCP for Coding Agents.</strong>
  </p>

  <p>
    Draw on any frame, diff <code>v1 ↔ v2</code> renders, and inspect clips with <b>Claude Code</b>, <b>Cursor</b>, <b>Codex</b>, <b>VS Code</b>, <b>Windsurf</b>, and <b>Antigravity</b>.<br />
    Local-first (<code>127.0.0.1</code>) · Node.js 20+ · Zero npm runtime deps · Local FFmpeg.
  </p>

  <p>
    <a href="https://www.npmjs.com/package/video-annotator"><img src="https://img.shields.io/npm/v/video-annotator?style=flat-square&amp;color=3b82f6&amp;label=npm" alt="npm version" /></a>
    <a href="https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/oldsixxiaolv/video-annotator/ci.yml?style=flat-square&amp;label=CI" alt="CI" /></a>
    <a href="https://github.com/oldsixxiaolv/video-annotator/releases/latest"><img src="https://img.shields.io/badge/Releases-v1.0.0-334155?style=flat-square" alt="Latest release" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square&amp;label=License" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square&amp;logo=node.js&amp;logoColor=white" alt="Node >= 20" />
    <img src="https://img.shields.io/badge/deps-0-0ea5e9?style=flat-square" alt="Zero runtime dependencies" />
    <a href="https://glama.ai/mcp/servers"><img src="https://img.shields.io/badge/MCP-Glama-7c3aed?style=flat-square" alt="Glama MCP" /></a>
  </p>

  <h4>
    <a href="https://github.lvyihang.top/video-annotator/">Try Online</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#benchmarks">Benchmarks</a> ·
    <a href="#github-action">GitHub Action</a> ·
    <a href="#shareable-report">Shareable Report</a> ·
    <a href="#connect-agents">Connect Agents</a> ·
    <a href="./README.zh-CN.md">简体中文</a>
  </h4>
</div>

> **Tell your agent:**  
> Use https://github.com/oldsixxiaolv/video-annotator to review my video render (or Playwright recording) and fix the open notes.

**Real output on the bundled <code>samples/demo-v1.mp4</code> → <code>demo-v2.mp4</code> pair:** instead of guessing from vague chat timestamps, your agent gets a crisp `BEFORE | AFTER | 4× DIFF` sheet with pixel bounding boxes — and reviewers can share one offline `.review.html` file.

<p align="center">
  <img src="./docs/assets/demo-ab-diff.jpg" alt="Real compareVideos output: BEFORE 00:01.0 | AFTER 00:01.0 F30 | DIFF 4X 1.9% with red bounding boxes on the shifted pill and latency card" width="100%" />
</p>

<p align="center">
  <sub>Real <code>compare_videos</code> output on <code>samples/demo-v1.mp4</code> → <code>demo-v2.mp4</code> (<code>localized_change</code>, <code>1.91%</code> max px diff, 3 regions). See the <a href="#shareable-report">offline HTML report</a> below.</sub>
</p>

<a id="benchmarks"></a>

**Measured on bundled clips** ([`./benchmarks/README.md`](./benchmarks/README.md), Apple M1 Max, Node `v26.12.1`, FFmpeg `9.0.2`): 60 s overview `60 → 1` image (`12.31 MiB → 132.5 KiB`, **`-98.7%` est. Claude vision tokens**), **`0/6` false positives** on CRF 18/23/26/28 re-encodes, **`10×14 px` body typo caught** on `1280×720`. Reproduce anytime: `node benchmarks/run_benchmark.mjs --json`.

---

<a id="quick-start"></a>

## Quick Start

Runs in any empty directory — no sample video required (current release: `v1.0.0`):

```bash
npx video-annotator demo     # Open the workbench with bundled v1/v2 demo clips
npx video-annotator doctor   # Check Node.js >= 20, FFmpeg/FFprobe, and local paths
npx video-annotator watch ./out  # Auto-load new renders & link previous cut for A/B compare
```

Inspect, diff, or export straight from the terminal:

```bash
npx video-annotator frames ./video.mp4
npx video-annotator diff ./v1.mp4 ./v2.mp4 --fail-on localized_change,widespread_change
npx video-annotator export ./video.mp4 --format html --compare --qc
```

- Works with **Remotion**, **HyperFrames**, **Manim**, **Playwright `.webm` recordings**, or any FFmpeg-readable clip.
- Minimal compare bar in the player (`A` and `B ×` only) — drag the frame-locked curtain to verify edits before clicking **Approve**.

---

<a id="github-action"></a>

## GitHub Action (PR Visual Regression Gate)

Drop [`examples/video-diff.yml`](./examples/video-diff.yml) into `.github/workflows/video-diff.yml` to compare baseline vs candidate renders on every pull request and post one deduplicated comment with the verdict, changed time ranges, and pixel boxes:

```yaml
- name: Compare video renders
  uses: oldsixxiaolv/video-annotator@main
  with:
    before: samples/demo-v1.mp4
    after: samples/demo-v2.mp4
    fail-on: localized_change,widespread_change
    comment-pr: 'true'
```

Supports optional `roi: 'x,y,w,h'` (flags unintended changes outside your target region), fixed `offset`, custom `threshold`, and `top` proof rows. Full input/output reference: [`action.yml`](./action.yml).

---

<a id="shareable-report"></a>

## Shareable Single-File Report

`npx video-annotator export ./demo-v2.mp4 --format html --compare --qc` writes **one self-contained `.review.html` file** — no server, no login, works offline in Slack, PR attachments, or email. Includes embedded keyframes, 1:1 ROI crops, `BEFORE | AFTER | DIFF ×4` strips, status filters, Auto-QC badges, and a **Copy Agent Prompt** button.

<p align="center">
  <img src="./docs/assets/demo-html-report.png" alt="Standalone demo-v2.review.html report showing status filters, QC pill, red-boxed keyframe, 1:1 ROI crop, BEFORE | AFTER | DIFF strip, and Copy Agent Prompt button" width="100%" />
</p>

---

<a id="connect-agents"></a>

## Connect to Your Agent

<p>
  <a href="https://cursor.com/en/install-mcp?name=video-annotator&amp;config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInZpZGVvLWFubm90YXRvciIsIm1jcCJdLCJlbnYiOnsiVklERU9fQU5OT1RBVE9SX01PREUiOiJzdGFuZGFsb25lIn19"><img src="https://img.shields.io/badge/Install_in-Cursor-0f172a?style=for-the-badge&amp;logo=cursor&amp;logoColor=white" alt="Install in Cursor" /></a>
  <a href="https://github.lvyihang.top/video-annotator/install.html?client=vscode"><img src="https://img.shields.io/badge/Install_in-VS_Code-007ACC?style=for-the-badge&amp;logo=visualstudiocode&amp;logoColor=white" alt="Install in VS Code" /></a>
</p>

| Client | Recommended Setup | Notes / Native Plugin |
| :--- | :--- | :--- |
| **Claude Code** | `npx video-annotator setup claude` | MCP + `UserPromptSubmit` hook (or `claude plugin marketplace add oldsixxiaolv/video-annotator && claude plugin install video-annotator@video-annotator`) |
| **Cursor** | Click **Install in Cursor** above, or `npx video-annotator setup cursor` | Writes `~/.cursor/mcp.json` |
| **OpenAI Codex** | `npx video-annotator setup codex` | Writes `~/.codex/config.toml` (or `codex plugin marketplace add oldsixxiaolv/video-annotator && codex plugin add video-annotator@video-annotator`) |
| **Antigravity** | `agy plugin install https://github.com/oldsixxiaolv/video-annotator` | Right-pane Sidecar + MCP + hook (**Customizations → Installed**) |
| **VS Code / Windsurf** | Click **Install in VS Code** above, or `npx video-annotator setup vscode` / `windsurf` | Writes VS Code `User/mcp.json` or Windsurf `mcp_config.json` |
| **Claude Desktop / All** | `npx video-annotator setup claude-desktop` or `npx video-annotator setup all` | Configures every detected client at once |
| **Skills CLI** | `npx skills add oldsixxiaolv/video-annotator` | Installs the `video-annotator` skill definition |

Restart your client after setup. Add `--dry-run` to preview or `--uninstall` to remove cleanly.

---

<a id="privacy"></a>

## How It Differs &amp; Privacy

| Property | Video Annotator (`v1.0.0`) |
| :--- | :--- |
| **Hosting &amp; accounts** | Local-first (`127.0.0.1`) — no cloud backend, uploads, or accounts |
| **Runtime &amp; deps** | Node.js `>= 20`, **zero** npm runtime dependencies |
| **Media engine** | Local `ffmpeg` / `ffprobe` (optional Whisper only when `VIDEO_ANNOTATOR_WHISPER_MODEL` is set; no Web Speech API) |
| **What leaves your machine** | The workbench itself never phones home or uploads video files; when you invoke MCP tools, your chosen MCP client sends the returned images/text to your configured LLM |
| **CI integration** | Composite GitHub Action ([`action.yml`](./action.yml)) with deduplicated PR comment |
| **Reports** | Single offline `.review.html`, Markdown, SRT, `.edl`, `.fcpxml`, burned-in MP4 |
| **Known limit** | Very small transient edits (e.g., `6×12 px`, `0.008%` of frame for 1 s) fall below the default diff threshold — see [`benchmarks/README.md`](./benchmarks/README.md) |

See [`SECURITY.md`](./SECURITY.md) for loopback/path-confinement details and [`CONTRIBUTING.md`](./CONTRIBUTING.md) for local checks.

<details>
<summary>MCP tools, extra features &amp; keyboard shortcuts (press <code>?</code> in workbench)</summary>

- **8 stdio MCP tools** (plus `VIDEO_ANNOTATOR_MCP_TOOLS=lean` 5-tool mode): `open_video_annotator`, `list_annotations`, `extract_annotation_frames`, `update_annotation_status`, `inspect_video_frames`, `compare_videos`, `inspect_video_qc`, `export_annotations`.
- **Smart contact sheet (`frames`):** deduplicates static UI padding with FFmpeg `mpdecimate`, injects motion/flash peaks, burns `#NN MM:SS.ms F<frame>` tile badges, extracts embedded subtitles, and supports 1:1 ROI zoom.
- **Extra markup:** Box (`B`), Move-To target (`G`), Arrow (`A`), Pen (`P`), `#HEX` Eyedropper (`E`), pasted reference images (`⌘/Ctrl+V`), 12×12 alignment grid (`Shift+G`), undo/redo (`⌘/Ctrl+Z`).
- **Auto-QC &amp; export:** optional local FFmpeg checks (black frames, freezes, silence, LUFS loudness, scene cuts) and exports to `markdown`, `srt`, `edl`, `fcpxml`, `html`, or `burned_mp4`.
- **Send mechanics:** over MCP (`wait_for_submit`), **Send** returns notes directly over stdio (no clipboard or Accessibility permission). Fallback clipboard/focus automation can be disabled with `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1`.

| Key | Action |
| :--- | :--- |
| `Space` / `K` | Play / Pause |
| `←` `→` or `,` `.` | Step ±1 frame (`Shift` = ±5) |
| `J` / `L` | Back 1 s / Speed `1× → 4×` |
| `B` / `G` / `A` / `P` / `E` | Box / Target box / Arrow / Pen / Eyedropper |
| `I` / `O` / `X` | Set In / Out / Clear range |
| `[` `]` / `C` | Prev/Next note / Toggle A/B compare |
| `⌘/Ctrl + Z` / `⇧Z` | Undo / Redo |
| `Esc` / `⌘/Ctrl + ↵` | Cancel / Add note |

</details>

---

## Acknowledgments

Autonomous contact-sheet inspection, visual regression diffing, and MCP token-budget ideas were informed by open-source work in [`mcp-video-analyzer`](https://github.com/guimatheus92/mcp-video-analyzer), [`claudeclip`](https://github.com/gulkoa/claudeclip), [`hyperframes`](https://github.com/heygen-com/hyperframes), and high-level signal-processing concepts discussed in [`lampo`](https://github.com/lampo-vr/lampo) (all Video Annotator code is an independent zero-dependency MIT implementation).

## License

MIT
