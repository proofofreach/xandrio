// Each client session gets a separate cache and set of in-flight searches.
// Only the provider client knows which origin may receive credentials.
const { setTimeout: delay } = require('node:timers/promises');

const FRESH_MS = 120_000;
const STALE_MS = 15 * 60_000;
const MAX_ENTRIES = 64;
const MAX_ENTRY_BYTES = 128 * 1024;
const MIRROR_BUDGET_MS = 2500;
const HEALTH_CHECK_TTL_MS = 120_000;
const HEALTH_CHECK = Symbol('health check');

function createZLibrarySearch({ origins, searchAt, searchWeb, discover, nowMs, timeoutMs, ZLibraryError, connected }) {
  const cache = new Map();
  const pending = new Map();
  const blocked = new Map();
  let preferred;
  let preferredUntil = 0;
  let searchHealth;
  let webFailure;

  // Some outages return a well-formed empty page for every title. Check one
  // public-domain title at the issuer before calling a signed-in miss genuine.
  // Cache only a boolean. A successful user query immediately clears an outage.
  async function verifyEmptyPage(params, signal) {
    if (!(searchHealth?.until > nowMs())) {
      await sharedLookup(HEALTH_CHECK, signal, async controller => {
        const previous = searchHealth;
        const books = await searchAt(origins[0], { message: 'Dracula', limit: '1' }, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]), retry: false
        });
        controller.signal.throwIfAborted();
        // A successful search during the check is fresher evidence.
        if (searchHealth === previous) {
          searchHealth = { ok: books.length > 0, until: nowMs() + HEALTH_CHECK_TTL_MS };
        }
      });
      signal.throwIfAborted();
    }
    if (searchHealth.ok) return [];

    // Only a confirmed blank catalog needs General Search. Keep the JSON
    // fast path and real misses free of extra requests. A verification page
    // is a temporary failure and must never masquerade as a catalog miss.
    if (webFailure?.until > nowMs()) throw new ZLibraryError(webFailure.code);
    if (searchWeb) {
      try {
        const budget = AbortSignal.any([signal, AbortSignal.timeout(MIRROR_BUDGET_MS)]);
        const books = await searchWeb(params, budget);
        signal.throwIfAborted();
        if (books.length) return books;
      } catch (error) {
        signal.throwIfAborted();
        const code = error.code === 'ZLIB_RATE_LIMITED' ? error.code : 'ZLIB_SEARCH_DEGRADED';
        webFailure = { code, until: nowMs() + HEALTH_CHECK_TTL_MS };
        throw new ZLibraryError(code);
      }
    }
    throw new ZLibraryError('ZLIB_SEARCH_DEGRADED');
  }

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
    let signedEmpty = false;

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
            if (connected && origin === origins[0]) {
              searchHealth = { ok: true, until: nowMs() + HEALTH_CHECK_TTL_MS };
            }
            preferred = origin;
            preferredUntil = nowMs() + 5 * 60_000;
            return books;
          } else {
            if (connected && origin === origins[0]) signedEmpty = true;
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
      if (signedEmpty && !books?.length) return await verifyEmptyPage(params, signal);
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
    return sharedLookup(key, signal, async controller => {
      const books = await lookup(params, controller);
      if (pending.get(key)?.controller === controller && books.length &&
          key.length <= 4096 && Buffer.byteLength(JSON.stringify(books)) <= MAX_ENTRY_BYTES) {
        cache.delete(key);
        cache.set(key, { at: nowMs(), books });
        if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
      }
      return books;
    });
  }

  async function sharedLookup(key, signal, run) {
    signal?.throwIfAborted();
    let job = pending.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { controller, readers: 0 };
      job.promise = run(controller).finally(() => {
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
    searchHealth = undefined;
  }
  return { search, cached, clear };
}

module.exports = { createZLibrarySearch };
