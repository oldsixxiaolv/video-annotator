# Changelog

## v1.0.2
### English
- **Stutter-Free Playback Engine (Native `<= 128 MiB` Blob + Split-Track MSE)**: raised `BLOB_VIDEO_MAX_BYTES` from `16 MiB` to `128 MiB` with 4-way parallel stateless `2 MiB` `/api/video-chunk` loading (still zero long-lived sockets) so typical 1080p/4K H.264/WebM exports decode natively with zero FFmpeg splicing; for larger `> 128 MiB` clips, fixed B-frame negative-DTS corruption and 208ms A/V skew in `lib/segment.mjs` (`-copyts -avoid_negative_ts disabled -output_ts_offset <pad> -use_editlist 0 -movflags ...+frag_discont`) and split copy-mode MSE into separate Video and Audio `SourceBuffer`s (`&track=video|audio`) to eliminate Chromium muxed coded-frame-group resets at segment boundaries, plus skipped blank full-canvas `clearRect` calls during playback (`web/js/canvas_editor.js`).
- **Unified Workbench `QC` Button (Temporal Defects + Calibrated FFmpeg Checks)**: wired deterministic temporal defect detection (`flicker`, `stall`, `jump` with normalized `bbox_norm` auto-filled on `+ Note`) directly into `analyzeVideoQC()` and the Workbench `QC` panel (`lib/qc.mjs`, `web/js/qc_panel.js`, `QC_CACHE_VERSION = 3`), raised default temporal scan ceiling to `1500` frames, and calibrated FFmpeg `freezedetect` (`-38dB`, `2.0s`) and `sceneThreshold` (`0.22`) so real static tails and scene cuts on H.264 renders are detected reliably.
- **Brief Flicker & Caption-Drift Diff Fix (`compareVideos`)**: added a 2.5s current-offset lookahead resync guard and monotonic static-frame guard to `compareVideos` (`lib/vision_core.mjs`) so brief 1–3 frame title flickers and short caption safe-margin drifts on calm 9:16 social videos are accurately reported as `localized_change` instead of being swallowed by false `retime_only` matches.

### 中文
- **彻底修复工作台播放卡顿（`<= 128 MiB` 原生分块 Blob + 大文件分轨 MSE）**：将 `BLOB_VIDEO_MAX_BYTES` 从 `16 MiB` 提升至 `128 MiB` 并改为 4 路并发无状态 `2 MiB` `/api/video-chunk` 拉取（保持零长连接），常见 1080p/4K MP4 直接走浏览器原生硬解、零切片卡顿；针对 `> 128 MiB` 超大视频，修复 `lib/segment.mjs` 在 B 帧负 DTS 下的时间戳跳变与 208ms 音画偏移（`-copyts -avoid_negative_ts disabled -output_ts_offset <pad> -use_editlist 0 -movflags ...+frag_discont`），并将 copy-mode MSE 拆分为独立视频/音频 `SourceBuffer`（`&track=video|audio`），彻底消除拼接边界的 GOP 掉帧停顿；播放期无标注画布跳过无意义整帧 `clearRect`。
- **工作台 `QC` 按钮统一升级（接入闪烁/卡顿/突跳 + 阈值校准）**：将确定性时序缺陷检测（`flicker` 闪烁、`stall` 卡顿、`jump` 突跳，点 `+ Note` 自动带入红框 `bbox_norm`）正式接入 `analyzeVideoQC()` 与工作台 `QC` 面板（`QC_CACHE_VERSION = 3`），默认扫描帧数上限提升至 `1500` 帧，同时校准 `freezedetect`（`-38dB`、`2.0s`）与切镜阈值（`0.22`），准确命中 H.264 成片静态尾帧与镜头切换。
- **修复竖屏/平静背景视频 `compare_videos` / `diff` 假重定时误判**：在 `lib/vision_core.mjs` 的自动时间偏移对齐逻辑中增加 2.5 秒原偏移回正前瞻与静态帧禁回退保护，避免将短视频中 1–3 帧标题闪烁或短促字幕越界修复误判为 `retime_only`，精确输出 `localized_change` 改动段。

## v1.0.1
### English
- **Universal Visual Verification Layer (`check` CLI & `verify_video_render` MCP Tool #10)**: composes `probeVideo`, temporal defect detection (`aba_flicker`, `motion_stall`, `instant_jump`), optional A/B pixel diff (`--against`), optional FFmpeg QC (`--qc`), and `--fail-on` exit gating into one command and MCP tool (`lib/visual_check.mjs`).
- **Temporal UI Defect Detection & Causal Pinning (`defects` CLI, `detect_temporal_defects` MCP Tool #9, `--trace` & Generic `--events`)**: pure-Node deterministic frame defect detector with `t-1|t|t+1` proof strips (`lib/temporal_defects.mjs`), zero-dependency ZIP/NDJSON Playwright `trace.zip` reader (`lib/playwright_trace.mjs`), and generic `--events <events.json>` attribution pinning both temporal defects and `diff.changed_segments` back to component/source lines.
- **Reproducible Proof Kits**: added `examples/remotion-regression-pr/` (`$49 → $48` single-digit 0.08% regression with component attribution & 0 false positives on CRF 26 re-encode), `examples/playwright-flicker-demo/`, `examples/events-schema/` (Remotion & HyperFrames), and `benchmarks/README.md`.
- **Ranged Span 3-Frame Strip, Redesigned HTML Report & GitHub Action**: `extractAnnotationFrames` generates `start | mid | end` `span_strip_path` strips for ranged annotations; `lib/html_report.mjs` redesigned with flat matte light/dark editorial styling (`export --format html`); added reusable PR diff composite action (`action.yml`, `scripts/github_action_diff.mjs`).
- **4K60 Real Demo Showcase & Core Simplification**: cut `docs/assets/demo-12s.mp4` (15.6s, 757 KB) and `docs/assets/hero-demo.webp` (984 KB) from a real 4K60 Codex session; rebuilt `docs/index.html` into a flat matte editorial page; extracted `lib/media_exec.mjs` and `lib/workbench_http_utils.mjs`; added clean CLI error handling (zero raw stack traces), `doctor` diagnostics, zero-crash boot without FFmpeg, narrow-sidecar QC badge & `aria-label`s, QC `+ Note` dedupe, and full `en`/`zh` parity.
- **Security & Path Boundary Hardening**: standalone `/api/browse-dir` and `/api/discover` now ignore client-supplied `workspaceUris`, while sidecar `workspaceUris` enforces forbidden/hidden segment checks (`lib/browse.mjs`); `confineToParent` (`lib/exporter.mjs`) now walks to the nearest existing ancestor to block symlink escapes on nested non-existent subdirs and eliminate macOS `/tmp -> /private/tmp` false rejections.
- **Media Core Performance, Memory & Reliability**: eliminated the ~3s synchronous event-loop stall during `compareVideos` retime search (`computeRegions: false` fast path + coarse distance pre-filter + periodic `setImmediate` yields), added hashed atomic filenames & 48-file GC to `diff_cache/` plus VFR EOF fallback; downscaled `analyzeVideoQC` video analysis (`<= 480px`), stream-filtered FFmpeg stderr so EBU R128 loudness summaries are never truncated past 4 MiB, wired `AbortSignal` + in-flight dedup + 64-file `qc_cache/` GC, and parsed prefix-stripped multi-threaded `showinfo` lines; optimized `/api/rev` polling with zero-clone cache accessors and decoupled waveform vs HD waveform-detail cancellation; verified downloaded FFmpeg binaries with `-version` before atomic replacement (`atomicReplaceSync`) and fixed `withFileLock`'s `INPROC_QUEUES` Map leak & `DOC_MEM_CACHE` cap.
- **Workbench & Online Playground UX Polish**: fixed timeline zoom `ReferenceError` (`formatZoomLabel`), preserved Playground notes across parent-review actions, enabled `Cmd/Ctrl+Z` undo immediately after drawing/eyedropper and restored `dragUndoSnap` on `Esc` mid-drag, preserved all markup fields (`target_box`, `strokes`, `color_sample`, `ref_image`) across Refresh/switch/Carry-to-v2, fixed 340px Sidecar layout wrapping & `--accent-soft`, cleaned up `pointercancel`/`lostpointercapture` & grid HUD in `12×12`/`3×3` modes, and fixed Playground `AudioContext`/offscreen `<video>` leaks, silent-video false `-16.0 LUFS`, `fmtTc`/`fmtSrt` rollover, unique pasted ref filenames, and Sidecar blob URL cleanup.
- **MCP, CLI & Multi-Host Delivery Fixes**: made `VIDEO_ANNOTATOR_MCP_TOOLS=lean` self-consistent (`next_action` & hook branch on exposed tools) with typo fallback and `wait_for_submit` default docs; fixed JSON `null` coercion on optional numeric MCP args, multi-frame inline image budgeting, and `updates: []`; scoped standalone `wait_for_submit` to exact `session_id` (plus `relatedSids`) and fixed signal-file seq-reset stalls; allowed negative numeric CLI args (`diff --offset -1.5`) and protected `-v`/`-h` inside `status` notes; fixed Windows Codex PowerShell `$fgPid` crash, honest macOS/Windows `delivered` status, IDE integrated terminal detection for Claude Code, `cli_setup` Windows `npx.cmd` lookup, pure-JSON `setup --json`, surgical Claude hook uninstall, and `MCP_TOOL_TIMEOUT` under native Claude plugin mode.
- **CI, Packaging & Regression Suite**: upgraded CI to Node 20 + 22 with `actions/*@v5`, added `SHA256SUMS.txt` and opt-in provenance publishing to releases, excluded dev-only scripts from npm/release tarballs, expanded `lint_contracts.mjs` to enforce `docs/` version, sample SHA-256, and inline `<script>` parity, and added 7 new behavioral regression test suites (`tests/v1_1_regressions.test.mjs`, 43/43 tests passing).

### 中文
- **通用视觉验证层（`check` 命令与第 10 个 MCP 工具 `verify_video_render`）**：将 `probeVideo`、时序缺陷检测（`aba_flicker` / `motion_stall` / `instant_jump`）、可选 A/B 像素比对（`--against`）、可选 FFmpeg 体检（`--qc`）与 `--fail-on` 退出门禁统一收拢到单一入口（`lib/visual_check.mjs`）。
- **时序 UI 缺陷检测与因果归因（`defects` CLI、`detect_temporal_defects` MCP 工具 #9、`--trace` 与通用 `--events`）**：纯 Node 确定性帧缺陷检测器与 `t-1|t|t+1` 证明条（`lib/temporal_defects.mjs`）、零依赖 Playwright `trace.zip` 解析器（`lib/playwright_trace.mjs`），并支持通用 `--events <events.json>` 将闪烁缺陷与 `diff.changed_segments` 像素回归直接钉回组件与源码行号。
- **可复现证据夹具**：新增 `examples/remotion-regression-pr/`（`$49 → $48` 单数字 `0.08%` 回归与组件归因，CRF 26 重编码零误报）、`examples/playwright-flicker-demo/`、`examples/events-schema/`（Remotion / HyperFrames 示例）及 `benchmarks/README.md`。
- **区间三帧条、重设计 HTML 审片报告与 GitHub Action**：`extractAnnotationFrames` 为带区间批注自动生成 `start | mid | end` 三帧条；`lib/html_report.mjs` 重设计为极简浅色纸感 + 炭黑深色报告（`export --format html`）；新增 PR 视觉回归复合 Action（`action.yml`）。
- **4K60 真实演示与核心代码精简**：基于真实 4K60 Codex 录屏剪辑出 `demo-12s.mp4`（15.6s，757 KB）与 `hero-demo.webp`（984 KB），重构 `docs/index.html` 为哑光极简页面；抽出 `lib/media_exec.mjs` 与 `lib/workbench_http_utils.mjs`；补齐 CLI 去堆栈报错、`doctor` 诊断、缺 FFmpeg 零崩溃启动、窄屏 QC 徽章与 `aria-label`、QC `+ Note` 防重复及完整中英文一致性。
- **安全与路径边界加固**：standalone 模式下 `/api/browse-dir` 与 `/api/discover` 不再信任客户端传入的 `workspaceUris`，sidecar 模式对 `workspaceUris` 强制启用敏感/隐藏目录拦截；`confineToParent` 改为向上回溯至最近已存在祖先做 symlink 与 `realpathSync` 校验，彻底封堵多级新建目录符号链接逃逸并消除 macOS `/tmp -> /private/tmp` 误拒。
- **媒体管线性能、内存与健壮性全面升级**：消除 `compareVideos` 重定时搜索约 3 秒主线程卡顿（粗距预筛 + `computeRegions: false` 快速路径 + `setImmediate` 让步），为 `diff_cache/` 补齐哈希原子命名、48 文件 GC 与 VFR EOF 兜底；`analyzeVideoQC` 接入 480px 降采样、流式 stderr 过滤（彻底不丢超长视频末尾 EBU R128 响度）、`AbortSignal`/并发去重/`qc_cache/` GC 及多线程无前缀 `showinfo` 解析；优化 `/api/rev` 零深拷贝热路径并解耦普通波形与高清波形取消竞态；FFmpeg 安装器改为先 `-version` 冒烟校验再 `atomicReplaceSync` 替换，并彻底修复 `withFileLock` `INPROC_QUEUES` 泄漏与 `DOC_MEM_CACHE` 上限。
- **工作台与在线 Playground 体验精修**：修复时间轴缩放 `formatZoomLabel` 报错与 Playground 父版审阅清空标注；修复画框/吸管后立即 `⌘/Ctrl+Z` 撤销失效与 `Esc` 中途取消误清已有图形；补齐刷新/切换/Carry to v2 对 `target_box`/`strokes`/`color_sample`/`ref_image` 的完整保留；修复 340px Sidecar 窄屏裁切与 `--accent-soft` 变量；补全 `pointercancel`/`lostpointercapture` 清理与 `12×12`/`3×3` 网格实时 HUD；修复 Playground `AudioContext`/离屏视频泄漏、静音视频假 `-16.0 LUFS`、`fmtTc`/`fmtSrt` 进位、粘贴截图同名覆盖及 Sidecar blob URL 释放。
- **MCP、CLI 与多宿主投递/安装修复**：`lean` 模式动态匹配 `next_action` 与 hook 提示并增加拼写错误兜底；修复 MCP 可选数值传 `null` 压扁时间窗、多图内联回报与 `updates: []`；收敛 standalone `wait_for_submit` 至精确 `session_id` 并修复信号重置卡死；放行 CLI 负数参数（`diff --offset -1.5`）并保护 `status` 备注中的 `-v`/`-h`；修复 Windows Codex PowerShell `$fgPid` 报错、macOS/Windows 诚实 `delivered` 状态、VS Code/Cursor 终端内 Claude Code 识别、Windows `npx.cmd` 查找、`setup --json` 纯净输出、Claude 精准卸载与原生插件 `MCP_TOOL_TIMEOUT`。
- **CI、打包瘦身与回归测试**：CI 升级至 Node 20 + 22 与 `actions/*@v5`，发布流新增 `SHA256SUMS.txt` 与可选 provenance 发布，npm 与 Release 压缩包剔除开发脚本；`lint_contracts.mjs` 新增 `docs/` 版本号、示例视频 SHA-256 与内联脚本语法校验，并新增 7 套行为回归测试（`tests/v1_1_regressions.test.mjs`，共 43/43 通过）。

## v1.0.0
### English
- **Production 1.0 Release — Dual Core Workflows (Visual Pinpointing + Autonomous Agent Vision)**: unifies human frame-accurate markup (Box, Move-To target box, Arrow, Freehand Pen, system-wide screen `#HEX` Eyedropper, paste Reference Image, 12×12 fine grid, A/B split compare) with zero-annotation autonomous video inspection (`inspect_video_frames` / `video-annotator frames`) and typo-sensitive visual regression diffing (`compare_videos` / `video-annotator diff --fail-on`) across all 8 native stdio MCP tools (plus `VIDEO_ANNOTATOR_MCP_TOOLS=lean` 5-tool mode).
- **Zero-Install Online Workbench (1:1 Parity on GitHub Pages)**: replaced the static showcase at `https://github.lvyihang.top/video-annotator/` with the exact same `web/` workbench running 100% locally in the browser (client-side Canvas pixel diff, Auto-QC, Web Audio waveform, Markdown/SRT/EDL/FCPXML export, drag-and-drop local MP4/WebM with zero uploads) enforced by automated parity lint (`scripts/sync_docs_playground.mjs`).
- **System-Wide Screen Eyedropper & Unoccluded A/B Compare Bar**: upgraded `💧` (`E`) to invoke the browser-native `window.EyeDropper` full-screen magnifying loupe (plus macOS native color picker and in-video pixel fallbacks) so you can sample colors from any app, webpage, or desktop pixel; moved the simplified `A` and `B ×` badges into an aligned bar strictly above the video frame so zero pixels of video content are ever covered.
- **Read-Only Release Check on Refresh**: clicking **Refresh** (`Shift+R`) now performs a strictly read-only, user-initiated check against GitHub Releases `latest.json` (`GET /api/check-release`) and shows a dismissible release notification banner with bilingual notes and copyable upgrade command — zero background polling and zero self-modifying code.
- **Antigravity Sidecar Gateway Compatibility & 7-Host Setup Polish**: added on-the-fly CSS/JS inlining in Sidecar `renderHtml()` so `sidecar://video-annotator/workbench/` boots cleanly through authenticating `Origin: null` gateways (`TRANSPORT_WEB_RTC_DATA_CHANNEL`), hardened `setup` (`CODEX_HOME` / `CLAUDE_CONFIG_DIR` support, `tool_timeout_sec = 3600`, clean skip formatting), and verified all 7 hosts (Antigravity, Claude Code, Claude Desktop, OpenAI Codex, Cursor, VS Code, Windsurf) plus real Chromium E2E across Linux, macOS, and Windows.

### 中文
- **v1.0.0 正式版 — 双核心闭环（画框指改 + AI 自主看片找茬）**：全面稳定“人在精确帧画框/移位/箭头/画笔/吸管/参考图 + A/B 分屏验收”与“零人工画框 AI 自主看片（`inspect_video_frames` / `frames`）及错别字级自动找茬门禁（`compare_videos` / `diff --fail-on`）”两大主链路，提供全部 8 个原生 stdio MCP 工具与 `VIDEO_ANNOTATOR_MCP_TOOLS=lean` 5 工具精简模式。
- **官网免安装 1:1 真实工作台**：将 `https://github.lvyihang.top/video-annotator/` 升级为直接运行与本地版完全一致的 `web/` 工作台（纯浏览器本地零上传运行，内置离屏像素 Diff 红框、Auto-QC、波形解码、真实 Markdown/SRT/EDL/FCPXML 导出及本机 MP4/WebM 拖入），并由 `npm run lint` 强约束与本地代码字节级同步。
- **全局屏幕取色吸管与无遮挡 A/B 对比条**：吸管 `💧`（快捷键 `E`）升级为优先呼出系统级全屏放大镜 `window.EyeDropper`（附 macOS 系统取色器与视频帧取色兜底），可在桌面、Figma、其他网页或视频内任意位置取色；A/B 对比角标精简为 `A` 和 `B ×` 并移至视频画面上方外侧窄条中，彻底不再遮挡视频内容。
- **点击刷新只读检查新版本提醒**：点击工具栏「刷新」（`Shift+R`）时按需执行只读 `GET /api/check-release` 检查 GitHub Releases `latest.json`，发现新版本时弹出可展开双语更新说明与一键复制升级命令的提醒横幅（启动零后台轮询、零静默下载、不改写任何本地文件）。
- **Antigravity Sidecar 网关兼容与 7 大客户端全面核验**：Sidecar 模式下按需内存内联 CSS/JS，彻底打通带鉴权的 `Origin: null` 网关加载；完善 `setup` 对 `CODEX_HOME` / `CLAUDE_CONFIG_DIR` 的支持并实测通过 Antigravity、Claude Code、Claude Desktop、OpenAI Codex、Cursor、VS Code、Windsurf 全部 7 个客户端及三端真浏览器 E2E。

## v0.9.7
### English
- **Zero-Annotation Agent Vision (`inspect_video_frames` & `video-annotator frames`)**: enables coding agents to inspect any local video or failed Playwright `.webm` recording without prior human boxes via a 1-image contact sheet (`#NN MM:SS.ms F<frame>` pixel badges), FFmpeg native `mpdecimate` static-frame deduplication, motion/flash peak injection, 1:1 native-pixel `crop_box` zoom, embedded text subtitle extraction, and opt-in local `whisper-cli` transcription (`VIDEO_ANNOTATOR_WHISPER_MODEL`, zero auto-downloads).
- **Typo-Sensitive, Re-Encode-Safe Video Diff & Auto-Retime (`compare_videos` & `video-annotator diff`)**: detects `14×10 px` glyph edits on `1280×720` (`320px` scan + `gblur=sigma=0.6` + overlapping `8×8` block max diff) while staying immune to CRF 18→28 H.264 re-encoding noise; auto-detects temporal head/tail trim shifts (`verdict: "retime_only"`, `retimes[]`), renders a 3-column `BEFORE | AFTER | 4× DIFF` sheet, and adds `--fail-on <verdicts>` CI exit-code gating.
- **MCP Token Optimization & Inline Images**: overview contact/diff sheets now adaptively pick whichever of PNG or JPEG (`-q:v 4`) is smaller (61% smaller on the built-in demo diff sheet while keeping 1:1 crops lossless PNG), return directly inline as MCP `type: "image"` blocks (`inline_image: true`), use compact JSON responses, and support `VIDEO_ANNOTATOR_MCP_TOOLS=lean` (5 core tools, ~1,670 tokens).
- **Workbench A/B Auto-Diff Overlay, 1-Click Picker Demo & `< 50 KB` ES Modules**: A/B split compare now automatically highlights AI-detected changed regions with dashed red boxes on canvas and clickable `.diff-tl-mark` segment markers on the timeline; added a 1-click `"✨ Load Built-in Demo"` button inside the Video Picker; split `web/js/app.js` (141 KB) into `compare.js`, `timeline_ui.js`, `canvas_editor.js`, `annotations_ui.js`, `host_send.js`, `shortcuts_ui.js`, `qc_panel.js`, and `app.js` (all 15 files under `web/js/` ≤ 38 KB across LF/CRLF, still zero build step).

### 中文
- **零批注 AI 自主看片（`inspect_video_frames` 与 `video-annotator frames`）**：无需人工先画框即可查看任意本地视频或 Playwright 失败录屏——单图智能网格拼图（带 `#NN MM:SS.ms F<帧号>` 像素角标）、FFmpeg 原生 `mpdecimate` 静止帧去重、闪烁/运动峰值帧自动置顶、1:1 原生像素 `crop_box` 局部放大、内嵌字幕轨自动提取，以及可选本地 `whisper-cli` 语音转文字（需用户显式指定 `VIDEO_ANNOTATOR_WHISPER_MODEL`，绝不自动下载）。
- **错别字级灵敏、抗重编码噪点的自动找茬与自动重对齐（`compare_videos` 与 `video-annotator diff`）**：采用 `320px` 扫描 + `gblur=sigma=0.6` + 重叠 `8×8` 局部块差异，可检出 `1280×720` 下 `14×10 px` 的字符级微改，同时对 CRF 18→28 重编码压缩噪点零误报；新增未传 `offset` 时的自动时间偏移识别（`verdict: "retime_only"`）、三栏 `BEFORE | AFTER | 4× DIFF` 对比图及 `--fail-on` CI 退出码门禁。
- **MCP Token 深度减负与内嵌图片直传**：概览网格图/对比图自动在 PNG 与高质量 JPEG 间择小输出（内置 demo 对比图体积下降 61%，1:1 局部放大仍保持无损 PNG）、默认直接随 MCP 返回 `type: "image"` 内容块、JSON 紧凑序列化，并新增 `VIDEO_ANNOTATOR_MCP_TOOLS=lean` 精简 5 工具模式（约 1,670 Token）。
- **工作台 A/B 自动找茬红框、空选择器一键试用与 `< 50 KB` 模块拆分**：工作台开启 A/B 分屏对比时自动叠加 AI 检出的红色虚线差异框与时间轴 `.diff-tl-mark` 改动段标记；视频选择器新增「✨ 载入内置示例（v1 ↔ v2 分屏对比）」按钮；将 141 KB 的 `web/js/app.js` 拆分为 `compare.js`、`timeline_ui.js`、`canvas_editor.js`、`annotations_ui.js`、`host_send.js`、`shortcuts_ui.js`、`qc_panel.js` 与 `app.js`（`web/js/` 下全部 15 个模块在 LF/CRLF 下单文件均 ≤ 38 KB，保持零构建）。

## v0.9.6
### English
- **Zero-Friction `video-annotator demo` & Built-In Sample Clips**: bundled lightweight `samples/demo-v1.mp4` and `samples/demo-v2.mp4` (~217 KB total) so running `npx video-annotator demo` in any empty directory immediately opens the workbench with pre-linked v1/v2 A/B review and 2 sample annotations.
- **Strict Allowlist Directory Browser**: hardened `lib/browse.mjs` (`isBrowseableDir`) from a blacklist fallback to a strict allowlist confined to active workspaces, registered session folders, standard user media directories, mounted volumes, and explicit `VIDEO_ANNOTATOR_BROWSE_ROOTS` opt-ins (other paths return HTTP 403 and defer to the native System Dialog).
- **Zero-Build Modularization**: split the 257 KB `web/index.html` into a 14 KB HTML shell, `web/styles.css`, and 8 native browser ES modules under `web/js/` (still zero build step and zero runtime dependencies), extracted OS composer delivery into `lib/host_delivery.mjs`, and extracted client setup into `lib/cli_setup.mjs`. Unit tests now import `web/js/` modules directly.
- **Focused 3-Step README, 12s Cropped Demo & Live Playground**: refocused EN/ZH READMEs and the new GitHub Pages interactive playground (`docs/`) around the core 3-step loop (draw on frame -> send pixels to AI -> compare v1 vs v2), with a tightly cropped 12s auto-playing demo.

### 中文
- **零门槛 `video-annotator demo` 与内置示例片**：随包附带超轻 `samples/demo-v1.mp4` 与 `samples/demo-v2.mp4`（合计约 217 KB），在任意空目录运行 `npx video-annotator demo` 即可直接打开带 v1/v2 分屏对比与 2 条示范批注的工作台。
- **浏览目录接口收紧为严格白名单**：将 `lib/browse.mjs` 的 `isBrowseableDir` 从黑名单兜底改为严格白名单（仅放行工作区、已打开会话目录、系统常用媒体目录、外接卷及显式配置的 `VIDEO_ANNOTATOR_BROWSE_ROOTS`，其余返回 403 并引导使用系统原生文件选择器）。
- **零构建模块化拆分**：在不引入任何打包器和运行时依赖的前提下，将 257 KB 的 `web/index.html` 拆为 14 KB HTML 骨架、`web/styles.css` 与 `web/js/` 下 8 个原生 ES 模块；将可选 OS 投递层抽离至 `lib/host_delivery.mjs`，将客户端安装逻辑抽离至 `lib/cli_setup.mjs`，单测改为直接 `import` 前端模块。
- **聚焦三步闭环的文档、12 秒裁剪演示与在线 Playground**：中英文 README 与新增 GitHub Pages 在线试玩页（`docs/`）全面聚焦“画框 → 发给 AI → 分屏对比”核心三步，并重剪 12 秒大字版紧凑演示。

## v0.9.5
### English
- **1080p Native README Demo & npm Packaging Cleanup**: replaced the compressed `assets/demo-live.webp` in both READMEs with a native 1080p 60fps GitHub inline video player, normalized `package.json` `bin` and `repository.url` fields to eliminate `npm publish` warnings, and marked CLI/lint entrypoints executable.
- **Loop Button Fallback**: `🔁` now loops the full video when no In/Out span is active, and automatically narrows to `[In, Out]` once a span or span annotation is set.
- **Cross-Platform CI & Headless Chrome Hardening**: added `npm run lint` to the release workflow, added CI job timeouts, and hardened `tests/browser_smoke.mjs` with Linux headless Chrome startup flags, a 30s launch budget, and process-group cleanup (`killChildTree`) so Ubuntu, macOS, and Windows CI complete cleanly.

### 中文
- **1080p 原生演示视频与 npm 打包规范化**：将中英文 README 中压缩发糊的 `assets/demo-live.webp` 替换为 1080p 60fps GitHub 原生视频播放器，规范 `package.json` 的 `bin` 与 `repository.url` 字段以消除 `npm publish` 警告，并补齐入口脚本执行权限。
- **循环播放按钮兜底**：未设置 `I`/`O` 区间时点击 `🔁` 改为循环播放整段视频，设了入出点或选中区间批注后自动切为区间循环。
- **跨平台 CI 与 Linux Headless Chrome 加固**：在发布工作流中接入 `npm run lint` 与任务超时保护，修复 `tests/browser_smoke.mjs` 在 Ubuntu CI 下的 Chrome 启动与进程组清理问题，确保 Linux / macOS / Windows 三端 CI 稳定通过。

## v0.9.4
### English
- **Standalone Access Token & OS Automation Kill-Switch**: standalone loopback workbench now generates a per-launch 48-hex-char access token (`#token=...` stripped from URL bar, `X-Sidecar-Token` + `HttpOnly; SameSite=Strict` `va_token` cookie; unauthenticated `/api/*` requests return HTTP `401`). Added `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1` to disable all OS keystroke automation.
- **Non-Black Labeled Filmstrips, Outside-Box Diff Metrics & v2 Parent Inheritance**: fixed PTS-desync black tiles in 4-frame filmstrips and 3-panel `diff_path` strips (`trim=end_frame=1,setpts=PTS-STARTPTS`), added zero-dependency 5×7 pixel-font frame badges (`F<n> <sec>`), added inside-vs-outside box `diff_metrics` (`unintended_outside_change`), and made `extract_annotation_frames(video_path=v2, compare_with_previous=true)` natively inherit linked `parent_video` annotations when `v2` has none.
- **VFR Frame-Step, 12×12 Alignment Grid & Auto-QC Calibration**: fixed forward single-frame stepping stalling on VFR clips (frame midpoint + `rVFC` + `seeked` nudge), added toggleable 12×12 fine grid (`Shift+G`, `Shift`-snap), tightened black/freeze thresholds (`pic_th=0.99:pix_th=0.05`, `3.0s`), and surfaced brief head/tail black (`<1.2s`) as `info` so broken frame-0 black is never hidden.
- **Executable Contracts & Schema Parity**: added `npm run lint` (`scripts/lint_contracts.mjs`) in CI to enforce manifest versions, MCP schema defaults (`QC_DEFAULTS`, `EXPORT_FORMATS`, `ANNOTATION_STATUSES`), forward-compatible unknown-field preservation in `AnnotationStore`, and pruned redundant agent prose (`-97.7%`).

### 中文
- **本地工作台访问口令与系统按键总开关**：Standalone 模式每次启动随机生成 48 位 hex 访问口令（URL `#token=` 注入后立即抹除，改用 `X-Sidecar-Token` 与 `HttpOnly; SameSite=Strict` Cookie，未授权请求 `/api/*` 返回 `401`）；新增 `VIDEO_ANNOTATOR_DISABLE_OS_AUTOMATION=1` 全局关闭模拟按键。
- **四格胶片条非黑修复、帧号标注、框外误改检测与 v2 父批注继承**：修复多路 `-ss` 拼接因 PTS 偏移导致的黑图，内置零依赖 5×7 像素字体印制帧号/秒数；`compare_with_previous=true` 新增框内/框外像素变化率 `diff_metrics`（识别误改画面其他区域），且对尚无批注的 `v2` 自动继承已关联 `parent_video` 的批注完成比对。
- **VFR 右向单帧步进修复、12×12 精细网格与 Auto-QC 校准**：修复 VFR 视频按右方向键卡死在当前帧的问题；新增 12×12 精细对齐网格（`Shift+G`、`Shift` 吸附）；收紧黑帧/静帧阈值（`pic_th=0.99:pix_th=0.05`、`3.0s`），并将片头片尾 `<1.2s` 短黑帧标记为 `info`（不误报红警也不藏掉第一帧黑屏）。
- **可执行合同校验与精简提示词**：新增 `npm run lint`（`scripts/lint_contracts.mjs`）接入 CI，统一代码常量与 MCP Schema 默认值、保护 `AnnotationStore` 未知字段前向兼容，并依据盲测消融裁剪 97.7% 冗余 Agent 提示文本。

## v0.9.3
### English
- **Reliable macOS Composer Delivery (Claude Desktop, Cursor, VS Code, Windsurf)**: switched to LaunchServices `open -b` for cross-Space activation, enabled Electron `AXManualAccessibility` to focus the bottom chat composer `AXTextArea` while explicitly excluding Monaco code editors, terminals, and search fields, and made delivery status synchronous and honest (falls back to a clear clipboard toast instead of falsely reporting "Sent").
- **Cross-Host Isolation & Build-Stamp Guard**: live process host environment and MCP `clientInfo` now take precedence over stale `host_context.json` when switching across Antigravity, Codex, Claude, and Cursor; `standalone_server.json` now records `build_stamp` so older background workbench processes are never reused across upgrades.
- **MCP Registry & Code Cleanup**: shortened `server.json` description within the 100-character MCP Registry limit, removed unused `assets/hero-demo.svg`, and deduplicated multi-host delivery/setup helpers.

### 中文
- **修复 macOS 跨桌面唤醒与 Electron 输入框投递（Claude Desktop / Cursor / VS Code / Windsurf）**：改用 `open -b` 跨 Space 切回目标应用，同步开启 `AXManualAccessibility` 自动定位并聚焦聊天输入框 `AXTextArea`（严格排除 Monaco 代码编辑器、终端与搜索框），并在无法聚焦输入框时诚实提示按 ⌘V 粘贴，不再异步假报 Sent。
- **跨宿主隔离与旧进程防劫持**：修复 Antigravity / Codex / Claude / Cursor 切换时旧 `host_context.json` 互相劫持的问题；`standalone_server.json` 新增 `build_stamp` 校验，升级后不再误复用旧版常驻工作台进程。
- **MCP Registry 合规与代码精简**：修正 `server.json` 描述长度至 100 字符以内并通过官方 Registry 校验，删除未引用废弃资源 `assets/hero-demo.svg`，合并多宿主重复分发与配置逻辑。

## v0.9.2
### English
- **npm & MCP Registry Packaging**: prepared `package.json` (162 kB, zero dependencies), added official MCP Registry `server.json`, added `video-annotator hook` subcommand, and made `setup` safe when run from ephemeral `npx` caches.
- **Render Folder Watcher (`video-annotator watch <dir>`)**: watches render directories (Remotion `./out`, Manim `./media/videos`, Playwright `./test-results`, Blender `./renders`) and auto-loads completed renders with automatic `v1 → v2` A/B linking; Recent Videos now prioritizes and scans those directories up to depth 4.
- **DaVinci Resolve `.edl` & Final Cut / Premiere `.fcpxml` Marker Export**: added zero-dependency CMX 3600 EDL and FCPXML 1.9 marker export to the workbench UI, `/api/export`, and `export_annotations` MCP tool.
- **VS Code & Windsurf Support**: added host detection, direct composer delivery, 2-option split Send button, and `setup vscode` / `setup windsurf`.
- **Streamlined Docs & Lightweight Demo**: tightened EN/ZH READMEs (leading with `npx`, Claude Code, and Cursor, with clear macOS Accessibility documentation), shrank `assets/demo-live.webp` from 4.3 MB to 1.8 MB, and attached the 1080p MP4 demo to Releases.

### 中文
- **npm 打包与官方 MCP Registry 支持**：补齐可发布 `package.json`（162 kB 零依赖）、新增官方 MCP Registry `server.json` 与 `video-annotator hook` 子命令，并确保从 `npx` 临时缓存执行 `setup` 时自动写 `npx` 启动命令与托管副本、清理缓存不失效。
- **渲染目录自动监听（`video-annotator watch <dir>`）**：自动监听 Remotion `./out`、Manim `./media/videos`、Playwright `./test-results`、Blender `./renders` 等目录，新片渲染完成后自动热更新并关联上一版进入 `v1 ↔ v2` A/B 对比；「最近视频」同步优先 4 层深度扫描这些目录。
- **达芬奇 `.edl` 与 FCP / Premiere `.fcpxml` 标记导出**：工作台导出菜单、`/api/export` 与 `export_annotations` MCP 工具新增零依赖 CMX 3600 EDL 与 FCPXML 1.9 标记导出。
- **新增 VS Code & Windsurf 适配**：补齐宿主识别、直达输入框、两档发送按钮及 `setup vscode` / `setup windsurf`。
- **精简文档与轻量化演示**：重构中英文 README（首推 `npx`、Claude Code 与 Cursor，补全 macOS 辅助功能权限说明），将首屏动图从 4.3 MB 压至 1.8 MB，并将 1080p MP4 完整演示上传至 Release。

## v0.9.1
### English
- **Claude (Desktop & Code) & Cursor Full Parity**:
  - Added the same two-option split Send button (**Send to Claude ▾** / **Send to Cursor ▾**) with `Prefill composer (press Enter)` and `Send immediately (auto Enter)`, independently persisted per host (`va.claudeSendMode`, `va.cursorSendMode`, `va.codexSendMode`), plus 1-click **✓ Approve → Claude / Cursor** closure when 0 open notes remain.
  - Added direct OS composer delivery (`deliverPromptToClaudeComposer` / `deliverPromptToCursorComposer`) with frontmost-app identity checks (`com.anthropic.claudefordesktop`, `com.todesktop.230313mzl4w4u92`, or the active macOS terminal bundle including nested `tmux`; Win32 `GetForegroundWindow` on Windows), clipboard fallback, and one-time macOS Accessibility settings guidance.
  - Added `video-annotator setup cursor` (installs/uninstalls `~/.cursor/mcp.json` non-destructively and links `~/.cursor/skills/video-annotator`) and included Cursor auto-detection in `setup all`.
- **Cross-Host & UX Polish**:
  - Live `/api/push-target` now updates the running workbench's active host cleanly when switching between Claude, Cursor, and Codex without restarting the daemon.
  - Added `Esc` close, single-key shortcut guard, and mutual-exclusion closing with Export menu for the send-mode dropdown.

### 中文
- **Claude（桌面端 & Code）与 Cursor 全面对齐 Codex 丝滑体验**：
  - 统一升级为同款两选项分割发送按钮（**发送给 Claude ▾** / **发送给 Cursor ▾**），支持「填入输入框（按回车发送）」与「点击直接发送（自动回车）」两档，各宿主偏好独立持久化，并支持 0 待改项一键 **✓ 通知 Claude / Cursor 已通过**。
  - 新增直达对话框发送引擎（`deliverPromptToClaudeComposer` / `deliverPromptToCursorComposer`）：自动激活目标客户端或对应终端（支持 `tmux` 穿透识别外层终端），严格校验前台应用后再粘贴/回车，macOS 未授辅助功能权限时自动切窗 + 剪贴板保底 + 会话内仅弹一次设置页引导。
  - 新增 `video-annotator setup cursor` 一键安装/卸载（无损写入 `~/.cursor/mcp.json` 并软链 `~/.cursor/skills/video-annotator`），`setup all` 检测到 Cursor 时自动纳入。
- **跨宿主与细节打磨**：
  - 共享 CLI 工作台收到 `/api/push-target` 时实时切换活跃宿主（`Claude ↔ Cursor ↔ Codex` 不串台）。
  - 发送模式下拉菜单补齐 `Esc` 关闭、展开时屏蔽单键快捷键以及与导出菜单互斥关闭。

## v0.9.0
### English
- **Precision Visual Markup Suite (`Move-To` / Freehand Pen / Eyedropper / Reference Images)**:
  - **Move-To Ghost Box (`G`)**: draw or click a green dashed destination box after boxing an element; shows live pixel offset & scale (`+142px, -38px · 1.25×`) and passes exact `move_delta` (`from_px`, `to_px`, `dx_px`, `dy_px`, `scale_x`, `scale_y`) to the AI.
  - **Freehand Sketch Pen (`P`)**: draw multi-stroke circles, motion arcs, or X-out marks directly on frames, rendered cleanly onto extracted PNGs via a pure-Node RGBA overlay rasterizer (zero external dependencies, no FFmpeg filter-length limits).
  - **Pixel Color Eyedropper (`E`)**: click any video pixel to sample `#HEX`, auto-insert into the note, copy to clipboard, and show a swatch badge.
  - **Paste Reference Images (`⌘/Ctrl + V`)**: paste or attach PNG/JPEG/WebP reference images (magic-byte verified, 4 MiB cap) stored in `<video_dir>/.va_refs/` and returned as `reference_image_path` in `extract_annotation_frames`.
- **Zero-Dependency Auto-QC Radar (`lib/qc.mjs` + `inspect_video_qc` MCP + `video-annotator qc` CLI)**:
  - Single-pass FFmpeg scan detects **black flashes** (`blackdetect`), **frozen/stalled frames** (`freezedetect`), **silence gaps** (`silencedetect`), **EBU R128 loudness** (`LUFS` / `True Peak dBTP`), and **scene cuts** (`Shift+[` / `Shift+]` shot jumping), cached on disk by file stamp.
  - New **QC** button & collapsible panel in the workbench with timeline markers and 1-click **+ Note** conversion; AI agents can call `inspect_video_qc` after rendering to catch technical glitches before handing the cut back for review.

### 中文
- **精准视觉标注套件（目标移位框 / 自由画笔 / 颜色吸管 / 粘贴参考图）**：
  - **⇥ 目标移位框（`G` 键）**：框出原元素后再拖出绿色虚线目标位置，画布实时显示像素位移与缩放（如 `+142px, -38px · 1.25×`），并将精确 `move_delta` 传给 AI，告别“往右挪一点”的反复返工。
  - **✎ 自由画笔（`P` 键）**：支持多笔手绘圈点、画轨迹或打叉，通过纯 Node RGBA 软光栅叠层无损合成到证据帧 PNG（零依赖、不受 FFmpeg 滤镜长度限制）。
  - **💧 颜色吸管（`E` 键）**：点击画面任意像素直接提取 `#HEX` 色号并自动插入批注与剪贴板。
  - **🖼 参考图粘贴（`⌘/Ctrl + V`）**：输入框直接粘贴或选择 PNG/JPEG/WebP 参考图（魔数校验、上限 4 MiB），落盘到视频目录 `.va_refs/` 并通过 `reference_image_path` 交给 AI 查看。
- **零依赖自动视频体检雷达（`lib/qc.mjs` + `inspect_video_qc` MCP 工具 + `qc` CLI）**：
  - 单次 FFmpeg 扫描即可检出**闪黑/漏帧**、**画面冻帧卡死**、**异常静音**、**EBU R128 真实响度（LUFS / True Peak）**与**自动切镜点**（`Shift+[` / `Shift+]` 逐镜跳切），按文件指纹磁盘缓存秒开。
  - 顶栏新增 **体检 / QC** 按钮与折叠诊断面板，时间轴直观标出问题区间与切镜刻度，支持一键「+ 批注」发给 AI 修复；AI 渲染完新版视频也能先自行调用 `inspect_video_qc` 自查再交片。

## v0.8.2
### English
- **Codex Native Plugin Marketplace Support**: added `.agents/plugins/marketplace.json` so Codex users can install directly via `codex plugin marketplace add oldsixxiaolv/video-annotator && codex plugin add video-annotator@video-annotator` without cloning the repository.
- **Drag-and-Drop Video Open (Antigravity & Codex)**: drag local `.mp4`/`.mov`/`.webm`/`.mkv`/`.m4v`/`.avi` files directly onto the workbench to open them immediately.
- **1-Click "Notify Approved" Closure (Antigravity & Codex)**: once all annotations are marked `Approved` (`0` open / `0` pending), the Send button switches to **✓ Notify Approved** (Antigravity Sidecar) / **✓ Approve → Codex** (Codex Desktop) to notify the agent in one click.
- **Antigravity Dynamic Conversation Sync**: upgraded Sidecar conversation tracking (`getCurrentConvId()` + context change hooks) so switching chats in Antigravity IDE always routes notes to the active conversation.
- **Windows Codex Auto-Send Foreground Guard**: added a Win32 `GetForegroundWindow` process/title check before dispatching `{ENTER}`, matching macOS's `com.openai.codex` safety guard.

### 中文
- **支持 Codex 原生插件市场安装**：新增 `.agents/plugins/marketplace.json`，Codex 用户无需 `git clone`，两行命令（`codex plugin marketplace add oldsixxiaolv/video-annotator` + `codex plugin add video-annotator@video-annotator`）直接装入插件列表。
- **双端支持拖拽本地视频直接打开**：在 Antigravity Sidecar 与 Codex 桌面端内置浏览器中，直接拖入 `.mp4/.mov/.webm/.mkv/.m4v/.avi` 文件松手即开。
- **双端 0 待改项「一键通知验收通过」闭环**：当所有批注均已点「✓ 通过」时，主按钮自动切换为「✓ 通知 AI 已通过 / ✓ 通知 Codex 已通过」，一键告知 AI 结束本轮修改。
- **Antigravity Sidecar 动态对话跟踪**：升级为动态读取 `conversationId` 并监听宿主对话切换事件，切对话时绝不把批注发错会话。
- **Windows Codex 自动发送前台进程守卫**：补齐 Win32 `GetForegroundWindow` 前台窗口校验，只在前台为 Codex 时才发送回车，与 macOS 安全级别一致。

## v0.8.1
### English
- **CLI `extract --compare` Diff Fix**: fixed `bin/video-annotator.mjs` to read `doc.last_snapshot?.path` (matching MCP `extract_annotation_frames`) so CLI `--compare` emits `BEFORE | AFTER | DIFF` images and `compared_against`.
- **Cwd-Independent Codex Plugin MCP Launcher**: removed relative `cwd` / `./mcp_server/server.mjs` from `.codex-plugin/mcp.json` so Codex plugins start reliably from any working directory (including `/tmp`).
- **macOS Codex Auto-Send Reliability & Accessibility Guide**: matched Codex Desktop by `bundleIdentifier === "com.openai.codex"` (avoiding false triggers on unrelated apps) and added `POST /api/open-accessibility-settings` to prompt macOS TCC and open System Settings → Accessibility when auto-send lacks permission.
- **Duplicate-Install Guard & OS-Standard Data Dir**: `setup` now detects already-installed native plugins and skips by default (`--force` to override); standalone mode stores data in the OS app-data folder when no legacy Antigravity `<plugin_data>` exists.
- **Streamlined Docs**: rewrote `README.md` and `README.zh-CN.md` into a concise quick-start focused on Google Antigravity and OpenAI Codex.

### 中文
- **修复 CLI `extract --compare` 不产对比图**：修复 `bin/video-annotator.mjs` 字段名（改为读取 `doc.last_snapshot?.path` 并输出 `compared_against`），与 MCP 行为完全一致。
- **修复 `.codex-plugin/mcp.json` 相对路径启动失败**：移除相对 `cwd` 与 `./mcp_server/server.mjs`，支持在任意工作目录（含 `/tmp`）下自动定位并启动 MCP 服务。
- **优化 macOS Codex 自动发送与辅助功能权限引导**：前台应用校验改为精准匹配 `bundleIdentifier === "com.openai.codex"`（杜绝误触其他应用），未授权时新增 `/api/open-accessibility-settings` 一键触发系统权限注册并打开辅助功能设置页。
- **防重复安装检测与系统标准数据目录**：`setup` 自动检测原生插件并默认跳过（可用 `--force` 覆盖）；纯独立模式默认落盘到系统标准应用数据目录，本机已有 Antigravity `<plugin_data>` 时自动复用。
- **精简中英文文档**：重写 `README.md` 与 `README.zh-CN.md`，聚焦 Google Antigravity 与 OpenAI Codex 快速上手。

## v0.8.0
### English
- **OpenAI Codex (Desktop & CLI) Support Alongside Antigravity**: extracted the shared loopback workbench core (`lib/workbench_server.mjs`) powering both Antigravity's native right-pane Sidecar (`sidecars/workbench/main.mjs`) and standalone/in-app browser hosts, with host-aware `mcp_server/server.mjs` and zero regressions on Antigravity.
- **Native Codex Desktop Integration (`codex://` In-App Browser & Direct Composer Delivery)**: automatically binds `CODEX_THREAD_ID`, opens inside Codex Desktop's built-in In-App Browser (`codex://threads/<id>?browserUrl=...`), sends annotations straight into the active thread composer (`codex://threads/<id>?prompt=...`), and includes an opt-in auto-send mode with macOS `com.openai.codex` frontmost-app check and Accessibility settings prompt.
- **1-Click Live Submit Bridge & In-Place `v2` Hot-Switch (`lib/submit_bridge.mjs`)**: `open_video_annotator` supports `wait_for_submit` with 5s MCP progress keepalive, cancellation handling, 0-open `Finish Review / Approve` wakeup, and in-place `v2` tab switching without duplicate tabs.
- **Zero-Dependency Setup & Review CLI (`bin/video-annotator.mjs`)**: added `setup codex` (writes absolute `node` path and `tool_timeout_sec = 3600`, installs the skill, guards against duplicate plugin installs, supports `--dry-run` / `--uninstall`), plus `open [--ensure] [--wait]`, `wait`, `list`, `extract [--compare]`, `status`, and `mcp`.
- **Portable Data Dir & Codex Plugin Manifest**: added `.codex-plugin/*` (cwd-independent MCP launcher) and OS-standard app-data directory defaults in standalone mode while reusing existing Antigravity `<plugin_data>` directories.

### 中文
- **新增 OpenAI Codex（桌面端 & CLI）支持，与 Antigravity 共用核心**：抽离零依赖共享工作台核心（`lib/workbench_server.mjs`），同时驱动 Antigravity 原生右侧 Sidecar 与独立/内置浏览器工作台，MCP 自动识别宿主，Antigravity 保持零回归。
- **Codex 桌面端原生融合（内置浏览器 + 对话直投）**：自动绑定 `CODEX_THREAD_ID`，通过 `codex://threads/<id>?browserUrl=...` 在 Codex 内置浏览器打开，支持任意时刻通过 `codex://threads/<id>?prompt=...` 直投当前对话输入框，并提供可选「点击直接发送」模式（带 macOS `com.openai.codex` 前台校验与辅助功能权限一键引导）。
- **一键直连提交桥与 `v2` 同页热切换（`lib/submit_bridge.mjs`）**：支持 `open_video_annotator` 实时等待提交、5 秒 MCP 心跳保活、取消处理、0 待改项「验收完成」通知，以及渲染 `v2` 时原标签页原地热切不重复开新标签。
- **零依赖配置与审片 CLI（`bin/video-annotator.mjs`）**：新增 `setup codex`（写入稳定绝对 `node` 路径与 `tool_timeout_sec = 3600`、安装 Skill、自动防重复注册，支持 `--dry-run` / `--uninstall`），以及 `open [--ensure] [--wait]`、`wait`、`list`、`extract [--compare]`、`status`、`mcp` 子命令。
- **标准数据目录与 Codex 插件清单**：新增 `.codex-plugin/*`（脱离相对路径，任意目录可启动），独立模式默认使用系统标准应用数据目录，本机已有 Antigravity `<plugin_data>` 时自动复用。

## v0.7.5
### English
- **Marketplace Compliance — Explicit User Consent for Portable FFmpeg**: removed silent automatic binary downloads; when system `ffmpeg`/`ffprobe` is missing, the workbench shows a consent banner (with `Download Portable FFmpeg`, `Copy`, and `Dismiss`) and `/api/ensure-ffmpeg` enforces `{ confirm: true }` before downloading SHA-512 verified portable binaries into `<plugin_data>/bin/`. Auto-reloads the pending target video once installation completes.
- **Marketplace Compliance — Removed Built-In Self-Updater**: removed `lib/updater.mjs`, background `latest.json` polling, `/api/update-*` endpoints, the in-panel update banner, and the `check_for_updates` / `apply_update` MCP tools so plugin lifecycle and updates are managed cleanly by the Antigravity Marketplace / CLI without self-modifying plugin files.
- **Cross-Surface MCP Path Portability**: updated `mcp_config.json` to launch `${PLUGIN_ROOT}/mcp_server/server.mjs` per the official Antigravity plugin specification.

### 中文
- **Marketplace 安全合规 — 便携版 FFmpeg 改为显式用户授权下载**：移除静默自动下载逻辑；本机缺少系统 `ffmpeg`/`ffprobe` 时，工作台弹出明确授权横幅（支持「允许并下载便携版 FFmpeg」「复制命令」「暂不」），后端 `/api/ensure-ffmpeg` 强制校验 `{ confirm: true }` 后才下载经 SHA-512 校验的便携二进制到 `<plugin_data>/bin/`，安装完成后自动续载目标视频。
- **Marketplace 安全合规 — 移除插件内置自更新器**：移除 `lib/updater.mjs`、后台 `latest.json` 轮询、`/api/update-*` 接口、面板更新横幅以及 `check_for_updates` / `apply_update` MCP 工具，杜绝插件自修改自身文件，版本更新完全交由 Antigravity Marketplace / CLI 托管。
- **跨平台 MCP 路径规范化**：按 Antigravity 官方插件规范，将 `mcp_config.json` 入口参数更新为 `${PLUGIN_ROOT}/mcp_server/server.mjs`。

## v0.7.4
### English
- **Fix A/B Compare Split Divider & Toolbar Occlusion**: raise `.compare-hud` from `z-index: 3` to `z-index: 5` (above `#overlay`'s `z-index: 4`) so the `⇄` split divider and top-right `Δ / − / + / ×` buttons receive pointer events while keeping box/arrow drawing unobstructed across the rest of the frame; bind divider `pointermove`/`pointerup`/`pointercancel` to `window` for reliable fast dragging.
- **Real-Mouse E2E Regression Guard**: upgrade `tests/browser_smoke.mjs` to dispatch real Chromium mouse drag events on `#compareDivider` and real mouse clicks on `#btnCompareDiff` and `#btnExitCompare`.

### 中文
- **修复 A/B 对比分割条与右上角工具按钮无法拖拽/点击**：将 `.compare-hud` 层级由 `z-index: 3` 提升至 `z-index: 5`（高于 `#overlay` 画布的 `z-index: 4`），解除画布对 `⇄` 分割条及 `Δ / − / + / ×` 按钮的事件遮挡，同时画面其余区域仍可直接画框/箭头；并将拖拽监听迁移至 `window`（补齐 `pointercancel`），避免快速拖动脱手。
- **真实鼠标 E2E 防回归**：升级 `tests/browser_smoke.mjs`，改用真实 Chromium 鼠标事件拖拽 `#compareDivider` 并点击 `Δ` 与 `×`，彻底锁死层叠遮挡回归。

## v0.7.3
### English
- **Codebase Simplification & Maintainability (-267 net production LOC, zero behavior change)**: consolidated all 8 A/B compare globals into a single `cmp` state object with atomic `resetCompareState()` (also clearing `dragging` on exit), added a top-level Section Index and compact `$()`/`el()` DOM builders in `web/index.html`, deduplicated shared `ffmpeg`/`ffprobe` binary resolution via `resolveMediaBin()` across `lib/`, removed 2 obsolete I18N keys, and added `.avi` recognition to the direct path input box.
- **Zero-Dependency 3-OS Headless Chromium E2E Smoke Test in CI**: added `tests/browser_smoke.mjs` (excluded from release archives) verifying real Chromium MSE Level 4.1 first-frame decode, box & arrow canvas drag-to-disk persistence, `Loop I/O` toggle, export-menu shortcut guard, 340px narrow A/B layout, and atomic compare exit across Ubuntu, macOS, and Windows.

### 中文
- **全仓零回归精简与可维护性提升（生产代码净删 267 行）**：将 A/B 对比 8 个散落全局变量收拢为单一 `cmp` 状态对象与原子复位 `resetCompareState()`（同步补清退出时的拖拽态）；为 `web/index.html` 增加 12 段顶部导航目录与轻量 `$()` / `el()` DOM 构造器；后端 4 个媒体模块统一复用 `resolveMediaBin()` 消除重复二进制查找；清除 2 个废弃 I18N 键，并补齐路径输入框粘贴 `.avi` 扩展名识别。
- **三端零依赖真实无头浏览器 E2E 回归验证**：新增 `tests/browser_smoke.mjs`（发布包自动排除），在 Ubuntu / macOS / Windows CI 上实测真实 Chromium 的 MSE Level 4.1 首帧出画、红框与箭头拖拽落盘、`Loop I/O` 开关、导出菜单防按键穿透、340px 窄栏 A/B 零裁切与退出对比状态复位。

## v0.7.2
### English
- **Auto-FFmpeg 4.1 Burned MP4 Export & 1080p Level Fix**: detect `-filter_script:v`, `-/vf`, and inline `-vf` cleanly so burned-in MP4 exports work on pinned FFmpeg 4.1 installations without a system FFmpeg; upgrade MSE H.264 transcode profile level from `3.1` to `4.1` (`avc1.42E029`) for 1080p streams.
- **Workbench Playback, Loop I/O & A/B Compare Fixes**: keep selected range annotations active when starting `🔁` loop playback and seamlessly loop across `ended`; debounce in-place hot-reloads across 2 consecutive stable `video_stamp` polls so half-written MP4 renders never trigger premature reloads; apply `compareOffsetSec` when focusing parent-revision comments; prevent long filenames from clipping A/B toolbar controls (`Δ / − / + / ×`) and allow narrow-pane header wrapping.
- **MSE, Windows Security & Cache Hardening**: snapshot `TimeRanges` before async MSE eviction (`readyState === 'open'`) and surface segment load errors via toast instead of stalling silently; harden Windows case-insensitive `SKIP_DIRS`, system-drive/UNC blocks, and cross-drive export confinement (`isAbsolute(rel)`); cap `waveforms/` disk cache (128 files), even-align ROI crops with failure warnings, block accidental self-update over uncommitted dirty git dev trees (while preserving seamless 1-click updates for managed `.git` installs), and prevent shortcut key-through while the Export menu is open.

### 中文
- **修复 Auto-FFmpeg 4.1 烧录导出与 1080p 编码级别冲突**：按 `-filter_script:v` → `-/vf` → 内联 `-vf` 逐级兼容探测，彻底修复仅靠自动下载版 FFmpeg 4.1 导出烧录 MP4 报错的问题；同步将 MSE 转码级别与 MIME 由 H.264 Level `3.1` 升级至 `4.1`（`avc1.42E029`）匹配 1080p。
- **修复区间循环播放、原地热重载与 A/B 审阅交互**：选中已有区间批注后开启 `🔁` 循环播放不再失效且片尾 `ended` 自动续播；原地重渲染热重载增加连续 2 次 `video_stamp` 稳定防抖，避免加载到未写完 `moov` 的半截视频；点击旧版待验收批注同步应用 `compareOffsetSec` 帧偏移；修复长文件名裁掉 A/B 工具按钮（`Δ / − / + / ×`）与 340px 窄栏顶栏溢出。
- **MSE、Windows 路径边界与磁盘缓存加固**：MSE 驱逐前先快照 `TimeRanges` 并限定 `open` 态，分片加载失败通过 Toast 明确报错不再静默卡死；Windows 端 `SKIP_DIRS` 改为大小写不敏感并拦截系统盘根/UNC 及跨盘符导出路径逃逸；`waveforms/` 盘缓存自动按 mtime 封顶 128 文件；ROI 裁切偶数对齐并透出缺件警告；保护本地未提交脏 `.git` 开发树不被一键更新误覆盖（普通用户后续一键更新不受影响）；导出菜单展开时阻断单键快捷键误播。

## v0.7.1
### English
- Enable true one-click automatic in-panel update (**Update Now**) and rollback on `.git`-cloned plugin directories (such as `agy plugin install` and `git clone` installs) instead of falling back to a `Copy git pull` button.

### 中文
- 修复通过 `agy plugin install` 或 `git clone` 安装（含 `.git` 目录）时更新横幅显示「复制 git pull」的问题：统一放行面板一键自动下载安装（**立即更新**）与一键回滚。

## v0.7.0
### English
- **In-Place Re-Render Snapshots & Auto A/B Hot-Reload**: automatically captures pre-render CoW snapshots (`COPYFILE_FICLONE`, bounded 6-file GC) before AI edits; when tools like Remotion or FFmpeg overwrite the same output path in place, the workbench automatically hot-reloads the new stream and links the pre-render snapshot for 1-click A/B split compare.
- **Multimodal Visual Evidence Pack & Agent Self-Verification**: `extract_annotation_frames` now automatically generates 1:1 un-tinted native ROI crops (`crop_path`) for sub-screen boxes, 4-frame motion contact strips (`filmstrip_path`) for time spans, and `BEFORE | AFTER | 4x DIFF` strips (`diff_path`) when `compare_with_previous=true`; `update_annotation_status` supports atomic batch `updates[]`, and `PreInvocation` hook previews cap cleanly at 10 items.
- **NLE Review Ergonomics**: drag-resize/move box corners and arrow endpoints on canvas, click on-screen shapes to select their comment card, toggle `🔁` In/Out range loop playback, inspect 60fps GPU pixel differences (`Δ Diff`) and `±1f` time offsets in A/B compare, and spot `>= -1 dBFS` audio clipping bars in red on the waveform.
- **Core Precision, Security & MSE Hardening**: floor-interval microsecond frame lock eliminates `+1` frame extraction drift; Auto-FFmpeg pins exact package versions + hardcoded official SHA-512 digests and trusted registry hosts; MSE protects 32s sparse-GOP IDR frames, adds `QuotaExceededError` auto-recovery, and eliminates 5s transcode audio boundary clicks.

### 中文
- **原地覆盖重渲染自动快照与热重载 A/B**：发送批注或 AI 首次读帧时自动保存写时复制快照（`COPYFILE_FICLONE`，最多保留 6 份自动清理）；当 Remotion / FFmpeg 原地覆盖同名视频时，面板自动热重载新版画面并一键开启与覆盖前旧版的 A/B 分屏验收。
- **多模态高清证据包与 Agent 交卷前差分自检**：`extract_annotation_frames` 自动为框选输出 **1:1 无红框遮挡局部放大图（`crop_path`）**、为时间段输出 **4 帧动态胶片条（`filmstrip_path`）**，开启 `compare_with_previous=true` 时输出 **`BEFORE | AFTER | 4x DIFF` 三联像素差分自检图（`diff_path`）**；`update_annotation_status` 支持 `updates[]` 单次原子批量更新，Hook 超 10 条自动摘要。
- **专业剪辑级交互**：画布支持红框四角缩放/拖拽平移、箭头首尾拖拽与点击画面框选批注；传输栏新增 **`🔁` 入出点区间循环播放**；A/B 对比新增 **`Δ` GPU 像素差异高亮** 与 **`−/+` 逐帧时移对齐**；波形图压低底噪虚高并对 `>= -1 dBFS` 削波爆音标红告警。
- **底层精确帧锁、供应链硬化与 MSE 自愈**：统一 `floor` 帧区间与前置半帧对齐抽帧消除 `+1` 帧偏移；Auto-FFmpeg 内置全平台固定版本与官方 SHA-512 哈希表及域名白名单；MSE 保护长 GOP 关键帧、支持 `QuotaExceededError` 自动回收自愈并消除 5 秒转码接缝轻微爆音。

## v0.6.2
### English
- Concurrency-safe annotation saving & live parent revision sync: `AnnotationStore.replaceAll` now merges per-ID `status` and `resolution_note` against client `base_states` so concurrent AI `needs_review` updates are never overwritten by UI edits; `/api/rev` and `GET /api/session-annotations` now track `parent_video` changes live, and `requestVideoFrameCallback` locks paused frame timestamps on VFR clips.
- Hardened Auto-FFmpeg & codec probing: verify npm tarball SRI (`dist.integrity`) and SHA-1 (`dist.shasum`) digests with HTTPS-only `160 MiB` size bounds, pre-route odd-dimension videos directly to even-scaled MSE transcoding at probe time, add `.avi` discovery support, and align `6h` update-check docs.
- Bounded server-side MSE segment LRU cache (`24` segments / `48 MiB`, keyed by `realpath:size:mtime:mode`): scrubbing back and forth across `>16 MiB` or HEVC/ProRes videos hits cached fMP4 segments in `<1 ms` with zero extra `ffprobe`/`ffmpeg` spawns.

### 中文
- 批注并发保存三方合并与父版本实时同步：`AnnotationStore.replaceAll` 支持基于 `base_states` 按 ID 合并状态，防止界面编辑覆盖 AI 后台写入的 `needs_review` 与修改说明；`/api/rev` 与 `GET /api/session-annotations` 实时追踪 `parent_video` 状态变化，并接入 `requestVideoFrameCallback` 提升 VFR 变帧率视频逐帧定位精度。
- 强化 Auto-FFmpeg 校验与边缘格式探测：下载 npm 二进制包后强制校验 `dist.integrity`（SHA-512/256 SRI）与 `dist.shasum`（SHA-1）及 `160 MiB` 体积上限；奇数宽高视频在探测阶段直接走偶数缩放 MSE 转码，补齐 `.avi` 扫描支持并统一 `6h` 更新周期文档。
- 新增服务端 MSE 视频分片有界 LRU 缓存（上限 24 个分片 / `48 MiB`，按文件 `realpath:size:mtime` 自动失效）：大视频与 HEVC/ProRes 来回拖动复审直接内存命中（`<1 ms`，零额外子进程开销）。

## v0.6.1
### English
- Faster update discovery: shortened automatic update check throttle from 24 hours to 6 hours, auto-recheck in the background after 6 hours without restarting the Sidecar, and trigger a non-blocking forced check (`?force=1`) whenever clicking **Refresh**.

### 中文
- 更快发现新版本：自动检查更新间隔从 24 小时缩短至 6 小时，缓存超 6 小时后打开面板自动在后台静默复查（无需重启 Sidecar），点击顶栏 **↻ 刷新** 时同步触发一次非阻塞强制查更新。

## v0.6.0
### English
- Faster first-frame startup & lower memory on medium videos: lowered the in-RAM Blob threshold from `96 MiB` to `16 MiB` so videos larger than `16 MiB` stream immediately via stateless 6-second keyframe fMP4 MSE segments instead of downloading the entire file into RAM first.
- One-click **Export** menu directly in the Workbench header (`Markdown Report (.md)`, `Subtitles (.srt)`, and `Burned-in Video (.mp4)`): auto-saves pending edits, exports safely next to the source video via `POST /api/export`, copies the output path, and supports bilingual EN/ZH labels.

### 中文
- 中等体积视频首帧秒开并显著降低内存占用：将内存 Blob 阈值从 `96 MiB` 降至 `16 MiB`，超过 `16 MiB` 的视频直接走无状态 6 秒关键帧 fMP4 MSE 分段播放，无需整片拉入内存。
- 工作台顶栏新增一键 **导出 / Export** 下拉菜单（支持 `Markdown 报告 (.md)`、`字幕文件 (.srt)` 与 `烧录批注视频 (.mp4)`）：导出前自动保存草稿，通过 `POST /api/export` 安全输出至原视频同目录并自动复制输出路径。

## v0.5.8
### English
- Fix Windows CI & folder browsing: prevent cross-drive `relative()` bypasses, list non-system Windows drives (`D:`–`Z:`) in shortcuts, and fix Windows temp-path test confinement.
- Harden self-updater & release archives: filter macOS AppleDouble (`._*`) / `__MACOSX` / `PaxHeaders` entries, support GNU tar LongLink (`L`) >100-byte paths, extract `asset.digest` SHA-256 on GitHub Releases API fallback, verify redirect target URLs, preserve executable bits (`0o755`) on shebang scripts, and clean up backup folders on rollback or mid-install failure.
- Fix `withFileLock` live-PID safety so long downloads (FFmpeg / self-update) are never stolen after 6 seconds, and align `resolveManagedBinDir()` with `PLUGIN_DATA` / `ANTIGRAVITY_APP_DATA_DIR`.
- Remove the unverified `process.exit(0)` restart button in favor of a clear close-and-reopen prompt, and shorten the MCP server key (`va`) so `agy plugin validate --strict` passes with zero warnings.

### 中文
- 修复 Windows CI 与本地文件夹浏览：修复跨盘符 `relative()` 越权判断，为 Windows 快捷入口补齐非系统盘（`D:`–`Z:`），修复 Windows 临时目录测试失败。
- 强化一键更新与发布归档：自动过滤 macOS AppleDouble（`._*`）/`__MACOSX`/`PaxHeaders` 垃圾文件、支持 GNU tar 超 100 字节长路径（`L`）、GitHub Releases API 降级路径自动解析 `asset.digest` SHA-256、复核 302 重定向域名、保留脚本可执行位（`0o755`）、回滚与失败时自动清理残留备份目录。
- 修复 `withFileLock` 活锁保护，避免长耗时下载（FFmpeg 安装 / 插件更新）超 6 秒被并发抢锁；统一 `resolveManagedBinDir()` 对 `PLUGIN_DATA` / `ANTIGRAVITY_APP_DATA_DIR` 的支持。
- 移除未经宿主验证的 `process.exit(0)` 强制重启按钮，改为明确提示关闭并重新打开面板生效；缩短 MCP 服务名为 `va`，`agy plugin validate --strict` 零警告通过。

## v0.5.7
### English
- One-click in-panel self-update (`Update Now`) & chat-driven `apply_update` MCP tool: downloads `.tgz` release, verifies SHA-256, extracts with path-traversal/symlink protection, writes per-file atomically (safe on Windows), prunes obsolete manifest files without touching user files or `<plugin_data>`, auto-restores on mid-install errors, and supports 1-click rollback.
- Restart & activation detection (`BOOT_VERSION` vs disk `plugin.json`): shows a **Restart Panel** button after install and a one-time `✅ Updated to vX.Y.Z` confirmation banner on first launch.
- Improved update reach: PreInvocation hook now reminds once per version on any video-bound conversation (even with 0 open annotations), and frontend re-polls when background startup check is still in flight or panel regains focus.
- Release workflow now validates `plugin.json` against the tag, embeds `.va-manifest.json`, and publishes both `.zip` and `.tgz` alongside `latest.json`.

### 中文
- 面板内一键更新（「立即更新」）与对话 `apply_update` MCP 工具：自动下载 `.tgz` 包、校验 SHA-256、纯 Node 安全解压（防路径穿越与符号链接）、逐文件原子替换（Windows 侧边栏运行中也不报占用）、按 `.va-manifest.json` 精准清理旧文件且不碰用户文件与 `<plugin_data>`、出错自动逐字节还原并支持一键回滚。
- 更新生效检测与「重启面板」按钮：自动对比内存启动版本与磁盘版本，装完提示一键重启，重启后首次启动弹出「✅ 已更新到 vX.Y.Z」确认提示。
- 提醒触达修复：绑定视频会话的对话即使暂无未处理批注也会按版本静默提醒一次；后台检查未完成或切回面板时自动补拉更新状态。
- 发布流程自动校验 `plugin.json` 与 tag 一致性，生成 `.va-manifest.json` 并同步发布 `.zip`、`.tgz` 与 `latest.json`。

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
