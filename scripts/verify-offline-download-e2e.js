#!/usr/bin/env node
// Downloads in a real browser against a server that misbehaves on purpose.
//   DOWNLOAD_BROWSER=chromium|webkit node scripts/verify-offline-download-e2e.js
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const playwright = require('playwright');

const root = path.resolve(__dirname, '..');
const browserName = process.env.DOWNLOAD_BROWSER || 'chromium';
const sha = body => `sha256-${crypto.createHash('sha256').update(body).digest('hex')}`;
const VARIANT = 'fixture:br48k';
// 48 kbit/s: 6,000 bytes are one second.
const bodyOf = (id, index) => Buffer.alloc(60_000, `${id}:${index};`);

(async () => {
  const books = new Map();
  const log = { audio: [], posts: [], statuses: [], deletes: [], opened: [], asked: [], manifests: [] };
  const book = (id, options = {}) => {
    books.set(id, { count: 3, state: 'ready', chapters: {}, audio: null, hasCover: false, ...options });
    return id;
  };
  const describe = (id, index) => {
    const state = books.get(id).chapters[index] || 'ready';
    if (state !== 'ready') return { index, state };
    const body = bodyOf(id, index);
    const hash = sha(body);
    return { index, state, artifactId: hash, contentHash: hash, etag: `"${hash}"`, variantKey: VARIANT,
      size: body.length, blockSize: 1024 * 1024, blockHashes: [hash] };
  };
  const describeAll = id => Array.from({ length: books.get(id).count }, (_, index) => describe(id, index));

  const app = express();
  app.use(express.json());
  app.get('/fixture', (_req, res) => res.type('html').send(`<!doctype html><html><body>
    <div id="offline-books-list"></div><div id="offline-banner" hidden></div><div id="success-toast"></div><span id="player-voice-name">Voice</span>
    <script type="module">
      import * as offline from '/js/features/offline.js';
      import * as api from '/js/api.js';
      window.offline = offline;
      window.api = api;
      window.place = {};
      await api.setCurrentUser({ id: 'fixture' });
      offline.initOffline({ getCurrentBook: () => null, getChapters: () => [], showAudioLoading() {}, hideAudioLoading() {},
        getListeningPlace: id => window.place[id] || null });
      await offline.prepareOfflineStorage();
      window.start = (id, count, extra = {}) => offline.prepareAndDownloadBookForOffline(
        { id, title: id, author: 'Fixture', ...extra },
        Array.from({ length: count }, (_, index) => ({ index, title: 'Chapter ' + (index + 1), estimatedDuration: 10, text: 'words' })),
        { showOverlay: false });
      window.entry = id => {
        const found = offline.offlineEntryForBook(id);
        return found && { ...found, saved: found.chapterEntries.map(Boolean), titleData: undefined, chapterEntries: undefined };
      };
      window.ready = true;
    </script></body></html>`));
  app.get('/api/offline/preparation/:id/manifest', async (req, res) => {
    log.manifests.push(req.params.id);
    // With manifestBody the answer is what was true when it was asked for.
    const early = books.get(req.params.id).manifestBody ? { state: books.get(req.params.id).state, chapters: describeAll(req.params.id) } : null;
    await books.get(req.params.id).manifestGate;
    books.get(req.params.id).onManifest?.();
    const { id } = req.params;
    const fixture = books.get(id);
    const chapters = early?.chapters || describeAll(id);
    const bytes = chapters.reduce((sum, item) => sum + (item.size || 0), 0);
    res.json({ schemaVersion: 1, bookId: id, state: early?.state || fixture.state, packageVariantKey: VARIANT, totalChapters: fixture.count,
      bytesPrepared: bytes, bytesTotal: fixture.state === 'ready' ? bytes : null, chapters });
  });
  app.all('/api/offline/preparation/:id', async (req, res) => {
    const { id } = req.params;
    if (req.method === 'GET') {
      log.statuses.push(id);
      const early = books.get(id).statusBody;
      await books.get(id).statusGate;
      if (early) return res.json(early);
    }
    if (req.method === 'DELETE') {
      log.deletes.push(id);
      await books.get(id).deleteGate;
    }
    if (req.method === 'POST') {
      log.posts.push({ id, ...req.body });
      await books.get(id).postGate;
      books.get(id).onPost?.();
      if (books.get(id).postFails) return res.status(500).json({ error: 'broken' });
    }
    const fixture = books.get(id);
    const ready = describeAll(id).filter(item => item.state !== 'pending' && item.state !== 'error').length;
    res.json({ bookId: id, state: fixture.state, readyChapters: ready, totalChapters: fixture.count, percent: 50,
      bytesPrepared: ready * 60_000, packageVariantKey: VARIANT, bitrateKbps: 48, revision: `${fixture.state}:${ready}` });
  });
  app.get('/api/offline/audio/:id/:index', async (req, res) => {
    const { id } = req.params;
    const index = Number(req.params.index);
    log.audio.push(`${id}/${index}`);
    const body = bodyOf(id, index);
    res.set({ 'Content-Type': 'audio/mpeg', 'Content-Length': String(body.length), ETag: `"${sha(body)}"`,
      'X-Xandrio-Content-SHA256': sha(body) });
    const custom = books.get(id).audio;
    if (custom && await custom({ index, res, body, tries: log.audio.filter(item => item === `${id}/${index}`).length })) return;
    res.end(body);
  });
  app.get('/api/chunks/:id/:index/chapter-audio-status', async (req, res) => {
    log.asked.push(req.params.id);
    await books.get(req.params.id).chapterGate;
    res.json({ ready: true, totalChunks: 1, readyChunks: 1, variantKey: VARIANT, url: `/api/offline/audio/${req.params.id}/${req.params.index}` });
  });
  app.get('/api/cover/:id', (req, res) => { if (books.get(req.params.id)?.cover) return res.type('image/png').end(Buffer.alloc(64, 1)); if (!books.get(req.params.id)?.silentCover) res.status(404).end(); });
  app.get('/api/book/:id', async (req, res) => {
    const { id } = req.params;
    log.opened.push(id);
    await books.get(id).bookGate;
    res.json({ book: { id, title: id, author: 'Fixture' }, chapters: Array.from({ length: books.get(id).count }, (_, index) =>
      ({ index, title: `Chapter ${index + 1}`, estimatedDuration: 10, text: 'words' })) });
  });
  app.use('/api', (_req, res) => res.json({ revision: 0, deletions: [] }));
  app.use(express.static(path.join(root, 'public')));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let browser = await playwright[browserName].launch();
  let failures = 0;
  let checks = 0;

  async function check(name, run) {
    // Playwright's WebKit stops loading pages after some 60 contexts.
    if (++checks % 20 === 0) {
      await browser.close();
      browser = await playwright[browserName].launch();
    }
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.clock.install();
      await page.goto(`http://127.0.0.1:${server.address().port}/fixture`);
      await page.waitForFunction(() => window.ready);
      await run(page);
      console.log(`PASS ${name}`);
    } catch (error) {
      failures += 1;
      console.error(`FAIL ${name}: ${error.message}`);
    } finally {
      await context.close();
    }
  }
  const requests = id => log.audio.filter(item => item.startsWith(`${id}/`));
  async function until(test, what) {
    const deadline = Date.now() + 5000;
    while (!await test()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const entry = (page, id) => page.evaluate(value => window.entry(value), id);

  await check('a chapter only the server knows is wordless does not block the book', async page => {
    const id = book('wordless', { chapters: { 1: 'empty' } });
    assert.equal(await page.evaluate(value => window.start(value, 3), id), true);
    assert.equal((await entry(page, id)).downloadedAt !== null, true);
  });

  await check('a missing cover does not block complete audio', async page => {
    const id = book('no-cover');
    assert.equal(await page.evaluate(value => window.start(value, 3, { hasCover: true }), id), true);
  });

  await check('chapters prepared before the server gave up are saved', async page => {
    const id = book('gave-up', { state: 'preparing', chapters: { 0: 'pending', 1: 'pending', 2: 'pending' } });
    await page.evaluate(value => window.start(value, 3), id);
    Object.assign(books.get(id), { state: 'error', chapters: { 1: 'error' } });
    await page.evaluate(() => window.offline.refreshOfflinePreparations());
    assert.deepEqual((await entry(page, id)).saved, [true, false, true]);
    const before = requests(id).length;
    await page.evaluate(() => window.offline.refreshOfflinePreparations());
    assert.equal(requests(id).length, before, 'nothing is fetched twice');
  });

  await check('saves from the listener chapter first and tells the server the place', async page => {
    const id = book('middle', { count: 5 });
    await page.evaluate(value => { window.place[value] = { chapterIndex: 3, timestamp: 4, speed: 1 }; return window.start(value, 5); }, id);
    assert.deepEqual(requests(id).slice(0, 2).sort(), ['middle/3', 'middle/4']);
    assert.equal(log.posts.find(item => item.id === id).startChapter, 3);
  });

  await check('a body that stops arriving is dropped and fetched again', async page => {
    const id = book('stalled', { count: 1, audio: ({ res, body, tries }) => {
      if (tries > 1) return false;
      res.write(body.subarray(0, 20_000));
      return true;
    } });
    await page.evaluate(value => { window.running = window.start(value, 1); }, id);
    await until(() => requests(id).length === 1, 'the first request');
    await new Promise(resolve => setTimeout(resolve, 200));
    await page.clock.runFor(40_000);
    await until(() => requests(id).length === 2, 'a second request');
    await page.clock.runFor(1000);
    assert.equal(await page.evaluate(() => window.running), true);
  });

  await check('a server that never answers is given up', async page => {
    const id = book('silent', { count: 1, audio: ({ tries }) => tries === 1 });
    await page.evaluate(value => { window.running = window.start(value, 1); }, id);
    await until(() => requests(id).length === 1, 'the first request');
    await page.clock.runFor(30_000);
    await until(() => requests(id).length === 2, 'a second request');
    await page.clock.runFor(1000);
    assert.equal(await page.evaluate(() => window.running), true);
  });

  await check('returning to the app restarts a transfer that froze while it was away', async page => {
    const id = book('frozen', { count: 1, audio: ({ res, body, tries }) => {
      if (tries > 1) return false;
      res.write(body.subarray(0, 20_000));
      return true;
    } });
    await page.evaluate(value => { window.running = window.start(value, 1); }, id);
    await until(() => requests(id).length === 1, 'the first request');
    await new Promise(resolve => setTimeout(resolve, 200));
    // A frozen page runs no timers: only the clock on the wall moves.
    await page.clock.setSystemTime(new Date(Date.now() + 10 * 60_000));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.clock.runFor(500);
    await until(() => requests(id).length === 2, 'a second request');
    await page.clock.runFor(1000);
    assert.equal(await page.evaluate(() => window.running), true);
  });

  await check('a full device stops once and says so', async page => {
    const id = book('full', { count: 3 });
    await page.evaluate(() => {
      const put = Cache.prototype.put;
      Cache.prototype.put = function (request, response) {
        return String(request.url || request).includes('/api/audio/')
          ? Promise.reject(new DOMException('full', 'QuotaExceededError')) : put.call(this, request, response);
      };
    });
    assert.equal(await page.evaluate(value => window.start(value, 3), id), false);
    await page.clock.runFor(20 * 60_000);
    assert.ok(requests(id).length <= 2, `${requests(id).length} requests`);
    const status = await page.evaluate(value => window.offline.offlineStatusForBook(value), id);
    assert.equal(status.kind, 'storage-full');
  });

  await check('a book that cannot fit is refused before any audio is fetched', async page => {
    const id = book('too-big', { count: 3 });
    await page.evaluate(() => { navigator.storage.estimate = async () => ({ quota: 1_000_000, usage: 950_000 }); });
    assert.equal(await page.evaluate(value => window.start(value, 3), id), false);
    assert.equal(requests(id).length, 0);
    const status = await page.evaluate(value => window.offline.offlineStatusForBook(value), id);
    assert.equal(status.kind, 'storage-full');
    assert.ok(status.storageNeededBytes > 100_000);
  });

  await check('saving goes on behind the lock screen while a book plays, and not otherwise', async page => {
    const id = book('locked', { state: 'preparing', chapters: { 0: 'pending', 1: 'pending', 2: 'pending' } });
    await page.evaluate(value => window.start(value, 3), id);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    books.get(id).chapters = { 1: 'pending', 2: 'pending' };
    await page.clock.runFor(60_000);
    assert.equal(requests(id).length, 0, 'a hidden silent page leaves the network alone');
    await page.evaluate(() => {
      const audio = document.createElement('audio');
      for (const [name, value] of Object.entries({ paused: false, ended: false, readyState: 4 })) {
        Object.defineProperty(audio, name, { get: () => value });
      }
      document.body.append(audio);
      audio.dispatchEvent(new Event('playing'));
    });
    for (let step = 0; step < 6 && requests(id).length === 0; step += 1) {
      await page.clock.runFor(10_000);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(requests(id), ['locked/0']);
  });

  for (const [how, act] of [
    ['cancelling', id => window.offline.cancelOfflinePreparation(id)],
    ['removing', id => window.offline.removeOfflineBook(id)],
    ['changing accounts', () => window.api.setCurrentUser({ id: 'other' })]
  ]) {
    await check(`${how} reaches a download that has not fetched audio yet`, async page => {
      const id = book(`early-${how.split(' ')[0]}`, { count: 2 });
      await page.evaluate(value => {
        const gate = new Promise(resolve => { window.release = resolve; });
        navigator.storage.estimate = async () => { window.held = true; await gate; return { quota: 1e10, usage: 0 }; };
        window.running = window.start(value, 2);
      }, id);
      await page.waitForFunction(() => window.held);
      await page.evaluate(([source, value]) => { window.acting = (0, eval)(`(${source})`)(value); }, [act.toString(), id]);
      await page.evaluate(() => { window.release(); });
      await page.evaluate(() => Promise.all([window.running, window.acting]));
      assert.equal(requests(id).length, 0);
      const found = await entry(page, id);
      assert.ok(!found || found.state !== 'ready', JSON.stringify(found));
      if (how !== 'cancelling') assert.equal(found, null);
    });
  }

  await check('a chapter that gets words after all is fetched before the book is Downloaded', async page => {
    let reads = 0;
    const id = book('worded', { count: 2, chapters: { 1: 'empty' }, state: 'preparing', onManifest: () => {
      reads += 1;
      if (reads > 1) Object.assign(books.get(id), { chapters: {}, state: 'ready' });
    } });
    await page.evaluate(value => window.start(value, 2), id);
    await page.evaluate(() => window.offline.refreshOfflinePreparations());
    assert.deepEqual((await entry(page, id)).saved, [true, true]);
  });

  await check('a chapter lost from the device ends Downloaded, and is fetched again while a book prepares', async page => {
    const evict = (id, index) => page.evaluate(async ([value, at]) => {
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) if (request.url.includes(`/${value}/${at}`)) await cache.delete(request);
      }
      await window.offline.auditOfflineManifest({ presenceOnly: true });
    }, [id, index]);
    const done = book('evicted', { count: 2 });
    await page.evaluate(value => window.start(value, 2), done);
    await evict(done, 1);
    assert.equal((await entry(page, done)).state, 'incomplete');
    const half = book('evicted-early', { count: 2, state: 'preparing', chapters: { 1: 'pending' } });
    await page.evaluate(value => window.start(value, 2), half);
    assert.equal(requests(half).length, 1);
    await evict(half, 0);
    await page.evaluate(() => window.offline.refreshOfflinePreparations());
    assert.deepEqual([(await entry(page, half)).saved, requests(half).length], [[true, false], 2]);
  });

  await check('a cover that never arrives does not hold a finished book', async page => {
    const id = book('silent-cover', { count: 1, silentCover: true });
    await page.evaluate(value => { window.running = window.start(value, 1, { hasCover: true }); }, id);
    await until(async () => (await entry(page, id))?.saved?.[0], 'the audio');
    await new Promise(resolve => setTimeout(resolve, 100));
    await page.clock.runFor(25_000);
    assert.equal(await page.evaluate(() => window.running), true);
  });

  await check('a status answer from before a cancel does not start the book again, and a silent one does not end the checks', async page => {
    let answer;
    const id = book('late-status', { count: 2, state: 'preparing', chapters: { 0: 'pending', 1: 'pending' } });
    await page.evaluate(value => window.start(value, 2), id);
    books.get(id).statusGate = new Promise(resolve => { answer = resolve; });
    await page.evaluate(() => { window.asking = window.offline.refreshOfflinePreparations(); });
    await page.clock.runFor(25_000);
    await page.evaluate(() => window.asking);
    await page.evaluate(() => { window.asking = window.offline.refreshOfflinePreparations(); });
    await page.evaluate(value => window.offline.cancelOfflinePreparation(value), id);
    answer();
    await page.evaluate(() => window.asking);
    assert.equal(await entry(page, id), null);
  });

  await check('chapters prepared while another book was saving are fetched afterwards', async page => {
    let finish;
    const busy = book('busy', { count: 1, audio: async ({ tries }) => { if (tries === 1) await new Promise(resolve => { finish = resolve; }); return false; } });
    const late = book('late', { count: 2, state: 'preparing', chapters: { 0: 'pending', 1: 'pending' } });
    await page.evaluate(value => window.start(value, 2), late);
    await page.evaluate(value => { window.running = window.start(value, 1); }, busy);
    await until(() => finish, 'the busy transfer');
    Object.assign(books.get(late), { state: 'error', chapters: { 1: 'error' } });
    await page.evaluate(() => window.offline.refreshOfflinePreparations());
    assert.equal(requests(late).length, 0);
    finish();
    await page.evaluate(() => window.running);
    for (let step = 0; step < 4 && requests(late).length === 0; step += 1) {
      await page.clock.runFor(16_000);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(requests(late), ['late/0']);
  });

  await check('removing waits for a write in progress, also while a stream has priority', async page => {
    const id = book('streaming', { count: 3 });
    await page.evaluate(value => {
      const audio = document.createElement('audio');
      for (const [name, given] of Object.entries({ paused: false, ended: false, readyState: 4, currentSrc: '/stream' })) {
        Object.defineProperty(audio, name, { get: () => given });
      }
      document.body.append(audio);
      const put = Cache.prototype.put;
      const gate = new Promise(resolve => { window.release = resolve; });
      Cache.prototype.put = async function (request, response) {
        if (String(request.url || request).includes('/api/audio/')) { window.writing = true; await gate; }
        return put.call(this, request, response);
      };
      window.running = window.start(value, 3);
    }, id);
    await page.waitForFunction(() => window.writing);
    await page.evaluate(value => { window.removing = window.offline.removeOfflineBook(value); }, id);
    await page.clock.runFor(3000);
    await page.evaluate(() => { window.release(); });
    await page.evaluate(() => Promise.all([window.running, window.removing]));
    await new Promise(resolve => setTimeout(resolve, 200));
    const left = await page.evaluate(async value => {
      let count = 0;
      for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) if (request.url.includes(`/${value}/`)) count += 1;
      return count;
    }, id);
    assert.equal(left, 0);
  });

  // Two pages of one account, or one page, over the same storage.
  const holdDeletes = (page, id) => page.evaluate(value => {
    const remove = Cache.prototype.delete;
    const gate = new Promise(resolve => { window.release = resolve; });
    Cache.prototype.delete = async function (request, options) {
      if (String(request.url || request).includes('/api/audio/')) { window.deleting = true; await gate; }
      return remove.call(this, request, options);
    };
    window.removing = window.offline.removeOfflineBook(value);
  }, id);
  const cached = (page, id) => page.evaluate(async value => {
    const found = [];
    for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) {
      const match = new URL(request.url).pathname.match(new RegExp(`/api/audio/${value}/(\\d+)`));
      if (match) found.push(Number(match[1]));
    }
    return found.sort();
  }, id);
  const openAnother = async page => {
    const other = await page.context().newPage();
    await other.goto(`http://127.0.0.1:${server.address().port}/fixture`);
    await other.waitForFunction(() => window.ready);
    return other;
  };

  await check('a download asked for while its old copy is being deleted keeps every chapter', async page => {
    const id = book('replaced', { count: 3 });
    await page.evaluate(value => window.start(value, 3), id);
    await holdDeletes(page, id);
    await page.waitForFunction(() => window.deleting);
    await page.evaluate(value => { window.running = window.start(value, 3); }, id);
    await new Promise(resolve => setTimeout(resolve, 300));
    await page.evaluate(() => { window.release(); });
    await page.evaluate(() => Promise.all([window.removing, window.running]));
    assert.deepEqual(await cached(page, id), [0, 1, 2]);
    assert.equal(await page.evaluate(value => window.offline.offlineStatusForBook(value).savedChapters, id), 3);
  });

  for (const how of ['kept', 'cancelled']) {
    await check(`a partial book removed and asked for again, then ${how}, claims only what is saved`, async page => {
      const id = book(`partial-${how}`, { count: 3, state: 'preparing', chapters: { 2: 'pending' } });
      await page.evaluate(value => window.start(value, 3), id);
      assert.deepEqual(await cached(page, id), [0, 1]);
      await holdDeletes(page, id);
      await page.waitForFunction(() => window.deleting);
      await page.evaluate(value => { window.running = window.start(value, 3); }, id);
      await new Promise(resolve => setTimeout(resolve, 300));
      if (how === 'cancelled') await page.evaluate(value => { window.cancelling = window.offline.cancelOfflinePreparation(value); }, id);
      await page.evaluate(() => { window.release(); });
      await page.evaluate(() => Promise.all([window.removing, window.running, window.cancelling]));
      const expected = how === 'kept' ? [0, 1] : [];
      assert.deepEqual(await cached(page, id), expected);
      assert.deepEqual(((await entry(page, id))?.saved || []).filter(Boolean).length, expected.length);
    });
  }

  await check('a book removed in one tab and asked for in another is complete there', async page => {
    const id = book('two-tabs', { count: 3, state: 'preparing', chapters: { 2: 'pending' } });
    await page.evaluate(value => window.start(value, 3), id);
    const other = await openAnother(page);
    await holdDeletes(page, id);
    await page.waitForFunction(() => window.deleting);
    books.get(id).state = 'ready';
    books.get(id).chapters = {};
    await other.evaluate(value => { window.running = window.start(value, 3); }, id);
    await new Promise(resolve => setTimeout(resolve, 300));
    await page.evaluate(() => { window.release(); });
    await page.evaluate(() => window.removing);
    assert.equal(await other.evaluate(() => window.running), true);
    assert.deepEqual(await cached(other, id), [0, 1, 2]);
    assert.deepEqual((await entry(page, id)).saved, [true, true, true]);
  });

  await check('a book removed in one tab while another saves it stays removed', async page => {
    let go;
    const gate = new Promise(resolve => { go = resolve; });
    const id = book('elsewhere', { count: 4, audio: async ({ index }) => { if (index === 2) await gate; } });
    const other = await openAnother(page);
    await other.evaluate(value => { window.running = window.start(value, 4); }, id);
    await until(() => requests(id).includes(`${id}/2`), 'the third chapter');
    await page.evaluate(value => { window.removing = window.offline.removeOfflineBook(value); }, id);
    go();
    await page.evaluate(() => window.removing);
    assert.equal(await other.evaluate(() => window.running), false);
    assert.deepEqual(await cached(page, id), []);
    assert.equal(await entry(page, id), null);
  });

  await check('leaving an account during a look at the saved audio changes nothing for the next account', async page => {
    const id = book('shared', { count: 3, state: 'preparing', chapters: { 2: 'pending' } });
    await page.evaluate(() => window.api.setCurrentUser({ id: 'other' }));
    await page.evaluate(value => window.start(value, 3), id);
    await page.evaluate(() => window.api.setCurrentUser({ id: 'fixture' }));
    await page.evaluate(value => window.start(value, 3), id);
    await page.evaluate(value => {
      const match = Cache.prototype.match;
      const gate = new Promise(resolve => { window.release = resolve; });
      Cache.prototype.match = async function (request, options) {
        if (String(request.url || request).includes('/api/audio/')) { window.looking = true; await gate; }
        return match.call(this, request, options);
      };
      window.running = window.start(value, 3);
    }, id);
    await page.waitForFunction(() => window.looking);
    await page.evaluate(() => window.api.setCurrentUser({ id: 'other' }));
    await page.evaluate(() => { window.release(); });
    await page.evaluate(() => window.running);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual((await entry(page, id)).saved, [true, true, false]);
  });

  await check('a book removed in one tab while another still measures the free space stays removed', async page => {
    const id = book('measured', { count: 3 });
    const other = await openAnother(page);
    await other.evaluate(value => {
      const { estimate } = StorageManager.prototype;
      const gate = new Promise(resolve => { window.release = resolve; });
      navigator.storage.estimate = async () => { window.measuring = true; await gate; return estimate.call(navigator.storage); };
      window.running = window.start(value, 3);
    }, id);
    await other.waitForFunction(() => window.measuring);
    await page.evaluate(value => { window.removing = window.offline.removeOfflineBook(value); }, id);
    await other.evaluate(() => { window.release(); });
    await page.evaluate(() => window.removing);
    assert.equal(await other.evaluate(() => window.running), false);
    assert.equal(await entry(page, id), null);
    assert.deepEqual(await cached(page, id), []);
  });

  await check('saving a few chapters ahead leaves a book alone that another tab has downloaded', async page => {
    const id = book('ahead', { count: 5 });
    const ahead = (where, chapter) => where.evaluate(([value, index]) => window.offline.ensureRollingOfflineWindow(
      { id: value, title: value, author: 'Fixture' },
      Array.from({ length: 5 }, (_, item) => ({ index: item, title: `Chapter ${item + 1}`, estimatedDuration: 10, text: 'words' })),
      index, { enabled: true }), [id, chapter]);
    await ahead(page, 3);
    assert.deepEqual(await cached(page, id), [2, 3, 4]);
    let go;
    books.get(id).chapterGate = new Promise(resolve => { go = resolve; });
    const asked = log.asked.filter(item => item === id).length;
    const moving = ahead(page, 4);
    await until(() => log.asked.filter(item => item === id).length > asked, 'the chapter status');
    const other = await openAnother(page);
    assert.equal(await other.evaluate(value => window.start(value, 5), id), true);
    go();
    await moving;
    assert.deepEqual(await cached(page, id), [0, 1, 2, 3, 4]);
    const found = await entry(page, id);
    assert.deepEqual([found.mode, found.saved], ['full', [true, true, true, true, true]]);
  });

  await check('a removal that waited too long does not take a newer download with it', async page => {
    const id = book('patient', { count: 3 });
    await page.evaluate(value => window.start(value, 3), id);
    const other = await openAnother(page);
    await holdDeletes(page, id);
    await page.waitForFunction(() => window.deleting);
    await holdDeletes(other, id);
    await other.clock.runFor(121_000);
    const third = await openAnother(page);
    await third.evaluate(value => { window.running = window.start(value, 3); }, id);
    await new Promise(resolve => setTimeout(resolve, 300));
    await page.evaluate(() => { window.release(); });
    await page.evaluate(() => window.removing);
    await new Promise(resolve => setTimeout(resolve, 1000));
    await other.evaluate(() => { window.release(); });
    await other.evaluate(() => window.removing);
    assert.equal(await third.evaluate(() => window.running), true);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual(await cached(third, id), [0, 1, 2]);
    assert.deepEqual((await entry(third, id)).saved, [true, true, true]);
  });

  // The server had not seen the request when it said so.
  const notRequested = (id, count) => ({ bookId: id, state: 'not-requested', readyChapters: 0, totalChapters: count, percent: 0 });
  const aheadOf = (page, id, count, chapter) => page.evaluate(([value, total, index]) => window.offline.ensureRollingOfflineWindow(
    { id: value, title: value, author: 'Fixture' },
    Array.from({ length: total }, (_, item) => ({ index: item, title: `Chapter ${item + 1}`, estimatedDuration: 10, text: 'words' })),
    index, { enabled: true }), [id, count, chapter]);
  const waitOn = async page => {
    for (let step = 0; step < 5; step += 1) {
      await page.clock.runFor(16_000);
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  };
  for (const start of ['a first download', 'a book with a few chapters ahead']) for (const first of ['the old answer', 'the request']) {
    await check(`${start} survives an answer from before it was asked for, when ${first} arrives first`, async page => {
      let goPost;
      let goStatus;
      const id = book(`provisional-${start.length}-${first.length}`, { count: 6 });
      if (start !== 'a first download') await aheadOf(page, id, 6, 1);
      Object.assign(books.get(id), { statusBody: notRequested(id, 6), postGate: new Promise(resolve => { goPost = resolve; }),
        statusGate: new Promise(resolve => { goStatus = resolve; }) });
      await page.evaluate(value => { window.running = window.start(value, 6); }, id);
      await until(() => log.posts.some(item => item.id === id), 'the request');
      await page.evaluate(() => { window.refreshing = window.offline.refreshOfflinePreparations(); });
      await until(() => log.statuses.includes(id), 'the status question');
      books.get(id).statusBody = null;
      if (first === 'the old answer') {
        goStatus();
        await page.evaluate(() => window.refreshing);
        assert.notEqual((await entry(page, id))?.state ?? 'incomplete', 'incomplete');
        goPost();
      } else {
        let goManifest;
        books.get(id).manifestGate = new Promise(resolve => { goManifest = resolve; });
        goPost();
        await until(() => log.manifests.includes(id), 'the manifest question');
        goStatus();
        await new Promise(resolve => setTimeout(resolve, 200));
        goManifest();
      }
      await page.evaluate(() => window.running);
      await waitOn(page);
      assert.deepEqual(await cached(page, id), [0, 1, 2, 3, 4, 5]);
    });
  }

  await check('an automatic pass does not judge a book whose request is on its way', async page => {
    let goPost;
    const id = book('unanswered', { count: 3, state: 'not-requested', chapters: { 0: 'pending', 1: 'pending', 2: 'pending' },
      postGate: new Promise(resolve => { goPost = resolve; }) });
    await page.evaluate(value => { window.running = window.start(value, 3); }, id);
    await until(() => log.posts.some(item => item.id === id), 'the request');
    await page.evaluate(() => window.offline.resumeInterruptedOfflineDownloads());
    Object.assign(books.get(id), { state: 'ready', chapters: {} });
    goPost();
    await page.evaluate(() => window.running);
    await waitOn(page);
    assert.deepEqual(await cached(page, id), [0, 1, 2]);
  });

  await check('a book cancelled in one tab and asked for there again is finished', async page => {
    let go;
    const gate = new Promise(resolve => { go = resolve; });
    const id = book('again', { count: 6, audio: async ({ index, tries }) => { if (index > 0 && tries === 1) await gate; } });
    const other = await openAnother(page);
    await other.evaluate(value => { window.running = window.start(value, 6); }, id);
    await until(() => requests(id).includes(`${id}/2`), 'the third chapter');
    await page.evaluate(value => {
      const { book: title, chapters } = window.offline.offlineEntryForBook(value).titleData;
      window.running = window.offline.cancelOfflinePreparation(value)
        .then(() => window.offline.downloadBookForOffline(title, chapters, { confirmForeground: false }));
    }, id);
    await waitOn(page);
    go();
    await waitOn(page);
    assert.deepEqual(await cached(page, id), [0, 1, 2, 3, 4, 5]);
    assert.ok((await entry(page, id)).saved.every(Boolean));
  });

  await check('a book asked for while another tab saves a different one follows it', async page => {
    let go;
    const gate = new Promise(resolve => { go = resolve; });
    const busy = book('busy-tab', { count: 2, audio: async () => { await gate; } });
    const id = book('follows', { count: 3 });
    const other = await openAnother(page);
    await other.evaluate(value => { window.running = window.start(value, 2); }, busy);
    await until(() => requests(busy).length > 0, 'the other book');
    await page.evaluate(value => { window.running = window.start(value, 3); }, id);
    await waitOn(page);
    assert.deepEqual(await cached(page, id), []);
    go();
    await other.evaluate(() => window.running);
    await waitOn(page);
    await waitOn(page);
    assert.deepEqual(await cached(page, id), [0, 1, 2]);
  });

  await check('the rest of a cancelled book follows the book another tab is saving', async page => {
    let go;
    const gate = new Promise(resolve => { go = resolve; });
    const id = book('rest', { count: 3, state: 'preparing', chapters: { 1: 'pending', 2: 'pending' } });
    await page.evaluate(value => window.start(value, 3), id);
    await page.evaluate(value => window.offline.cancelOfflinePreparation(value), id);
    books.get(id).state = 'not-requested';
    books.get(id).onPost = () => Object.assign(books.get(id), { state: 'ready', chapters: {} });
    const busy = book('busy-again', { count: 2, audio: async () => { await gate; } });
    const other = await openAnother(page);
    await other.evaluate(value => { window.running = window.start(value, 2); }, busy);
    await until(() => requests(busy).length > 0, 'the other book');
    await page.evaluate(value => {
      const { book: title, chapters } = window.offline.offlineEntryForBook(value).titleData;
      window.running = window.offline.downloadBookForOffline(title, chapters, { confirmForeground: false });
    }, id);
    await waitOn(page);
    go();
    await other.evaluate(() => window.running);
    await waitOn(page);
    await waitOn(page);
    assert.deepEqual(await cached(page, id), [0, 1, 2]);
  });

  await check('an error from before a new request does not stop the book', async page => {
    let goManifest;
    const id = book('old-error', { count: 3, state: 'error', chapters: { 1: 'error', 2: 'error' } });
    await page.evaluate(value => window.start(value, 3), id);
    books.get(id).manifestBody = true;
    books.get(id).manifestGate = new Promise(resolve => { goManifest = resolve; });
    const asked = log.manifests.filter(item => item === id).length;
    await page.evaluate(value => {
      const { book: title, chapters } = window.offline.offlineEntryForBook(value).titleData;
      window.passing = window.offline.downloadBookForOffline(title, chapters, { confirmForeground: false, requireIntent: true });
    }, id);
    await until(() => log.manifests.filter(item => item === id).length > asked, 'the automatic pass');
    books.get(id).state = 'preparing';
    books.get(id).chapters = { 1: 'pending', 2: 'pending' };
    await page.evaluate(value => { window.running = window.start(value, 3); }, id);
    await until(() => log.posts.filter(item => item.id === id).length === 2, 'the new request');
    await new Promise(resolve => setTimeout(resolve, 200));
    books.get(id).manifestBody = false;
    goManifest();
    await page.evaluate(() => Promise.all([window.passing, window.running]));
    Object.assign(books.get(id), { state: 'ready', chapters: {} });
    await waitOn(page);
    assert.deepEqual(await cached(page, id), [0, 1, 2]);
  });

  for (const how of ['the server fails', 'the device cannot write']) {
    await check(`a tap in the library says so when ${how}`, async page => {
      const id = book(`says-${how.replaceAll(' ', '-')}`, { count: 2, postFails: how === 'the server fails' });
      await page.evaluate(async ([value, full]) => {
        const library = await import('/js/views/library.js');
        window.said = '';
        new MutationObserver(() => { window.said += document.getElementById('success-toast').textContent; }).observe(document.body, { childList: true, subtree: true, characterData: true });
        if (full) {
          const set = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, text) {
            if (text.includes(value)) throw new DOMException('full', 'QuotaExceededError');
            return set.call(this, key, text);
          };
        }
        await library.runBookDownloadAction(value, 'start');
      }, [id, how !== 'the server fails']);
      await page.waitForFunction(() => window.said.includes('Could not start download'), null, { timeout: 3000 });
    });
  }

  await check('reopening after a request that was never answered goes on at once', async page => {
    const id = book('closed', { count: 3, postGate: new Promise(() => {}) });
    await page.evaluate(value => { window.start(value, 3); }, id);
    await until(() => log.posts.some(item => item.id === id), 'the request');
    const reopened = await openAnother(page);
    await page.close();
    await reopened.evaluate(() => window.offline.refreshOfflinePreparations());
    await until(async () => (await cached(reopened, id)).length === 3, 'all chapters');
  });

  await check('a cancel in one tab stops the download in another', async page => {
    let go;
    const gate = new Promise(resolve => { go = resolve; });
    const id = book('cancelled-elsewhere', { count: 7, audio: async ({ index }) => { if (index > 1) await gate; } });
    const other = await openAnother(page);
    await other.evaluate(value => { window.running = window.start(value, 7); }, id);
    await until(() => requests(id).includes(`${id}/3`), 'the third and fourth chapter');
    assert.equal(await page.evaluate(value => window.offline.cancelOfflinePreparation(value), id), true);
    go();
    assert.equal(await other.evaluate(() => window.running), false);
    await waitOn(other);
    assert.ok(requests(id).length <= 4, `${requests(id).length} requests`);
    const found = await entry(page, id);
    assert.ok(!found || (found.state === 'incomplete' && found.autoResume === false), JSON.stringify(found));
  });

  await check('a book removed in one tab while another looks at its saved audio stays removed', async page => {
    const id = book('looked-at', { count: 4, state: 'preparing', chapters: { 3: 'pending' } });
    await page.evaluate(value => window.start(value, 4), id);
    const other = await openAnother(page);
    await other.evaluate(value => {
      const match = Cache.prototype.match;
      const gate = new Promise(resolve => { window.release = resolve; });
      Cache.prototype.match = async function (request, options) {
        if (String(request.url || request).includes('/api/audio/')) { window.looking = true; await gate; }
        return match.call(this, request, options);
      };
      window.running = window.start(value, 4);
    }, id);
    await other.waitForFunction(() => window.looking);
    await page.evaluate(value => { window.removing = window.offline.removeOfflineBook(value); }, id);
    await new Promise(resolve => setTimeout(resolve, 300));
    await other.evaluate(() => { window.release(); });
    await page.evaluate(() => window.removing);
    await other.evaluate(() => window.running);
    assert.equal(await entry(page, id), null);
    assert.deepEqual(await cached(page, id), []);
  });

  await check('a download asked for while chapters ahead are being saved still finishes', async page => {
    let goAudio;
    let goPost;
    const id = book('overtaken', { count: 6 });
    const ahead = index => page.evaluate(([value, chapter]) => window.offline.ensureRollingOfflineWindow(
      { id: value, title: value, author: 'Fixture' },
      Array.from({ length: 6 }, (_, item) => ({ index: item, title: `Chapter ${item + 1}`, estimatedDuration: 10, text: 'words' })),
      chapter, { enabled: true }), [id, index]);
    await ahead(1);
    const audioGate = new Promise(resolve => { goAudio = resolve; });
    books.get(id).audio = async ({ index, tries }) => { if (index === 4 && tries === 1) await audioGate; };
    books.get(id).postGate = new Promise(resolve => { goPost = resolve; });
    const moving = ahead(2).catch(() => {});
    await until(() => requests(id).includes(`${id}/4`), 'the next chapter');
    await page.evaluate(value => { window.running = window.start(value, 6); }, id);
    await until(() => log.posts.some(item => item.id === id), 'the request');
    goAudio();
    await moving;
    goPost();
    await page.evaluate(() => window.running);
    assert.deepEqual(await cached(page, id), [0, 1, 2, 3, 4, 5]);
    const found = await entry(page, id);
    assert.deepEqual([found.mode, found.saved.every(Boolean)], ['full', true]);
  });

  await check('a device without room for the record stops too', async page => {
    const id = book('no-record', { count: 3 });
    await page.evaluate(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (value.includes('"blockHashes"') || value.includes('"problem"')) throw new DOMException('full', 'QuotaExceededError');
        return set.call(this, key, value);
      };
    });
    assert.equal(await page.evaluate(value => window.start(value, 3), id), false);
    const before = requests(id).length;
    for (let step = 0; step < 3; step += 1) await page.evaluate(() => window.offline.resumeInterruptedOfflineDownloads());
    await page.clock.runFor(10 * 60_000);
    assert.equal(requests(id).length, before);
    assert.equal(await page.evaluate(value => window.offline.offlineStatusForBook(value).kind, id), 'storage-full');
  });

  await check('a browser that answers nothing about storage or the screen does not hold a download or an account change', async page => {
    const id = book('mute', { count: 2 });
    await page.evaluate(value => {
      let asked = 0;
      navigator.storage.estimate = () => ++asked === 1 ? Promise.resolve({ quota: 1e10, usage: 1 }) : new Promise(() => {});
      navigator.storage.persist = () => new Promise(() => {});
      navigator.storage.persisted = () => new Promise(() => {});
      Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: () => { window.asked = true; return new Promise(() => {}); } } });
      window.running = window.start(value, 2);
    }, id);
    await page.waitForFunction(() => window.asked);
    await page.evaluate(() => { window.api.setCurrentUser({ id: 'other' }); });
    await until(() => page.evaluate(() => window.api.getCurrentUserId() === 'other'), 'the other account');
    assert.equal(await page.evaluate(() => window.running), false);
    assert.equal(requests(id).length, 0);
    await page.evaluate(value => { window.running = window.start(value, 2); }, id);
    for (let step = 0; step < 6; step += 1) {
      await page.clock.runFor(4000);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(await page.evaluate(() => window.running), true);
  });

  for (const how of ['another account', 'another account and back', 'a cancel', 'nothing else']) {
    await check(`a tap in the library whose book loads slowly, then ${how}`, async page => {
      const id = book(`tap-${how.replaceAll(' ', '-')}`, { count: 3 });
      let load;
      books.get(id).bookGate = new Promise(resolve => { load = resolve; });
      await page.evaluate(async value => {
        const library = await import('/js/views/library.js');
        window.running = library.runBookDownloadAction(value, 'start');
      }, id);
      await until(() => log.opened.includes(id), 'the book');
      if (how === 'another account and back') {
        await page.evaluate(async () => { await window.api.setCurrentUser({ id: 'other' }); await window.api.setCurrentUser({ id: 'fixture' }); });
      }
      if (how === 'another account') await page.evaluate(() => window.api.setCurrentUser({ id: 'other' }));
      if (how === 'a cancel') await page.evaluate(value => window.offline.cancelOfflinePreparation(value), id);
      load();
      await page.evaluate(() => window.running);
      assert.equal(requests(id).length, how === 'nothing else' ? 3 : 0);
      assert.equal(Boolean(await entry(page, id)), how === 'nothing else');
    });
  }

  await check('a book that never loads after the tap can be cancelled, and is given up', async page => {
    const id = book('never-loads', { count: 2, bookGate: new Promise(() => {}) });
    const action = () => page.evaluate(async value => (await import('/js/views/library.js')).bookDownloadAction(value).action, id);
    const tap = () => page.evaluate(async value => {
      const library = await import('/js/views/library.js');
      window.ended = false;
      void library.runBookDownloadAction(value, 'start').then(() => { window.ended = true; });
    }, id);
    await tap();
    await until(() => log.opened.includes(id), 'the book');
    assert.equal(await action(), 'cancel');
    await page.evaluate(async value => (await import('/js/views/library.js')).runBookDownloadAction(value, 'cancel'), id);
    assert.equal(await action(), 'start');
    await tap();
    assert.equal(await action(), 'cancel');
    await page.clock.runFor(21_000);
    await page.waitForFunction(() => window.ended);
    assert.equal(await action(), 'start');
    assert.equal(requests(id).length, 0);
  });

  await check('a cancel right after the tap keeps the download from starting', async page => {
    const id = book('at-once', { count: 3 });
    await page.evaluate(async value => {
      const running = window.start(value, 3);
      await window.offline.cancelOfflinePreparation(value);
      await running;
    }, id);
    assert.equal(requests(id).length, 0);
    assert.equal(await entry(page, id), null);
  });

  await check('a check of the saved audio does not bring back a removed book', async page => {
    const id = book('audited', { count: 2, state: 'preparing', chapters: { 1: 'pending' } });
    await page.evaluate(value => window.start(value, 2), id);
    await page.evaluate(async value => {
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) if (request.url.includes(`/${value}/`)) await cache.delete(request);
      }
      const match = Cache.prototype.match;
      const gate = new Promise(resolve => { window.release = resolve; });
      Cache.prototype.match = async function (...args) { window.reading = true; await gate; return match.apply(this, args); };
      window.auditing = window.offline.auditOfflineManifest();
    }, id);
    await page.waitForFunction(() => window.reading);
    await page.evaluate(value => window.offline.removeOfflineBook(value), id);
    await page.evaluate(() => { window.release(); return window.auditing; });
    assert.equal(await entry(page, id), null);
  });

  await check('a device that can write nothing down still stops, for a shortfall and for a cancel', async page => {
    const refuse = () => page.evaluate(() => {
      window.setItem ||= Storage.prototype.setItem;
      Storage.prototype.setItem = function () { throw new DOMException('full', 'QuotaExceededError'); };
    });
    const short = book('short', { count: 3, state: 'preparing', chapters: { 0: 'pending', 1: 'pending', 2: 'pending' } });
    await page.evaluate(value => window.start(value, 3), short);
    Object.assign(books.get(short), { state: 'ready', chapters: {} });
    await page.evaluate(() => { window.estimates = 0; navigator.storage.estimate = async () => { window.estimates += 1; return { quota: 1_000_000, usage: 950_000 }; }; });
    await page.evaluate(() => window.offline.refreshOfflinePreparations().catch(() => {}));
    await page.evaluate(value => window.offline.changeDownloadIntent(value), short);
    await refuse();
    for (let step = 0; step < 5; step += 1) await page.evaluate(() => window.offline.resumeInterruptedOfflineDownloads());
    assert.ok(await page.evaluate(() => window.estimates) <= 2, 'it asks again and again');
    assert.equal(await page.evaluate(value => window.offline.offlineStatusForBook(value).kind, short), 'storage-full');

    await page.evaluate(() => { Storage.prototype.setItem = window.setItem; navigator.storage.estimate = async () => ({ quota: 1e10, usage: 1 }); });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const id = book('cancel-full', { count: 3, audio: async () => { await gate; return false; } });
    await page.evaluate(value => { window.running = window.start(value, 3); }, id);
    await until(() => requests(id).length === 2, 'the first chapters');
    await refuse();
    await page.evaluate(value => window.offline.cancelOfflinePreparation(value), id);
    release();
    await page.evaluate(() => window.running);
    for (let step = 0; step < 3; step += 1) await page.evaluate(() => window.offline.resumeInterruptedOfflineDownloads());
    assert.equal(requests(id).length, 2);
    assert.ok(log.deletes.includes(id));
  });

  await check('a status asked for during a cancel, or before a full device, changes nothing', async page => {
    const id = book('during', { count: 2, state: 'preparing', chapters: { 0: 'pending', 1: 'pending' } });
    await page.evaluate(value => window.start(value, 2), id);
    let finish;
    books.get(id).deleteGate = new Promise(resolve => { finish = resolve; });
    await page.evaluate(value => { window.cancelling = window.offline.cancelOfflinePreparation(value); }, id);
    await until(() => log.deletes.includes(id), 'the cancel');
    Object.assign(books.get(id), { state: 'ready', chapters: {} });
    await page.evaluate(value => window.offline.refreshOfflinePreparation(value), id);
    finish();
    await page.evaluate(() => window.cancelling);
    assert.equal(await entry(page, id), null);

    const full = book('late-full', { count: 2, state: 'preparing', chapters: { 0: 'pending', 1: 'pending' } });
    await page.evaluate(value => window.start(value, 2), full);
    let answer;
    books.get(full).statusGate = new Promise(resolve => { answer = resolve; });
    const before = log.statuses.length;
    await page.evaluate(value => { window.asking = window.offline.refreshOfflinePreparation(value); }, full);
    await until(() => log.statuses.length > before, 'the question');
    Object.assign(books.get(full), { state: 'ready', chapters: {} });
    await page.evaluate(() => { navigator.storage.estimate = async () => ({ quota: 1_000_000, usage: 950_000 }); });
    // Something is prepared for the pass to look at.
    await page.evaluate(value => {
      const key = Object.keys(localStorage).find(name => name.startsWith('xandrio_offline_books:') && localStorage[name].includes(value));
      const manifest = JSON.parse(localStorage[key]);
      manifest[value].serverRevision = 'newer';
      localStorage.setItem(key, JSON.stringify(manifest));
    }, full);
    await page.evaluate(() => window.offline.resumeInterruptedOfflineDownloads());
    assert.equal(await page.evaluate(value => window.offline.offlineStatusForBook(value).kind, full), 'storage-full');
    answer();
    await page.evaluate(() => window.asking);
    assert.equal(await page.evaluate(value => window.offline.offlineStatusForBook(value).kind, full), 'storage-full');
  });

  await check('a cancel the server never answers ends the download here', async page => {
    const id = book('deaf', { count: 2, state: 'preparing', chapters: { 1: 'pending' } });
    await page.evaluate(value => window.start(value, 2), id);
    books.get(id).deleteGate = new Promise(() => {});
    await page.evaluate(value => { window.cancelling = window.offline.cancelOfflinePreparation(value).catch(() => {}); }, id);
    await until(() => log.deletes.includes(id), 'the cancel');
    await page.clock.runFor(65_000);
    await page.evaluate(() => window.cancelling);
    const found = await entry(page, id);
    assert.deepEqual([found.state, found.autoResume, found.saved], ['incomplete', false, [true, false]]);
  });

  await check('a cover still being written does not outlive its book', async page => {
    const id = book('late-cover', { count: 1, cover: true });
    await page.evaluate(value => {
      const put = Cache.prototype.put;
      const gate = new Promise(resolve => { window.release = resolve; });
      Cache.prototype.put = async function (request, response) {
        if (String(request.url || request).includes('/api/cover/')) { window.writing = true; await gate; }
        return put.call(this, request, response);
      };
      window.running = window.start(value, 1, { hasCover: true });
    }, id);
    await page.waitForFunction(() => window.writing);
    await page.evaluate(value => { window.removing = window.offline.removeOfflineBook(value); }, id);
    await page.clock.runFor(25_000);
    await page.evaluate(() => { window.release(); return Promise.all([window.running, window.removing]); });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(await page.evaluate(async value => {
      for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) if (request.url.includes(value)) return true;
      return false;
    }, id), false);
  });

  await check('asking for the rest tells the server where the listener is now', async page => {
    const id = book('moved', { count: 5, state: 'preparing', chapters: { 1: 'pending', 2: 'pending', 3: 'pending', 4: 'pending' } });
    await page.evaluate(value => window.start(value, 5), id);
    await page.evaluate(value => {
      window.place[value] = { chapterIndex: 3, timestamp: 0, speed: 1 };
      const { book: title, chapters } = window.offline.offlineEntryForBook(value).titleData;
      return window.offline.downloadBookForOffline(title, chapters, { confirmForeground: false });
    }, id);
    assert.equal(log.posts.filter(item => item.id === id).at(-1).startChapter, 3);
  });

  await check('says how much can be heard offline from here', async page => {
    const id = book('coverage', { count: 5, state: 'error', chapters: { 3: 'error' } });
    await page.evaluate(value => { window.place[value] = { chapterIndex: 1, timestamp: 4, speed: 2 }; return window.start(value, 5); }, id);
    // Chapters 2 and 3 are saved, 10 s each: 16 s left of them, at double speed.
    let status = await page.evaluate(value => window.offline.offlineStatusForBook(value), id);
    assert.equal(Math.round(status.offlineSeconds), 8);
    assert.equal(status.currentSaved, true);
    status = await page.evaluate(value => { window.place[value].chapterIndex = 3; return window.offline.offlineStatusForBook(value); }, id);
    assert.equal(status.currentSaved, false);
    status = await page.evaluate(value => { window.place[value].chapterIndex = 4; return window.offline.offlineStatusForBook(value); }, id);
    assert.equal(status.savedToEnd, true);
    status = await page.evaluate(value => { window.place[value] = { chapterIndex: 9, timestamp: 0, speed: 2 }; return window.offline.offlineStatusForBook(value); }, id);
    assert.deepEqual([status.savedToEnd, Math.round(status.offlineSeconds)], [false, 15]);
    status = await page.evaluate(value => { window.place[value] = { chapterIndex: null, speed: 2 }; return window.offline.offlineStatusForBook(value); }, id);
    assert.equal(Math.round(status.offlineSeconds), 15);
  });

  await check('one tap deletes every download, also while one is being saved', async page => {
    const done = [book('all-one'), book('all-two')];
    for (const id of done) await page.evaluate(value => window.start(value, 3), id);
    let open;
    const gate = new Promise(resolve => { open = resolve; });
    const saving = book('all-saving', { audio: async ({ index }) => { if (index === 1) await gate; return false; } });
    await page.evaluate(value => { window.running = window.start(value, 3).catch(() => {}); }, saving);
    await until(() => log.audio.includes(`${saving}/1`), 'the third book to be saving');
    const ids = () => page.evaluate(() => Object.keys(window.offline.getOfflineManifest()).sort());
    const all = page.locator('[data-offline-delete-all]');
    await page.evaluate(() => window.offline.renderOfflineState({ audit: false }));
    assert.equal(await page.locator('.offline-book-row').count(), 3);

    await all.click();
    await page.locator('[data-confirm-cancel]').click();
    assert.equal((await ids()).length, 3, 'saying no keeps everything');

    await page.clock.runFor(1000);
    await all.click();
    await page.locator('[data-confirm-ok]').click();
    open();
    await page.evaluate(() => window.running);
    await page.waitForFunction(() => document.getElementById('success-toast').textContent.includes('All downloads deleted'));
    await page.clock.runFor(120_000);
    assert.deepEqual(await ids(), []);
    assert.equal(await page.locator('.offline-book-row, [data-offline-delete-all]').count(), 0);
    const left = await page.evaluate(async () => {
      const found = [];
      for (const name of await caches.keys()) {
        if (!name.startsWith('xandrio-offline')) continue;
        for (const request of await (await caches.open(name)).keys()) found.push(request.url);
      }
      return found;
    });
    assert.deepEqual(left, [], 'no audio stays behind');
    // And a book can be had again straight away.
    await page.evaluate(value => window.start(value, 3), done[0]);
    assert.deepEqual((await page.evaluate(value => window.entry(value), done[0])).saved, [true, true, true]);
  });

  await browser.close();
  server.close();
  process.exit(failures ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
