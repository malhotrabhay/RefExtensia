function safeUrl(input) {
  try {
    const url = new URL(input);
    return `${url.origin}${url.pathname}`;
  } catch {
    return 'unknown';
  }
}

export async function debugFetch(input, init = {}, { onDebug, label, model } = {}) {
  const startedAt = Date.now();
  const details = {
    category: 'api',
    label,
    method: init.method || 'GET',
    url: safeUrl(input),
    ...(model ? { model } : {}),
  };
  onDebug?.({ ...details, phase: 'start' });
  try {
    const response = await fetch(input, init);
    // The reason for a failure (e.g. which parameter a server rejected) is in the body, so log a snippet of it.
    const body = response.ok ? '' : await response.clone().text().then((t) => t.replace(/\s+/g, ' ').slice(0, 400)).catch(() => '');
    onDebug?.({
      ...details,
      phase: response.ok ? 'success' : 'error',
      status: response.status,
      durationMs: Date.now() - startedAt,
      ...(!response.ok ? { message: `HTTP ${response.status}${body ? `: ${body}` : ''}` } : {}),
    });
    return response;
  } catch (error) {
    onDebug?.({
      ...details,
      phase: 'error',
      durationMs: Date.now() - startedAt,
      message: error?.name === 'AbortError' || init.signal?.aborted ? 'Request cancelled (interrupted by a new message or Stop)' : 'Network request failed',
    });
    throw error;
  }
}
