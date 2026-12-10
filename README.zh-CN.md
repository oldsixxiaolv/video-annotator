# Video Annotator

[English](./README.md) | **简体中文**

[![CI](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml/badge.svg)](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/oldsixxiaolv/video-annotator)](https://github.com/oldsixxiaolv/video-annotator/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933.svg)](https://nodejs.org/)
[![Mentioned in Awesome Antigravity Plugins](https://awesome.re/mentioned-badge.svg)](https://github.com/biTQ-m/awesome-antigravity-plugins)

面向 **Google Antigravity、Claude Code 与 OpenAI Codex CLI** 的逐帧视频审片插件与本地工作台 —— 在画面上直接画框与箭头、将高清证据包发给 AI 修改，并本地进行 `v1 ↔ v2` 分屏验收。纯 Node.js（`>= 20`）零 npm/Python 依赖，支持 **Windows / macOS / Linux 一键授权安装便携版 FFmpeg**，通吃 H.264 / HEVC / ProRes / MKV / AVI 全编码格式。

![Video Annotator 实操演示](./assets/demo-live.webp)

*真实 Antigravity 录屏演示：打开 `Plugins > Video Annotator` → 逐帧框选批注 → 点击 `Send to AI` → AI 渲染 `v2` 并自检 → 同帧 A/B 分屏对比 → 点击 `✓ Approve` 验收 + Premiere/Resolve 快捷键。*

---

## ✨ 核心亮点

- **跨平台一键授权便携 FFmpeg（Windows / macOS / Linux）** — 电脑已有 `ffmpeg` 直接秒用（`< 1 ms`）；未安装时绝不静默下载，会在面板提示并经你点击确认后下载且 SHA-512 校验独立便携版到 `<plugin_data>/bin/`（也可一键复制手动安装命令），无需 `brew` / `winget` / `7z` / 管理员权限或配置 `PATH`。
- **全编码格式流畅播放（零黑屏、零长连接）** — 标准 H.264/WebM 零转码开销；遇到 **HEVC / `hev1`、Apple ProRes `.mov`、10-bit、`.mkv`、`.avi`、AC3/EAC3/DTS/PCM** 或奇数分辨率时，自动通过无状态 MSE fMP4 切片按需极速转码播放，并带服务端有界 LRU 分片缓存。
- **逐帧画框箭头、削波波形与 Premiere 式缩放细条** — 画面直接绘制并拖拽缩放红框（`▭ 框选`）与方向箭头（`↗ 箭头`），支持 `[入点, 出点]` 区间循环播放（`🔁`）与 `>= -1 dBFS` 音频削波红柱告警；底部内置 PR 式时间轴缩放细条（拖两端伸缩、拖中间平移、最高放大至一屏约 30 帧），支持滚轮/双指捏合平滑缩放、点击时间码/帧号直跳以及 `30` 步 `Cmd/Ctrl + Z` 撤销重做。
- **闭环 `v1 ↔ v2` 与原地覆盖重渲染 A/B 验收** — 发送批注或 AI 读帧时自动保存写时复制快照（`COPYFILE_FICLONE`），即使 Remotion/FFmpeg 原地覆盖同名成片也能自动防抖热重载并一键开启 A/B 分屏对比，支持 `Δ` GPU 像素差异高亮与 `±1f` 逐帧时移对齐（`待验收 → ✓ 通过`）。
- **多模态 AI 证据包 + 自检 MCP 工具** — 右侧内置双语审片工作台（`EN / 中文` 一键切换，支持一键导出 Markdown / SRT / 烧录 MP4），配合 5 个 MCP 工具（`open_video_annotator`、`list_annotations`、`extract_annotation_frames` 自动产 1:1 局部放大图 `crop_path` / 4 帧动态胶片条 `filmstrip_path` / `BEFORE|AFTER|DIFF` 三联自检图 `diff_path`、批量 `update_annotation_status`、`export_annotations`）闭环协作。

---

## 🚀 安装

### Google Antigravity（原生右侧 Sidecar — 仅桌面端 / IDE）

*注：原生右侧 Sidecar 面板仅在 **Antigravity 桌面客户端 / IDE** 中提供；纯命令行会话请使用下方独立本地工作台（`node bin/video-annotator.mjs open ./demo.mp4`）。*

**方式一：在 Antigravity 对话框直接发一句话（推荐）**
> 帮我把这个仓库安装到 Antigravity 全局插件目录并启用 Sidecar：`https://github.com/oldsixxiaolv/video-annotator`

**方式二：命令行或离线压缩包**
```bash
agy plugin install https://github.com/oldsixxiaolv/video-annotator
```
*(也可从 [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest) 下载 `video-annotator-v0.8.0.zip`，macOS/Linux 解压到 `~/.gemini/config/plugins/video-annotator/`，Windows 解压到 `%USERPROFILE%\.gemini\config\plugins\video-annotator\`。)*

### Claude Code、Claude 桌面端与 OpenAI Codex（CLI + 桌面端）

**方式 A — Claude Code 原生插件安装（Marketplace）**
```bash
claude plugin marketplace add oldsixxiaolv/video-annotator
claude plugin install video-annotator@video-annotator
```

**方式 B — 内置零依赖配置命令（Claude Code / Claude 桌面端 / Codex CLI 与桌面端）**

拉取仓库后运行内置配置命令（自动写入绝对 `node` 路径注册用户级 MCP，确保 macOS/Windows 桌面客户端无 shell `PATH` 也能直连，并安装 `video-annotator` Skill；支持 `--dry-run` 预览、`--force` 强制覆盖与 `--uninstall` 卸载）：

```bash
git clone https://github.com/oldsixxiaolv/video-annotator.git
cd video-annotator

# 单独配置 Claude Code / Claude 桌面端 / Codex（CLI 与桌面端共用配置）：
node bin/video-annotator.mjs setup claude
node bin/video-annotator.mjs setup claude-desktop
node bin/video-annotator.mjs setup codex
# 或一键配置本机检测到的全部客户端：
node bin/video-annotator.mjs setup all
```

> **同一客户端二选一（不要混装）：** Claude Code 请在「方式 A 原生插件」与「方式 B `setup claude`」中**只选一种**，同时安装会导致 `video-annotator` MCP、Skill 与 Hook 重复注册（`setup claude` 检测到已装原生插件时默认自动跳过；切换方式前可执行 `node bin/video-annotator.mjs setup claude --uninstall` 清理）。Codex 同理，在 `setup codex` 与 `.codex-plugin/` 之间二选一即可。

- **独立本地模式（任意 Agent、纯命令行 Antigravity 或纯本地审片）**：
  ```bash
  node bin/video-annotator.mjs open ./demo.mp4
  ```
- **数据目录**：独立模式默认将缓存、会话与经授权下载的便携版 FFmpeg 存放在系统标准应用数据目录（macOS：`~/Library/Application Support/video-annotator`，Linux：`~/.local/share/video-annotator`，Windows：`%LOCALAPPDATA%\video-annotator`）；若本机已有 Antigravity 插件数据目录则自动复用，也可通过 `VIDEO_ANNOTATOR_DATA_DIR` 自定义。

---

## 🎬 三步上手

1. **打开视频** — 在 **Antigravity 桌面端 / IDE** 中点右侧栏 **`+` → `Plugins > Video Annotator`**；在 **Codex 桌面端** 中自动通过 `codex://threads/<id>?browserUrl=...` 直接在 Codex 内置浏览器打开；在 **Claude / 纯终端 CLI**（含纯命令行 Antigravity）下自动拉起本地工作台（`http://127.0.0.1:<port>`）。
2. **逐帧标改、一键投射** — 暂停在目标帧（`Space` 或 `←`/`→`），在画面上拖出**红框 / 箭头**并输入修改意见，点击右上角「**发送给 AI**」：Antigravity 走原生 Sidecar 直发；**Codex / Claude** 在线等待时即刻唤醒，在 **Codex 桌面端** 即使不在等待态也能随时通过 `codex://threads/<id>?prompt=...` 直接投射到当前对话输入框，**无需复制粘贴**。
3. **分屏验收** — AI 查看对应帧的高清证据包（`image_path`、`crop_path`、`filmstrip_path`）、修改渲染 `v2` 并通过 `BEFORE | AFTER | 4x DIFF` 自检后，工作台自动热重载，拖动画面中间的 `⇄` 分割线同帧对比，点「**✓ 通过**」完成验收。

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

- **通过 Antigravity Marketplace / CLI 更新** — 版本更新由 Antigravity Marketplace 统一托管（手动安装用户可重新执行 `agy plugin install https://github.com/oldsixxiaolv/video-annotator` 或从 [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest) 下载新版压缩包）。插件不包含后台自检或自修改代码；所有批注、缓存与经用户授权下载的便携版 FFmpeg 均保存在 `<plugin_data>` 目录，升级绝不丢数据。

## License

MIT
