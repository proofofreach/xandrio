'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { writeFileAtomic } = require('../write-file-atomic');
const { sourceEnabled } = require('../operator-policy');
const { isSafeBookId } = require('../request-guards');
const { createAudiobookSearch } = require('../audiobook-search');
const { AUDIOBOOKBAY, AudiobookError, configuredCatalogs, verifyConnection } = require('../torbox-audiobooks');
const { editionKey, bookIdentity, createRecordingImporter, checkTarget, recordingLinks } = require('../audiobook-editions');
const { isRecordingId } = require('../recorded-audio');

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
  const choices = new Map();
  const running = new Map();
  let discovery = new AbortController();
  let lookup = createAudiobookSearch(discovery.signal);
  let connection, changing = false, generation = 0;
  const allowed = () => sourceEnabled('torbox', readSettingsSync());

  function invalidate() {
    generation++;
    discovery.abort();
    discovery = new AbortController();
    choices.clear();
    lookup = createAudiobookSearch(discovery.signal);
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
      catalog, customConfigured, autoSearch: config.autoSearch === true };
  }

  // Do not serialize remote errors, URLs, server paths, or request data.
  function handler(run) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try { await run(req, res); }
      catch (err) {
        if (res.destroyed || res.writableEnded) return;
        const known = err instanceof AudiobookError;
        const error = known ? err.message : 'Could not complete the TorBox request. Try again.';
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
        await writeFileAtomic(configFile, JSON.stringify(next));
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
    const books = await booksStore.load();
    const book = linked ? books[bookId] : null;
    if (linked && (!book || isRecordingId(bookId))) throw new AudiobookError('Ebook not found.', 404);
    const local = linked && recordingLinks(books).get(bookId);
    if (local) return res.json({ ...local, results: [], warnings: [] });
    const title = Array.from(String(book ? book.title || '' : query).trim()).slice(0, 240).join('');
    if (!title) throw new AudiobookError('This book has no title to search for.', 400);
    const ownerId = userIdFor(req);
    const identity = bookIdentity(book);
    const currentSearch = () => !res.destroyed && generation === version && config === connection && allowed();
    if (!currentSearch()) throw stale();
    const existing = new Map(Object.values(books).filter(b => b.recordingKey).map(b => [b.recordingKey, b.id]));
    const selections = new Map();
    // Materialize a capability for this user and this response only. A
    // repeated snapshot of an edition must keep the same Add / job identity.
    function present(item) {
      const key = editionKey(item);
      const recordingId = existing.get(key);
      const { poster, ...candidate } = item;
      const { title, author, narrator, language, bytes, source, catalog, name, recommended } = candidate;
      const localCover = recordingId && books[recordingId]?.coverPath;
      const cover = !localCover && searchCoverService.register({
        source: 'audiobook', title, author, language, coverUrl: poster
      }, { signal: discovery.signal, ttlMs: EXPIRY });
      let selection = selections.get(key);
      if (!recordingId) {
        selection ||= crypto.randomBytes(24).toString('base64url');
        selections.set(key, selection);
        choices.set(selection, { ...candidate, ownerId, key, bookId, identity,
          coverKey: poster || !bookId ? cover?.key : undefined, expires: Date.now() + EXPIRY });
        while (choices.size > 128) choices.delete(choices.keys().next().value);
      }
      return { title, author, narrator, language, bytes, source, catalog, name: item.volume ? title : name,
        volume: item.volume, recommended, fileCount: item.files.length,
        coverUrl: localCover ? '/api/cover/' + encodeURIComponent(recordingId) : cover?.url,
        format: item.files[0].ext.toUpperCase(), ...(recordingId ? { recordingId } : { selection }) };
    }

    const stream = req.get('accept')?.split(',').some(type => type.trim() === 'application/x-ndjson');
    const refresh = req.get('cache-control')?.split(',').some(type => type.trim().toLowerCase() === 'no-cache');
    const reader = new AbortController();
    res.once('close', () => reader.abort());
    function writeProgress(results) {
      if (!currentSearch()) return;
      if (!res.headersSent) res.set({
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'private, no-store, no-transform',
        'X-Accel-Buffering': 'no'
      });
      res.write(JSON.stringify({ results: results.map(present), unavailable: [], warnings: [], partial: true }) + '\n');
    }
    // Coalesce sources that return together. In the common case where
    // every check is already done, send just the final JSON response.
    let queued;
    const onProgress = results => {
      clearImmediate(queued);
      queued = setImmediate(() => {
        try { writeProgress(results); }
        catch { res.destroy(); }
      });
    };
    const { results, warnings, unavailable } = await lookup.search(config, {
      query: title, book, ownerId, identity, signal: reader.signal, refresh, onProgress: stream ? onProgress : undefined
    }).finally(() => clearImmediate(queued));
    if (!currentSearch()) throw stale();
    const data = { results: results.map(present), unavailable, warnings };
    if (res.headersSent) return res.end(JSON.stringify({ ...data, partial: false }) + '\n');
    res.json(data);
  }));

  app.post('/api/audiobooks/import', requireAdmin, handler(async (req, res) => {
    const config = await source();
    const version = generation;
    const ownerId = userIdFor(req);
    const { selection } = req.body || {};
    const choice = choices.get(selection);
    if (!choice || choice.ownerId !== ownerId || choice.expires <= Date.now()) throw stale();
    // An older app shell cannot explain that TorBox adds the entire set.
    if (choice.volume && choice.source === 'stremio' && req.body.confirmSet !== true) {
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
      (choice.bookId && choice.bookId === job.recordingFor));
    if (active) {
      if (active.ownerId === ownerId && active.recordingKey === choice.key && active.recordingFor === choice.bookId) {
        return res.status(202).json({ jobId: active.id });
      }
      throw new AudiobookError('A recording for this book is already being added.');
    }
    const release = downloadImportGate.tryAcquire();
    if (!release) throw new AudiobookError('Book imports are busy. Try again shortly.', 503);
    const job = createImportJob({ ownerId, title: `${choice.title} · TorBox audiobook`, source: 'torbox', requestHash: selection });
    job.recordingKey = choice.key;
    job.recordingFor = choice.bookId;
    job.controller = new AbortController();
    running.set(job.id, job);
    const progress = progressForImportJob(job);
    progress(1, 'Connecting to TorBox');
    setImmediate(async () => {
      try {
        checkCurrent();
        const record = await importRecording({ ownerId, choice, config, progress, checkCurrent, signal: job.controller.signal });
        job.status = 'complete';
        job.result = { success: true, bookId: record.id, book: publicBookRecord(record) };
        emitImportJob(job, 'complete', { result: job.result });
      } catch (err) {
        if (job.cancellationRequested || job.controller.signal.aborted) {
          job.status = 'cancelled';
          emitImportJob(job, 'cancelled', { label: 'Import cancelled', detail: '' });
        } else {
          lookup.forgetEdition(choice);
          job.status = 'failed';
          job.error = { error: err instanceof AudiobookError ? err.message :
            err.code === 'INSUFFICIENT_STORAGE' ? 'Free more space to import this audiobook.' :
              'Could not import the TorBox recording. Search again or choose a different edition.' };
          emitImportJob(job, 'failed', { error: job.error });
        }
      } finally {
        running.delete(job.id);
        release();
      }
    });
    res.status(202).json({ jobId: job.id });
  }));
  return { invalidate };
}

module.exports = { registerAudiobookRoutes };
