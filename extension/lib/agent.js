import { SOUND_PROMPT, ensureSoundTag } from './vocal-sounds.js';
import {
  SYSTEM_PROMPT,
  COMPACT_SYSTEM_PROMPT,
  DECISION_SCHEMA,
  buildPrompt,
  parseDecision,
  parseTalk,
  classifyIntent,
  wantsVision,
  needsPageContext,
  TALK_SCHEMA,
  TALK_PROMPT,
  consequentialReason,
  describeAction,
  normalizeUrl,
} from './protocol.js';
import {
  WORKFLOW_SCHEMA,
  WORKFLOW_PROMPT,
  wantsWorkflow,
  parseWorkflow,
  isWorkflowPlan,
  describeStep,
  indexFromSnapshot,
  matchIndex,
  normalizeItems,
} from './workflow.js';
import { matchSkill, costFacts, hasMoney, COST_ANALYSIS_URL, appQuery, findAzureResource, azureBrowseUrl, resourceNames, capacityState, capacityDiagnosis, AZURE_PORTAL, AZURE_FRAME_ORIGIN, AZURE_RESOURCES } from './skills.js';

const MAX_NOTES = 20;
const MAX_MEMORY = 50;
// Actions that read the page rather than change it; the avatar shows a "looking" pose for these.
const LOOKING_ACTIONS = new Set(['read', 'scroll', 'auto_scroll']);
const isAbort = (e) => e?.name === 'AbortError' || e === 'interrupted' || e === 'stopped';

/**
 * Plans and executes browser actions one step at a time.
 *
 * Collaborators (injected so the loop is testable):
 *  - llm:      { generate({ system, prompt, schema, signal, image }) -> string }
 *  - browser:  see lib/browser.js
 *  - ui:       { say, status, action, error, confirm, requestAccess, cancelPrompts?, emotion? }
 *  - settings: () => { maxSteps, confirmConsequential, useScreenshots }
 */
const OPEN_REQUEST = /^\s*(please\s+)?(can you\s+)?(open|show|find|get|pull up|bring up|fetch|launch|search for|look for)\b/i;
const DOCUMENT_WORDS = /\b(docs?|documents?|files?|resume|cv|pdf|presentation|spreadsheet|slides?|deck|report|folder|notes?)\b/i;

export class Agent {
  history = [];
  notes = {};
  memory = {}; // permanent preferences/memos; the host persists it via ui.memoryChanged
  log = [];
  running = false;
  stopped = false;
  userVersion = 0;
  tabId = null;
  abort = null;
  chain = Promise.resolve();
  goal = null; // the task the user last asked for
  suspended = null; // { goal } of a task paused by an interrupt, resumed by a 'continue' message
  scrolling = false;
  openedTabs = new Set();
  performed = new Map(); // key of a state-changing action already completed in this task -> its result
  talkAbort = null;
  lists = {}; // named lists collected by workflow extract steps
  watches = {}; // alias -> { tabId, url, title, index: [{ name, href }] }
  wf = null; // running workflow { steps, step, items, pending }
  suspendedWf = null; // workflow paused by an interrupt or a restart, resumed by 'continue'
  batchApproved = false; // the user approved a whole foreach list, so per-item confirmations are skipped
  outcome = null; // how the last #run ended: done | ask | error | steps | stopped

  constructor({ llm, browser, ui, settings }) {
    this.llm = llm;
    this.browser = browser;
    this.ui = ui;
    this.settings = settings;
  }

  /**
   * Send a user message. It is tagged talk / new_action / interrupt / continue:
   * talk is answered without touching the browser or the running task; interrupt pauses the
   * running task for this request; continue resumes the paused task.
   */
  submit(text) {
    const active = (this.running && !this.stopped) || this.scrolling;
    const intent = classifyIntent(text, { active, paused: !!(this.suspended || this.suspendedWf) });
    this.history.push({ role: 'user', content: text, intent });
    this.ui.intent?.(intent);

    if (intent === 'talk') return this.#talk(text);
    if (intent === 'ack') {
      this.ui.emotion?.('happy');
      return this.chain;
    }

    if (this.wf && (intent === 'interrupt' || intent === 'new_action')) this.wf.pending = intent;
    if (intent === 'interrupt') {
      if (!this.wf) this.suspended ??= this.goal ? { goal: this.goal } : null;
    } else if (intent === 'continue' && !this.suspended && this.suspendedWf) {
      this.history[this.history.length - 1].content = 'Resume the paused workflow.';
    } else if (intent === 'continue') {
      this.goal = this.suspended.goal;
      this.history[this.history.length - 1].content = `Resume the paused task: ${this.goal}`;
      this.suspended = null;
    } else {
      this.goal = text;
      this.suspended = null;
      this.suspendedWf = null;
      this.performed.clear();
    }

    this.userVersion++;
    this.#stopPageScroll();
    if (this.running && !this.stopped) {
      this.abort?.abort('interrupted');
      return this.chain;
    }
    this.chain = this.chain.then(() => this.#begin(intent, text));
    return this.chain;
  }

  async #begin(intent, text) {
    if (intent === 'continue' && this.suspendedWf) {
      const wf = this.suspendedWf;
      this.suspendedWf = null;
      wf.pending = null;
      return this.#runWorkflow(wf);
    }
    if (intent === 'new_action' && wantsWorkflow(text)) {
      const steps = await this.#plan();
      if (this.stopped || this.userVersion !== this.#planVersion) return;
      if (isWorkflowPlan(steps)) {
        return this.#runWorkflow({ steps, step: 0, items: {}, pending: null });
      }
    }
    if (intent === 'new_action') {
      const skill = matchSkill(text);
      if (skill?.id === 'azure-cost' && (await this.#runCostSkill(text))) return;
      if (skill?.id === 'fabric-capacity' && (await this.#runFabricSkill(text))) return;
      if (skill?.app && (await this.#runApp(skill.app, text))) return;
      if (OPEN_REQUEST.test(text) && /\bazure\b|\bportal\b/i.test(text) && findAzureResource(text) && (await this.#runAzureOpen(text))) return;
    }
    if (intent === 'new_action' && (await this.#routeToWatched(text))) return;
    return this.#run();
  }

  /**
   * Requests for a document go to a watched tab first (e.g. the user's SharePoint folder) instead of
   * relying on the model to remember that rule. Returns true when the request was fully handled.
   */
  async #routeToWatched(text) {
    const aliases = Object.keys(this.watches);
    if (!aliases.length || !OPEN_REQUEST.test(text) || /https?:\/\/|\bwww\./i.test(text)) return false;
    try {
      for (const alias of aliases) await this.refreshWatch(alias);
      let best;
      for (const alias of aliases) {
        const hit = matchIndex(this.watches[alias].index, text);
        if (hit) {
          best = { alias, hit };
          break;
        }
      }
      if (best) {
        const url = normalizeUrl(best.hit.href);
        if (!url) return false;
        this.running = true;
        this.stopped = false;
        this.ui.action(`open_from ${best.alias}: ${best.hit.name}`);
        this.tabId = await this.browser.openTab(url);
        this.openedTabs.add(this.tabId);
        this.#say(`Opened "${best.hit.name}" from ${best.alias}.`);
        this.running = false;
        return true;
      }
      // Not among the links seen so far: scroll the watched tab to reveal more before giving up on it.
      if (!DOCUMENT_WORDS.test(text)) return false;
      const alias = aliases[0];
      const w = this.watches[alias];
      const tab = (await this.browser.listTabs()).find((t) => t.id === w.tabId);
      if (!tab) return false;
      this.running = true;
      this.stopped = false;
      const done = async () => {
        this.running = false;
        return true;
      };
      // 1) "My files" first, 2) then SharePoint's own search box.
      this.ui.action(`Looking in My files on the ${alias} tab`);
      if (!/\/my\b|my files/i.test(`${w.url} ${w.title}`)) {
        const snap = await this.#withAccess(tab, () => this.browser.snapshot(tab.id)).catch(() => null);
        const myFiles = (snap?.elements ?? []).find((e) => /^my files$/i.test(String(e.name ?? '').trim()));
        if (myFiles) {
          await this.browser.act(tab.id, { type: 'click', id: myFiles.id }).catch(() => {});
          await this.browser.settle(tab.id);
        }
      }
      if (await this.#scanWatchedTab(alias, tab, text, 8)) return done();
      if (!this.stopped) {
        this.ui.action(`Using the search box on the ${alias} tab`);
        const snap = await this.#withAccess(tab, () => this.browser.snapshot(tab.id)).catch(() => null);
        const box = (snap?.elements ?? []).find((e) => /search/i.test(`${e.name ?? ''} ${e.placeholder ?? ''}`) && /text|search|combo|input|clickable/i.test(e.role ?? ''));
        const query = text.replace(OPEN_REQUEST, '').replace(/\b(my|the|a|an|please|from|in|on|sharepoint|onedrive|files?|documents?|docs?)\b/gi, ' ').replace(/\s+/g, ' ').trim();
        if (box && query) {
          await this.browser.act(tab.id, { type: 'type', id: box.id, text: query, submit: true }).catch(() => {});
          await this.browser.settle(tab.id);
          await new Promise((r) => setTimeout(r, 2000));
          if (await this.#scanWatchedTab(alias, tab, text, 3)) return done();
        }
      }
      this.running = false;
      await this.browser.switchTab(tab.id);
      const last = this.history[this.history.length - 1];
      last.content = `${text} (Look for it in the current "${w.title}" tab only, using its own search box or by scrolling. Do not search the web.)`;
    } catch {
      this.running = false;
    }
    return false;
  }

  /** Deliberate pause between skill steps: the portal needs time to render, and instant clicks fail or look unnatural. */
  #pace(factor = 1, defaultMs = 1500) {
    const ms = (this.settings().skillPaceMs ?? defaultMs) * factor;
    return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : undefined;
  }

  /** Switches to the open Azure tab (or opens one) and goes to url; makes sure the portal's iframes are readable. */
  async #azureTab(url, pace) {
    const b = this.browser;
    let tab = (await b.listTabs()).find((t) => t.url?.includes(AZURE_PORTAL));
    if (tab) {
      if (pace) await pace();
      await b.switchTab(tab.id);
      if (pace) await pace();
      await b.navigate(tab.id, url);
    } else {
      this.ui.action('Opening the Azure portal');
      if (pace) await pace();
      const id = await b.openTab(url);
      this.openedTabs.add(id);
      tab = (await b.listTabs()).find((t) => t.id === id) ?? { id, url };
    }
    this.tabId = tab.id;
    if (b.hasAccess && !(await b.hasAccess(AZURE_FRAME_ORIGIN).catch(() => true))) {
      this.#say('The Azure portal shows its lists inside frames. Please allow access to them in the popup so I can read them.');
      await this.ui.requestAccess(AZURE_FRAME_ORIGIN);
    }
    return tab;
  }

  /** Skill: opens Cost analysis in the Azure portal, reads the figures, and explains the spend with the model. */
  async #runCostSkill(text) {
    this.running = true;
    this.stopped = false;
    try {
      this.#say('Opening Cost analysis in the Azure portal.');
      const tab = await this.#azureTab(COST_ANALYSIS_URL);
      let best = null;
      for (let i = 0; i < 12 && !this.stopped; i++) {
        await new Promise((r) => setTimeout(r, i ? 2500 : 4000));
        const frames = await this.#withAccess(tab, () => this.#frames(tab)).catch(() => []);
        const withMoney = frames.filter((f) => hasMoney(f.snap.text)).sort((x, y) => String(y.snap.text).length - String(x.snap.text).length);
        if (withMoney[0] && costFacts(withMoney[0].snap.text).length) {
          best = withMoney[0].snap;
          break;
        }
        best = withMoney[0]?.snap ?? best;
      }
      await this.#pace();
      if (!best || !hasMoney(best.text)) {
        this.#say('I could not read any cost figures. Cost analysis may still be loading, or it needs a scope (subscription) selected first. Pick one and ask me again.');
        return true;
      }
      const facts = costFacts(best.text);
      if (facts.length) this.#say(`Here is what Cost analysis shows: ${facts.map((f) => `${f.label} ${f.amount}`).join(', ')}.`);
      await this.#pace();
      const page = String(best.text).replace(/\s+/g, ' ').trim().slice(0, 1800);
      const system = 'You are a cloud cost (FinOps) analyst. Use ONLY the Azure Cost analysis page text given. Reply with JSON {"say": "<analysis>"}. In under 90 words: state the spend and forecast against budget if shown, name the top cost drivers you can see, flag anything unusual, and give 2 concrete ways to cut cost. Never invent numbers.';
      try {
        const controller = new AbortController();
        const raw = await this.llm.generate({ system, prompt: `User asked: ${text}\n\nPage text:\n${page}\n\nReply:`, schema: TALK_SCHEMA, signal: controller.signal, role: 'chat' });
        this.#say(parseTalk(raw).say);
      } catch (e) {
        this.#say(`I could not analyse it further (${e?.message ?? e}). The figures above are straight from the page.`);
      }
      return true;
    } catch (e) {
      this.#say(`I could not finish the cost check: ${e?.message ?? e}`);
      return true;
    } finally {
      this.running = false;
    }
  }

  /** Sub-skill: lists the resources of one Azure type in the portal (reusing the open Azure tab) and returns the tab and names. */
  async #azureList(resource, pace) {
    const tab = await this.#azureTab(azureBrowseUrl(resource.type), pace);
    const b = this.browser;
    let last = null;
    let error = '';
    for (let i = 0; i < 10 && !this.stopped; i++) {
      await new Promise((r) => setTimeout(r, i ? 2000 : 3000));
      let frames = [];
      try {
        frames = await this.#withAccess(tab, () => this.#frames(tab));
      } catch (e) {
        error = e?.message ?? String(e);
      }
      for (const f of frames) {
        const names = resourceNames(f.snap.text, resource, f.snap.elements);
        if (names.length) {
          await (pace ? pace() : this.#pace());
          return { tab, names, frameId: f.frameId };
        }
      }
      if (frames[0]) last = frames[0].snap;
      if (/sign in|pick an account/i.test(last?.title ?? '')) return { tab, names: [], signIn: true };
      this.lastFrames = frames;
    }
    const where = (this.lastFrames ?? []).map((f) => `frame ${f.frameId}: ${f.snap.elements?.length ?? 0} elements`).join('; ');
    const diag = last
      ? `page "${String(last.title).slice(0, 60)}", ${where}, text: "${String(last.text ?? '').slice(0, 160)}"`
      : `could not read the page${error ? `: ${error}` : ''}`;
    return { tab, names: [], diag };
  }

  /** The top page plus every readable iframe (the portal draws its lists in iframes); falls back to the top page only. */
  async #frames(tab) {
    const b = this.browser;
    if (b.snapshotFrames) {
      const frames = await b.snapshotFrames(tab.id);
      if (frames.length) return frames;
    }
    return [{ frameId: 0, snap: await b.snapshot(tab.id) }];
  }

  /** Sub-skill: opens one named resource from the list page and returns its overview snapshot, or null. */
  async #azureOpen(tab, name, frameId = 0, pace) {
    const b = this.browser;
    const rank = (e) => (e.role === 'link' ? 0 : e.role === 'button' ? 1 : 2);
    const frames = await this.#withAccess(tab, () => this.#frames(tab)).catch(() => []);
    const host = frames.find((f) => f.frameId === frameId) ?? frames[0];
    const el = (host?.snap.elements ?? []).filter((e) => String(e.name ?? '').trim() === name).sort((x, y) => rank(x) - rank(y))[0];
    if (!el) return null;
    this.ui.action(`Opening ${name}`);
    if (!pace) await this.#pace();
    await this.#openElement(tab, el.id, host.frameId, pace);
    if (pace) await pace();
    else await this.#pace(2);
    for (let i = 0; i < 8 && !this.stopped; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const now = await this.#withAccess(tab, () => this.#frames(tab)).catch(() => []);
      const page = now.find((f) => capacityState(f.snap) || /\bEssentials\b/.test(f.snap.text ?? ''));
      if (page) return { ...page.snap, frameId: page.frameId };
    }
    return null;
  }

  /** "Open my <azure resource>": uses the sub-skill; opens the named resource, or lists what exists. */
  async #runAzureOpen(text) {
    const resource = findAzureResource(text);
    this.running = true;
    this.stopped = false;
    try {
      const { tab, names, signIn, frameId } = await this.#azureList(resource);
      if (signIn) return this.#say('The Azure portal wants you to sign in first. Tell me when you are done.'), true;
      if (!names.length) {
        this.#say(`I could not find any ${resource.label} resources in the portal. Check the subscription filter.`);
        return true;
      }
      const words = text.toLowerCase().replace(OPEN_REQUEST, ' ').split(/[^a-z0-9-]+/).filter((w) => w.length > 2 && !/^(the|my|azure|portal|resource|resources|please|from|and|for|named|called)$/.test(w) && !resource.words?.test(w) && !resource.label.toLowerCase().split(' ').includes(w));
      const score = (n) => words.filter((w) => n.toLowerCase().includes(w)).length;
      const ranked = [...names].sort((x, y) => score(y) - score(x));
      if (names.length > 1 && !(words.length && score(ranked[0]) > 0)) {
        this.#say(`I found ${names.length} ${resource.label} resources: ${names.slice(0, 8).join(', ')}. Which one should I open?`);
        return true;
      }
      const page = await this.#azureOpen(tab, ranked[0], frameId);
      this.#say(page ? `Opened "${ranked[0]}" in the Azure portal.` : `I found "${ranked[0]}" but could not open it.`);
      return true;
    } catch {
      return false;
    } finally {
      this.running = false;
    }
  }

  /**
   * Skill: Fabric capacity troubleshooting. Opens each Fabric capacity in the Azure portal, reads its state,
   * explains the root cause and fix, and resumes a paused capacity only after the user agrees.
   */
  async #runFabricSkill(text) {
    const pace = (factor = 1) => this.#pace(factor, 4000);
    const resource = AZURE_RESOURCES.find((r) => r.id === 'fabric-capacity');
    this.running = true;
    this.stopped = false;
    try {
      this.#say('Checking your Fabric capacity in the Azure portal.');
      const { tab, names, signIn, diag, frameId } = await this.#azureList(resource, pace);
      if (signIn) return this.#say('The Azure portal wants you to sign in first. Tell me when you are done.'), true;
      if (!names.length) {
        this.#say(`I could not find a Fabric capacity in the portal (${diag}).`);
        return true;
      }
      const words = text.toLowerCase().split(/[^a-z0-9-]+/).filter((w) => w.length > 2);
      const named = names.filter((n) => n.toLowerCase().split(/[^a-z0-9-]+/).some((w) => w.length > 3 && !/fabric|capacity/.test(w) && words.includes(w)));
      const targets = (named.length ? named : names).slice(0, 3);
      for (const name of targets) {
        if (this.stopped) break;
        const page = await this.#azureOpen(tab, name, frameId, pace);
        const state = capacityState(page);
        const d = capacityDiagnosis(state, name);
        this.#say(`${d.rca}\nWhat to do:\n${d.steps.map((st, i) => `${i + 1}. ${st}`).join('\n')}`);
        if (!d.resumable) continue;
        await pace();
        if (!(await this.ui.confirm(`Resume the capacity "${name}" now`))) {
          this.#say('Okay, I left it paused.');
          continue;
        }
        this.#say(await this.#resumeCapacity(tab, name, pace));
      }
      return true;
    } catch (e) {
      this.#say(`I could not finish checking the capacity: ${e?.message ?? e}`);
      return true;
    } finally {
      this.running = false;
    }
  }

  async #resumeCapacity(tab, name, pace) {
    const b = this.browser;
    // The button can sit in any iframe, and the confirmation dialog may open in another one.
    const find = async (re) => {
      const frames = await this.#withAccess(tab, () => this.#frames(tab)).catch(() => []);
      for (const f of frames) {
        const el = (f.snap.elements ?? []).find((e) => re.test(String(e.name ?? '').trim()));
        if (el) return { frames, el, frameId: f.frameId };
      }
      return { frames };
    };
    const press = async (hit) => {
      await pace();
      return this.#withAccess(tab, () => b.act(tab.id, { type: 'click', id: hit.el.id }, hit.frameId)).catch(() => {});
    };
    const hit = await find(/^resume( capacity)?$/i);
    if (!hit.el) return 'I could not find the Resume button. Please press Resume on the capacity page.';
    this.ui.action('Pressing Resume');
    await press(hit);
    await pace();
    const ok = await find(/^(yes|ok|confirm|resume)$/i);
    if (ok.el) {
      await press(ok);
    }
    for (let i = 0; i < 12 && !this.stopped; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      const refresh = await find(/^refresh$/i);
      if (refresh.el) await press(refresh);
      const { frames } = await find(/^$/);
      if (frames.some((f) => capacityState(f.snap) === 'Active')) return `"${name}" is active again. Reload your Fabric workspace.`;
    }
    return `I pressed Resume on "${name}", but it is not active yet. Resuming can take a few minutes, so check the State field shortly.`;
  }

  /**
   * Skill for Google Drive, Gmail and LinkedIn: jumps to the app's own search/deep link (reusing an open tab),
   * opens the best match when the app supports it, and otherwise leaves the page ready for the model (returns false).
   */
  async #runApp(app, text) {
    const b = this.browser;
    const query = appQuery(app, text);
    const url = app.url(query, text);
    this.running = true;
    this.stopped = false;
    let handled = false;
    try {
      this.ui.action(`Opening ${app.title}`);
      let tab = (await b.listTabs()).find((t) => t.url?.includes(app.host));
      if (tab) {
        await b.switchTab(tab.id);
        await b.navigate(tab.id, url);
      } else {
        const id = await b.openTab(url);
        this.openedTabs.add(id);
        tab = (await b.listTabs()).find((t) => t.id === id) ?? { id, url };
      }
      this.tabId = tab.id;
      await new Promise((r) => setTimeout(r, 2500));
      const words = query.toLowerCase().replace(/\bfrom:/g, '').split(/\s+/).filter((w) => w.length > 1);
      if (!words.length) {
        if (/\b(check|read|latest|unread|show|summari[sz]e|any)\b/i.test(text)) return false;
        this.#say(`Opened ${app.title}.`);
        handled = true;
        return true;
      }
      let snap = null;
      for (let i = 0; i < 5 && !this.stopped; i++) {
        snap = await this.#withAccess(tab, () => b.snapshot(tab.id)).catch(() => null);
        if ((snap?.elements?.length ?? 0) > 5) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (!app.open || !snap) return false;
      const rank = (e) => (e.role === 'link' ? 0 : e.role === 'button' ? 1 : 2);
      const named = (snap.elements ?? []).filter((e) => e.name && String(e.name).length > 3).sort((x, y) => rank(x) - rank(y));
      const score = (e) => words.filter((w) => String(e.name).toLowerCase().includes(w)).length;
      const best = words.length ? named.filter((e) => score(e) > 0).sort((x, y) => score(y) - score(x) || rank(x) - rank(y))[0] : null;
      if (!best) return false;
      await this.#pace();
      const opened = await this.#openElement(tab, best.id);
      if (!opened) return false;
      // Reading or summarising what was opened is left to the model, which now sees the opened item.
      if (/\b(read|summari[sz]e|what|tell|say)\b/i.test(text)) return false;
      this.#say(`Opened "${String(best.name).slice(0, 80)}" in ${app.title}.`);
      handled = true;
      return true;
    } catch {
      return handled;
    } finally {
      this.running = false;
    }
  }

  /** Clicks an element and escalates (Enter, then mouse press) until a tab opens or the page changes; a plain click often only selects a file row. */
  async #openElement(tab, id, frameId, pace) {
    const b = this.browser;
    if (pace) await pace();
    await b.switchTab(tab.id);
    this.tabId = tab.id;
    const before = await b.listTabs();
    const startUrl = before.find((t) => t.id === tab.id)?.url;
    const opened = async () => {
      await b.settle(tab.id);
      await new Promise((r) => setTimeout(r, 800));
      const now = await b.listTabs();
      return now.length > before.length || now.find((t) => t.id === tab.id)?.url !== startUrl;
    };
    const steps = [
      { type: 'click', id },
      { type: 'activate', mode: 'key' },
      { type: 'activate', mode: 'mouse' },
      { type: 'press', key: 'Enter' },
    ];
    for (const step of steps) {
      if (pace) await pace();
      const res = await this.#withAccess(tab, () => b.act(tab.id, step, frameId)).catch((e) => ({ ok: false, error: e?.message }));
      if (res?.ok === false && step.type === 'click') return false;
      if (await opened()) {
        const now = await b.listTabs();
        const fresh = now.find((t) => !before.some((o) => o.id === t.id));
        if (fresh) this.tabId = fresh.id;
        return true;
      }
    }
    return false;
  }

  /** Scrolls a watched tab (current view first) looking for the requested item; opens it and returns true when found. */
  async #scanWatchedTab(alias, tab, text, scrolls) {
    const w = this.watches[alias];
    for (let i = 0; i <= scrolls && !this.stopped; i++) {
      let moved = i === 0;
      if (i > 0) {
        const res = await this.#withAccess(tab, () => this.browser.act(tab.id, { type: 'scroll', direction: 'down' }));
        await this.browser.settle(tab.id);
        moved = !/Did not scroll/.test(res?.message ?? '');
      }
      const before = w.index.length;
      await this.refreshWatch(alias);
      const hit = matchIndex(w.index, text);
      if (hit && normalizeUrl(hit.href)) {
        this.tabId = await this.browser.openTab(normalizeUrl(hit.href));
        this.openedTabs.add(this.tabId);
        this.#say(`Opened "${hit.name}" from ${alias}.`);
        return true;
      }
      // File rows in OneDrive/SharePoint lists are often not links, so match any named element and click it.
      const snap = await this.#withAccess(tab, () => this.browser.snapshot(tab.id)).catch(() => null);
      // Prefer the file-name link/button over the surrounding row, which only selects the file.
      const rank = (e) => (e.role === 'link' ? 0 : e.role === 'button' ? 1 : 2);
      const named = (snap?.elements ?? []).filter((e) => e.name).sort((x, y) => rank(x) - rank(y)).map((e) => ({ name: e.name, id: e.id }));
      const row = matchIndex(named, text);
      if (row) {
        const opened = await this.#openElement(tab, row.id);
        this.#say(opened ? `Opened "${row.name}" from ${alias}.` : `I found "${row.name}" in ${alias} but it would not open. It may only be selected.`);
        return true;
      }
      if (!moved && w.index.length === before) break;
    }
    return false;
  }

  #planVersion = 0;

  // Asks the planner to split the request into workflow steps; null means "treat it as one task".
  async #plan() {
    this.stopped = false;
    this.#planVersion = this.userVersion;
    const controller = (this.abort = new AbortController());
    this.ui.status('thinking');
    try {
      const tab = (await this.browser.listTabs()).find((t) => t.active);
      const prompt = buildPrompt({ history: this.history, notes: this.notes, memory: this.memory, watches: this.watches, tabs: tab ? [tab] : [], log: [], snapshot: null, compact: true })
        .replace('Next JSON action:', 'Workflow plan JSON:');
      const raw = await this.llm.generate({ system: WORKFLOW_PROMPT, prompt, schema: WORKFLOW_SCHEMA, signal: controller.signal, role: 'plan' });
      controller.signal.throwIfAborted();
      return parseWorkflow(raw);
    } catch {
      return null;
    } finally {
      if (this.abort === controller) this.abort = null;
      this.ui.status('idle');
    }
  }

  // Runs workflow steps in order; an interrupt pauses it for 'continue', a new request or Stop drops it.
  async #runWorkflow(wf) {
    this.wf = wf;
    this.stopped = false;
    const total = wf.steps.length;
    if (wf.step === 0 && !wf.started) {
      wf.started = true;
      this.#say(`Here's my plan:\n${wf.steps.map((s, i) => `${i + 1}. ${describeStep(s)}`).join('\n')}`);
    }
    const interrupted = (version) => {
      if (this.stopped) return true;
      if (this.userVersion === version) return false;
      if (wf.pending === 'interrupt') {
        this.suspendedWf = wf;
        this.#say('Paused the workflow. Say "continue" when you want me to carry on.');
      }
      return true;
    };
    try {
      for (; wf.step < total; wf.step++) {
        const s = wf.steps[wf.step];
        const version = this.userVersion;
        this.ui.action(`Workflow step ${wf.step + 1}/${total}: ${describeStep(s)}`);
        if (s.kind === 'task') {
          await this.#runGoal(s.goal);
          if (interrupted(version)) return;
        } else if (s.kind === 'extract') {
          delete this.lists[s.into];
          await this.#runGoal(`${s.what}. Collect every match visible or reachable on the page (scroll if needed), then call save_list {key:"${s.into}", items:[{label, url}]} with at most 25 items, then done.`);
          if (interrupted(version)) return;
          if (!this.lists[s.into]?.length) {
            this.#say(`I couldn't collect "${s.into}", so I stopped the workflow.`);
            return;
          }
          this.#say(`Collected ${this.lists[s.into].length} items:\n${this.lists[s.into].map((it, i) => `${i + 1}. ${it.label}`).join('\n')}`);
        } else if (s.kind === 'foreach') {
          if (!(await this.#runForeach(wf, s, version, interrupted))) return;
        } else if (s.kind === 'watch') {
          await this.#bindWatch(s.alias, s.match);
          if (interrupted(version)) return;
        }
        this.ui.workflowChanged?.(this.#persistable());
      }
      this.#say('Workflow finished.');
    } finally {
      this.batchApproved = false;
      if (this.wf === wf) this.wf = null;
      this.ui.workflowChanged?.(this.#persistable());
    }
  }

  // Returns false when the workflow must stop (cancelled, interrupted or declined).
  async #runForeach(wf, step, version, interrupted) {
    const key = String(wf.step);
    const list = (wf.items[key] ??= (this.lists[step.over] ?? []).map((it) => ({ ...it, status: 'pending' })));
    if (!list.length) {
      this.#say(`There is nothing in "${step.over}" to work on.`);
      return false;
    }
    if (!wf.approved?.[key]) {
      const names = list.map((it, i) => `${i + 1}. ${it.label}`).join('; ');
      this.batchApproved = false;
      if (!(await this.ui.confirm(`${step.do} for these ${list.length}: ${names}`))) {
        this.#say("Okay, I won't do that.");
        return false;
      }
      (wf.approved ??= {})[key] = true;
    }
    this.batchApproved = true;
    for (const [i, item] of list.entries()) {
      if (item.status !== 'pending') continue;
      this.ui.action(`${i + 1}/${list.length}: ${item.label}`);
      const where = item.url ? `Open ${item.url} in a new tab, ` : '';
      const after = item.url ? ', then close that tab' : '';
      await this.#runGoal(`${where}${step.do} — for "${item.label}" only${after}. Call done when finished.`);
      if (interrupted(version)) return false;
      item.status = this.outcome === 'done' ? 'done' : 'failed';
      this.ui.workflowChanged?.(this.#persistable());
    }
    const done = list.filter((it) => it.status === 'done').length;
    const failed = list.filter((it) => it.status !== 'done').map((it) => it.label);
    this.#say(`Finished ${done}/${list.length}.${failed.length ? ` Could not complete: ${failed.join('; ')}.` : ''}`);
    return true;
  }

  async #runGoal(goal) {
    this.goal = goal;
    this.history.push({ role: 'user', content: goal, intent: 'new_action' });
    this.performed.clear();
    await this.#run();
  }

  #persistable() {
    return { wf: this.wf ?? this.suspendedWf, lists: this.lists };
  }

  /** Restores a workflow saved before the service worker restarted; it resumes on 'continue'. */
  restoreWorkflow(saved) {
    this.lists = saved?.lists ?? {};
    if (saved?.wf && saved.wf.step < saved.wf.steps.length) this.suspendedWf = saved.wf;
  }

  async #bindWatch(alias, match) {
    const tabs = await this.browser.listTabs();
    const needle = String(match ?? '').toLowerCase();
    const tab = (needle && tabs.find((t) => `${t.url} ${t.title}`.toLowerCase().includes(needle))) || tabs.find((t) => t.active) || tabs[0];
    if (!tab || tab.restricted) {
      this.#say("I can't watch that tab because the browser protects it.");
      return;
    }
    this.watches[alias] = { tabId: tab.id, url: tab.url, title: tab.title, index: [] };
    await this.refreshWatch(alias);
    const w = this.watches[alias];
    this.ui.watchesChanged?.(this.watches);
    this.memory[`documents_${alias}`.slice(0, 40)] = `When asked to open any document or file, use the watched "${alias}" tab (${(w.title || w.url).slice(0, 60)}) first; do not search the web.`;
    this.ui.memoryChanged?.(this.memory);
    this.#say(`I'm watching "${w.title || w.url}" as ${alias} (${w.index.length} links so far). Ask me to open anything from it later.`);
  }

  /** Re-reads a watched tab's links; keeps the old index if the tab is gone or unreadable. */
  async refreshWatch(alias) {
    const w = this.watches[alias];
    if (!w) return;
    try {
      const tab = (await this.browser.listTabs()).find((t) => t.id === w.tabId);
      if (!tab || tab.restricted) return;
      const snap = await this.#withAccess(tab, () => this.browser.snapshot(tab.id));
      const index = indexFromSnapshot(snap);
      if (index.length) {
        // Keep links seen earlier while scrolling: a feed only shows part of its list at a time.
        const seen = new Set(index.map((i) => i.href));
        const kept = (w.index ?? []).filter((i) => !seen.has(i.href));
        Object.assign(w, { url: snap.url, title: snap.title, index: [...index, ...kept].slice(0, 400) });
      }
    } catch {}
  }

  async refreshWatches() {
    if (this.running) return;
    for (const alias of Object.keys(this.watches)) await this.refreshWatch(alias);
    this.ui.watchesChanged?.(this.watches);
  }

  // Chat reply that leaves the browser and any running task alone.
  async #talk(text) {
    const controller = (this.talkAbort = new AbortController());
    let looking = false;
    this.ui.emotion?.('happy');
    try {
      let image;
      const tab = await this.browser.listTabs().then((tabs) => tabs.find((t) => t.id === this.tabId) ?? tabs.find((t) => t.active)).catch(() => undefined);
      if (wantsVision(text) && this.settings().useScreenshots !== false) {
        try {
          if (tab) image = await this.browser.screenshot(tab.id);
        } catch {}
      }
      // Let questions about the page ("what does this cost?") be answered from it. Never asks for site access.
      let snapshot = null;
      if (tab?.restricted) snapshot = { url: tab.url, title: tab.title, restricted: true, elements: [] };
      else if (tab && (image || needsPageContext(text))) snapshot = await this.browser.snapshot(tab.id).catch(() => null);
      // A running task owns the status; otherwise show that this reply is read off the page.
      looking = !this.running && Boolean(image || (snapshot && !snapshot.restricted));
      if (looking) this.ui.status('looking');
      const prompt = buildPrompt({ history: this.history, notes: this.notes, memory: this.memory, tabs: [], log: [], snapshot, compact: true })
        .replace(/\n## Open tabs\n/, '\n')
        .replace('Next JSON action:', 'Reply to the latest [talk] message:');
      const raw = await this.llm.generate({ system: this.#systemPrompt(TALK_PROMPT), prompt, schema: TALK_SCHEMA, signal: controller.signal, image, role: 'chat' });
      controller.signal.throwIfAborted();
      const { say, emotion } = parseTalk(raw);
      this.ui.emotion?.(emotion ?? 'happy');
      this.#say(this.#withSound(say));
    } catch (e) {
      if (isAbort(e) || controller.signal.aborted) return;
      this.ui.emotion?.('sad');
      this.ui.error(e?.message || String(e));
    } finally {
      if (this.talkAbort === controller) this.talkAbort = null;
      if (looking && !this.running) this.ui.status('idle');
    }
  }

  /** Hard stop. Conversation context and notes are kept so the user can resume. */
  stop() {
    this.stopped = true;
    this.abort?.abort('stopped');
    this.talkAbort?.abort('stopped');
    this.#stopPageScroll();
    this.ui.cancelPrompts?.();
  }

  // Any new non-talk user message or Stop ends a running auto_scroll.
  #stopPageScroll() {
    this.scrolling = false;
    if (this.tabId == null) return;
    Promise.resolve(this.browser.act(this.tabId, { type: 'stop_scroll' })).catch(() => {});
  }

  async #run() {
    this.running = true;
    this.stopped = false;
    this.tabId = null;
    this.log = [];
    this.outcome = null;
    let steps = 0;
    try {
      while (!this.stopped) {
        const { maxSteps } = this.settings();
        if (steps >= maxSteps) {
          this.#say(`I've taken ${maxSteps} steps without finishing. Tell me to continue if you'd like me to keep going.`);
          this.outcome = 'steps';
          break;
        }
        const version = this.userVersion;
        const controller = (this.abort = new AbortController());
        this.ui.status('looking');

        let snapshot;
        let decision;
        try {
          snapshot = await this.#observe();
          this.ui.status('thinking');
          decision = await this.#decide(snapshot, controller.signal);
        } catch (e) {
          if (this.stopped) break;
          if (controller.signal.aborted) continue; // interrupted: re-plan with the new message
          this.ui.emotion?.('sad');
          this.ui.error(e?.message || String(e));
          this.outcome = 'error';
          break;
        }

        // A message that arrived while the model was answering supersedes this plan.
        if (this.userVersion !== version) continue;
        steps++;

        const action = decision.action;
        this.ui.emotion?.(decision.emotion ?? (action.type === 'done' ? 'happy' : 'neutral'));
        if (decision.say) this.#say(this.#withSound(decision.say));

        if (action.type === 'done') {
          if (action.summary && action.summary !== decision.say) this.#say(decision.say ? action.summary : this.#withSound(action.summary));
          if (this.userVersion !== version) continue;
          this.outcome = 'done';
          break;
        }
        if (action.type === 'ask_user') {
          this.#say(action.question);
          this.outcome = 'ask';
          break;
        }

        const repeat = this.#alreadyDone(action, snapshot);
        if (repeat) {
          this.log.push({ action, result: repeat });
          this.ui.status('thinking');
          if (++this.repeatsBlocked >= 3) {
            this.#say("That already looks done, so I'll stop here instead of repeating it.");
            break;
          }
          continue;
        }

        this.ui.status(LOOKING_ACTIONS.has(action.type) ? 'looking' : 'acting');
        this.ui.action(describeAction(action));
        let result = await this.#execute(action, snapshot);
        this.repeatsBlocked = 0;
        const recovery = await this.#recoverFromUnexpectedNavigation(action, snapshot);
        if (recovery) result = `${result} ${recovery}`;
        else this.#recordPerformed(action, snapshot, result);
        this.log.push({ action, result });
        if (this.#looping()) {
          this.log.push({ action: { type: 'note' }, result: 'You are repeating yourself. Try a different approach or ask_user.' });
        }
      }
    } finally {
      this.running = false;
      this.abort = null;
      this.ui.status('idle');
    }
  }

  // Vocal sound tags are only worth their prompt tokens when replies are spoken; the small trained model skips them.
  #systemPrompt(base) {
    const s = this.settings();
    return s.speakReplies && s.vocalSounds !== false && s.provider !== 'training' ? `${base}\n\n${SOUND_PROMPT}` : base;
  }

  #withSound(text) {
    const s = this.settings();
    return s.speakReplies && s.vocalSounds !== false && s.provider !== 'training' ? ensureSoundTag(text) : text;
  }

  #say(text) {
    this.history.push({ role: 'assistant', content: text });
    this.ui.say(text);
  }

  repeatsBlocked = 0;

  // Repeating these is harmless, so they are never treated as "already done".
  static REPEATABLE = new Set(['scroll', 'auto_scroll', 'stop_scroll', 'press', 'read', 'wait', 'history', 'like', 'tab', 'activate', 'remember', 'memorize', 'forget', 'save_list', 'play_song', 'watch_tab', 'open_from', 'switch_tab', 'find_tabs', 'close_tab', 'ask_user', 'done']);

  #actionKey(action, snapshot) {
    if (Agent.REPEATABLE.has(action.type)) return null;
    const el = action.id != null ? snapshot?.elements?.find((e) => e.id === action.id) : undefined;
    // The scroll bucket tells apart identical controls (e.g. "Like") on different posts of one page.
    const bucket = Math.round((snapshot?.scroll?.y ?? 0) / 400);
    const target = el?.name ?? action.url ?? action.id ?? '';
    return JSON.stringify([action.type, snapshot?.url, target, action.text ?? action.value ?? '', bucket]);
  }

  /** Returns a note for the model when this exact action already succeeded here and the page shows nothing to redo. */
  #alreadyDone(action, snapshot) {
    if (action.type === 'navigate' && snapshot?.url && normalizeUrl(action.url) === snapshot.url) {
      return `You are already on ${snapshot.url}. Do not navigate again; continue with the task or call done.`;
    }
    if (action.type === 'open_tab') {
      const url = normalizeUrl(action.url);
      const tab = this.tabs?.find((t) => t.url === url);
      if (tab) return `Tab ${tab.id} is already open at ${url}. Use switch_tab instead of opening it again.`;
    }
    const key = this.#actionKey(action, snapshot);
    const el = action.id != null ? snapshot?.elements?.find((e) => e.id === action.id) : undefined;
    // An unpressed/unchecked control means the earlier attempt did not stick, so a retry is legitimate.
    if (!key || !this.performed.has(key) || el?.pressed === false || el?.checked === false) return null;
    return `Already performed earlier in this task (${this.performed.get(key)}). Check the current page and the notes; if it worked, move on or call done instead of repeating it.`;
  }

  #recordPerformed(action, snapshot, result) {
    const key = this.#actionKey(action, snapshot);
    if (key && !String(result).startsWith('error') && !/declined/.test(String(result))) this.performed.set(key, String(result).slice(0, 80));
  }

  /** A click that should not leave the page but did (e.g. a 404 route): go back and point the model at the keyboard fallback. */
  async #recoverFromUnexpectedNavigation(action, snapshot) {
    if ((action.type !== 'click' && action.type !== 'like') || !snapshot?.url || this.tabId == null) return null;
    const el = action.id != null ? snapshot.elements?.find((e) => e.id === action.id) : undefined;
    if (el?.href || el?.role === 'link') return null;
    // Only reaction-style controls must stay on the page; any other click may legitimately navigate (cards, tiles, menus).
    if (action.type !== 'like' && !/\b(like|react|reaction|celebrate|support|love|insightful|funny)\b/i.test(el?.name ?? '')) return null;
    try {
      const tab = (await this.browser.listTabs()).find((t) => t.id === this.tabId);
      if (!tab || !tab.url || tab.url === snapshot.url) return null;
      // Dialog/apply flows legitimately change the address (query, hash or /apply path) without leaving the page.
      const from = new URL(snapshot.url);
      const to = new URL(tab.url);
      if (from.origin === to.origin && from.pathname === to.pathname) return null;
      if (/\b(apply|next|continue|submit|review|done|save|follow|connect|message|send)\b/i.test(el?.name ?? '')) return null;
      const landed = tab.url;
      await this.browser.navigate(this.tabId, snapshot.url);
      await this.browser.settle(this.tabId);
      return `That unexpectedly navigated to ${landed}, so I went back to ${snapshot.url}. Do not click it again; use tab {until} then activate.`;
    } catch {
      return null;
    }
  }

  #looping() {
    const last = this.log.slice(-3).filter((e) => e.action.type !== 'note');
    return last.length === 3 && last.every((e) => JSON.stringify(e.action) === JSON.stringify(last[0].action));
  }

  async #observe() {
    const b = this.browser;
    let tabs = await b.listTabs();
    let tab = tabs.find((t) => t.id === this.tabId);
    if (!tab) {
      tab = tabs.find((t) => t.active) ?? tabs[0];
      this.tabId = tab?.id ?? null;
    }
    this.tabs = tabs;
    if (!tab) return { url: '', title: '', error: 'No open tab.', elements: [] };
    if (tab.restricted) return { url: tab.url, title: tab.title, restricted: true, elements: [] };
    try {
      return await this.#withAccess(tab, () => b.snapshot(tab.id));
    } catch (e) {
      return { url: tab.url, title: tab.title, error: e.message, elements: [] };
    }
  }

  async #decide(snapshot, signal) {
    signal.throwIfAborted();
    this.snapshot = snapshot;
    let correction;
    for (let attempt = 0; attempt < 3; attempt++) {
      const prompt = buildPrompt({
        history: this.history,
        notes: this.notes, memory: this.memory, watches: this.watches,
        tabs: this.tabs,
        currentTabId: this.tabId,
        log: this.log,
        snapshot,
        correction,
        compact: this.settings().provider === 'training',
      });
      const image = this.settings().useScreenshots ? await this.#screenshot(snapshot) : undefined;
      const raw = await this.llm.generate({ system: this.#systemPrompt(this.settings().provider === 'training' ? COMPACT_SYSTEM_PROMPT : SYSTEM_PROMPT), prompt, schema: DECISION_SCHEMA, signal, image, role: 'plan' });
      signal.throwIfAborted();
      try {
        return parseDecision(raw);
      } catch (e) {
        correction = e.message;
      }
    }
    throw new Error(`The model did not return a usable action (${correction}).`);
  }

  async #screenshot(snapshot) {
    if (snapshot.restricted || snapshot.error) return undefined;
    try {
      return await this.browser.screenshot(this.tabId);
    } catch {
      return undefined;
    }
  }

  /** Runs fn; if the extension lacks access to the tab's site, asks the user once and retries. */
  async #withAccess(tab, fn) {
    try {
      return await fn();
    } catch (e) {
      if (e?.name !== 'AccessError') throw e;
      const granted = await this.ui.requestAccess(e.origin ?? tab.url);
      if (!granted) throw new Error(`No permission to use ${e.origin ?? tab.url}.`);
      return await fn();
    }
  }

  /** Focuses a control by its name with the keyboard emulation, presses it, then falls back to a mouse press. */
  async #keyboardFallback(tab, name) {
    const b = this.browser;
    const act = (a) => this.#withAccess(tab, () => b.act(this.tabId, a)).catch((e) => ({ ok: false, error: e?.message }));
    const focus = await act({ type: 'tab', until: name });
    if (!focus.ok) return `Keyboard fallback could not find "${name}" (${focus.error}).`;
    const before = (await b.listTabs().catch(() => [])).map((t) => `${t.id}:${t.url}`).join();
    const key = await act({ type: 'activate', mode: 'key' });
    await b.settle(this.tabId);
    if (!key.ok) return `Keyboard fallback focused "${name}" but could not press it: ${key.error}`;
    const after = (await b.listTabs().catch(() => [])).map((t) => `${t.id}:${t.url}`).join();
    if (after !== before) return `I automatically used the keyboard: focused "${name}" and pressed Enter; the page changed.`;
    const mouse = await act({ type: 'activate', mode: 'mouse' });
    await b.settle(this.tabId);
    return `I automatically retried with the keyboard (Enter) and then a mouse press on "${name}"${mouse.ok ? '' : `: ${mouse.error}`}. Check the page before repeating anything.`;
  }

  async #execute(action, snapshot) {
    const b = this.browser;
    const tab = this.tabs?.find((t) => t.id === this.tabId) ?? { id: this.tabId };
    try {
      const element = action.id != null ? snapshot.elements?.find((e) => e.id === action.id) : undefined;
      const reason = this.settings().confirmConsequential ? consequentialReason(action, element) : null;
      if (reason && !this.batchApproved && !(await this.ui.confirm(reason))) return 'The user declined this action.';

      switch (action.type) {
        case 'click':
        case 'like':
        case 'tab':
        case 'activate':
        case 'type':
        case 'select':
        case 'scroll':
        case 'auto_scroll':
        case 'stop_scroll':
        case 'press':
        case 'read': {
          let res = await this.#withAccess(tab, () => b.act(this.tabId, action));
          if (action.type === 'click' || action.type === 'like' || (action.type === 'type' && action.submit) || action.type === 'press') {
            await b.settle(this.tabId);
          }
          if (action.type === 'auto_scroll' && res.ok) this.scrolling = true;
          // A click that failed or changed nothing is retried through the keyboard without another model round trip.
          if (action.type === 'click' && element?.name && (!res.ok || res.noEffect)) {
            const via = await this.#keyboardFallback(tab, element.name);
            if (via) return `${res.ok ? res.message : `Click failed (${res.error})`} ${via}`;
          }
          return res.ok ? res.message || 'ok' : `error: ${res.error}`;
        }
        case 'navigate': {
          const url = normalizeUrl(action.url);
          if (!url) return `error: "${action.url}" is not a valid http(s) URL.`;
          await b.navigate(this.tabId, url);
          return `Navigated to ${url}.`;
        }
        case 'open_tab': {
          const url = normalizeUrl(action.url);
          if (!url) return `error: "${action.url}" is not a valid http(s) URL.`;
          this.tabId = await b.openTab(url);
          this.openedTabs.add(this.tabId);
          return `Opened new tab ${this.tabId} at ${url}.`;
        }
        case 'switch_tab': {
          const tabs = await b.listTabs();
          if (!tabs.some((t) => t.id === action.tabId)) return `error: no tab ${action.tabId}.`;
          await b.switchTab(action.tabId);
          this.tabId = action.tabId;
          return `Switched to tab ${action.tabId}.`;
        }
        case 'find_tabs': {
          const words = String(action.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
          const tabs = await b.listTabs();
          const hits = tabs.filter((t) => words.every((w) => `${t.title} ${t.url}`.toLowerCase().includes(w)));
          if (!hits.length) return `No open tab matches "${action.query ?? ''}". Open tabs: ${tabs.slice(0, 30).map((t) => `[${t.id}] ${String(t.title).slice(0, 40)}`).join('; ')}`;
          return `Matching tabs (use switch_tab with the id): ${hits.slice(0, 15).map((t) => `[${t.id}] ${String(t.title).slice(0, 60)} — ${String(t.url).slice(0, 100)}`).join('; ')}`;
        }
        case 'close_tab': {
          const id = action.tabId ?? this.tabId;
          // Never close a tab the user had open unless they asked for it.
          const lastUser = [...this.history].reverse().find((m) => m.role === 'user')?.content ?? '';
          if (!this.openedTabs.has(id) && !/\b(close|shut|quit|exit|remove)\b/i.test(lastUser)) {
            return 'error: that tab was not opened by you and the user did not ask to close it. Leave it open and call done.';
          }
          await b.closeTab(id);
          this.openedTabs.delete(id);
          if (id === this.tabId) this.tabId = null;
          return `Closed tab ${id}.`;
        }
        case 'history': {
          const days = Number(action.days) || undefined;
          const searches = action.searches === true || action.searches === 'true';
          const items = await b.history(String(action.text ?? '').slice(0, 100), { days, searches });
          if (!items.length) return searches ? 'No web searches found in the browser history for that period.' : 'No matching history entries.';
          const lines = searches
            ? items.map((h) => `${h.visited} searched: ${h.query.slice(0, 100)}`)
            : items.map((h) => `${h.visited} ${h.title.slice(0, 60)} — ${h.url.slice(0, 100)}`);
          return lines.join('\n').slice(0, 2500);
        }
        case 'remember': {
          if (!(action.key in this.notes) && Object.keys(this.notes).length >= MAX_NOTES) {
            return `error: notes are full (${MAX_NOTES}).`;
          }
          this.notes[String(action.key).slice(0, 40)] = String(action.value).slice(0, 500);
          return 'Noted.';
        }
        case 'memorize': {
          const key = String(action.key).slice(0, 40);
          if (!(key in this.memory) && Object.keys(this.memory).length >= MAX_MEMORY) {
            return `error: memory is full (${MAX_MEMORY}). Forget something first.`;
          }
          this.memory[key] = String(action.value).slice(0, 500);
          this.ui.memoryChanged?.(this.memory);
          return 'Saved to permanent memory.';
        }
        case 'forget': {
          const key = String(action.key).slice(0, 40);
          if (!(key in this.memory)) return `error: no memory named "${key}".`;
          delete this.memory[key];
          this.ui.memoryChanged?.(this.memory);
          return 'Forgotten.';
        }
        case 'save_list': {
          const items = normalizeItems(action.items);
          if (!items.length) return 'error: items must be a non-empty list of {label, url}.';
          this.lists[String(action.key).slice(0, 40)] = items;
          return `Saved ${items.length} items as "${action.key}".`;
        }
        case 'watch_tab': {
          await this.#bindWatch(String(action.alias).slice(0, 40));
          return this.watches[action.alias] ? `Watching tab as ${action.alias}.` : 'error: that tab cannot be watched.';
        }
        case 'open_from': {
          const w = this.watches[action.alias];
          if (!w) return `error: no watched tab "${action.alias}".`;
          await this.refreshWatch(action.alias);
          const hit = matchIndex(w.index, action.query);
          if (!hit) return `error: nothing matching "${action.query}" in ${action.alias}. Known links: ${w.index.slice(0, 10).map((i) => i.name).join(' | ')}`;
          const url = normalizeUrl(hit.href);
          if (!url) return `error: unsafe link ${hit.href}.`;
          this.tabId = await b.openTab(url);
          this.openedTabs.add(this.tabId);
          return `Opened "${hit.name}" in new tab ${this.tabId}.`;
        }
        case 'play_song': {
          const query = String(action.query).trim().slice(0, 120);
          const res = await this.#withAccess({ id: null, url: 'https://www.youtube.com/' }, () => b.playSong(query));
          return res.ok ? `Playing "${res.title}" in background tab ${res.tabId}; the current tab was not changed.` : `error: ${res.error}`;
        }
        case 'wait':
          await b.settle(this.tabId);
          return 'Waited for the page.';
        default:
          return `error: unsupported action ${action.type}.`;
      }
    } catch (e) {
      if (isAbort(e)) throw e;
      return `error: ${e?.message || e}`;
    }
  }
}
