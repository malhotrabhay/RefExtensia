import asyncio
import importlib.util
import json
import os
import re
import shutil
import uuid
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field

from backend.pipeline.bg_remover import MODEL_DIR as REMBG_MODEL_DIR
from backend.pipeline.bg_remover import remove_anime_background
from backend.pipeline.face_warp import FACE_MODEL
from backend.pipeline.llm_engine import reply_with_ollama
from backend.pipeline.sprite_gen import EXPRESSIONS, generate_sprites, validate_image_bytes
from backend.pipeline.tts_engine import MODEL_DIR as KOKORO_MODEL_DIR
from backend.pipeline.tts_engine import inflect_paths
from backend.pipeline.tts_engine import synthesize_speech

ROOT = Path(__file__).resolve().parents[1]
DATA_DIR = ROOT / "data"
CHARACTERS_DIR = DATA_DIR / "characters"
CLIENT_DIR = ROOT / "frontend"
MAX_UPLOAD_BYTES = 5 * 1024 * 1024

app = FastAPI(title="Local Visual Novel Demo")
CHARACTERS_DIR.mkdir(parents=True, exist_ok=True)
sessions: dict[str, list[dict[str, str]]] = {}


class ChatRequest(BaseModel):
    session_id: str = Field(min_length=1, max_length=80)
    character_id: str = Field(min_length=1, max_length=36)
    message: str = Field(min_length=1, max_length=1000)


class CharacterPersona(BaseModel):
    name: str = Field(default="Mika", min_length=1, max_length=40)
    personality: str = Field(default="Warm, curious, and a little playful.", max_length=500)
    scenario: str = Field(default="We have just met in a quiet bookshop.", max_length=500)


class TTSRequest(BaseModel):
    text: str = Field(min_length=1, max_length=1200)
    voice: str = Field(default="af_heart", min_length=1, max_length=32)
    speed: float = Field(default=1.0, ge=0.5, le=1.5)


def _character_dir(character_id: str) -> Path:
    if not re.fullmatch(r"[a-f0-9]{32}", character_id):
        raise HTTPException(status_code=404, detail="Character not found.")
    directory = CHARACTERS_DIR / character_id
    if not directory.is_dir():
        raise HTTPException(status_code=404, detail="Character not found.")
    return directory


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/api/character/upload")
async def upload_character(
    request: Request,
    remove_background: bool = False,
    warp_expressions: bool = False,
) -> dict[str, object]:
    content_length = request.headers.get("content-length")
    if content_length and int(content_length) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Image must be 5 MB or smaller.")

    chunks = bytearray()
    async for chunk in request.stream():
        chunks.extend(chunk)
        if len(chunks) > MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="Image must be 5 MB or smaller.")

    if not chunks:
        raise HTTPException(status_code=400, detail="Choose an image to upload.")
    character_id = uuid.uuid4().hex
    destination = CHARACTERS_DIR / character_id
    pending = CHARACTERS_DIR / f".upload-{character_id}"
    persona = CharacterPersona(
        name=request.query_params.get("name", "Mika")[:40] or "Mika",
        personality=request.query_params.get("personality", "Warm, curious, and a little playful.")[:500],
        scenario=request.query_params.get("scenario", "We have just met in a quiet bookshop.")[:500],
    )
    try:
        image_bytes = bytes(chunks)
        await asyncio.to_thread(validate_image_bytes, image_bytes)
        if remove_background:
            image_bytes = await asyncio.to_thread(remove_anime_background, image_bytes)
        await asyncio.to_thread(
            generate_sprites,
            image_bytes,
            pending / "sprites",
            warp_expressions=warp_expressions,
        )
    except (UnidentifiedImageError, Image.DecompressionBombError) as error:
        shutil.rmtree(pending, ignore_errors=True)
        raise HTTPException(status_code=400, detail="Upload a valid PNG, JPEG, or WEBP image.") from error
    except ValueError as error:
        shutil.rmtree(pending, ignore_errors=True)
        raise HTTPException(status_code=400, detail=str(error)) from error
    except RuntimeError as error:
        shutil.rmtree(pending, ignore_errors=True)
        raise HTTPException(status_code=503, detail=str(error)) from error
    except OSError as error:
        shutil.rmtree(pending, ignore_errors=True)
        raise HTTPException(status_code=500, detail="Could not save generated sprites.") from error
    try:
        (pending / "character.json").write_text(persona.model_dump_json(), encoding="utf-8")
        pending.rename(destination)
    except OSError as error:
        shutil.rmtree(pending, ignore_errors=True)
        raise HTTPException(status_code=500, detail="Could not save character data.") from error
    return {
        "id": character_id,
        "persona": persona.model_dump(),
        "sprites": {expression: f"/media/characters/{character_id}/sprites/{expression}.png" for expression in EXPRESSIONS},
    }


@app.get("/api/character/{character_id}")
def get_character(character_id: str) -> dict[str, object]:
    directory = _character_dir(character_id)
    try:
        persona = json.loads((directory / "character.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise HTTPException(status_code=500, detail="Character data could not be read.") from error
    return {
        "id": character_id,
        "persona": persona,
        "sprites": {expression: f"/media/characters/{character_id}/sprites/{expression}.png" for expression in EXPRESSIONS},
    }


@app.post("/api/chat")
def chat(payload: ChatRequest) -> dict[str, str]:
    directory = _character_dir(payload.character_id)
    try:
        persona = CharacterPersona.model_validate_json(
            (directory / "character.json").read_text(encoding="utf-8")
        )
    except (OSError, ValueError) as error:
        raise HTTPException(status_code=500, detail="Character persona could not be read.") from error

    if payload.session_id not in sessions and len(sessions) >= 64:
        sessions.pop(next(iter(sessions)))
    history = sessions.setdefault(payload.session_id, [])
    try:
        response = reply_with_ollama(
            name=persona.name,
            personality=persona.personality,
            scenario=persona.scenario,
            history=history,
            message=payload.message,
        )
    except RuntimeError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error

    provider = "ollama"
    if response is None:
        provider = "local-demo"
        response = {
            "emotion": "happy",
            "animation": "bounce",
            "vfx": "sparkles",
            "dialogue": f"{payload.message.strip()} — tell me more! I’m listening.",
        }

    history.extend([
        {"role": "user", "content": payload.message},
        {"role": "assistant", "content": response["dialogue"]},
    ])
    del history[:-16]
    return {**response, "provider": provider}


@app.get("/api/models")
def models_status() -> dict[str, object]:
    background_weights = (REMBG_MODEL_DIR / "isnet-anime.onnx").is_file()
    face_weights = FACE_MODEL.is_file()
    kokoro_weights = (
        (KOKORO_MODEL_DIR / "kokoro-v1.0.int8.onnx").is_file()
        and (KOKORO_MODEL_DIR / "voices-v1.0.bin").is_file()
    )
    has_module = importlib.util.find_spec
    background_runtime = has_module("rembg") and has_module("onnxruntime")
    face_runtime = has_module("mediapipe") and has_module("cv2") and has_module("numpy")
    kokoro_runtime = has_module("kokoro_onnx") and has_module("numpy")
    inflect = inflect_paths()
    return {
        "inflect_ready": bool(inflect and inflect[0].is_file() and (inflect[1] / "core" / "synthesize.py").is_file()),
        "ollama_configured": bool(os.environ.get("NOVEL_DEMO_OLLAMA_MODEL")),
        "background_removal_ready": background_weights and background_runtime,
        "expression_warp_ready": face_weights and face_runtime,
        "kokoro_ready": kokoro_weights and kokoro_runtime,
    }


@app.post("/api/tts")
def text_to_speech(payload: TTSRequest) -> Response:
    try:
        audio = synthesize_speech(payload.text, payload.voice, payload.speed)
    except RuntimeError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error
    return Response(content=audio, media_type="audio/wav")


app.mount("/media", StaticFiles(directory=DATA_DIR), name="media")
app.mount("/assets", StaticFiles(directory=CLIENT_DIR / "assets"), name="assets")


@app.get("/")
def index() -> FileResponse:
    return FileResponse(CLIENT_DIR / "index.html")
