'use strict';

const { discover } = require('./torbox-audiobooks');
const { scrapeSeeders } = require('./audiobook-seeders');
const { manualIndexes } = require('./audiobook-indexes');

// Only data from successful searches lives here, never response bodies,
// selection tokens or signed download links. A new connection gets a new
// instance. Bound both the entry count and the variable-size file lists.
function recentEntries(limit, byteLimit, lifetime) {
  const entries = new Map();
  let bytes = 0;
  function forget(key) {
    const entry = entries.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    bytes -= entry.bytes;
    entries.delete(key);
  }
  function get(key) {
    const entry = entries.get(key);
    if (entry && entry.until > Date.now()) return entry.value;
    forget(key);
  }
  function set(key, value) {
    forget(key);
    const size = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(value));
    if (size > byteLimit) return;
    while (entries.size >= limit || bytes + size > byteLimit) forget(entries.keys().next().value);
    const timer = setTimeout(() => forget(key), lifetime).unref();
    entries.set(key, { value, bytes: size, until: Date.now() + lifetime, timer });
    bytes += size;
  }
  function clear() {
    for (const key of entries.keys()) forget(key);
  }
  return { get, set, forget, clear, keys: () => entries.keys() };
}

const normalized = text => text.trim().replace(/\s+/g, ' ').toLowerCase();

function createAudiobookSearch(connectionSignal) {
  const pending = new Map();
  const paused = new Map();
  const answers = recentEntries(48, 4 * 1024 ** 2, 90_000);
  const details = recentEntries(512, 2 * 1024 ** 2, 5 * 60_000);
  const estimates = recentEntries(512, 64 * 1024, 90_000);
  connectionSignal.addEventListener('abort', () => {
    answers.clear();
    details.clear();
    estimates.clear();
  }, { once: true });

  async function checkSeeders(ownerId, hashes, signal, refresh) {
    const counts = new Map();
    const missing = [];
    const key = hash => JSON.stringify([ownerId, hash]);
    for (const hash of hashes) {
      const value = !refresh ? estimates.get(key(hash)) : undefined;
      if (value === undefined) missing.push(hash);
      else counts.set(hash, value);
    }
    if (missing.length) {
      const fresh = await scrapeSeeders(missing, signal);
      signal.throwIfAborted();
      for (const hash of missing) {
        const value = fresh.get(hash) ?? null;
        estimates.set(key(hash), value);
        counts.set(hash, value);
      }
    }
    return counts;
  }

  // A cached edition may have disappeared or changed between Search and
  // Add. Retire all answers that offered it, including related author and
  // title queries. Don't let an older in-flight response cache it again.
  function forgetEdition(choice) {
    const same = item => choice.hash ? item.hash === choice.hash :
      item.type === choice.type && item.id === choice.id;
    for (const key of answers.keys()) {
      const data = answers.get(key)?.data;
      if (data && (data.results.some(same) || data.requests.some(same))) answers.forget(key);
    }
    for (const job of pending.values()) {
      if (job.latest?.some(same)) job.cacheable = false;
    }
  }

  // An explicit search for an exact title just seen in an author search
  // can show that verified edition while the full title search runs. Do
  // not infer a recommendation for an ebook from an unrelated query.
  function preview(ownerId, title) {
    for (const key of answers.keys()) {
      const entry = answers.get(key);
      if (!entry || entry.ownerId !== ownerId || entry.linked) continue;
      const results = [...entry.data.results, ...entry.data.requests].filter(item => normalized(item.title) === title);
      if (results.length) return results;
    }
  }

  async function search(config, { query, ownerId, book, identity, signal, refresh, automatic, onProgress }) {
    const term = normalized(query);
    const estimate = config.checkSeeders === true && !automatic;
    const indexes = manualIndexes(config, automatic);
    const key = JSON.stringify([ownerId, identity, term, estimate, indexes]);
    signal.throwIfAborted();
    connectionSignal.throwIfAborted();
    if (refresh) answers.forget(key);
    const cached = answers.get(key);
    if (cached) return cached.data;
    let job = pending.get(key);
    if (!job) {
      const controller = new AbortController();
      const active = AbortSignal.any([controller.signal, connectionSignal]);
      const readers = new Set();
      const initial = !refresh && !book && preview(ownerId, term);
      job = { controller, readers, latest: initial || null, cacheable: true };
      pending.set(key, job);
      job.promise = discover(config, {
        query, book, signal: active, indexes, paused,
        getSeeders: estimate ? (hashes, signal) => checkSeeders(ownerId, hashes, signal, refresh) : undefined,
        async loadReleases(resource, fetchReleases) {
          const id = JSON.stringify([ownerId, resource]);
          if (refresh) details.forget(id);
          const releases = details.get(id);
          if (releases) return releases;
          const result = await fetchReleases();
          if (result.length && !active.aborted) details.set(id, result);
          return result;
        },
        onProgress(results) {
          if (active.aborted) return;
          job.latest = results;
          for (const reader of readers) reader.onProgress?.(results);
        }
      }).then(data => {
        if (job.cacheable && !active.aborted && data.results.length && !data.warnings.length &&
            !data.unavailable.some(item => item.reason === 'unchecked')) {
          answers.set(key, { ownerId, linked: Boolean(book), data });
        }
        return data;
      }).finally(() => {
        if (pending.get(key) === job) pending.delete(key);
      });
    }

    // Only searches with identical destinations can share work. Retiring
    // one tab must not cancel another reader or leave an orphaned lookup.
    const reader = { onProgress };
    const leave = () => {
      job.readers.delete(reader);
      if (!job.readers.size && pending.get(key) === job) {
        pending.delete(key);
        job.controller.abort();
      }
    };
    job.readers.add(reader);
    signal.addEventListener('abort', leave, { once: true });
    try {
      if (job.latest) onProgress?.(job.latest);
      return await job.promise;
    } finally {
      signal.removeEventListener('abort', leave);
      leave();
    }
  }

  return { search, forgetEdition };
}

module.exports = { createAudiobookSearch };
