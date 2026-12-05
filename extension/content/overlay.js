// Floating, draggable assistant injected into pages. UI only: the agent runs in the
// service worker and this script talks to it over a long-lived port.
(() => {
  if (window.__extenxiaOverlay) return;
  window.__extenxiaOverlay = true;

  const W = 120; // full-body sprite box (the art is 900px tall)
  const H = 355;
  const SPRITES = ['neutral', 'blink', 'talk', 'happy', 'sad', 'angry', 'surprised'];
  const EMOTIONS = ['neutral', 'happy', 'sad', 'angry', 'surprised'];
  const AVATARS = ['rikka', 'makima']; // mirrors AVATARS in lib/settings.js
  // Makima also has full-body activity poses (avatar/makima/<pose>-<frame>.png); Rikka has only the
  // emotion sprites above. `looking` shows her back, so it has no blink or talk frame.
  const POSE_FRAMES = { makima: { idle1: ['neutral', 'blink', 'talk'], idle2: ['neutral', 'blink', 'talk'], acting: ['neutral', 'blink', 'talk'], looking: ['neutral'] } };
  let character = AVATARS[0];
  const spriteUrl = (name) => {
    try {
      return chrome.runtime.getURL(`avatar/${character}/${name}.png`);
    } catch {
      return ''; // extension was reloaded; this orphaned script is stale until the page is refreshed
    }
  };
  const STATE_LABELS = { idle: 'Idle', thinking: 'Thinking…', acting: 'Working…', looking: 'Looking at the page…' };

  const host = document.createElement('div');
  host.id = 'extenxia-overlay';
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
<style>
  :host { color-scheme: light dark; }
  * { box-sizing: border-box; }
  #root { --w: ${W}px; --h: ${H}px; position: absolute; width: var(--w); height: var(--h); pointer-events: none; font: 14px/1.4 system-ui, sans-serif; color: #1c1c1e; }
  #root.probe, #root.probe * { pointer-events: none !important; }
  #avatar { pointer-events: auto; position: relative; width: 100%; height: 100%; padding: 0; border: 0; background: none; cursor: grab; touch-action: none; overflow: visible; }
  #avatar.dragging { cursor: grabbing; }
  #figure { display: flex; justify-content: center; width: 100%; height: 100%; transform-origin: 50% 100%; filter: drop-shadow(0 3px 6px rgba(0,0,0,.35)); }
  /* full height, natural width: wider poses overflow the box instead of shrinking */
  #sprite { display: block; flex: none; width: auto; height: 100%; transform-origin: 50% 100%; pointer-events: none; user-select: none; -webkit-user-drag: none; }
  #emote { position: absolute; top: 4px; left: 50%; font: 700 20px/1 system-ui, sans-serif; color: #5b5bd6; text-shadow: 0 0 3px #fff, 0 0 3px #fff; pointer-events: none; }
  #avatar.thinking #emote::before, #avatar.looking #emote::before { content: '…'; animation: pulse 1s ease-in-out infinite; }
  #avatar.listening #emote::before { content: '♪'; animation: pulse .8s ease-in-out infinite; }
  #avatar.emo-surprised #emote::before { content: '!'; color: #e5484d; }
  /* body pose follows what the assistant is doing */
  #avatar.idle #figure { animation: breathe 3.6s ease-in-out infinite; }
  #avatar.listening #figure { animation: lean 1.6s ease-in-out infinite; }
  #avatar.thinking #figure, #avatar.looking #figure { animation: ponder 2.4s ease-in-out infinite; }
  #avatar.acting #figure { animation: busy .9s ease-in-out infinite; }
  #avatar.speaking #figure { animation: speak .5s ease-in-out infinite alternate; }
  /* reaction pose follows the emotion */
  #avatar.emo-happy #sprite { animation: hop .55s ease-out 2; }
  #avatar.emo-sad #sprite { transform: translateY(4px) scaleY(.985); }
  #avatar.emo-angry #sprite { animation: shake .12s linear 6; }
  #avatar.emo-surprised #sprite { animation: jump .45s ease-out 1; }
  #root.walking #avatar #figure { animation: walk .32s ease-in-out infinite alternate; }
  #root.walking.climbing #avatar #figure { animation: climb .4s ease-in-out infinite alternate; }
  #dot { position: absolute; top: 2px; right: 2px; width: 12px; height: 12px; border-radius: 50%; background: #e5484d; border: 2px solid #fff; display: none; pointer-events: none; }
  #dot.on { display: block; }
  @keyframes pulse { 0%, 100% { opacity: .3; } 50% { opacity: 1; } }
  @keyframes breathe { 0%, 100% { transform: scaleY(1); } 50% { transform: scaleY(1.012); } }
  @keyframes lean { 0%, 100% { transform: rotate(-1deg); } 50% { transform: rotate(-4deg) translateX(-3px); } }
  @keyframes ponder { 0%, 100% { transform: rotate(0); } 50% { transform: rotate(3deg) translateX(3px); } }
  @keyframes busy { 0%, 100% { transform: translateY(0) rotate(1deg); } 50% { transform: translateY(-5px) rotate(-1deg); } }
  @keyframes speak { from { transform: translateY(0); } to { transform: translateY(-3px); } }
  @keyframes hop { 0%, 100% { transform: translateY(0); } 40% { transform: translateY(-16px); } }
  @keyframes shake { 0%, 100% { transform: translateX(0); } 25% { transform: translateX(-3px); } 75% { transform: translateX(3px); } }
  @keyframes walk { from { transform: translateY(0) rotate(-2deg); } to { transform: translateY(-4%) rotate(2deg); } }
  @keyframes climb { from { transform: translateX(-3%) rotate(-4deg); } to { transform: translateX(3%) rotate(4deg); } }
  @keyframes jump { 0% { transform: translateY(0) scale(1); } 40% { transform: translateY(-20px) scale(1.04); } 100% { transform: translateY(0) scale(1); } }
  @media (prefers-reduced-motion: reduce) { * { animation: none !important; } }

  .float { position: absolute; pointer-events: auto; width: 320px; background: #fff; border: 1px solid #d8d8de; border-radius: 14px; box-shadow: 0 8px 30px rgba(0,0,0,.25); }
  /* the panel sits beside the figure, bubble near the head */
  .above { bottom: 0; } .below { top: 0; }
  .left { left: calc(var(--w) + 8px); } .right { right: calc(var(--w) + 8px); }
  #bubble.above { bottom: calc(var(--h) * .55); } #bubble.below { top: 0; }
  #panel { display: flex; flex-direction: column; overflow: hidden; }
  #panel[hidden], #bubble[hidden], [hidden] { display: none !important; }
  #panel { max-height: min(520px, calc(100vh - 16px)); }
  #bubble { padding: 8px 12px; cursor: pointer; width: auto; max-width: 280px; }
  header { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-bottom: 1px solid #e6e6ea; }
  header strong { flex: 1; }
  header small { color: #6b6b70; }
  button { font: inherit; padding: 4px 9px; border: 1px solid #d8d8de; border-radius: 8px; background: #f0f0f5; color: inherit; cursor: pointer; }
  button.primary { background: #5b5bd6; border-color: #5b5bd6; color: #fff; }
  button.icon { border: 0; background: none; padding: 2px 6px; }
  button[aria-pressed="true"] { background: #d33; border-color: #d33; color: #fff; }
  #messages { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 6px; min-height: 80px; }
  #debugger { height: min(420px, calc(100vh - 130px)); min-height: 120px; display: flex; flex-direction: column; overflow: hidden; }
  #debug-toolbar { display: flex; align-items: center; padding: 6px 10px; border-bottom: 1px solid #e6e6ea; }
  #debug-toolbar strong { flex: 1; }
  #debug-events { flex: 1; min-height: 0; overflow-y: auto; padding: 6px 10px; }
  .debug-event { padding: 6px 0; border-bottom: 1px solid #e6e6ea; font: 11px/1.4 ui-monospace, monospace; overflow-wrap: anywhere; }
  .debug-event.error { color: #b42318; }
  .debug-event .debug-meta { color: #6b6b70; }
  .msg { max-width: 90%; padding: 6px 10px; border-radius: 12px; background: #f0f0f5; white-space: pre-wrap; overflow-wrap: anywhere; }
  .msg.user { align-self: flex-end; background: #e6e6ff; }
  .msg.action { background: none; color: #6b6b70; font: 12px ui-monospace, monospace; padding: 0 4px; }
  .msg.error { background: #fbe3e3; color: #8a1c1c; }
  .msg.interim { opacity: .6; font-style: italic; }
  #cards { padding: 0 10px; }
  .card { border: 1px solid #5b5bd6; border-radius: 10px; padding: 8px; margin-bottom: 8px; }
  .card p { margin: 0 0 6px; }
  .row { display: flex; gap: 6px; }
  footer { padding: 8px 10px; border-top: 1px solid #e6e6ea; display: flex; flex-direction: column; gap: 6px; }
  textarea { width: 100%; resize: none; font: inherit; padding: 6px; border-radius: 8px; border: 1px solid #d8d8de; background: #fff; color: #1c1c1e; }
  footer .row { justify-content: flex-end; }
  @media (prefers-color-scheme: dark) {
    #root { color: #ececf0; }
    .float { background: #1f1f24; border-color: #3a3a42; }
    header, footer { border-color: #3a3a42; }
    .msg { background: #2a2a31; } .msg.user { background: #34346b; }
    button { background: #2a2a31; border-color: #3a3a42; }
    button.primary { background: #5b5bd6; }
    textarea { background: #1b1b1f; color: #ececf0; border-color: #3a3a42; }
  }
</style>
<div id="root">
  <div id="panel" class="float" hidden>
    <header>
      <strong>Extenxia</strong><small id="status">Idle</small>
      <button class="icon" id="debug-toggle" title="Debugger" aria-label="Debugger">🐞</button>
      <button class="icon" id="settings" title="Settings" aria-label="Settings">⚙</button>
      <button class="icon" id="hide" title="Close assistant" aria-label="Close assistant">✕</button>
    </header>
    <div id="messages" aria-live="polite"></div>
    <div id="cards"></div>
    <section id="debugger" hidden aria-label="Extension debugger">
      <div id="debug-toolbar"><strong>Debugger</strong><button id="debug-copy">Copy log</button> <button id="debug-clear">Clear</button></div>
      <div id="debug-events" role="log" aria-live="polite"></div>
    </section>
    <footer>
      <textarea id="input" rows="2" placeholder="Ask me to do something in your browser…"></textarea>
      <div class="row">
        <button id="mic" title="Talk (headphones recommended)" aria-pressed="false">🎤</button>
        <button id="stop" hidden>■ Stop</button>
        <button id="send" class="primary">Send</button>
      </div>
    </footer>
  </div>
  <div id="bubble" class="float" hidden></div>
  <button id="avatar" class="idle" aria-label="Extenxia assistant. Click to open, drag to move.">
    <span id="figure"><img id="sprite" alt="" draggable="false"></span>
    <span id="emote"></span>
  </button>
  <span id="dot"></span>
</div>`;
  document.documentElement.append(host);

  const $ = (id) => shadow.getElementById(id);
  const root = $('root');
  const panel = $('panel');
  const bubble = $('bubble');
  const avatar = $('avatar');
  const messages = $('messages');
  const cards = $('cards');
  const debuggerPanel = $('debugger');
  const debugEvents = $('debug-events');
  const input = $('input');
  const sprite = $('sprite');
  // Preloads the character's frames so expression swaps never flicker.
  function setCharacter(next) {
    character = AVATARS.includes(next) ? next : AVATARS[0];
    for (const name of SPRITES) new Image().src = spriteUrl(name);
    for (const [pose, frames] of Object.entries(POSE_FRAMES[character] ?? {})) {
      for (const frame of frames) new Image().src = spriteUrl(`${pose}-${frame}`);
    }
  }

  // Keep keystrokes away from the host page's shortcuts.
  for (const type of ['keydown', 'keyup', 'keypress']) host.addEventListener(type, (e) => e.stopPropagation());

  // ---------- position, scale and roaming ----------
  // `home` is where the user parked her (distance of her box from the right/bottom edges) and is
  // shared across tabs. While roaming she perches with her feet on the top edge of the component
  // the cursor rests on. Her size adapts between MIN_SCALE and MAX_SCALE so she covers as little
  // page content as possible.
  const MIN_SCALE = 0.5;
  const MAX_SCALE = 1.5;
  const SCALE_STEP = 0.125;
  const MAX_VIEWPORT_SHARE = 0.45; // never taller than this share of the viewport
  const COVER_OK = 0.12; // share of her silhouette that may overlap text/media before shrinking further
  const CURSOR_REST_MS = 650;
  const DRAG_PAUSE_MS = 20000; // after a manual drag, stay put for a while
  const CENTER_BAND = 0.2; // spots entirely within ±20% of the viewport's middle are skipped
  const CONTENT_SELECTOR =
    'img,video,canvas,svg,picture,iframe,embed,object,input,textarea,select,button,[role="button"],[role="img"]';

  let home = { rx: 20, ry: 20 };
  let cur = { x: 0, y: 0, s: 1 };
  let anchor = null; // { el, side } while perched on a page component
  let roamPausedUntil = 0;
  let walk = 0; // requestAnimationFrame id while walking along a path
  let drag = null;

  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const maxScale = () => clamp((innerHeight * MAX_VIEWPORT_SHARE) / H, MIN_SCALE, MAX_SCALE);

  const WALK_PX_PER_S = 520;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  // Moves her box to (x, y) at scale s. With `animate`, she walks there along component edges;
  // `src`/`dst` are the rects of the components she leaves and heads to (either may be null).
  function place(x, y, s, { animate = false, src = null, dst = null } = {}) {
    stopWalk();
    if (animate && !reducedMotion.matches) walkTo(x, y, s, src, dst);
    else render(x, y, s);
  }

  function stopWalk() {
    if (!walk) return;
    cancelAnimationFrame(walk);
    walk = 0;
    root.classList.remove('walking', 'climbing');
  }

  // Feet waypoints: along the current top edge to a component's side, down/up that side, then
  // along the target's top edge. The side used is the one giving the shortest route.
  function edgePath(from, to, src, dst) {
    if (Math.abs(from.y - to.y) < 2) return [from, to];
    const sides = [src, dst].filter(Boolean).flatMap((r) => [r.left, r.right]);
    if (!sides.length) sides.push(to.x);
    let x = sides[0];
    let best = Infinity;
    for (const side of sides) {
      const sx = clamp(side, 0, innerWidth);
      const len = Math.abs(from.x - sx) + Math.abs(sx - to.x);
      if (len < best) [best, x] = [len, sx];
    }
    return [from, { x, y: from.y }, { x, y: to.y }, to];
  }

  function walkTo(x, y, s, src, dst) {
    const s0 = cur.s;
    const from = { x: cur.x + (W * s0) / 2, y: cur.y + H * s0 };
    const to = { x: x + (W * s) / 2, y: y + H * s };
    const points = edgePath(from, to, src, dst);
    const lengths = points.slice(1).map((p, i) => Math.hypot(p.x - points[i].x, p.y - points[i].y));
    const total = lengths.reduce((a, b) => a + b, 0);
    if (total < 4 && Math.abs(s - s0) < 0.01) return render(x, y, s);
    const ms = clamp((total / WALK_PX_PER_S) * 1000, 300, 2600);
    const start = performance.now();
    root.classList.add('walking');
    const step = (now) => {
      const t = Math.min(1, (now - start) / ms);
      const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      let d = eased * total;
      let i = 0;
      while (i < lengths.length - 1 && d > lengths[i]) d -= lengths[i++];
      const a = points[i];
      const b = points[i + 1];
      const k = lengths[i] ? Math.min(1, d / lengths[i]) : 1;
      const sc = s0 + (s - s0) * eased;
      const fx = a.x + (b.x - a.x) * k;
      const fy = a.y + (b.y - a.y) * k;
      root.classList.toggle('climbing', Math.abs(b.y - a.y) > Math.abs(b.x - a.x));
      render(fx - (W * sc) / 2, fy - H * sc, sc);
      if (t < 1) walk = requestAnimationFrame(step);
      else {
        walk = 0;
        root.classList.remove('walking', 'climbing');
        render(x, y, s);
      }
    };
    walk = requestAnimationFrame(step);
  }

  function render(x, y, s) {
    const w = W * s;
    const h = H * s;
    x = clamp(x, 0, Math.max(0, innerWidth - w));
    y = clamp(y, 0, Math.max(0, innerHeight - h));
    cur = { x, y, s };
    root.style.setProperty('--w', `${w}px`);
    root.style.setProperty('--h', `${h}px`);
    root.style.left = `${x}px`;
    root.style.top = `${y}px`;
    const above = y + h / 2 > innerHeight / 2;
    const alignRight = x + w / 2 > innerWidth / 2;
    for (const el of [panel, bubble]) {
      el.classList.toggle('above', above);
      el.classList.toggle('below', !above);
      el.classList.toggle('right', alignRight);
      el.classList.toggle('left', !alignRight);
    }
    const room = above ? y + h : innerHeight - y;
    messages.style.maxHeight = `${Math.max(100, Math.min(300, room - 190))}px`;
  }

  // Hit-tests the page with the overlay made transparent to the pointer.
  function probe(fn) {
    root.classList.add('probe');
    try {
      return fn();
    } finally {
      root.classList.remove('probe');
    }
  }

  // True when (x, y) is over text, media or a form control rather than empty background.
  function hitsContent(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el || el === host || el === document.documentElement || el === document.body) return false;
    if (el.closest(CONTENT_SELECTOR)) return true;
    const caret = document.caretPositionFromPoint?.(x, y);
    const node = caret?.offsetNode;
    if (node?.nodeType !== Node.TEXT_NODE || !node.data.trim()) return false;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
    }
    return false;
  }

  function coverage(left, top, w, h) {
    let hits = 0;
    let total = 0;
    for (const fy of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      for (const fx of [0.25, 0.5, 0.75]) {
        const x = left + w * fx;
        const y = top + h * fy;
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
        total++;
        if (hitsContent(x, y)) hits++;
      }
    }
    return total ? hits / total : 0;
  }

  // Largest scale whose box (from boxAt(scale) -> {left, top} | null) barely covers content;
  // otherwise the scale with the least coverage. Call inside probe().
  function fitScale(boxAt) {
    let best = null;
    for (let s = maxScale(); s >= MIN_SCALE - 1e-6; s -= SCALE_STEP) {
      const box = boxAt(s);
      if (!box) continue;
      const cover = coverage(box.left, box.top, W * s, H * s);
      if (cover <= COVER_OK) return { ...box, s, cover };
      if (!best || cover < best.cover - 1e-6) best = { ...box, s, cover };
    }
    return best;
  }

  function homeBox(s) {
    const w = W * s;
    const h = H * s;
    return {
      left: clamp(innerWidth - home.rx - w, 0, Math.max(0, innerWidth - w)),
      top: clamp(innerHeight - home.ry - h, 0, Math.max(0, innerHeight - h)),
    };
  }

  function goHome(animate) {
    const src = anchor?.el.isConnected ? anchor.el.getBoundingClientRect() : null;
    anchor = null;
    const fit = probe(() => fitScale(homeBox)) ?? { ...homeBox(MIN_SCALE), s: MIN_SCALE };
    place(fit.left, fit.top, fit.s, { animate, src });
  }

  // Box that puts her feet on the component's top edge: inside a corner, straddling a corner
  // (half her body over the gutter beside it), or centred on narrow components.
  const PERCH_LEFT = {
    left: (r) => r.left,
    right: (r, w) => r.right - w,
    'left-edge': (r, w) => r.left - w / 2,
    'right-edge': (r, w) => r.right - w / 2,
    center: (r, w) => r.left + (r.width - w) / 2,
  };
  function perchBox(r, side, s) {
    const w = W * s;
    const top = r.top - H * s;
    if (top < 0) return null;
    const left = PERCH_LEFT[side](r, w);
    return { left: clamp(left, 0, Math.max(0, innerWidth - w)), top };
  }

  // Nearest block-level ancestor that is a sensible thing to stand on.
  function componentFor(el) {
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      if (n === host) return null;
      const r = n.getBoundingClientRect();
      if (r.width < 48 || r.height < 16) continue;
      const display = getComputedStyle(n).display;
      if (display === 'inline' || display === 'contents' || display === 'none') continue;
      if (r.width >= innerWidth * 0.9 && r.height >= innerHeight * 0.7) return null; // page-level wrapper
      return n;
    }
    return null;
  }

  function bestPerch(el) {
    const r = el.getBoundingClientRect();
    if (r.top < H * MIN_SCALE || r.top > innerHeight - 4) return null; // no head-room or off-screen
    const mid = innerWidth / 2;
    const sides = r.width >= W * MIN_SCALE * 2 ? ['left', 'right', 'left-edge', 'right-edge'] : ['center'];
    let best = null;
    probe(() => {
      for (const side of sides) {
        const fit = fitScale((s) => perchBox(r, side, s));
        if (!fit) continue;
        const w = W * fit.s;
        const cx = fit.left + w / 2;
        const offCenter = Math.abs(cx - mid) / mid; // 0 in the middle, 1 at an edge
        const score = fit.cover * 2 + (1 - offCenter) + (1 - fit.s / MAX_SCALE) * 0.3;
        if (!best || score < best.score) best = { ...fit, side, score, cx, w };
      }
    });
    if (!best || Math.abs(best.cx - mid) + best.w / 2 < innerWidth * CENTER_BAND) return null;
    return best;
  }

  const canRoam = () => !drag && panel.hidden && !document.hidden && Date.now() >= roamPausedUntil;

  let lastPointer = null;
  let restTimer;
  function roamToPointer() {
    if (!canRoam() || !lastPointer) return;
    const { x, y } = lastPointer;
    const el = document.elementFromPoint(x, y);
    if (!el || el === host) return; // the cursor is on the assistant itself
    const target = componentFor(el);
    if (!target || target === anchor?.el) return;
    const spot = bestPerch(target);
    if (!spot) return;
    const src = anchor?.el.isConnected ? anchor.el.getBoundingClientRect() : null;
    anchor = { el: target, side: spot.side };
    place(spot.left, spot.top, spot.s, { animate: true, src, dst: target.getBoundingClientRect() });
  }
  addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerType === 'touch') return;
      lastPointer = { x: e.clientX, y: e.clientY };
      clearTimeout(restTimer);
      restTimer = setTimeout(roamToPointer, CURSOR_REST_MS);
    },
    { capture: true, passive: true },
  );

  // Keep her feet on the component as the page scrolls or reflows; shrink when head-room runs out.
  function followAnchor(force = false) {
    if (!anchor || drag || (walk && !force)) return;
    const r = anchor.el.getBoundingClientRect();
    const s = Math.min(cur.s, r.top / H);
    const box = anchor.el.isConnected && r.top <= innerHeight && s >= MIN_SCALE ? perchBox(r, anchor.side, s) : null;
    if (box) place(box.left, box.top, s);
    else goHome(true);
  }
  let scrollRaf = 0;
  let settleTimer;
  addEventListener(
    'scroll',
    () => {
      if (!scrollRaf) {
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = 0;
          followAnchor(true);
        });
      }
      clearTimeout(settleTimer);
      // Content slides under her when parked at home; re-fit her size once scrolling settles.
      settleTimer = setTimeout(() => !anchor && !drag && goHome(true), 300);
    },
    { capture: true, passive: true },
  );
  setInterval(() => host.isConnected && followAnchor(), 1000);
  addEventListener('resize', () => (anchor ? followAnchor() : goHome(false)));

  avatar.addEventListener('pointerdown', (e) => {
    avatar.setPointerCapture(e.pointerId);
    stopWalk();
    drag = { startX: e.clientX, startY: e.clientY, x: cur.x, y: cur.y, moved: false };
  });
  avatar.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    drag.moved = true;
    anchor = null;
    clearTimeout(restTimer);
    avatar.classList.add('dragging');
    place(drag.x + dx, drag.y + dy, cur.s);
    home = { rx: innerWidth - cur.x - W * cur.s, ry: innerHeight - cur.y - H * cur.s };
  });
  avatar.addEventListener('pointerup', () => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    avatar.classList.remove('dragging');
    if (moved) {
      roamPausedUntil = Date.now() + DRAG_PAUSE_MS;
      chrome.storage.local.set({ overlayPos: home });
      goHome(true);
    } else setPanel(panel.hidden);
  });

  // ---------- panel ----------
  function setPanel(open) {
    panel.hidden = !open;
    if (open) {
      setDebugger(false);
      hideBubble();
      $('dot').classList.remove('on');
      input.focus();
      messages.scrollTop = messages.scrollHeight;
    }
    chrome.storage.local.set({ overlayOpen: open });
  }

  function setDebugger(open) {
    debuggerPanel.hidden = !open;
    messages.hidden = open;
    cards.hidden = open;
    $('panel').querySelector('footer').hidden = open;
    $('debug-toggle').setAttribute('aria-pressed', String(open));
    if (open) debugEvents.scrollTop = debugEvents.scrollHeight;
  }

  let shownEvents = [];
  function renderDebugEvent(event) {
    shownEvents.push(event);
    if (shownEvents.length > 300) shownEvents.shift();
    const row = document.createElement('div');
    row.className = `debug-event${event.category === 'error' || event.phase === 'error' ? ' error' : ''}`;
    const heading = document.createElement('div');
    heading.textContent = `${event.category.toUpperCase()} · ${event.phase.toUpperCase()} · ${event.label || event.provider || ''}`;
    const details = [];
    if (event.method && event.url) details.push(`${event.method} ${event.url}`);
    else if (event.url) details.push(event.url);
    if (event.model) details.push(`model: ${event.model}`);
    if (event.role) details.push(`role: ${event.role}`);
    if (event.status !== undefined) details.push(`HTTP ${event.status}`);
    if (event.durationMs !== undefined) details.push(`${event.durationMs} ms`);
    const meta = document.createElement('div');
    meta.className = 'debug-meta';
    meta.textContent = `${new Date(event.time).toLocaleTimeString()}${details.length ? ` · ${details.join(' · ')}` : ''}`;
    row.append(heading, meta);
    if (event.message) {
      const message = document.createElement('div');
      message.textContent = event.message;
      row.append(message);
    }
    debugEvents.append(row);
    while (debugEvents.childElementCount > 300) debugEvents.firstElementChild.remove();
    debugEvents.scrollTop = debugEvents.scrollHeight;
  }

  function showDebugEvents(events) {
    debugEvents.replaceChildren();
    shownEvents = [];
    events.forEach(renderDebugEvent);
  }

  let bubbleTimer;
  function showBubble(text) {
    if (!panel.hidden) return;
    bubble.textContent = text.length > 160 ? `${text.slice(0, 159)}…` : text;
    bubble.hidden = false;
    $('dot').classList.add('on');
    clearTimeout(bubbleTimer);
    bubbleTimer = setTimeout(hideBubble, 7000);
  }
  function hideBubble() {
    bubble.hidden = true;
    clearTimeout(bubbleTimer);
  }
  bubble.addEventListener('click', () => setPanel(true));

  // ---------- rendering ----------
  let status = 'idle';
  let listening = false;
  let speaking = false;
  let interimEl = null;

  let emotion = 'neutral';
  let emotionTimer;
  let mouthOpen = false;
  let blinking = false;
  let talkTimer = null;
  let idlePose = 'idle1';
  let lookingUntil = 0;
  let lookingTimer;

  // Makima's activity pose, or null for the main portrait (thinking, and every non-neutral expression).
  function currentPose() {
    const poses = POSE_FRAMES[character];
    if (!poses || emotion !== 'neutral') return null;
    // Page reads are often brief, so the looking pose is held long enough to be seen.
    if (status === 'looking' || Date.now() < lookingUntil) return 'looking';
    if (status === 'acting') return 'acting';
    if (status === 'idle') return idlePose;
    return null;
  }

  // Picks the sprite frame: blink > open mouth while speaking > current emotion, within the current pose.
  function drawSprite() {
    const pose = currentPose();
    let frame = blinking ? 'blink' : speaking && mouthOpen ? 'talk' : emotion;
    if (pose) frame = `${pose}-${POSE_FRAMES[character][pose].includes(frame) ? frame : 'neutral'}`;
    const url = spriteUrl(frame);
    if (sprite.src !== url) sprite.src = url;
  }

  function setStatus(next) {
    if (next === 'looking' && status !== 'looking') {
      lookingUntil = Date.now() + 1500;
      clearTimeout(lookingTimer);
      lookingTimer = setTimeout(drawSprite, 1600);
    }
    status = next;
  }

  // Makima alternates between her two idle poses while nothing is happening.
  setInterval(() => {
    if (!host.isConnected || !POSE_FRAMES[character] || status !== 'idle' || speaking) return;
    idlePose = idlePose === 'idle1' ? 'idle2' : 'idle1';
    drawSprite();
  }, 12000);

  function setEmotion(next) {
    emotion = EMOTIONS.includes(next) ? next : 'neutral';
    clearTimeout(emotionTimer);
    // Expressions are momentary; settle back to neutral after a while.
    if (emotion !== 'neutral') emotionTimer = setTimeout(() => setEmotion('neutral'), 9000);
    renderState();
  }

  function scheduleBlink() {
    setTimeout(() => {
      if (!host.isConnected) return;
      if (emotion === 'neutral' && !speaking) {
        blinking = true;
        drawSprite();
        setTimeout(() => {
          blinking = false;
          drawSprite();
        }, 140);
      }
      scheduleBlink();
    }, 2500 + Math.random() * 3000);
  }

  function renderState() {
    const face = speaking ? 'speaking' : status !== 'idle' ? status : listening ? 'listening' : 'idle';
    avatar.className = `${face} emo-${emotion}${avatar.classList.contains('dragging') ? ' dragging' : ''}`;
    $('status').textContent = speaking ? 'Speaking…' : STATE_LABELS[status] && status !== 'idle' ? STATE_LABELS[status] : listening ? 'Listening…' : 'Idle';
    $('stop').hidden = status === 'idle';
    $('mic').setAttribute('aria-pressed', String(listening));
    if (speaking && !talkTimer) {
      talkTimer = setInterval(() => {
        mouthOpen = !mouthOpen;
        drawSprite();
      }, 170);
    } else if (!speaking && talkTimer) {
      clearInterval(talkTimer);
      talkTimer = null;
      mouthOpen = false;
    }
    drawSprite();
  }

  function addMessage({ kind, text }) {
    const el = document.createElement('div');
    el.className = `msg ${kind}`;
    el.textContent = text;
    messages.append(el);
    messages.scrollTop = messages.scrollHeight;
    if (kind === 'assistant' || kind === 'error') showBubble(text);
  }

  function addCard(card) {
    const el = document.createElement('div');
    el.className = 'card';
    el.dataset.id = card.id;
    const p = document.createElement('p');
    p.textContent = card.text;
    const row = document.createElement('div');
    row.className = 'row';
    for (const b of card.buttons) {
      const btn = document.createElement('button');
      btn.textContent = b.label;
      if (b.primary) btn.className = 'primary';
      btn.addEventListener('click', () => port?.postMessage({ t: 'card', id: card.id, value: b.value }));
      row.append(btn);
    }
    el.append(p, row);
    $('cards').append(el);
    setPanel(true);
  }

  // ---------- port to the service worker ----------
  let port = null;
  function connect() {
    if (!chrome.runtime?.id) return host.remove(); // extension was reloaded; this script is orphaned
    port = chrome.runtime.connect({ name: 'overlay' });
    port.onMessage.addListener((msg) => {
      switch (msg.t) {
        case 'emotion':
          return setEmotion(msg.emotion);
        case 'state':
          setEmotion(msg.emotion);
          setStatus(msg.status);
          listening = msg.listening;
          speaking = msg.speaking;
          messages.replaceChildren();
          $('cards').replaceChildren();
          msg.transcript.forEach((m) => {
            const el = document.createElement('div');
            el.className = `msg ${m.kind}`;
            el.textContent = m.text;
            messages.append(el);
          });
          msg.cards.forEach(addCard);
          showDebugEvents(msg.debugEvents ?? []);
          messages.scrollTop = messages.scrollHeight;
          return renderState();
        case 'add':
          return addMessage(msg.msg);
        case 'status':
          setStatus(msg.status);
          return renderState();
        case 'listening':
          listening = msg.on;
          return renderState();
        case 'speaking':
          speaking = msg.on;
          return renderState();
        case 'interim':
          if (!msg.text) return interimEl?.remove(), (interimEl = null);
          if (!interimEl) {
            interimEl = document.createElement('div');
            interimEl.className = 'msg user interim';
            messages.append(interimEl);
          }
          interimEl.textContent = msg.text;
          return (messages.scrollTop = messages.scrollHeight);
        case 'note':
          return ($('status').textContent = msg.text);
        case 'debug-event':
          return renderDebugEvent(msg.event);
        case 'debug-clear':
          return showDebugEvents([]);
        case 'card':
          return addCard(msg.card);
        case 'card-remove':
          return $('cards').querySelector(`[data-id="${msg.id}"]`)?.remove();
        case 'toggle-panel':
          return setPanel(panel.hidden);
        case 'remove':
          return teardown();
      }
    });
    port.onDisconnect.addListener(() => {
      port = null;
      if (host.isConnected) setTimeout(connect, 1000);
    });
  }

  function teardown() {
    host.remove();
    window.__extenxiaOverlay = false;
    port?.disconnect();
    port = null;
  }

  // ---------- input ----------
  function send() {
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    port?.postMessage({ t: 'submit', text });
  }
  $('send').addEventListener('click', send);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  $('stop').addEventListener('click', () => port?.postMessage({ t: 'stop' }));
  $('mic').addEventListener('click', () => {
    listening = !listening; // switch the button at once; the offscreen page confirms with a 'listening' message
    renderState();
    port?.postMessage({ t: 'mic', on: listening });
  });
  $('settings').addEventListener('click', () => port?.postMessage({ t: 'options' }));
  $('debug-toggle').addEventListener('click', () => setDebugger(debuggerPanel.hidden));
  $('debug-copy').addEventListener('click', async () => {
    const text = shownEvents
      .map((e) => [e.time, `${e.category}/${e.phase}`, e.label, e.model && `model=${e.model}`, e.status && `HTTP ${e.status}`, e.durationMs !== undefined && `${e.durationMs}ms`, e.message].filter(Boolean).join(' | '))
      .join('\n');
    const button = $('debug-copy');
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = `Copied ${shownEvents.length} lines`;
    } catch {
      const box = document.createElement('textarea'); // page blocked the clipboard API; fall back to a selection copy
      box.value = text;
      $('debug-events').append(box);
      box.select();
      button.textContent = document.execCommand('copy') ? `Copied ${shownEvents.length} lines` : 'Copy failed';
      box.remove();
    }
    setTimeout(() => (button.textContent = 'Copy log'), 2000);
  });
  $('debug-clear').addEventListener('click', () => port?.postMessage({ t: 'debug-clear' }));
  $('hide').addEventListener('click', () => port?.postMessage({ t: 'disable' }));

  // Position and open/closed state are shared across tabs so the assistant stays where you left it.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.overlayPos?.newValue && !drag) {
      home = changes.overlayPos.newValue;
      if (!anchor) goHome(true);
    }
    if (changes.settings && changes.settings.newValue?.avatar !== character) {
      setCharacter(changes.settings.newValue?.avatar);
      drawSprite();
    }
  });
  chrome.storage.local.get(['overlayPos', 'overlayOpen', 'settings']).then((s) => {
    setCharacter(s.settings?.avatar);
    if (s.overlayPos) home = s.overlayPos;
    goHome(false);
    panel.hidden = !s.overlayOpen;
    renderState();
    scheduleBlink();
    connect();
  });
})();
