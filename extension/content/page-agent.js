// Injected on demand by lib/browser.js. Builds a compact accessibility-style
// snapshot of the page and performs element actions. Idempotent.
(() => {
  if (window.__extenxia) return;

  const INTERACTIVE = [
    'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary',
    '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=menuitem]',
    '[role=tab]', '[role=option]', '[role=switch]', '[role=combobox]', '[role=textbox]',
    '[role=searchbox]', '[onclick]', '[tabindex]:not([tabindex="-1"])',
    '[contenteditable=""]', '[contenteditable=true]',
  ].join(',');
  const MAX_ELEMENTS = 150;
  const MAX_TEXT = 4000;
  const ALLOWED_KEYS = new Set([
    'Enter', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp', 'Home', 'End',
  ]);

  let elements = [];

  const clean = (s, max = 80) => {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  };

  function isVisible(el) {
    if (!el.isConnected) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false;
    // Styled checkboxes/radios are often fully transparent but still operable.
    if (el.tagName !== 'INPUT' && parseFloat(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  }

  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
      if (t === 'checkbox' || t === 'radio') return t;
      if (t === 'search') return 'searchbox';
      if (t === 'range') return 'slider';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return 'clickable';
  }

  function nameOf(el) {
    const aria = el.getAttribute('aria-label');
    if (aria && clean(aria)) return clean(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ');
      if (clean(t)) return clean(t);
    }
    if (el.labels && el.labels.length) {
      const t = [...el.labels].map((l) => l.textContent).join(' ');
      if (clean(t)) return clean(t);
    }
    if (el.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type)) {
      if (el.value) return clean(el.value);
    }
    if (el.tagName === 'IMG' && el.alt) return clean(el.alt);
    const text = clean(el.innerText || el.textContent);
    if (text) return text;
    const img = el.querySelector?.('img[alt]');
    if (img && clean(img.alt)) return clean(img.alt);
    return clean(el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('name') || '') || iconName(el);
  }

  // Icon-only controls (pencil, heart, trash...) carry their meaning in markup, not text.
  const ICON_WORDS = [
    [/pencil|edit|compose|write|rename/, 'edit'], [/trash|bin|delete|remove|discard|dustbin/, 'delete'],
    [/heart|thumb|like|upvote|favou?rite|reaction/, 'like'], [/star|bookmark|save|pin/, 'save/favorite'],
    [/gear|cog|settings?|preferences?|tune/, 'settings'], [/ellipsis|kebab|meatball|more|dots|overflow|menu|hamburger/, 'more options/menu'],
    [/share|send|forward|paper-?plane/, 'share/send'], [/search|magnif/, 'search'], [/close|cross|dismiss|times|xmark|cancel/, 'close'],
    [/plus|add|new|create/, 'add'], [/download/, 'download'], [/upload|attach|paperclip/, 'upload/attach'],
    [/copy|duplicate|clone/, 'copy'], [/comment|chat|reply|message/, 'comment/reply'], [/refresh|reload|sync/, 'refresh'],
    [/back|prev|arrow-?left|chevron-?left/, 'back/previous'], [/next|arrow-?right|chevron-?right|forward/, 'next'],
    [/info|help|question/, 'info/help'], [/mic|microphone|record/, 'microphone'], [/play|pause|volume|mute/, 'media control'],
    [/filter|sort/, 'filter/sort'], [/eye|view|visibility/, 'view'], [/lock|unlock/, 'lock'], [/home/, 'home'], [/bell|notification/, 'notifications'],
  ];

  function iconName(el) {
    const bits = [];
    const add = (v) => v && bits.push(String(v));
    const nodes = [el, ...el.querySelectorAll('svg, i, span, img, use, [class*="icon" i], [data-icon-name]')].slice(0, 8);
    for (const n of nodes) {
      add(n.getAttribute?.('aria-label'));
      add(n.getAttribute?.('data-icon') || n.getAttribute?.('data-icon-name') || n.getAttribute?.('data-testid') || n.getAttribute?.('data-automation-id') || n.getAttribute?.('data-tooltip') || n.getAttribute?.('data-original-title') || n.getAttribute?.('mattooltip'));
      add(n.getAttribute?.('xlink:href') || n.getAttribute?.('href'));
      if (n.tagName?.toLowerCase() === 'svg') add(n.querySelector('title, desc')?.textContent);
      add(typeof n.className === 'string' ? n.className : n.className?.baseVal);
    }
    add(el.id);
    const raw = bits.join(' ').toLowerCase().replace(/[^a-z0-9\s_-]+/g, ' ');
    const hit = ICON_WORDS.find(([re]) => re.test(raw));
    const word = (raw.match(/(?:icon|fa|bi|mdi|ms-icon|ri|ph|lucide|feather|glyphicon)[-_]+(?!(?:fw|lg|sm|xs|solid|regular|brands|light|duotone)\b)([a-z0-9]+)/) || [])[1];
    const label = hit ? `${hit[1]}${word && !hit[1].includes(word) ? ` (${word})` : ''}` : word;
    const row = el.closest?.('li, article, tr, [role=row], [role=listitem], [role=article]');
    let place = '';
    if (row) {
      // Only the row's own text, not the labels of its other buttons.
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t && place.length < 30; t = walker.nextNode()) {
        if (!t.parentElement?.closest('button, [role=button], a[role=button]')) place = clean(`${place} ${t.textContent}`, 30);
      }
    }
    let nth = '';
    if (row) {
      const bare = [...row.querySelectorAll('button, [role=button]')].filter((b) => !clean(b.innerText || b.textContent) && !b.getAttribute('aria-label'));
      const k = bare.indexOf(el);
      if (k >= 0 && bare.length > 1) nth = ` #${k + 1} of ${bare.length}`;
    }
    const where = `${place ? ` in "${place}"` : ''}${nth}`;
    if (label) return clean(`${label} icon${where}`);
    return el.querySelector?.('svg, i') ? clean(`unlabeled icon button${where}`) : '';
  }

  function collect(root, out, depth = 0) {
    root.querySelectorAll(INTERACTIVE).forEach((el) => out.add(el));
    if (depth > 5) return;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) collect(el.shadowRoot, out, depth + 1);
    }
  }

  function describe(el) {
    const role = roleOf(el);
    const info = { role, name: nameOf(el) };
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      info.type = (el.type || 'text').toLowerCase();
      if (info.type === 'checkbox' || info.type === 'radio') info.checked = el.checked;
      else info.value = info.type === 'password' ? (el.value ? '••••' : '') : clean(el.value, 60);
      if (el.placeholder) info.placeholder = clean(el.placeholder, 40);
    } else if (tag === 'textarea') {
      info.value = clean(el.value, 60);
    } else if (tag === 'select') {
      info.value = clean(el.selectedOptions[0]?.textContent, 40);
      info.options = [...el.options].slice(0, 12).map((o) => clean(o.textContent, 30));
    } else if (el.isContentEditable) {
      info.value = clean(el.textContent, 60);
    }
    if (tag === 'a' && el.href) info.href = clean(el.href, 100);
    // Azure resource links are long; keep the tail (provider type and name) that identifies the resource.
    if (tag === 'a' && /\/providers\//i.test(el.href)) info.resource = clean(el.href.replace(/^.*?\/providers\//i, ''), 120);
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') info.disabled = true;
    const pressed = el.getAttribute('aria-pressed');
    if (pressed === 'true' || pressed === 'false') info.pressed = pressed === 'true';
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) info.expanded = expanded === 'true';
    return info;
  }

  // True when the element sits inside an open modal, including across shadow roots (LinkedIn's apply dialog).
  function inDialog(el) {
    for (let n = el; n; n = n.parentNode ?? n.host) {
      if (n.nodeType === 1 && (n.getAttribute('role') === 'dialog' || n.getAttribute('role') === 'alertdialog' || n.getAttribute('aria-modal') === 'true' || n.tagName === 'DIALOG')) return true;
    }
    return false;
  }

  // Feeds and web apps often scroll an inner container while the window itself cannot scroll.
  function scroller() {
    const root = document.scrollingElement || document.documentElement;
    if (root.scrollHeight - innerHeight > 8) return root;
    let best = null;
    let bestArea = 0;
    const stack = [document];
    while (stack.length) {
      const node = stack.pop();
      for (const el of node.querySelectorAll('*')) {
        if (el.shadowRoot) stack.push(el.shadowRoot);
        if (el.scrollHeight - el.clientHeight <= 8) continue;
        const oy = getComputedStyle(el).overflowY;
        if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
        const r = el.getBoundingClientRect();
        const area = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)) * Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
        if (area > bestArea) {
          best = el;
          bestArea = area;
        }
      }
    }
    return bestArea > innerWidth * innerHeight * 0.15 ? best : root;
  }

  const isRoot = (s) => s === document.scrollingElement || s === document.documentElement || s === document.body;
  const viewH = (s) => (isRoot(s) ? innerHeight : s.clientHeight);
  const posOf = (s) => (isRoot(s) ? scrollY : s.scrollTop);
  const maxOf = (s) => Math.max(0, s.scrollHeight - viewH(s));
  const scrollToPos = (s, top) => (isRoot(s) ? scrollTo({ top }) : s.scrollTo({ top }));

  function snapshot() {
    const found = new Set();
    collect(document, found);
    const candidates = [...found].filter((el) => isVisible(el));
    const withMeta = candidates
      .map((el) => ({ el, vp: inViewport(el), info: describe(el) }))
      .filter((c) => c.info.name || c.info.value || c.info.placeholder || c.info.role !== 'clickable');
    // An open dialog is where the user's attention is: list its controls first.
    const modal = withMeta.filter((c) => inDialog(c.el));
    const rest = withMeta.filter((c) => !modal.includes(c));
    const ordered = [...modal, ...rest.filter((c) => c.vp), ...rest.filter((c) => !c.vp)].slice(0, MAX_ELEMENTS);

    // Tag elements so the agent addresses them by id, never by generated selectors.
    elements.forEach((el) => el.removeAttribute?.('data-agent-id'));
    elements = ordered.map((c) => c.el);
    elements.forEach((el, i) => el.setAttribute('data-agent-id', String(i + 1)));
    const list = ordered.map((c, i) => ({ id: i + 1, ...c.info, offscreen: !c.vp || undefined }));

    const sc = scroller();
    return {
      url: location.href,
      title: document.title,
      scroll: { y: Math.round(posOf(sc)), max: Math.round(maxOf(sc)) },
      elements: list,
      truncated: withMeta.length > MAX_ELEMENTS,
      text: clean(document.body?.innerText || '', MAX_TEXT),
    };
  }

  function resolve(id) {
    const el = elements[Number(id) - 1];
    if (!el) return { error: `No element with id ${id}. Read the page again.` };
    if (!el.isConnected) return { error: `Element ${id} is gone; the page changed. Read the page again.` };
    return { el };
  }

  function fire(el, type, init = {}) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, ...init }));
  }

  const BUTTON = 'button, [role="button"]';

  // Always act on the outer button, never an inner svg/use/span that could bubble into a parent link.
  const outerButton = (el) => el.closest?.(BUTTON) ?? el;

  // Full pointer sequence on the element itself; no navigation, no bare click().
  function pressElement(el) {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    el.focus?.({ preventScroll: true });
    const r = el.getBoundingClientRect();
    const pos = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view: window, pointerType: 'mouse', isPrimary: true, ...pos }));
    }
    el.click();
  }

  // Cheap fingerprint to tell whether a click did anything: address, page size and the control's own state.
  function pageSignature(el) {
    return [location.href, document.body?.textContent.length, document.getElementsByTagName('*').length, el.isConnected,
      el.getAttribute('aria-pressed'), el.getAttribute('aria-expanded'), el.getAttribute('aria-checked'), el.checked].join('|');
  }

  // Finds un-pressed Like buttons by accessible name only (LinkedIn class names are obfuscated).
  function findLikeButtons() {
    return [...document.querySelectorAll(BUTTON)].filter((el) => {
      if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const label = (el.getAttribute('aria-label') || '').trim().toLowerCase();
      if (!label || label.startsWith('unlike')) return false;
      if (!(label.includes('react like') || label.startsWith('like'))) return false;
      return el.getAttribute('aria-pressed') !== 'true';
    });
  }

  // Programmatic key events never move focus, so Tab order is emulated: native tabbables plus tabindex>=0.
  const TABBABLE = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [tabindex], [contenteditable=""], [contenteditable=true]';
  const tabbables = () =>
    [...document.querySelectorAll(TABBABLE)].filter(
      (el) => isVisible(el) && !el.disabled && el.getAttribute('aria-hidden') !== 'true' && !(el.tabIndex < 0),
    );
  const RISKY = /\b(buy|purchase|pay|place order|order now|checkout|delete|remove|submit|send|confirm|subscribe|sign out|log out|transfer|book|donate|apply|post|publish)\b/i;

  function focusRing(el) {
    document.querySelectorAll('[data-agent-focus]').forEach((n) => {
      n.style.outline = n.dataset.agentFocus;
      n.removeAttribute('data-agent-focus');
    });
    el.dataset.agentFocus = el.style.outline;
    el.style.outline = '2px solid #7c5cff';
  }

  function describeFocus(el) {
    const pressed = el.getAttribute('aria-pressed');
    return `${roleOf(el)} "${nameOf(el)}"${pressed ? ` (aria-pressed=${pressed})` : ''}`;
  }

  function pressKey(target, key) {
    const init = { key, code: key, bubbles: true, cancelable: true };
    const down = new KeyboardEvent('keydown', init);
    target.dispatchEvent(down);
    target.dispatchEvent(new KeyboardEvent('keypress', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    return down.defaultPrevented;
  }

  function setValue(el, text) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    // Use the native setter so frameworks such as React observe the change.
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  const autoScroll = { raf: 0, cleanup: null };
  function stopAutoScroll() {
    const was = autoScroll.raf !== 0;
    cancelAnimationFrame(autoScroll.raf);
    autoScroll.raf = 0;
    autoScroll.cleanup?.();
    autoScroll.cleanup = null;
    return was;
  }

  const actions = {
    async click({ id }) {
      const { el, error } = resolve(id);
      if (error) return { ok: false, error };
      const target = outerButton(el);
      const before = pageSignature(target);
      pressElement(target);
      await new Promise((r) => setTimeout(r, 350));
      const changed = pageSignature(target) !== before;
      return {
        ok: true,
        noEffect: !changed,
        message: `Clicked ${roleOf(target)} "${nameOf(target)}"${changed ? '.' : ', but nothing visibly changed.'}`,
      };
    },

    // Likes the post nearest the given element (or the viewport centre) through its UI button.
    like({ id } = {}) {
      let refY = innerHeight / 2;
      if (id != null) {
        const { el, error } = resolve(id);
        if (error) return { ok: false, error };
        const r = el.getBoundingClientRect();
        refY = r.top + r.height / 2;
      }
      const dist = (el) => {
        const r = el.getBoundingClientRect();
        return Math.abs(r.top + r.height / 2 - refY);
      };
      const [best] = findLikeButtons().sort((a, b) => dist(a) - dist(b));
      if (!best) return { ok: false, error: 'No un-liked Like button is visible. It may already be liked; scroll to the post.' };
      const name = nameOf(best);
      pressElement(best);
      return { ok: true, message: `Pressed "${name}".` };
    },

    // Keyboard fallback: move focus like Tab / Shift+Tab, optionally until an element's name contains `until`.
    tab({ count = 1, back = false, until }) {
      const list = tabbables();
      if (!list.length) return { ok: false, error: 'Nothing on the page can take keyboard focus.' };
      let i = list.indexOf(document.activeElement);
      if (i < 0) {
        // Start near the middle of the screen so a post is reached in a few presses.
        const mid = list.findIndex((el) => el.getBoundingClientRect().top >= innerHeight / 2);
        i = back ? (mid < 0 ? list.length : mid) : (mid < 0 ? 0 : mid) - 1;
      }
      const step = back ? -1 : 1;
      if (until) {
        // Every word must appear in the name; the whole list is searched, wrapping around, in a single call.
        const words = String(until).toLowerCase().split(/\s+/).filter(Boolean);
        for (let n = 1; n <= list.length; n++) {
          const k = (((i + step * n) % list.length) + list.length) % list.length;
          const el = list[k];
          const name = nameOf(el).toLowerCase();
          if (words.every((w) => name.includes(w)) && el.getAttribute('aria-pressed') !== 'true') {
            el.scrollIntoView({ block: 'center' });
            el.focus();
            focusRing(el);
            return { ok: true, message: `Focused ${describeFocus(el)} after ${n} Tab presses.` };
          }
        }
        return { ok: false, error: `No focusable element named "${until}" found (or it is already pressed).` };
      }
      const limit = Math.min(Math.max(Number(count) || 1, 1), 50);
      let el;
      for (let n = 0; n < limit; n++) {
        i += step;
        if (i < 0 || i >= list.length) break;
        el = list[i];
      }
      if (!el) return { ok: false, error: 'Reached the end of the focus order.' };
      el.focus();
      focusRing(el);
      return { ok: true, message: `Focused ${describeFocus(el)}.` };
    },

    // Activates the focused element with Enter/Space (mode "key") or a mouse sequence (mode "mouse").
    activate({ mode = 'key' } = {}) {
      const el = document.activeElement;
      if (!el || el === document.body) return { ok: false, error: 'Nothing is focused. Use tab first.' };
      const name = nameOf(el);
      if (RISKY.test(name)) return { ok: false, error: `"${name}" needs the user's confirmation; use ask_user, then click it by id.` };
      if (/\b(like|react)/i.test(name) && el.getAttribute('aria-pressed') === 'true') {
        return { ok: false, error: `"${name}" is already pressed; activating it would undo it.` };
      }
      if (mode === 'mouse') pressElement(outerButton(el));
      else {
        const prevented = pressKey(el, 'Enter');
        if (!prevented && el.matches?.(BUTTON)) el.click();
      }
      return { ok: true, message: `Activated ${describeFocus(el)} with ${mode === 'mouse' ? 'the mouse' : 'the keyboard'}.` };
    },

    type({ id, text, submit, clear = true }) {
      const { el, error } = resolve(id);
      if (error) return { ok: false, error };
      if (el.tagName === 'INPUT' && el.type === 'password') {
        return { ok: false, error: 'Password fields are never filled by the assistant. Ask the user to type it.' };
      }
      el.scrollIntoView({ block: 'center' });
      el.focus();
      if (el.isContentEditable) {
        if (clear) document.execCommand('selectAll');
        document.execCommand('insertText', false, text);
      } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        setValue(el, clear ? text : el.value + text);
      } else {
        return { ok: false, error: `Element ${id} is not a text field.` };
      }
      if (submit) {
        const prevented = pressKey(el, 'Enter');
        if (!prevented && el.form) el.form.requestSubmit();
      }
      return { ok: true, message: `Typed into "${nameOf(el)}"${submit ? ' and submitted' : ''}.` };
    },

    select({ id, value }) {
      const { el, error } = resolve(id);
      if (error) return { ok: false, error };
      if (el.tagName !== 'SELECT') return { ok: false, error: `Element ${id} is not a dropdown.` };
      const want = String(value).trim().toLowerCase();
      const idx = [...el.options].findIndex(
        (o) => o.value.toLowerCase() === want || o.textContent.trim().toLowerCase() === want,
      );
      if (idx < 0) {
        return { ok: false, error: `No option "${value}". Options: ${[...el.options].map((o) => clean(o.textContent, 30)).join(', ')}` };
      }
      el.selectedIndex = idx;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, message: `Selected "${clean(el.options[idx].textContent, 40)}".` };
    },

    scroll({ direction = 'down', id }) {
      if (id != null) {
        const { el, error } = resolve(id);
        if (error) return { ok: false, error };
        el.scrollIntoView({ block: 'center' });
        return { ok: true, message: `Scrolled element ${id} into view.` };
      }
      const sc = scroller();
      const before = posOf(sc);
      const max = maxOf(sc);
      if (direction === 'top') scrollToPos(sc, 0);
      else if (direction === 'bottom') scrollToPos(sc, max);
      else scrollToPos(sc, before + (direction === 'up' ? -1 : 1) * viewH(sc) * 0.8);
      const after = posOf(sc);
      if (Math.abs(after - before) < 1) {
        const edge = max <= 0 ? 'This page has nothing scrollable.' : before >= max - 1 ? 'Already at the bottom.' : before <= 1 ? 'Already at the top.' : 'Nothing moved.';
        return { ok: true, message: `Did not scroll: ${edge} (position ${Math.round(after)} of ${Math.round(max)}).` };
      }
      return { ok: true, message: `Scrolled to ${Math.round(after)} of ${Math.round(max)}${after >= max - 1 ? ' (bottom)' : ''}.` };
    },

    // Keeps scrolling on its own so browsing does not consume one model step per screen.
    // Ends at the bottom, on stop_scroll, or when the user scrolls/clicks/types themselves.
    auto_scroll({ speed = 'slow', direction = 'down' }) {
      stopAutoScroll();
      const sign = direction === 'up' ? -1 : 1;
      const pxPerSec = speed === 'fast' ? 400 : speed === 'medium' ? 220 : 110;
      let last = performance.now();
      const sc = scroller();
      let pos = posOf(sc);
      const stopOnUser = () => stopAutoScroll();
      const events = ['wheel', 'touchstart', 'mousedown', 'keydown'];
      events.forEach((e) => addEventListener(e, stopOnUser, { capture: true, passive: true }));
      const tick = (now) => {
        const max = maxOf(sc);
        pos = Math.max(0, pos + sign * ((now - last) / 1000) * pxPerSec);
        last = now;
        scrollToPos(sc, pos);
        if (sign > 0 ? pos >= max : pos <= 0) return stopAutoScroll();
        autoScroll.raf = requestAnimationFrame(tick);
      };
      autoScroll.cleanup = () => events.forEach((e) => removeEventListener(e, stopOnUser, { capture: true }));
      autoScroll.raf = requestAnimationFrame(tick);
      return {
        ok: true,
        message: sign < 0
          ? 'Scrolling up slowly. It continues until the page top or until the user interrupts.'
          : 'Scrolling slowly. It continues until the page bottom or until the user interrupts.',
      };
    },

    stop_scroll() {
      const was = stopAutoScroll();
      return { ok: true, message: was ? `Stopped scrolling at ${Math.round(posOf(scroller()))}.` : 'Was not scrolling.' };
    },

    press({ key }) {
      if (!ALLOWED_KEYS.has(key)) return { ok: false, error: `Unsupported key "${key}".` };
      pressKey(document.activeElement || document.body, key);
      return { ok: true, message: `Pressed ${key}.` };
    },

    read({ id, maxChars = 3000 }) {
      let text;
      if (id != null) {
        const { el, error } = resolve(id);
        if (error) return { ok: false, error };
        text = el.innerText || el.textContent || '';
      } else {
        text = document.body?.innerText || '';
      }
      return { ok: true, message: clean(text, Math.min(Number(maxChars) || 3000, 8000)) };
    },
  };

  window.__extenxia = {
    snapshot,
    act(action) {
      const fn = actions[action?.type];
      if (!fn) return { ok: false, error: `Unknown page action "${action?.type}".` };
      try {
        // click is async; resolve here so a rejection becomes a normal error result.
        return Promise.resolve(fn(action)).catch((e) => ({ ok: false, error: String(e?.message || e) }));
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    },
  };
})();
