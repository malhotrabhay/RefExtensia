// Hidden extension page that hosts APIs unavailable to the service worker:
// the Prompt API, speech recognition, speech synthesis and the in-browser Kokoro voice.
import { chromeBuiltIn } from '../lib/llm.js';
import { synthesizeInBrowser } from '../lib/browser-tts.js';
import { Voice } from '../lib/speech.js';

const controllers = new Map();
let voice;

const send = (type, extra = {}) => chrome.runtime.sendMessage({ target: 'background', type, ...extra }).catch(() => {});

function getVoice(lang) {
  if (!voice) {
    voice = new Voice({
      lang,
      browserSynth: synthesizeInBrowser,
      onFinal: (text) => send('final', { text }),
      onInterim: (text) => send('interim', { text }),
      onListening: (on) => send('listening', { on }),
      onSpeaking: (on) => send('speaking', { on }),
      onError: (error) => send('mic-error', { error }),
      onFallback: (engine, error) => send('tts-fallback', { engine, error }),
      onDebug: (event) => send('debug-event', { event }),
    });
  }
  voice.lang = lang;
  return voice;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;
  switch (msg.type) {
    case 'llm': {
      const c = new AbortController();
      controllers.set(msg.id, c);
      chromeBuiltIn({ ...msg, signal: c.signal, onProgress: (loaded) => send('progress', { loaded }) })
        .then((text) => sendResponse({ text }))
        .catch((e) => sendResponse(c.signal.aborted || e?.name === 'AbortError' ? { aborted: true } : { error: e?.message || String(e) }))
        .finally(() => controllers.delete(msg.id));
      return true;
    }
    case 'llm-abort':
      controllers.get(msg.id)?.abort();
      break;
    case 'speak':
      getVoice(msg.lang).speak(msg.text, {
        engine: msg.engine,
        ttsUrl: msg.ttsUrl,
        ttsToken: msg.ttsToken,
        ttsVoice: msg.ttsVoice,
        ttsSpeed: msg.ttsSpeed,
        vocalSounds: msg.vocalSounds,
      });
      break;
    case 'cancel-speech':
      voice?.cancelSpeech();
      break;
    case 'mic-start':
      getVoice(msg.lang).startListening().catch((e) => {
        send('mic-error', { error: e.message });
        send('listening', { on: false });
      });
      break;
    case 'mic-stop':
      voice?.stopListening({ flush: true }); // the mic button goes off at once; the sentence just spoken is still delivered
      break;
  }
});
