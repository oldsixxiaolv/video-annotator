#!/usr/bin/env python3
"""Zero-dependency stdio MCP server for the Antigravity Video Annotator plugin."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

# Ensure repo root is importable when invoked as a standalone script.
REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.exporter import export_annotations, extract_annotation_frames
from core.probe import probe_video
from core.store import AnnotationStore
from server.web import WorkbenchManager

SERVER_NAME = "video-annotator"
SERVER_VERSION = "0.1.0"
PROTOCOL_VERSION = "2024-11-05"

TOOLS: list[dict[str, Any]] = [
    {
        "name": "open_video_annotator",
        "description": (
            "Probe a local video with ffprobe, register it in the local frame-accurate "
            "Video Annotator workbench, and return the localhost URL to open in Antigravity's browser."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {
                    "type": "string",
                    "description": "Absolute path to a local video file (.mp4, .mov, .webm, etc.).",
                }
            },
            "required": ["video_path"],
            "additionalProperties": False,
        },
    },
    {
        "name": "list_annotations",
        "description": (
            "Read structured frame-accurate annotations saved for a local video. "
            "Optionally filter by status ('open' or 'resolved')."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {
                    "type": "string",
                    "description": "Absolute path to the annotated local video file.",
                },
                "status": {
                    "type": "string",
                    "enum": ["open", "resolved"],
                    "description": "Optional status filter.",
                },
            },
            "required": ["video_path"],
            "additionalProperties": False,
        },
    },
    {
        "name": "extract_annotation_frames",
        "description": (
            "Extract exact keyframe PNGs (with red bounding boxes drawn when present) for "
            "the video's annotations so the agent can visually inspect each marked region via read_file."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {
                    "type": "string",
                    "description": "Absolute path to the local video file.",
                },
                "annotation_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional subset of annotation IDs to extract; omit to extract all open annotations (or all if status='all').",
                },
                "status": {
                    "type": "string",
                    "enum": ["open", "resolved", "all"],
                    "description": "Which annotations to extract when annotation_ids is omitted (default: 'open').",
                },
                "output_dir": {
                    "type": "string",
                    "description": "Optional directory path to save extracted PNG frames.",
                },
            },
            "required": ["video_path"],
            "additionalProperties": False,
        },
    },
    {
        "name": "update_annotation_status",
        "description": (
            "Mark a specific video annotation as 'resolved' or 'open' and optionally attach a resolution note."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {
                    "type": "string",
                    "description": "Absolute path to the local video file.",
                },
                "annotation_id": {
                    "type": "string",
                    "description": "ID of the annotation to update.",
                },
                "status": {
                    "type": "string",
                    "enum": ["open", "resolved"],
                    "description": "New annotation status.",
                },
                "resolution_note": {
                    "type": "string",
                    "description": "Optional note summarizing what was fixed or decided.",
                },
            },
            "required": ["video_path", "annotation_id", "status"],
            "additionalProperties": False,
        },
    },
    {
        "name": "export_annotations",
        "description": (
            "Export a video's annotations to 'markdown', 'srt', or 'burned_mp4' (review MP4 with red boxes + matching SRT)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {
                    "type": "string",
                    "description": "Absolute path to the local video file.",
                },
                "format": {
                    "type": "string",
                    "enum": ["markdown", "srt", "burned_mp4"],
                    "description": "Target export format.",
                },
                "output_path": {
                    "type": "string",
                    "description": "Optional explicit output file path.",
                },
            },
            "required": ["video_path", "format"],
            "additionalProperties": False,
        },
    },
]


class VideoAnnotatorMCP:
    """Stateless-tool + shared-workbench MCP request dispatcher."""

    def __init__(self, port: int = 0) -> None:
        self.workbench = WorkbenchManager(port=port)

    def handle_request(self, req: dict[str, Any]) -> dict[str, Any] | None:
        method = req.get("method")
        req_id = req.get("id")
        params = req.get("params") or {}

        # Notifications have no id and expect no response.
        if req_id is None:
            return None

        if method == "initialize":
            client_proto = params.get("protocolVersion") or PROTOCOL_VERSION
            return self._ok(
                req_id,
                {
                    "protocolVersion": client_proto,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                },
            )

        if method == "ping":
            return self._ok(req_id, {})

        if method == "tools/list":
            return self._ok(req_id, {"tools": TOOLS})

        if method == "tools/call":
            name = params.get("name")
            arguments = params.get("arguments") or {}
            try:
                result = self._call_tool(str(name), arguments)
                return self._ok(
                    req_id,
                    {
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps(result, ensure_ascii=False, indent=2),
                            }
                        ],
                        "isError": False,
                    },
                )
            except Exception as exc:
                return self._ok(
                    req_id,
                    {
                        "content": [{"type": "text", "text": f"Error: {exc}"}],
                        "isError": True,
                    },
                )

        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }

    def _call_tool(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        if name == "open_video_annotator":
            video_path = args.get("video_path")
            if not video_path:
                raise ValueError("video_path is required")
            return self.workbench.open_video(video_path)

        if name == "list_annotations":
            video_path = args.get("video_path")
            if not video_path:
                raise ValueError("video_path is required")
            meta = probe_video(video_path)
            store = AnnotationStore(video_path, fps=meta.fps)
            status = args.get("status")
            items = store.list(status=status)
            return {
                "video": meta.to_dict(),
                "annotations_path": str(store.path),
                "count": len(items),
                "annotations": items,
            }

        if name == "extract_annotation_frames":
            video_path = args.get("video_path")
            if not video_path:
                raise ValueError("video_path is required")
            meta = probe_video(video_path)
            store = AnnotationStore(video_path, fps=meta.fps)
            ids = args.get("annotation_ids")
            status = args.get("status", "open")
            if ids:
                items = store.list()
            elif status == "all":
                items = store.list()
            else:
                items = store.list(status=status)
            out_dir = Path(args["output_dir"]).expanduser().resolve() if args.get("output_dir") else None
            frames = extract_annotation_frames(meta, items, output_dir=out_dir, annotation_ids=ids)
            return {
                "video": meta.name,
                "extracted_count": len(frames),
                "frames": frames,
            }

        if name == "update_annotation_status":
            video_path = args.get("video_path")
            ann_id = args.get("annotation_id")
            status = args.get("status")
            note = args.get("resolution_note", "")
            if not video_path or not ann_id or not status:
                raise ValueError("video_path, annotation_id, and status are required")
            meta = probe_video(video_path)
            store = AnnotationStore(video_path, fps=meta.fps)
            updated = store.update_status(str(ann_id), str(status), str(note))
            return {
                "ok": True,
                "annotations_path": str(store.path),
                "annotation": updated,
            }

        if name == "export_annotations":
            video_path = args.get("video_path")
            fmt = args.get("format")
            if not video_path or not fmt:
                raise ValueError("video_path and format are required")
            meta = probe_video(video_path)
            store = AnnotationStore(video_path, fps=meta.fps)
            return export_annotations(meta, store.list(), str(fmt), args.get("output_path"))

        raise ValueError(f"Unknown tool: {name}")

    def _ok(self, req_id: Any, result: dict[str, Any]) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _read_message(stdin: Any) -> tuple[dict[str, Any] | None, bool]:
    """Read one MCP JSON-RPC message; supports both NDJSON and Content-Length framing."""
    while True:
        line = stdin.readline()
        if not line:
            return None, True
        stripped = line.strip()
        if not stripped:
            continue
        lower = stripped.lower()
        if lower.startswith(b"content-length:"):
            length = int(stripped.split(b":", 1)[1].strip())
            # Consume remaining headers until empty line
            while True:
                hdr = stdin.readline()
                if not hdr or hdr in (b"\r\n", b"\n"):
                    break
            body = stdin.read(length)
            if not body:
                return None, False
            return json.loads(body.decode("utf-8")), False
        return json.loads(stripped.decode("utf-8")), True


def _write_message(stdout: Any, msg: dict[str, Any], use_ndjson: bool) -> None:
    payload = json.dumps(msg, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if use_ndjson:
        stdout.write(payload + b"\n")
    else:
        header = f"Content-Length: {len(payload)}\r\n\r\n".encode("utf-8")
        stdout.write(header + payload)
    stdout.flush()


def main() -> None:
    raw_in = os.fdopen(sys.stdin.fileno(), "rb", buffering=0)
    raw_out = os.fdopen(sys.stdout.fileno(), "wb", buffering=0)
    port = int(os.environ.get("VIDEO_ANNOTATOR_PORT", "0"))
    server = VideoAnnotatorMCP(port=port)
    try:
        while True:
            try:
                msg, use_ndjson = _read_message(raw_in)
            except Exception:
                break
            if msg is None:
                break
            resp = server.handle_request(msg)
            if resp is not None:
                _write_message(raw_out, resp, use_ndjson)
    finally:
        server.workbench.shutdown()


if __name__ == "__main__":
    main()
