# Yume — Local Visual Novel Demo

A local visual-novel chat demo with optional CPU model integrations. The
lightweight mode works without downloading any models; optional weights are
downloaded only when explicitly requested.

## Windows CPU VM setup

Use Python 3.11 x64. From PowerShell, in this directory:

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -r backend/requirements.txt
python -m pip install -r requirements-models.txt
python setup_models.py --models all
```

The optional model command downloads `isnet-anime`, the MediaPipe face
landmarker, and Kokoro's quantized ONNX model and voice pack. It does **not**
download Ollama or start downloading large language models. Download sizes vary;
allow at least a few GB of free disk space for the Python environment and all
model files.

Install Ollama separately, then pull a CPU-friendly model. On an 8 GB VM, start
with a smaller model if memory is tight:

```powershell
ollama pull qwen2.5:3b
$env:NOVEL_DEMO_OLLAMA_MODEL = "qwen2.5:3b"
```

Start the app with one server worker:

```powershell
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 --workers 1
```

Open <http://127.0.0.1:8000> **inside the VM**. The Ollama model setting must
be present in the same PowerShell window that starts Uvicorn.

## Verify models load

With Ollama running and `NOVEL_DEMO_OLLAMA_MODEL` set, run each model once on CPU:

```powershell
python verify_models.py --image path\to\front-facing-portrait.png
```

Each model prints `PASS` or `FAIL` with the reason. `/api/models` only reports
whether files and packages are present; it does not load the models.

## Test model features

- **Ollama chat:** enabled when `NOVEL_DEMO_OLLAMA_MODEL` is set and Ollama is
  running. The app uses Ollama's structured JSON output.
- **Background removal:** select *Remove background* during character upload.
  Uses `isnet-anime` through rembg with ONNX Runtime's CPU provider.
- **Expression sprites:** select *Warp expressions*. This uses MediaPipe face
  landmarks and OpenCV warping as the spec's CPU fallback; it is not LivePortrait.
  Face landmark detection is intended for front-facing portraits and may not
  detect stylized anime art reliably. If no face is found, the upload reports
  an error; turn this option off for that portrait.
- **Kokoro speech:** enable the music-note button in the story view. If the
  Kokoro model is installed, its WAV output plays with audio-amplitude lip
  syncing. If it is unavailable, the browser's built-in speech synthesis is
  used instead.

- **Inflect Mini v3 speech (optional):** set `NOVEL_DEMO_TTS=inflect`,
  `NOVEL_DEMO_INFLECT_PYTHON` (a Python 3.12 environment with Inflect's
  `core/requirements.txt` and PyTorch installed) and `NOVEL_DEMO_INFLECT_DIR`
  (the complete Inflect-Mini-v3 download) before starting Uvicorn. It replaces
  Kokoro for `/api/tts`, runs in a separate process, and uses voice `cassidy`
  unless a voice such as `hope`, `mark`, `james`, `sophia` or `jasper` is
  requested. Expect roughly real-time speed on CPU.

Test features one at a time first. A CPU-only VM can be slow, and Ollama may
retain its model in memory while running. The image models load only when their
upload options are selected; Kokoro loads when used. Close Ollama or lower its
context/model size if memory becomes constrained. No model is downloaded when
the app starts.

## Local defaults and storage

- The demo listens on `127.0.0.1`; uploaded images and generated sprites stay in
  ignored `data/characters/`.
- Model weights are stored under ignored `models/`.
- Uploads are limited to 5 MB and 3 megapixels to limit memory use.
- With no Ollama model configured, chat uses a small local demo response.
- Neural background removal and face warping are off unless selected.

## Tests

```powershell
python -m unittest discover -s backend/tests -v
```
