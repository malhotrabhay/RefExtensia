// Model router for the shared participant API. The API allows one outstanding job per token,
// so requests are queued by priority (chat replies jump ahead of queued planning) and each role
// is routed to the model suited to it with fallbacks, in the spirit of a LiteLLM-style gateway.

export const ROUTES = {
  plan: ['qwen25-7b', 'llama31-8b', 'qwen3-4b'], // structured JSON browser actions
  chat: ['qwen3-4b', 'llama31-8b', 'qwen25-7b'], // quick conversational replies
  vision: ['qwen2-vl-7b'], // anything that carries a screenshot
};

const PRIORITY = { chat: 0, vision: 1, plan: 2 };

export function routeFor({ role = 'plan', image }) {
  return image ? ROUTES.vision : ROUTES[role] ?? ROUTES.plan;
}

const abortError = () => new DOMException('Aborted', 'AbortError');

/** Runs one job at a time, lowest priority number first, FIFO within a priority. */
export class PriorityQueue {
  #items = [];
  #busy = false;

  run(priority, task, signal) {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const item = { priority, task, resolve, reject, signal };
      item.onAbort = () => {
        const i = this.#items.indexOf(item);
        if (i >= 0) {
          this.#items.splice(i, 1);
          reject(abortError());
        }
      };
      signal?.addEventListener('abort', item.onAbort, { once: true });
      const at = this.#items.findIndex((x) => x.priority > priority);
      this.#items.splice(at < 0 ? this.#items.length : at, 0, item);
      this.#drain();
    });
  }

  async #drain() {
    if (this.#busy) return;
    this.#busy = true;
    while (this.#items.length) {
      const item = this.#items.shift();
      item.signal?.removeEventListener('abort', item.onAbort);
      try {
        item.resolve(await item.task());
      } catch (e) {
        item.reject(e);
      }
    }
    this.#busy = false;
  }
}

/** call(model) performs one request; tries each routed model until one succeeds. */
export async function withFallback(models, call, signal) {
  let last;
  for (const model of models) {
    try {
      return await call(model);
    } catch (e) {
      if (e?.name === 'AbortError' || signal?.aborted) throw e;
      last = e;
    }
  }
  throw last;
}

export const priorityOf = ({ role = 'plan', image }) => PRIORITY[image ? 'vision' : role] ?? PRIORITY.plan;
