// Reproduce duplicate online loads, idle work during playback or backgrounding,
// opening a player mid-audit, eviction, and a real network failure. A scan
// interrupted by playback must never invalidate or delete a valid chapter.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const { chromium, webkit } = require('playwright');

async function main() {
  const engine = process.env.AUDIT_BROWSER || 'chromium';
  const app = express();
  let failLibrary = false;
  app.get('/fixture', (_, res) => res.type('html').send('<!doctype html><select id="sort-select"><option>Title</option></select><div id="library-list"></div>'));
  app.get('/api/library', (_, res) => failLibrary
    ? res.status(503).json({error: 'offline'})
    : res.json({books: [], shelf: []}));
  app.get('/api/positions', (_, res) => res.json({positions: {}}));
  app.get('/api/offline/deletions', (_, res) => res.json({revision: 0, deletions: []}));
  app.use(express.static(path.resolve(__dirname, '../public')));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  let browser;
  const report = { engine, checks: [] };
  try {
    browser = await ({chromium, webkit})[engine].launch();
    const page = await browser.newPage();
    page.on('pageerror', e => console.error(e.message));
    await page.goto('http://127.0.0.1:' + server.address().port + '/fixture');
    await page.evaluate(async () => {
      localStorage.setItem('xandrio_offline_account_scope', 'owner');
      const offline = window.offline = await import('/js/features/offline.js');
      window.library = await import('/js/views/library.js');
      library.initLibrary();
      window.reads = [];
      window.request = i => '/api/audio/local/' + i + '?xandrio-offline-scope=owner';
      window.cache = await caches.open(offline.OFFLINE_AUDIO_CACHE + ':owner');
      const bytes = new Uint8Array(65536);
      const hash = 'sha256-' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        x => x.toString(16).padStart(2, '0')).join('');
      const entry = {bookId: 'local', mode: 'full', manifestVersion: 3, state: 'ready',
        downloadedAt: new Date().toISOString(), chapters: 12, chapterEntries: [],
        titleData: {book: {id: 'local', title: 'Local audio', author: 'Fixture'}, chapters: []}};
      for (let i = 0; i < entry.chapters; i++) {
        entry.titleData.chapters.push({title: 'Chapter ' + i});
        entry.chapterEntries.push({variantKey: 'voice', size: bytes.length, contentHash: hash, bodyVerificationVersion: 1});
        await cache.put(request(i), new Response(bytes, {headers: {
          'Content-Length': String(bytes.length), 'X-Xandrio-Content-SHA256': hash
        }}));
      }
      localStorage.setItem('xandrio_offline_books:owner', JSON.stringify({local: entry}));
      const match = Cache.prototype.match;
      Cache.prototype.match = async function(req, ...args) {
        if ((req.url || req).includes('/api/audio/local/')) {
          reads.push(req.url || req);
          if (window.interrupt) window.book = {id: 'streamed'};
        }
        return match.call(this, req, ...args);
      };
      // Advance only the startup grace period. Use real Cache Storage and HTTP.
      const now = performance.now.bind(performance);
      Object.defineProperty(performance, 'now', {value: () => now() + 30000});
      window.settle = async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        while (offline.offlineWorkInProgress()) await new Promise(resolve => setTimeout(resolve, 25));
      };
    });
    async function check(name, action, expected) {
      const actual = await page.evaluate(action);
      report.checks.push({name, actual, expected, passed: JSON.stringify(actual) === JSON.stringify(expected)});
    }
    await check('two successful loads skip all offline audio reads', async () => {
      await Promise.all([library.loadLibrary(), library.loadLibrary()]);
      await settle();
      return reads.length;
    }, 0);
    await check('restored player prevents scheduled scans', async () => {
      reads.length = 0;
      window.book = {id: 'streamed'};
      offline.initOffline({getCurrentBook: () => window.book});
      await settle();
      offline.renderOfflineState();
      await settle();
      return reads.length;
    }, 0);
    await check('hidden page does no automatic scans', async () => {
      reads.length = 0;
      window.book = null;
      Object.defineProperty(document, 'hidden', {configurable: true, value: true});
      offline.renderOfflineState();
      await settle();
      delete document.hidden;
      return reads.length;
    }, 0);
    await check('a player opening interrupts an upgrade without damaging the book', async () => {
      const manifest = offline.getOfflineManifest();
      for (const part of manifest.local.chapterEntries) delete part.bodyVerificationVersion;
      localStorage.setItem('xandrio_offline_books:owner', JSON.stringify(manifest));
      reads.length = 0;
      window.interrupt = true;
      offline.renderOfflineState();
      await settle();
      window.interrupt = false;
      const entry = offline.getOfflineManifest().local;
      return [reads.length, entry.state, entry.chapterEntries.filter(Boolean).length, (await cache.keys()).length];
    }, [1, 'ready', 12, 12]);
    await check('foreground idle verification can finish', async () => {
      window.book = null;
      offline.renderOfflineState();
      await settle();
      return offline.getOfflineManifest().local.chapterEntries.every(ch => ch.bodyVerificationVersion === 1);
    }, true);
    await check('idle checks use keys for previously verified downloads', async () => {
      reads.length = 0;
      offline.renderOfflineState();
      await settle();
      return reads.length;
    }, 0);
    await check('idle checks still detect missing chapters', async () => {
      await cache.delete(request(3));
      offline.renderOfflineState();
      await settle();
      const entry = offline.getOfflineManifest().local;
      return [entry.state, entry.chapterEntries.filter(Boolean).length];
    }, ['incomplete', 11]);
    failLibrary = true;
    await check('failed network load still verifies the offline shelf', async () => {
      await library.loadLibrary();
      return document.getElementById('library-list').textContent.includes('Local audio');
    }, true);
    await check('missing audio does not survive a fallback', async () => {
      await Promise.all((await cache.keys()).map(req => cache.delete(req)));
      await library.loadLibrary();
      return [offline.getOfflineManifest().local.state,
        document.getElementById('library-list').textContent.includes('Local audio')];
    }, ['incomplete', false]);
    assert.ok(report.checks.every(item => item.passed), JSON.stringify(report));
    console.log('Audio audit E2E: ' + report.checks.length + ' passed in ' + engine);
  } finally {
    await browser?.close();
    server.close();
    const dir = path.resolve(__dirname, '../output/playback-reliability');
    await fs.mkdir(dir, {recursive: true});
    await fs.writeFile(path.join(dir, 'library-audio-audit-' + engine + '.json'), JSON.stringify(report, null, 2) + '\n');
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
