import json
import os
import re
from urllib.error import URLError
from urllib.request import Request, urlopen

EMOTIONS = {"neutral", "happy", "sad", "angry", "surprised", "blush"}
ANIMATIONS = {"none", "bounce", "shake", "zoom_in", "sway"}
VFX = {"none", "blush_cheeks", "anger_vein", "sweat_drop", "sparkles"}

RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "emotion": {"type": "string", "enum": sorted(EMOTIONS)},
        "animation": {"type": "string", "enum": sorted(ANIMATIONS)},
        "vfx": {"type": "string", "enum": sorted(VFX)},
        "dialogue": {"type": "string"},
    },
    "required": ["emotion", "animation", "vfx", "dialogue"],
}


def _normalize(value: object) -> dict[str, str] | None:
    if not isinstance(value, dict) or not isinstance(value.get("dialogue"), str):
        return None
    emotion = value.get("emotion")
    animation = value.get("animation")
    vfx = value.get("vfx")
    return {
        "emotion": emotion if isinstance(emotion, str) and emotion in EMOTIONS else "neutral",
        "animation": animation if isinstance(animation, str) and animation in ANIMATIONS else "none",
        "vfx": vfx if isinstance(vfx, str) and vfx in VFX else "none",
        "dialogue": value["dialogue"][:1200],
    }


def parse_response(raw: str) -> dict[str, str] | None:
    try:
        response = _normalize(json.loads(raw))
        if response:
            return response
    except json.JSONDecodeError:
        pass

    match = re.search(r'"dialogue"\s*:\s*"((?:\\.|[^"\\])*)"', raw)
    if not match:
        return None
    try:
        dialogue = json.loads(f'"{match.group(1)}"')
    except json.JSONDecodeError:
        dialogue = match.group(1)
    emotion_match = re.search(r'"emotion"\s*:\s*"([^"]+)"', raw)
    return _normalize({
        "dialogue": dialogue,
        "emotion": emotion_match.group(1) if emotion_match else "neutral",
    })


def reply_with_ollama(
    *,
    name: str,
    personality: str,
    scenario: str,
    history: list[dict[str, str]],
    message: str,
) -> dict[str, str] | None:
    model = os.environ.get("NOVEL_DEMO_OLLAMA_MODEL")
    if not model:
        return None

    system_prompt = (
        f"You are {name}. Personality: {personality}. Scenario: {scenario}. "
        "Stay in character. Respond only as JSON matching the provided schema. "
        "Keep dialogue concise."
    )
    messages = [{"role": "system", "content": system_prompt}]
    messages.extend(history[-8:])
    messages.append({"role": "user", "content": message})
    payload = json.dumps({
        "model": model,
        "stream": False,
        "format": RESPONSE_SCHEMA,
        "messages": messages,
        "options": {"num_ctx": 1024, "num_predict": 160},
    }).encode()
    request = Request(
        f"{os.environ.get('NOVEL_DEMO_OLLAMA_URL', 'http://127.0.0.1:11434').rstrip('/')}/api/chat",
        data=payload,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urlopen(request, timeout=15) as response:
            body = json.loads(response.read(256_000))
    except (URLError, TimeoutError, json.JSONDecodeError) as error:
        raise RuntimeError(f"Ollama request failed: {error}") from error

    if not isinstance(body, dict):
        raise RuntimeError("Ollama returned an invalid response.")
    message_body = body.get("message")
    if not isinstance(message_body, dict):
        raise RuntimeError("Ollama returned a response without message content.")
    content = message_body.get("content", "")
    if not isinstance(content, str):
        raise RuntimeError("Ollama returned a response without message content.")
    parsed = parse_response(content)
    if parsed is None:
        raise RuntimeError("Ollama returned malformed JSON without dialogue.")
    return parsed
