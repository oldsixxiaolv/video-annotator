<div align="center">
  <a href="https://oldsixxiaolv.github.io/video-annotator/">
    <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/logo.svg" width="76" alt="Video Annotator Logo" />
  </a>

  <h1>Video Annotator</h1>

  <p>
    <strong>直接在视频画面上指出哪里不对，发给 AI 编程工具修改，改完分屏对比前后两版。</strong>
  </p>

  <p>
    专为用 <b>Claude Code</b>、<b>Cursor</b>、<b>Codex</b>、<b>VS Code</b>、<b>Windsurf</b> 或 <b>Antigravity</b> 改视频的人打造 —— 无论是屏幕录制、产品演示、AI 生成片段、Manim 还是 Remotion。<br />
    100% 纯本地运行（<code>127.0.0.1</code>），纯 Node.js 20+，零依赖。
  </p>

  <p>
    <a href="https://www.npmjs.com/package/video-annotator"><img src="https://img.shields.io/npm/v/video-annotator?style=flat-square&color=3b82f6&label=npm" alt="npm version" /></a>
    <a href="https://github.com/oldsixxiaolv/video-annotator/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/oldsixxiaolv/video-annotator/ci.yml?style=flat-square&label=CI" alt="CI" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" alt="License: MIT" /></a>
  </p>

  <h4>
    <a href="https://oldsixxiaolv.github.io/video-annotator/">▶ 在线试玩（零安装）</a> ·
    <a href="#-10-%E7%A7%92%E4%B8%8A%E6%89%8B">本地试用</a> ·
    <a href="#-%E6%A0%B8%E5%BF%83%E4%B8%89%E6%AD%A5">核心三步</a> ·
    <a href="./README.md">English</a>
  </h4>

  <br />

  <a href="https://oldsixxiaolv.github.io/video-annotator/">
    <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/hero-demo.webp" alt="1. 在这一帧直接画框 -> 2. 把像素发给 Claude / Cursor 改 -> 3. 拉帘对比前后两版" width="100%" />
  </a>
</div>

---

## ⚡ 10 秒上手

在**任意空目录**都能直接跑通，不需要先准备视频文件：

```bash
npx video-annotator demo     # 用内置 v1/v2 示例片立刻打开，马上体验画框与分屏对比
npx video-annotator          # 或直接打开空白工作台，再选本机任意视频
```

### 接入 Claude Code、Cursor 或 Codex

<p>
  <a href="cursor://anysphere.cursor-deeplink/mcp/install?name=video-annotator&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInZpZGVvLWFubm90YXRvciIsIm1jcCJdLCJlbnYiOnsiVklERU9fQU5OT1RBVE9SX01PREUiOiJzdGFuZGFsb25lIn19"><img src="https://img.shields.io/badge/Cursor-%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85_MCP-0f172a?style=for-the-badge&logo=cursor&logoColor=white" alt="一键安装到 Cursor" /></a>
  <a href="https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%3A%2522video-annotator%2522%2C%2522command%2522%3A%2522npx%2522%2C%2522args%2522%3A%255B%2522-y%2522%2C%2522video-annotator%2522%2C%2522mcp%2522%255D%2C%2522env%2522%3A%257B%2522VIDEO_ANNOTATOR_MODE%2522%3A%2522standalone%2522%257D%257D"><img src="https://img.shields.io/badge/VS_Code-%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85_MCP-007ACC?style=for-the-badge&logo=visualstudiocode&logoColor=white" alt="一键安装到 VS Code" /></a>
</p>

```bash
npx video-annotator setup claude          # Claude Code（MCP + UserPromptSubmit Hook）
npx video-annotator setup claude-desktop  # Claude 桌面端
npx video-annotator setup cursor          # Cursor（~/.cursor/mcp.json）
npx video-annotator setup codex           # Codex
```

装完重启一次客户端即可（随时加 `--uninstall` 干净卸载）。

<details>
<summary>其他客户端（VS Code / Windsurf / Antigravity / 本地克隆）</summary>

- **VS Code / Windsurf：** `npx video-annotator setup vscode` 或 `npx video-annotator setup windsurf`（也可用 `setup all` 一次配置本机全部宿主）。
- **Antigravity（右侧 Sidecar 面板）：** `agy plugin install https://github.com/oldsixxiaolv/video-annotator`，再从 `+ → Plugins > Video Annotator` 打开。
- **Codex 插件市场：** `codex plugin marketplace add oldsixxiaolv/video-annotator && codex plugin add video-annotator@video-annotator`。
- **本地克隆运行：** `git clone https://github.com/oldsixxiaolv/video-annotator.git && node video-annotator/bin/video-annotator.mjs demo`。

</details>

---

## 🎯 核心三步

别再暂停视频、截屏贴图，再打一长段字解释“第 12 秒左上角那个标签往左移一点、把黑卡片调亮”。

<table>
  <tr>
    <td width="33.3%" valign="top">
      <img src="https://raw.githubusercontent.com/oldsixxiaolv/video-annotator/main/docs/assets/step-1-draw.png" alt="第一步：在这一帧直接画框" width="100%" />
      <br />
      <b>1. 在这一帧画框</b><br />
      <sub>逐帧停在出问题的画面，直接画框、标目标位置或画箭头，写下一句话修改意见。</sub>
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
      <sub>重渲染后直接拖动帧锁定 A/B 分屏滑块验收修改前后，确认没问题点「通过」。</sub>
    </td>
  </tr>
</table>

---

## 👁️ 不画框也能用：让 AI 自己看视频与自动找茬（Playwright 录屏 / CI 门禁）

就算人还没画框——比如排查失败的 **Playwright `.webm` 测试录屏**、让 AI 自检刚渲染出的成片、或在 CI 里拦截画面回归——AI 也能直接调用本地工具看懂视频：

- **单图智能网格拼图（`inspect_video_frames` / `frames`）：** 用 FFmpeg 原生 `mpdecimate` 剔除静止 UI 重复帧、自动置顶闪烁/跳变峰值帧、印上 `#NN MM:SS.ms F<帧号>` 角标、提取内嵌字幕、支持 1:1 原生像素局部放大，并以 MCP 内嵌 `image` 内容块一步返回。
- **错别字级灵敏、抗重编码噪点的自动找茬（`compare_videos` / `diff`）：** 能检出 `1280×720` 画面里 `14×10 px` 的字符级改动（`gblur` + 重叠 `8×8` 分块差异），同时对 H.264 重编码噪点零误报；支持片头裁切自动时间重对齐（`retime_only`）、输出 `BEFORE | AFTER | 4× DIFF` 三栏对比图，并在工作台 A/B 分屏上自动标出红框与时间轴改动段。

```bash
npx video-annotator frames ./test-results/login-fail/video.webm
npx video-annotator diff ./out/v1.mp4 ./out/v2.mp4 --fail-on localized_change,widespread_change
```

---

<details>
<summary>🛠 更多内置能力、MCP 工具与快捷键（工作台内按 <code>?</code> 查看）</summary>

- **监听渲染目录：** `npx video-annotator watch ./out`，每次出新片自动加载并关联上一版做 A/B 对比。
- **扩展标注工具：** 目标位移框（`G`）、自由画笔（`P`）、`#HEX` 吸管（`E`）、粘贴参考图（`⌘/Ctrl+V`）、12×12 对齐网格（`Shift+G`）、撤销重做（`⌘/Ctrl+Z`）。
- **体检、字幕与导出：** 可选本地 FFmpeg 体检（黑帧、冻帧、异常静音、LUFS 响度、切镜点）、可选本地 Whisper 语音转文字（需显式指定 `VIDEO_ANNOTATOR_WHISPER_MODEL=/path/to/ggml.bin`，绝不自动联网下载）、高清音频波形，以及导出 Markdown、SRT、达芬奇 `.edl`、Final Cut / Premiere `.fcpxml` 或烧录 MP4。
- **8 个 stdio MCP 工具（另支持 `VIDEO_ANNOTATOR_MCP_TOOLS=lean` 约 1,670 Token 的 5 工具精简模式）：** `open_video_annotator`、`list_annotations`、`extract_annotation_frames`、`update_annotation_status`、`inspect_video_frames`、`compare_videos`、`inspect_video_qc`、`export_annotations`。

| 按键 | 功能 |
| :--- | :--- |
| `Space` / `K` | 播放 / 暂停 |
| `←` `→` 或 `,` `.` | 前进 / 后退 1 帧（按住 `Shift` 为 ±5 帧） |
| `J` / `L` | 后退 1 秒 / 倍速 `1× → 4×` |
| `B` / `G` / `A` / `P` / `E` | 框选 / 目标位框 / 箭头 / 画笔 / 吸管 |
| `I` / `O` / `X` | 设入点 / 出点 / 清除区间 |
| `[` `]` / `C` | 上/下一条批注 / 切换 A/B 对比 |
| `⌘/Ctrl + Z` / `⇧Z` | 撤销 / 重做 |
| `Esc` / `⌘/Ctrl + ↵` | 取消 / 加入批注 |

</details>

<details>
<summary>🔒 纯本地隐私、发送机制与 macOS「辅助功能」说明</summary>

- **100% 纯本地运行（`127.0.0.1`）：** 零上传、零遥测；目录浏览器默认严格限定在白名单工作区与常用媒体目录内（其他位置走系统原生文件选择器）。
- **推荐走 MCP 主路径（零系统权限）：** 当 MCP 调用（`open_video_annotator` 开启 `wait_for_submit`）处于等待状态时，点击「发送」直接经 stdio 返回批注——不碰剪贴板、不做按键模拟、无需「辅助功能」权限。
- **无 MCP 等待时的剪贴板/切窗回退：** 自动复制批注并切到目标客户端；macOS 可选自动粘贴会先校验前台应用 `bundleIdentifier`，也可随时通过 `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1` 或不授予辅助功能权限彻底关闭。Claude Code 的 `UserPromptSubmit` Hook 同样零系统权限自动注入。
- **无静默下载和自更新：** 仅在缺 FFmpeg 且你明确点击确认时才下载便携版；更新走 `npm`、`git pull` 或 [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest)。数据存于系统应用数据目录（可用 `VIDEO_ANNOTATOR_DATA_DIR` 覆盖）。

</details>

---

## 致谢与参考

零批注智能网格看片、前后视觉回归比对与 MCP Token 压缩思路参考了 [`mcp-video-analyzer`](https://github.com/guimatheus92/mcp-video-analyzer)、[`claudeclip`](https://github.com/gulkoa/claudeclip)、[`hyperframes`](https://github.com/heygen-com/hyperframes) 以及 [`lampo`](https://github.com/lampo-vr/lampo) 的公开设计讨论（全部代码均为零依赖 MIT 独立实现）。

## License

MIT
