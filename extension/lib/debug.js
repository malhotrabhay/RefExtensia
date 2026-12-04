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
    onDebug?.({
      ...details,
      phase: response.ok ? 'success' : 'error',
      status: response.status,
      durationMs: Date.now() - startedAt,
      ...(!response.ok ? { message: `HTTP ${response.status}` } : {}),
    });
    return response;
  } catch (error) {
    onDebug?.({
      ...details,
      phase: 'error',
      durationMs: Date.now() - startedAt,
      message: error?.name === 'AbortError' ? 'Request cancelled' : 'Network request failed',
    });
    throw error;
  }
}
