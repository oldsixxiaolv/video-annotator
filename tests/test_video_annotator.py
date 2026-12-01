"""End-to-end unit and integration tests for the Video Annotator plugin."""

from __future__ import annotations

import http.client
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.exporter import export_annotations, extract_annotation_frames, render_markdown, render_srt
from core.probe import parse_fps, probe_video
from core.store import AnnotationStore
from mcp_server.server import VideoAnnotatorMCP
from scripts.watch_annotations import watch_next_submit
from server.web import WorkbenchManager


def _make_sample_mp4(path: Path) -> None:
    """Generate a tiny 2-second 30fps test MP4 using ffmpeg."""
    cmd = [
        "ffmpeg",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=30:duration=2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"Failed to create sample mp4: {proc.stderr}")


class VideoAnnotatorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        cls.tmp_dir = Path(cls._tmp.name)
        cls.sample_video = cls.tmp_dir / "sample_clip.mp4"
        _make_sample_mp4(cls.sample_video)

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmp.cleanup()

    def setUp(self) -> None:
        ann_file = self.sample_video.with_name(f"{self.sample_video.stem}.annotations.json")
        if ann_file.exists():
            ann_file.unlink()

    def test_parse_fps(self) -> None:
        self.assertEqual(parse_fps("60/1"), 60.0)
        self.assertAlmostEqual(parse_fps("30000/1001"), 29.97003, places=4)
        self.assertEqual(parse_fps("0/0"), 30.0)
        self.assertEqual(parse_fps(None), 30.0)

    def test_probe_video(self) -> None:
        meta = probe_video(self.sample_video)
        self.assertEqual(meta.width, 320)
        self.assertEqual(meta.height, 180)
        self.assertAlmostEqual(meta.fps, 30.0, places=1)
        self.assertGreaterEqual(meta.duration, 1.9)
        self.assertEqual(meta.name, "sample_clip.mp4")

    def test_store_crud_and_status(self) -> None:
        store = AnnotationStore(self.sample_video, fps=30.0)
        # New video starts completely empty (no unsolicited pre-annotations).
        self.assertEqual(store.list(), [])

        doc = store.replace_all(
            [
                {
                    "id": "a2",
                    "time": 1.5,
                    "end_time": 1.9,
                    "tag": "节奏转场",
                    "text": "后半段切快一点",
                    "box": {"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.4},
                },
                {
                    "id": "a1",
                    "time": 0.5,
                    "tag": "字幕遮挡",
                    "text": "字幕压到底部",
                    "box": {"x": -0.2, "y": 0.8, "w": 1.5, "h": 0.5},
                },
            ]
        )
        self.assertEqual([a["id"] for a in doc["annotations"]], ["a1", "a2"])
        self.assertEqual(doc["annotations"][0]["frame"], 15)
        # Box coordinates clamped safely inside [0, 1]
        self.assertEqual(doc["annotations"][0]["box"], {"x": 0.0, "y": 0.8, "w": 1.0, "h": 0.2})
        self.assertEqual(doc["annotations"][1]["end_frame"], 57)

        updated = store.update_status("a1", "resolved", "Moved caption up 40px")
        self.assertEqual(updated["status"], "resolved")
        self.assertEqual(updated["resolution_note"], "Moved caption up 40px")
        self.assertEqual(len(store.list(status="open")), 1)
        self.assertEqual(len(store.list(status="resolved")), 1)

    def test_exporter_markdown_srt_frames_and_mp4(self) -> None:
        meta = probe_video(self.sample_video)
        store = AnnotationStore(self.sample_video, fps=meta.fps)
        doc = store.replace_all(
            [
                {
                    "id": "ann-frame",
                    "time": 0.5,
                    "end_time": 1.2,
                    "tag": "画面瑕疵",
                    "text": "左上角红框测试",
                    "box": {"x": 0.1, "y": 0.1, "w": 0.4, "h": 0.4},
                }
            ]
        )
        items = doc["annotations"]
        md = render_markdown(meta, items)
        self.assertIn("左上角红框测试", md)
        self.assertIn("00:00.500 → 00:01.200", md)

        srt = render_srt(meta, items)
        self.assertIn("00:00:00,500 --> 00:00:01,200", srt)

        frames_dir = self.tmp_dir / "extracted_frames"
        frames = extract_annotation_frames(meta, items, output_dir=frames_dir)
        self.assertEqual(len(frames), 1)
        img = Path(frames[0]["image_path"])
        self.assertTrue(img.exists() and img.stat().st_size > 100)

        out_mp4 = self.tmp_dir / "review_out.mp4"
        res = export_annotations(meta, items, "burned_mp4", out_mp4)
        self.assertTrue(Path(res["output_path"]).exists())
        self.assertTrue(Path(res["sidecar_srt"]).exists())

    def test_http_workbench_security_range_and_api(self) -> None:
        mgr = WorkbenchManager(port=0)
        try:
            opened = mgr.open_video(self.sample_video)
            sid = opened["session_id"]
            port = mgr.ensure_started()
            self.assertEqual(opened["existing_annotation_count"], 0)

            # 1. DNS rebinding protection: reject non-localhost Host header
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", "/api/health", headers={"Host": "evil.example.com"})
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 400)
            conn.close()

            # 2. Unknown session rejected (strict whitelist)
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", "/api/session/deadbeef1234/video")
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 404)
            conn.close()

            # 3. HTTP Range 206 Partial Content video streaming
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", f"/api/session/{sid}/video", headers={"Range": "bytes=0-1023"})
            resp = conn.getresponse()
            chunk = resp.read()
            self.assertEqual(resp.status, 206)
            self.assertEqual(len(chunk), 1024)
            self.assertTrue(resp.getheader("Content-Range", "").startswith("bytes 0-1023/"))
            conn.close()

            # 4. PUT and GET annotations round-trip + explicit POST /submit
            payload = json.dumps(
                {"annotations": [{"id": "http-1", "time": 1.0, "text": "改个词"}]}
            ).encode("utf-8")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request(
                "PUT",
                f"/api/session/{sid}/annotations",
                body=payload,
                headers={"Content-Type": "application/json"},
            )
            resp = conn.getresponse()
            body = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 200)
            self.assertEqual(body["count"], 1)
            conn.close()

            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("POST", f"/api/session/{sid}/submit", body=b"{}", headers={"Content-Type": "application/json"})
            resp = conn.getresponse()
            sub = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 200)
            self.assertTrue(sub["ok"])
            self.assertEqual(sub["submit"]["open_count"], 1)
            conn.close()
        finally:
            mgr.shutdown()

    def test_mcp_stdio_ndjson_and_content_length(self) -> None:
        server_py = str(REPO_ROOT / "mcp_server" / "server.py")

        # Subprocess test with NDJSON framing
        proc = subprocess.Popen(
            [sys.executable, server_py],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        assert proc.stdin and proc.stdout
        try:
            def send_ndjson(obj: dict) -> dict:
                proc.stdin.write((json.dumps(obj) + "\n").encode("utf-8"))
                proc.stdin.flush()
                line = proc.stdout.readline()
                return json.loads(line.decode("utf-8"))

            init = send_ndjson({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
            self.assertEqual(init["result"]["serverInfo"]["name"], "video-annotator")

            tools_resp = send_ndjson({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
            tool_names = [t["name"] for t in tools_resp["result"]["tools"]]
            self.assertEqual(
                tool_names,
                [
                    "open_video_annotator",
                    "list_annotations",
                    "extract_annotation_frames",
                    "update_annotation_status",
                    "export_annotations",
                ],
            )

            open_resp = send_ndjson(
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "open_video_annotator",
                        "arguments": {"video_path": str(self.sample_video)},
                    },
                }
            )
            self.assertFalse(open_resp["result"]["isError"])
            opened = json.loads(open_resp["result"]["content"][0]["text"])
            self.assertIn("http://127.0.0.1:", opened["url"])
        finally:
            proc.stdin.close()
            proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()
            proc.wait(timeout=5)

        # In-process Content-Length framing check via MCP dispatcher
        mcp = VideoAnnotatorMCP(port=0)
        try:
            res = mcp.handle_request(
                {
                    "jsonrpc": "2.0",
                    "id": 10,
                    "method": "tools/call",
                    "params": {
                        "name": "list_annotations",
                        "arguments": {"video_path": str(self.sample_video)},
                    },
                }
            )
            assert res is not None
            parsed = json.loads(res["result"]["content"][0]["text"])
            self.assertEqual(parsed["count"], 0)
        finally:
            mcp.workbench.shutdown()

    def test_watch_annotations_wakes_only_on_explicit_submit(self) -> None:
        import threading
        import time

        store = AnnotationStore(self.sample_video, fps=30.0)
        result_holder: list[dict] = []

        def run_watcher() -> None:
            result_holder.append(watch_next_submit(self.sample_video, poll_interval=0.05, timeout=3.0))

        t = threading.Thread(target=run_watcher, daemon=True)
        t.start()
        time.sleep(0.1)

        # Adding multiple annotations quietly must NOT trigger the watcher yet
        store.replace_all(
            [
                {"id": "live-1", "time": 0.4, "text": "第一条"},
                {"id": "live-2", "time": 1.2, "text": "第二条"},
            ]
        )
        time.sleep(0.18)
        self.assertTrue(t.is_alive(), "Watcher should stay quiet until explicit submit")

        # Clicking 'Send to AI' triggers batch delivery
        store.mark_submitted()
        t.join(timeout=3.0)

        self.assertEqual(len(result_holder), 1)
        self.assertEqual(result_holder[0]["event"], "submitted")
        self.assertEqual(result_holder[0]["open_count"], 2)
        self.assertEqual([a["id"] for a in result_holder[0]["annotations"]], ["live-1", "live-2"])


if __name__ == "__main__":
    unittest.main()
