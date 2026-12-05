import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../lib/agent.js';
import { parseDecision, consequentialReason, normalizeUrl, formatSnapshot } from '../lib/protocol.js';
import { createLlm, prepareChromeBuiltIn, TRAINING_API_BASE_URL } from '../lib/llm.js';
import { normalizeSettings, parseServerCredentials } from '../lib/settings.js';
import { splitForSpeech, toSpeechItems } from '../lib/speech.js';
import { stripSoundTags, SOUND_TAGS } from '../lib/vocal-sounds.js';
import { readFileSync } from 'node:fs';
import { buildInstaller, installerKind } from '../lib/installer.js';

test('parseDecision extracts JSON from fenced, noisy output', () => {
  const d = parseDecision('Sure!\n```json\n{"say":"On it {ok}","action":{"type":"click","id":3}}\n```');
  assert.deepEqual(d, { say: 'On it {ok}', action: { type: 'click', id: 3 } });
});

test('parseDecision rejects unknown actions and missing fields', () => {
  assert.throws(() => parseDecision('{"action":{"type":"hack"}}'), /Unknown action/);
  assert.throws(() => parseDecision('{"action":{"type":"type","id":1}}'), /requires "text"/);
  assert.throws(() => parseDecision('no json'), /JSON/);
});

test('consequentialReason flags risky clicks only', () => {
  assert.ok(consequentialReason({ type: 'click', id: 1 }, { name: 'Place order' }));
  assert.equal(consequentialReason({ type: 'click', id: 1 }, { name: 'Search' }), null);
  assert.ok(consequentialReason({ type: 'close_tab' }));
});

test('normalizeUrl only accepts http(s) or bare domains', () => {
  assert.equal(normalizeUrl('example.com/a'), 'https://example.com/a');
  assert.equal(normalizeUrl('javascript:alert(1)'), null);
  assert.equal(normalizeUrl('chrome://settings'), null);
});

test('formatSnapshot respects the size budget', () => {
  const elements = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, role: 'link', name: `Link number ${i}` }));
  const out = formatSnapshot({ url: 'https://x.test', title: 'X', elements, text: 'hello' }, { maxChars: 2000 });
  assert.ok(out.length <= 2100);
  assert.match(out, /more elements omitted/);
});

function harness(replies, { onGenerate } = {}) {
  const calls = [];
  const said = [];
  const acted = [];
  const tab = { id: 1, title: 'T', url: 'https://x.test', active: true, restricted: false };
  const snap = { url: tab.url, title: 'T', elements: [{ id: 1, role: 'button', name: 'Buy now' }, { id: 2, role: 'link', name: 'Next' }], text: '' };
  const browser = {
    listTabs: async () => [tab],
    snapshot: async () => snap,
    act: async (_t, a) => (acted.push(a), { ok: true, message: 'ok' }),
    settle: async () => {},
    history: async (q) => [{ title: `Page ${q}`, url: 'https://h.test/a', visited: '2026-12-01 10:00' }],
  };
  const queue = [...replies];
  const llm = {
    async generate({ prompt, signal }) {
      calls.push(prompt);
      signal.throwIfAborted();
      if (onGenerate) await onGenerate(signal, calls.length);
      signal.throwIfAborted();
      return queue.shift();
    },
  };
  let confirmAnswer = true;
  const statuses = [];
  const ui = {
    say: (t) => said.push(t),
    status: (st) => statuses.push(st),
    action() {},
    error: (e) => said.push(`ERR:${e}`),
    confirm: async () => confirmAnswer,
    requestAccess: async () => false,
  };
  const agent = new Agent({ llm, browser, ui, settings: () => ({ maxSteps: 10, confirmConsequential: true }) });
  return { agent, calls, said, acted, statuses, setConfirm: (v) => (confirmAnswer = v) };
}

test('agent runs actions until done', async () => {
  const h = harness([
    '{"action":{"type":"click","id":2}}',
    '{"say":"Finished","action":{"type":"done","summary":"All set"}}',
  ]);
  await h.agent.submit('go next');
  assert.deepEqual(h.acted, [{ type: 'click', id: 2 }]);
  assert.deepEqual(h.said, ['Finished', 'All set']);
  assert.match(h.calls[1], /click id=2 => ok/);
});

test('agent reports looking while reading the page and acting while changing it', async () => {
  const h = harness([
    '{"action":{"type":"read"}}',
    '{"action":{"type":"click","id":2}}',
    '{"action":{"type":"done","summary":"ok"}}',
  ]);
  await h.agent.submit('read this page');
  const steps = h.statuses.filter((st) => st !== 'idle');
  assert.deepEqual(steps.slice(0, 6), ['looking', 'thinking', 'looking', 'looking', 'thinking', 'acting']);
  assert.equal(h.statuses.at(-1), 'idle');
});

test('agent reads browser history through the history action', async () => {
  const h = harness([
    '{"action":{"type":"history","text":"cats"}}',
    '{"action":{"type":"done","summary":"ok"}}',
  ]);
  await h.agent.submit('show my history');
  assert.match(h.calls[1], /Page cats — https:\/\/h\.test\/a/);
});

test('agent retries once on malformed output, then reports failure', async () => {
  const h = harness(['garbage', '{"action":{"type":"done","summary":"ok"}}']);
  await h.agent.submit('x');
  assert.match(h.calls[1], /previous reply was rejected/);
  assert.deepEqual(h.said, ['ok']);

  const bad = harness(['nope', 'still nope']);
  await bad.agent.submit('x');
  assert.match(bad.said[0], /^ERR:/);
});

test('declined confirmation skips the action', async () => {
  const h = harness(['{"action":{"type":"click","id":1}}', '{"action":{"type":"done","summary":"stopped"}}']);
  h.setConfirm(false);
  await h.agent.submit('buy it');
  assert.equal(h.acted.length, 0);
  assert.match(h.calls[1], /user declined/);
});

test('a message sent mid-planning interrupts and is included in the next plan', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const h = harness(
    ['{"action":{"type":"done","summary":"Answered"}}'],
    { onGenerate: async (_s, n) => { if (n === 1) await gate; } },
  );
  const run = h.agent.submit('first task');
  await new Promise((r) => setTimeout(r, 20));
  const second = h.agent.submit('actually, what is on this page?');
  release();
  await Promise.all([run, second]);
  assert.equal(h.calls.length, 2);
  assert.match(h.calls[1], /what is on this page/);
  assert.deepEqual(h.said, ['Answered']);
});

test('stop ends the run but keeps conversation context', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const h = harness(['x'], { onGenerate: () => gate });
  const run = h.agent.submit('long task');
  await new Promise((r) => setTimeout(r, 20));
  h.agent.stop();
  release();
  await run;
  assert.equal(h.agent.running, false);
  assert.equal(h.agent.history[0].content, 'long task');
});

test('auto_scroll accepts direction up and passes it to the page', async () => {
  const h = harness([
    JSON.stringify({ action: { type: 'auto_scroll', direction: 'up', speed: 'slow' } }),
    JSON.stringify({ action: { type: 'done', summary: 'Scrolling up.' } }),
  ]);
  await h.agent.submit('scroll up the page');
  assert.deepEqual(h.acted[0], { type: 'auto_scroll', direction: 'up', speed: 'slow' });
  h.agent.stop();
});

test('auto_scroll is a valid action and a new user message stops page scrolling', async () => {
  const h = harness([
    JSON.stringify({ action: { type: 'auto_scroll', speed: 'slow' } }),
    JSON.stringify({ action: { type: 'done', summary: 'Scrolling.' } }),
  ]);
  await h.agent.submit('browse the results');
  assert.deepEqual(h.acted[0], { type: 'auto_scroll', speed: 'slow' });
  h.acted.length = 0;
  h.agent.submit('stop');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(h.acted[0], { type: 'stop_scroll' });
  h.agent.stop();
});

test('parseDecision keeps a valid avatar emotion and drops unknown ones', () => {
  assert.equal(parseDecision('{"emotion":"happy","action":{"type":"wait"}}').emotion, 'happy');
  assert.equal(parseDecision('{"emotion":"furious","action":{"type":"wait"}}').emotion, undefined);
});

test('hosted text model submits a queued job and returns its completion', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    const body = url.endsWith('/jobs')
      ? { job_id: 'job-1', status: 'PENDING' }
      : { status: 'COMPLETED', result: { generated_text: '{"action":{"type":"done"}}' } };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    const llm = createLlm(
      () => ({ provider: 'training', apiKey: 'secret-test-token', trainingModel: 'qwen25-7b' }),
      { chromeGenerate: () => assert.fail('should not use Chrome built-in model') },
    );
    const text = await llm.generate({
      system: 'system instructions',
      prompt: 'current page and task',
      signal: new AbortController().signal,
    });
    assert.equal(text, '{"action":{"type":"done"}}');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, `${TRAINING_API_BASE_URL}/jobs`);
    assert.equal(calls[0].options.headers.Authorization, 'Bearer secret-test-token');
    const requestBody = JSON.parse(calls[0].options.body);
    assert.deepEqual(
      { model: requestBody.model, prompt: requestBody.prompt, max_new_tokens: requestBody.max_new_tokens },
      {
        model: 'qwen25-7b',
        prompt: 'system instructions\n\ncurrent page and task',
        max_new_tokens: 128,
      },
    );
    assert.match(requestBody.request_id, /^[0-9a-f]{32}$/);
    assert.equal(calls[0].options.body.includes('image_base64'), false);
    assert.equal(calls[1].url, `${TRAINING_API_BASE_URL}/jobs/job-1`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('hosted vision model sends image bytes as base64', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    const body = url.endsWith('/jobs')
      ? { job_id: 'job-vision', status: 'PENDING' }
      : { status: 'COMPLETED', result: { generated_text: '{"action":{"type":"done"}}' } };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    const llm = createLlm(
      () => ({ provider: 'training', apiKey: 'secret-test-token', trainingModel: 'qwen2-vl-7b' }),
    );
    await llm.generate({
      system: 'system instructions',
      prompt: 'describe this page',
      image: 'data:image/jpeg;base64,aGVsbG8=',
      signal: new AbortController().signal,
    });
    assert.equal(JSON.parse(calls[0].options.body).image_base64, 'aGVsbG8=');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('hosted provider resumes an interrupted job before submitting the next prompt', async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const calls = [];
  let submissions = 0;
  globalThis.fetch = async (url, options) => {
    calls.push(url);
    if (url.endsWith('/jobs')) {
      submissions++;
      if (submissions === 1) controller.abort();
      return new Response(JSON.stringify({ job_id: `job-${submissions}`, status: 'PENDING' }), { status: 200 });
    }
    return new Response(
      JSON.stringify({ status: 'COMPLETED', result: { generated_text: '{"action":{"type":"done"}}' } }),
      { status: 200 },
    );
  };
  try {
    const llm = createLlm(
      () => ({ provider: 'training', apiKey: 'secret-test-token', trainingModel: 'qwen25-7b' }),
    );
    await assert.rejects(
      llm.generate({ system: 'system', prompt: 'interrupted task', signal: controller.signal }),
      { name: 'AbortError' },
    );
    const result = await llm.generate({
      system: 'system',
      prompt: 'next task',
      signal: new AbortController().signal,
    });
    assert.equal(result, '{"action":{"type":"done"}}');
    assert.deepEqual(calls, [
      `${TRAINING_API_BASE_URL}/jobs`,
      `${TRAINING_API_BASE_URL}/jobs/job-1`,
      `${TRAINING_API_BASE_URL}/jobs`,
      `${TRAINING_API_BASE_URL}/jobs/job-2`,
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Chrome built-in model explains when a user gesture is required', async () => {
  const originalSelf = globalThis.self;
  const originalLanguageModel = globalThis.LanguageModel;
  globalThis.self = globalThis;
  globalThis.LanguageModel = {
    availability: async () => 'downloadable',
    create: async () => {
      throw new DOMException(
        'Requires a user gesture when availability is "downloadable".',
        'NotAllowedError',
      );
    },
  };
  try {
    await assert.rejects(prepareChromeBuiltIn(), /click "Prepare built-in model"/i);
  } finally {
    if (originalSelf === undefined) delete globalThis.self;
    else globalThis.self = originalSelf;
    if (originalLanguageModel === undefined) delete globalThis.LanguageModel;
    else globalThis.LanguageModel = originalLanguageModel;
  }
});

test('classifyIntent tags talk, interrupt, continue and actions', async () => {
  const { classifyIntent } = await import('../lib/protocol.js');
  assert.equal(classifyIntent('hello Extenxia, how are you'), 'talk');
  assert.equal(classifyIntent('open my LinkedIn account'), 'new_action');
  assert.equal(classifyIntent('wait I would like to like that post', { active: true }), 'interrupt');
  assert.equal(classifyIntent('what is capital of Japan', { active: true }), 'talk');
  assert.equal(classifyIntent('do you like his post image', { active: true }), 'talk');
  assert.equal(classifyIntent('what is on this page?', { active: true }), 'interrupt');
  assert.equal(classifyIntent('ok', { paused: true }), 'continue');
  assert.equal(classifyIntent('ok', { active: true, paused: true }), 'ack');
  assert.equal(classifyIntent('ok'), 'new_action');
});

test('talk is answered without touching the browser; interrupt pauses and continue resumes', async () => {
  const h = harness([
    '{"action":{"type":"auto_scroll"}}',
    '{"action":{"type":"done","summary":"scrolling"}}',
    '{"say":"Tokyo!","emotion":"happy"}',
    '{"action":{"type":"done","summary":"liked"}}',
    '{"action":{"type":"done","summary":"scrolling again"}}',
  ]);
  await h.agent.submit('scroll the feed');
  assert.equal(h.agent.goal, 'scroll the feed');
  const actedBefore = h.acted.length;
  await h.agent.submit('what is capital of Japan');
  assert.deepEqual(h.said.at(-1), 'Tokyo!');
  assert.equal(h.acted.length, actedBefore);
  await h.agent.submit('wait, like that post');
  assert.deepEqual(h.agent.suspended, { goal: 'scroll the feed' });
  await h.agent.submit('ok');
  assert.equal(h.agent.suspended, null);
  assert.equal(h.agent.goal, 'scroll the feed');
  assert.match(h.calls.at(-1), /Resume the paused task: scroll the feed/);
});

test('router sends images to the vision model, chat to a fast model, and queues chat ahead of planning', async () => {
  const { routeFor, PriorityQueue, withFallback } = await import('../lib/router.js');
  assert.deepEqual(routeFor({ role: 'plan', image: 'data:x' }), ['qwen2-vl-7b']);
  assert.equal(routeFor({ role: 'chat' })[0], 'qwen3-4b');
  assert.equal(routeFor({ role: 'plan' })[0], 'qwen25-7b');

  const q = new PriorityQueue();
  const order = [];
  let release;
  const first = q.run(2, () => new Promise((r) => (release = r)).then(() => order.push('plan1')));
  const plan2 = q.run(2, async () => order.push('plan2'));
  const chat = q.run(0, async () => order.push('chat'));
  release();
  await Promise.all([first, plan2, chat]);
  assert.deepEqual(order, ['plan1', 'chat', 'plan2']);

  const tried = [];
  const out = await withFallback(['a', 'b'], async (m) => {
    tried.push(m);
    if (m === 'a') throw new Error('down');
    return m;
  });
  assert.deepEqual([out, tried], ['b', ['a', 'b']]);
});

test('memorize and forget manage permanent memory and surface it in later prompts', async () => {
  const h = harness([
    '{"action":{"type":"memorize","key":"tone","value":"likes short replies"}}',
    '{"action":{"type":"done","summary":"saved"}}',
    '{"action":{"type":"forget","key":"tone"}}',
    '{"action":{"type":"done","summary":"gone"}}',
  ]);
  const saved = [];
  h.agent.ui.memoryChanged = (m) => saved.push({ ...m });
  await h.agent.submit('remember I like short replies');
  assert.deepEqual(saved[0], { tone: 'likes short replies' });
  assert.match(h.calls.at(-1), /Saved memory[\s\S]*tone: likes short replies/);
  await h.agent.submit('forget that');
  assert.deepEqual(saved.at(-1), {});
});

test('an action already performed on the same page is not repeated', async () => {
  const h = harness([
    '{"action":{"type":"click","id":2}}',
    '{"action":{"type":"click","id":2}}',
    '{"action":{"type":"done","summary":"ok"}}',
  ]);
  await h.agent.submit('go next');
  assert.deepEqual(h.acted, [{ type: 'click', id: 2 }]);
  assert.match(h.calls.at(-1), /Already performed earlier in this task/);
});

test('an unexpected navigation after a reaction click is undone and the keyboard fallback is suggested', async () => {
  const h = harness([
    '{"action":{"type":"like","id":1}}',
    '{"action":{"type":"tab","until":"Buy"}}',
    '{"action":{"type":"done","summary":"ok"}}',
  ]);
  const tab = { id: 1, title: 'T', url: 'https://x.test', active: true, restricted: false };
  let navigated;
  h.agent.browser.listTabs = async () => [tab];
  h.agent.browser.navigate = async (_id, url) => { navigated = url; tab.url = url; };
  const act = h.agent.browser.act;
  h.agent.browser.act = async (t, a) => {
    if (a.type === 'like') tab.url = 'https://x.test/404';
    return act(t, a);
  };
  h.setConfirm(true);
  await h.agent.submit('press it');
  assert.equal(navigated, 'https://x.test');
  assert.match(h.calls.at(-2), /unexpectedly navigated to https:\/\/x\.test\/404/);
  assert.deepEqual(h.acted.at(-1), { type: 'tab', until: 'Buy' });
});

test('a normal click that navigates is left alone', async () => {
  const h = harness(['{"action":{"type":"click","id":1}}', '{"action":{"type":"done","summary":"ok"}}']);
  const tab = { id: 1, title: 'T', url: 'https://x.test', active: true, restricted: false };
  let navigated;
  h.agent.browser.listTabs = async () => [tab];
  h.agent.browser.navigate = async (_id, url) => { navigated = url; };
  const act = h.agent.browser.act;
  h.agent.browser.act = async (t, a) => {
    if (a.type === 'click') tab.url = 'https://x.test/other';
    return act(t, a);
  };
  h.setConfirm(true);
  await h.agent.submit('open it');
  assert.equal(navigated, undefined);
});

test('workflow helpers parse plans, gate requests and match watched links', async () => {
  const { parseWorkflow, isWorkflowPlan, wantsWorkflow, matchIndex, indexFromSnapshot } = await import('../lib/workflow.js');
  assert.ok(wantsWorkflow('apply to all the 10 jobs on this page'));
  assert.ok(!wantsWorkflow('go next'));
  const steps = parseWorkflow('{"steps":[{"kind":"foreach","over":"ghost","do":"x"},{"kind":"extract","what":"jobs","into":"jobs"},{"kind":"foreach","over":"jobs","do":"apply"}]}');
  assert.deepEqual(steps.map((s) => s.kind), ['extract', 'foreach']);
  assert.ok(isWorkflowPlan(steps));
  assert.ok(!isWorkflowPlan([{ kind: 'task', goal: 'x' }]));
  const index = indexFromSnapshot({ elements: [{ name: 'Q3 Budget.xlsx', href: 'https://s.test/q3' }, { name: 'Team photo', href: 'https://s.test/p' }, { name: 'btn' }] });
  assert.equal(index.length, 2);
  assert.equal(matchIndex(index, 'open the budget document').href, 'https://s.test/q3');
  assert.equal(matchIndex(index, 'payroll'), null);
});

test('workflow collects a list, asks once, then runs the task per item', async () => {
  const h = harness([
    '{"steps":[{"kind":"extract","what":"devops jobs","into":"jobs"},{"kind":"foreach","over":"jobs","do":"apply"}]}',
    '{"action":{"type":"save_list","key":"jobs","items":[{"label":"SRE","url":"https://j.test/1"},{"label":"DevOps Eng"}]}}',
    '{"action":{"type":"done","summary":"collected"}}',
    '{"action":{"type":"click","id":1}}',
    '{"action":{"type":"done","summary":"applied 1"}}',
    '{"action":{"type":"done","summary":"applied 2"}}',
  ]);
  let confirms = 0;
  const ask = h.agent.ui.confirm;
  h.agent.ui.confirm = async (...a) => (confirms++, ask(...a));
  await h.agent.submit('apply to all the devops jobs on this page');
  assert.equal(confirms, 1); // one batch approval; the "Buy now" click was not asked about again
  assert.deepEqual(h.acted, [{ type: 'click', id: 1 }]);
  assert.ok(h.said.some((t) => /Finished 2\/2/.test(t)), h.said.join('|'));
  assert.match(h.calls[4], /Open https:\/\/j\.test\/1 in a new tab/);
});

test('watch step indexes the tab and open_from opens the best match', async () => {
  const h = harness([
    '{"steps":[{"kind":"watch","alias":"sharepoint"}]}',
    '{"action":{"type":"open_from","alias":"sharepoint","query":"budget"}}',
    '{"action":{"type":"done","summary":"ok"}}',
  ]);
  const opened = [];
  h.agent.browser.snapshot = async () => ({ url: 'https://x.test', title: 'Docs', elements: [{ id: 1, role: 'link', name: 'Q3 Budget', href: 'https://s.test/q3' }] });
  h.agent.browser.openTab = async (u) => (opened.push(u), 7);
  await h.agent.submit('keep an eye on this sharepoint tab');
  assert.equal(h.agent.watches.sharepoint.index.length, 1);
  await h.agent.submit('open the budget doc');
  assert.deepEqual(opened, ['https://s.test/q3']);
});

test('a document request goes straight to the watched tab without asking the model', async () => {
  const h = harness(['{"steps":[{"kind":"watch","alias":"sharepoint"}]}']);
  const opened = [];
  h.agent.browser.snapshot = async () => ({ url: 'https://x.test', title: 'Docs', elements: [{ id: 1, role: 'link', name: 'AI Resume 2025.docx', href: 'https://s.test/resume' }] });
  h.agent.browser.openTab = async (u) => (opened.push(u), 7);
  await h.agent.submit('keep an eye on this sharepoint tab');
  await h.agent.submit('Open my AI resume');
  assert.deepEqual(opened, ['https://s.test/resume']);
  assert.equal(h.calls.length, 1);
  assert.match(h.said.at(-1), /Opened "AI Resume 2025\.docx" from sharepoint/);
});

test('a document below the visible links is found by scrolling the watched tab', async () => {
  const h = harness(['{"steps":[{"kind":"watch","alias":"sharepoint"}]}']);
  let scrolled = 0;
  const opened = [];
  h.agent.browser.listTabs = async () => [{ id: 1, title: 'Docs', url: 'https://x.test', active: true, restricted: false }];
  h.agent.browser.snapshot = async () => ({
    url: 'https://x.test', title: 'Docs',
    elements: scrolled < 2
      ? [{ id: 1, role: 'link', name: 'Budget', href: 'https://s.test/b' }]
      : [{ id: 1, role: 'link', name: 'Budget', href: 'https://s.test/b' }, { id: 2, role: 'link', name: 'AI Resume', href: 'https://s.test/r' }],
  });
  const act = h.agent.browser.act;
  h.agent.browser.act = async (t, a) => (a.type === 'scroll' ? (scrolled++, { ok: true, message: 'Scrolled.' }) : act(t, a));
  h.agent.browser.openTab = async (u) => (opened.push(u), 7);
  await h.agent.submit('keep an eye on this sharepoint tab');
  assert.match(JSON.stringify(h.agent.memory), /sharepoint/);
  await h.agent.submit('open my AI resume document');
  assert.deepEqual(opened, ['https://s.test/r']);
});

test('a weak one-word overlap is not opened, and a non-link file row is clicked in the watched tab', async () => {
  const h = harness(['{"steps":[{"kind":"watch","alias":"sharepoint"}]}']);
  const opened = [];
  const clicks = [];
  h.agent.browser.listTabs = async () => [{ id: 1, title: 'Docs', url: 'https://x.test', active: true, restricted: false }];
  h.agent.browser.snapshot = async () => ({
    url: 'https://x.test', title: 'Docs',
    elements: [
      { id: 1, role: 'link', name: 'Proactive community for AI skillset', href: 'https://s.test/c' },
      { id: 2, role: 'clickable', name: 'AI Krishna Resume.docx' },
    ],
  });
  const act = h.agent.browser.act;
  h.agent.browser.act = async (t, a) => (a.type === 'click' ? (clicks.push(a.id), { ok: true }) : act(t, a));
  h.agent.browser.switchTab = async () => {};
  h.agent.browser.openTab = async (u) => (opened.push(u), 7);
  await h.agent.submit('keep an eye on this sharepoint tab');
  await h.agent.submit('open my AI resume');
  assert.deepEqual(opened, []);
  assert.deepEqual(clicks, [2]);
});

test('document search opens My files first, then falls back to the search box', async () => {
  const h = harness(['{"steps":[{"kind":"watch","alias":"sharepoint"}]}']);
  const acts = [];
  let searched = false;
  h.agent.browser.listTabs = async () => [{ id: 1, title: 'Home', url: 'https://x.test', active: true, restricted: false }];
  h.agent.browser.snapshot = async () => ({
    url: 'https://x.test', title: 'Home',
    elements: searched
      ? [{ id: 5, role: 'clickable', name: 'AI Krishna Resume.docx' }]
      : [{ id: 1, role: 'clickable', name: 'My files' }, { id: 2, role: 'textbox', name: 'Search' }],
  });
  const act = h.agent.browser.act;
  h.agent.browser.act = async (t, a) => {
    if (a.type === 'scroll') return { ok: true, message: 'Did not scroll: nothing scrollable.' };
    if (a.type === 'click' || a.type === 'type') {
      acts.push(a);
      if (a.type === 'type') searched = true;
      return { ok: true };
    }
    return act(t, a);
  };
  h.agent.browser.switchTab = async () => {};
  await h.agent.submit('keep an eye on this sharepoint tab');
  await h.agent.submit('open my AI resume document');
  assert.deepEqual(acts.map((a) => `${a.type}:${a.id}`), ['click:1', 'type:2', 'click:5']);
});

test('a file row that only gets selected is opened by pressing Enter on it', async () => {
  const h = harness(['{"steps":[{"kind":"watch","alias":"sharepoint"}]}']);
  const tab = { id: 1, title: 'Docs', url: 'https://x.test', active: true, restricted: false };
  const acts = [];
  h.agent.browser.listTabs = async () => [tab];
  h.agent.browser.snapshot = async () => ({ url: tab.url, title: 'Docs', elements: [{ id: 3, role: 'clickable', name: 'AI Krishna Resume.docx' }] });
  const act = h.agent.browser.act;
  h.agent.browser.act = async (t, a) => {
    if (a.type === 'click' || a.type === 'activate') {
      acts.push(`${a.type}${a.mode ? `:${a.mode}` : ''}`);
      if (a.type === 'activate') tab.url = 'https://x.test/doc';
      return { ok: true };
    }
    return act(t, a);
  };
  h.agent.browser.switchTab = async () => {};
  await h.agent.submit('keep an eye on this sharepoint tab');
  await h.agent.submit('open my AI resume');
  assert.deepEqual(acts, ['click', 'activate:key']);
  assert.match(h.said.at(-1), /Opened "AI Krishna Resume\.docx"/);
});

test('a click that changes nothing is retried through the keyboard automatically', async () => {
  const h = harness(['{"action":{"type":"click","id":1}}', '{"action":{"type":"done","summary":"ok"}}']);
  const acts = [];
  h.agent.browser.act = async (_t, a) => {
    acts.push(a.type + (a.until ? `:${a.until}` : '') + (a.mode ? `:${a.mode}` : ''));
    return a.type === 'click' ? { ok: true, noEffect: true, message: 'Clicked, but nothing visibly changed.' } : { ok: true, message: 'ok' };
  };
  h.setConfirm(true);
  await h.agent.submit('press it');
  assert.deepEqual(acts, ['click', 'tab:Buy now', 'activate:key', 'activate:mouse']);
  assert.match(h.calls[1], /automatically retried with the keyboard/);
});

test('play_song uses the background player and keeps the current tab', async () => {
  const h = harness(['{"action":{"type":"play_song","query":"Perfect Ed Sheeran"}}', '{"action":{"type":"done","summary":"singing"}}']);
  const queries = [];
  h.agent.browser.playSong = async (q) => (queries.push(q), { ok: true, tabId: 9, title: 'Perfect' });
  await h.agent.submit('sing perfect by ed sheeran');
  assert.deepEqual(queries, ['Perfect Ed Sheeran']);
  assert.equal(h.agent.tabId, 1);
  assert.match(h.calls[1], /background tab 9/);
});

test('splitForSpeech sends the first sentence alone, then groups the rest', () => {
  const chunks = splitForSpeech('Hi there! I found three jobs. The first is remote. The second is in Pune.', 40);
  assert.deepEqual(chunks, ['Hi there!', 'I found three jobs. The first is remote.', 'The second is in Pune.']);
  assert.deepEqual(splitForSpeech('no punctuation'), ['no punctuation']);
});

test('normalizeSettings keeps users of an existing TTS server on that server', () => {
  assert.equal(normalizeSettings({ ttsUrl: 'http://127.0.0.1:8000' }).voiceEngine, 'server');
  assert.equal(normalizeSettings({ ttsUrl: 'http://127.0.0.1:8000', voiceEngine: 'browser' }).voiceEngine, 'browser');
  assert.equal(normalizeSettings({}).voiceEngine, 'system');
});

test('normalizeSettings falls back to the default avatar for unknown characters', () => {
  assert.equal(normalizeSettings({ avatar: 'makima' }).avatar, 'makima');
  assert.equal(normalizeSettings({ avatar: '../evil' }).avatar, 'rikka');
  assert.equal(normalizeSettings({}).avatar, 'rikka');
});

test('buildInstaller fills in the extension ID and refuses sources that break the script', () => {
  const id = 'abcdefghijklmnopabcdefghijklmnop';
  const template = "ID=__EXTENSION_ID__\ncat <<'EXTENXIA_HOST_PY'\n__HOST_PY__\nEXTENXIA_HOST_PY\n__SERVER_PY__\n";
  const script = buildInstaller(template, 'sh', { extensionId: id, hostPy: 'print("$HOME")\n', serverPy: 'x = 1' });
  assert.equal(script, `ID=${id}\ncat <<'EXTENXIA_HOST_PY'\nprint("$HOME")\nEXTENXIA_HOST_PY\nx = 1\n`);
  assert.throws(() => buildInstaller(template, 'sh', { extensionId: id, hostPy: 'EXTENXIA_HOST_PY\nrm -rf ~', serverPy: '' }), /safely/);
  assert.throws(() => buildInstaller(template, 'ps1', { extensionId: id, hostPy: "'@\nRemove-Item", serverPy: '' }), /safely/);
  assert.throws(() => buildInstaller(template, 'sh', { extensionId: 'x; rm -rf ~', hostPy: '', serverPy: '' }), /extension ID/);
  assert.equal(installerKind('cros'), null);
  assert.equal(installerKind('win').kind, 'ps1');
});

test('parseServerCredentials reads Azure AI Foundry credential files', () => {
  assert.deepEqual(
    parseServerCredentials(JSON.stringify({
      'Azure OpenAI endpoint': 'https://res.openai.azure.com/openai/v1/',
      'Project endpoint': 'https://res.services.ai.azure.com/api/projects/proj',
      'API key': 'abc123',
    })),
    { baseUrl: 'https://res.openai.azure.com/openai/v1', apiKey: 'abc123' },
  );
  assert.deepEqual(
    parseServerCredentials('{"endpoint":"https://res.openai.azure.com/","api_key":"k","deployment":"gpt-4.1-mini"}'),
    { baseUrl: 'https://res.openai.azure.com/openai/v1', apiKey: 'k', model: 'gpt-4.1-mini' },
  );
  assert.deepEqual(parseServerCredentials('  sk-plainkey\n'), { apiKey: 'sk-plainkey' });
  assert.deepEqual(parseServerCredentials('not a key file'), {});
});

test('talk replies can see the current page without acting on it', async () => {
  const h = harness(['{"say":"The Buy now button is there."}']);
  await h.agent.submit('hello, is there a buy button on this page?');
  assert.match(h.calls[0], /Current page[\s\S]*Buy now/);
  assert.deepEqual(h.acted, []);
  assert.equal(h.said.at(-1), 'The Buy now button is there.');
});

test('vocal sound tags become clip items in reading order and other brackets stay text', () => {
  assert.deepEqual(toSpeechItems('[Gasp] It is ₹1,299! [mm-hmm] Shall I press [Buy now]? [clear throat]'), [
    { sound: 'gasp' },
    { text: 'It is ₹1,299!' },
    { sound: 'mm' },
    { text: 'Shall I press [Buy now]?' },
    { sound: 'clear_throat' },
  ]);
  assert.deepEqual(toSpeechItems('[sigh] Fine.', false), [{ text: 'Fine.' }]);
  assert.deepEqual(toSpeechItems('[laugh]'), [{ sound: 'laugh' }]);
});

test('stripSoundTags hides tags from the chat without touching other text', () => {
  assert.equal(stripSoundTags('[gasp] Wow , that works! [sigh]\nPress [OK] [laugh].'), 'Wow, that works!\nPress [OK].');
});

test('every vocal sound tag ships at least one clip', () => {
  const { voices } = JSON.parse(readFileSync(new URL('../sounds/sounds.json', import.meta.url)));
  for (const [voice, tags] of Object.entries(voices)) {
    for (const tag of SOUND_TAGS) {
      assert.ok(tags[tag]?.length, `${voice} lacks ${tag}`);
      for (const f of tags[tag]) readFileSync(new URL(`../sounds/${voice}/${f}`, import.meta.url));
    }
  }
});

test('isEcho flags the assistant\'s own words but not a real interruption', async () => {
  const { isEcho } = await import('../lib/speech.js');
  const spoken = 'Sure, I am opening the page and scrolling down for you.';
  assert.equal(isEcho('opening the page and scrolling down', spoken), true);
  assert.equal(isEcho('stop', spoken), false);
  assert.equal(isEcho('no wait like that post', spoken), false);
});

function azureHarness(initial, { confirm = true, skillPaceMs = 0 } = {}) {
  const tab = { id: 7, title: 'Azure', url: 'https://portal.azure.com/#home', active: true, restricted: false };
  let page = 'home';
  const state = { page: initial, resumed: false };
  const trace = [];
  const pages = () => ({
    list: { text: 'Name\tType\nMicroslop Fabric Capacity\nFabric capacity\nWest US', elements: [{ id: 5, role: 'link', name: 'Microslop Fabric Capacity' }] },
    paused: { text: 'Essentials\nState\nPaused', elements: [{ id: 9, role: 'button', name: 'Resume' }] },
    active: { text: 'Essentials\nState\nActive', elements: [{ id: 8, role: 'button', name: 'Pause' }] },
  })[page];
  const acted = [];
  const browser = {
    listTabs: async () => [tab],
    snapshot: async () => ({ url: tab.url, title: 'Azure', ...pages() }),
    switchTab: async () => trace.push({ type: 'action', name: 'switchTab' }),
    navigate: async (_id, url) => (trace.push({ type: 'action', name: 'navigate' }), (tab.url = url), (page = 'list')),
    openTab: async () => (trace.push({ type: 'action', name: 'openTab' }), 7),
    act: async (_t, a) => {
      acted.push(a);
      trace.push({ type: 'action', name: 'act' });
      if (a.type === 'click' && a.id === 5) ((page = state.page), (tab.url += '/overview'));
      if (a.type === 'click' && a.id === 9) ((page = 'active'), (state.resumed = true));
      return { ok: true, message: 'ok' };
    },
    settle: async () => {},
  };
  const said = [];
  const asked = [];
  const ui = { say: (x) => said.push(x), status() {}, action() {}, error: (e) => said.push(`ERR:${e}`), confirm: async (q) => (asked.push(q), confirm), requestAccess: async () => true };
  const agent = new Agent({ llm: { generate: async () => '{"action":{"type":"done","summary":"x"}}' }, browser, ui, settings: () => ({ maxSteps: 5, confirmConsequential: true, skillPaceMs }) });
  return { agent, said, asked, state, trace };
}

test('Fabric portal actions wait four seconds by default', async () => {
  const h = azureHarness('active', { skillPaceMs: null });
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => {
    h.trace.push({ type: 'wait', ms: delay });
    return originalSetTimeout(callback, 0, ...args);
  };
  try {
    await h.agent.submit('why is fabric capacity not working');
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  const actions = h.trace.map((event, index) => ({ event, index })).filter(({ event }) => event.type === 'action');
  assert.ok(actions.length);
  for (const { index } of actions) assert.deepEqual(h.trace[index - 1], { type: 'wait', ms: 4000 });
});

test('fabric skill diagnoses a paused capacity and resumes it only after the user agrees', async () => {
  const h = azureHarness('paused');
  await h.agent.submit('check my fabric capacity, why is my fabric workspace not working');
  assert.match(h.said.join('\n'), /paused[\s\S]*root cause[\s\S]*Resume the capacity/);
  assert.equal(h.asked.length, 1);
  assert.equal(h.state.resumed, true);
}, { timeout: 60000 });

test('fabric skill leaves a paused capacity alone when the user declines', async () => {
  const h = azureHarness('paused', { confirm: false });
  await h.agent.submit('troubleshoot my fabric capacity');
  assert.equal(h.state.resumed, false);
  assert.match(h.said.join('\n'), /left it paused/);
});

test('fabric skill on an active capacity gives other causes and asks nothing', async () => {
  const h = azureHarness('active');
  await h.agent.submit('why is fabric capacity not working');
  assert.equal(h.asked.length, 0);
  assert.match(h.said.join('\n'), /not the cause[\s\S]*Capacity Metrics/);
});

test('azure open sub-skill opens a resource of the requested type', async () => {
  const h = azureHarness('active');
  await h.agent.submit('open my fabric capacity in azure');
  assert.match(h.said.join('\n'), /Opened "Microslop Fabric Capacity" in the Azure portal/);
});

test('skills match fabric trouble reports and the Drive, Gmail and LinkedIn requests', async () => {
  const { matchSkill, appQuery } = await import('../lib/skills.js');
  assert.equal(matchSkill('my team is facing issues in fabric')?.id, 'fabric-capacity');
  const { resourceNames, AZURE_RESOURCES } = await import('../lib/skills.js');
  assert.deepEqual(resourceNames('Name\tType\ncapfabxpertsdevwus\n...\nFabric Capacity\nfabricXperts', AZURE_RESOURCES[0], [{ role: 'link', name: 'capfabxpertsdevwus' }, { role: 'link', name: 'fabricXperts' }]), ['capfabxpertsdevwus']);
  assert.deepEqual(resourceNames('Name Type Resource group Location Subscription capfabxpertsdevwus ... Fabric Capacity fabricXperts West US Sandbox AI DS - 1003449', AZURE_RESOURCES[0], [{ role: 'link', name: 'capfabxpertsdevwus' }, { role: 'link', name: 'fabricXperts' }, { role: 'link', name: 'Sandbox AI DS - 1003449' }]), ['capfabxpertsdevwus']);
  assert.equal(matchSkill('trobleshoot my fabric')?.id, 'fabric-capacity');
  assert.equal(matchSkill('find my budget spreadsheet in google drive')?.id, 'google-drive');
  assert.equal(matchSkill('open the latest email from Ravi in gmail')?.id, 'gmail');
  assert.equal(matchSkill('send an email to Ravi'), undefined);
  assert.equal(matchSkill('search linkedin for data engineer jobs')?.id, 'linkedin');
  assert.equal(appQuery(matchSkill('open the latest email from Ravi about invoice').app, 'open the latest email from Ravi about invoice'), 'from:Ravi invoice');
});

test('drive skill searches through its deep link and opens the matching file', async () => {
  const tab = { id: 3, title: 'Drive', url: 'https://drive.google.com/drive/my-drive', active: true, restricted: false };
  const navs = [];
  const elements = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, role: 'link', name: i === 3 ? 'Budget 2026.xlsx' : `Other file ${i}` }));
  const said = [];
  const browser = {
    listTabs: async () => [tab],
    snapshot: async () => ({ url: tab.url, title: 'Drive', elements, text: '' }),
    switchTab: async () => {},
    navigate: async (_i, url) => navs.push(url),
    openTab: async () => 3,
    act: async (_t, a) => (a.type === 'click' ? ((tab.url += '#opened'), { ok: true }) : { ok: true }),
    settle: async () => {},
  };
  const ui = { say: (x) => said.push(x), status() {}, action() {}, error() {}, confirm: async () => true, requestAccess: async () => true };
  const agent = new Agent({ llm: { generate: async () => '{"action":{"type":"done","summary":"x"}}' }, browser, ui, settings: () => ({ maxSteps: 5, confirmConsequential: true, skillPaceMs: 0 }) });
  await agent.submit('find my budget 2026 in google drive');
  assert.match(navs[0], /drive\/search\?q=budget%202026/);
  assert.match(said.join('\n'), /Opened "Budget 2026.xlsx" in Google Drive/);
});

test('cost skill opens Cost analysis, reports the figures and asks the model for the analysis', async () => {
  const { matchSkill, costFacts } = await import('../lib/skills.js');
  assert.equal(matchSkill('check my azure cost and utilization')?.id, 'azure-cost');
  assert.equal(matchSkill('why is my fabric spend so high')?.id, 'azure-cost');
  assert.deepEqual(costFacts('Actual cost (USD) $1,204.55 Forecast $2,100 Budget $3,000').map((f) => f.amount), ['$1,204.55', '$2,100', '$3,000']);
  const tab = { id: 4, title: 'Azure', url: 'https://portal.azure.com/#home', active: true, restricted: false };
  const navs = [];
  const prompts = [];
  const said = [];
  const browser = {
    listTabs: async () => [tab],
    snapshot: async () => ({ title: 'Cost analysis', elements: [], text: 'Cost analysis Actual cost $1,204.55 Forecast $2,100 Budget $3,000 Service name Microsoft Fabric $900 Storage $200' }),
    switchTab: async () => {},
    navigate: async (_i, url) => navs.push(url),
    settle: async () => {},
  };
  const ui = { say: (x) => said.push(x), status() {}, action() {}, error() {}, confirm: async () => true, requestAccess: async () => true };
  const llm = { generate: async ({ prompt }) => (prompts.push(prompt), '{"say":"Fabric is the top driver."}') };
  const agent = new Agent({ llm, browser, ui, settings: () => ({ maxSteps: 5, confirmConsequential: true, skillPaceMs: 0 }) });
  await agent.submit('check my azure cost');
  assert.match(navs[0], /costanalysis/);
  assert.match(said.join('\n'), /Actual cost \$1,204\.55/);
  assert.match(prompts[0], /Microsoft Fabric \$900/);
  assert.match(said.at(-1), /Fabric is the top driver/);
}, { timeout: 60000 });

test('OpenAI-compatible provider adapts to models that reject max_tokens or temperature', async () => {
  const originalFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (body.model === 'gpt-4.1-mini' || ('max_completion_tokens' in body && !('temperature' in body))) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    }
    const message = 'max_tokens' in body
      ? "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."
      : "Unsupported value: 'temperature' does not support 0.2 with this model.";
    return new Response(JSON.stringify({ error: { message } }), { status: 400 });
  };
  try {
    const settings = (model) => () => ({ provider: 'openai', baseUrl: 'https://example.test/openai/v1', model, apiKey: 'k' });
    await createLlm(settings('gpt-4.1-mini')).generate({ system: 's', prompt: 'p' });
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].max_tokens, 400);
    assert.equal(bodies[0].temperature, 0.2);
    bodies.length = 0;
    const sol = createLlm(settings('gpt-6.2-sol'));
    assert.equal(await sol.generate({ system: 's', prompt: 'p' }), 'ok');
    assert.equal(bodies.length, 3);
    assert.equal(bodies.at(-1).max_completion_tokens, 4000);
    bodies.length = 0;
    await sol.generate({ system: 's', prompt: 'p' });
    assert.equal(bodies.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
