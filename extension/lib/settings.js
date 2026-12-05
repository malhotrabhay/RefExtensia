// Sprite sets in extension/avatar/<id>/; content/overlay.js keeps its own copy of this list.
export const AVATARS = ['rikka', 'makima'];

export const DEFAULTS = {
  avatar: 'rikka',
  provider: 'chrome', // 'chrome' | 'openai' | 'training'
  baseUrl: 'http://localhost:11434/v1',
  model: '',
  apiKey: '',
  trainingModel: 'qwen25-7b',
  router: true, // route hosted requests by role (plan/chat/vision) with fallbacks
  maxSteps: 25,
  confirmConsequential: true,
  speakReplies: true,
  // Play [gasp]/[laugh]/[mm]… tags in replies as pre-rendered Inflect clips.
  vocalSounds: true,
  // 'system' (OS voices) | 'browser' (Kokoro in the extension) | 'helper' (native helper app) | 'server' (ttsUrl)
  voiceEngine: 'system',
  ttsUrl: '', // base URL of the novel-demo server for natural Kokoro speech, e.g. http://127.0.0.1:8000
  ttsVoice: 'af_nicole', // af_nicole is Kokoro's softest, most intimate voice; af_heart is warmer
  ttsSpeed: 0.88,
  // Developer aid: send every debug event to `npm run logs` on this computer (127.0.0.1:8787). Off by default.
  logToFile: false,
  useScreenshots: false,
  language: 'en-US',
};

export function normalizeSettings(stored = {}) {
  const settings = { ...DEFAULTS, ...stored };
  // Settings saved before voiceEngine existed used the custom server whenever ttsUrl was set.
  if (!('voiceEngine' in stored) && stored.ttsUrl) settings.voiceEngine = 'server';
  if (!AVATARS.includes(settings.avatar)) settings.avatar = DEFAULTS.avatar;
  return settings;
}

/**
 * Reads server credentials from a file such as an Azure AI Foundry / Azure OpenAI export:
 * JSON with an endpoint and an API key (any key names containing "endpoint"/"url" and "key"),
 * or a plain-text file holding only the key. Returns { baseUrl?, apiKey?, model? }.
 */
export function parseServerCredentials(text) {
  const trimmed = String(text).trim();
  let data;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return trimmed && !/\s/.test(trimmed) ? { apiKey: trimmed } : {};
  }
  if (!data || typeof data !== 'object') return {};
  const entries = Object.entries(data).filter(([, v]) => typeof v === 'string' && v.trim());
  const find = (pattern, exclude) => entries.find(([k]) => pattern.test(k) && !exclude?.test(k))?.[1].trim();
  const urls = entries.map(([, v]) => v.trim()).filter((v) => /^https?:\/\//.test(v));
  // Foundry "project" endpoints serve the agents API, not chat completions; prefer the OpenAI-style one.
  let baseUrl = urls.find((u) => /\/openai(\/v1)?\/?$/.test(u)) ?? urls.find((u) => !/\/api\/projects\//.test(u));
  if (baseUrl && /\.(openai|services\.ai|cognitiveservices)\.azure\.com\/?$/.test(baseUrl)) {
    baseUrl = `${baseUrl.replace(/\/+$/, '')}/openai/v1`;
  }
  const result = {};
  if (baseUrl) result.baseUrl = baseUrl.replace(/\/+$/, '');
  const apiKey = find(/key|token|secret/i);
  if (apiKey) result.apiKey = apiKey;
  const model = find(/model|deployment/i, /url|endpoint/i);
  if (model) result.model = model;
  return result;
}

export async function loadSettings() {
  const stored = await chrome.storage.local.get('settings');
  return normalizeSettings(stored.settings ?? {});
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings });
}
