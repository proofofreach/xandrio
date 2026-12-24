#!/usr/bin/env node
// How long the app itself takes to save a fully prepared book on the device,
// against the time the connection alone needs. Real page code, real browser
// storage, a shaped local connection. No narration.
//
//   node scripts/benchmark-offline-download.js [--browser=chromium|webkit|all]
//     [--mbps=100] [--rtt=80] [--books=20x10,400x1]
'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const playwright = require('playwright');

const MIB = 1024 * 1024;
const root = path.resolve(__dirname, '..');
const option = (name, fallback) => {
  const found = process.argv.find(value => value.startsWith(`--${name}=`));
  return found ? found.slice(name.length + 3) : fallback;
};
const mbps = Number(option('mbps', 100));
const rtt = Number(option('rtt', 80));
const books = option('books', '20x10,400x1').split(',').map(spec => {
  const [chapters, mib] = spec.split('x').map(Number);
  return { id: `book-${chapters}x${mib}`, chapters, bytes: Math.round(mib * MIB) };
});
const browsers = option('browser', 'chromium') === 'all' ? ['chromium', 'webkit'] : [option('browser', 'chromium')];
const sha = body => `sha256-${crypto.createHash('sha256').update(body).digest('hex')}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One shared pipe: every response draws from the same bytes-per-second budget.
let pipeFreeAt = 0;
async function shapedSend(res, body) {
  for (let offset = 0; offset < body.length && !res.destroyed; offset += 65536) {
    const chunk = body.subarray(offset, offset + 65536);
    const start = Math.max(performance.now(), pipeFreeAt);
    pipeFreeAt = start + (chunk.length * 8) / (mbps * 1000);
    const wait = pipeFreeAt - performance.now();
    if (wait > 2) await sleep(wait);
    if (!res.write(chunk) && !res.destroyed) await new Promise(resolve => {
      const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
      res.on('drain', done);
      res.on('close', done);
    });
  }
  res.end();
}

function chapterBody(book, index) {
  const body = Buffer.alloc(book.bytes, index % 251);
  body.write(`ID3 ${book.id} ${index}`);
  return body;
}

function descriptor(book, index) {
  const body = chapterBody(book, index);
  const blockHashes = [];
  for (let offset = 0; offset < body.length; offset += MIB) blockHashes.push(sha(body.subarray(offset, offset + MIB)));
  const artifactId = sha(body);
  return { index, state: 'ready', artifactId, contentHash: artifactId, etag: `"${artifactId}"`, size: body.length,
    blockSize: MIB, blockHashes, variantKey: 'bench', provenance: 'verified', sourceFingerprint: '', mimeType: 'audio/mpeg',
    url: `/api/offline/audio/${book.id}/${index}?variant=bench&artifact=${encodeURIComponent(artifactId)}` };
}

(async () => {
  const manifests = new Map(books.map(book => {
    const chapters = Array.from({ length: book.chapters }, (_, index) => descriptor(book, index));
    const bytes = book.chapters * book.bytes;
    return [book.id, { schemaVersion: 1, bookId: book.id, sourceRevision: 's', revision: 'r', packageVariantKey: 'bench',
      state: 'ready', totalChapters: book.chapters, bytesPrepared: bytes, bytesTotal: bytes, chapters }];
  }));
  const app = express();
  app.use(express.json());
  app.use('/api', (_req, _res, next) => setTimeout(next, rtt));
  app.get('/fixture', (_req, res) => res.type('html').send(`<!doctype html><html><body>
    <div id="offline-books-list"></div><div id="offline-banner" hidden></div><span id="player-voice-name">Bench</span>
    <script type="module">
      import * as offline from '/js/features/offline.js';
      import * as api from '/js/api.js';
      await api.setCurrentUser({ id: 'bench' });
      offline.initOffline({ getCurrentBook: () => null, getChapters: () => [], showAudioLoading() {}, hideAudioLoading() {} });
      await offline.prepareOfflineStorage();
      window.offline = offline;
    </script></body></html>`));
  const status = id => ({ bookId: id, state: 'ready', readyChapters: manifests.get(id).totalChapters,
    totalChapters: manifests.get(id).totalChapters, percent: 100, bytesPrepared: manifests.get(id).bytesTotal,
    bytesTotal: manifests.get(id).bytesTotal, packageVariantKey: 'bench', bitrateKbps: 48 });
  app.get('/api/offline/preparation/:id/manifest', (req, res) => res.json(manifests.get(req.params.id)));
  app.all('/api/offline/preparation/:id', (req, res) => res.json(status(req.params.id)));
  app.get('/api/offline/audio/:id/:index', (req, res) => {
    const book = books.find(item => item.id === req.params.id);
    const item = manifests.get(book.id).chapters[Number(req.params.index)];
    res.set({ 'Content-Type': 'audio/mpeg', 'Content-Length': String(item.size), ETag: item.etag,
      'X-Xandrio-Content-SHA256': item.contentHash });
    void shapedSend(res, chapterBody(book, item.index));
  });
  app.use('/api', (_req, res) => res.json({}));
  app.use(express.static(path.join(root, 'public')));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const origin = `http://127.0.0.1:${server.address().port}`;

  for (const name of browsers) {
    const browser = await playwright[name].launch();
    for (const book of books) {
      const page = await (await browser.newContext()).newPage();
      page.on('pageerror', error => console.error(`[${name}] ${error.message}`));
      await page.goto(`${origin}/fixture`);
      await page.waitForFunction(() => window.offline);
      const result = await page.evaluate(async ({ id, count }) => {
        const chapters = Array.from({ length: count }, (_, index) => ({ index, title: `Chapter ${index + 1}`,
          estimatedDuration: 600, text: 'words '.repeat(60) }));
        const seen = { longTask: 0 };
        let last = performance.now();
        const beat = setInterval(() => { const now = performance.now(); seen.longTask = Math.max(seen.longTask, now - last - 20); last = now; }, 20);
        const started = performance.now();
        await window.offline.prepareAndDownloadBookForOffline({ id, title: id, author: 'Bench', hasCover: false }, chapters, { showOverlay: false });
        clearInterval(beat);
        const entry = window.offline.getOfflineManifest()[id];
        return { ms: performance.now() - started, saved: entry?.chapterEntries.filter(Boolean).length, state: entry?.state,
          freeze: Math.round(seen.longTask) };
      }, { id: book.id, count: book.chapters });
      const ideal = (book.chapters * book.bytes * 8) / (mbps * 1e6);
      console.log(JSON.stringify({ browser: name, book: book.id, mib: Math.round(book.chapters * book.bytes / MIB), mbps, rtt,
        seconds: +(result.ms / 1000).toFixed(1), connectionAlone: +ideal.toFixed(1), ratio: +(result.ms / 1000 / ideal).toFixed(2),
        saved: result.saved, state: result.state, longestFreezeMs: result.freeze }));
      await page.context().close();
    }
    await browser.close();
  }
  server.close();
})().catch(error => { console.error(error); process.exit(1); });
