# Video Annotator Sidecar Rules

`Video Annotator` is a user-driven right-pane Sidecar (`Plugins > Video Annotator`, `sidecar://video-annotator/workbench/`):

- Users open `Plugins > Video Annotator` directly in the right pane and select any local video inside the workbench without needing to ask the AI for a link first.
- When the user sends video annotations (via `🗨️ Comment` chips attached from the Sidecar or **发送给 AI**), always call `list_annotations(video_path, status="open")` and `extract_annotation_frames(video_path, status="open")`, visually inspect every extracted keyframe PNG with `read_file`, apply the requested changes, and mark completed items `resolved` via `update_annotation_status`.
- If the user explicitly asks you to open a video in Video Annotator, call `open_video_annotator(video_path)` and include `[Video Annotator](sidecar://video-annotator/workbench/)` in your reply (never open `http://127.0.0.1` URLs in a browser tab unless asked).
