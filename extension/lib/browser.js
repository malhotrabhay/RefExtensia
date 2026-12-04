const PROTECTED = /^(chrome|chrome-extension|chrome-untrusted|chrome-search|edge|about|devtools|view-source|moz-extension):/i;
const PROTECTED_HOSTS = /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i;

export class AccessError extends Error {
  name = 'AccessError';
  constructor(origin) {
    super(`The extension does not have access to ${origin}.`);
    this.origin = origin;
  }
}

export function isRestricted(url) {
  return !url || PROTECTED.test(url) || PROTECTED_HOSTS.test(url);
}

export function originPattern(url) {
  const u = new URL(url);
  return `${u.protocol}//${u.host}/*`;
}

function toInfo(t) {
  return {
    id: t.id,
    title: t.title || '',
    url: t.url || t.pendingUrl || '',
    active: t.active,
    windowId: t.windowId,
    restricted: isRestricted(t.url || t.pendingUrl),
  };
}

async function run(tabId, func, args = [], frameId) {
  // frameId targets one iframe; the Azure portal renders its resource lists inside iframes.
  const target = frameId ? { tabId, frameIds: [frameId] } : { tabId };
  try {
    await chrome.scripting.executeScript({ target, files: ['content/page-agent.js'] });
    const [res] = await chrome.scripting.executeScript({ target, func, args });
    return res?.result;
  } catch (e) {
    const msg = String(e?.message || e);
    if (/cannot access|permission|extension manifest must request/i.test(msg)) {
      const tab = await chrome.tabs.get(tabId);
      let origin = tab.url;
      try {
        origin = originPattern(tab.url);
      } catch {}
      throw new AccessError(origin);
    }
    throw e;
  }
}

export const browser = {
  async listTabs() {
    const tabs = await chrome.tabs.query({ lastFocusedWindow: true });
    const others = await chrome.tabs.query({ lastFocusedWindow: false });
    return [...tabs, ...others].map(toInfo);
  },

  snapshot: (tabId, frameId) => run(tabId, () => window.__extenxia.snapshot(), [], frameId),

  hasAccess: (pattern) => chrome.permissions.contains({ origins: [pattern] }),

  /** Snapshots the top page and every iframe the extension may read: [{ frameId, snap }]. */
  async snapshotFrames(tabId) {
    const target = { tabId, allFrames: true };
    await chrome.scripting.executeScript({ target, files: ['content/page-agent.js'] }).catch(() => {});
    const res = await chrome.scripting.executeScript({ target, func: () => window.__extenxia?.snapshot() }).catch(() => []);
    return res.filter((r) => r?.result).map((r) => ({ frameId: r.frameId, snap: r.result }));
  },

  async act(tabId, action, frameId) {
    try {
      const res = await run(tabId, (a) => window.__extenxia.act(a), [action], frameId);
      return res ?? { ok: true, message: 'Done.' };
    } catch (e) {
      if (e?.name === 'AccessError') throw e;
      // The page navigated while acting (e.g. a link click); the action itself succeeded.
      if (/frame with id|removed|context invalidated|No tab/i.test(e?.message)) return { ok: true, message: 'Action triggered a page change.' };
      throw e;
    }
  },

  async navigate(tabId, url) {
    await chrome.tabs.update(tabId, { url });
    await this.settle(tabId);
  },

  // searches: list the user's web-search queries (read from search-result URLs) instead of page visits.
  async history(text = '', { days, searches = false, maxResults = 40 } = {}) {
    const startTime = days > 0 ? Date.now() - Math.min(days, 365) * 86_400_000 : 0;
    const items = await chrome.history.search({ text: searches ? '' : text, maxResults: searches ? 1000 : maxResults, startTime });
    const fmt = (h) => new Date(h.lastVisitTime).toISOString().slice(0, 16).replace('T', ' ');
    if (!searches) return items.map((h) => ({ title: h.title || '', url: h.url, visited: fmt(h) }));
    const out = [];
    const seen = new Set();
    for (const h of items) {
      let u;
      try {
        u = new URL(h.url);
      } catch {
        continue;
      }
      const q = /(^|\.)(google|bing|duckduckgo|ecosia|brave|yahoo|youtube|startpage)\./i.test(u.hostname)
        ? u.searchParams.get('q') || u.searchParams.get('search_query') || u.searchParams.get('p')
        : null;
      const key = q?.toLowerCase();
      if (!q || seen.has(key)) continue;
      if (text && !key.includes(String(text).toLowerCase())) continue;
      seen.add(key);
      out.push({ title: q, url: u.origin, visited: fmt(h), query: q });
      if (out.length >= maxResults) break;
    }
    return out;
  },

  async openTab(url) {
    const tab = await chrome.tabs.create({ url, active: true });
    await this.settle(tab.id);
    return tab.id;
  },

  /** Plays a vocals-only version of a song in a new tab that is never activated. */
  async playSong(query) {
    const search = `https://www.youtube.com/results?search_query=${encodeURIComponent(`${query} vocals only acapella no instrumental`)}`;
    const tab = await chrome.tabs.create({ url: search, active: false });
    await this.settle(tab.id);
    const hit = await run(tab.id, async () => {
      for (let i = 0; i < 20; i++) {
        const a = document.querySelector('ytd-video-renderer a#video-title');
        if (a?.href) return { href: a.href, title: a.textContent.trim() };
        await new Promise((r) => setTimeout(r, 500));
      }
      return null;
    });
    if (!hit) return { ok: false, error: 'No video found.' };
    await chrome.tabs.update(tab.id, { url: hit.href, active: false });
    await this.settle(tab.id);
    // Unmuted autoplay can be blocked in a tab the user never touched; fall back to muted so it at least plays.
    const played = await run(tab.id, async () => {
      for (let i = 0; i < 20; i++) {
        const v = document.querySelector('video');
        if (v) {
          try { await v.play(); return 'playing'; } catch { v.muted = true; try { await v.play(); return 'muted'; } catch {} }
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      return null;
    });
    if (!played) return { ok: false, error: 'The video would not start.' };
    return { ok: true, tabId: tab.id, title: hit.title + (played === 'muted' ? ' (muted by the browser; unmute that tab)' : '') };
  },

  async switchTab(tabId) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  },

  closeTab: (tabId) => chrome.tabs.remove(tabId),

  screenshot: async (tabId) => {
    const tab = await chrome.tabs.get(tabId);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 60 });
    return downscaleImage(dataUrl);
  },

  /** Resolve once the tab has finished loading (or after a timeout), then let the page settle briefly. */
  settle(tabId, timeoutMs = 8000) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        clearTimeout(timer);
        setTimeout(resolve, 400);
      };
      const onUpdated = (id, info) => {
        if (id === tabId && info.status === 'complete') finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      chrome.tabs.onUpdated.addListener(onUpdated);
      // A just-issued click may not have started loading yet; give it a moment before trusting "complete".
      setTimeout(async () => {
        try {
          const t = await chrome.tabs.get(tabId);
          if (t.status === 'complete') finish();
        } catch {
          finish();
        }
      }, 300);
    });
  },
};

/** Shrink a screenshot to fit 512x512 (aspect kept) and re-encode as JPEG q85 to cut vision tokens. */
async function downscaleImage(dataUrl, max = 512) {
  try {
    const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
    const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return `data:image/jpeg;base64,${btoa(bin)}`;
  } catch {
    return dataUrl;
  }
}
