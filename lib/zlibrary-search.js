// Each client session gets a separate cache and set of in-flight searches.
// Only the EAPI client knows which origin may receive credentials.
const { setTimeout: delay } = require('node:timers/promises');

const FRESH_MS = 120_000;
const STALE_MS = 15 * 60_000;
const MAX_ENTRIES = 64;
const MAX_ENTRY_BYTES = 128 * 1024;
const MIRROR_BUDGET_MS = 2500;

function createZLibrarySearch({ origins, searchAt, discover, nowMs, timeoutMs, ZLibraryError, connected }) {
  const cache = new Map();
  const pending = new Map();
  const blocked = new Map();
  let preferred;
  let preferredUntil = 0;

  function cached(params, maxAge = STALE_MS) {
    const key = JSON.stringify(params);
    const hit = cache.get(key);
    if (!hit) return [];
    const age = nowMs() - hit.at;
    if (age >= STALE_MS) cache.delete(key);
    return age < maxAge ? structuredClone(hit.books) : [];
  }

  async function lookup(params, controller) {
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(new ZLibraryError('ZLIB_TIMEOUT')), timeoutMs);
    const attempted = new Set();
    let firstError;
    let responsiveOrigin;
    let loginRequired = false;
    let empty = false;

    // Start one request. A slow response gets one overlapping backup. After
    // a failure, fill the free slot immediately instead of retrying that host.
    async function probe(urls) {
      const queue = urls.filter(url => !attempted.has(url) && !(blocked.get(url) > nowMs()));
      const active = new Map();
      const retry = urls.length === 1 && attempted.size === 0;
      const launch = () => {
        const origin = queue.shift();
        attempted.add(origin);
        const budget = AbortSignal.any([signal, AbortSignal.timeout(MIRROR_BUDGET_MS)]);
        active.set(origin, searchAt(origin, params, { signal: budget, retry })
          .then(books => ({ origin, books }), error => ({ origin, error })));
      };
      if (!queue.length) return;
      launch();
      const stagger = delay(preferred ? 900 : 250, null, { signal }).catch(() => null);
      let waiting = true;
      while (active.size) {
        const tasks = [...active.values()];
        if (waiting && queue.length) tasks.push(stagger);
        const outcome = await Promise.race(tasks);
        signal.throwIfAborted();
        if (!outcome) waiting = false;
        if (outcome) {
          const { origin, books, error } = outcome;
          active.delete(origin);
          if (error) {
            if (origin === preferred) preferred = undefined;
            if (['ZLIB_RATE_LIMITED', 'ZLIB_AUTH_EXPIRED'].includes(error.code)) throw error;
            if (error.code === 'ZLIB_SEARCH_LOGIN_REQUIRED') {
              // A guest denial is not an outage or a reason to try every
              // mirror. Let a concurrent signed-in request finish.
              loginRequired = true;
              queue.length = 0;
              if (connected && !attempted.has(origins[0])) queue.push(origins[0]);
            } else {
              firstError ||= error;
            }
            if (error.apiResponded) responsiveOrigin = origin;
            if (error.mirrorBlocked && origins.includes(origin)) blocked.set(origin, nowMs() + 15_000);
          } else if (books.length) {
            preferred = origin;
            preferredUntil = nowMs() + 5 * 60_000;
            return books;
          } else {
            // A mirror can return an empty 200 when another has results.
            // Check one other answer, without pinning or caching a miss.
            if (empty) return [];
            empty = true;
            if (active.size) queue.length = 0;
            else queue.splice(1);
          }
        }
        if (queue.length) launch();
      }
    }

    try {
      if (nowMs() >= preferredUntil) preferred = undefined;
      const candidates = [...new Set([preferred, ...origins].filter(Boolean))];
      const books = await probe(candidates);
      if (books || empty) return books || [];
      if (attempted.size && !loginRequired) {
        const seed = responsiveOrigin || origins[0];
        const extra = await discover(seed, signal);
        signal.throwIfAborted();
        const recovered = await probe(extra);
        if (recovered || empty) return recovered || [];
      }
      if (loginRequired && !connected) throw new ZLibraryError('ZLIB_SEARCH_LOGIN_REQUIRED');
      throw firstError || new ZLibraryError('ZLIB_UNAVAILABLE');
    } finally {
      clearTimeout(timeout);
      controller.abort(); // stop the unused timer and any losing requests
    }
  }

  async function search(params, signal) {
    signal?.throwIfAborted();
    const hit = cached(params, FRESH_MS);
    if (hit.length) return hit;
    const key = JSON.stringify(params);
    let job = pending.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { controller, readers: 0 };
      job.promise = lookup(params, controller).then(books => {
        if (job.readers && books.length && key.length <= 4096 && Buffer.byteLength(JSON.stringify(books)) <= MAX_ENTRY_BYTES) {
          cache.delete(key);
          cache.set(key, { at: nowMs(), books });
          if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
        }
        return books;
      }).finally(() => {
        if (pending.get(key) === job) pending.delete(key);
      });
      pending.set(key, job);
    }

    // Detach a cancelled reader immediately. A second reader still owns
    // the same network request until it too disconnects or gets a result.
    job.readers++;
    let cancel;
    try {
      const result = signal ? await Promise.race([job.promise, new Promise((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
      })]) : await job.promise;
      return structuredClone(result);
    } finally {
      if (cancel) signal.removeEventListener('abort', cancel);
      if (--job.readers === 0 && pending.get(key) === job) {
        pending.delete(key);
        job.controller.abort();
      }
    }
  }

  function clear() {
    for (const job of pending.values()) job.controller.abort(new ZLibraryError('ZLIB_AUTH_EXPIRED'));
    pending.clear();
    cache.clear();
  }
  return { search, cached, clear };
}

module.exports = { createZLibrarySearch };
