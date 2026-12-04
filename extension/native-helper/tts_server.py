"""Local Kokoro speech server started by the Extenxia voice helper.

Listens on 127.0.0.1 only and requires the X-Extenxia-Token header (passed in EXTENXIA_TOKEN), so
web pages cannot use it. Exits after a period without requests; the helper restarts it on demand.
"""

import argparse
import hmac
import io
import json
import os
import re
import sys
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MAX_BODY = 16 * 1024
VOICE = re.compile(r"^[a-z]{2}_[a-z]+$")


class Kokoro:
    def __init__(self, model_dir):
        self.model_dir = Path(model_dir)
        self.engine = None
        self.lock = threading.Lock()

    def load(self):
        with self.lock:
            if self.engine is None:
                from kokoro_onnx import Kokoro as Engine

                self.engine = Engine(str(self.model_dir / "kokoro-v1.0.int8.onnx"), str(self.model_dir / "voices-v1.0.bin"))
            return self.engine

    def wav(self, text, voice, speed):
        import numpy as np

        engine = self.load()
        with self.lock:
            audio, sample_rate = engine.create(text, voice=voice, speed=speed, lang="en-us")
        pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as output:
            output.setnchannels(1)
            output.setsampwidth(2)
            output.setframerate(sample_rate)
            output.writeframes(pcm)
        return buffer.getvalue()


def make_handler(token, tts, server_state):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

        def reply(self, status, body, content_type="application/json"):
            if isinstance(body, dict):
                body = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def authorized(self):
            server_state["last_used"] = time.monotonic()
            if hmac.compare_digest(self.headers.get("X-Extenxia-Token", ""), token):
                return True
            self.reply(403, {"detail": "Forbidden"})
            return False

        def do_GET(self):
            if not self.authorized():
                return
            if self.path == "/api/health":
                return self.reply(200, {"status": "ok", "ready": tts.engine is not None})
            self.reply(404, {"detail": "Not found"})

        def do_POST(self):
            if not self.authorized():
                return
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                return self.reply(413, {"detail": "Request too large"})
            try:
                payload = json.loads(self.rfile.read(length) or b"{}")
            except ValueError:
                return self.reply(400, {"detail": "Invalid JSON"})
            if self.path == "/api/shutdown":
                self.reply(200, {"status": "stopping"})
                return threading.Thread(target=self.server.shutdown, daemon=True).start()
            if self.path != "/api/tts":
                return self.reply(404, {"detail": "Not found"})
            text = str(payload.get("text", "")).strip()[:1200]
            voice = str(payload.get("voice", "af_nicole"))
            try:
                speed = min(max(float(payload.get("speed", 1.0)), 0.5), 1.5)
            except (TypeError, ValueError):
                speed = 1.0
            if not text or not VOICE.match(voice):
                return self.reply(400, {"detail": "Invalid text or voice"})
            try:
                audio = tts.wav(text, voice, speed)
            except Exception as error:  # surface model errors to the extension, which falls back
                return self.reply(503, {"detail": f"Speech synthesis failed: {error}"})
            self.reply(200, audio, "audio/wav")

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--models", required=True)
    parser.add_argument("--idle-minutes", type=float, default=30)
    args = parser.parse_args()
    token = os.environ.get("EXTENXIA_TOKEN")
    if not token:
        sys.exit("EXTENXIA_TOKEN is required")

    tts = Kokoro(args.models)
    state = {"last_used": time.monotonic()}
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(token, tts, state))
    server.daemon_threads = True

    def warm_up_and_watch():
        try:
            tts.load()
        except Exception as error:
            sys.stderr.write(f"Could not load Kokoro: {error}\n")
        while time.monotonic() - state["last_used"] < args.idle_minutes * 60:
            time.sleep(10)
        server.shutdown()

    threading.Thread(target=warm_up_and_watch, daemon=True).start()
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
