# Video Annotator Sidecar Rules

- Right-pane Sidecar (`Plugins > Video Annotator`, `sidecar://video-annotator/workbench/`): users open it directly and pick local videos; follow the `video-annotator` skill.
- On attached `🗨️ Comment` chips or **发送给 AI**: call `list_annotations(video_path, status="open")` + `extract_annotation_frames(video_path, status="open")`, inspect every PNG with `read_file`, apply edits, and mark done via `update_annotation_status(..., status="resolved")`.
- If asked to open a video in Video Annotator: call `open_video_annotator(video_path)` and reply with `[Video Annotator](sidecar://video-annotator/workbench/)` (never open `http://127.0.0.1` in a browser tab).
