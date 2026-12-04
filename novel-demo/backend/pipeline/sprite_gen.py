import warnings
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageEnhance, ImageOps, UnidentifiedImageError

MAX_IMAGE_PIXELS = 3_000_000
MAX_SPRITE_EDGE = 1024
EXPRESSIONS = ("neutral", "happy", "sad", "angry", "surprised", "talk")


def validate_image_bytes(image_bytes: bytes) -> None:
    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", Image.DecompressionBombWarning)
        with Image.open(BytesIO(image_bytes)) as source:
            if source.format not in {"PNG", "JPEG", "WEBP"}:
                raise ValueError("Upload a PNG, JPEG, or WEBP image.")
            if source.width * source.height > MAX_IMAGE_PIXELS:
                raise ValueError("Image is too large; maximum is 3 megapixels.")


def generate_sprites(
    image_bytes: bytes,
    output_dir: Path,
    *,
    warp_expressions: bool = False,
) -> None:
    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    output_dir.mkdir(parents=True, exist_ok=True)

    validate_image_bytes(image_bytes)
    landmarks = None
    if warp_expressions:
        from backend.pipeline.face_warp import detect_face_landmarks

        landmarks = detect_face_landmarks(image_bytes)

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", Image.DecompressionBombWarning)
        with Image.open(BytesIO(image_bytes)) as source:
            image = ImageOps.exif_transpose(source)
            image.thumbnail((MAX_SPRITE_EDGE, MAX_SPRITE_EDGE), Image.Resampling.LANCZOS)
            base = image.convert("RGBA")

    if landmarks is not None:
        import numpy as np

        from backend.pipeline.face_warp import warp_expression

        source_pixels = np.asarray(base)
        variants = {"neutral": base}
        for expression in EXPRESSIONS:
            if expression == "neutral":
                continue
            warped = warp_expression(source_pixels, landmarks, expression)
            variants[expression] = Image.fromarray(warped)
    else:
        variants = {
            "neutral": base,
            "happy": ImageEnhance.Color(base).enhance(1.2),
            "sad": ImageOps.colorize(
                ImageOps.grayscale(base.convert("RGB")), "#25354c", "#d7dce5"
            ).convert("RGBA"),
            "angry": ImageEnhance.Contrast(
                ImageEnhance.Color(base).enhance(0.75)
            ).enhance(1.2),
            "surprised": ImageEnhance.Brightness(base).enhance(1.08),
            "talk": base,
        }

    base.save(output_dir / "base.png", format="PNG", compress_level=3)
    for expression, sprite in variants.items():
        sprite.save(output_dir / f"{expression}.png", format="PNG", compress_level=3)
