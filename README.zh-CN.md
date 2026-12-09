# Video Annotator

[English](./README.md) | **简体中文**

[![CI](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml/badge.svg)](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/oldsixxiaolv/video-annotator)](https://github.com/oldsixxiaolv/video-annotator/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933.svg)](https://nodejs.org/)

面向 **Google Antigravity** 的逐帧视频审片插件 —— 在画面上直接画框与箭头、将高清证据包发给 AI 修改，并本地进行 `v1 ↔ v2` 分屏验收。纯 Node.js（`>= 20`）零 npm/Python 依赖，支持 **Windows / macOS / Linux 一键授权安装便携版 FFmpeg**，通吃 H.264 / HEVC / ProRes / MKV / AVI 全编码格式。

![Video Annotator 实操演示](./assets/demo-live.webp)

*真实 Antigravity 录屏演示：打开 `Plugins > Video Annotator` → 逐帧框选批注 → 点击 `Send to AI` → AI 渲染 `v2` 并自检 → 同帧 A/B 分屏对比 → 点击 `✓ Approve` 验收 + Premiere/Resolve 快捷键。*

---

## ✨ 核心亮点

- **跨平台一键授权便携 FFmpeg（Windows / macOS / Linux）** — 电脑已有 `ffmpeg` 直接秒用（`< 1 ms`）；未安装时绝不静默下载，会在面板提示并经你点击确认后下载且 SHA-512 校验独立便携版到 `<plugin_data>/bin/`（也可一键复制手动安装命令），无需 `brew` / `winget` / `7z` / 管理员权限或配置 `PATH`。
- **全编码格式流畅播放（零黑屏、零长连接）** — 标准 H.264/WebM 零转码开销；遇到 **HEVC / `hev1`、Apple ProRes `.mov`、10-bit、`.mkv`、`.avi`、AC3/EAC3/DTS/PCM** 或奇数分辨率时，自动通过无状态 MSE fMP4 切片按需极速转码播放，并带服务端有界 LRU 分片缓存。
- **逐帧画框箭头、削波波形与 Premiere 式缩放细条** — 画面直接绘制并拖拽缩放红框（`▭ 框选`）与方向箭头（`↗ 箭头`），支持 `[入点, 出点]` 区间循环播放（`🔁`）与 `>= -1 dBFS` 音频削波红柱告警；底部内置 PR 式时间轴缩放细条（拖两端伸缩、拖中间平移、最高放大至一屏约 30 帧），支持滚轮/双指捏合平滑缩放、点击时间码/帧号直跳以及 `30` 步 `Cmd/Ctrl + Z` 撤销重做。
- **闭环 `v1 ↔ v2` 与原地覆盖重渲染 A/B 验收** — 发送批注或 AI 读帧时自动保存写时复制快照（`COPYFILE_FICLONE`），即使 Remotion/FFmpeg 原地覆盖同名成片也能自动防抖热重载并一键开启 A/B 分屏对比，支持 `Δ` GPU 像素差异高亮与 `±1f` 逐帧时移对齐（`待验收 → ✓ 通过`）。
- **多模态 AI 证据包 + 自检 MCP 工具** — 右侧内置双语审片工作台（`EN / 中文` 一键切换，支持一键导出 Markdown / SRT / 烧录 MP4），配合 7 个 MCP 工具（`open_video_annotator`、`list_annotations`、`extract_annotation_frames` 自动产 1:1 局部放大图 `crop_path` / 4 帧动态胶片条 `filmstrip_path` / `BEFORE|AFTER|DIFF` 三联自检图 `diff_path`、批量 `update_annotation_status`、`export_annotations`、`check_for_updates`、`apply_update`）闭环协作。

---

## 🚀 安装（Google Antigravity）

### 方式一：在 Antigravity 对话框直接发一句话（推荐）
> 帮我把这个仓库安装到 Antigravity 全局插件目录并启用 Sidecar：`https://github.com/oldsixxiaolv/video-annotator`

### 方式二：命令行或离线压缩包
```bash
agy plugin install https://github.com/oldsixxiaolv/video-annotator
```
*(也可从 [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest) 下载 `video-annotator-v0.7.4.zip`，macOS/Linux 解压到 `~/.gemini/config/plugins/video-annotator/`，Windows 解压到 `%USERPROFILE%\.gemini\config\plugins\video-annotator\`。)*

---

## 🎬 三步上手

1. **打开视频** — 在右侧栏点击 **`+` → `Plugins > Video Annotator`**，直接从当前工作区、外接硬盘/U盘、本地文件夹或系统文件弹窗选择视频。
2. **逐帧标改** — 暂停在目标帧（`Space` 或 `←`/`→`），在画面上拖出**红框 / 箭头**并输入修改意见，点击右上角「**发送给 AI**」。
3. **分屏验收** — AI 查看对应帧的带标注 PNG 截图并输出修改版 `v2` 后，拖动画面中间的 `⇄` 分割线同帧对比，点「**✓ 通过**」完成验收。

---

## ⌨️ 快捷键（工作台内按 `?` 查看）

| 按键 | 功能 |
| :--- | :--- |
| `Space` / `K` | 播放 / 暂停 |
| `←` `→` 或 `,` `.` | 逐帧后退 / 前进 1 帧（按住 `Shift` 为 ±5 帧） |
| `J` / `L` | 后退 1 秒 / 连按倍速播放（`1× → 4×`） |
| `滚轮 / 捏合 / = - \` | 平滑缩放，拖细条两端伸缩、中间平移，`\` 复位 `1×` |
| `B` / `A` / `M` | 框选工具 / 箭头工具 / 暂停并聚焦批注框 |
| `I` / `O` / `X` | 设时间段起点 / 终点 / 清除时间段 |
| `[` / `]` / `C` | 上一条 / 下一条批注 / 闪切 A/B 分屏对比 |
| `⌘/Ctrl + Z` / `⇧Z` | 撤销 / 重做画布与批注操作 |
| `Esc` / `⌘/Ctrl + ↵` | 取消选区或弹窗 / 提交当前批注 |

## 🔄 版本更新

- **面板一键更新与回滚** — 插件每 6 小时后台静默检查一次 `latest.json`（5 秒超时、离线零报错，点击顶栏 **↻ 刷新** 也会即时检查）。有新版时点击顶部横幅「**立即更新**」（同时支持压缩包与 `agy plugin install` / `.git` 安装，并自动保护未提交的本地开发改动），自动下载、校验 SHA-256 并逐文件原子替换，装完关闭并重新打开面板生效，展开「更新内容」可一键回滚上一版。
- **对话更新** — 也可直接对 Antigravity 说「更新一下视频批注插件」（调用 `check_for_updates` → `apply_update`）。所有批注、缓存与 FFmpeg 均存放在 `<plugin_data>` 目录，更新绝不丢数据。

## License

MIT
