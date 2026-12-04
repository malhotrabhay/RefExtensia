import io
import os
import subprocess
import tempfile
import threading
import wave
from pathlib import Path

MODEL_DIR = Path(__file__).resolve().parents[2] / "models" / "kokoro"
MODEL_PATH = MODEL_DIR / "kokoro-v1.0.int8.onnx"
VOICES_PATH = MODEL_DIR / "voices-v1.0.bin"
_engine = None
_engine_lock = threading.Lock()
INFLECT_VOICES = ("cassidy", "mark", "hope", "james", "sophia", "jasper")


def inflect_paths() -> tuple[Path, Path] | None:
    """Return (python, package dir) when the optional Inflect backend is configured."""
    if os.environ.get("NOVEL_DEMO_TTS", "").lower() != "inflect":
        return None
    python = os.environ.get("NOVEL_DEMO_INFLECT_PYTHON")
    package = os.environ.get("NOVEL_DEMO_INFLECT_DIR")
    if not python or not package:
        return None
    return Path(python), Path(package)


def _synthesize_inflect(text: str, voice: str, python: Path, package: Path) -> bytes:
    script = package / "core" / "synthesize.py"
    if not python.is_file() or not script.is_file():
        raise RuntimeError(
            "Inflect is not set up. Check NOVEL_DEMO_INFLECT_PYTHON and NOVEL_DEMO_INFLECT_DIR."
        )
    with tempfile.TemporaryDirectory() as temp_dir:
        output = Path(temp_dir) / "speech.wav"
        try:
            result = subprocess.run(
                [
                    str(python), "-B", str(script), "--model", "mini",
                    "--voice", voice if voice in INFLECT_VOICES else "cassidy",
                    "--text", text[:1200], "--subtype", "PCM_16", "--output", str(output),
                ],
                capture_output=True, text=True, timeout=180, check=False,
            )
        except subprocess.TimeoutExpired as error:
            raise RuntimeError("Inflect speech synthesis timed out.") from error
        if result.returncode or not output.is_file():
            detail = (result.stderr or result.stdout).strip().splitlines()[-1:] or ["unknown error"]
            raise RuntimeError(f"Inflect speech synthesis failed: {detail[0]}")
        return output.read_bytes()


def synthesize_speech(text: str, voice: str = "af_heart", speed: float = 1.0) -> bytes:
    inflect = inflect_paths()
    if inflect:
        with _engine_lock:
            return _synthesize_inflect(text, voice, *inflect)
    if not MODEL_PATH.is_file() or not VOICES_PATH.is_file():
        raise RuntimeError(
            "Kokoro model files are missing. Run "
            "`python setup_models.py --models all` first."
        )
    try:
        import numpy as np
        from kokoro_onnx import Kokoro
    except ImportError as error:
        raise RuntimeError(
            "Kokoro dependencies are missing. Install `requirements-models.txt`."
        ) from error

    global _engine
    with _engine_lock:
        try:
            if _engine is None:
                _engine = Kokoro(str(MODEL_PATH), str(VOICES_PATH))
            audio, sample_rate = _engine.create(
                text[:1200],
                voice=voice,
                speed=min(max(speed, 0.5), 1.5),
                lang="en-us",
            )
            pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()
            buffer = io.BytesIO()
            with wave.open(buffer, "wb") as output:
                output.setnchannels(1)
                output.setsampwidth(2)
                output.setframerate(sample_rate)
                output.writeframes(pcm)
            return buffer.getvalue()
        except Exception as error:
            raise RuntimeError(f"Kokoro speech synthesis failed: {error}") from error
