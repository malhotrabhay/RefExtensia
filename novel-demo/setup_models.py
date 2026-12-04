"""Download optional CPU model assets on explicit request."""

import argparse
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent
MODEL_DIR = ROOT / "models"
MODEL_ASSETS = {
    "background": (
        "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-anime.onnx",
        MODEL_DIR / "rembg" / "isnet-anime.onnx",
    ),
    "face-landmarker": (
        "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
        MODEL_DIR / "face_landmarker.task",
    ),
    "kokoro": (
        "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/kokoro-v1.0.int8.onnx",
        MODEL_DIR / "kokoro" / "kokoro-v1.0.int8.onnx",
    ),
    "kokoro-voices": (
        "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/voices-v1.0.bin",
        MODEL_DIR / "kokoro" / "voices-v1.0.bin",
    ),
}


def download(url: str, destination: Path) -> None:
    if destination.is_file() and destination.stat().st_size:
        print(f"Already present: {destination.relative_to(ROOT)}")
        return

    destination.parent.mkdir(parents=True, exist_ok=True)
    partial = destination.with_suffix(destination.suffix + ".part")
    request = Request(url, headers={"User-Agent": "Yume-Local-Visual-Novel/1.0"})
    try:
        with urlopen(request, timeout=60) as response, partial.open("wb") as output:
            if response.headers.get_content_type() == "text/html":
                raise RuntimeError(f"Download URL returned HTML instead of a model: {url}")
            shutil.copyfileobj(response, output, length=1024 * 1024)
        if not partial.is_file() or partial.stat().st_size == 0:
            raise RuntimeError(f"Downloaded model is empty: {url}")
        partial.replace(destination)
        print(f"Downloaded: {destination.relative_to(ROOT)}")
    except (HTTPError, URLError, TimeoutError, OSError, RuntimeError) as error:
        partial.unlink(missing_ok=True)
        raise RuntimeError(f"Could not download {url}: {error}") from error


def pull_ollama(model: str) -> None:
    try:
        result = subprocess.run(
            ["ollama", "pull", model],
            cwd=ROOT,
            check=False,
        )
    except FileNotFoundError as error:
        raise RuntimeError(
            "Ollama was not found. Install Ollama first, or omit --ollama-model."
        ) from error
    if result.returncode:
        raise RuntimeError(f"`ollama pull {model}` failed with exit code {result.returncode}.")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--models",
        choices=("all",),
        help="download isnet-anime, MediaPipe Face Landmarker, and quantized Kokoro assets",
    )
    parser.add_argument(
        "--ollama-model",
        help="pull an Ollama model separately, for example qwen2.5:3b (large download)",
    )
    args = parser.parse_args()

    if not args.models and not args.ollama_model:
        parser.print_help()
        print("\nNo model downloads were started. Use --models all to fetch optional assets.")
        return 0

    if args.models == "all":
        print("Downloading CPU model assets. This does not download LivePortrait.")
        for url, destination in MODEL_ASSETS.values():
            download(url, destination)
    if args.ollama_model:
        pull_ollama(args.ollama_model)
    print("\nRequested model setup finished.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeError as error:
        print(f"Model setup failed: {error}", file=sys.stderr)
        raise SystemExit(1) from error
