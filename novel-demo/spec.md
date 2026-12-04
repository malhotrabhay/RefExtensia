# Project Specification: Local CPU-First AI Visual Novel (Ren'Py Style)

## 1. Project Overview
Build a local, offline-first AI Visual Novel (VN) application that runs smoothly on **CPU-only machines** (no dedicated GPU required, 8GB+ RAM). 
The user uploads a single 2D anime character portrait, and the system automatically generates an expression sprite set and initiates an interactive, Ren'Py-style roleplay conversation with voiced dialogue, emotion-driven sprite switching, and 2D visual effects.

## 2. Core Constraints & Hardware Target
- **Target Hardware:** Standard x86_64/ARM64 CPUs (Intel/AMD/Apple Silicon), **no CUDA/GPU required**.
- **Execution Runtime:** All ML models must use **ONNX Runtime (CPUExecutionProvider)** or **GGUF (via Ollama)** for fast CPU inference.
- **Latency Goals:** 
  - Initial character sprite generation on upload: < 20 seconds on CPU.
  - Live chat response (LLM + TTS): < 3 seconds per turn.

## 3. Tech Stack
- **Backend:** Python 3.10+, FastAPI (REST + WebSockets/SSE for streaming), Uvicorn.
- **Background Removal:** `rembg` (ONNX CPU using `isnet-anime` model).
- **Facial Expression Engine:** `LivePortrait` (ONNX CPU build) OR `MediaPipe FaceMesh` + `OpenCV` thin-plate spline warping (fallback/ultra-fast mode) to warp uploaded face into preset expressions.
- **LLM Engine (Character Brain):** Local `Ollama` API running quantized `qwen2.5:3b` or `gemma3:4b` with strict JSON Structured Outputs.
- **Text-to-Speech (TTS):** `kokoro-onnx` (`Kokoro-82M` quantized ONNX model) or `piper-tts` for faster-than-real-time CPU voice synthesis.
- **Frontend (VN Engine):** Single-page web app (React + Vite + TailwindCSS, or Vanilla HTML/JS/CSS) styled like a Ren'Py visual novel engine.

## 4. System Architecture & Pipeline

### Phase 1: Character Ingestion & Sprite Generation (Runs Once on Upload)
1. **Image Upload:** User uploads a PNG/JPG anime character image via `POST /api/character/upload`.
2. **Background Stripping:** Process image through `rembg` (`model_name="isnet-anime"`) to output a clean transparent PNG (`base.png`).
3. **Face Landmark Detection:** Detect facial landmarks (eyes, eyebrows, mouth, cheeks) using MediaPipe/ONNX detector to store coordinates (`landmarks.json`) for VFX overlay placement.
4. **Expression Warping:** Use LivePortrait ONNX (CPU) with pre-saved motion/expression driving templates (`.pkl`/`.npy`) to generate 6 transparent PNG sprites saved to `/data/characters/{char_id}/sprites/`:
   - `neutral.png` (Base image)
   - `happy.png` (Smiling mouth, curved eyes)
   - `sad.png` (Downward brows, frown)
   - `angry.png` (Furrowed brows, tense mouth)
   - `surprised.png` (Wide eyes, open "O" mouth)
   - `talk.png` (Open mouth frame for basic lip-flap animation during TTS playback)

### Phase 2: Interactive Ren'Py Conversation Loop
1. **User Input:** User sends text (or STT audio) + Character Persona config (`name`, `personality`, `scenario`) to `POST /api/chat`.
2. **Structured LLM Prompting:** Backend queries local Ollama (`http://localhost:11434/api/chat`) with `format: "json"` enforced.
   - **System Prompt Requirement:** Instruct the LLM to stay strictly in character and respond ONLY in valid JSON matching this schema:
   ```json
   {
     "emotion": "neutral | happy | sad | angry | surprised | blush",
     "animation": "none | bounce | shake | zoom_in | sway",
     "vfx": "none | blush_cheeks | anger_vein | sweat_drop | sparkles",
     "dialogue": "In-character spoken response text here."
   }
   ```
3. **TTS Audio Synthesis:** Backend passes `dialogue` text to `kokoro-onnx` (CPU) to synthesize a `.wav` file, returning the audio URL/base64 alongside the JSON metadata.
4. **Frontend VN Playback:**
   - Swaps active character sprite to `{emotion}.png`.
   - Applies CSS keyframe animation (`bounce`, `shake`, `zoom_in`).
   - Renders transparent PNG VFX overlay (`blush_cheeks.png`, `anger_vein.png`, etc.) aligned to the detected face coordinates from `landmarks.json`.
   - Plays TTS audio while toggling between `{emotion}.png` and `talk.png` based on audio amplitude/syllable timing.
   - Renders dialogue text with a classic Ren'Py typewriter effect inside a bottom translucent dialogue box.

## 5. Directory Structure
```text
ai-renpy-local/
├── backend/
│   ├── main.py                 # FastAPI server & endpoints
│   ├── pipeline/
│   │   ├── bg_remover.py       # rembg isnet-anime wrapper
│   │   ├── sprite_gen.py       # LivePortrait ONNX CPU / landmark expression warper
│   │   ├── llm_engine.py       # Ollama structured JSON client + memory history
│   │   └── tts_engine.py       # Kokoro-ONNX CPU speech synthesizer
│   ├── assets/
│   │   ├── driving_templates/  # Preset expression motion files for LivePortrait
│   │   └── vfx_overlays/       # Transparent PNGs (blush.png, anger_vein.png, sweat.png)
│   └── requirements.txt
├── frontend/
│   ├── index.html
│   ├── src/
│   │   ├── App.jsx             # Main state manager (Upload View vs. VN Stage View)
│   │   ├── components/
│   │   │   ├── VNStage.jsx     # Background, character sprite layer, VFX overlay layer
│   │   │   ├── DialogueBox.jsx # Ren'Py-style name tag, typewriter text, choice/input bar
│   │   │   └── SetupModal.jsx  # Image upload + character persona prompt editor
│   │   └── styles/
│   │       └── animations.css  # Ren'Py transforms (shake, bounce, dissolve, zoom)
├── data/                       # Runtime storage for generated character sprites & audio
└── README.md                   # Setup instructions (installing Ollama, downloading ONNX weights)
```

## 6. Key Implementation Details for Code Generation
1. **Graceful Model Management:** Load `rembg` and `LivePortrait` lazily during upload, then release memory (`gc.collect()`) before starting the chat loop so RAM usage stays under 6GB.
2. **Lip-Flap Sync:** In the frontend, use the Web Audio API (`AnalyserNode`) on the playing TTS `<audio>` element. Whenever volume exceeds a threshold, toggle the sprite image source to `talk.png`; otherwise display `{emotion}.png`.
3. **Auto-Setup Script:** Include a `setup_models.py` script that automatically downloads the required ONNX models (`kokoro-v0_19.onnx`, `isnet-anime.onnx`, and LivePortrait ONNX weights) and checks if Ollama is running with `qwen2.5:3b`.
4. **Error Handling:** If Ollama returns malformed JSON, implement a regex fallback parser to extract `"dialogue"` and default `"emotion"` to `"neutral"` so the VN never crashes mid-conversation.

## 7. Step-by-Step Build Order
1. Generate `backend/requirements.txt` and `setup_models.py`.
2. Implement `bg_remover.py` and `sprite_gen.py` (with a fast OpenCV/MediaPipe landmark-warping fallback if LivePortrait ONNX weights are missing).
3. Implement `llm_engine.py` (Ollama integration with conversation history) and `tts_engine.py` (`kokoro-onnx`).
4. Build `backend/main.py` exposing `/upload`, `/chat`, and static file serving for sprites/audio.
5. Build the Ren'Py-style frontend (`VNStage.jsx`, `DialogueBox.jsx`, `animations.css`) with Web Audio API lip-flap syncing and VFX overlays.
