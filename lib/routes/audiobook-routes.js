'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { writeFileAtomic } = require('../write-file-atomic');
const { sourceEnabled } = require('../operator-policy');
const { isSafeBookId } = require('../request-guards');
const { AudiobookError, verifyConnection, discover } = require('../torbox-audiobooks');
const { editionKey, bookIdentity, createRecordingImporter, checkTarget, recordingLinks } = require('../audiobook-editions');
const { isRecordingId } = require('../recorded-audio');

const EXPIRY = 10 * 60_000;
const AUDIOBOOKBAY = 'https://audiobookbay-stremio.obamarama.workers.dev/manifest.json';
const stale = () => new AudiobookError('This audiobook choice has expired. Search again.');

function registerAudiobookRoutes(app, deps) {
  const { configFile, readSettingsSync, requireAdmin, booksStore, userIdFor, publicBookRecord,
    downloadImportGate, rejectWhenStorageFull, createImportJob, progressForImportJob, emitImportJob } = deps;
  const importRecording = createRecordingImporter(deps);
  const choices = new Map();
  const lookups = new Map();
  const running = new Map();
  let discovery = new AbortController();
  let connection, changing = false, generation = 0;
  const allowed = () => sourceEnabled('torbox', readSettingsSync());

  function invalidate() {
    generation++;
    discovery.abort();
    discovery = new AbortController();
    choices.clear();
    lookups.clear();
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
    return { configured, enabled: configured && allowed(), allowed: allowed(), catalogConfigured: Boolean(config.manifestUrl),
      catalog: !config.manifestUrl ? 'none' : config.manifestUrl === AUDIOBOOKBAY ? 'audiobookbay' : 'custom',
      autoSearch: config.autoSearch === true };
  }

  // Do not serialize remote errors, URLs, server paths, or request data.
  function handler(run) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try { await run(req, res); }
      catch (err) {
        if (err instanceof AudiobookError) return res.status(err.status).json({ error: err.message });
        res.status(500).json({ error: 'Could not complete the TorBox request. Try again.' });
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
          manifestUrl: body.catalog === 'audiobookbay' ? AUDIOBOOKBAY : body.catalog === 'none' ? '' :
            body.manifestUrl ?? previous.manifestUrl,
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
    const key = JSON.stringify([ownerId, identity, title]);
    if (config !== connection || generation !== version || !allowed()) throw stale();
    // Share simultaneous lookups, including a picker opened while the
    // optional check on book open is still running.
    if (!lookups.has(key)) {
      const pending = discover(config, { query: title, book, signal: discovery.signal }).finally(() => {
        if (lookups.get(key) === pending) lookups.delete(key);
      });
      lookups.set(key, pending);
    }
    const { results, warnings } = await lookups.get(key);
    if (generation !== version || !allowed()) throw stale();
    const existing = new Map(Object.values(books).filter(b => b.recordingKey).map(b => [b.recordingKey, b.id]));
    const items = results.map(item => {
      const selection = crypto.randomBytes(24).toString('base64url');
      const key = editionKey(item);
      const recordingId = existing.get(key);
      if (!recordingId) {
        choices.set(selection, { ...item, ownerId, key, bookId, identity, expires: Date.now() + EXPIRY });
        while (choices.size > 128) choices.delete(choices.keys().next().value);
      }
      const { title, author, narrator, language, bytes, source, name, recommended } = item;
      return { title, author, narrator, language, bytes, source, name, recommended, fileCount: item.files.length,
        format: item.files[0].ext.toUpperCase(), ...(recordingId ? { recordingId } : { selection }) };
    });
    res.json({ results: items, warnings });
  }));

  app.post('/api/audiobooks/import', requireAdmin, handler(async (req, res) => {
    const config = await source();
    const version = generation;
    const ownerId = userIdFor(req);
    const { selection } = req.body || {};
    const choice = choices.get(selection);
    if (!choice || choice.ownerId !== ownerId || choice.expires <= Date.now()) throw stale();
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
