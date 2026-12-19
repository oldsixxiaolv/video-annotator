<div align="center">
  <a href="https://github.lvyihang.top/video-annotator/">
    <img src="./logo.svg" width="76" alt="Video Annotator Logo" />
  </a>

  <h1>Video Annotator</h1>

  <p>
    <strong>面向 AI 编程工具的视觉反馈与视频 Diff MCP。</strong>
  </p>

  <p>
    在任意帧画框标注、自动对比 <code>v1 ↔ v2</code> 渲染差异，兼容 <b>Claude Code</b>、<b>Cursor</b>、<b>Codex</b>、<b>VS Code</b>、<b>Windsurf</b> 与 <b>Antigravity</b>。<br />
    本地优先（<code>127.0.0.1</code>）· Node.js 20+ · 零 npm 运行时依赖 · 本机 FFmpeg。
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
    <a href="https://github.lvyihang.top/video-annotator/">在线试玩</a> ·
    <a href="#quick-start">快速开始</a> ·
    <a href="#benchmarks">实测基准</a> ·
    <a href="#github-action">GitHub Action</a> ·
    <a href="#shareable-report">单文件报告</a> ·
    <a href="#connect-agents">接入客户端</a> ·
    <a href="./README.md">English</a>
  </h4>
</div>

> **直接告诉你的 Agent：**  
> Use https://github.com/oldsixxiaolv/video-annotator to review my video render (or Playwright recording) and fix the open notes.

**内置 <code>samples/demo-v1.mp4</code> → <code>demo-v2.mp4</code> 真实输出：** 不用再靠文字猜时间点，Agent 直接拿到带红色像素框的 `BEFORE | AFTER | 4× DIFF` 对比图；审阅人也可以一键导出离线 `.review.html` 发到 Slack 或 PR。

<p align="center">
  <img src="./docs/assets/demo-ab-diff.jpg" alt="compareVideos 真实输出：BEFORE 00:01.0 | AFTER 00:01.0 F30 | DIFF 4X 1.9%，红框精准标出顶标位移与延迟卡片变化" width="100%" />
</p>

<p align="center">
  <sub>基于 <code>samples/demo-v1.mp4</code> → <code>demo-v2.mp4</code> 的真实 <code>compare_videos</code> 输出（<code>localized_change</code>，最大像素变化 <code>1.91%</code>，3 个区域）。下方另有<a href="#shareable-report">单文件离线 HTML 报告</a>截图。</sub>
</p>

<a id="benchmarks"></a>

**内置示例片实测**（[`./benchmarks/README.md`](./benchmarks/README.md)，Apple M1 Max、Node `v26.12.1`、FFmpeg `9.0.2`）：60 秒总览 `60 → 1` 张图（`12.31 MiB → 132.5 KiB`，**Claude 视觉 Token 估算 `-98.7%`**），CRF 18/23/26/28 重编码 **`0/6` 误报**，`1280×720` 下 **`10×14 px` 正文错别字可检出**。随时复现：`node benchmarks/run_benchmark.mjs --json`。

---

<a id="quick-start"></a>

## 快速开始

在任意空目录都能跑（当前版本：`v1.0.0`）：

```bash
npx video-annotator demo          # 使用内置 v1/v2 示例片立刻打开工作台
npx video-annotator doctor        # 检查 Node.js >= 20、FFmpeg/FFprobe 与本地路径
npx video-annotator watch ./out   # 监听渲染目录，新片自动加载并关联上一版做 A/B 对比
```

终端直接看片、找茬或导出报告：

```bash
npx video-annotator frames ./video.mp4
npx video-annotator diff ./v1.mp4 ./v2.mp4 --fail-on localized_change,widespread_change
npx video-annotator export ./video.mp4 --format html --compare --qc
```

- 适用于 **Remotion**、**HyperFrames**、**Manim**、**Playwright `.webm` 录屏**及任何 FFmpeg 可读视频。
- 播放器 A/B 栏保持极简（仅 `A` 与 `B ×`）——拖动帧锁定分割线核对改动后点「通过」。

---

<a id="github-action"></a>

## GitHub Action（PR 视觉回归门禁）

把 [`examples/video-diff.yml`](./examples/video-diff.yml) 复制到 `.github/workflows/video-diff.yml`，即可在每个 PR 自动对比基线与新渲染视频，并维护唯一一条去重 PR 评论（含判定结果、变化时间段与像素框）：

```yaml
- name: Compare video renders
  uses: oldsixxiaolv/video-annotator@main
  with:
    before: samples/demo-v1.mp4
    after: samples/demo-v2.mp4
    fail-on: localized_change,widespread_change
    comment-pr: 'true'
```

支持可选 `roi: 'x,y,w,h'`（拦截目标区域外误改）、固定 `offset`、自定义 `threshold` 和 `top` 行数。完整参数见 [`action.yml`](./action.yml)。

---

<a id="shareable-report"></a>

## 单文件可分享审查报告

执行 `npx video-annotator export ./demo-v2.mp4 --format html --compare --qc` 会生成**一个独立离线 `.review.html`**：无需服务器、无需登录，直接发 Slack、贴 PR 或发邮件就能看。内置关键帧、1:1 ROI 裁切、`BEFORE | AFTER | DIFF ×4` 条带、状态筛选、Auto-QC 状态标签以及**一键复制 Agent 提示词**按钮。

<p align="center">
  <img src="./docs/assets/demo-html-report.png" alt="独立单文件 demo-v2.review.html 报告：状态筛选、QC 徽标、红框关键帧、1:1 ROI 裁切、BEFORE | AFTER | DIFF 条带与复制 Agent 提示词按钮" width="100%" />
</p>

---

<a id="connect-agents"></a>

## 接入你的编程 Agent

<p>
  <a href="https://cursor.com/en/install-mcp?name=video-annotator&amp;config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInZpZGVvLWFubm90YXRvciIsIm1jcCJdLCJlbnYiOnsiVklERU9fQU5OT1RBVE9SX01PREUiOiJzdGFuZGFsb25lIn19"><img src="https://img.shields.io/badge/Cursor-%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85_MCP-0f172a?style=for-the-badge&amp;logo=cursor&amp;logoColor=white" alt="一键安装到 Cursor" /></a>
  <a href="https://github.lvyihang.top/video-annotator/install.html?client=vscode&amp;lang=zh"><img src="https://img.shields.io/badge/VS_Code-%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85_MCP-007ACC?style=for-the-badge&amp;logo=visualstudiocode&amp;logoColor=white" alt="一键安装到 VS Code" /></a>
</p>

| 客户端 | 推荐接入方式 | 说明 / 原生插件 |
| :--- | :--- | :--- |
| **Claude Code** | `npx video-annotator setup claude` | MCP + `UserPromptSubmit` Hook（或 `claude plugin marketplace add oldsixxiaolv/video-annotator && claude plugin install video-annotator@video-annotator`） |
| **Cursor** | 点击上方 **Cursor 一键安装**，或 `npx video-annotator setup cursor` | 自动写入 `~/.cursor/mcp.json` |
| **OpenAI Codex** | `npx video-annotator setup codex` | 写入 `~/.codex/config.toml`（或 `codex plugin marketplace add oldsixxiaolv/video-annotator && codex plugin add video-annotator@video-annotator`） |
| **Antigravity** | `agy plugin install https://github.com/oldsixxiaolv/video-annotator` | 右侧 Sidecar + MCP + Hook（在 **Customizations → Installed** 启用） |
| **VS Code / Windsurf** | 点击上方 **VS Code 一键安装**，或 `npx video-annotator setup vscode` / `windsurf` | 写入 VS Code `User/mcp.json` 或 Windsurf `mcp_config.json` |
| **Claude 桌面端 / 全部** | `npx video-annotator setup claude-desktop` 或 `npx video-annotator setup all` | 一次配置本机全部已检测客户端 |
| **Skills CLI** | `npx skills add oldsixxiaolv/video-annotator` | 安装 `video-annotator` skill 定义 |

配置完成后重启一次客户端即可；支持 `--dry-run` 预览与 `--uninstall` 干净卸载。

---

<a id="privacy"></a>

## 差异与隐私说明

| 维度 | Video Annotator（`v1.0.0`） |
| :--- | :--- |
| **托管与账号** | 本地优先（`127.0.0.1`）—— 无云端后端、无视频上传、无需账号 |
| **运行时与依赖** | Node.js `>= 20`，**零** npm 运行时依赖 |
| **媒体引擎** | 本机 `ffmpeg` / `ffprobe`（Whisper 仅在显式设置 `VIDEO_ANNOTATOR_WHISPER_MODEL` 时启用；不使用 Web Speech API） |
| **数据边界** | 工作台自身不联网上报、不上传视频文件；调用 MCP 工具时，你所选的 MCP 客户端会把工具返回的图像/文本发送给你配置的 LLM |
| **CI 集成** | Composite GitHub Action（[`action.yml`](./action.yml)），自动维护单条去重 PR 评论 |
| **导出格式** | 单文件离线 `.review.html`、Markdown、SRT、`.edl`、`.fcpxml`、烧录 MP4 |
| **已知边界** | 极小且短暂的改动（如 `6×12 px`、占画面 `0.008%`、持续 1 秒）低于默认差异阈值，详见 [`benchmarks/README.md`](./benchmarks/README.md) |

回环与路径安全细节见 [`SECURITY.md`](./SECURITY.md)，本地校验命令见 [`CONTRIBUTING.md`](./CONTRIBUTING.md)。

<details>
<summary>MCP 工具、扩展能力与快捷键（工作台内按 <code>?</code> 查看）</summary>

- **8 个 stdio MCP 工具**（另支持 `VIDEO_ANNOTATOR_MCP_TOOLS=lean` 5 工具精简模式）：`open_video_annotator`、`list_annotations`、`extract_annotation_frames`、`update_annotation_status`、`inspect_video_frames`、`compare_videos`、`inspect_video_qc`、`export_annotations`。
- **智能拼图（`frames`）：** 通过 FFmpeg `mpdecimate` 去重静止 UI 帧、插入运动/闪烁峰值、印上 `#NN MM:SS.ms F<帧号>` 角标、提取内嵌字幕并支持 1:1 ROI 放大。
- **扩展标注工具：** 框选（`B`）、目标位框（`G`）、箭头（`A`）、画笔（`P`）、`#HEX` 吸管（`E`）、粘贴参考图（`⌘/Ctrl+V`）、12×12 对齐网格（`Shift+G`）、撤销重做（`⌘/Ctrl+Z`）。
- **Auto-QC 与导出：** 可选本机 FFmpeg 检查（黑帧、冻帧、静音、LUFS 响度、切镜点），支持导出 `markdown`、`srt`、`edl`、`fcpxml`、`html` 或 `burned_mp4`。
- **发送机制：** 走 MCP（`wait_for_submit`）时点击「发送」直接经 stdio 返回（不碰剪贴板、无需辅助功能权限）；无等待时的剪贴板/切窗回退可用 `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1` 关闭。

| 按键 | 功能 |
| :--- | :--- |
| `Space` / `K` | 播放 / 暂停 |
| `←` `→` 或 `,` `.` | 前进 / 后退 1 帧（`Shift` 为 ±5） |
| `J` / `L` | 后退 1 秒 / 倍速 `1× → 4×` |
| `B` / `G` / `A` / `P` / `E` | 框选 / 目标位框 / 箭头 / 画笔 / 吸管 |
| `I` / `O` / `X` | 设入点 / 出点 / 清除区间 |
| `[` `]` / `C` | 上/下一条批注 / 切换 A/B 对比 |
| `⌘/Ctrl + Z` / `⇧Z` | 撤销 / 重做 |
| `Esc` / `⌘/Ctrl + ↵` | 取消 / 加入批注 |

</details>

---

## 致谢与参考

零批注智能网格看片、前后视觉回归比对与 MCP Token 压缩思路参考了 [`mcp-video-analyzer`](https://github.com/guimatheus92/mcp-video-analyzer)、[`claudeclip`](https://github.com/gulkoa/claudeclip)、[`hyperframes`](https://github.com/heygen-com/hyperframes) 以及 [`lampo`](https://github.com/lampo-vr/lampo) 的公开设计讨论（全部代码均为零依赖 MIT 独立实现）。

## License

MIT
