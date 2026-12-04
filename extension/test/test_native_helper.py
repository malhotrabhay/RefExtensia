"""Tests for the native voice helper. Run: python3 -m unittest discover -s extension/test -p 'test_*.py'"""

import hashlib
import json
import os
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

HELPER = Path(__file__).resolve().parents[1] / "native-helper"
sys.path.insert(0, str(HELPER))
import host  # noqa: E402
import tts_server  # noqa: E402


def serve(directory):
    handler = partial(SimpleHTTPRequestHandler, directory=directory)
    handler.log_message = lambda *args: None
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class HostProtocolTest(unittest.TestCase):
    def test_replies_to_each_framed_message_until_stdin_closes(self):
        with tempfile.TemporaryDirectory() as home:
            frames = b""
            for message in ({"cmd": "status"}, {"cmd": "nope"}):
                data = json.dumps(message).encode()
                frames += struct.pack("@I", len(data)) + data
            result = subprocess.run(
                [sys.executable, str(HELPER / "host.py")],
                input=frames, capture_output=True, env={**os.environ, "EXTENXIA_HOME": home}, timeout=30, check=True,
            )
            out, replies = result.stdout, []
            while out:
                (length,) = struct.unpack("@I", out[:4])
                replies.append(json.loads(out[4 : 4 + length]))
                out = out[4 + length :]
        self.assertEqual(len(replies), 2)
        self.assertEqual(replies[0]["type"], "result")
        self.assertTrue(replies[0]["ok"])
        self.assertFalse(replies[0]["models"])
        self.assertFalse(replies[0]["running"])
        self.assertEqual(replies[1], {"type": "result", "ok": False, "error": "Unknown command: nope"})


class DownloadTest(unittest.TestCase):
    def setUp(self):
        self.source = tempfile.TemporaryDirectory()
        self.home = tempfile.TemporaryDirectory()
        self.payload = os.urandom(3 * 1024 * 1024 + 5)
        Path(self.source.name, "model.onnx").write_bytes(self.payload)
        self.server = serve(self.source.name)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        patcher = mock.patch.object(host, "MODEL_DIR", Path(self.home.name) / "models")
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.source.cleanup()
        self.home.cleanup()

    def test_verified_download_reports_progress(self):
        events = []
        asset = ("model.onnx", len(self.payload), hashlib.sha256(self.payload).hexdigest())
        host.download_models(events.append, base_url=self.url, assets=(asset,))
        self.assertEqual((host.MODEL_DIR / "model.onnx").read_bytes(), self.payload)
        self.assertEqual(events[-1], {"file": "model.onnx", "loaded": len(self.payload), "total": len(self.payload)})

    def test_checksum_mismatch_keeps_nothing(self):
        asset = ("model.onnx", len(self.payload), "0" * 64)
        with self.assertRaisesRegex(RuntimeError, "integrity"):
            host.download_models(lambda _: None, base_url=self.url, assets=(asset,))
        self.assertEqual(list(host.MODEL_DIR.iterdir()), [])


class ServerAuthTest(unittest.TestCase):
    def setUp(self):
        tts = mock.Mock(engine=None)
        tts.wav.return_value = b"RIFF-audio"
        self.tts = tts
        handler = tts_server.make_handler("secret", tts, {"last_used": 0})
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def post(self, path, body, token=None):
        headers = {"Content-Type": "application/json", **({"X-Extenxia-Token": token} if token else {})}
        return urlopen(Request(self.base + path, data=json.dumps(body).encode(), headers=headers), timeout=5)

    def test_rejects_requests_without_the_token(self):
        for token in (None, "wrong"):
            with self.assertRaises(HTTPError) as caught:
                self.post("/api/tts", {"text": "hi"}, token)
            self.assertEqual(caught.exception.code, 403)
        self.tts.wav.assert_not_called()

    def test_synthesizes_with_clamped_speed_and_rejects_bad_voices(self):
        with self.post("/api/tts", {"text": "Hello", "voice": "af_nicole", "speed": 9}, "secret") as response:
            self.assertEqual(response.read(), b"RIFF-audio")
            self.assertEqual(response.headers["Content-Type"], "audio/wav")
        self.tts.wav.assert_called_once_with("Hello", "af_nicole", 1.5)
        with self.assertRaises(HTTPError) as caught:
            self.post("/api/tts", {"text": "Hello", "voice": "../../etc"}, "secret")
        self.assertEqual(caught.exception.code, 400)


if __name__ == "__main__":
    unittest.main()
