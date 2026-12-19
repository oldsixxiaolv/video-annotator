<div align="center">
  <a href="https://github.lvyihang.top/video-annotator/">
    <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/logo.svg" width="76" alt="Video Annotator Logo" />
  </a>

  <h1>Video Annotator</h1>

  <p>
    <strong>让 AI 编程工具看见视频。</strong><br />
    在任意帧直接画框，把真实像素和偏移量通过 MCP 发给 Claude、Cursor 或 Codex，改完分屏对比 v1 和 v2。<br />
    <sub>Remotion / HyperFrames / Playwright 负责生成视频，Video Annotator 负责验收像素。</sub>
  </p>

  <p>
    支持 <b>Claude Code</b>、<b>Cursor</b>、<b>Codex</b>、<b>VS Code</b>、<b>Windsurf</b> 与 <b>Antigravity</b> · 纯本地（<code>127.0.0.1</code>）· Node.js 20+ · 零依赖。
  </p>

  <p>
    <a href="https://www.npmjs.com/package/video-annotator"><img src="https://img.shields.io/npm/v/video-annotator?style=flat-square&color=3b82f6&label=npm" alt="npm version" /></a>
    <a href="https://github.com/oldsixxiaolv/video-annotator/releases/latest"><img src="https://img.shields.io/github/v/release/oldsixxiaolv/video-annotator?style=flat-square&label=Releases" alt="Latest release" /></a>
    <a href="https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/oldsixxiaolv/video-annotator/ci.yml?style=flat-square&label=CI" alt="CI" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square&label=License" alt="License: MIT" /></a>
  </p>

  <h4>
    <a href="https://github.lvyihang.top/video-annotator/">在线试玩（零安装）</a> ·
    <a href="#quick-start">10 秒上手</a> ·
    <a href="#connect-agents">接入客户端</a> ·
    <a href="#how-it-works">工作流程</a> ·
    <a href="./README.md">English</a>
  </h4>

  <br />

  <a href="https://github.lvyihang.top/video-annotator/">
    <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/hero-demo.webp" alt="真实 Codex + Video Annotator 录屏：在视频帧上画框与箭头，点击发送到 Codex，再拖动 A/B 分屏滑块对比提亮与新增飞船效果" width="100%" />
  </a>
  <p>
    <sub>真实 Codex + Video Annotator 会话录屏（15.6s，裁自 4K60）· <a href="./docs/assets/demo-12s.mp4">观看高清 MP4</a></sub>
  </p>
</div>

---

<a id="quick-start"></a>

## 10 秒上手

在任意空目录都能直接运行，不需要先准备示例视频：

```bash
npx video-annotator demo     # 用内置 v1/v2 示例片立刻打开
npx video-annotator          # 打开空白工作台，再选本机任意视频
```

手头已有视频或两版渲染？终端一行直接生成网格拼图或做视觉回归门禁：

```bash
npx video-annotator frames ./video.mp4                                                  # 生成单图去重网格拼图
npx video-annotator diff ./v1.mp4 ./v2.mp4 --fail-on localized_change,widespread_change # 命中视觉回归返回退出码 1
```

---

<a id="connect-agents"></a>

## 接入客户端

<p>
  <a href="https://cursor.com/en/install-mcp?name=video-annotator&amp;config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInZpZGVvLWFubm90YXRvciIsIm1jcCJdLCJlbnYiOnsiVklERU9fQU5OT1RBVE9SX01PREUiOiJzdGFuZGFsb25lIn19"><img src="https://img.shields.io/badge/Cursor-%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85_MCP-0f172a?style=for-the-badge&amp;logo=cursor&amp;logoColor=white" alt="一键安装到 Cursor" /></a>
  <a href="https://github.lvyihang.top/video-annotator/install.html?client=vscode&amp;lang=zh"><img src="https://img.shields.io/badge/VS_Code-%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85_MCP-007ACC?style=for-the-badge&amp;logo=visualstudiocode&amp;logoColor=white" alt="一键安装到 VS Code" /></a>
</p>

| 客户端 | 配置方式 | 可选原生插件 / 说明 |
| :--- | :--- | :--- |
| **Claude Code** | `npx video-annotator setup claude` *（MCP + `UserPromptSubmit` Hook）* | `claude plugin marketplace add oldsixxiaolv/video-annotator && claude plugin install video-annotator@video-annotator` |
| **Cursor** | 点击上方 **Cursor 一键安装**，或执行 `npx video-annotator setup cursor` | 写入 `~/.cursor/mcp.json` |
| **OpenAI Codex** | `npx video-annotator setup codex` *（写入 `~/.codex/config.toml`）* | `codex plugin marketplace add oldsixxiaolv/video-annotator && codex plugin add video-annotator@video-annotator` |
| **Antigravity** | `agy plugin install https://github.com/oldsixxiaolv/video-annotator` | 右侧原生 Sidecar + MCP + Hook |
| **VS Code** | 点击上方 **VS Code 一键安装**，或执行 `npx video-annotator setup vscode` | 写入 VS Code `User/mcp.json` |
| **Windsurf** | `npx video-annotator setup windsurf` | 写入 Windsurf `mcp_config.json` |

配置完成后重启一次客户端即可生效。加 `--dry-run` 可预览改动，随时加 `--uninstall` 干净卸载。

---

<a id="how-it-works"></a>

## 工作流程

<table>
  <tr>
    <td width="33.3%" valign="top">
      <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/step-1-draw.png" alt="第一步：在这一帧直接画框" width="100%" />
      <br />
      <b>1. 在这一帧画框</b><br />
      <sub>逐帧停在出问题的画面，直接画框、标目标位置或画箭头，写下一句话说明。</sub>
    </td>
    <td width="33.3%" valign="top">
      <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/step-2-agent-mcp.png" alt="第二步：发给 AI 改" width="100%" />
      <br />
      <b>2. 发给 AI 改</b><br />
      <sub>AI 通过 stdio MCP 直接拿到带标注原帧、1:1 框选裁切、像素偏移量以及 4× 差异自检图。</sub>
    </td>
    <td width="33.3%" valign="top">
      <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/step-3-ab-compare.png" alt="第三步：对比前后两版" width="100%" />
      <br />
      <b>3. 对比前后两版</b><br />
      <sub>重渲染后拖动帧锁定 A/B 分屏滑块核对前后差异，确认没问题点通过。</sub>
    </td>
  </tr>
</table>

---

<details>
<summary>MCP 工具、快捷键与 <code>main</code> 分支待发版能力</summary>

- **npm `v1.0.0` 内置 8 个 stdio MCP 工具**（另支持 `VIDEO_ANNOTATOR_MCP_TOOLS=lean` 5 工具精简模式）：`open_video_annotator`、`list_annotations`、`extract_annotation_frames`、`update_annotation_status`、`inspect_video_frames`、`compare_videos`、`inspect_video_qc`、`export_annotations`。
- **`main` 分支新增（下次发版；当前可通过 `node bin/video-annotator.mjs` 使用）：** 统一渲染门禁（`check --against --events --trace` 及第 10 个 MCP 工具 `verify_video_render`，事件格式见 [`examples/events-schema/`](./examples/events-schema/)）、`extract_annotation_frames` 区间批注三帧条（`start | mid | end`）、时序 UI 缺陷检测（`defects --trace <trace.zip>` 及第 9 个 MCP 工具 `detect_temporal_defects`，示例见 [`examples/playwright-flicker-demo/`](./examples/playwright-flicker-demo/)）、单文件离线 HTML 审片报告（`export --format html`）、PR 视觉回归 GitHub Action（[`action.yml`](./action.yml)）、`doctor` 诊断与可复现基准测试（[`benchmarks/README.md`](./benchmarks/README.md)）。

<p>
  <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/report-preview.png" alt="export --format html 生成的单文件 HTML 审片报告" width="100%" />
</p>
- **监听渲染目录：** `npx video-annotator watch ./out`，出新片自动加载并关联上一版做 A/B 对比。
- **体检与导出：** 本地 FFmpeg 检查（黑帧、冻帧、异常静音、LUFS 响度、切镜点）、可选本地 Whisper（`VIDEO_ANNOTATOR_WHISPER_MODEL=/path/to/ggml.bin`），以及导出 Markdown、SRT、`.edl`、`.fcpxml` 或烧录 MP4。

| 按键 | 功能 |
| :--- | :--- |
| `Space` / `K` | 播放 / 暂停 |
| `←` `→` 或 `,` `.` | 前进 / 后退 1 帧（`Shift` 为 ±5 帧） |
| `J` / `L` | 后退 1 秒 / 倍速 `1× → 4×` |
| `B` / `G` / `A` / `P` / `E` | 框选 / 目标位框 / 箭头 / 画笔 / 吸管 |
| `I` / `O` / `X` | 设入点 / 出点 / 清除区间 |
| `[` `]` / `C` | 上/下一条批注 / 切换 A/B 对比 |
| `⌘/Ctrl + Z` / `⇧Z` | 撤销 / 重做 |
| `Esc` / `⌘/Ctrl + ↵` | 取消 / 加入批注 |

</details>

<details>
<summary>纯本地隐私与发送机制</summary>

- **100% 纯本地（`127.0.0.1`）：** 零上传、零遥测。目录浏览器限定在白名单工作区与常用媒体目录内（其他位置走系统原生文件选择器）。
- **MCP 主路径（零系统权限）：** 当 `open_video_annotator` 开启 `wait_for_submit` 等待时，点击「发送」直接经 stdio 返回批注——不碰剪贴板、无需「辅助功能」权限。
- **剪贴板回退：** 无 MCP 等待时自动复制批注并切回目标客户端；macOS 可选自动粘贴会先校验前台应用 `bundleIdentifier`，也可通过 `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1` 彻底关闭。
- **无静默下载：** 仅在缺 FFmpeg 且你明确确认时才下载便携版；更新走 `npm`、`git pull` 或 [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest)。

</details>

---

## License

MIT
