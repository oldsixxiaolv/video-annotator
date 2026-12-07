# Changelog

## v0.5.6
### English
- Hi-res zoomed waveform: caches ~25 peaks/sec envelope (`.detail.bin`) with zero extra FFmpeg calls and lazy-loads crisp bars when zooming >2×.
- Visible range timestamps (`start` / `end`) overlaid on the timeline whenever zoomed in.
- Premiere-style zoombar fixes: live middle-annotation dot refresh, exact 1:1 pan tracking at minimum 18px thumb width on 2-hour videos, and keyboard navigation (`←`/`→`/`Home`/`End`/`Enter`).
- Non-blocking update notifications (`latest.json` CDN check every 24h, expandable release notes, Snooze/Skip, and `check_for_updates` MCP tool).

### 中文
- 放大后波形高清化：复用已解码的 ~25 点/秒音频包络落盘（`.detail.bin`），零额外 FFmpeg 调用，放大 >2× 时懒加载一次即可清晰渲染柱状波形。
- 放大后时间轴左上/右上角实时显示当前视野起止时间码。
- PR 式缩放细条细节修复：中间批注状态/时间变动立即刷新色点、超长片最小 18px 亮块 1:1 跟手平移、支持细条键盘导航（`←`/`→`/`Home`/`End`/`Enter`）。
- 轻量非阻塞版本更新提醒（每 24 小时静默检查 `latest.json`，支持展开更新日志、稍后/跳过此版本及 `check_for_updates` MCP 工具）。

## v0.5.5
### English
- Zero-touch automatic FFmpeg/FFprobe installer on Windows, macOS, and Linux (`<plugin_data>/bin/`).
- Universal codec playback (HEVC, ProRes `.mov`, 10-bit, `.mkv`, AC3/DTS/PCM, odd dimensions) via on-demand ultrafast MSE fMP4 segments.
- Closed-loop `v1 ↔ v2` A/B acceptance (`needs_review` status + `parent_video_path` lineage).
- Premiere-style continuous zoombar, smooth Mac trackpad/pinch zoom, and animated SVG hero showcase.

### 中文
- 跨平台（Windows / macOS / Linux）自动检测与免干预便携版 FFmpeg 安装。
- 全编码格式无黑屏播放（支持 HEVC、ProRes `.mov`、10-bit、`.mkv`、奇数宽高）。
- 新增「待验收 (`needs_review`)」状态与 `v1 ↔ v2` 新旧版本同帧分屏验收闭环。
- 新增 Premiere 式连续缩放细条、修复 Mac 滚轮/触控板捏合缩放、升级动态演示主图。

## v0.5.4
### English
- Bilingual UI (`EN / 中文`), 30-step `Cmd/Ctrl + Z` undo/redo, direct timecode/frame jump, and initial timeline zoom.

### 中文
- 中英双语界面、30 步撤销重做、时间码/帧号点击直跳与时间轴缩放。
