'use strict';

// Kokoro and MOSS Nano unload their model after a quiet period
// (m4-server/engine_idle.py). Loading it back takes seconds, so a listener who
// opens the library starts the load before choosing a book.
const DEFAULT_MIN_INTERVAL_MS = 60 * 1000;

function createEngineWarmup({
  resolveEngine,
  fetch = globalThis.fetch,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  now = Date.now
}) {
  const lastByEngine = new Map();

  /** Fire and forget: a cold, old or absent engine must not delay a request. */
  return function warm(voice) {
    if (!voice) return false;
    const { id, http, engineVoice } = resolveEngine(voice);
    if (!http?.unloadsWhenIdle) return false;
    const timestamp = now();
    if (timestamp - (lastByEngine.get(id) ?? -Infinity) < minIntervalMs) return false;
    lastByEngine.set(id, timestamp);
    Promise.resolve()
      .then(() => fetch(`${http.baseUrl()}/warm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ voice: engineVoice }),
        signal: AbortSignal.timeout(2500)
      }))
      .then(response => response.body?.cancel?.())
      .catch(() => {});
    return true;
  };
}

module.exports = { createEngineWarmup };
