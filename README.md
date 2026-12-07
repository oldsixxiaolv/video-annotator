# Video Annotator for Google Antigravity

Frame-accurate AI video review, visual annotation, and `v1 ↔ v2` A/B acceptance workbench for **Google Antigravity** — pure Node.js, zero Python dependencies, and **zero-touch automatic FFmpeg setup** on **Windows, macOS, and Linux**.

为 **Google Antigravity** 打造的极简逐帧视频批注与 `v1 ↔ v2` 分屏验收工作台 —— 纯 Node.js 零依赖架构，**自动检测并一键配置 FFmpeg**（原生支持 **Windows / macOS / Linux**，无需手动配环境），通吃 H.264 / HEVC / ProRes / MKV 全编码格式。

![Video Annotator Workflow Demo](./assets/hero-demo.svg)

---

## ✨ Highlights / 核心亮点

- **Zero-Setup Auto FFmpeg (`Win / Mac / Linux`)** — Uses your existing system `ffmpeg` if installed (`< 1 ms`), or automatically downloads & verifies a standalone portable binary into `<plugin_data>/bin/` on first launch. No `brew` / `winget` / `PATH` hassle.
  **零配置自动环境**：电脑已有 `ffmpeg` 直接秒用；未安装时首次打开自动静默下载独立便携版到插件数据目录（无需管理员权限，不污染系统目录）。
- **Universal Codec Playback (`0` Black Screens, `0` Long Sockets)** — Plays standard H.264/WebM at `0%` CPU overhead, and seamlessly transcodes non-browser codecs (**HEVC / `hev1`, Apple ProRes `.mov`, 10-bit, `.mkv`, AC3/EAC3/DTS**) on demand via stateless MSE fMP4 segments.
  **全格式流畅播放**：普通 MP4/WebM 零转码秒开；遇到 ProRes `.mov`、HEVC/H.265、10-bit、`.mkv` 封装或奇葩分辨率时自动按需切片转码播放，告别黑屏与无声。
- **Frame-Accurate Canvas & `1×–32×` Waveform Zoom** — Draw bounding boxes (`▭ Box`) and directional arrows (`↗ Arrow`) on exact frames, scroll on the audio waveform to zoom up to `32×` for long videos, click timecode/frame to jump directly, and `Cmd/Ctrl + Z` (`30`-step) to undo/redo.
  **逐帧画框箭头 + `1×–32×` 波形缩放**：画面直接拖拽画红框与方向箭头，滚轮缩放音频波形精准定位长视频单帧，点击时间码/帧号直跳，支持 `30` 步 `Cmd/Ctrl + Z` 撤销重做。
- **Closed-Loop `v1 ↔ v2` A/B Acceptance (`Needs Review → Approved`)** — AI marks fixed items **`Needs Review` (`待验收`)** and links newly rendered `v2` back to `v1` (`parent_video_path`). One click opens frame-locked A/B split compare: click **`✓ Approve`** to close or **`↩ Carry to v2`** to keep iterating.
  **新旧版本关联与分屏验收闭环**：AI 改完标为「**待验收**」并自动关联 `v1 → v2`；在工作台一键同帧分屏对比新旧画面，点「**✓ 通过**」归档，不满意点「**↩ 打回到新版**」继续改。
- **Bilingual UI (`EN / 中文`)** — Auto-detects system language with instant `EN / 中文` toggle inside `?`.

---

## 🚀 Install / 安装

**Option 1 — Paste one sentence into Antigravity Chat (Recommended / 最简一句话安装)**
> Install this repository into my Antigravity global plugins directory and enable its Sidecar: `https://github.com/oldsixxiaolv/video-annotator`

**Option 2 — CLI or Release ZIP / 命令行或离线压缩包**
```bash
agy plugin install https://github.com/oldsixxiaolv/video-annotator
```
*(Or download `video-annotator-v0.5.5.zip` from [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest) and extract to `~/.gemini/config/plugins/video-annotator/` on macOS/Linux, or `%USERPROFILE%\.gemini\config\plugins\video-annotator\` on Windows.)*

---

## 🎬 3-Step Workflow / 三步上手

1. **Open Video / 打开视频** — Click **`+` → `Plugins > Video Annotator`** in the right pane and pick any local video (workspace, external SSD/USB drive, or system file dialog).
2. **Annotate Frames / 逐帧标改** — Pause on any frame (`Space` or `←`/`→`), drag on the video to draw a **Box / Arrow**, write your edit note, and click **`Send to AI` (`发送给 AI`)**.
3. **Verify A/B / 分屏验收** — AI inspects your exact annotated PNG frames, edits or renders `v2`, and sets items to **`Needs Review` (`待验收`)**. Drag the `⇄` A/B split slider to verify and click **`✓ Approve` (`✓ 通过`)**.

---

## ⌨️ Shortcuts / 快捷键（Press `?` in Workbench）

| Shortcut / 按键 | Action / 功能 |
| :--- | :--- |
| `Space` / `K` | Play / Pause（播放 / 暂停） |
| `←` `→` or `,` `.` | Step `-1` / `+1` frame, hold `Shift` for `±5` frames（逐帧进退） |
| `J` / `L` | Back `1s` / Ramp playback speed `1× → 4×`（后退 1 秒 / 连按倍速） |
| `Wheel / Pinch / = - \` | Smooth zoom, drag zoombar handles to resize / middle to pan, `\` reset `1×`（平滑缩放与细条导航） |
| `B` / `A` / `M` | Box tool / Arrow tool / Pause & focus note（框选 / 箭头 / 写批注） |
| `I` / `O` / `X` | Set In / Set Out / Clear time span（标起止时间段） |
| `[` / `]` / `C` | Prev / Next annotation / Peek A/B split compare（跳批注 / 闪切对比） |
| `⌘/Ctrl + Z` / `⇧Z` | Undo / Redo canvas & annotations（撤销 / 重做） |
| `Esc` / `⌘/Ctrl + ↵` | Clear selection or dialog / Submit note（取消选区 / 提交批注） |

## License

MIT
