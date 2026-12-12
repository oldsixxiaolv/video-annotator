# Video Annotator

> 停在精确那一帧，告诉你的 AI 编程工具改哪里，重渲染后直接分屏对比 v1 和 v2。

[English](./README.md) | 简体中文

之前用 Remotion 配 Claude Code 做视频，每次要暂停、截屏，再打一长段字解释“第 12 秒这里的 logo 往左偏了 20px，顺便把黑帧修掉”，实在太折腾了。

于是写了这个纯本地工作台：停在具体某一帧，直接画框或箭头写下意见，把带标注的帧发给你的 AI 编程工具（**Claude Code**、**Cursor**、**Codex**、**VS Code**、**Windsurf** 或 **Antigravity**），重新渲染后直接分屏对比 v1 和 v2 验收。纯 Node.js 20+，零依赖。

https://github.com/user-attachments/assets/149b8aca-daa7-4820-a04a-797a602a0047

## 一条命令上手

直接打开任意本地视频（Remotion 渲染片、Manim 动画、Playwright 录屏或普通屏幕录制）：

```bash
npx video-annotator open ./demo.mp4
```

### 接入 Claude Code 或 Cursor

```bash
npx video-annotator setup claude          # Claude Code（MCP + UserPromptSubmit Hook）
npx video-annotator setup claude-desktop  # Claude 桌面端
npx video-annotator setup cursor          # Cursor（~/.cursor/mcp.json）
```

[![Install in Cursor](https://img.shields.io/badge/Cursor-一键安装_MCP-000000?style=flat-square&logo=cursor&logoColor=white)](cursor://anysphere.cursor-deeplink/mcp/install?name=video-annotator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInZpZGVvLWFubm90YXRvciIsIm1jcCJdLCJlbnYiOnsiVklERU9fQU5OT1RBVE9SX01PREUiOiJzdGFuZGFsb25lIn19)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-一键安装_MCP-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%3A%2522video-annotator%2522%2C%2522command%2522%3A%2522npx%2522%2C%2522args%2522%3A%255B%2522-y%2522%2C%2522video-annotator%2522%2C%2522mcp%2522%255D%2C%2522env%2522%3A%257B%2522VIDEO_ANNOTATOR_MODE%2522%3A%2522standalone%2522%257D%257D)

装完重启一次即可（随时加 `--uninstall` 干净卸载）。

<details>
<summary>其他客户端（Codex / VS Code / Windsurf / Antigravity / 本地克隆）</summary>

- **Codex：** `codex plugin marketplace add oldsixxiaolv/video-annotator && codex plugin add video-annotator@video-annotator`（或 `npx video-annotator setup codex`，二选一）。
- **VS Code / Windsurf：** `npx video-annotator setup vscode` 或 `npx video-annotator setup windsurf`（也可用 `setup all` 一次配置本机已检测到的全部客户端）。
- **Antigravity（桌面端 / IDE 右侧面板）：** `agy plugin install https://github.com/oldsixxiaolv/video-annotator`，再从 `+ → Plugins > Video Annotator` 打开。
- **本地克隆运行：** `git clone https://github.com/oldsixxiaolv/video-annotator.git && node video-annotator/bin/video-annotator.mjs open ./demo.mp4`。

</details>

## 核心功能

1. **直接在画面上批注** — 逐帧定位，画框、箭头或目标位置框，写下简短修改意见（支持标起止时间段）。
2. **给 AI 真实视觉上下文** — AI 通过 MCP 拿到带标注原图、框选区域 1:1 放大图、精确像素位移以及时间段 4 帧胶片条，不用靠猜。
3. **v1 / v2 分屏对比验收** — 重新渲染后拖动拉帘对比或开启像素差异高亮，确认没问题点「通过」结束。

<details>
<summary>更多功能与快捷键（工作台内按 <code>?</code> 查看）</summary>

- **自动监听渲染目录：** `npx video-annotator watch ./out`（适配 Remotion `./out`、Manim `./media/videos`、Playwright `./test-results`、Blender `./renders`），每次出新片自动加载并关联上一版做 A/B 对比。
- **扩展标注工具：** 自由画笔（`P`）、吸管取 `#HEX` 色号（`E`）、`⌘/Ctrl+V` 直接贴参考图、撤销重做（`⌘/Ctrl+Z`）。
- **FFmpeg 自动检查（`体检` / `inspect_video_qc`）：** 检出黑帧、冻帧、异常静音、LUFS 响度与切镜点（`Shift+[`/`]` 逐镜跳转）。
- **播放与导出：** H.264/WebM 直播，HEVC/ProRes/MKV/AVI 按需播放（缺 FFmpeg 时经确认后下载便携版）；支持高清波形、中英切换，导出 Markdown、SRT、达芬奇 `.edl`、Final Cut / Premiere `.fcpxml` 或烧录 MP4。

| 按键 | 功能 |
| :--- | :--- |
| `Space` / `K` | 播放 / 暂停 |
| `←` `→` 或 `,` `.` | 前进 / 后退 1 帧（按住 `Shift` 为 ±5 帧） |
| `J` / `L` | 后退 1 秒 / 倍速 `1× → 4×` |
| `B` / `G` / `A` / `P` / `E` | 框选 / 目标位框 / 箭头 / 画笔 / 吸管 |
| `Shift + G` | 切换 12×12 精细对齐网格（按住 `Shift` 拖动吸附） |
| `I` / `O` / `X` | 设入点 / 出点 / 清除区间 |
| `[` `]` / `Shift+[` `]` / `C` | 上/下一条批注 / 上/下一镜 / 切换 A/B |
| `滚轮` / `捏合` / `=` `-` `\` | 缩放时间轴 / 复位 `1×` |
| `⌘/Ctrl + Z` / `⇧Z` | 撤销 / 重做 |
| `Esc` / `⌘/Ctrl + ↵` | 取消 / 加入批注 |

</details>

## 发送机制与 macOS「辅助功能」权限说明

- **MCP 正在等待提交时**（`open_video_annotator` 开启 `wait_for_submit`）：点「发送」会直接通过 stdio MCP 返回批注，**不碰剪贴板、不做系统按键模拟、不需要任何系统权限**。
- **没有等待中的 MCP 调用时：** 点「发送」会把整理好的批注写入剪贴板，并切换焦点到目标客户端（Codex 走 `codex://` 线程深链）。
  - 如果希望 macOS 上同时自动粘贴（`⌘V`）或自动按回车，程序会先校验 `NSWorkspace.frontmostApplication.bundleIdentifier`，确认前台确实是目标应用（Claude、Cursor、Codex、VS Code、Windsurf 或终端）后才发送按键，不会误发到其他窗口。
  - **如何关闭：** 你完全可以不授予「辅助功能」权限（或在 *系统设置 → 隐私与安全性 → 辅助功能* 随时关闭），也可通过设置 `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1` 全局关闭所有系统按键模拟。关闭后工作台依然会自动复制提示词到剪贴板，手动按 `⌘V` 即可；Claude Code 下的 `UserPromptSubmit` Hook 也会在零系统权限下自动注入待改批注。

## 说明

- **纯本地运行：** 仅监听 `127.0.0.1`，不会上传任何视频或批注到外部服务器。
- **数据目录：** 默认放在系统标准应用数据目录（`~/Library/Application Support/video-annotator`、`~/.local/share/video-annotator` 或 `%LOCALAPPDATA%\video-annotator`），若本机已有 Antigravity `<plugin_data>` 则自动复用；可用 `VIDEO_ANNOTATOR_DATA_DIR` 覆盖。
- **无静默下载和自更新：** 仅在缺少 FFmpeg 且你明确点击确认时才下载便携版；更新走 `npm`、`git pull` 或 [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest)。

## License

MIT

[![CI](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml/badge.svg)](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/oldsixxiaolv/video-annotator)](https://github.com/oldsixxiaolv/video-annotator/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Mentioned in Awesome Antigravity Plugins](https://awesome.re/mentioned-badge.svg)](https://github.com/biTQ-m/awesome-antigravity-plugins)
[![Agentic Awesome Skills](https://img.shields.io/badge/Agentic_Awesome_Skills-Included-blueviolet.svg)](https://github.com/sickn33/agentic-awesome-skills/tree/main/skills/video-annotator)
[![Glama MCP Server](https://glama.ai/mcp/servers/oldsixxiaolv/video-annotator/badges/score.svg)](https://glama.ai/mcp/servers/oldsixxiaolv/video-annotator)
