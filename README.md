# Video Annotator

**English** | [简体中文](./README.zh-CN.md)

Frame-accurate video annotation, visual markup, and `v1 ↔ v2` A/B acceptance workbench for **AI coding & video agents** — pure Node.js, zero Python dependencies, and **zero-touch automatic FFmpeg setup** on **Windows, macOS, and Linux**.

![Video Annotator Workflow Demo](./assets/hero-demo.svg)

---

## ✨ Highlights

- **Zero-Setup Auto FFmpeg (`Windows / macOS / Linux`)** — Uses your existing system `ffmpeg` if installed (`< 1 ms`), or automatically downloads and verifies standalone portable binaries into `<plugin_data>/bin/` on first launch. No `brew`, `winget`, `7z`, admin privileges, or `PATH` setup required.
- **Universal Codec Playback (`0` Black Screens, `0` Long Sockets)** — Plays standard H.264/WebM at `0%` CPU overhead, and seamlessly transcodes non-browser codecs (**HEVC / `hev1`, Apple ProRes `.mov`, 10-bit, `.mkv`, AC3/EAC3/DTS/PCM**, odd dimensions) on demand via stateless MSE fMP4 segments.
- **Frame-Accurate Canvas & Premiere-Style Zoombar** — Draw bounding boxes (`▭ Box`) and directional arrows (`↗ Arrow`) on exact frames, resize/pan the timeline with the Premiere-style zoombar (zoom up to ~30 frames on screen), smooth scroll/pinch zoom, click timecode/frame to jump directly, and `Cmd/Ctrl + Z` (`30`-step) undo/redo.
- **Closed-Loop `v1 ↔ v2` A/B Acceptance (`Needs Review → Approved`)** — Agents mark fixed items **`Needs Review`** and link newly rendered `v2` outputs back to `v1` (`parent_video_path`). One click opens frame-locked A/B split compare: click **`✓ Approve`** to close or **`↩ Carry to v2`** to keep iterating.
- **Standard MCP Server + Built-In UI** — Exposes 5 standard Model Context Protocol tools (`open_video_annotator`, `list_annotations`, `extract_annotation_frames`, `update_annotation_status`, `export_annotations`) alongside an integrated bilingual (`EN / 中文`) review workbench.

---

## 🚀 Install

### Option 1 — Universal MCP Server (Claude Code, Cursor, Windsurf, Codex, etc.)

Clone the repository and register `mcp_server/server.mjs` in your MCP client config:

```json
{
  "mcpServers": {
    "video-annotator": {
      "command": "node",
      "args": ["/absolute/path/to/video-annotator/mcp_server/server.mjs"]
    }
  }
}
```

### Option 2 — Google Antigravity Plugin (Integrated Right-Pane Sidecar)

Paste this prompt into Antigravity Chat:
> Install this repository into my Antigravity global plugins directory and enable its Sidecar: `https://github.com/oldsixxiaolv/video-annotator`

Or install via CLI / offline archive:
```bash
agy plugin install https://github.com/oldsixxiaolv/video-annotator
```
*(Or download `video-annotator-v0.5.5.zip` from [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest) and extract to `~/.gemini/config/plugins/video-annotator/` on macOS/Linux, or `%USERPROFILE%\.gemini\config\plugins\video-annotator\` on Windows.)*

---

## 🎬 3-Step Workflow

1. **Open Video** — Open the workbench and pick any local video (active workspace, external SSD/USB drive, folder browser, or native file dialog).
2. **Annotate Frames** — Pause on any frame (`Space` or `←`/`→`), drag on the video to draw a **Box / Arrow**, write your edit note, and click **`Send to AI`** (or ask your MCP-connected agent to inspect annotations).
3. **Verify A/B** — Your agent inspects the exact annotated PNG frames, edits or renders `v2`, and marks items **`Needs Review`**. Drag the `⇄` A/B split slider to verify and click **`✓ Approve`**.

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

## License

MIT
