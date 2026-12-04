"""Load and run each optional model once to confirm it works on this machine."""

import argparse
import io
import os
import sys
import time
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))


def sample_png() -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (256, 256), "plum").save(buffer, format="PNG")
    return buffer.getvalue()


def check_ollama() -> str:
    from backend.pipeline.llm_engine import reply_with_ollama

    reply = reply_with_ollama(
        name="Mika", personality="friendly", scenario="greeting",
        history=[], message="Say hello in one short sentence.",
    )
    return f"emotion={reply['emotion']!r} dialogue={reply['dialogue'][:60]!r}"


def check_background() -> str:
    from backend.pipeline.bg_remover import remove_anime_background

    with Image.open(io.BytesIO(remove_anime_background(sample_png()))) as result:
        return f"returned {result.mode} image {result.size}"


def check_face(image_path: str | None) -> str:
    from backend.pipeline import face_warp

    if image_path:
        points = face_warp.detect_face_landmarks(Path(image_path).read_bytes())
        return f"detected {len(points)} landmarks"
    from mediapipe.tasks import python
    from mediapipe.tasks.python import vision

    if not face_warp.FACE_MODEL.is_file():
        raise RuntimeError("models/face_landmarker.task is missing")
    vision.FaceLandmarker.create_from_options(vision.FaceLandmarkerOptions(
        base_options=python.BaseOptions(model_asset_path=str(face_warp.FACE_MODEL)),
    )).close()
    return "model loaded (pass --image <portrait> to test detection)"


def check_kokoro() -> str:
    from backend.pipeline.tts_engine import synthesize_speech

    audio = synthesize_speech("Hello from Kokoro.")
    if audio[:4] != b"RIFF":
        raise RuntimeError("output is not a WAV file")
    return f"generated {len(audio) // 1024} KB of WAV audio"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", help="front-facing portrait for a full face-detection test")
    args = parser.parse_args()
    checks = {
        "isnet-anime background removal": check_background,
        "MediaPipe face landmarker": lambda: check_face(args.image),
        "Kokoro TTS": check_kokoro,
    }
    if os.environ.get("NOVEL_DEMO_OLLAMA_MODEL"):
        checks = {"Ollama chat": check_ollama, **checks}
    else:
        print("SKIP  Ollama chat: NOVEL_DEMO_OLLAMA_MODEL not set (local demo replies are used)")
    failed = 0
    for name, check in checks.items():
        started = time.perf_counter()
        try:
            detail = check()
            print(f"PASS  {name} ({time.perf_counter() - started:.1f}s): {detail}")
        except Exception as error:
            failed += 1
            print(f"FAIL  {name}: {error}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
