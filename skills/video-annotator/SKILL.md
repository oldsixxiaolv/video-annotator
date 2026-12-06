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
1. Call `list_annotations(video_path, status="open")` to fetch structured timestamps, exact integer frames, optional end ranges, normalized bounding boxes (`box: { x, y, w, h }` in `[0, 1]`), and directional arrows (`arrow: { x1, y1, x2, y2 }` in `[0, 1]`, where `(x1, y1)` is the tail/origin and `(x2, y2)` is the arrowhead tip/target). The returned `video` describes the timeline the annotation times live on: `start_time` is the container's own start (the zero `ffmpeg -ss` seeks from) and `start_offset` is how far the first video frame sits after it (0 on an ordinary file). Annotation `time` is on that container timeline, and `frame` is the 1/fps-wide slot number counted from the video track's first frame (`start_offset + frame / fps` is the annotated picture only on a constant-frame-rate file; on a variable-frame-rate file the annotated picture can be an earlier frame). Do not add `start_time` or `start_offset` to an annotation's time; to see the annotated picture itself, use `extract_annotation_frames`. `container` is what the bytes really are (`mov,mp4,m4a,3gp,3g2,mj2`, `matroska,webm`, `mpegts`, …), which can differ from the file extension.
2. Call `extract_annotation_frames(video_path, status="open")` to render a PNG for each annotation with red bounding boxes and directional arrows drawn on the marked regions. Every returned frame carries `frame_source`: `exact` when the picture was located from the file's real frame timestamps, `fps_grid` when the packet scan produced no list and the picture was looked up on the average frame-rate grid (on a variable-frame-rate file that can be a neighbouring picture — treat the box position as approximate and say so), `last` when the picture at the annotation's time could not be extracted (a failed decode, a timeout or a crash — on a file whose packet scan produced no list that can happen anywhere in the file, not only at its end) and a frame from the last 0.1 s of the file was substituted instead, and `past_end` when the annotation's time lies past the end of the file (nothing was annotated there; the picture is the end of the video, not the annotated one).
3. Visually inspect every extracted PNG with `read_file` before proposing or applying edits so spatial references match the frame.
4. Apply the requested edits or review deliverables, then call `update_annotation_status(video_path, annotation_id, status="resolved", resolution_note=...)` for each completed item (and if you re-rendered the video file in place, call `open_video_annotator(video_path)` to refresh its cached byte size and dimensions).
- **Done when**: every open annotation is inspected, acted on, and updated with its resolution status.

### 3. Export deliverables
Call `export_annotations(video_path, format=...)` with:
- `markdown` — structured timecode/frame/box/arrow table (`<stem>_annotations.md`)
- `srt` — timeline subtitle track (`<stem>_annotations.srt`)
- `burned_mp4` — review video with red bounding boxes and directional arrows burned in at marked intervals plus matching `.srt` (`<stem>_annotated.mp4`). Its result also carries `skipped_past_end` (ids of every annotation whose time lies past the end of the video, for which nothing was burned in — `count` still counts every annotation, so report these as left out rather than saying the video covers all of them; the list is empty on a file whose end could not be determined — no duration and no frame list — so do not read an empty list as proof that every annotation is inside the video) and `frame_lookup` (`exact` when every overlay window opens on its frame's real timestamp, `fps_grid` when the packet scan produced no list and the average frame-rate grid was used — on a variable-frame-rate file a box can then sit on another picture, so treat its position as approximate and say so).
