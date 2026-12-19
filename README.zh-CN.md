<p align="left">
  <a href="https://github.lvyihang.top/video-annotator/"><img src="./logo.svg" width="44" alt="Video Annotator" /></a>
</p>

# Video Annotator

面向编程 Agent 的本地视频缺陷检测、Trace 关联与视觉 Diff MCP。

[![npm](https://img.shields.io/npm/v/video-annotator?style=flat-square&color=1f2937&label=npm)](https://www.npmjs.com/package/video-annotator)
[![CI](https://img.shields.io/github/actions/workflow/status/oldsixxiaolv/video-annotator/ci.yml?style=flat-square&color=1f2937&label=CI)](https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-1f2937?style=flat-square)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20-1f2937?style=flat-square)](./package.json)

```bash
npx video-annotator demo
```

[在线工作台](https://github.lvyihang.top/video-annotator/) · [最新版本](https://github.com/oldsixxiaolv/video-annotator/releases/latest) · [Glama MCP](https://glama.ai/mcp/servers/oldsixxiaolv/video-annotator) · [实测基准](#benchmarks) · [GitHub Action](#github-action) · [接入客户端](#connect-agents) · [English](./README.md)

截图回归会禁用动画（`animations: 'disabled'`），DOM 回放看不到 GPU 像素，纯文本 Trace 会漏掉事件之间闪过的画面。Video Annotator 扫描录屏中的瞬态 UI 缺陷（`aba_flicker`、`motion_stall`、`instant_jump`），将其锚定到 Playwright `trace.zip` 的操作与选择器，以 CRF `0/6` 误报率对比 `v1` 与 `v2` 渲染，并支持经 stdio MCP 在精确帧上画框标注。

<p align="center">
  <img src="./docs/assets/demo-ab-diff.jpg" alt="compare_videos 在 demo-v1.mp4 与 demo-v2.mp4 上的真实输出，包含 BEFORE、AFTER 与 4x DIFF 及红色像素框" width="100%" />
</p>

<sub>基于内置 <code>samples/demo-v1.mp4</code> → <code>demo-v2.mp4</code> 的 <code>compare_videos</code> 真实输出（<code>localized_change</code>，最大像素变化 <code>1.91%</code>，3 处改动——上方两处相邻改动在 4× Diff 面板中显示为重叠/相邻红框）。</sub>

<a id="benchmarks"></a>

**实测基准**（[`./benchmarks/README.md`](./benchmarks/README.md)，Apple M1 Max、Node `v26.12.1`、FFmpeg `9.0.2`）：60 秒总览 `60 → 1` 张图（`12.31 MiB → 132.5 KiB`，Claude 视觉 Token 估算 `-98.7%`），CRF 18–28 重编码误报 `0/6`，`1280×720` 下检出 `10×14 px` 正文错别字。复现：`node benchmarks/run_benchmark.mjs --json`。

## 常用命令

```bash
# npm 已发布版本（v1.0.0）
npx video-annotator demo                                  # 用内置 v1/v2 示例片打开工作台
npx video-annotator doctor                                # 检查 Node >= 20 与本机 ffmpeg/ffprobe
npx video-annotator watch ./out                           # 监听渲染目录并自动关联上一版做 A/B 对比
npx video-annotator frames ./video.mp4                    # 智能去重拼图（mpdecimate + 峰值 + 角标）
npx video-annotator diff ./v1.mp4 ./v2.mp4 --fail-on localized_change,widespread_change

# main 分支（下个版本发布前请从本地克隆运行）
node bin/video-annotator.mjs defects examples/playwright-flicker-demo/ui-flicker-bug.mp4 \
  --trace examples/playwright-flicker-demo/trace.zip --fail-on aba_flicker,instant_jump
node bin/video-annotator.mjs export ./demo-v2.mp4 --format html --compare --qc
```

适用于 Playwright `.webm` 录屏、Remotion、Manim、HyperFrames 及任何 FFmpeg 可读视频。`defects` 使用纯 Node 内置模块解析 Playwright `trace.zip`，把触发操作、选择器与控制台错误挂到对应的缺陷时间戳上。可复现示例：[`examples/playwright-flicker-demo/`](./examples/playwright-flicker-demo/README.md)。

<p align="center">
  <img src="./docs/assets/demo-flicker-strip.png" alt="examples/playwright-flicker-demo/ui-flicker-bug.mp4 的真实 t-1 | t | t+1 缺陷条带：F35 正常、F36 ABA_FLICKER 红框标出 Hydration failed 横幅、F38 恢复正常" width="100%" />
</p>

<sub>基于 <code>examples/playwright-flicker-demo/ui-flicker-bug.mp4</code> 的 <code>defects</code> 证据条带：<code>D01</code> <code>aba_flicker</code>（<code>f36–37</code>，<code>1.20s</code>），锚定到 <code>trace.zip</code> 中的 <code>locator.click button[data-testid="save-billing"]</code> 与 <code>Hydration failed</code> 控制台报错。</sub>

<a id="github-action"></a>

## GitHub Action（`main` / 下个版本）

将 [`examples/video-diff.yml`](./examples/video-diff.yml) 复制到 `.github/workflows/video-diff.yml`，即可在 PR 中对比基线与新渲染视频，并维护唯一一条去重 PR 评论：

```yaml
- name: Compare video renders
  uses: oldsixxiaolv/video-annotator@main
  with:
    before: samples/demo-v1.mp4
    after: samples/demo-v2.mp4
    fail-on: localized_change,widespread_change
    comment-pr: 'true'
```

支持可选 `roi: 'x,y,w,h'`、固定 `offset`、自定义 `threshold` 与 `top` 行数。完整参数见 [`action.yml`](./action.yml)（尚未包含在 npm `v1.0.0` 中）。

<a id="shareable-report"></a>

## 单文件离线报告（`main` / 下个版本）

`node bin/video-annotator.mjs export ./demo-v2.mp4 --format html --compare --qc` 生成单个独立 `.review.html` 文件，内嵌关键帧、1:1 ROI 裁切、`BEFORE | AFTER | DIFF ×4` 条带、Auto-QC 标签、状态筛选与复制 Agent 提示词按钮，无需服务器或登录（尚未包含在 npm `v1.0.0` 中）。

<p align="center">
  <img src="./docs/assets/demo-html-report.png" alt="独立单文件 demo-v2.review.html 离线报告" width="100%" />
</p>

<a id="connect-agents"></a>

## 接入客户端

| 客户端 | 命令 | 说明 |
| :--- | :--- | :--- |
| Claude Code | `npx video-annotator setup claude` | MCP + `UserPromptSubmit` Hook（或插件市场 `oldsixxiaolv/video-annotator`） |
| Cursor | `npx video-annotator setup cursor` | 或[一键安装](https://cursor.com/en/install-mcp?name=video-annotator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInZpZGVvLWFubm90YXRvciIsIm1jcCJdLCJlbnYiOnsiVklERU9fQU5OT1RBVE9SX01PREUiOiJzdGFuZGFsb25lIn19)（`~/.cursor/mcp.json`） |
| OpenAI Codex | `npx video-annotator setup codex` | 写入 `~/.codex/config.toml`（或插件市场 `oldsixxiaolv/video-annotator`） |
| Antigravity | `agy plugin install https://github.com/oldsixxiaolv/video-annotator` | Sidecar + MCP + Hook（`Customizations → Installed`） |
| VS Code / Windsurf | `npx video-annotator setup vscode` / `windsurf` | 或 [VS Code 安装页](https://github.lvyihang.top/video-annotator/install.html?client=vscode&lang=zh) |
| Claude 桌面端 / 全部 | `npx video-annotator setup claude-desktop` / `all` | 自动检测本机已安装客户端 |
| Skills CLI | `npx skills add oldsixxiaolv/video-annotator` | 安装 `video-annotator` skill |

配置完成后重启客户端。追加 `--dry-run` 可预览，`--uninstall` 可卸载。

## 直接告诉你的 Agent

> Use https://github.com/oldsixxiaolv/video-annotator to inspect my recording (or Playwright `.webm` + `trace.zip`), fix open defects or notes, and verify before/after with `compare_videos`.

## 限制与隐私

- **依赖本机 FFmpeg**：解码、Diff、缺陷扫描、拼图、QC 和 MP4 导出需要 `PATH` 中存在 `ffmpeg` 与 `ffprobe`。
- **无云端后端**：仅监听 `127.0.0.1`，零 npm 运行时依赖，无账号、不上传视频。调用 MCP 工具时，你的客户端会把返回的图像与 JSON 发送给你配置的 LLM。
- **极小短暂错字漏检**：在 [`benchmarks/README.md`](./benchmarks/README.md) 中，持续 1 秒的 `6×12 px` 改动（占 `1280×720` 画面的 `0.008%`）低于默认阈值并返回 `identical`。
- **极简 A/B 栏**：帧锁定分屏卷帘上方仅保留 `A` 与 `B ×` 控件。
- **可选 Whisper**：仅在显式设置 `VIDEO_ANNOTATOR_WHISPER_MODEL` 时启用（不使用 Web Speech API）。设置 `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1` 可关闭回退剪贴板/切窗自动化。

安全与贡献说明：[`SECURITY.md`](./SECURITY.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md)。

<details>
<summary>MCP 工具与快捷键</summary>

npm `v1.0.0` 提供 8 个 stdio MCP 工具（`VIDEO_ANNOTATOR_MCP_TOOLS=lean` 精简为 5 个）：`open_video_annotator`、`list_annotations`、`extract_annotation_frames`、`update_annotation_status`、`inspect_video_frames`、`compare_videos`、`inspect_video_qc`、`export_annotations`。

`main`（下个版本）新增 `detect_temporal_defects`（支持可选 `trace_path` 关联 Playwright `trace.zip`），并为 `export_annotations` 增加 `format: "html"`、`compare`、`status` 与 `qc` 参数。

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

## 致谢

设计思路参考了 [`mcp-video-analyzer`](https://github.com/guimatheus92/mcp-video-analyzer)、[`claudeclip`](https://github.com/gulkoa/claudeclip)、[`hyperframes`](https://github.com/heygen-com/hyperframes) 与 [`lampo`](https://github.com/lampo-vr/lampo) 的信号处理讨论。全部代码均为零依赖 MIT 独立实现。

## License

MIT
