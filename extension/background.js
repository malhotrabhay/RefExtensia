// Service worker: owns the agent, relays state to the on-page overlays (one port
// per tab) and brokers the offscreen host (on-device model + speech).
import { stripSoundTags } from './lib/vocal-sounds.js';
import { Agent } from './lib/agent.js';
import { browser, isRestricted, originPattern } from './lib/browser.js';
import { createLlm } from './lib/llm.js';
import { loadSettings, normalizeSettings } from './lib/settings.js';
import { helperCommand } from './lib/voice-helper.js';

const MAX_TRANSCRIPT = 200;
let settings = normalizeSettings();
const state = { transcript: [], status: 'idle', listening: false, speaking: false, interim: '', emotion: 'neutral' };
const ports = new Set();
const cards = new Map();
const pendingAccess = new Map();
const MAX_DEBUG_EVENTS = 300;
const debugEvents = [];
let cardSeq = 0;

// ---------- overlay ports ----------

function recordDebug(event) {
  if (!event || !['api', 'llm', 'error', 'speech', 'agent'].includes(event.category)) return;
  const entry = {
    id: crypto.randomUUID(),
    time: new Date().toISOString(),
    category: event.category,
    phase: String(event.phase || '').slice(0, 20),
    ...(event.label ? { label: String(event.label).slice(0, 100) } : {}),
    ...(event.method ? { method: String(event.method).slice(0, 10) } : {}),
    ...(event.url ? { url: safeDebugUrl(event.url) } : {}),
    ...(event.model ? { model: String(event.model).slice(0, 100) } : {}),
    ...(event.provider ? { provider: String(event.provider).slice(0, 40) } : {}),
    ...(event.role ? { role: String(event.role).slice(0, 40) } : {}),
    ...(Number.isFinite(event.status) ? { status: event.status } : {}),
    ...(Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}),
    ...(event.message ? { message: safeDebugMessage(event.message) } : {}),
  };
  // Also visible in chrome://extensions > Extenxia > service worker > Inspect > Console.
  (entry.phase === 'error' ? console.error : console.debug)(`[Extenxia ${entry.category}]`, entry);
  debugEvents.push(entry);
  if (debugEvents.length > MAX_DEBUG_EVENTS) debugEvents.shift();
  chrome.storage.session.set({ debugEvents });
  if (settings.logToFile) {
    // Fire and forget: a missing log server must never affect the assistant.
    fetch('http://127.0.0.1:8787/log', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(entry) }).catch(() => {});
  }
  broadcast({ t: 'debug-event', event: entry });
}

function safeDebugUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return 'unknown';
  }
}

function safeDebugMessage(value) {
  let message = String(value).slice(0, 500);
  const secrets = [settings.apiKey, helperServer?.token].filter(Boolean);
  for (const secret of secrets) message = message.replaceAll(secret, '[redacted]');
  return message
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:token|key|api_key)=)[^&\s]+/gi, '$1[redacted]');
}

const broadcast = (msg) => {
  for (const p of ports) {
    try {
      p.postMessage(msg);
    } catch {}
  }
};
const portForTab = (tabId) => [...ports].find((p) => p.sender?.tab?.id === tabId);

function snapshotState() {
  return { t: 'state', ...state, cards: [...cards.values()].map((c) => c.card), debugEvents };
}

let persistTimer;
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    chrome.storage.session.set({ persisted: { transcript: state.transcript, history: agent.history, notes: agent.notes } });
  }, 300);
}

function addMessage(kind, text) {
  const msg = { kind, text };
  state.transcript.push(msg);
  if (state.transcript.length > MAX_TRANSCRIPT) state.transcript.shift();
  broadcast({ t: 'add', msg });
  persist();
}

// ---------- offscreen host ----------

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen/host.html',
    reasons: ['USER_MEDIA'],
    justification: 'Run the on-device model and speech recognition/synthesis for the assistant.',
  });
}

async function toOffscreen(message) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: 'offscreen', ...message });
}

async function chromeGenerate({ system, prompt, schema, signal }) {
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  signal?.addEventListener('abort', () => toOffscreen({ type: 'llm-abort', id }).catch(() => {}), { once: true });
  const res = await toOffscreen({ type: 'llm', id, system, prompt, schema });
  if (res?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (!res || res.error) throw new Error(res?.error || 'The on-device model host did not respond.');
  return res.text;
}

// ---------- voice ----------

// The helper's server exits after 30 idle minutes; reuse its address while it was used recently.
const HELPER_REUSE_MS = 10 * 60 * 1000;
let helperServer;

async function ensureHelperServer() {
  if (helperServer && Date.now() - helperServer.at < HELPER_REUSE_MS) {
    helperServer.at = Date.now();
    return helperServer;
  }
  const { url, token } = await helperCommand('start');
  return (helperServer = { url, token, at: Date.now() });
}

async function speak(text) {
  const msg = { type: 'speak', text, lang: settings.language, vocalSounds: settings.vocalSounds, engine: settings.voiceEngine, ttsVoice: settings.ttsVoice, ttsSpeed: settings.ttsSpeed };
  if (msg.engine === 'server') msg.ttsUrl = settings.ttsUrl;
  if (msg.engine === 'helper') {
    try {
      const server = await ensureHelperServer();
      msg.ttsUrl = server.url;
      msg.ttsToken = server.token;
    } catch (e) {
      recordDebug({ category: 'error', phase: 'error', label: 'Voice helper', message: e?.message || String(e) });
      console.warn('Voice helper unavailable, using system voice:', e?.message || e);
      msg.engine = 'system';
    }
  }
  await toOffscreen(msg);
}

// ---------- agent UI adapter ----------

const ui = {
  say(text) {
    recordDebug({ category: 'agent', phase: 'reply', label: 'Reply', message: stripSoundTags(text) });
    addMessage('assistant', stripSoundTags(text));
    if (settings.speakReplies) speak(text).catch(() => {});
  },
  intent(intent) {
    recordDebug({ category: 'agent', phase: 'intent', label: `Understood as: ${intent}` });
  },
  status(status) {
    recordDebug({ category: 'agent', phase: 'status', label: `Status: ${status}` });
    state.status = status;
    broadcast({ t: 'status', status });
  },
  emotion(emotion) {
    state.emotion = emotion;
    broadcast({ t: 'emotion', emotion });
  },
  action(text) {
    recordDebug({ category: 'agent', phase: 'action', label: 'Action', message: text });
    addMessage('action', `→ ${text}`);
  },
  error(text) {
    recordDebug({ category: 'error', phase: 'error', label: 'Extension error', message: text });
    addMessage('error', text);
  },

  confirm(what) {
    if (!ports.size) return false; // nobody can see the question
    const id = ++cardSeq;
    const card = { id, text: `${what}?`, buttons: [{ label: 'Allow', value: 'allow', primary: true }, { label: 'Cancel', value: 'cancel' }] };
    return new Promise((resolve) => {
      cards.set(id, { card, resolve });
      broadcast({ t: 'card', card });
    });
  },

  async requestAccess(origin) {
    let pattern;
    try {
      pattern = origin.includes('*') ? origin : originPattern(origin);
    } catch {
      return false;
    }
    // The prompt is its own window: permission requests need a gesture in an extension page,
    // and the tab that needs access may not be running an overlay.
    const win = await chrome.windows.create({
      url: chrome.runtime.getURL(`permissions/grant.html?pattern=${encodeURIComponent(pattern)}`),
      type: 'popup',
      width: 440,
      height: 220,
      focused: true,
    });
    return new Promise((resolve) => pendingAccess.set(win.id, { resolve, pattern }));
  },

  memoryChanged(memory) {
    chrome.storage.local.set({ memory });
  },

  workflowChanged(saved) {
    chrome.storage.session.set({ workflow: saved });
  },

  watchesChanged(watches) {
    chrome.storage.session.set({ watches });
  },

  cancelPrompts() {
    for (const [id, { resolve }] of cards) {
      resolve(false);
      broadcast({ t: 'card-remove', id });
    }
    cards.clear();
    for (const id of pendingAccess.keys()) chrome.windows.remove(id).catch(() => {});
  },
};

chrome.windows.onRemoved.addListener(async (id) => {
  const pending = pendingAccess.get(id);
  if (!pending) return;
  pendingAccess.delete(id);
  const ok =
    (await chrome.permissions.contains({ origins: [pending.pattern] })) ||
    (await chrome.permissions.contains({ origins: ['<all_urls>'] }));
  pending.resolve(ok);
});

const llm = createLlm(() => settings, { chromeGenerate, onDebug: recordDebug });
const agent = new Agent({ llm, browser, ui, settings: () => settings });

const ready = (async () => {
  settings = await loadSettings();
  const { debugEvents: savedDebugEvents = [] } = await chrome.storage.session.get('debugEvents');
  debugEvents.push(...savedDebugEvents.slice(-MAX_DEBUG_EVENTS));
  const { persisted } = await chrome.storage.session.get('persisted');
  if (persisted) {
    state.transcript = persisted.transcript ?? [];
    agent.history = persisted.history ?? [];
    agent.notes = persisted.notes ?? {};
  }
  // Permanent memory lives in local storage so it survives browser restarts and extension reloads.
  const { workflow, watches } = await chrome.storage.session.get(['workflow', 'watches']);
  agent.restoreWorkflow(workflow);
  agent.watches = watches ?? {};
  agent.memory = (await chrome.storage.local.get('memory')).memory ?? {};
})();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) settings = normalizeSettings(changes.settings.newValue);
});

function submit(text) {
  text = String(text ?? '').trim();
  if (!text) return;
  toOffscreen({ type: 'cancel-speech' }).catch(() => {});
  addMessage('user', text);
  agent.submit(text).catch((e) => ui.error(e?.message || String(e)));
}

// Watched tabs are re-indexed in the background so "open X from that tab" sees fresh links.
chrome.alarms.create('refresh-watches', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'refresh-watches') return;
  await ready;
  agent.refreshWatches().catch(() => {});
});

// ---------- overlay lifecycle ----------

const isEnabled = async () => (await chrome.storage.local.get('overlayEnabled')).overlayEnabled === true;

async function inject(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (isRestricted(tab.url) || portForTab(tabId)) return false;
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content/overlay.js'] });
    return true;
  } catch {
    return false; // no access to this site yet
  }
}

async function follow(tabId) {
  if (await isEnabled()) inject(tabId);
}

chrome.action.onClicked.addListener(async (tab) => {
  await chrome.storage.local.set({ overlayEnabled: true });
  const existing = portForTab(tab.id);
  if (existing) existing.postMessage({ t: 'toggle-panel' });
  else {
    await chrome.storage.local.set({ overlayOpen: true });
    if (!(await inject(tab.id))) flashUnavailable(tab.id);
  }
});

// Clicking the icon on a page we cannot run on (chrome://, Web Store, New Tab) would otherwise do nothing.
function flashUnavailable(tabId) {
  chrome.action.setBadgeBackgroundColor({ color: '#e5484d', tabId });
  chrome.action.setBadgeText({ text: '!', tabId });
  chrome.action.setTitle({ title: 'Extenxia cannot run on this page. Open a regular website (http/https) and click again.', tabId });
  setTimeout(() => {
    chrome.action.setBadgeText({ text: '', tabId }).catch(() => {});
    chrome.action.setTitle({ title: 'Show / hide Extenxia', tabId }).catch(() => {});
  }, 4000);
}
chrome.tabs.onActivated.addListener(({ tabId }) => follow(tabId));
chrome.tabs.onUpdated.addListener((tabId, info) => info.status === 'complete' && follow(tabId));

async function disableOverlay() {
  await chrome.storage.local.set({ overlayEnabled: false });
  state.listening = false;
  toOffscreen({ type: 'mic-stop' }).catch(() => {});
  broadcast({ t: 'remove' });
}

chrome.runtime.onConnect.addListener(async (port) => {
  if (port.name !== 'overlay') return;
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
  await ready;
  port.postMessage(snapshotState());
  port.onMessage.addListener(async (msg) => {
    await ready;
    switch (msg.t) {
      case 'debug-clear':
        debugEvents.length = 0;
        chrome.storage.session.set({ debugEvents });
        broadcast({ t: 'debug-clear' });
        return;
      case 'submit':
        return submit(msg.text);
      case 'stop':
        agent.stop();
        return toOffscreen({ type: 'cancel-speech' }).catch(() => {});
      case 'card': {
        const entry = cards.get(msg.id);
        if (!entry) return;
        cards.delete(msg.id);
        entry.resolve(msg.value === 'allow');
        return broadcast({ t: 'card-remove', id: msg.id });
      }
      case 'mic':
        return toOffscreen(msg.on ? { type: 'mic-start', lang: settings.language } : { type: 'mic-stop' }).catch((e) =>
          ui.error(`Could not start the microphone: ${e.message}`),
        );
      case 'options':
        return chrome.runtime.openOptionsPage();
      case 'disable':
        return disableOverlay();
    }
  });
});

// ---------- messages from the offscreen host ----------

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target !== 'background') return;
  switch (msg.type) {
    case 'debug-event':
      return recordDebug(msg.event);
    case 'final':
      recordDebug({ category: 'speech', phase: 'sent', label: 'Heard you, sending to the assistant', message: msg.text });
      state.interim = '';
      broadcast({ t: 'interim', text: '' });
      return submit(msg.text);
    case 'interim':
      state.interim = msg.text;
      return broadcast({ t: 'interim', text: msg.text });
    case 'listening':
      state.listening = msg.on;
      return broadcast({ t: 'listening', on: msg.on });
    case 'speaking':
      state.speaking = msg.on;
      return broadcast({ t: 'speaking', on: msg.on });
    case 'tts-fallback':
      if (msg.engine === 'helper') helperServer = undefined; // stopped or restarted; ask the helper again next time
      return;
    case 'progress':
      return broadcast({ t: 'note', text: `Downloading model… ${Math.round(msg.loaded * 100)}%` });
    case 'mic-error':
      if (msg.error === 'microphone-denied') {
        ui.error('Microphone access is needed. A tab will open so you can allow it, then try again.');
        chrome.tabs.create({ url: chrome.runtime.getURL('permissions/mic.html') });
      } else ui.error(`Speech recognition error: ${msg.error}`);
  }
});
