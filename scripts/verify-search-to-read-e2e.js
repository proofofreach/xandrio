// Failures: first usable results wait on every provider, completion drops a
// provider or duplicates a search, plain JSON changes, Add blocks on artwork,
// a cover request holds the book lock while the reader opens, or delayed
// enrichment overwrites another book. Only external providers are simulated.
'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createSyntheticImportEpub } = require('./lib/import-benchmark-fixtures');
const baseline = process.argv.includes('--baseline');
const report = { baseline, checks: [], timings: {}, passed: false };
const title = 'Synthetic Import Benchmark';
const author = 'Fixture Author';
const target = { title, author, source: 'zlibrary', hash: 'a011cd', zlibId: '42',
  format: 'EPUB', language: 'English', size: '1.4 MB' };
const later = { ...target, title: 'Another Synthetic Import Benchmark', hash: 'pg-123', source: 'gutenberg',
  gutenbergId: '123', downloadUrl: 'https://www.gutenberg.org/ebooks/123.epub' };
const counts = { fast: 0, slow: 0, enrichment: 0, covers: 0 };
const elapsed = start => Math.round(performance.now() - start);
async function run() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-add-'));
  let server;
  try {
    process.env.DATA_DIR = root;
    process.env.CACHE_DIR = path.join(root, 'cache');
    process.env.XANDRIO_TOKEN = 'test-reader';
    process.env.XANDRIO_PREGENERATE_ON_IMPORT = 'false';
    await fs.mkdir(process.env.CACHE_DIR);
    const policy = { operatorPolicy: { version: 1, acknowledgedAt: new Date().toISOString(), unverifiedSourcesEnabled: true } };
    await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify(policy));
    const epub = await createSyntheticImportEpub(root);
    require('../lib/remote-fetch').requestRemote = async () => { throw new Error('Test network disabled'); };
    let slowDone = false, enriched = false, coverDone = false;
    Object.assign(require('../lib/zlibrary'), {
      search: async () => { counts.fast++; await delay(35); return [{ ...target }]; },
      getStatus: async () => ({ state: 'connected', downloadsRemaining: 2 }),
      download: async (_, dest) => { await delay(25); await fs.copyFile(epub, dest); }
    });
    Object.assign(require('../lib/gutenberg'), {
      isEnabled: () => true,
      search: async () => { counts.slow++; await delay(1100); slowDone = true; return [{ ...later }]; }
    });
    Object.assign(require('../lib/metadata-service'), {
      resolveOpenLibraryIdentity: async input => {
        await delay(45);
        return input.title === title ? { title, author, openLibraryWorkKey: '/works/OL123W',
          confidence: { level: 'high', score: 0.99 } } : {};
      },
      enrichBookMetadata: async () => {
        counts.enrichment++;
        await delay(850);
        enriched = true;
        return { title, author, description: 'Enriched description', subjects: ['Synthetic'] };
      }
    });
    let serveCover = false;
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    Object.assign(require('../lib/cover-service'), {
      fetchCoverByOpenLibraryWorkKey: async (_, destination) => {
        counts.covers++;
        if (serveCover) {
          if (serveCover === 'held') {
            started.resolve();
            await resume.promise;
          }
          await fs.copyFile(path.join(__dirname, '../public/icon-512.png'), destination);
          return true;
        }
        await delay(1200);
        coverDone = true;
        return false;
      },
      fetchCoverFromOpenLibrary: async () => false, fetchCoverFromGoogleBooks: async () => false
    });
    const { app, __test } = require('../server');
    __test.updateSettingsCache(policy);
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const request = (url, body, headers) => fetch(origin + url, {
      headers: { authorization: 'Bearer test-reader', 'content-type': 'application/json', ...headers },
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12000)
    });
    const search = { query: title, language: 'en', sources: ['zlibrary', 'gutenberg'] };
    const start = performance.now();
    const res = await request('/api/search', search, {
      accept: 'application/x-ndjson, application/json', 'X-Search-Progress': 'sources'
    });
    assert.equal(res.status, 200);
    const frames = [];
    let pending = '', early = false;
    function record(data) {
      if (!frames.length) { report.timings.searchFirstMs = elapsed(start); early = !slowDone; }
      frames.push(data);
    }
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) if (line) record(JSON.parse(line));
    }
    if (pending) record(JSON.parse(pending));
    report.timings.searchCompleteMs = elapsed(start);
    assert.ok(frames[0].works.some(w => w.bestEdition.hash === target.hash));
    assert.equal(counts.fast, 1);
    assert.equal(counts.slow, 1);
    const complete = frames.at(-1);
    assert.equal(complete.sourceStatus.gutenberg.count, 1);
    assert.equal(complete.sourceStatus.zlibrary.count, 1);
    assert.ok(complete.works.some(w => w.editions.some(e => e.hash === later.hash)));
    const edition = frames[0].works.flatMap(w => w.editions).find(e => e.hash === target.hash);
    const added = performance.now();
    const submitted = await request('/api/download', { ...edition, filename: title + '.epub' });
    assert.equal(submitted.status, 202);
    const { jobId } = await submitted.json();
    let job;
    do {
      if (elapsed(added) > 10000) throw new Error('Import deadline');
      await delay(10);
      job = await (await request('/api/download/' + jobId + '/status')).json();
    } while (job.status === 'running');
    assert.equal(job.status, 'complete', JSON.stringify(job.error));
    report.timings.importCompleteMs = elapsed(added);
    const id = job.result.bookId;
    const read = async () => (await request('/api/book/' + id)).json();
    // A library render can request the cover before the player reads text.
    const cover = request('/api/cover/' + id);
    await delay(15);
    const opened = await read();
    report.timings.addToTextMs = elapsed(added);
    const earlyOpen = !coverDone && !enriched;
    assert.equal(opened.book.title, title);
    assert.equal(opened.book.openLibraryWorkKey, '/works/OL123W');
    assert.equal(opened.chapters.length, 3);
    assert.match(opened.chapters[0].text, /synthetic prose/);
    const playback = await (await request('/api/book/' + id + '?playback=1')).json();
    assert.equal(playback.chapters.length, 3);
    report.timings.addToPlaybackMetadataMs = elapsed(added);
    await (await cover).arrayBuffer();
    for (let i = 0; i < 80 && !(await read()).book.description; i++) await delay(30);
    assert.equal((await read()).book.description, 'Enriched description');
    assert.equal(counts.enrichment, 1);
    report.coverLookups = counts.covers;
    if (!baseline) assert.equal(counts.covers, 1);
    const plain = await request('/api/search', search);
    assert.match(plain.headers.get('content-type'), /application\/json/);
    const merged = await plain.json();
    assert.deepEqual(complete.works, merged.works);
    report.checks.push('All catalogs, no duplicated provider requests, same final ranking as JSON',
      'Validated EPUB, three chapters, playback metadata and eventual description');
    report.early = { search: early, open: earlyOpen };
    if (!baseline) {
      assert.ok(early, 'usable search precedes slow source');
      assert.ok(earlyOpen, 'book is readable before cover and descriptive enrichment finish');
      serveCover = true;
      const refresh = () => request('/api/cover/' + id + '?force=1&size=original');
      assert.equal((await refresh()).status, 200);
      assert.ok((await read()).hasCover);
      serveCover = 'held';
      const late = refresh();
      await Promise.race([started.promise, delay(3000).then(() => { throw new Error('Cover did not start'); })]);
      const deleted = await fetch(origin + '/api/book/' + id, { method: 'DELETE',
        headers: { authorization: 'Bearer test-reader' }, signal: AbortSignal.timeout(3000) });
      resume.resolve();
      assert.equal(deleted.status, 200);
      assert.equal((await late).status, 404);
      assert.ok(!(await fs.readdir(process.env.CACHE_DIR)).some(name => name.startsWith(id + '_cover.jpg')));
      report.checks.push('A late cover cannot hold up deletion, resurrect a book or leave a temporary image');
    }
    report.passed = true;
  } finally {
    server?.closeAllConnections();
    server?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  const dir = path.join(__dirname, '../output/search-performance');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'search-to-read-' + (baseline ? 'before' : 'after') + '.json');
  await fs.writeFile(file, JSON.stringify(report, null, 2) + '\n');
  console.log(file, report.timings, report.early);
  if (report.passed) console.log(report.checks.length + ' passed');
  // The fixture directory is gone. The deletion service schedules three
  // further sweeps for durable installations, up to 30 seconds later.
  process.exit(process.exitCode || 0);
});
