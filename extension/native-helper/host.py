"""Extenxia voice helper: a Chrome Native Messaging host.

Chrome starts this script when the extension calls it. It downloads the Kokoro model files and
starts or stops the local speech server (tts_server.py). Messages are JSON, each prefixed with a
4-byte native-endian length. Nothing else may be written to stdout.
"""

import hashlib
import json
import os
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import Request, urlopen

VERSION = 1
ROOT = Path(os.environ.get("EXTENXIA_HOME") or Path(__file__).resolve().parents[1])
MODEL_DIR = ROOT / "models" / "kokoro"
STATE_FILE = ROOT / "server.json"
LOG_FILE = ROOT / "server.log"
SERVER_SCRIPT = Path(__file__).resolve().with_name("tts_server.py")
RELEASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1"
ASSETS = (
    ("kokoro-v1.0.int8.onnx", 114119327, "ae315a79b623f244700e4afb9246c46a26066782e049ba174bf3ba433970ee9c"),
    ("voices-v1.0.bin", 28214398, "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d"),
)
START_TIMEOUT_S = 30


def read_message(stream):
    header = stream.read(4)
    if len(header) < 4:
        return None
    (length,) = struct.unpack("@I", header)
    return json.loads(stream.read(length).decode("utf-8"))


def write_message(stream, message):
    data = json.dumps(message).encode("utf-8")
    stream.write(struct.pack("@I", len(data)))
    stream.write(data)
    stream.flush()


def models_present():
    return all((MODEL_DIR / name).is_file() and (MODEL_DIR / name).stat().st_size == size for name, size, _ in ASSETS)


def download_models(progress, base_url=RELEASE, assets=ASSETS):
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    for name, size, sha256 in assets:
        target = MODEL_DIR / name
        if target.is_file() and target.stat().st_size == size:
            progress({"file": name, "loaded": size, "total": size})
            continue
        partial = target.with_suffix(target.suffix + ".part")
        digest = hashlib.sha256()
        loaded = 0
        last_report = 0.0
        try:
            request = Request(f"{base_url}/{name}", headers={"User-Agent": f"Extenxia-Voice-Helper/{VERSION}"})
            with urlopen(request, timeout=60) as response, partial.open("wb") as output:
                while chunk := response.read(1024 * 1024):
                    output.write(chunk)
                    digest.update(chunk)
                    loaded += len(chunk)
                    if time.monotonic() - last_report > 0.25:
                        last_report = time.monotonic()
                        progress({"file": name, "loaded": loaded, "total": size})
            if digest.hexdigest() != sha256:
                raise RuntimeError(f"{name} failed its integrity check; try the download again")
            partial.replace(target)
            progress({"file": name, "loaded": size, "total": size})
        except (URLError, OSError) as error:
            raise RuntimeError(f"Could not download {name}: {error}") from error
        finally:
            partial.unlink(missing_ok=True)


def read_state():
    try:
        return json.loads(STATE_FILE.read_text())
    except (OSError, ValueError):
        return None


def server_request(state, path, method="GET", timeout=2.0):
    request = Request(
        f"http://127.0.0.1:{state['port']}{path}",
        method=method,
        headers={"X-Extenxia-Token": state["token"]},
        data=b"{}" if method == "POST" else None,
    )
    with urlopen(request, timeout=timeout) as response:
        return json.loads(response.read() or b"{}")


def running_state():
    state = read_state()
    if not state:
        return None
    try:
        server_request(state, "/api/health")
        return state
    except (URLError, OSError, ValueError, KeyError):
        return None


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def spawn_server(port, token):
    env = {**os.environ, "EXTENXIA_TOKEN": token}
    args = [sys.executable, "-u", str(SERVER_SCRIPT), "--port", str(port), "--models", str(MODEL_DIR)]
    # The server must outlive this host process (Chrome ends it after replying) and must not
    # inherit stdout, which carries Native Messaging frames.
    with LOG_FILE.open("ab") as log:
        common = {"stdin": subprocess.DEVNULL, "stdout": log, "stderr": log, "env": env, "close_fds": True}
        if os.name == "nt":
            flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
            try:
                return subprocess.Popen(args, creationflags=flags | subprocess.CREATE_BREAKAWAY_FROM_JOB, **common)
            except OSError:
                return subprocess.Popen(args, creationflags=flags, **common)
        return subprocess.Popen(args, start_new_session=True, **common)


def start_server():
    state = running_state()
    if state:
        return state
    if not models_present():
        raise RuntimeError('The voice model is not downloaded yet. Click "Download voice model" in Extenxia options.')
    state = {"port": free_port(), "token": secrets.token_urlsafe(24)}
    process = spawn_server(state["port"], state["token"])
    state["pid"] = process.pid
    deadline = time.monotonic() + START_TIMEOUT_S
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"The voice server exited during start-up; see {LOG_FILE}")
        try:
            server_request(state, "/api/health", timeout=1.0)
            STATE_FILE.write_text(json.dumps(state))
            return state
        except (URLError, OSError, ValueError):
            time.sleep(0.25)
    process.kill()
    raise RuntimeError(f"The voice server did not start within {START_TIMEOUT_S} seconds; see {LOG_FILE}")


def stop_server():
    state = running_state()
    if state:
        try:
            server_request(state, "/api/shutdown", method="POST")
        except (URLError, OSError, ValueError):
            pass
    STATE_FILE.unlink(missing_ok=True)


def handle(message, send):
    command = message.get("cmd")
    if command == "status":
        state = running_state()
        return {"ok": True, "version": VERSION, "models": models_present(), "running": bool(state), "home": str(ROOT)}
    if command == "download":
        download_models(lambda p: send({"type": "progress", **p}))
        return {"ok": True, "models": True}
    if command == "start":
        state = start_server()
        return {"ok": True, "url": f"http://127.0.0.1:{state['port']}", "token": state["token"]}
    if command == "stop":
        stop_server()
        return {"ok": True}
    if command == "remove-models":
        stop_server()
        shutil.rmtree(MODEL_DIR, ignore_errors=True)
        return {"ok": True, "models": False}
    return {"ok": False, "error": f"Unknown command: {command}"}


def main():
    stdin, stdout = sys.stdin.buffer, sys.stdout.buffer
    sys.stdout = sys.stderr  # stray prints must not corrupt the message stream
    send = lambda message: write_message(stdout, message)  # noqa: E731
    while (message := read_message(stdin)) is not None:
        try:
            reply = handle(message, send)
        except Exception as error:  # report every failure to the extension instead of exiting
            reply = {"ok": False, "error": str(error)}
        send({"type": "result", **reply})


if __name__ == "__main__":
    main()
