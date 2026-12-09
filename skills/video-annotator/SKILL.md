---
name: video-annotator
description: Handle frame-accurate video review annotations submitted from Antigravity's right-pane Video Annotator Sidecar (`Plugins > Video Annotator`), inspect annotated keyframes with red bounding boxes and directional arrows, apply requested video edits, resolve items, or export review deliverables.
---

# Video Annotator

`Video Annotator` runs as a global right-pane **Sidecar** (`Plugins > Video Annotator`, `sidecar://video-annotator/workbench/`).

## How It Works

### 1. User opens & picks any video directly in the right pane (no AI link needed)
- In **any** Antigravity window, the user clicks **`Plugins > Video Annotator`** in the right pane and chooses whichever local video they want directly inside the workbench (via **最近视频 / Recent Videos**, **浏览本地文件夹 / Browse Folders**, **系统文件弹窗 / System Dialog**, or pasting a path). The user does **not** need to ask the AI to open a video or wait for a link.
- Every time the user adds an annotation (`加入批注 / Add Note` or `Cmd/Ctrl+Enter`), the Sidecar calls `window.sidecar.ui.addArtifactComment(...)`, which attaches a native **`🗨️ Comment`** chip into the user's chat input box.
- When finished annotating, the user can either:
  - Press `Enter` in the chat input box (sending any message; a `PreInvocation` hook automatically injects any unsubmitted open annotations for this conversation without duplicating items already submitted), or
  - Click **发送给 AI / Send to AI** inside the workbench (`window.sidecar.agent.sendMessage`).
- *(Optional)* Only call `open_video_annotator(video_path)` if the user explicitly asks in chat to load or refresh a video file in the Sidecar (`video_path` may also be omitted to reopen the active workspace/conversation session); if you do, include `[Video Annotator](sidecar://video-annotator/workbench/)` so they can focus the pane with one click. Never pre-populate unsolicited draft annotations.

### 2. Inspect annotations and act on them
Whenever the user sends video `🗨️ Comment` chips, submits via **发送给 AI / Send to AI**, or triggers `PreInvocation` injection:
1. Call `list_annotations(video_path, status="open")` to fetch structured timestamps, exact integer frames, optional end ranges, normalized bounding boxes (`box: { x, y, w, h }` in `[0, 1]`), and directional arrows (`arrow: { x1, y1, x2, y2 }` in `[0, 1]`, where `(x1, y1)` is the tail/origin and `(x2, y2)` is the arrowhead tip/target).
2. Call `extract_annotation_frames(video_path, status="open")` to render exact PNG frames with red bounding boxes and directional arrows (plus automatic 1:1 un-tinted `crop_path` for sub-screen boxes and 4-frame `filmstrip_path` for `[time, end_time]` motion spans).
3. Visually inspect every extracted PNG (`image_path`, `crop_path`, `filmstrip_path`) with `read_file` before proposing or applying edits so spatial and temporal references match the frame.
4. Apply the requested edits, self-verify, and hand back for user acceptance:
   - After re-rendering (whether in-place or to `v2.mp4`), call `extract_annotation_frames(video_path, compare_with_previous=true)` and inspect `diff_path` (`BEFORE | AFTER | 4x DIFF`) to confirm the target region actually changed without unintended regressions.
   - Mark fixed annotations as `status="needs_review"` in one atomic call via `update_annotation_status(video_path, updates=[{ annotation_id, status: "needs_review", resolution_note }])` (or single `annotation_id` + `status`).
   - If you rendered a **new output video file** (e.g. `v2.mp4` derived from `v1.mp4`), call `open_video_annotator(video_path=".../v2.mp4", parent_video_path=".../v1.mp4")` so the Sidecar links the revision lineage and launches one-click side-by-side A/B acceptance review! (In-place re-renders automatically hot-reload and link against the pre-render snapshot for A/B compare.)
- **Done when**: every open annotation is inspected, acted on, and marked `needs_review` (with `parent_video_path` linked if a new revision file was produced).

### 3. Export deliverables
Call `export_annotations(video_path, format=...)` with:
- `markdown` — structured timecode/frame/box/arrow table (`<stem>_annotations.md`)
- `srt` — timeline subtitle track (`<stem>_annotations.srt`)
- `burned_mp4` — review video with red bounding boxes and directional arrows burned in at marked intervals plus matching `.srt` (`<stem>_annotated.mp4`)
