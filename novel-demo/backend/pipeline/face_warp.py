import gc
from pathlib import Path

FACE_MODEL = Path(__file__).resolve().parents[2] / "models" / "face_landmarker.task"

_EXPRESSIONS = {
    "happy": {
        61: (0.0, -0.035),
        291: (0.0, -0.035),
        13: (0.0, -0.012),
        14: (0.0, 0.035),
    },
    "sad": {
        61: (0.0, 0.04),
        291: (0.0, 0.04),
        13: (0.0, 0.015),
        14: (0.0, 0.01),
        105: (0.0, -0.02),
        334: (0.0, -0.02),
    },
    "angry": {
        105: (0.0, 0.035),
        334: (0.0, 0.035),
        61: (0.0, -0.012),
        291: (0.0, -0.012),
    },
    "surprised": {
        61: (-0.025, 0.0),
        291: (0.025, 0.0),
        13: (0.0, -0.05),
        14: (0.0, 0.07),
        159: (0.0, -0.018),
        145: (0.0, 0.018),
        386: (0.0, -0.018),
        374: (0.0, 0.018),
    },
    "talk": {
        13: (0.0, -0.025),
        14: (0.0, 0.045),
    },
}


def _detect_landmarks(image_bytes: bytes) -> list[tuple[float, float]]:
    try:
        import mediapipe as mp
        import numpy as np
        from mediapipe.tasks import python
        from mediapipe.tasks.python import vision
    except ImportError as error:
        raise RuntimeError(
            "Expression-warp dependencies are missing. Install "
            "`requirements-models.txt`."
        ) from error

    if not FACE_MODEL.is_file():
        raise RuntimeError(
            "The MediaPipe face-landmarker model is missing. Run "
            "`python setup_models.py --models all` first."
        )

    from PIL import Image, ImageOps
    from io import BytesIO

    with Image.open(BytesIO(image_bytes)) as source:
        image = np.asarray(ImageOps.exif_transpose(source).convert("RGB"))
    options = vision.FaceLandmarkerOptions(
        base_options=python.BaseOptions(model_asset_path=str(FACE_MODEL)),
        running_mode=vision.RunningMode.IMAGE,
        num_faces=1,
    )
    landmarker = vision.FaceLandmarker.create_from_options(options)
    try:
        result = landmarker.detect(
            mp.Image(image_format=mp.ImageFormat.SRGB, data=image)
        )
    finally:
        landmarker.close()
        gc.collect()
    if not result.face_landmarks:
        raise ValueError(
            "No face was detected. Try a front-facing portrait, or turn off "
            "expression warping for this image."
        )
    return [(point.x, point.y) for point in result.face_landmarks[0]]


def warp_expression(image, landmarks: list[tuple[float, float]], expression: str):
    import cv2
    import numpy as np

    height, width = image.shape[:2]
    points = np.asarray(landmarks, dtype=np.float32)
    face_width = max(float(np.ptp(points[:, 0])), 0.01)
    face_height = max(float(np.ptp(points[:, 1])), 0.01)
    grid_x, grid_y = np.meshgrid(
        np.arange(width, dtype=np.float32),
        np.arange(height, dtype=np.float32),
    )
    dx = np.zeros((height, width), dtype=np.float32)
    dy = np.zeros((height, width), dtype=np.float32)
    weights = np.zeros((height, width), dtype=np.float32)
    sigma = max(width * face_width * 0.08, height * face_height * 0.08, 12.0)
    sigma_squared = 2 * sigma * sigma

    for index, (move_x, move_y) in _EXPRESSIONS.get(expression, {}).items():
        if index >= len(points):
            continue
        x, y = points[index]
        center_x, center_y = x * width, y * height
        weight = np.exp(
            -((grid_x - center_x) ** 2 + (grid_y - center_y) ** 2)
            / sigma_squared
        )
        weights += weight
        dx += weight * move_x * face_width * width
        dy += weight * move_y * face_height * height

    mask = weights > 1e-5
    dx[mask] /= weights[mask]
    dy[mask] /= weights[mask]
    map_x = grid_x - dx
    map_y = grid_y - dy
    return cv2.remap(
        image,
        map_x,
        map_y,
        interpolation=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_REPLICATE,
    )


def detect_face_landmarks(image_bytes: bytes) -> list[tuple[float, float]]:
    return _detect_landmarks(image_bytes)
