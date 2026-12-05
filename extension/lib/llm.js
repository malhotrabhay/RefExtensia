import { PriorityQueue, routeFor, priorityOf, withFallback } from './router.js';
import { debugFetch } from './debug.js';

// Model providers. Each exposes generate({ system, prompt, schema, signal, image }) -> string.

export const TRAINING_API_BASE_URL =
  'https://xx4lkkfdshelvaijvfhzaoclae0ajbwl.lambda-url.us-east-1.on.aws';

function chromeModelOptions() {
  return {
    expectedInputs: [{ type: 'text', languages: ['en'] }],
    expectedOutputs: [{ type: 'text', languages: ['en'] }],
  };
}

function chromeModelError(error) {
  if (error?.name === 'NotAllowedError' || /user gesture/i.test(error?.message || '')) {
    return new Error('Chrome needs a user gesture to download its built-in model. Open Extenxia options and click "Prepare built-in model", or choose another provider.');
  }
  return error;
}

export async function prepareChromeBuiltIn({ onProgress } = {}) {
  if (!('LanguageModel' in self)) {
    throw new Error('Chrome built-in AI (Prompt API) is unavailable. Use Chrome 138+ or configure another provider in Extenxia options.');
  }
  const options = chromeModelOptions();
  const availability = await LanguageModel.availability(options);
  if (availability === 'unavailable') {
    throw new Error('This device cannot run Chrome\'s built-in model. Choose another provider in Extenxia options.');
  }
  let session;
  try {
    session = await LanguageModel.create({
      ...options,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => onProgress?.(e.loaded));
      },
    });
  } catch (error) {
    throw chromeModelError(error);
  } finally {
    session?.destroy();
  }
  return availability;
}

// Runs in an extension page (the offscreen document): the Prompt API is not exposed to service workers.
export async function chromeBuiltIn({ system, prompt, schema, signal, onProgress }) {
  if (!('LanguageModel' in self)) {
    throw new Error('Chrome built-in AI (Prompt API) is unavailable. Use Chrome 138+ or configure a local server in Extenxia options.');
  }
  const options = chromeModelOptions();
  const availability = await LanguageModel.availability(options);
  if (availability === 'unavailable') {
    throw new Error('This device cannot run Chrome\'s built-in model. Configure a local server in Extenxia options.');
  }
  let session;
  try {
    session = await LanguageModel.create({
      ...options,
      initialPrompts: [{ role: 'system', content: system }],
      signal,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => onProgress?.(e.loaded));
      },
    });
  } catch (error) {
    throw chromeModelError(error);
  }
  try {
    try {
      return await session.prompt(prompt, { signal, responseConstraint: schema });
    } catch (e) {
      if (e?.name === 'AbortError' || signal?.aborted) throw e;
      return await session.prompt(prompt, { signal });
    }
  } finally {
    session.destroy();
  }
}

const openAiQuirks = new Map();
// The service worker restarts often; remember what each model rejected so it is not rediscovered with failed calls.
const quirkStore = () => globalThis.chrome?.storage?.local;
async function loadQuirks(key) {
  const saved = (await quirkStore()?.get('openAiQuirks').catch(() => null))?.openAiQuirks ?? {};
  return saved[key] ?? {};
}
async function saveQuirks(key, quirks) {
  const store = quirkStore();
  if (!store) return;
  const saved = (await store.get('openAiQuirks').catch(() => null))?.openAiQuirks ?? {};
  await store.set({ openAiQuirks: { ...saved, [key]: quirks } }).catch(() => {});
}

async function openAiCompatible({ system, prompt, signal, image }, s, onDebug) {
  const base = s.baseUrl.replace(/\/+$/, '');
  const userContent = image
    ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: image } }]
    : prompt;
  // Newer Azure models (e.g. reasoning models) reject max_tokens and a custom temperature; older ones
  // (gpt-4.1-mini) require them. Start with the classic parameters and adapt to what the server reports.
  const quirkKey = `${base}|${s.model}`;
  const quirks = openAiQuirks.get(quirkKey) ?? (await loadQuirks(quirkKey));
  openAiQuirks.set(quirkKey, quirks);
  const send = () => debugFetch(`${base}/chat/completions`, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      ...(s.apiKey ? { Authorization: `Bearer ${s.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: s.model,
      ...(quirks.noTemperature ? {} : { temperature: 0.2 }),
      // Reasoning models spend completion tokens on thinking, so they need far more headroom.
      ...(quirks.completionTokens ? { max_completion_tokens: 4000 } : { max_tokens: 400 }),
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userContent },
      ],
    }),
  }, { onDebug, label: 'OpenAI-compatible chat completion', model: s.model });
  let res = await send();
  // Azure rate limits (429) are transient: wait as instructed and retry.
  for (let attempt = 0; res.status === 429 && attempt < 4; attempt++) {
    const retryAfter = Number(res.headers.get('retry-after'));
    const waitMs = Math.min((Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 2 ** attempt * 3) * 1000, 30000);
    await abortableDelay(waitMs, signal);
    res = await send();
  }
  // A 400 naming an unsupported parameter means this model wants different ones: remember and retry.
  for (let attempt = 0; res.status === 400 && attempt < 2; attempt++) {
    const detail = await res.clone().text();
    const next = { ...quirks };
    if (/max_tokens/.test(detail) && /max_completion_tokens/.test(detail) && !quirks.completionTokens) next.completionTokens = true;
    else if (/temperature/.test(detail) && /unsupported|does not support/i.test(detail) && !quirks.noTemperature) next.noTemperature = true;
    else break;
    Object.assign(quirks, next);
    openAiQuirks.set(quirkKey, quirks);
    saveQuirks(quirkKey, quirks);
    res = await send();
  }
  if (!res.ok) {
    const detail = (await res.text()).replace(/\s+/g, ' ').slice(0, 400);
    if (/DeploymentNotFound/.test(detail)) {
      throw new Error(`Azure has no deployment named "${s.model}". In Extenxia options, set Model name to your deployment name (shown under Deployments in Azure AI Foundry).`);
    }
    throw new Error(`Model server returned ${res.status}: ${detail}`);
  }
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content;
  if (typeof text !== 'string') throw new Error('Model server returned no content.');
  return text;
}

const TRAINING_MODELS = new Set(['qwen25-7b', 'qwen3-4b', 'llama31-8b', 'qwen2-vl-7b']);
const VISION_MODEL = 'qwen2-vl-7b';
const TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED']);
const MAX_IMAGE_BASE64_LENGTH = 3_670_016;
let pendingTrainingJob;

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}

function abortableDelay(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function trainingRequest(path, { token, signal, method = 'GET', body, model, onDebug }) {
  const res = await debugFetch(`${TRAINING_API_BASE_URL}${path}`, {
    method,
    signal,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }, { onDebug, label: 'Hosted model API', model });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Training API returned invalid JSON (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    const detail = data?.error || data?.message || data?.detail || text;
    const error = new Error(`Training API returned ${res.status}: ${String(detail).slice(0, 200)}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

function imageBase64(image) {
  const match = /^data:image\/(?:jpeg|png);base64,([A-Za-z0-9+/=]+)$/i.exec(image);
  if (!match) throw new Error('The vision model requires a JPEG or PNG screenshot.');
  if (match[1].length > MAX_IMAGE_BASE64_LENGTH) {
    throw new Error('The screenshot is too large for the hosted vision model. Try a smaller browser window.');
  }
  return match[1];
}

async function waitForTrainingJob(jobId, token, signal, model, onDebug) {
  const deadline = Date.now() + 8 * 60 * 1000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw abortError();
    const result = await trainingRequest(`/jobs/${encodeURIComponent(jobId)}`, { token, signal, model, onDebug });
    if (TERMINAL_STATUSES.has(result.status)) return result;
    await abortableDelay(8_000, signal);
  }
  throw new Error(`Hosted model job ${jobId} is still running; try again later.`);
}

// The hosted worker fails inference above roughly 2,000 tokens: 6,000 characters of digit/URL-heavy page text already fails on some models. Stay under that. Keep the instructions and the latest context; trim the middle.
const HOSTED_PROMPT_BUDGET = 5_000;

function fitHostedPrompt(system, prompt) {
  const combined = `${system}\n\n${prompt}`;
  if (combined.length <= HOSTED_PROMPT_BUDGET) return combined;
  const room = Math.max(2_000, HOSTED_PROMPT_BUDGET - system.length - 2);
  const head = Math.floor(room * 0.4);
  const tail = room - head;
  return `${system}\n\n${prompt.slice(0, head)}\n…[trimmed]…\n${prompt.slice(-tail)}`;
}

async function trainingApi({ system, prompt, signal, image }, settings, modelOverride, onDebug) {
  const token = (settings.apiKey || '').trim();
  if (!token) throw new Error('Enter your participant bearer token in Extenxia options.');
  const model = modelOverride ?? settings.trainingModel;
  if (!TRAINING_MODELS.has(model)) throw new Error('Choose a supported hosted model in Extenxia options.');
  const combinedPrompt = fitHostedPrompt(system, prompt);

  if (pendingTrainingJob) {
    if (pendingTrainingJob.token !== token) {
      throw new Error('A previous hosted model request is still running under another token. Wait for it to finish, then retry.');
    }
    await waitForTrainingJob(pendingTrainingJob.jobId, token, signal, model, onDebug);
    pendingTrainingJob = undefined;
    if (signal?.aborted) throw abortError();
  }

  const body = {
    model,
    prompt: combinedPrompt,
    max_new_tokens: 128,
    request_id: crypto.randomUUID().replaceAll('-', ''),
  };
  if (model === VISION_MODEL && image) body.image_base64 = imageBase64(image);

  // Keep the submit request alive long enough to learn its job ID if the user interrupts.
  // A 429 means an earlier job (e.g. from before the worker restarted) is still running; wait for it.
  let submitted;
  for (let attempt = 0; ; attempt++) {
    try {
      submitted = await trainingRequest('/jobs', { token, method: 'POST', body, model, onDebug });
      break;
    } catch (error) {
      if (error.status !== 429 || attempt >= 15) {
        if (error.status === 429) throw new Error('A previous hosted request is still running on the shared API. Wait a minute and retry.');
        throw error;
      }
      await abortableDelay(8_000, signal);
    }
  }
  if (typeof submitted.job_id !== 'string' || !submitted.job_id) {
    throw new Error('Training API accepted no job ID.');
  }
  pendingTrainingJob = { jobId: submitted.job_id, token };
  const jobInfo = { category: 'llm', model, provider: 'training' };
  onDebug?.({ ...jobInfo, phase: 'job-submitted', message: `job ${submitted.job_id}, prompt ${combinedPrompt.length} chars` });
  if (signal?.aborted) throw abortError();
  const result = await waitForTrainingJob(submitted.job_id, token, signal, model, onDebug);
  pendingTrainingJob = undefined;
  onDebug?.({
    ...jobInfo,
    phase: result.status === 'COMPLETED' ? 'job-done' : 'error',
    message: `job ${submitted.job_id} ${result.status}${result.message ? `: ${result.message}` : ''}`,
  });
  if (result.status !== 'COMPLETED') {
    throw new Error(`Hosted model job ${result.status.toLowerCase()}: ${result.message || 'no details'} (job ID: ${submitted.job_id})`);
  }
  const generated = result.result?.generated_text;
  if (typeof generated !== 'string' || !generated) {
    throw new Error(`Hosted model completed without returning generated text (job ID: ${submitted.job_id}).`);
  }
  return generated;
}

/** hooks.chromeGenerate performs the built-in-model call in a context that supports it. */
export function createLlm(getSettings, hooks = {}) {
  const trainingQueue = new PriorityQueue();
  return {
    generate(req) {
      const s = getSettings();
      const onDebug = hooks.onDebug;
      const details = {
        category: 'llm',
        phase: 'start',
        provider: s.provider,
        model: s.provider === 'openai' ? s.model : s.provider === 'training' ? s.trainingModel : 'Chrome built-in',
        role: req.role,
      };
      onDebug?.(details);
      let result;
      try {
        if (s.provider === 'openai') {
          if (!s.model) throw new Error('Set a model name in Extenxia options.');
          result = openAiCompatible(req, s, onDebug);
        } else if (s.provider === 'training') {
          if (s.router === false) result = trainingApi(req, s, undefined, onDebug);
          else {
            // One outstanding job per token: queue by priority and fall back across models.
            result = trainingQueue.run(
              priorityOf(req),
              () => withFallback(routeFor(req), (model) => trainingApi(req, s, model, onDebug), req.signal),
              req.signal,
            );
          }
        } else {
          result = hooks.chromeGenerate(req);
        }
      } catch (error) {
        onDebug?.({ ...details, phase: 'error', message: error?.message || String(error) });
        throw error;
      }
      return Promise.resolve(result).then(
        (value) => {
          onDebug?.({ ...details, phase: 'success' });
          return value;
        },
        (error) => {
          onDebug?.({ ...details, phase: 'error', message: error?.message || String(error) });
          throw error;
        },
      );
    },
  };
}
