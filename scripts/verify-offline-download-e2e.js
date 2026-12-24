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
  const log = { audio: [], posts: [] };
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
    <div id="offline-books-list"></div><div id="offline-banner" hidden></div><span id="player-voice-name">Voice</span>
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
  app.get('/api/offline/preparation/:id/manifest', (req, res) => {
    books.get(req.params.id).onManifest?.();
    const { id } = req.params;
    const fixture = books.get(id);
    const chapters = describeAll(id);
    const bytes = chapters.reduce((sum, item) => sum + (item.size || 0), 0);
    res.json({ schemaVersion: 1, bookId: id, state: fixture.state, packageVariantKey: VARIANT, totalChapters: fixture.count,
      bytesPrepared: bytes, bytesTotal: fixture.state === 'ready' ? bytes : null, chapters });
  });
  app.all('/api/offline/preparation/:id', async (req, res) => {
    const { id } = req.params;
    if (req.method === 'GET') await books.get(id).statusGate;
    if (req.method === 'POST') log.posts.push({ id, ...req.body });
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
  app.get('/api/cover/:id', (req, res) => { if (!books.get(req.params.id)?.silentCover) res.status(404).end(); });
  app.use('/api', (_req, res) => res.json({ revision: 0, deletions: [] }));
  app.use(express.static(path.join(root, 'public')));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const browser = await playwright[browserName].launch();
  let failures = 0;

  async function check(name, run) {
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

  await browser.close();
  server.close();
  process.exit(failures ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
