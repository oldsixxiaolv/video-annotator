# Video Annotator

为 **Google Antigravity** 打造的极简逐帧视频批注面板（纯 Node.js 原生架构，支持 `macOS` / `Linux` / `Windows`，仅需本机已装 `ffmpeg`）。

![Video Annotator Workflow Demo](./assets/hero-demo.svg)

## 安装

**方式一：在 Antigravity 桌面端直接发一句话（推荐）**
> 帮我把这个仓库安装到 Antigravity 全局插件目录并启用 Sidecar：`https://github.com/oldsixxiaolv/video-annotator`

**方式二：命令行或手动解压**
```bash
agy plugin install https://github.com/oldsixxiaolv/video-annotator
```
*(或从 [Releases](https://github.com/oldsixxiaolv/video-annotator/releases/latest) 下载 **`video-annotator-v0.5.3.zip`** 解压到 `~/.gemini/config/plugins/video-annotator/`，Windows 解压到 `%USERPROFILE%\.gemini\config\plugins\video-annotator\`。)*

## 3 步使用

1. **打开视频**：在右侧栏点击 **`+` → `Plugins > Video Annotator`**，直接点选本地视频。
2. **逐帧标改**：暂停在目标帧，直接在画面拖出**红框 / 箭头**并输入修改意见（点 **`对比`** 可同帧分屏对比改前/改后版本；点 **`↻ 刷新`** 一键原地恢复）。
3. **交给 AI**：点击右上角 **发送给 AI**（或直接在聊天框发消息），AI 自动查看标记帧、修改视频并将批注标为已改。

## 快捷键（点 `?` 可查看或一键开关）

| 按键 | 功能 |
| :--- | :--- |
| `Space` | 播放 / 暂停 |
| `K` | 暂停（配合 `J` / `L`） |
| `J` / `L` | 后退 1 秒 / 连按加速播放 (`1× → 4×`) |
| `←` `→` 或 `,` `.` | 逐帧进退（按住 `Shift` 快进退 5 帧） |
| `I` / `O` / `X` | 设时间段起点 / 终点 / 清除时间段 |
| `B` / `A` / `M` | 框选工具 / 箭头工具 / 暂停并写批注 |
| `[` / `]` / `C` | 上一条 / 下一条批注 / 闪切 A/B 分屏对比 |
| `Esc` / `⌘↵` | 取消选区或弹窗 / 加入批注 |

## License

MIT
