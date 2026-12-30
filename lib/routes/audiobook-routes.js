'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { writeFileAtomic } = require('../write-file-atomic');
const { sourceEnabled } = require('../operator-policy');
const { isSafeBookId } = require('../request-guards');
const { createAudiobookSearch } = require('../audiobook-search');
const { recordingCredit, recordingPeers, recordingJacket, searchRelevance, words } = require('../audiobook-selection');
const { listingJacket } = require('../audiobook-listing-jackets');
const { MATCH } = require('../book-search-match');
const { createAudiobookRequests } = require('../audiobook-requests');
const { AUDIOBOOKBAY, AudiobookError, configuredCatalogs, verifyConnection } = require('../torbox-audiobooks');
const { editionKey, bookIdentity, createRecordingImporter, createRecordingIndex, checkTarget, recordingLinks } = require('../audiobook-editions');
const { isRecordingId } = require('../recorded-audio');
const { parseAudioRange, serveRangeNotSatisfiable } = require('../audio-response');

const EXPIRY = 10 * 60_000;
const stale = () => new AudiobookError('This audiobook choice has expired. Search again.');

function selectedManifests(body, previous) {
  const saved = configuredCatalogs(previous).map(item => item.manifestUrl);
  const custom = body.manifestUrl ?? saved.find(url => url !== AUDIOBOOKBAY);
  switch (body.catalog) {
    case 'none': return [];
    case 'audiobookbay': return [AUDIOBOOKBAY];
    case 'all': return custom ? [AUDIOBOOKBAY, custom] : [AUDIOBOOKBAY];
    case 'custom':
      if (!custom) throw new AudiobookError('Enter a custom catalog URL.', 400);
      return [custom];
    case undefined:
      // An older client may save only the key, the automatic lookup
      // preference, or one manifest URL.
      if (body.manifestUrl === undefined) return saved;
      return body.manifestUrl ? [body.manifestUrl] : [];
    default: throw new AudiobookError('Choose an audiobook source.', 400);
  }
}

function registerAudiobookRoutes(app, deps) {
  const { configFile, readSettingsSync, requireAdmin, booksStore, userIdFor, publicBookRecord, searchCoverService,
    downloadImportGate, rejectWhenStorageFull, createImportJob, progressForImportJob, emitImportJob } = deps;
  const importRecording = createRecordingImporter(deps);
  const recordings = createRecordingIndex(booksStore);
  const choices = new Map();
  const running = new Map();
  const requests = createAudiobookRequests(deps, () => running.size);
  let discovery = new AbortController();
  let lookup = createAudiobookSearch(discovery.signal);
  let connection, changing = false, generation = 0, stopping = false;
  const allowed = () => sourceEnabled('torbox', readSettingsSync());

  function resetSearch() {
    discovery.abort();
    discovery = new AbortController();
    choices.clear();
    lookup = createAudiobookSearch(discovery.signal);
  }

  function invalidate() {
    generation++;
    resetSearch();
    for (const job of running.values()) if (job.step < 7) job.controller.abort();
  }

  async function current() {
    if (!connection) {
      const data = await fs.readFile(configFile, 'utf8').catch(err => {
        if (err.code !== 'ENOENT') throw err;
        return '{}';
      });
      connection ??= JSON.parse(data);
    }
    return connection;
  }

  function status(config) {
    const configured = Boolean(config.apiKey);
    const catalogs = configuredCatalogs(config);
    const preset = catalogs.some(c => c.manifestUrl === AUDIOBOOKBAY);
    const customConfigured = catalogs.some(c => c.manifestUrl !== AUDIOBOOKBAY);
    const catalog = preset ? (customConfigured ? 'all' : 'audiobookbay') : customConfigured ? 'custom' : 'none';
    return { configured, enabled: configured && allowed(), allowed: allowed(), catalogConfigured: catalogs.length > 0,
      catalog, customConfigured, autoSearch: config.autoSearch === true, checkSeeders: preset && config.checkSeeders === true,
      checkIndexSeeders: preset && config.checkIndexSeeders === true,
      pirateBay: preset && config.pirateBay === true, knaben: preset && config.knaben === true };
  }

  // Do not serialize remote errors, URLs, server paths, or request data.
  function handler(run) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try { await run(req, res); }
      catch (err) {
        if (res.destroyed || res.writableEnded) return;
        const known = err instanceof AudiobookError;
        const error = known ? err.message : 'Could not complete the TorBox import. Try again.';
        if (res.headersSent) return res.end(JSON.stringify({ error, results: [], partial: false }) + '\n');
        res.status(known ? err.status : 500).json({ error });
      }
    };
  }

  function requireEnabled() {
    if (!allowed()) throw new AudiobookError('Enable unverified sources in Book sources to use TorBox.');
  }

  app.get('/api/audiobooks/config', requireAdmin, handler(async (_req, res) => res.json(status(await current()))));
  async function change(req, res) {
    if (changing) throw new AudiobookError('The TorBox connection is being updated. Try again.');
    changing = true;
    try {
      if (req.method === 'DELETE') {
        await fs.rm(configFile, { force: true });
        connection = {};
      } else {
        requireEnabled();
        const previous = await current();
        const body = req.body || {};
        const next = await verifyConnection({
          apiKey: body.apiKey ?? previous.apiKey,
          manifestUrls: selectedManifests(body, previous),
          autoSearch: body.autoSearch ?? previous.autoSearch
        }, discovery.signal);
        requireEnabled();
        const preset = next.catalogs.some(c => c.manifestUrl === AUDIOBOOKBAY);
        for (const key of ['checkSeeders', 'pirateBay', 'knaben']) {
          next[key] = preset && (body[key] ?? previous[key]) === true;
        }
        next.checkIndexSeeders = (next.pirateBay || next.knaben) &&
          (body.checkIndexSeeders ?? previous.checkIndexSeeders) === true;
        await writeFileAtomic(configFile, JSON.stringify(next));
        // Changing only the metadata preference must not cancel a confirmed
        // transfer. Keep its connection identity, but retire old searches.
        if (next.apiKey === previous.apiKey && next.autoSearch === previous.autoSearch &&
            JSON.stringify(next.catalogs) === JSON.stringify(previous.catalogs)) {
          Object.assign(previous, next);
          resetSearch();
          for (const job of running.values()) {
            if (job.sourceUnavailable) lookup.markUnavailable(job.torrentHash, true);
          }
          return res.json(status(previous));
        }
        connection = next;
      }
      invalidate();
      res.json(status(connection));
    } finally { changing = false; }
  }
  app.put('/api/audiobooks/config', requireAdmin, handler(change));
  app.delete('/api/audiobooks/config', requireAdmin, handler(change));

  async function source() {
    requireEnabled();
    const config = await current();
    if (!config.apiKey) throw new AudiobookError('Connect TorBox in Book sources first.');
    return config;
  }

  app.post('/api/audiobooks/search', requireAdmin, handler(async (req, res) => {
    const config = await source();
    const version = generation;
    const { bookId, query, automatic } = req.body || {};
    const linked = bookId !== undefined;
    if (automatic && (!linked || !config.autoSearch)) {
      throw new AudiobookError('Automatic audiobook checks are off.');
    }
    if (linked ? !isSafeBookId(bookId) || query !== undefined :
      typeof query !== 'string' || !query.trim() || query.length > 240) {
      throw new AudiobookError('Choose a library book or enter a title or author.', 400);
    }
    const books = linked ? await booksStore.load() : null;
    const book = linked ? books[bookId] : null;
    if (linked && (!book || isRecordingId(bookId))) throw new AudiobookError('Ebook not found.', 404);
    const local = linked && recordingLinks(books).get(bookId);
    if (local) return res.json({ ...local, results: [], warnings: [] });
    const title = Array.from(String(book ? book.title || '' : query).trim()).slice(0, 240).join('');
    if (!title) throw new AudiobookError('This book has no title to search for.', 400);
    const ownerId = userIdFor(req);
    const identity = bookIdentity(book);
    const existing = await recordings(books);
    const activeLookup = lookup;
    const currentSearch = () => !res.destroyed && activeLookup === lookup && generation === version && config === connection && allowed();
    if (!currentSearch()) throw stale();
    const jacketBatch = {};
    const manual = !linked && !automatic;
    let catalogRows;
    const sharedAuthors = new Set();
    function registerCover({ title, author, language, unordered }, poster, duplicate) {
      const byAuthor = !linked && author && (sharedAuthors.has(words(author)) ||
        (!unordered && searchRelevance(query, { author }) >= MATCH.FIELD));
      return searchCoverService.register({ source: 'audiobook', title, author, language, unordered, coverUrl: poster },
        { signal: discovery.signal, ttlMs: EXPIRY, byAuthor, jacketBatch, manual, listingJacket: duplicate });
    }
    const saved = linked ? [] : [...existing.values()].filter(item => searchRelevance(query, item) > 0).slice(0, 60)
      .map(item => ({ ...item, directMatch: true, coverUrl: item.coverUrl || registerCover(item)?.url }));
    const selections = new Map();
    // Materialize a capability for this user and this response only. A
    // repeated snapshot of an edition must keep the same Add / job identity.
    function present(item, peers) {
      const key = item.needsRequest ? 'request:' + item.hash : editionKey(item);
      const recording = existing.get(key);
      const recordingId = recording?.recordingId;
      const { poster, seeders, ...candidate } = item;
      const { title, author } = linked ? candidate : recordingCredit(candidate);
      const directMatch = linked ? undefined : searchRelevance(query, item) > 0 ||
        searchRelevance(query, { ...item, title, author }) > 0;
      const { narrator, language, bytes, source, catalog, viaPirateBay, name, recommended } = candidate;
      const localCover = recording?.coverUrl;
      const jacket = linked ? { title, author } : recordingJacket(item, { title, author }, peers);
      const duplicate = manual && !localCover && jacket.title === item.title && jacket.author === item.author
        ? listingJacket(item, catalogRows, peers, config.apiKey) : undefined;
      const cover = !localCover && registerCover({ ...jacket, language }, poster, duplicate);
      const active = [...running.values()].find(job =>
        job.ownerId === ownerId && job.recordingKey === key && job.recordingFor === bookId);
      let selection = active?.requestHash || selections.get(key);
      if (!recordingId) {
        selection ||= crypto.randomBytes(24).toString('base64url');
        selections.set(key, selection);
        choices.set(selection, { ...candidate, ownerId, key, bookId, identity,
          coverKey: poster || !bookId ? cover?.key : undefined, expires: Date.now() + EXPIRY });
        while (choices.size > 128) choices.delete(choices.keys().next().value);
      }
      if (item.needsRequest) {
        return { title, author, narrator, language, source, catalog, viaPirateBay, name, directMatch, coverUrl: cover?.url, selection, seeders };
      }
      return { title, author, narrator, language, bytes, source, catalog, viaPirateBay, directMatch, name: item.volume ? title : name,
        volume: item.volume, recommended, fileCount: item.files.length,
        coverUrl: localCover || cover?.url,
        format: item.files[0].ext.toUpperCase(), ...(recordingId ? { recordingId } : { selection }) };
    }

    function readyResults(results, peers) {
      const live = results.map(item => present(item, peers));
      if (!saved.length) return live;
      const seen = new Set(live.map(item => item.recordingId));
      const extra = saved.filter(item => !seen.has(item.recordingId)).slice(0, Math.max(0, 60 - live.length));
      return [...extra, ...live];
    }
    function display(results, requests) {
      // A transfer or a parallel search may have invalidated a preview.
      requests = requests.filter(item => activeLookup.canRequest(ownerId, item.hash));
      // Use independent writer credits, never the text typed into Search,
      // to disambiguate catalog filenames solely for jacket selection.
      catalogRows = linked ? [] : [...results, ...requests];
      const peers = linked ? [] : recordingPeers(catalogRows);
      jacketBatch.peers = peers;
      // Fetch one page for a verified set or repeated author, even when
      // the search itself was for a particular title or narrator.
      const seen = new Set();
      for (const p of peers) {
        const key = words(p.author);
        if (key && (p.volume || seen.has(key))) sharedAuthors.add(key);
        seen.add(key);
      }
      return { results: readyResults(results, peers), requests: requests.map(item => present(item, peers)) };
    }
    const stream = req.get('accept')?.split(',').some(type => type.trim() === 'application/x-ndjson');
    const refresh = req.get('cache-control')?.split(',').some(type => type.trim().toLowerCase() === 'no-cache');
    const reader = new AbortController();
    res.once('close', () => reader.abort());
    function writeProgress(results, verified) {
      if (!currentSearch()) return;
      if (!res.headersSent) res.set({
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'private, no-store, no-transform',
        'X-Accel-Buffering': 'no'
      });
      res.write(JSON.stringify({ ...display(results.filter(x => !x.needsRequest), results.filter(x => x.needsRequest)),
        unavailable: [], warnings: [],
        partial: true, verified }) + '\n');
    }
    // Coalesce sources that return together. In the common case where
    // every check is already done, send just the final JSON response.
    let queued;
    const onProgress = (results, verified = false) => {
      clearImmediate(queued);
      queued = setImmediate(() => {
        try { writeProgress(results, verified); }
        catch { res.destroy(); }
      });
    };
    if (stream && saved.length) onProgress([]);
    const { results, requests, warnings, unavailable } = await activeLookup.search(config, {
      query: title, book, ownerId, identity, automatic, signal: reader.signal, refresh, onProgress: stream ? onProgress : undefined
    }).finally(() => clearImmediate(queued));
    if (!currentSearch()) throw stale();
    // Older shells only understand instant Add. A request always has a
    // separate capability and an explicit confirmation on the import route.
    const data = { ...display(results, requests), unavailable, warnings };
    if (res.headersSent) return res.end(JSON.stringify({ ...data, partial: false }) + '\n');
    res.json(data);
  }));

  app.post('/api/audiobooks/import', requireAdmin, handler(async (req, res) => {
    const config = await source();
    const version = generation;
    const ownerId = userIdFor(req);
    const { selection } = req.body || {};
    const choice = choices.get(selection);
    if (!choice || choice.ownerId !== ownerId || choice.expires <= Date.now() ||
        (choice.needsRequest && !lookup.canRequest(ownerId, choice.hash))) throw stale();
    if (choice.needsRequest && req.body.confirmRequest !== true) {
      throw new AudiobookError('Confirm the TorBox download for this book first.');
    }
    // An older app shell cannot explain that TorBox adds the entire set.
    if (choice.volume && choice.source !== 'torbox' && req.body.confirmSet !== true) {
      throw new AudiobookError('Reload Xandrio to confirm adding the set to TorBox.');
    }
    const checkCurrent = () => {
      if (!allowed() || version !== generation || connection !== config) throw stale();
    };
    const books = await booksStore.load();
    checkTarget(books, choice);
    if (await rejectWhenStorageFull(res)) return;
    checkCurrent();
    const active = [...running.values()].find(job => job.recordingKey === choice.key ||
      ((choice.needsRequest || job.requested) && choice.hash && choice.hash === job.torrentHash) ||
      (choice.bookId && choice.bookId === job.recordingFor));
    if (active) {
      if (active.ownerId === ownerId && active.recordingKey === choice.key && active.recordingFor === choice.bookId) {
        return res.status(202).json({ jobId: active.id });
      }
      throw new AudiobookError('A recording for this book is already being added.');
    }
    if (stopping) throw stale();
    if (choice.needsRequest && [...running.values()].filter(j => j.requested).length >= 12) {
      throw new AudiobookError('Twelve TorBox downloads are already pending. Wait for one to finish or cancel an import.', 503);
    }
    const release = choice.needsRequest ? null : downloadImportGate.tryAcquire();
    if (!choice.needsRequest && !release) throw new AudiobookError('Book imports are busy. Try again shortly.', 503);
    const job = startJob(config, { choice, selection, accountId: req.user.id, release });
    res.status(202).json({ jobId: job.id });
  }));

  app.get('/api/audiobooks/import/:jobId/play/:index', requireAdmin, handler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const job = running.get(req.params.jobId);
    if (!allowed() || !job?.opening || job.ownerId !== userIdFor(req) || job.controller.signal.aborted ||
        !/^(0|[1-9]\d{0,4})$/.test(req.params.index)) return res.sendStatus(404);
    const part = job.opening.get(Number(req.params.index));
    if (!part) return res.sendStatus(404);
    if (part.pending) return res.status(202).end();
    const size = part.bytes.length;
    const range = parseAudioRange(req.headers.range, size);
    if (range?.invalid) return serveRangeNotSatisfiable(res, size);
    res.set({ 'Content-Type': part.type, 'Accept-Ranges': 'bytes',
      'X-Audio-Offset': String(part.offset), 'X-Audio-Duration': String(part.seconds) });
    if (range) {
      res.set('Content-Range', 'bytes ' + range.start + '-' + range.end + '/' + size);
      return res.status(206).send(part.bytes.subarray(range.start, range.end + 1));
    }
    res.send(part.bytes);
  }));

  function startJob(config, { choice, selection, accountId, release, jobId, id, started, refreshPeers }) {
    const version = generation;
    const ownerId = choice.ownerId;
    const job = createImportJob({ ownerId, jobId, title: `${recordingCredit(choice).title} · TorBox audiobook`, source: 'torbox',
      requestHash: selection || crypto.randomBytes(24).toString('base64url') });
    job.recordingKey = choice.key;
    job.recordingFor = choice.bookId;
    job.torrentHash = choice.hash;
    job.requested = choice.needsRequest;
    job.controller = new AbortController();
    running.set(job.id, job);
    const { signal } = job.controller;
    const checkCurrent = () => {
      signal.throwIfAborted();
      if (!allowed() || version !== generation || connection !== config) throw stale();
    };
    const progress = progressForImportJob(job);
    progress(1, id ? 'Checking the existing TorBox download' : 'Connecting to TorBox');
    setImmediate(async () => {
      let outcome;
      try {
        checkCurrent();
        let selected = choice;
        if (job.requested) {
          selected = await requests.wait({ job, config, choice, checkCurrent, accountId, id, started, refreshPeers,
            onAvailability: missing => lookup.markUnavailable(choice.hash, missing),
            onWaiting: () => {
              job.waiting = true;
              if (stopping) pause(job);
            } });
          // A slow torrent must never occupy an ebook or audio import slot.
          while (!(release = downloadImportGate.tryAcquire())) {
            progress(1, 'Ready on TorBox. Waiting for a library import slot.');
            await delay(2000, undefined, { signal });
          }
          job.waiting = false;
          checkCurrent();
          checkTarget(await booksStore.load(), selected);
          await deps.ensureSpace(selected.bytes);
        }
        checkCurrent();
        const onOpening = opening => {
          if (signal.aborted || !running.has(job.id)) return;
          // Only public display fields belong in the owner-scoped job feed.
          // The provider selection includes private account and file details.
          job.recording = { ...recordingCredit(selected),
            recordingNarrator: selected.narrator, recordingSource: selected.source,
            coverKey: selected.coverKey, recordingFor: selected.bookId };
          job.opening = opening;
          emitImportJob(job, 'progress');
        };
        const record = await importRecording({ ownerId, choice: selected, config, progress, checkCurrent, signal, onOpening });
        if (job.requested) {
          lookup.forgetEdition(choice);
          for (const [token, other] of choices) if (other.hash === choice.hash) choices.delete(token);
        }
        outcome = { status: 'complete', result: { success: true, bookId: record.id, book: publicBookRecord(record) } };
      } catch (err) {
        delete job.opening;
        if (job.cancellationRequested || job.controller.signal.aborted) {
          outcome = { status: 'cancelled', label: 'Import cancelled',
            detail: job.requested ? 'Check TorBox to manage the remote download.' : '' };
        } else {
          lookup.forgetEdition(choice);
          outcome = { status: 'failed', error: { error: err instanceof AudiobookError ? err.message :
            err.code === 'INSUFFICIENT_STORAGE' ? 'Free more space to import this audiobook.' :
              'Could not import the TorBox recording. Search again or choose a different edition.' } };
        }
      } finally {
        if (job.requested && !job.paused) {
          await requests.remove(job.id).catch(() => console.warn('Could not retire a TorBox request record.'));
        }
        running.delete(job.id);
        delete job.opening;
        release?.();
        if (!job.paused) {
          Object.assign(job, outcome);
          emitImportJob(job, job.status, outcome);
        }
      }
    });
    return job;
  }

  function pause(job) {
    if (!job.waiting || job.controller.signal.aborted) return;
    job.paused = true;
    job.controller.abort();
  }

  return {
    invalidate,
    async recover() {
      const config = await current();
      await requests.recover(config.apiKey && allowed() ? config : null, saved => startJob(config, saved));
    },
    suspend() { stopping = true; for (const job of running.values()) pause(job); },
    isIdle: () => running.size === 0
  };
}

module.exports = { registerAudiobookRoutes };
