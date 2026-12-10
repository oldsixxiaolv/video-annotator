# Video Annotator

[English](./README.md) | 简体中文

[![CI](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml/badge.svg)](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/oldsixxiaolv/video-annotator)](https://github.com/oldsixxiaolv/video-annotator/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Mentioned in Awesome Antigravity Plugins](https://awesome.re/mentioned-badge.svg)](https://github.com/biTQ-m/awesome-antigravity-plugins)

别再截屏打字教 AI 改视频了。

停在问题帧，直接画框或箭头写修改意见，点一下 **发送**。支持 **Google Antigravity**、**OpenAI Codex**、**Claude**（桌面端 & Code）和 **Cursor**，全部支持一键直达对话输入框（填入待发 / 自动回车发送）。纯 Node.js 20+，零依赖。

![Video Annotator 演示](./assets/demo-live.webp)

## 快速上手

### Antigravity（桌面端 / IDE）

```bash
agy plugin install https://github.com/oldsixxiaolv/video-annotator
```

或者把仓库链接直接发到 Antigravity 对话里让它安装。装完从右侧栏 **`+` → `Plugins > Video Annotator`** 打开。
*（右侧 Sidecar 仅桌面端 / IDE 有；纯命令行会话请用下方独立模式。）*

### Codex（桌面端 & CLI）

直接作为 Codex 原生插件安装：

```bash
codex plugin marketplace add oldsixxiaolv/video-annotator
codex plugin add video-annotator@video-annotator
```

或从本地仓库配置（两种方式二选一，别混装）：

```bash
git clone https://github.com/oldsixxiaolv/video-annotator.git
cd video-annotator
node bin/video-annotator.mjs setup codex
```

重启一次 Codex。在 **Codex 桌面端**里视频会直接在内置浏览器打开（也支持把本地视频直接拖进画面），点 **发送给 Codex ▾** 批注会直达当前对话输入框（支持「填入输入框」与「点击直接发送」两档），审完支持一键通知验收通过。

### Claude（桌面端 & Code）& Cursor

```bash
git clone https://github.com/oldsixxiaolv/video-annotator.git
cd video-annotator
node bin/video-annotator.mjs setup claude          # Claude Code（MCP + skill + 自动注入 Hook）
node bin/video-annotator.mjs setup claude-desktop  # Claude 桌面端
node bin/video-annotator.mjs setup cursor          # Cursor（~/.cursor/mcp.json + skill）
# 或一次性配置本机已检测到的全部客户端：
node bin/video-annotator.mjs setup all
```

重启一次客户端（随时可加 `--uninstall` 无痕卸载）。点 **发送给 Claude ▾** 或 **发送给 Cursor ▾** 同样提供两档下拉菜单（填入输入框 / 点击直接发送）与一键 **✓ 通知已通过**。*（macOS 首次用自动粘贴/发送时会弹出辅助功能授权页，勾上对应应用并重启一次即可。）*

### 独立运行（任意编辑器或纯本地审片）

```bash
node bin/video-annotator.mjs open ./demo.mp4
```

## 功能

- **精准视觉标注** — 画框（`B`）、拖绿色 **目标移位框**（`G`，自动算精确像素位移与缩放）、箭头（`A`）、自由画笔（`P`）、吸管取 `#HEX` 色号（`E`）、`⌘/Ctrl+V` 直接贴参考图，支持区间循环与 30 步撤销重做。
- **自动视频体检** — 一键用 FFmpeg 扫出闪黑/漏帧、冻帧卡死、异常静音、LUFS 响度与切镜点（`Shift+[`/`]` 逐镜跳切），发现问题一键转批注；AI 交片前也能自己调 `inspect_video_qc` 自检。
- **给 AI 真实视觉上下文** — 通过 MCP 传带标注原图、精确像素位移 `move_delta`、1:1 局部放大图、4 帧动态胶片条与参考图；AI 重渲染后会先跑 `BEFORE | AFTER | DIFF` 三联图与自动体检自查。
- **A/B 分屏验收** — 拖动 `⇄` 分割线对比 `v1`/`v2`（原地覆盖同名成片也会自动留快照热更新），支持 `Δ` 像素差异高亮、`±1f` 对齐、点 **通过** 闭环。
- **全格式播放，不用折腾环境** — H.264/WebM 零开销直播；HEVC、ProRes `.mov`、10-bit、MKV、AVI 按需流畅播。没装 `ffmpeg` 时面板弹窗经你确认后一键配好便携版（Windows / macOS / Linux）。
- **音频与导出** — 高清波形 + 削波标红（`>= -1 dBFS`）、PR 式时间轴缩放细条、中英切换，一键导出 Markdown / SRT / 烧录 MP4。

<details>
<summary>快捷键（工作台内按 <code>?</code> 查看）</summary>

| 按键 | 功能 |
| :--- | :--- |
| `Space` / `K` | 播放 / 暂停 |
| `←` `→` 或 `,` `.` | 前进 / 后退 1 帧（按住 `Shift` 为 ±5 帧） |
| `J` / `L` | 后退 1 秒 / 倍速播放 `1× → 4×` |
| `B` / `G` / `A` / `P` / `E` | 框选 / 移位目标框 / 箭头 / 画笔 / 吸管 |
| `I` / `O` / `X` | 设入点 / 出点 / 清除区间 |
| `[` `]` / `Shift+[` `]` / `C` | 上/下一条批注 / 上/下一镜 / 闪切 A/B |
| `滚轮` / `捏合` / `=` `-` `\` | 缩放时间轴 / 复位 `1×` |
| `⌘/Ctrl + Z` / `⇧Z` | 撤销 / 重做 |
| `Esc` / `⌘/Ctrl + ↵` | 取消 / 提交批注 |

</details>

## 说明

- **数据目录：** 本机已有 Antigravity `<plugin_data>` 时自动复用，否则放在系统标准应用数据目录（`~/Library/Application Support/video-annotator`、`~/.local/share/video-annotator` 或 `%LOCALAPPDATA%\video-annotator`），可用 `VIDEO_ANNOTATOR_DATA_DIR` 覆盖。
- **无静默下载和自更新：** 更新走 Antigravity Marketplace、`git pull` 或 [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest)。

## License

MIT
