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
        from core.probe import parse_fps_with_flag

        self.assertEqual(parse_fps("60/1"), 60.0)
        self.assertAlmostEqual(parse_fps("30000/1001"), 29.97003, places=4)
        self.assertEqual(parse_fps("0/0"), 30.0)
        self.assertEqual(parse_fps(None), 30.0)
        self.assertEqual(parse_fps_with_flag("0/0"), (30.0, True))
        self.assertEqual(parse_fps_with_flag("1000/1"), (30.0, True))
        self.assertEqual(parse_fps_with_flag("60/1"), (60.0, False))

    def test_probe_video(self) -> None:
        meta = probe_video(self.sample_video)
        self.assertEqual(meta.width, 320)
        self.assertEqual(meta.height, 180)
        self.assertAlmostEqual(meta.fps, 30.0, places=1)
        self.assertFalse(meta.fps_estimated)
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

        # External path overwrite AND in-place source video overwrite are rejected
        outside_path = self.tmp_dir.parent / "escape.md"
        with self.assertRaises(ValueError):
            export_annotations(meta, items, "markdown", outside_path)
        with self.assertRaises(ValueError):
            export_annotations(meta, items, "burned_mp4", self.sample_video)
        with self.assertRaises(ValueError):
            export_annotations(meta, items, "markdown", self.sample_video)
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

            # 5. Content-Length framed request with Content-Type first + chunked pipe writes works cleanly
            cl_req = json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {}}).encode("utf-8")
            framed_hdr = (
                f"Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: {len(cl_req)}\r\n\r\n"
            ).encode("utf-8")
            half = max(1, len(cl_req) // 2)
            proc.stdin.write(framed_hdr + cl_req[:half])
            proc.stdin.flush()
            time.sleep(0.025)
            proc.stdin.write(cl_req[half:])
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

    @unittest.skipIf(os.name == "nt", "POSIX symlink installer script")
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

            # Verify all v0.4.0 required directories/files are symlinked (including sidecars & hooks.json)
            plugin_dir = plugin_mcp.parent
            for required_item in (
                "plugin.json",
                "logo.svg",
                "README.md",
                "hooks.json",
                "skills",
                "rules",
                "sidecars",
                "scripts",
                "core",
                "server",
                "web",
                "mcp_server",
                "assets",
            ):
                target = plugin_dir / required_item
                self.assertTrue(target.is_symlink(), f"Expected symlink for {required_item}")
                self.assertTrue(target.exists(), f"Broken symlink for {required_item}")

            # Replace marker with a real user directory -> installer refuses to clobber it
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

        # Negative or NaN interval rejected by CLI parser
        for bad_interval in ("-1", "nan", "inf"):
            proc3 = subprocess.run(
                [sys.executable, watcher_py, str(self.sample_video), "--interval", bad_interval],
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

        # Clicking "发送给 AI" (/api/session-submit with conv_id) must pre-record fingerprint
        # so the next user message in conv-1 does NOT double-inject via PreInvocation hook!
        run_b(
            ["put-annotations"],
            {
                "sid": sid,
                "conversation_id": "conv-1",
                "annotations": [
                    {
                        "id": "ann-test-3",
                        "time": 0.8,
                        "frame": 24,
                        "arrow": {"x1": 0.15, "y1": 0.25, "x2": 0.65, "y2": 0.75},
                        "text": "箭头指向这里",
                        "status": "open",
                    }
                ],
            },
        )
        sub_with_conv = run_b(["submit", sid, "conv-1"])
        self.assertTrue(sub_with_conv["ok"])
        self.assertEqual(
            run_hook({"conversationId": "conv-1", "lastUserInput": "收到没"}),
            {},
            "Expected zero duplicate injection after submit recorded fingerprint for conv-1",
        )

        # Verify resolve-all -> Reopen lifecycle re-injects reopened annotation cleanly!
        run_b(
            ["put-annotations"],
            {
                "sid": sid,
                "conversation_id": "conv-1",
                "annotations": [
                    {
                        "id": "ann-test-3",
                        "time": 0.8,
                        "frame": 24,
                        "arrow": {"x1": 0.15, "y1": 0.25, "x2": 0.65, "y2": 0.75},
                        "text": "箭头指向这里",
                        "status": "resolved",
                    }
                ],
            },
        )
        # Zero open annotations -> hook returns {} and clears stale fingerprint
        self.assertEqual(run_hook({"conversationId": "conv-1", "lastUserInput": "检查一下"}), {})
        # User clicks Reopen (status -> open, identical text/frame/arrow) -> hook MUST re-inject!
        run_b(
            ["put-annotations"],
            {
                "sid": sid,
                "conversation_id": "conv-1",
                "annotations": [
                    {
                        "id": "ann-test-3",
                        "time": 0.8,
                        "frame": 24,
                        "arrow": {"x1": 0.15, "y1": 0.25, "x2": 0.65, "y2": 0.75},
                        "text": "箭头指向这里",
                        "status": "open",
                    }
                ],
            },
        )
        h_reopen = run_hook({"conversationId": "conv-1", "lastUserInput": "还没改对，重看一下"})
        self.assertIn("injectSteps", h_reopen)
        self.assertIn("箭头指向这里", h_reopen["injectSteps"][0]["systemMessage"]["systemMessage"])

        # Symlink inside workspace pointing outside must be skipped in browse-dir/discover and rejected in open
        if os.name != "nt":
            sym_video = self.tmp_dir / "sneaky_link.mp4"
            if sym_video.exists() or sym_video.is_symlink():
                sym_video.unlink()
            sym_video.symlink_to("/etc/hosts")
            try:
                b_sym = run_b(["browse-dir"], {"dir": str(self.tmp_dir), "workspaceUris": [str(self.tmp_dir)]})
                self.assertFalse(any(v["name"] == "sneaky_link.mp4" for v in b_sym["videos"]))
                d_sym = run_b(["discover"], {"workspaceUris": [str(self.tmp_dir)]})
                self.assertFalse(any(v["name"] == "sneaky_link.mp4" for v in d_sym["videos"]))
                o_sym = run_b(["open"], {"video_path": str(sym_video), "conversation_id": "conv-1"})
                self.assertIn("error", o_sym)
            finally:
                sym_video.unlink()
        exp_srt = run_b(["render-export", sid, "srt"])
        self.assertTrue(exp_srt["ok"])
        self.assertIn("箭头指向这里", exp_srt["content"])

        exp_burned = run_b(["render-export", sid, "burned_mp4"])
        self.assertTrue(exp_burned["ok"])
        self.assertTrue(Path(exp_burned["output_path"]).is_file())
        self.assertTrue(Path(exp_burned["sidecar_srt"]).is_file())

        wf_silent = run_b(["waveform", sid])
        self.assertFalse(wf_silent["has_audio"])

        # browse-dir must block bare HOME, filesystem root, and hidden dot-directories
        for forbidden_dir in [str(Path.home()), "/", str(Path.home() / ".ssh")]:
            denied = run_b(["browse-dir"], {"dir": forbidden_dir, "workspaceUris": [str(self.tmp_dir)]})
            self.assertIn("error", denied)
            self.assertIn(denied["status"], (403, 404))

        # browse-dir inside explicit workspaceUri succeeds and stops parent_dir at root boundary
        allowed_res = run_b(["browse-dir"], {"dir": str(self.tmp_dir), "workspaceUris": [str(self.tmp_dir)]})
        self.assertNotIn("error", allowed_res)
        self.assertIsNone(allowed_res["parent_dir"])
        self.assertTrue(any(v["name"] == self.sample_video.name for v in allowed_res["videos"]))

    def test_random_session_tokens_arrows_waveform_and_v040_ui(self) -> None:
        import hashlib
        from core.registry import SharedSessionRegistry
        from core.store import normalize_arrow
        from core.waveform import extract_waveform_peaks

        # 1. Session tokens are random 128-bit hex (not predictable sha256) and deduplicate per path
        reg_a = SharedSessionRegistry(Path(self.tmp_dir) / "reg_a" / "sessions.json")
        reg_b = SharedSessionRegistry(Path(self.tmp_dir) / "reg_b" / "sessions.json")
        e1 = reg_a.register_video(self.sample_video)
        e2 = reg_a.register_video(self.sample_video)
        e3 = reg_b.register_video(self.sample_video)
        predictable = hashlib.sha256(f"video-annotator:v1:{self.sample_video.resolve()}".encode("utf-8")).hexdigest()[:32]
        self.assertEqual(len(e1["session_id"]), 32)
        self.assertEqual(e1["session_id"], e2["session_id"])
        self.assertNotEqual(e1["session_id"], e3["session_id"])
        self.assertNotEqual(e1["session_id"], predictable)

        # 2. Arrow validation + FFmpeg arrow frame extraction + burned MP4
        self.assertIsNone(normalize_arrow({"x1": 0.5, "y1": 0.5, "x2": 0.5005, "y2": 0.5005}))
        norm_ar = normalize_arrow({"x1": -0.2, "y1": 0.1, "x2": 1.3, "y2": 0.9})
        self.assertEqual(norm_ar, {"x1": 0.0, "y1": 0.1, "x2": 1.0, "y2": 0.9})

        meta = probe_video(self.sample_video)
        store = AnnotationStore(self.sample_video, fps=meta.fps)
        doc = store.replace_all(
            [
                {
                    "id": "ann-arrow-1",
                    "time": 0.6,
                    "text": "把这个图标移到箭头终点",
                    "box": {"x": 0.1, "y": 0.1, "w": 0.25, "h": 0.25},
                    "arrow": {"x1": 0.22, "y1": 0.22, "x2": 0.78, "y2": 0.68},
                }
            ]
        )
        items = doc["annotations"]
        md = render_markdown(meta, items)
        self.assertIn("Arrow(0.22,0.22 → 0.78,0.68)", md)

        frames_out = self.tmp_dir / "arrow_frames"
        extracted = extract_annotation_frames(meta, items, output_dir=frames_out)
        self.assertEqual(len(extracted), 1)
        self.assertEqual(extracted[0]["arrow"], {"x1": 0.22, "y1": 0.22, "x2": 0.78, "y2": 0.68})
        self.assertTrue(Path(extracted[0]["image_path"]).stat().st_size > 100)

        burned = export_annotations(meta, items, "burned_mp4", self.tmp_dir / "arrow_burned.mp4")
        self.assertTrue(Path(burned["output_path"]).is_file())

        # 3. Audio waveform peak extraction + disk cache on MP4 with synthesized 440Hz tone
        voiced_mp4 = self.tmp_dir / "voiced_clip.mp4"
        proc = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=160x90:rate=24:duration=1.5",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=1.5",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
                str(voiced_mp4),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        wf_cache = self.tmp_dir / "wf_cache"
        wf1 = extract_waveform_peaks(voiced_mp4, num_bars=80, cache_dir=wf_cache)
        self.assertTrue(wf1["has_audio"])
        self.assertEqual(len(wf1["peaks"]), 80)
        self.assertGreater(max(wf1["peaks"]), 0.5)
        self.assertEqual(len(list(wf_cache.glob("wf_*.json"))), 1)
        wf2 = extract_waveform_peaks(voiced_mp4, num_bars=80, cache_dir=wf_cache)
        self.assertEqual(wf1, wf2)

        # 4. UI & Sidecar v0.4.x static invariants (no hardcoded Unix PATH in sidecar.json, zero-pin sync, A/B compare, Refresh, Esc, i18n)
        sidecar_cfg = json.loads((REPO_ROOT / "sidecars" / "workbench" / "sidecar.json").read_text(encoding="utf-8"))
        self.assertNotIn("env", sidecar_cfg)
        main_mjs = (REPO_ROOT / "sidecars" / "workbench" / "main.mjs").read_text(encoding="utf-8")
        self.assertIn("validateLocalRequest", main_mjs)
        self.assertIn("readAnnotationsFast", main_mjs)
        self.assertIn("discoverVideosFast", main_mjs)
        self.assertIn("readSyncStateFast", main_mjs)
        self.assertIn("MAX_VIDEO_RANGE_CHUNK", main_mjs)
        self.assertNotIn("__VA_SIDECAR_TOKEN__", main_mjs)
        html = (REPO_ROOT / "web" / "index.html").read_text(encoding="utf-8")
        self.assertIn("comparePlayer", html)
        self.assertIn("waveformCanvas", html)
        self.assertIn("btnToolArrow", html)
        self.assertIn("reopenReply", html)
        self.assertIn("btnRefresh", html)
        self.assertIn("recoverWorkbench", html)
        self.assertIn("handleEscapeAction", html)
        self.assertIn("syncHeaderTitleDisplay", html)
        self.assertIn("/api/sync-state", html)
        self.assertNotIn("new EventSource(", html)
        self.assertIn("btnLangToggle", html)
        # Ensure picker never uses innerHTML to interpolate untrusted file/directory names
        self.assertNotIn("pickerList.innerHTML", html)
        self.assertIn("appendPickerRow", html)

        # 5. Timecode & SRT rollover precision (including 3599.9996s -> 01:00:00,000 and >1h formatting)
        from core.exporter import format_srt_time, format_timecode

        self.assertEqual(format_srt_time(3599.9996), "01:00:00,000")
        self.assertEqual(format_timecode(3599.9996), "01:00:00.000")
        self.assertEqual(format_timecode(59.9996), "01:00.000")
        self.assertEqual(format_timecode(3723.45), "01:02:03.450")

    def test_round2_rotation_eof_frame_odd_dims_filter_file_and_node_launcher(self) -> None:
        import shutil
        from core.probe import VideoMetadata

        # 1. Forward/backward tolerant VideoMetadata.from_dict
        compat = VideoMetadata.from_dict({"path": "/tmp/v.mp4", "name": "v.mp4", "future_unknown_field": True})
        self.assertEqual(compat.name, "v.mp4")
        self.assertFalse(compat.fps_estimated)

        # 2. Portrait rotated video (coded 320x180 + display_rotation 90 -> display 180x320) + exact EOF frame extract
        rot_mov = self.tmp_dir / "portrait_rotated.mov"
        p_rot = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-display_rotation",
                "90",
                "-i",
                str(self.sample_video),
                "-c",
                "copy",
                str(rot_mov),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if p_rot.returncode == 0 and rot_mov.is_file():
            rmeta = probe_video(rot_mov)
            self.assertEqual((rmeta.width, rmeta.height), (180, 320))
            eof_frames = extract_annotation_frames(
                rmeta,
                [
                    {
                        "id": "eof-1",
                        "time": rmeta.duration + 0.2,
                        "frame": rmeta.total_frames,
                        "text": "最后一帧暂停批注",
                        "box": {"x": 0.6, "y": 0.7, "w": 0.35, "h": 0.25},
                    }
                ],
                output_dir=self.tmp_dir / "eof_frames",
            )
            self.assertEqual(len(eof_frames), 1)
            eof_png = Path(eof_frames[0]["image_path"])
            self.assertTrue(eof_png.is_file() and eof_png.stat().st_size > 100)
            png_meta = probe_video(eof_png)
            self.assertEqual((png_meta.width, png_meta.height), (180, 320))

        # 3. Odd-dimension video (161x91) + large multi-arrow filter script (no ARG_MAX / libx264 odd-dim error)
        odd_mkv = self.tmp_dir / "odd_dims.mkv"
        p_odd = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=navy:size=161x91:rate=24:duration=1,format=rgb24",
                "-c:v",
                "ffv1",
                str(odd_mkv),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(p_odd.returncode, 0, p_odd.stderr)
        odd_meta = probe_video(odd_mkv)
        self.assertEqual((odd_meta.width, odd_meta.height), (161, 91))
        many_arrows = [
            {
                "id": f"arr-{i}",
                "time": 0.1,
                "frame": 2,
                "text": f"arrow {i}",
                "box": {"x": 0.05, "y": 0.05, "w": 0.3, "h": 0.3},
                "arrow": {"x1": 0.1, "y1": 0.1, "x2": 0.85, "y2": 0.8},
            }
            for i in range(12)
        ]
        odd_out = export_annotations(odd_meta, many_arrows, "burned_mp4", self.tmp_dir / "odd_burned.mp4")
        burned_meta = probe_video(odd_out["output_path"])
        self.assertEqual((burned_meta.width, burned_meta.height), (162, 92))

        # 4. Cross-platform Node launcher (scripts/run_python.mjs) executes hook cleanly with UTF-8
        if shutil.which("node"):
            launcher = str(REPO_ROOT / "scripts" / "run_python.mjs")
            hook_res = subprocess.run(
                ["node", launcher, "./scripts/pre_invocation_hook.py"],
                input=json.dumps({"conversationId": ""}),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=True,
            )
            self.assertEqual(json.loads(hook_res.stdout), {})

    def test_round3_compare_isolation_microsecond_stamp_and_ui_invariants(self) -> None:
        import shutil
        from core.registry import SharedSessionRegistry

        # 1. Opening Video B with for_compare=True must NOT clobber Video A's conversation binding or latest_session_id
        video_b = self.tmp_dir / "sample_v2_compare.mp4"
        shutil.copyfile(self.sample_video, video_b)
        data_dir = self.tmp_dir / "r3_plugin_data"
        bridge = str(REPO_ROOT / "scripts" / "sidecar_bridge.py")
        env = {**os.environ, "PLUGIN_DATA": str(data_dir)}

        def run_bridge(args: list[str], payload: dict | None = None) -> dict:
            res = subprocess.run(
                [sys.executable, bridge, *args],
                input=json.dumps(payload or {}),
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=env,
                check=True,
            )
            return json.loads(res.stdout)

        opened_a = run_bridge(
            ["open"],
            {"video_path": str(self.sample_video), "conversation_id": "conv-r3", "for_compare": False},
        )
        sid_a = opened_a["session_id"]
        opened_b = run_bridge(
            ["open"],
            {"video_path": str(video_b), "conversation_id": "conv-r3", "for_compare": True},
        )
        sid_b = opened_b["session_id"]
        self.assertNotEqual(sid_a, sid_b)

        reg = SharedSessionRegistry(data_dir / "sessions.json")
        self.assertEqual(reg.get_conversation_session("conv-r3")["session_id"], sid_a)
        listed = reg.list_sessions(conversation_id="conv-r3")
        self.assertEqual(listed["conversation_session_id"], sid_a)
        self.assertEqual(listed["latest_session_id"], sid_a)
        self.assertIsNotNone(reg.get_session(sid_b))

        # 2. Sub-second updates produce distinct microsecond updated_at timestamps
        meta = probe_video(self.sample_video)
        store = AnnotationStore(self.sample_video, fps=meta.fps)
        doc0 = store.replace_all(
            [{"id": "r3-fast-1", "time": 0.4, "frame": 12, "text": "rapid resolve check", "status": "open"}]
        )
        updated_item = store.update_status("r3-fast-1", status="resolved", resolution_note="fixed in 10ms")
        self.assertEqual(updated_item["status"], "resolved")
        doc1 = store.load_document()
        self.assertIn(".", doc0["updated_at"])
        self.assertNotEqual(doc0["updated_at"], doc1["updated_at"])

        # 3. Frontend Round 3 + v0.4.1 shortcut, recovery & repo-wide version parity invariants
        plugin_ver = json.loads((REPO_ROOT / "plugin.json").read_text(encoding="utf-8"))["version"]
        from mcp_server.server import SERVER_VERSION

        self.assertEqual(plugin_ver, SERVER_VERSION)
        readme_txt = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        design_txt = (REPO_ROOT / "docs" / "DESIGN.md").read_text(encoding="utf-8")
        self.assertIn(f"v{plugin_ver}", readme_txt)
        self.assertIn(f"video-annotator-v{plugin_ver}.zip", readme_txt)
        self.assertIn(f"v{plugin_ver}", design_txt)

        html = (REPO_ROOT / "web" / "index.html").read_text(encoding="utf-8")
        self.assertIn(f"version: '{plugin_ver}'", html)
        for token in (
            "fitVideoFrame",
            "forCompare",
            "reopenOnSubmit",
            "computeDocStamp",
            "visibilitychange",
            "downloadBlobFile",
            "syncDeferred",
            "setSpanInPoint",
            "setSpanOutPoint",
            "clearSpanRange",
            "jumpAnnotationRelative",
            "toggleComparePeek",
            "toggleShortcutsModal",
            "singleKeyShortcutsEnabled",
        ):
            self.assertIn(token, html)
        self.assertNotIn("window.location.href =", html)


if __name__ == "__main__":
    unittest.main()
