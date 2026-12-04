import gc
import os
from pathlib import Path

MODEL_DIR = Path(__file__).resolve().parents[2] / "models" / "rembg"


def remove_anime_background(image_bytes: bytes) -> bytes:
    model_path = MODEL_DIR / "isnet-anime.onnx"
    if not model_path.is_file():
        raise RuntimeError(
            "The isnet-anime model is missing. Run "
            "`python setup_models.py --models all` first."
        )

    os.environ["U2NET_HOME"] = str(MODEL_DIR)
    try:
        import onnxruntime as ort
        from rembg import new_session, remove
    except ImportError as error:
        raise RuntimeError(
            "Background removal dependencies are missing. Install "
            "`requirements-models.txt`."
        ) from error

    if "CPUExecutionProvider" not in ort.get_available_providers():
        raise RuntimeError("ONNX Runtime CPU provider is unavailable.")

    session = new_session("isnet-anime", providers=["CPUExecutionProvider"])
    try:
        result = remove(image_bytes, session=session, force_return_bytes=True)
    finally:
        del session
        gc.collect()
    if not isinstance(result, bytes):
        raise RuntimeError("Background removal did not return image bytes.")
    return result
