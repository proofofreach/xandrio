'use strict';

const { discover, withPreview } = require('./torbox-audiobooks');
const { searchRelevance } = require('./audiobook-selection');
const { MATCH } = require('./book-search-match');
const { scrapeSeeders, BATCH_SIZE } = require('./audiobook-seeders');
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
  function set(key, value, until = Date.now() + lifetime) {
    forget(key);
    if (until <= Date.now()) return;
    const size = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(value));
    if (size > byteLimit) return;
    while (entries.size >= limit || bytes + size > byteLimit) forget(entries.keys().next().value);
    const timer = setTimeout(() => forget(key), until - Date.now()).unref();
    entries.set(key, { value, bytes: size, until, timer });
    bytes += size;
  }
  function clear() {
    for (const key of entries.keys()) forget(key);
  }
  return { get, set, forget, clear, keys: () => entries.keys(), expiry: key => entries.get(key)?.until };
}

const normalized = text => text.trim().replace(/\s+/g, ' ').toLowerCase();
const items = entry => entry.partial || [...entry.data.results, ...entry.data.requests];

function createAudiobookSearch(connectionSignal) {
  const pending = new Map();
  const paused = new Map();
  const answers = recentEntries(48, 4 * 1024 ** 2, 90_000);
  const details = recentEntries(512, 2 * 1024 ** 2, 5 * 60_000);
  const estimates = recentEntries(512, 64 * 1024, 90_000);
  const unavailable = recentEntries(512, 64 * 1024, 90_000);
  const unavailableTransfers = recentEntries(128, 16 * 1024, 15 * 60_000);
  connectionSignal.addEventListener('abort', () => {
    answers.clear();
    details.clear();
    estimates.clear();
    unavailable.clear();
    unavailableTransfers.clear();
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
      const groups = [];
      for (let i = 0; i < missing.length; i += BATCH_SIZE) {
        groups.push(scrapeSeeders(missing.slice(i, i + BATCH_SIZE), signal));
      }
      const fresh = new Map((await Promise.all(groups)).flatMap(group => [...group]));
      signal.throwIfAborted();
      for (const hash of missing) {
        const value = fresh.get(hash) ?? null;
        estimates.set(key(hash), value);
        counts.set(hash, value);
      }
    }
    return counts;
  }

  // A fresh zero retires earlier choices for that admin, including cached
  // author/title previews. Only actual TorBox observations apply across
  // the shared connection. They expire if polling stops.
  function canRequest(ownerId, hash) {
    return !unavailableTransfers.get(hash) && !unavailable.get(JSON.stringify([ownerId, hash]));
  }

  function markUnavailable(hash, missing) {
    const wasMissing = unavailableTransfers.get(hash);
    if (missing) unavailableTransfers.set(hash, true);
    else unavailableTransfers.forget(hash);
    if (Boolean(wasMissing) !== missing) forgetEdition({ hash });
  }

  // A cached edition may have disappeared or changed between Search and
  // Add. Retire all answers that offered it, including related author and
  // title queries. Don't let an older in-flight response cache it again.
  function forgetEdition(choice) {
    const same = item => choice.hash ? item.hash === choice.hash :
      item.type === choice.type && item.id === choice.id;
    for (const key of answers.keys()) {
      const entry = answers.get(key);
      if (entry && items(entry).some(same)) answers.forget(key);
    }
    for (const job of pending.values()) {
      if (job.latest?.some(same)) job.cacheable = false;
    }
  }

  // A later manual search can use the same title, author, narrator or
  // numbered volume we already checked. Bound the work on unrelated terms.
  function preview(ownerId, term) {
    let remaining = 192;
    for (const key of [...answers.keys()].reverse()) {
      const entry = answers.get(key);
      if (!entry || entry.ownerId !== ownerId || entry.linked) continue;
      const rows = items(entry);
      const results = rows.slice(0, remaining).filter(item => searchRelevance(term, item) >= MATCH.FIELD);
      if (results.length) return results;
      remaining -= rows.length;
      if (remaining <= 0) break;
    }
  }

  async function search(config, { query, ownerId, book, identity, signal, refresh, automatic, onProgress }) {
    const term = normalized(query);
    const estimate = (config.checkSeeders === true || config.checkIndexSeeders === true) && !automatic;
    const indexes = manualIndexes(config, automatic);
    const key = JSON.stringify([ownerId, identity, term, estimate, indexes]);
    signal.throwIfAborted();
    connectionSignal.throwIfAborted();
    if (refresh) answers.forget(key);
    const cached = answers.get(key);
    if (cached?.data?.results.length) return cached.data;
    let job = pending.get(key);
    if (!job) {
      const controller = new AbortController();
      const active = AbortSignal.any([controller.signal, connectionSignal]);
      const readers = new Set();
      const initial = !refresh && !book && !automatic && (cached ? items(cached) : preview(ownerId, term));
      const recheck = cached?.data?.recheck;
      const expiry = recheck ? answers.expiry(key) : undefined;
      job = { controller, readers, latest: initial || null, cacheable: true, expiry };
      pending.set(key, job);
      job.promise = discover(config, {
        query, book, signal: active, indexes, paused, recheck,
        canRequest(hash, count) {
          const id = JSON.stringify([ownerId, hash]);
          if (count === 0 && !unavailable.get(id)) {
            unavailable.set(id, true);
            forgetEdition({ hash });
          } else if (count > 0) unavailable.forget(id);
          return canRequest(ownerId, hash);
        },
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
        onProgress(results, finalizing) {
          if (active.aborted) return;
          if (!finalizing) job.verified = results;
          job.live = results;
          job.latest = initial && job.cacheable ? withPreview(query, results, initial) : results;
          for (const reader of readers) {
            const rows = reader.refresh ? results : job.latest;
            reader.onProgress?.(rows, rows === job.verified);
          }
        }
      }).then(data => {
        if (job.cacheable && !active.aborted) {
          answers.forget(key);
          const checked = !data.unavailable.some(item => item.reason === 'unchecked');
          if ((data.results.length || data.requests.length) && !data.warnings.length && checked) {
            // Rechecking availability cannot extend the catalog lifetime.
            answers.set(key, { ownerId, linked: Boolean(book), data }, expiry);
          } else if (!book && !automatic) {
            // A failure at one source must never suppress the retry.
            // Only offer independently checked rows before it finishes.
            const partial = checked ? [...data.results, ...data.requests] : data.results;
            if (partial.length) answers.set(key, { ownerId, partial }, expiry);
          }
        }
        return data;
      }).finally(() => {
        if (pending.get(key) === job) pending.delete(key);
      });
    }

    // Only searches with identical destinations can share work. Retiring
    // one tab must not cancel another reader or leave an orphaned lookup.
    const reader = { onProgress, refresh };
    const leave = () => {
      job.readers.delete(reader);
      if (!job.readers.size && pending.get(key) === job) {
        pending.delete(key);
        // Typing a refinement can cancel the last slow catalog. Retain
        // only rows already checked by this search, never its own preview.
        if (job.verified && job.cacheable && !book && !automatic && !connectionSignal.aborted) {
          answers.set(key, { ownerId, partial: job.verified }, job.expiry);
        }
        job.controller.abort();
      }
    };
    job.readers.add(reader);
    signal.addEventListener('abort', leave, { once: true });
    try {
      const first = refresh ? job.live : job.latest;
      if (first) onProgress?.(first, first === job.verified);
      return await job.promise;
    } finally {
      signal.removeEventListener('abort', leave);
      leave();
    }
  }

  return { search, forgetEdition, canRequest, markUnavailable };
}

module.exports = { createAudiobookSearch };
