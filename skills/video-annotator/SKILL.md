---
name: video-annotator
description: Frame-accurate video review for Antigravity, Claude Code, Codex, Cursor, VS Code, and Windsurf (Remotion, Manim, Playwright recordings, Blender, FFmpeg). Inspect boxes and arrows, apply the requested edits, and hand the revision back for acceptance.
---

# Video Annotator

The same six MCP tools work in every host: `open_video_annotator`, `list_annotations`, `extract_annotation_frames`, `update_annotation_status`, `export_annotations`, and `inspect_video_qc`.

## Google Antigravity

The workbench is a global right-pane Sidecar: `Plugins > Video Annotator`, `sidecar://video-annotator/workbench/`.

- The user picks any local video in the pane (Recent Videos, Browse Folders, System Dialog, or a pasted path). They do not need to ask for a link first.
- Each saved note calls `window.sidecar.ui.addArtifactComment(...)` and drops a native `🗨️ Comment` chip into the chat input.
- Sending any chat message runs the `PreInvocation` hook, which injects open annotations for this conversation once per fingerprint. **发送给 AI / Send to AI** (`window.sidecar.agent.sendMessage`) submits them directly.
- Call `open_video_annotator(video_path)` only when the user asks to load or refresh a file, or when you rendered a new revision. Omit `video_path` to reopen the active session. Include `[Video Annotator](sidecar://video-annotator/workbench/)` so they can focus the pane. Never pre-populate unsolicited draft annotations.

## Claude Code, Claude Desktop, OpenAI Codex, and Cursor

There is no Antigravity Sidecar. The workbench runs on a local loopback URL (`http://127.0.0.1:<port>/?sid=...`).

### 1. Prefer the host's built-in browser first (Codex Desktop `iab` / Claude Desktop Preview)

When running inside **Codex Desktop (`Codex.app`)** with its built-in In-App Browser (`iab` / `@Browser` via `cua_repl`), or **Claude Desktop** with a built-in preview/browser pane, **do NOT pop an external Chrome/Safari window** — open the workbench directly inside the app's built-in browser pane:

1. **Start/reuse the local workbench silently** (`open_browser: false`):
   - **Via MCP (preferred)**: call `open_video_annotator(video_path, open_browser=false, wait_for_submit=false)` (never call a bare namespace like `mcp__video_annotator`).
   - **Via CLI fallback (if MCP tools are unavailable or deferred by a custom model/proxy)**:
     ```bash
     node <plugin_root>/bin/video-annotator.mjs open [video_path] --ensure
     ```
     (Add `--parent <v1>` when opening a newly rendered `v2`.) This prints JSON `{ ok, url, tab_already_open }`.
2. **Open in the built-in browser pane** (skip if `tab_already_open` is `true` — the existing built-in tab already hot-switched in place!):
   - In **Codex Desktop**:
     - If `cua_repl` is available: `await cua.createBrowserTab("iab", url, { visible: true });`
     - Otherwise (native deep link, works even without `cua_repl`): open the `codex_browser_url` returned by `open --ensure` (`open "codex://threads/$CODEX_THREAD_ID?browserUrl=..."`), or simply run `node <plugin_root>/bin/video-annotator.mjs open [video_path] --wait --host Codex` which automatically opens inside Codex Desktop's In-App Browser and binds `CODEX_THREAD_ID`.
   - In **Claude Desktop**: open `url` in the built-in browser/preview pane if available.
3. **1-click direct Send to Codex / Claude**:
   - **Live waiter (0-click auto-run)**: attach `open_video_annotator(video_path, open_browser=false, wait_for_submit=true)` or `node <plugin_root>/bin/video-annotator.mjs wait --host Codex` so the button lights up **● Send to Codex / Claude** and wakes the current turn immediately.
   - **Anytime Codex thread composer delivery**: even when no waiter is blocking, the workbench stays bound to `CODEX_THREAD_ID`; clicking **Send to Codex ▾** dispatches `codex://threads/<thread_id>?prompt=...` directly into the opening Codex thread's composer (Prefill or Auto-send).
   - **Anytime Claude / Cursor composer delivery**: clicking **Send to Claude ▾** or **Send to Cursor ▾** (with the same two-option menu: Prefill composer vs Send immediately) activates your active Claude Desktop / Claude Code terminal / Cursor IDE window and pastes (or pastes + presses Enter) directly into the conversation — plus `setup claude` registers the `UserPromptSubmit` hook (`scripts/pre_invocation_hook.mjs`) and `MCP_TOOL_TIMEOUT=3600000` in `~/.claude/settings.json`, and `setup cursor` wires `~/.cursor/mcp.json` + `~/.cursor/skills/video-annotator`.

### 2. Pure Terminal CLI Fallback (`codex` / `claude` CLI with no built-in browser)

- **Via MCP**: call `open_video_annotator(video_path)` (automatically opens the default browser and waits for 1-click **● Send to Codex / Claude**).
- **Via CLI fallback**: run `node <plugin_root>/bin/video-annotator.mjs open [video_path] --wait --host Codex` (or `--host Claude`).
- If MCP tools are unavailable for the remaining steps too, use `video-annotator list <video>`, `video-annotator extract <video> [--compare]`, `video-annotator qc <video>`, and `video-annotator status <video> <id> needs_review "<note>"`.

3. Immediately follow the inspect/edit/verify loop below when the submitted annotations arrive. Only pass `wait_for_submit: false` if you explicitly do not want to wait for user annotations.

## Inspect, edit, and hand back

When Comment chips, **Send to AI**, the PreInvocation / UserPromptSubmit injection, or a copied annotation block arrives:

1. Call `list_annotations(video_path, status="open")`. Read timestamps, integer frames, optional end ranges, normalized boxes (`box`), optional ghost destination boxes (`target_box` for exact move/resize), directional arrows (`arrow`), freehand `strokes`, eyedropper `color_sample`, and optional reference image paths (`ref_image`).
2. Call `extract_annotation_frames(video_path, status="open")`. This writes the exact PNG with boxes, green dashed target boxes (plus exact pixel `move_delta`), arrows, and freehand sketches, a 1:1 un-tinted `crop_path` for sub-screen boxes, a 4-frame `filmstrip_path` for `[time, end_time]` spans, and surfaces `reference_image_path` if the user pasted a reference image.
3. Visually inspect every `image_path`, `crop_path`, `filmstrip_path`, and `reference_image_path` before proposing or applying an edit.
4. Apply the requested edits and re-render, in place or to a new file such as `v2.mp4`.
5. Self-verify before handing back: call `extract_annotation_frames(video_path, compare_with_previous=true)` to inspect `diff_path` (`BEFORE | AFTER | 4x DIFF`), and run `inspect_video_qc(video_path)` to catch accidental black flashes, frozen frames, silence gaps, or clipping loudness before the user sees the render.
6. Mark the fixed notes in one atomic call: `update_annotation_status(video_path, updates=[{ annotation_id, status: "needs_review", resolution_note }])`. A single `annotation_id` + `status` is fine for one note.
7. If the render is a **new file**, call `open_video_annotator(video_path=v2, parent_video_path=v1)` so the workbench links the lineage and offers side-by-side acceptance. An in-place re-render hot-reloads against the pre-render snapshot; do not pass `parent_video_path` for that case.

Done when every open note has been inspected, acted on, and marked `needs_review`, with `parent_video_path` set when a new revision file was produced.

## Export

Call `export_annotations(video_path, format=...)` with:

- `markdown` — timecode / frame / box / arrow table (`<stem>_annotations.md`)
- `srt` — subtitle track (`<stem>_annotations.srt`)
- `edl` — DaVinci Resolve CMX 3600 timeline markers (`<stem>_markers.edl`)
- `fcpxml` — Final Cut Pro / Premiere Pro FCPXML 1.9 markers (`<stem>_markers.fcpxml`)
- `burned_mp4` — review video with boxes and arrows burned in, plus a matching `.srt` (`<stem>_annotated.mp4`)
