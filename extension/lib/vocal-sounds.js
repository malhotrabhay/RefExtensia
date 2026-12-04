// Vocal sounds ([gasp], [sigh], [laugh], [mm]…) in spoken replies. The clips are pre-rendered with
// Inflect Mini v3 by scripts/generate_vocal_sounds.py and played between speech chunks by any voice engine.

export const SOUND_TAGS = ['laugh', 'sigh', 'gasp', 'cough', 'yawn', 'inhale', 'exhale', 'clear_throat', 'mm', 'hmm', 'mmm'];
const ALIASES = { throat_clear: 'clear_throat', mmhm: 'mm', 'mm-hmm': 'mm', mmhmm: 'mm' };
const TAG = new RegExp(`\\[\\s*(${[...SOUND_TAGS, ...Object.keys(ALIASES)].map((t) => t.replace('-', '\\-').replace('_', '[_ ]')).join('|')})\\s*\\]`, 'gi');

export const SOUND_PROMPT = `Always include exactly one vocal sound in "say", written as a tag on its own: ${SOUND_TAGS.map((t) => `[${t}]`).join(' ')}. Example: "[gasp] That's a great deal!" Pick the one that fits the mood. Never use them in other fields.`;

function canonical(name) {
  const key = name.trim().toLowerCase().replace(/\s+/g, '_');
  return ALIASES[key] ?? (SOUND_TAGS.includes(key) ? key : null);
}

/** Splits text into [{ text }] and [{ sound }] parts in reading order. */
export function parseSpeech(text) {
  const parts = [];
  let last = 0;
  const pushText = (s) => {
    const t = s.replace(/\s+/g, ' ').trim();
    if (t && /[\p{L}\p{N}]/u.test(t)) parts.push({ text: t });
  };
  for (const m of String(text ?? '').matchAll(TAG)) {
    pushText(text.slice(last, m.index));
    const sound = canonical(m[1]);
    if (sound) parts.push({ sound });
    last = m.index + m[0].length;
  }
  pushText(String(text ?? '').slice(last));
  return parts;
}

/** Text for display or for voices that cannot play clips: tags removed, spacing tidied. */
export function stripSoundTags(text) {
  return String(text ?? '')
    .replace(TAG, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([,.!?;:])/g, '$1')
    .replace(/^ +| +$/gm, '');
}

let manifestPromise;
const lastVariant = {};

/** URL of a clip for `tag`, avoiding the variant used last time; null if the pack lacks it. */
export async function soundUrl(tag) {
  manifestPromise ??= fetch(new URL('../sounds/sounds.json', import.meta.url))
    .then((r) => (r.ok ? r.json() : { voices: {} }))
    .catch(() => ({ voices: {} }));
  const { voices } = await manifestPromise;
  const [voice, files] = Object.entries(voices ?? {})[0] ?? [];
  const clips = files?.[tag] ?? [];
  if (!clips.length) return null;
  const choices = clips.length > 1 ? clips.filter((c) => c !== lastVariant[tag]) : clips;
  const clip = (lastVariant[tag] = choices[Math.floor(Math.random() * choices.length)]);
  return new URL(`../sounds/${voice}/${clip}`, import.meta.url).href;
}

/** Guarantees a reply carries one sound tag: keeps the model's own, otherwise prepends one matching the tone. */
export function ensureSoundTag(text) {
  const t = String(text ?? '');
  if (!t.trim() || parseSpeech(t).some((p) => p.sound)) return t;
  const tag = /\?\s*$/.test(t) ? 'hmm' : /!\s*$/.test(t) ? 'laugh' : 'mm';
  return `[${tag}] ${t}`;
}
