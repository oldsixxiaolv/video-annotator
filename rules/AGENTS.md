# Video Annotator Sidecar Rules

- Right-pane Sidecar (`Plugins > Video Annotator`, `sidecar://video-annotator/workbench/`): users open it directly and pick local videos; follow the `video-annotator` skill.
- On attached `🗨️ Comment` chips or **发送给 AI / Send to AI**: call `list_annotations(video_path, status="open")` + `extract_annotation_frames(video_path, status="open")`, inspect every PNG with `read_file`, apply edits, mark fixed items `update_annotation_status(..., status="needs_review", resolution_note=...)` for user verification, and if you render a new revision file `v2`, call `open_video_annotator(video_path=v2, parent_video_path=v1)`.
- If asked to open a video in Video Annotator: call `open_video_annotator(video_path)` and reply with `[Video Annotator](sidecar://video-annotator/workbench/)` (never open `http://127.0.0.1` in a browser tab).
- When the user explicitly asks to update Video Annotator: call `check_for_updates(force=true)` first, then `apply_update()`, and tell the user to reopen the panel to apply. Never auto-update merely because of an `[Update]` hook hint.
