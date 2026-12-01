---
name: video-annotator
description: Open a frame-accurate local video annotation workbench in the built-in browser, read user frame/range/box annotations, inspect annotated keyframes, resolve items, or export review deliverables. Use when the user wants to annotate a video, review marked timestamps, apply edits from video annotations, or export Markdown/SRT/burned review video.
---

# Video Annotator

Use the `video-annotator` MCP tools together with Antigravity's built-in browser to run a human-in-the-loop video review workflow.

## Workflow

### 1. Open a video for human annotation (batch submit sync)
1. Call `open_video_annotator(video_path)` with the absolute local video path.
2. Immediately delegate opening the returned `url` (`http://127.0.0.1:<port>/?session=<id>`) to the `browser` subagent so the workbench appears in Antigravity's built-in browser pane and stays open for the user.
3. Start the batch-submit watcher as a background command (`WaitMsBeforeAsync: 500`, `IsDaemon: false`):
   ```bash
   python3 ~/.gemini/config/plugins/video-annotator/skills/video-annotator/../../scripts/watch_annotations.py "<video_path>" --timeout 3600
   ```
   (Resolve the plugin root via `realpath ~/.gemini/config/plugins/video-annotator/plugin.json` if needed.)
   - **Stdout & exit contract**: The script stays silent while the user adds/edits multiple annotations locally. When the user clicks **发送给 AI** (`POST /api/session/<sid>/submit`), it exits with code `0` and prints JSON with `"event": "submitted"` and `"annotations": [...]`. On timeout it exits with code `2` and `"event": "timeout"`. Only trigger review handling when `exit_code == 0` and `event == "submitted"`.
4. Never pre-populate unsolicited draft annotations.
- **Done when**: the browser subagent confirms the page and video metadata loaded cleanly and the submit watcher is armed.

### 2. Inspect annotations and act on them
When the submit watcher returns `event == "submitted"` (or the user asks to review/fix marked moments):
1. Call `list_annotations(video_path, status="open")` to fetch structured timestamps, exact frames, optional end ranges, and normalized bounding boxes (`x, y, w, h`).
2. Call `extract_annotation_frames(video_path, status="open")` to render exact PNG frames with red bounding boxes drawn on marked regions.
3. Visually inspect every extracted PNG with `read_file` before proposing or applying edits so spatial references match the frame.
4. Apply the requested edits (e.g. Remotion/FFmpeg code fixes) or produce the requested review summary, then call `update_annotation_status(video_path, annotation_id, status="resolved", resolution_note=...)` for each completed item.
- **Done when**: every open annotation is inspected, acted on, and updated with its resolution status.

### 3. Export deliverables
Call `export_annotations(video_path, format=...)` with:
- `markdown` — structured timecode/frame/box table (`<stem>_annotations.md`)
- `srt` — timeline subtitle track (`<stem>_annotations.srt`)
- `burned_mp4` — review video with red bounding boxes burned in at marked intervals plus matching `.srt` (`<stem>_annotated.mp4`)

## Fallback (when MCP server is not yet loaded)
If `video-annotator` MCP tools are not loaded in the current session, resolve the plugin repository root safely (works for both symlinked and copied installs) and start the local workbench directly:
```bash
REPO="$(python3 -c 'from pathlib import Path; print(Path("~/.gemini/config/plugins/video-annotator/plugin.json").expanduser().resolve().parent)')"
python3 "$REPO/server/web.py" "<video_path>" --port 8766
```
Then open the printed `http://127.0.0.1:8766/?session=<id>` URL in the built-in browser, and read annotations from `<video_stem>.annotations.json`.
