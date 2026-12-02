"""End-to-end unit and integration tests for the Video Annotator plugin."""

from __future__ import annotations

import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.exporter import (
    clamp_box_pixels,
    export_annotations,
    extract_annotation_frames,
    render_markdown,
    render_srt,
)
from core.probe import parse_fps, probe_video
from core.store import AnnotationStore, CorruptAnnotationsError
from mcp_server.server import VideoAnnotatorMCP
from scripts.watch_annotations import watch_next_submit
from server.web import WorkbenchManager, build_content_disposition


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
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", check=False)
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

    def test_store_crud_validation_corrupt_and_locking(self) -> None:
        store = AnnotationStore(self.sample_video, fps=30.0)
        self.assertEqual(store.list(), [])

        doc = store.replace_all(
            [
                {
                    "id": "a2",
                    "time": 1.5,
                    "end_time": 1.9,
                    "text": "后半段切快一点",
                    "box": {"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.4},
                },
                {
                    "id": "a1",
                    "time": 0.5,
                    "text": "字幕压到底部",
                    "box": {"x": -0.2, "y": 0.8, "w": 1.5, "h": 0.5},
                },
            ]
        )
        self.assertEqual([a["id"] for a in doc["annotations"]], ["a1", "a2"])
        self.assertEqual(doc["annotations"][0]["frame"], 15)
        self.assertEqual(doc["annotations"][0]["box"], {"x": 0.0, "y": 0.8, "w": 1.0, "h": 0.2})
        self.assertEqual(doc["annotations"][1]["end_frame"], 57)

        # Bad numeric fields raise ValueError
        with self.assertRaises(ValueError):
            store.replace_all([{"id": "bad", "time": "not-a-number", "text": "oops"}])
        with self.assertRaises(ValueError):
            store.replace_all([{"id": "bad2", "time": 1.0, "end_time": 2.0, "end_frame": "abc", "text": "oops"}])

        # Concurrent multi-thread status updates + mark_submitted do not corrupt JSON
        errors: list[Exception] = []

        def worker_status() -> None:
            try:
                for _ in range(10):
                    store.update_status("a1", "resolved", "fixed")
                    store.update_status("a1", "open", "")
            except Exception as exc:
                errors.append(exc)

        def worker_submit() -> None:
            try:
                for _ in range(10):
                    store.mark_submitted("batch")
            except Exception as exc:
                errors.append(exc)

        t1 = threading.Thread(target=worker_status)
        t2 = threading.Thread(target=worker_submit)
        t1.start()
        t2.start()
        t1.join(timeout=10)
        t2.join(timeout=10)
        self.assertEqual(errors, [])
        loaded = store.load_document()
        self.assertEqual(len(loaded["annotations"]), 2)
        self.assertIsNotNone(loaded["last_submit"])

        # Corrupt JSON raises CorruptAnnotationsError and leaves file untouched
        corrupt_content = "{not valid json"
        store.path.write_text(corrupt_content, encoding="utf-8")
        with self.assertRaises(CorruptAnnotationsError):
            store.load_document()
        self.assertEqual(store.path.read_text(encoding="utf-8"), corrupt_content)

    def test_exporter_clamp_srt_confinement_frames_and_mp4(self) -> None:
        # Box clamping guarantees x+w <= width and y+h <= height even at extreme edges
        x, y, w, h, thickness = clamp_box_pixels({"x": 0.999, "y": 0.999, "w": 0.5, "h": 0.5}, 320, 180)
        self.assertLessEqual(x + w, 320)
        self.assertLessEqual(y + h, 180)
        self.assertGreaterEqual(w, 2)
        self.assertGreaterEqual(h, 2)
        self.assertGreaterEqual(thickness, 1)

        meta = probe_video(self.sample_video)
        store = AnnotationStore(self.sample_video, fps=meta.fps)
        doc = store.replace_all(
            [
                {
                    "id": "ann-frame",
                    "time": 0.5,
                    "end_time": 1.2,
                    "text": "第一行\n\n第二行测试",
                    "box": {"x": 0.95, "y": 0.95, "w": 0.4, "h": 0.4},
                }
            ]
        )
        items = doc["annotations"]
        md = render_markdown(meta, items)
        self.assertIn("00:00.500 → 00:01.200", md)

        # Multi-line comment collapsed into a single SRT cue line
        srt = render_srt(meta, items)
        self.assertIn("00:00:00,500 --> 00:00:01,200\n第一行 第二行测试\n", srt)

        # External path overwrite is rejected by default
        outside_path = self.tmp_dir.parent / "escape.md"
        with self.assertRaises(ValueError):
            export_annotations(meta, items, "markdown", outside_path)
        with self.assertRaises(ValueError):
            extract_annotation_frames(meta, items, output_dir=self.tmp_dir.parent / "escape_dir")

        frames_dir = self.tmp_dir / "extracted_frames"
        frames = extract_annotation_frames(meta, items, output_dir=frames_dir)
        self.assertEqual(len(frames), 1)
        img = Path(frames[0]["image_path"])
        self.assertTrue(img.exists() and img.stat().st_size > 100)

        out_mp4 = self.tmp_dir / "review_out.mp4"
        res = export_annotations(meta, items, "burned_mp4", out_mp4)
        self.assertTrue(Path(res["output_path"]).exists())
        self.assertTrue(Path(res["sidecar_srt"]).exists())

    def test_content_disposition_sanitization(self) -> None:
        header = build_content_disposition('PhysGate_B站宣传片\r\n"evil".md')
        self.assertNotIn("\r", header)
        self.assertNotIn("\n", header)
        self.assertIn("filename*=UTF-8''", header)

    def test_http_workbench_security_head_range_and_api(self) -> None:
        mgr = WorkbenchManager(port=0)
        try:
            opened = mgr.open_video(self.sample_video)
            sid = opened["session_id"]
            self.assertEqual(len(sid), 32)  # unguessable 128-bit hex token
            port = mgr.ensure_started()

            # 1. Host header DNS rebinding protection -> 400
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", "/api/health", headers={"Host": "evil.example.com"})
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 400)
            conn.close()

            # 2. Cross-site Sec-Fetch-Site and foreign Origin -> 403
            for bad_headers in [
                {"Sec-Fetch-Site": "cross-site"},
                {"Sec-Fetch-Site": "same-site"},
                {"Origin": "https://evil.example.com"},
            ]:
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request("POST", f"/api/session/{sid}/submit", body=b"{}", headers=bad_headers)
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 403, f"Expected 403 for {bad_headers}")
                conn.close()

            # 3. Unknown session rejected -> 404
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", f"/api/session/{'0'*32}/video")
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 404)
            conn.close()

            # 4. HEAD request mirrors video Range/Content-Length headers with empty body
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("HEAD", f"/api/session/{sid}/video")
            resp = conn.getresponse()
            body = resp.read()
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.getheader("Accept-Ranges"), "bytes")
            self.assertGreater(int(resp.getheader("Content-Length") or "0"), 0)
            self.assertEqual(body, b"")
            conn.close()

            # 5. HTTP Range 206 Partial Content video streaming (including sandboxed iframe Origin: null)
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request(
                "GET",
                f"/api/session/{sid}/video",
                headers={"Range": "bytes=0-1023", "Origin": "null", "Sec-Fetch-Site": "cross-site"},
            )
            resp = conn.getresponse()
            chunk = resp.read()
            self.assertEqual(resp.status, 206)
            self.assertEqual(len(chunk), 1024)
            self.assertEqual(resp.getheader("Access-Control-Allow-Origin"), "*")
            self.assertTrue(resp.getheader("Content-Range", "").startswith("bytes 0-1023/"))
            conn.close()

            # 6. Invalid annotation field returns HTTP 400 (not 500)
            bad_payload = json.dumps({"annotations": [{"id": "bad", "time": "oops", "text": "x"}]}).encode("utf-8")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request(
                "PUT",
                f"/api/session/{sid}/annotations",
                body=bad_payload,
                headers={"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{port}"},
            )
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 400)
            conn.close()

            # 7. Valid PUT + POST /submit with matching Origin
            payload = json.dumps({"annotations": [{"id": "http-1", "time": 1.0, "text": "改个词"}]}).encode("utf-8")
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request(
                "PUT",
                f"/api/session/{sid}/annotations",
                body=payload,
                headers={
                    "Content-Type": "application/json",
                    "Origin": f"http://127.0.0.1:{port}",
                    "Sec-Fetch-Site": "same-origin",
                },
            )
            resp = conn.getresponse()
            body_json = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 200)
            self.assertEqual(body_json["count"], 1)
            conn.close()

            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request(
                "POST",
                f"/api/session/{sid}/submit",
                body=b"{}",
                headers={"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{port}"},
            )
            resp = conn.getresponse()
            sub = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 200)
            self.assertEqual(sub["submit"]["open_count"], 1)
            conn.close()
        finally:
            mgr.shutdown()

    def test_mcp_stdio_resilience_ndjson_and_content_length(self) -> None:
        server_py = str(REPO_ROOT / "mcp_server" / "server.py")

        env = os.environ.copy()
        env["VIDEO_ANNOTATOR_DATA_DIR"] = str(Path(self.tmp_dir) / "plugin_data")
        proc = subprocess.Popen(
            [sys.executable, server_py],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        assert proc.stdin and proc.stdout
        try:
            def send_raw_line(raw: bytes) -> dict:
                proc.stdin.write(raw)
                proc.stdin.flush()
                return json.loads(proc.stdout.readline().decode("utf-8"))

            # 1. Malformed JSON returns -32700 and keeps the server alive
            err1 = send_raw_line(b"{bad json\n")
            self.assertEqual(err1["error"]["code"], -32700)

            # 2. Non-object JSON returns -32600 and keeps the server alive
            err2 = send_raw_line(b"[1, 2, 3]\n")
            self.assertEqual(err2["error"]["code"], -32600)

            # 3. Arbitrary protocolVersion rejected with -32602
            err3 = send_raw_line(
                (json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "9999-99-99"}}) + "\n").encode("utf-8")
            )
            self.assertEqual(err3["error"]["code"], -32602)

            # 4. Valid initialize (2025-11-25) + tools/list + open_video_annotator still work after bad frames
            init = send_raw_line(
                (json.dumps({"jsonrpc": "2.0", "id": 2, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}}) + "\n").encode("utf-8")
            )
            self.assertEqual(init["result"]["protocolVersion"], "2025-11-25")
            self.assertEqual(init["result"]["serverInfo"]["name"], "video-annotator")

            # 5. Content-Length framed request works in the same process
            cl_req = json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {}}).encode("utf-8")
            proc.stdin.write(f"Content-Length: {len(cl_req)}\r\n\r\n".encode("utf-8") + cl_req)
            proc.stdin.flush()
            hdr = proc.stdout.readline().decode("utf-8")
            self.assertTrue(hdr.lower().startswith("content-length:"))
            length = int(hdr.split(":", 1)[1].strip())
            _blank = proc.stdout.readline()
            cl_resp = json.loads(proc.stdout.read(length).decode("utf-8"))
            tool_names = [t["name"] for t in cl_resp["result"]["tools"]]
            self.assertEqual(
                tool_names,
                [
                    "open_video_annotator",
                    "list_annotations",
                    "save_annotations",
                    "extract_annotation_frames",
                    "update_annotation_status",
                    "export_annotations",
                ],
            )
            open_tool = next(t for t in cl_resp["result"]["tools"] if t["name"] == "open_video_annotator")
            # open_video_annotator must NOT declare an MCP App aux_pane entrypoint that collides with Sidecar
            self.assertNotIn("_meta", open_tool)

            # 6. open_video_annotator returns structuredContent + resolved watcher_script + video_stream_url
            open_resp = send_raw_line(
                (
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": 4,
                            "method": "tools/call",
                            "params": {
                                "name": "open_video_annotator",
                                "arguments": {"video_path": str(self.sample_video)},
                            },
                        }
                    )
                    + "\n"
                ).encode("utf-8")
            )
            self.assertFalse(open_resp["result"]["isError"])
            opened = open_resp["result"]["structuredContent"]
            self.assertTrue(Path(opened["watcher_script"]).is_file())
            self.assertIn("/api/session/", opened["video_stream_url"])

            # 7. SEP-1865 MCP App resources/list and resources/read
            res_list = send_raw_line(
                (json.dumps({"jsonrpc": "2.0", "id": 5, "method": "resources/list", "params": {}}) + "\n").encode("utf-8")
            )
            resources = res_list["result"]["resources"]
            self.assertEqual(len(resources), 1)
            self.assertEqual(resources[0]["uri"], "ui://video-annotator/workbench.html")
            self.assertEqual(resources[0]["mimeType"], "text/html;profile=mcp-app")

            res_read = send_raw_line(
                (
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": 6,
                            "method": "resources/read",
                            "params": {"uri": "ui://video-annotator/workbench.html"},
                        }
                    )
                    + "\n"
                ).encode("utf-8")
            )
            content_item = res_read["result"]["contents"][0]
            self.assertEqual(content_item["mimeType"], "text/html;profile=mcp-app")
            self.assertIn("ui/update-model-context", content_item["text"])
            self.assertIn("ui/message", content_item["text"])
            self.assertIn(opened["base_url"], content_item["_meta"]["ui"]["csp"]["resourceDomains"])
            self.assertEqual(
                content_item["_meta"]["com.google.antigravity/ui"]["entrypoints"][0]["type"],
                "aux_pane",
            )

            # 8. App-visibility save_annotations tool persists atomically
            save_resp = send_raw_line(
                (
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": 7,
                            "method": "tools/call",
                            "params": {
                                "name": "save_annotations",
                                "arguments": {
                                    "video_path": str(self.sample_video),
                                    "annotations": [{"id": "app-1", "time": 0.5, "text": "来自 MCP App 的批注"}],
                                },
                            },
                        }
                    )
                    + "\n"
                ).encode("utf-8")
            )
            self.assertFalse(save_resp["result"]["isError"])
            self.assertEqual(save_resp["result"]["structuredContent"]["count"], 1)
        finally:
            proc.stdin.close()
            proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()
            proc.wait(timeout=5)

    def test_installer_does_not_touch_global_mcp_or_clobber_real_dir(self) -> None:
        with tempfile.TemporaryDirectory() as fake_home:
            env = dict(os.environ, HOME=fake_home)
            global_mcp = Path(fake_home) / ".gemini" / "config" / "mcp_config.json"
            global_mcp.parent.mkdir(parents=True, exist_ok=True)
            sentinel = '{"mcpServers": {"keep": {"command": "echo"}}}\n'
            global_mcp.write_text(sentinel, encoding="utf-8")

            # Clean install succeeds, creates absolute plugin mcp_config.json, leaves global untouched
            proc = subprocess.run(
                ["bash", str(REPO_ROOT / "scripts" / "install_local.sh")],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(global_mcp.read_text(encoding="utf-8"), sentinel)
            plugin_mcp = Path(fake_home) / ".gemini" / "config" / "plugins" / "video-annotator" / "mcp_config.json"
            cfg = json.loads(plugin_mcp.read_text(encoding="utf-8"))
            self.assertTrue(Path(cfg["mcpServers"]["video-annotator"]["args"][0]).is_absolute())

            # Replace marker with a real user directory -> installer refuses to clobber it
            plugin_dir = plugin_mcp.parent
            (plugin_dir / ".installed-by-video-annotator").unlink()
            proc2 = subprocess.run(
                ["bash", str(REPO_ROOT / "scripts" / "install_local.sh")],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(proc2.returncode, 0)

    def test_watch_annotations_wakes_only_on_explicit_submit(self) -> None:
        store = AnnotationStore(self.sample_video, fps=30.0)
        result_holder: list[dict] = []

        def run_watcher() -> None:
            result_holder.append(watch_next_submit(self.sample_video, poll_interval=0.05, timeout=3.0))

        t = threading.Thread(target=run_watcher, daemon=True)
        t.start()
        time.sleep(0.1)

        store.replace_all(
            [
                {"id": "live-1", "time": 0.4, "text": "第一条"},
                {"id": "live-2", "time": 1.2, "text": "第二条"},
            ]
        )
        time.sleep(0.18)
        self.assertTrue(t.is_alive(), "Watcher should stay quiet until explicit submit")

        store.mark_submitted()
        t.join(timeout=3.0)

        self.assertEqual(len(result_holder), 1)
        self.assertEqual(result_holder[0]["event"], "submitted")
        self.assertEqual(result_holder[0]["open_count"], 2)
        self.assertEqual([a["id"] for a in result_holder[0]["annotations"]], ["live-1", "live-2"])

    def test_watch_annotations_cli_timeout_corrupt_and_bad_args(self) -> None:
        watcher_py = str(REPO_ROOT / "scripts" / "watch_annotations.py")
        ann_path = self.sample_video.with_name(f"{self.sample_video.stem}.annotations.json")

        # Non-list annotations and corrupt JSON do not crash watcher; timeout exits with code 2
        ann_path.write_text('{"annotations": "not-a-list"}', encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, watcher_py, str(self.sample_video), "--interval", "0.02", "--timeout", "0.06"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 2)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["event"], "timeout")

        ann_path.write_text("{corrupt json", encoding="utf-8")
        proc2 = subprocess.run(
            [sys.executable, watcher_py, str(self.sample_video), "--interval", "0.02", "--timeout", "0.06"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc2.returncode, 2)

        # Negative interval rejected by CLI parser
        proc3 = subprocess.run(
            [sys.executable, watcher_py, str(self.sample_video), "--interval", "-1"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(proc3.returncode, 0)

    def test_mcp_app_ui_silent_when_zero_open_comments(self) -> None:
        html = (REPO_ROOT / "web" / "index.html").read_text(encoding="utf-8")
        self.assertIn("let mcpContextPublished = false;", html)
        self.assertIn("if (!mcpContextPublished) return;", html)
        self.assertIn("await mcpRequest('ui/update-model-context', { content: [] }, 5000);", html)
        self.assertIn("💬 ${openList.length} Comment", html)

    def test_sidecar_registry_per_window_isolation_and_comment_chip_hooks(self) -> None:
        from core.registry import SharedSessionRegistry

        reg_file = Path(self.tmp_dir) / "plugin_data" / "sessions.json"
        reg = SharedSessionRegistry(reg_file)
        entry = reg.register_video(self.sample_video, conversation_id="conv-window-a")
        self.assertEqual(reg.list_sessions("conv-window-a")["conversation_session_id"], entry["session_id"])
        # Brand-new window/conversation must NOT inherit conv-window-a's video so the picker opens cleanly
        self.assertIsNone(reg.list_sessions("conv-window-b")["conversation_session_id"])

        sidecar_cfg = json.loads((REPO_ROOT / "sidecars" / "workbench" / "sidecar.json").read_text(encoding="utf-8"))
        self.assertTrue(sidecar_cfg["has_web_ui"])
        self.assertEqual(sidecar_cfg["ui_config"]["views"][0]["entrypoint"], "SIDECAR_UI_ENTRYPOINT_AUX_PANE")

        html = (REPO_ROOT / "web" / "index.html").read_text(encoding="utf-8")
        self.assertIn("window.sidecar.ui.addArtifactComment(", html)
        self.assertIn("window.sidecar.agent.sendMessage(", html)
        self.assertIn("browseNativeFinder", html)

        # End-to-end test of every sidecar_bridge.py subcommand
        bridge_py = str(REPO_ROOT / "scripts" / "sidecar_bridge.py")
        env = os.environ.copy()
        env["VIDEO_ANNOTATOR_DATA_DIR"] = str(Path(self.tmp_dir) / "bridge_data")

        def run_b(args: list[str], stdin_obj: dict | None = None) -> dict:
            p = subprocess.run(
                [sys.executable, bridge_py, *args],
                input=json.dumps(stdin_obj) if stdin_obj is not None else None,
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            return json.loads(p.stdout)

        opened = run_b(["open"], {"video_path": str(self.sample_video), "conversation_id": "conv-1"})
        self.assertNotIn("error", opened)
        sid = opened["session_id"]

        meta = run_b(["meta", sid])
        self.assertEqual(meta["name"], self.sample_video.name)

        ann0 = run_b(["get-annotations", sid])
        self.assertEqual(ann0["annotations"], [])

        put_res = run_b(
            ["put-annotations"],
            {
                "sid": sid,
                "conversation_id": "conv-1",
                "annotations": [
                    {
                        "id": "ann-test-1",
                        "time": 0.2,
                        "frame": 2,
                        "box": {"x": 0.1, "y": 0.2, "w": 0.3, "h": 0.4},
                        "text": "桥接测试",
                        "status": "open",
                    }
                ],
            },
        )
        self.assertTrue(put_res["ok"])
        self.assertEqual(put_res["count"], 1)
        self.assertTrue(put_res["comment_sheet_uri"].startswith("file:///"))
        self.assertTrue(put_res["comment_sheet_uri"].endswith(".md"))
        anchor = put_res["comment_anchors"]["ann-test-1"]
        sheet_text = Path(put_res["comment_sheet_path"]).read_text(encoding="utf-8")
        self.assertIn(anchor, sheet_text)
        self.assertIn("桥接测试", sheet_text)

        ann1 = run_b(["get-annotations", sid])
        self.assertEqual(len(ann1["annotations"]), 1)
        self.assertEqual(ann1["annotations"][0]["text"], "桥接测试")

        sub_res = run_b(["submit", sid])
        self.assertTrue(sub_res["ok"])
        self.assertIn("submit_id", sub_res["last_submit"])

        exp_md = run_b(["render-export", sid, "markdown"])
        self.assertTrue(exp_md["ok"])
        self.assertIn("桥接测试", exp_md["content"])

        # Verify PreInvocation hook auto-injects open annotations once per change and deduplicates
        hook_py = str(REPO_ROOT / "scripts" / "pre_invocation_hook.py")
        hooks_cfg = json.loads((REPO_ROOT / "hooks.json").read_text(encoding="utf-8"))
        self.assertIn("PreInvocation", hooks_cfg["video-annotator-context"])

        def run_hook(stdin_obj: dict) -> dict:
            p = subprocess.run(
                [sys.executable, hook_py],
                input=json.dumps(stdin_obj),
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            return json.loads(p.stdout)

        # Unrelated conversation -> silent {}
        self.assertEqual(run_hook({"conversationId": "conv-other", "lastUserInput": "你好"}), {})

        # Bound conversation conv-1 -> injects 1 Comment badge + systemMessage on first user message
        h1 = run_hook({"conversationId": "conv-1", "lastUserInput": "帮我按批注改一下"})
        self.assertIn("injectSteps", h1)
        step_msg = h1["injectSteps"][0]["systemMessage"]
        self.assertIn("桥接测试", step_msg["systemMessage"])
        self.assertIn("1 Comment", step_msg["systemMessage"])

        # Repeated invocation with unchanged open annotations -> deduplicated {}
        self.assertEqual(run_hook({"conversationId": "conv-1", "lastUserInput": "继续"}), {})

        # Adding a 2nd annotation -> re-triggers with 2 Comments
        run_b(
            ["put-annotations"],
            {
                "sid": sid,
                "conversation_id": "conv-1",
                "annotations": [
                    {"id": "ann-test-1", "time": 0.2, "frame": 2, "text": "桥接测试", "status": "open"},
                    {"id": "ann-test-2", "time": 0.5, "frame": 15, "text": "第二处修改", "status": "open"},
                ],
            },
        )
        h2 = run_hook({"conversationId": "conv-1", "lastUserInput": "这两处一起改"})
        self.assertIn("2 Comments", h2["injectSteps"][0]["systemMessage"]["systemMessage"])
        self.assertIn("第二处修改", h2["injectSteps"][0]["systemMessage"]["systemMessage"])


if __name__ == "__main__":
    unittest.main()
