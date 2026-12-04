import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from backend.pipeline import face_warp
from backend.pipeline.llm_engine import parse_response
from backend.pipeline.sprite_gen import EXPRESSIONS, generate_sprites


class SpriteGenerationTests(unittest.TestCase):
    def test_creates_all_sprite_variants_from_a_small_image(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_dir = Path(temp_dir) / "sprites"
            image = Image.new("RGB", (48, 64), color="purple")
            import io

            buffer = io.BytesIO()
            image.save(buffer, format="PNG")

            generate_sprites(buffer.getvalue(), output_dir)

            self.assertEqual(
                {path.stem for path in output_dir.glob("*.png")},
                set(EXPRESSIONS) | {"base"},
            )
            with Image.open(output_dir / "neutral.png") as sprite:
                self.assertEqual(sprite.size, (48, 64))

    def test_warp_option_uses_landmark_model_for_every_expression(self):
        import io

        image = Image.new("RGBA", (48, 64), color="purple")
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        with tempfile.TemporaryDirectory() as temp_dir:
            with patch.object(
                face_warp, "detect_face_landmarks", return_value=[(0.5, 0.5)]
            ), patch.object(
                face_warp,
                "warp_expression",
                side_effect=lambda pixels, _landmarks, _expression: pixels,
            ) as warp:
                generate_sprites(
                    buffer.getvalue(),
                    Path(temp_dir),
                    warp_expressions=True,
                )
            self.assertEqual(warp.call_count, len(EXPRESSIONS) - 1)

    def test_rejects_images_over_the_pixel_budget(self):
        import io

        with tempfile.TemporaryDirectory() as temp_dir:
            buffer = io.BytesIO()
            Image.new("RGB", (2000, 1600)).save(buffer, format="PNG")
            with self.assertRaisesRegex(ValueError, "3 megapixels"):
                generate_sprites(buffer.getvalue(), Path(temp_dir))


class LlmResponseTests(unittest.TestCase):
    def test_parses_valid_structured_response(self):
        result = parse_response(
            '{"emotion":"happy","animation":"bounce","vfx":"sparkles","dialogue":"Hello!"}'
        )
        self.assertEqual(result["dialogue"], "Hello!")
        self.assertEqual(result["emotion"], "happy")

    def test_recovers_dialogue_from_malformed_response(self):
        result = parse_response('not json: {"dialogue":"Hello \\"there\\"!"')
        self.assertEqual(result["dialogue"], 'Hello "there"!')
        self.assertEqual(result["emotion"], "neutral")

    def test_rejects_response_without_dialogue(self):
        self.assertIsNone(parse_response('{"emotion":"happy"}'))


if __name__ == "__main__":
    unittest.main()
