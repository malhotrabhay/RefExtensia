import { parseSpeech, soundUrl } from './vocal-sounds.js';
import { debugFetch } from './debug.js';
// Female-sounding voices commonly shipped with macOS, Windows and Chrome, best first.
const FEMALE_VOICES = ['Ava', 'Allison', 'Samantha', 'Zoe', 'Aria', 'Jenny', 'Google US English', 'Google UK English Female', 'Karen', 'Moira', 'Tessa', 'Kathy', 'Victoria', 'Fiona', 'Serena', 'Female'];

// Short pre-rendered Nicole clips (extension/audio/fillers) that mask TTS synthesis latency.
const FILLERS = ['mmm', 'hmm', 'mmhm', 'ooh', 'hehe', 'aha'];
const FILLER_DELAY_MS = 200;

/** Splits text into speakable chunks: the first sentence alone (fast first audio), then up to maxChars each. */
export function splitForSpeech(text, maxChars = 220) {
  const chunks = [];
  let current = '';
  for (const sentence of text.match(/[^.!?]+[.!?]*\s*/g) ?? [text]) {
    const s = sentence.trim();
    if (!s) continue;
    const limit = chunks.length ? maxChars : 0;
    if (current && current.length + s.length + 1 > limit) {
      chunks.push(current);
      current = s;
    } else current = current ? `${current} ${s}` : s;
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Kokoro over HTTP: the novel-demo server or the native helper's server (which requires ttsToken). */
async function fetchSpeech(text, { ttsUrl, ttsToken, ttsVoice, ttsSpeed }, signal, onDebug) {
  const res = await debugFetch(`${ttsUrl.replace(/\/+$/, '')}/api/tts`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', ...(ttsToken ? { 'X-Extenxia-Token': ttsToken } : {}) },
    body: JSON.stringify({ text: text.slice(0, 1200), voice: ttsVoice || 'af_heart', speed: ttsSpeed || 1 }),
  }, { onDebug, label: 'Text-to-speech API', model: ttsVoice || 'af_heart' });
  if (!res.ok) throw new Error(`TTS server returned ${res.status}`);
  return res.blob();
}

const words = (t) => t.toLowerCase().replace(/\[[^\]]*\]/g, ' ').match(/[\p{L}\p{N}']+/gu) ?? [];

/** True when a transcript is (mostly) words the assistant is saying or just said, i.e. the mic hearing her own voice. */
export function isEcho(transcript, spoken) {
  const heard = words(transcript);
  if (!heard.length || !spoken) return false;
  const said = new Set(words(spoken));
  return heard.filter((w) => said.has(w)).length / heard.length >= 0.7;
}

export function pickFemaleVoice(voices, lang = 'en-US') {
  const prefix = lang.slice(0, 2).toLowerCase();
  const sameLang = voices.filter((v) => v.lang?.toLowerCase().startsWith(prefix));
  const pool = sameLang.length ? sameLang : voices;
  for (const name of FEMALE_VOICES) {
    const hits = pool.filter((v) => v.name.includes(name));
    // Prefer premium/enhanced/neural variants, which sound far less robotic.
    const best = hits.find((v) => /premium|enhanced|neural|natural/i.test(v.name)) ?? hits[0];
    if (best) return best;
  }
  return undefined;
}

// Speech input (Web Speech API) and output (speechSynthesis), with barge-in:
// the moment the user starts talking, assistant speech is cut off.
/** Speech items in order: { text } chunks sized for synthesis and { sound } tags. */
export function toSpeechItems(text, withSounds = true) {
  return parseSpeech(text).flatMap((p) =>
    p.sound ? (withSounds ? [{ sound: p.sound }] : []) : splitForSpeech(p.text).map((t) => ({ text: t })),
  );
}

export class Voice {
  recognition = null;
  listening = false;
  speaking = false;
  speakToken = 0;
  audio = null;
  fetchAbort = null;
  spokenText = ''; // what the assistant is saying (or just said), used to ignore her own voice
  spokenUntil = 0;

  constructor({ lang = 'en-US', browserSynth, onFinal, onInterim, onSpeechStart, onListening, onSpeaking, onError, onFallback, onDebug }) {
    this.lang = lang;
    this.browserSynth = browserSynth; // (text, { voice, speed }) => Promise<Blob>, for the in-browser engine
    this.cb = { onFinal, onInterim, onSpeechStart, onListening, onSpeaking, onError, onFallback, onDebug };
  }

  get supportsRecognition() {
    return 'SpeechRecognition' in self || 'webkitSpeechRecognition' in self;
  }

  async startListening() {
    if (!this.supportsRecognition) throw new Error('Speech recognition is not supported in this browser.');
    if (this.listening) return;
    const Rec = self.SpeechRecognition || self.webkitSpeechRecognition;
    const rec = (this.recognition = new Rec());
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = this.lang;

    // While she talks, the mic hears her too, so a raw "speech started" is not proof the user spoke.
    // Barge-in then waits for words that are not an echo of what she is saying (see onresult).
    rec.onspeechstart = () => {
      if (this.#assistantAudible()) return;
      this.cancelSpeech();
      this.cb.onSpeechStart?.();
    };
    rec.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const r = event.results[i];
        const text = r[0].transcript.trim();
        const echo = this.#assistantAudible() && isEcho(text, this.spokenText);
        if (r.isFinal) {
          if (text && !echo) {
            this.cancelSpeech();
            this.cb.onFinal?.(text);
          }
        } else if (!echo) {
          if (text && this.speaking) {
            this.cancelSpeech(); // the user really is talking over her: interrupt
            this.cb.onSpeechStart?.();
          }
          interim += r[0].transcript;
        }
      }
      this.cb.onInterim?.(interim);
    };
    rec.onerror = (e) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      this.listening = false;
      this.cb.onListening?.(false);
      this.cb.onError?.(e.error === 'not-allowed' ? 'microphone-denied' : e.error);
    };
    rec.onend = () => {
      // Chrome ends continuous sessions periodically; restart while the user wants to listen.
      if (this.listening) {
        try {
          rec.start();
        } catch {}
      } else {
        this.cb.onListening?.(false);
      }
    };
    this.listening = true;
    rec.start();
    this.cb.onListening?.(true);
  }

  /** flush: keep the sentence being recognised and deliver it (the user switched the mic off); else drop it now. */
  stopListening({ flush = false } = {}) {
    this.listening = false;
    if (flush) this.recognition?.stop();
    else this.recognition?.abort(); // abort() ends the session now; stop() can take seconds
    this.cb.onInterim?.('');
    this.cb.onListening?.(false);
  }

  /**
   * Speaks `text` with opts.engine: 'browser' (in-extension Kokoro), 'helper' or 'server' (Kokoro over HTTP
   * at opts.ttsUrl) or 'system'. Neural engines fall back to the system voices for whatever they could not say.
   * Sound tags such as [gasp] play pre-rendered clips in place (opts.vocalSounds false drops them instead).
   */
  async speak(text, opts = {}) {
    const items = toSpeechItems(text, opts.vocalSounds !== false);
    if (!items.length) return;
    const token = ++this.speakToken;
    this.spokenText = items.map((it) => it.text ?? '').join(' ');
    const engine = opts.engine ?? (opts.ttsUrl ? 'server' : 'system');
    let synth;
    if (engine === 'browser' && this.browserSynth) {
      synth = (chunk) => this.browserSynth(chunk, { voice: opts.ttsVoice, speed: opts.ttsSpeed });
    } else if ((engine === 'server' || engine === 'helper') && opts.ttsUrl) {
      synth = (chunk, signal) => fetchSpeech(chunk, opts, signal, this.cb.onDebug);
    }
    let rest = items;
    if (synth) {
      let played = 0;
      try {
        await this.#speakChunks(items, synth, token, (n) => (played = n));
        return;
      } catch (e) {
        if (token !== this.speakToken) return; // cancelled meanwhile
        console.warn(`${engine} voice unavailable, using system voice:`, e?.message || e);
        this.cb.onFallback?.(engine, e?.message || String(e));
        rest = items.slice(played);
      }
    }
    if (rest.some((it) => it.sound)) await this.#speakSystemItems(rest, token);
    else this.#speakSystem(rest.map((it) => it.text).join(' '));
  }

  // Synthesizes item i+1 while item i plays, so long replies start speaking after the first sentence.
  async #speakChunks(items, synth, token, onPlayed) {
    const controller = (this.fetchAbort = new AbortController());
    const start = (i) => {
      const p = items[i].sound ? soundUrl(items[i].sound) : synth(items[i].text, controller.signal);
      p.catch(() => {}); // awaited below; avoids an unhandled rejection while audio plays
      return p;
    };
    try {
      let next = start(0);
      // If the first chunk is not ready almost instantly, play a short "mmm"/"hmm" to cover the synthesis time.
      const quick = await Promise.race([next, new Promise((r) => setTimeout(r, FILLER_DELAY_MS))]);
      if (token !== this.speakToken) return;
      if (quick === undefined && !items[0].sound) {
        await this.#play(new URL(`../audio/fillers/${this.#nextFiller()}.wav`, import.meta.url).href).catch(() => {});
      }
      for (let i = 0; i < items.length; i++) {
        const result = await next;
        if (token !== this.speakToken) return;
        if (i + 1 < items.length) next = start(i + 1);
        if (typeof result === 'string') {
          await this.#play(result).catch(() => {}); // a missing clip should not silence the reply
        } else if (result) {
          const url = URL.createObjectURL(result);
          try {
            await this.#play(url);
          } finally {
            URL.revokeObjectURL(url);
          }
        }
        if (token !== this.speakToken) return;
        onPlayed(i + 1);
      }
    } finally {
      if (token === this.speakToken) this.#setSpeaking(false);
    }
  }

  // System voices queue utterances on their own, so clips need each text part to finish first.
  async #speakSystemItems(items, token) {
    try {
      for (const it of items) {
        if (token !== this.speakToken) return;
        if (it.sound) {
          const url = await soundUrl(it.sound);
          if (url && token === this.speakToken) await this.#play(url).catch(() => {});
        } else {
          await this.#speakSystem(it.text);
        }
      }
    } finally {
      if (token === this.speakToken) this.#setSpeaking(false);
    }
  }

  #nextFiller() {
    const options = FILLERS.filter((f) => f !== this.lastFiller);
    return (this.lastFiller = options[Math.floor(Math.random() * options.length)]);
  }

  // Leaves `speaking` on when a clip ends, so the avatar keeps talking between chunks.
  async #play(url) {
    const audio = (this.audio = new Audio(url));
    await new Promise((resolve, reject) => {
      audio.onplaying = () => this.#setSpeaking(true);
      audio.onended = resolve;
      audio.onpause = resolve;
      audio.onerror = () => reject(new Error('Could not play TTS audio.'));
      audio.play().catch(reject);
    }).finally(() => {
      if (this.audio === audio) this.audio = null;
    });
  }

  #speakSystem(text) {
    if (!('speechSynthesis' in self) || !text) return Promise.resolve();
    const voice = pickFemaleVoice(speechSynthesis.getVoices(), this.lang);
    const sentences = text.match(/[^.!?]+[.!?]*\s*/g) ?? [text];
    return new Promise((resolve) => {
      sentences.forEach((s, i) => {
        const u = new SpeechSynthesisUtterance(s.trim());
        u.lang = this.lang;
        if (voice) u.voice = voice;
        u.onstart = () => this.#setSpeaking(true);
        u.onend = u.onerror = () => {
          if (!speechSynthesis.speaking && !speechSynthesis.pending) this.#setSpeaking(false);
          if (i === sentences.length - 1) resolve();
        };
        speechSynthesis.speak(u);
      });
    });
  }

  cancelSpeech() {
    this.speakToken++;
    this.fetchAbort?.abort();
    if (this.audio) {
      this.audio.pause();
      this.audio = null;
    }
    if ('speechSynthesis' in self) speechSynthesis.cancel();
    this.#setSpeaking(false);
  }

  // True while she is speaking and for a short tail after, since recognition lags behind the audio.
  #assistantAudible() {
    return this.speaking || Date.now() < this.spokenUntil;
  }

  #setSpeaking(v) {
    if (!v && this.speaking) this.spokenUntil = Date.now() + 1500;
    if (this.speaking === v) return;
    this.speaking = v;
    this.cb.onSpeaking?.(v);
  }
}
