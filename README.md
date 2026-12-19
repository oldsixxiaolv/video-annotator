<p align="left">
  <a href="https://github.lvyihang.top/video-annotator/"><img src="./logo.svg" width="44" alt="Video Annotator" /></a>
</p>

# Video Annotator

Local video defect detector, trace correlator, and visual diff MCP for coding agents.

[![npm](https://img.shields.io/npm/v/video-annotator?style=flat-square&color=1f2937&label=npm)](https://www.npmjs.com/package/video-annotator)
[![CI](https://img.shields.io/github/actions/workflow/status/oldsixxiaolv/video-annotator/ci.yml?style=flat-square&color=1f2937&label=CI)](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-1f2937?style=flat-square)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20-1f2937?style=flat-square)](./package.json)

```bash
npx video-annotator demo
```

[Playground](https://github.lvyihang.top/video-annotator/) · [Latest release](https://github.com/oldsixxiaolv/video-annotator/releases/latest) · [Glama MCP](https://glama.ai/mcp/servers/oldsixxiaolv/video-annotator) · [Benchmarks](#benchmarks) · [GitHub Action](#github-action) · [Connect agents](#connect-agents) · [简体中文](./README.zh-CN.md)

Screenshot tools freeze animations (`animations: 'disabled'`). DOM replay misses GPU pixels. Text traces miss what flashed between events. Video Annotator scans recorded clips for transient UI defects (`aba_flicker`, `motion_stall`, `instant_jump`), pins them to Playwright `trace.zip` actions and selectors, diffs `v1` vs `v2` renders with `0/6` CRF false positives, and lets humans draw on exact frames over stdio MCP.

<p align="center">
  <img src="./docs/assets/demo-ab-diff.jpg" alt="Real compare_videos output on demo-v1.mp4 and demo-v2.mp4 showing BEFORE, AFTER, and 4x DIFF panels with red bounding boxes" width="100%" />
</p>

<sub><code>compare_videos</code> output on bundled <code>samples/demo-v1.mp4</code> → <code>demo-v2.mp4</code> (<code>localized_change</code>, <code>1.91%</code> max pixel diff, 3 edits — top two neighboring edits draw overlapping diff boxes on the 4× panel).</sub>

<a id="benchmarks"></a>

**Benchmarks** ([`./benchmarks/README.md`](./benchmarks/README.md), Apple M1 Max, Node `v26.12.1`, FFmpeg `9.0.2`): 60 s overview `60 → 1` image (`12.31 MiB → 132.5 KiB`, `-98.7%` est. Claude vision tokens), `0/6` false positives on CRF 18–28 re-encodes, `10×14 px` body typo caught on `1280×720`. Reproduce: `node benchmarks/run_benchmark.mjs --json`.

## Commands

```bash
# On npm (v1.0.0)
npx video-annotator demo                                  # open workbench with bundled v1/v2 clips
npx video-annotator doctor                                # check Node >= 20 and local ffmpeg/ffprobe
npx video-annotator watch ./out                           # load new renders and link the prior cut for A/B compare
npx video-annotator frames ./video.mp4                    # smart contact sheet (mpdecimate + peaks + badges)
npx video-annotator diff ./v1.mp4 ./v2.mp4 --fail-on localized_change,widespread_change

# On main (next release — run from a local clone until published)
node bin/video-annotator.mjs defects examples/playwright-flicker-demo/ui-flicker-bug.mp4 \
  --trace examples/playwright-flicker-demo/trace.zip --fail-on aba_flicker,instant_jump
node bin/video-annotator.mjs export ./demo-v2.mp4 --format html --compare --qc
```

Works with Playwright `.webm` recordings, Remotion, Manim, HyperFrames, or any FFmpeg-readable clip. `defects` parses Playwright `trace.zip` with pure Node built-ins and attaches triggering actions, selectors, and console errors to each detected defect timestamp. Reproducible fixture: [`examples/playwright-flicker-demo/`](./examples/playwright-flicker-demo/README.md).

<p align="center">
  <img src="./docs/assets/demo-flicker-strip.png" alt="Real t-1 | t | t+1 proof strip from examples/playwright-flicker-demo/ui-flicker-bug.mp4 showing F35 clean, F36 ABA_FLICKER red bbox on the Hydration failed banner, and F38 clean" width="100%" />
</p>

<sub><code>defects</code> proof strip on <code>examples/playwright-flicker-demo/ui-flicker-bug.mp4</code>: <code>D01</code> <code>aba_flicker</code> at <code>f36–37</code> (<code>1.20s</code>), pinned to <code>locator.click button[data-testid="save-billing"]</code> and the <code>Hydration failed</code> console error in <code>trace.zip</code>.</sub>

<a id="github-action"></a>

## GitHub Action (`main` / next release)

Copy [`examples/video-diff.yml`](./examples/video-diff.yml) into `.github/workflows/video-diff.yml` to compare baseline and candidate renders on pull requests and keep one deduplicated PR comment:

```yaml
- name: Compare video renders
  uses: oldsixxiaolv/video-annotator@main
  with:
    before: samples/demo-v1.mp4
    after: samples/demo-v2.mp4
    fail-on: localized_change,widespread_change
    comment-pr: 'true'
```

Supports optional `roi: 'x,y,w,h'`, fixed `offset`, custom `threshold`, and `top` proof rows. Full reference: [`action.yml`](./action.yml) (not yet included in npm `v1.0.0`).

<a id="shareable-report"></a>

## Offline HTML report (`main` / next release)

`node bin/video-annotator.mjs export ./demo-v2.mp4 --format html --compare --qc` writes one self-contained `.review.html` file with embedded keyframes, 1:1 ROI crops, `BEFORE | AFTER | DIFF ×4` strips, Auto-QC badges, status filters, and a Copy Agent Prompt button. No server or login needed. Not yet included in npm `v1.0.0`.

<p align="center">
  <img src="./docs/assets/demo-html-report.png" alt="Standalone demo-v2.review.html offline report" width="100%" />
</p>

<a id="connect-agents"></a>

## Connect agents

| Client | Setup | Notes |
| :--- | :--- | :--- |
| Claude Code | `npx video-annotator setup claude` | MCP + `UserPromptSubmit` hook (or plugin marketplace `oldsixxiaolv/video-annotator`) |
| Cursor | `npx video-annotator setup cursor` | Or [one-click install](https://cursor.com/en/install-mcp?name=video-annotator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInZpZGVvLWFubm90YXRvciIsIm1jcCJdLCJlbnYiOnsiVklERU9fQU5OT1RBVE9SX01PREUiOiJzdGFuZGFsb25lIn19) (`~/.cursor/mcp.json`) |
| OpenAI Codex | `npx video-annotator setup codex` | Writes `~/.codex/config.toml` (or plugin marketplace `oldsixxiaolv/video-annotator`) |
| Antigravity | `agy plugin install https://github.com/oldsixxiaolv/video-annotator` | Sidecar + MCP + hook (`Customizations → Installed`) |
| VS Code / Windsurf | `npx video-annotator setup vscode` / `windsurf` | Or [VS Code install page](https://github.lvyihang.top/video-annotator/install.html?client=vscode) |
| Claude Desktop / All | `npx video-annotator setup claude-desktop` / `all` | Detects installed clients automatically |
| Skills CLI | `npx skills add oldsixxiaolv/video-annotator` | Installs the `video-annotator` skill |

Restart your client after setup. Add `--dry-run` to preview or `--uninstall` to remove.

## Tell your agent

> Use https://github.com/oldsixxiaolv/video-annotator to inspect my recording (or Playwright `.webm` + `trace.zip`), fix open defects or notes, and verify before/after with `compare_videos`.

## Limits and privacy

- **Local FFmpeg required**: decoding, diffing, defect scans, contact sheets, QC, and MP4 export require local `ffmpeg` and `ffprobe` on `PATH`.
- **No cloud backend**: binds strictly to `127.0.0.1` with zero npm runtime dependencies, no accounts, and no video uploads. When you call MCP tools, your MCP client sends returned images and JSON to your configured LLM.
- **Small transient typo miss**: in [`benchmarks/README.md`](./benchmarks/README.md), a `6×12 px` edit (`0.008%` of a `1280×720` frame for 1 s) fell below the default diff threshold and returned `identical`.
- **Minimal A/B player bar**: only `A` and `B ×` controls sit above the frame-locked split curtain.
- **Optional Whisper**: runs only when `VIDEO_ANNOTATOR_WHISPER_MODEL` is set (no Web Speech API). Set `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1` to disable fallback clipboard/focus automation.

Details: [`SECURITY.md`](./SECURITY.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md).

<details>
<summary>MCP tools and keyboard shortcuts</summary>

npm `v1.0.0` exposes 8 stdio MCP tools (`VIDEO_ANNOTATOR_MCP_TOOLS=lean` exposes 5): `open_video_annotator`, `list_annotations`, `extract_annotation_frames`, `update_annotation_status`, `inspect_video_frames`, `compare_videos`, `inspect_video_qc`, `export_annotations`.

On `main` (next release), the server adds `detect_temporal_defects` (with optional `trace_path` for Playwright `trace.zip` pinning) and extends `export_annotations` with `format: "html"`, `compare`, `status`, and `qc`.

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

## Acknowledgments

Design ideas were informed by [`mcp-video-analyzer`](https://github.com/guimatheus92/mcp-video-analyzer), [`claudeclip`](https://github.com/gulkoa/claudeclip), [`hyperframes`](https://github.com/heygen-com/hyperframes), and signal-processing notes from [`lampo`](https://github.com/lampo-vr/lampo). All code is an independent zero-dependency MIT implementation.

## License

MIT
