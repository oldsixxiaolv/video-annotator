---
name: video-annotator
description: Open a frame-accurate local video annotation workbench (native Antigravity MCP App + browser fallback), read user frame/range/box annotations, inspect annotated keyframes, resolve items, or export review deliverables. Use when the user wants to annotate a video, review marked timestamps, apply edits from video annotations, or export Markdown/SRT/burned review video.
---

# Video Annotator

Use the `video-annotator` MCP server (`ui://video-annotator/workbench.html` SEP-1865 MCP App) to run a human-in-the-loop video review workflow.

## Workflow

### 1. Open a video for human annotation
1. Call `open_video_annotator(video_path)` **only for the single video the user explicitly wants to inspect or annotate right now** (never batch-call `open_video_annotator` on multiple videos at once, because each call mounts an MCP App view in the host). It returns `{ url, video_stream_url, session_id, video, annotations_path, watcher_script }` and binds the native `ui://video-annotator/workbench.html` MCP App view.
2. **Native MCP App mode (preferred)**: Antigravity renders the embedded Video Annotator UI automatically. When 0 open annotations exist, the UI stays silent (no empty context chip). Once the user queues 1+ comments, they sync silently via `ui/update-model-context` (never interrupting chat), and clicking **发送给 AI** (or pressing Enter in chat) delivers all queued open comments directly into the conversation via `ui/message`.
3. **Built-in browser fallback** (when the host does not mount the MCP App iframe or the user asks to open in browser):
   - Delegate opening the returned `url` (`http://127.0.0.1:<port>/?session=<id>`) to the `browser` subagent.
   - Start the batch-submit watcher as a background shell command (`WaitMsBeforeAsync: 500`, `IsDaemon: false`):
     ```bash
     python3 "<watcher_script>" "<video_path>" --timeout 3600
     ```
   - Trigger review handling only when the watcher exits `0` with `"event": "submitted"` (exit `2` means timeout).
4. Never pre-populate unsolicited draft annotations.

### 2. Inspect annotations and act on them
When the user submits queued annotations (via MCP App `ui/message`, chat prompt with `ui/update-model-context`, or watcher `event == "submitted"`):
1. Call `list_annotations(video_path, status="open")` to fetch structured timestamps, exact integer frames, optional end ranges, and normalized bounding boxes (`x, y, w, h`).
2. Call `extract_annotation_frames(video_path, status="open")` to render exact PNG frames with red bounding boxes drawn on marked regions.
3. Visually inspect every extracted PNG with `read_file` before proposing or applying edits so spatial references match the frame.
4. Apply the requested edits or review deliverables, then call `update_annotation_status(video_path, annotation_id, status="resolved", resolution_note=...)` for each completed item.
- **Done when**: every open annotation is inspected, acted on, and updated with its resolution status.

### 3. Export deliverables
Call `export_annotations(video_path, format=...)` with:
- `markdown` — structured timecode/frame/box table (`<stem>_annotations.md`)
- `srt` — timeline subtitle track (`<stem>_annotations.srt`)
- `burned_mp4` — review video with red bounding boxes burned in at marked intervals plus matching `.srt` (`<stem>_annotated.mp4`)
