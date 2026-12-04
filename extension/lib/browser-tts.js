// Kokoro text-to-speech running inside the extension (ONNX Runtime Web, WASM backend).
// The inference code is bundled in vendor/kokoro by `npm run build:voice`; only model weights are
// downloaded, into the extension's Cache Storage, when the user clicks "Download" in options.

export const BROWSER_MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
export const BROWSER_VOICES = ['af_nicole', 'af_heart', 'af_bella', 'af_sky', 'af_sarah'];
// Hugging Face redirects weights to its CDN, which sends no CORS headers to extensions; host access bypasses CORS.
export const MODEL_HOSTS = { origins: ['https://huggingface.co/*', 'https://*.hf.co/*'] };
const DTYPE = 'q8';
const HUB = `https://huggingface.co/${BROWSER_MODEL_ID}/resolve/main`;
const MODEL_FILE = `${HUB}/onnx/model_quantized.onnx`;
const MODEL_CACHE = 'transformers-cache'; // used by transformers.js
const VOICE_CACHE = 'kokoro-voices'; // used by kokoro-js
const IDLE_UNLOAD_MS = 10 * 60 * 1000;
const VOICE_BYTES = 510 * 256 * 4; // 510 style vectors of 256 float32 values
const BLOCKED_DOWNLOAD =
  'The voice model download was blocked or corrupted, often by a company proxy or firewall. ' +
  'Allow huggingface.co and *.hf.co (or try another network), then download again.';

const voiceUrl = (voice) => `${HUB}/voices/${voice}.bin`;
const vendorUrl = (path) => (globalThis.chrome?.runtime?.getURL ? chrome.runtime.getURL(`vendor/kokoro/${path}`) : `../vendor/kokoro/${path}`);

let libPromise;
let ttsPromise;
let unloadTimer;

async function loadLibrary() {
  libPromise ??= import(vendorUrl('kokoro.js'))
    .then((lib) => {
      // Load the WASM runtime from the extension package; extensions may not run code from a CDN.
      lib.env.wasmPaths = vendorUrl('');
      return lib;
    })
    .catch((error) => {
      libPromise = undefined;
      throw new Error(`The in-browser voice is not bundled in this build of Extenxia. Run "npm run build:voice" and reload the extension. (${error?.message || error})`);
    });
  return libPromise;
}

async function cached(cacheName, url) {
  try {
    return Boolean(await (await caches.open(cacheName)).match(url));
  } catch {
    return false;
  }
}

/** True when the model weights and the selected voice are already stored in this browser. */
export async function isBrowserVoiceDownloaded(voice = 'af_nicole') {
  return (await cached(MODEL_CACHE, MODEL_FILE)) && (await cached(VOICE_CACHE, voiceUrl(voice)));
}

function loadModel(onProgress) {
  ttsPromise ??= loadLibrary()
    .then(({ KokoroTTS }) =>
      KokoroTTS.from_pretrained(BROWSER_MODEL_ID, {
        dtype: DTYPE,
        device: 'wasm',
        progress_callback: (p) => {
          if (p.status === 'progress' && p.total) onProgress?.({ file: p.file, loaded: p.loaded, total: p.total });
        },
      }),
    )
    .catch((error) => {
      ttsPromise = undefined;
      throw error;
    });
  return ttsPromise;
}

async function cacheVoice(voice) {
  if (await cached(VOICE_CACHE, voiceUrl(voice))) return;
  const res = await fetch(voiceUrl(voice));
  if (!res.ok) throw new Error(`Could not download voice ${voice} (HTTP ${res.status}).`);
  const data = await res.arrayBuffer();
  // A proxy can answer with a 200 HTML block page; only cache genuine voice files.
  if (data.byteLength !== VOICE_BYTES) throw new Error(BLOCKED_DOWNLOAD);
  await (await caches.open(VOICE_CACHE)).put(voiceUrl(voice), new Response(data));
}

async function clearCachedModel() {
  await caches.delete(VOICE_CACHE);
  const cache = await caches.open(MODEL_CACHE);
  for (const request of await cache.keys()) {
    if (request.url.includes(BROWSER_MODEL_ID)) await cache.delete(request);
  }
}

/**
 * Downloads the model and voices into Cache Storage, then synthesizes a short phrase to confirm the
 * model runs on this device. onProgress receives { file, loaded, total }.
 */
export async function downloadBrowserVoice({ voices = BROWSER_VOICES, onProgress } = {}) {
  try {
    const tts = await loadModel(onProgress);
    for (const voice of voices) {
      onProgress?.({ file: `voices/${voice}.bin`, loaded: 0, total: 0 });
      await cacheVoice(voice);
    }
    await tts.generate('Ready.', { voice: voices[0] });
  } catch (error) {
    // Drop partial or invalid files so the next attempt downloads them again.
    await unloadBrowserVoice();
    await clearCachedModel().catch(() => {});
    if (error instanceof TypeError && /fetch/i.test(error.message)) {
      throw new Error('Could not reach Hugging Face to download the voice model. Check your connection and try again.');
    }
    if (/protobuf|Can't create a session|Unexpected token|JSON/i.test(error?.message)) throw new Error(BLOCKED_DOWNLOAD);
    throw error;
  }
}

export async function removeBrowserVoice() {
  await unloadBrowserVoice();
  await clearCachedModel();
}

export async function unloadBrowserVoice() {
  clearTimeout(unloadTimer);
  const pending = ttsPromise;
  ttsPromise = undefined;
  const tts = await pending?.catch(() => null);
  await tts?.model?.dispose?.();
}

/** Synthesizes `text` to a WAV blob. Never downloads: the user must download the model in options first. */
export async function synthesizeInBrowser(text, { voice = 'af_nicole', speed = 1 } = {}) {
  if (!BROWSER_VOICES.includes(voice)) voice = 'af_nicole';
  if (!ttsPromise && !(await isBrowserVoiceDownloaded(voice))) {
    throw new Error('The in-browser voice has not been downloaded. Open Extenxia options and click "Download voice model".');
  }
  clearTimeout(unloadTimer);
  const tts = await loadModel();
  try {
    const audio = await tts.generate(text, { voice, speed: Math.min(Math.max(Number(speed) || 1, 0.5), 1.5) });
    return audio.toBlob();
  } finally {
    // Free the model's memory when the assistant has been quiet for a while.
    unloadTimer = setTimeout(() => unloadBrowserVoice().catch(() => {}), IDLE_UNLOAD_MS);
  }
}
