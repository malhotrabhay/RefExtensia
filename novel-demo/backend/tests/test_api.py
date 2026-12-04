import asyncio
import io
import os
import tempfile
import unittest
from pathlib import Path
from urllib.parse import urlencode
from unittest.mock import patch

from fastapi import HTTPException
from PIL import Image
from starlette.requests import Request

import backend.main as main


def image_request(body: bytes, query: dict[str, str] | None = None) -> Request:
    async def receive():
        return {"type": "http.request", "body": body, "more_body": False}

    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/api/character/upload",
            "query_string": urlencode(query or {}).encode(),
            "headers": [(b"content-type", b"image/png")],
        },
        receive,
    )


class CharacterApiTests(unittest.TestCase):
    def test_upload_and_chat_work_without_optional_models(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            image_bytes = io.BytesIO()
            Image.new("RGB", (40, 60), color="plum").save(image_bytes, format="PNG")

            with (
                patch.object(main, "CHARACTERS_DIR", Path(temp_dir)),
                patch.dict(os.environ, {}, clear=True),
            ):
                character = asyncio.run(
                    main.upload_character(
                        image_request(
                            image_bytes.getvalue(),
                            {"name": "Rin", "personality": "Kind", "scenario": "Bookshop"},
                        )
                    )
                )
                self.assertEqual(character["persona"]["name"], "Rin")
                self.assertTrue(
                    (Path(temp_dir) / character["id"] / "sprites" / "happy.png").is_file()
                )
                self.assertEqual(main.get_character(character["id"])["persona"]["name"], "Rin")

                reply = main.chat(
                    main.ChatRequest(
                        session_id="test-session",
                        character_id=character["id"],
                        message="Hello there",
                    )
                )
                self.assertEqual(reply["provider"], "local-demo")
                self.assertIn("Hello there", reply["dialogue"])

    def test_rejects_non_image_upload(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            with patch.object(main, "CHARACTERS_DIR", Path(temp_dir)):
                with self.assertRaises(HTTPException) as raised:
                    asyncio.run(main.upload_character(image_request(b"not an image")))
                self.assertEqual(raised.exception.status_code, 400)

    def test_reports_missing_optional_warp_model(self):
        image_bytes = io.BytesIO()
        Image.new("RGB", (40, 60), color="plum").save(image_bytes, format="PNG")

        with tempfile.TemporaryDirectory() as temp_dir:
            with patch.object(main, "CHARACTERS_DIR", Path(temp_dir)):
                with patch.object(main, "generate_sprites", side_effect=RuntimeError("landmarker missing")):
                    with self.assertRaises(HTTPException) as raised:
                        asyncio.run(
                            main.upload_character(
                                image_request(image_bytes.getvalue()),
                                warp_expressions=True,
                            )
                        )
                self.assertEqual(raised.exception.status_code, 503)
                self.assertIn("landmarker missing", raised.exception.detail)

    def test_kokoro_endpoint_surfaces_model_errors(self):
        with patch.object(main, "synthesize_speech", side_effect=RuntimeError("weights missing")):
            with self.assertRaises(HTTPException) as raised:
                main.text_to_speech(main.TTSRequest(text="Hello"))
        self.assertEqual(raised.exception.status_code, 503)
        self.assertIn("weights missing", raised.exception.detail)

    def test_inflect_backend_uses_configured_runtime_and_falls_back_to_default_voice(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            package = Path(temp_dir)
            (package / "core").mkdir()
            (package / "core" / "synthesize.py").write_text("", encoding="utf-8")
            python = package / "python"
            python.write_text("", encoding="utf-8")
            env = {
                "NOVEL_DEMO_TTS": "inflect",
                "NOVEL_DEMO_INFLECT_PYTHON": str(python),
                "NOVEL_DEMO_INFLECT_DIR": str(package),
            }

            def fake_run(command, **_kwargs):
                Path(command[command.index("--output") + 1]).write_bytes(b"RIFFdata")
                self.assertEqual(command[command.index("--voice") + 1], "cassidy")
                return type("Result", (), {"returncode": 0, "stdout": "", "stderr": ""})()

            with patch.dict(os.environ, env, clear=True), patch("subprocess.run", fake_run):
                self.assertEqual(main.synthesize_speech("Hello", "af_heart"), b"RIFFdata")
                self.assertTrue(main.models_status()["inflect_ready"])


if __name__ == "__main__":
    unittest.main()
