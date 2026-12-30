// Failures: an opt-out leaks searches, cards expose signed URLs or duplicate
// editions, an interstitial looks empty, one refusal hides other results,
// an unsafe redirect, wrong file or spoofed id reaches the library, or a
// mobile reader cannot open the same search and add a file, or cancelling
// narration after the import crashes the server. Only the external catalogs,
// metadata services and speech endpoint are fixtures.
'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createSyntheticImportEpub } = require('./lib/import-benchmark-fixtures');
const output = path.join(__dirname, '../output/web-catalogs');
const checks = [];
const sources = ['oceanofpdf', 'welib', 'manyarchives'];
const title = 'Synthetic Import Benchmark';
const author = 'Fixture Author';
const ocean = 'https://oceanofpdf.com';
const welib = 'https://welib.gl';
const detail = '/authors/fixture-author/pdf-epub-synthetic-import-benchmark-download/';
const html = (text, status = 200) => new Response(text, { status, headers: { 'content-type': 'text/html' } });
const redirect = location => new Response(null, { status: 302, headers: { location } });

async function run() {
  await fs.mkdir(output, { recursive: true });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-catalogs-'));
  let server, browser;
  try {
    // Exercise independent batches of rejected imports without sharing a minute-long window.
    process.env.RATE_LIMIT_WINDOW = '500';
    process.env.DATA_DIR = root;
    process.env.CACHE_DIR = path.join(root, 'cache');
    process.env.XANDRIO_TOKEN = 'test-reader';
    process.env.XANDRIO_PREGENERATE_ON_IMPORT = 'false';
    await fs.mkdir(process.env.CACHE_DIR);
    const policy = { operatorPolicy: { version: 1, acknowledgedAt: new Date().toISOString(), unverifiedSourcesEnabled: true } };
    await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify(policy));
    const epub = await fs.readFile(await createSyntheticImportEpub(root));
    const md5 = crypto.createHash('md5').update(epub).digest('hex');
    const article = '<article class="post entry"><h2><a class="entry-title-link" href="' + detail + '?key=PRIVATE">[PDF] [EPUB] ' +
      title + ' Download</a></h2><div class="postmetainfo"><a href="/authors/fixture-author/">' + author + '</a> <strong>Language: </strong>English<br><strong>Genre: </strong>Fiction</div></article>';
    const card = '<div class="book-card"><a href="/md5/' + md5 + '"><img data-title="' + title + '" data-author="' + author +
      '" src="/cover?key=PRIVATE"></a><a href="/md5/' + md5 + '"><h2>' + title + '</h2></a><p><a href="/search?q=Fixture">' +
      author + '</a></p><div><span>epub · pdf</span><span>· English</span><span>· 5 MB</span></div><span data-md5="' +
      md5 + '" data-ext="EPUB">Download</span><a href="/auto_download/' + md5 + '/0/0">Download</a></div>';
    let mode = 'normal';
    const requests = [];
    const file = () => new Response(mode === 'wrong' ? Buffer.concat([epub, Buffer.from('wrong')]) : epub,
      { headers: { 'content-type': 'application/epub+zip' } });
    async function fixtureFetch(url, init) {
      requests.push(url.hostname + url.pathname);
      if (url.origin === 'https://manyarchives.org') {
        if (url.pathname === '/find') {
          if (mode === 'blocked') return html('PRIVATE', 403);
          if (mode === 'unknown') return Response.json({ unexpected: 'PRIVATE' });
          if (url.searchParams.get('group') !== 'books' || url.searchParams.get('q') !== title.toLowerCase()) return html('bad query', 400);
          const row = { kind: 'book', key: 'libgenrs:nonfiction:17', title, author, lang: 'English', format: 'epub', bytes: epub.length };
          return Response.json({ rows: mode === 'empty' ? [] : [row, row, { ...row, key: '../PRIVATE' },
            { ...row, key: 'libgenrs:nonfiction:18', lang: 'German' }, { ...row, format: 'djvu' }] });
        }
        if (url.pathname === '/download/libgenrs%3Anonfiction%3A17') {
          if (mode === 'redirect') return redirect('https://evil.example/PRIVATE');
          if (mode === 'html') return html('PRIVATE');
          return file();
        }
      }
      if (url.origin === ocean && url.pathname === '/') {
        if (mode === 'blocked') return html('<title>Just a moment...</title>', 403);
        if (mode === 'empty') return html('<h1>Nothing Found</h1>');
        if (mode === 'unknown') return html('<h1>Unexpected page</h1>');
        if (url.searchParams.get('s') !== title) return html('bad query', 400);
        return html(article + article + article.replace(detail, 'https://evil.example' + detail));
      }
      if (url.origin === welib && url.pathname === '/search') {
        if (['mixed', 'blocked'].includes(mode)) return redirect('/verify_captcha?return=PRIVATE');
        if (mode === 'empty') return html('<h2>No books found</h2>');
        if (mode === 'unknown') return html('<div>unexpected</div>');
        if (url.searchParams.get('q') !== title) return html('bad query', 400);
        return html('<div id="books-container">' + card + card + card.replaceAll(md5, '1'.repeat(32)).replace('English', 'German') + '</div>');
      }
      if (url.origin === welib && url.pathname === '/verify_captcha') return html('<form id="captcha-form"></form>');
      if (url.origin === welib && url.pathname === '/md5/' + md5) return html(card);
      if (url.origin === welib && url.pathname === '/auto_download/' + md5 + '/0/0') {
        if (mode === 'redirect') return redirect('https://evil.example/PRIVATE');
        if (mode === 'html') return html('<form id="captcha-form">PRIVATE</form>');
        return file();
      }
      if (url.origin === ocean && url.pathname === detail) {
        return html(['pdf', 'epub'].map(ext => '<form method="post" action="/Fetching_Resource.php"><input type="hidden" name="id" value="fs3">' +
          '<input name="filename" value="fixture.' + ext + '"></form>').join(''));
      }
      if (url.origin === ocean && url.pathname === '/Fetching_Resource.php' && init.method === 'POST') {
        const data = new URLSearchParams(init.body);
        if (data.get('id') !== 'fs3' || data.get('filename') !== 'fixture.epub') return html('bad format', 400);
        return html('<meta http-equiv="refresh" content="0;url=https://fs3.oceanofpdf.com/file.epub?key=PRIVATE">');
      }
      if (url.hostname === 'fs3.oceanofpdf.com' && url.pathname === '/file.epub') return file();
      throw new Error('Unexpected fixture request');
    }
    const remote = require('../lib/remote-fetch');
    const realRequest = remote.requestRemote;
    remote.requestRemote = (url, options) => realRequest(url, { ...options, fetchImpl: fixtureFetch,
      lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }] });
    Object.assign(require('../lib/metadata-service'), {
      resolveOpenLibraryIdentity: async () => ({}), resolveSearchQueryCorrection: async () => ({}),
      enrichBookMetadata: async () => ({ title, author, description: 'Fixture' })
    });
    Object.assign(require('../lib/cover-service'), {
      fetchCoverFromOpenLibrary: async () => false, fetchCoverFromGoogleBooks: async () => false
    });
    // Hold the real ws client in CONNECTING. Removing the book must not
    // let a late socket error bring down the next reader's search.
    const handshake = Promise.withResolvers();
    const speech = require('../lib/abortable-edge-tts');
    const synthesize = speech.synthesizeEdgeTts;
    class LocalSocket extends require('ws').WebSocket {
      constructor() { super('ws://127.0.0.1:' + server.address().port + '/speech'); }
    }
    speech.synthesizeEdgeTts = (...args) => synthesize(...args, LocalSocket);
    const { app, __test } = require('../server');
    server = http.createServer(app);
    server.on('upgrade', (_, socket) => {
      socket.on('error', () => {});
      socket.resume();
      handshake.resolve(true);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const headers = { authorization: 'Bearer test-reader' };
    const request = (url, body, method = body ? 'POST' : 'GET') => fetch(origin + url, {
      method, headers: { ...headers, 'content-type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(10000)
    });
    __test.updateSettingsCache({});
    const descriptors = (await (await request('/api/search/sources')).json()).sources.filter(s => sources.includes(s.id));
    assert.equal(descriptors.length, 3);
    assert.ok(descriptors.every(s => s.rightsStatus === 'unverified' && !s.enabled && s.requiresAcknowledgement));
    const search = () => request('/api/search', { query: title, sources, language: 'en' });
    assert.equal((await search()).status, 409);
    assert.deepEqual(requests, []);
    checks.push('Policy disabled before any requests');
    __test.updateSettingsCache(policy);
    const results = await (await search()).json();
    const editions = results.works.flatMap(w => w.editions);
    assert.deepEqual(editions.map(e => e.source + ':' + e.format).sort(), ['manyarchives:EPUB', 'oceanofpdf:EPUB', 'oceanofpdf:PDF', 'welib:EPUB'], JSON.stringify(results.sourceStatus));
    assert.ok(editions.every(e => e.title === title && e.author === author && e.sourceRightsStatus === 'unverified'));
    assert.doesNotMatch(JSON.stringify(results), /PRIVATE|evil\.example/);
    assert.equal(requests.length, 3);
    checks.push('Native editions, duplicate and language filtering, no signed URLs');
    for (mode of ['empty', 'unknown', 'blocked']) {
      const data = await (await search()).json();
      for (const id of sources) {
        assert.equal(data.sourceStatus[id].ok, mode === 'empty');
        if (mode === 'blocked') assert.equal(data.sourceStatus[id].errorCode, 'CATALOG_VERIFICATION_REQUIRED');
      }
      assert.doesNotMatch(JSON.stringify(data), /PRIVATE/);
    }
    checks.push('Empty, unexpected and verification pages are distinct');
    const engine = process.env.CATALOG_BROWSER === 'webkit' ? 'webkit' : 'chromium';
    browser = await require('playwright')[engine].launch();
    const page = await browser.newPage({ viewport: { width: 320, height: 740 }, extraHTTPHeaders: headers, serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const visit = q => page.goto(origin + '/?q=' + encodeURIComponent(q) + '&sources=' + sources.join(',') + '#/search');
    mode = 'mixed';
    await visit(title);
    await page.locator('[data-result-add], [data-work-add]').first().waitFor();
    await page.locator('a[href^="https://welib.gl/search"]').first().waitFor();
    await page.getByRole('link', { name: 'Search WeLib' }).waitFor();
    assert.equal(await page.locator('[data-search-load-more-wrap] + .catalog-recovery').count(), 1);
    assert.equal(await page.getByRole('button', { name: 'Add file' }).count(), 0);
    const summary = await page.locator('#search-filter-summary').textContent();
    assert.match(summary, /Search incomplete/);
    assert.doesNotMatch(summary, /site check/i);
    for (const width of [1100, 320]) {
      await page.setViewportSize({ width, height: 740 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: path.join(output, engine + '-mixed-' + width + '.png'), fullPage: true });
    }
    mode = 'blocked';
    const special = 'Dracula & "friends" #1';
    await visit(special);
    for (const [base, key] of [[ocean, 's'], [welib, 'q'], ['https://manyarchives.org', 'q']]) {
      const link = page.locator('a[href^="' + base + '/"]').first();
      await link.waitFor();
      assert.equal(new URL(await link.getAttribute('href')).searchParams.get(key), special);
      assert.equal(await link.getAttribute('target'), '_blank');
      assert.match(await link.getAttribute('rel'), /noreferrer/);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(output, engine + '-blocked.png') });
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#upload-btn').click();
    assert.equal(await (await chooser).element().getAttribute('id'), 'file-input');
    await page.setViewportSize({ width: 1100, height: 780 });
    await page.locator('#search-filter-toggle').click();
    for (const id of sources) await page.locator('[data-search-source="' + id + '"]').waitFor();
    await page.screenshot({ path: path.join(output, engine + '-filters.png') });
    checks.push(engine + ' filters, mixed results, encoded links and file picker at 320px');
    const opening = page.waitForResponse(res => {
      const url = new URL(res.url());
      return /^\/api\/book\/[^/]+$/.test(url.pathname) && url.searchParams.get('playback') === '1';
    });
    await (await chooser).setFiles({ name: 'Fixture.epub', mimeType: 'application/epub+zip', buffer: epub });
    const playback = await (await opening).json();
    assert.equal(playback.chapters.length, 3);
    await request('/api/chunks/' + playback.book.id + '/0/prepare-chapter-audio?tier=instant', { purpose: 'playback-runway' });
    assert.ok(await Promise.race([handshake.promise, delay(5000, false)]), 'Narration did not start');

    assert.ok((await request('/api/book/' + playback.book.id, undefined, 'DELETE')).ok);
    assert.equal((await request('/api/search/sources')).status, 200);
    checks.push('Saved file opens in the player and cancelling narration keeps the server available');
    mode = 'normal';
    await page.goto(origin + '/?q=' + encodeURIComponent(title) + '&sources=manyarchives#/search');
    const imported = page.waitForResponse(res => /\/api\/book\/manyarchives-[^/?]+\?/.test(res.url()));
    await page.locator('[data-result-add]').first().click();
    const added = await (await imported).json();
    assert.equal(added.chapters.length, 3);
    await browser.close();
    browser = null;
    assert.ok((await request('/api/book/' + added.book.id, undefined, 'DELETE')).ok);
    checks.push('Many Archives Add opens the imported book');
    await delay(550);
    const submit = e => request('/api/download', { ...e, filename: 'Book.epub' });
    const download = async e => {
      const res = await submit(e);
      assert.equal(res.status, 202);
      const { jobId } = await res.json();
      for (let i = 0; i < 250; i++) {
        await delay(20);
        const job = await (await request('/api/download/' + jobId + '/status')).json();
        if (job.status !== 'running') return job;
      }
      throw new Error('Import timed out');
    };
    const we = editions.find(e => e.source === 'welib');
    const many = editions.find(e => e.source === 'manyarchives');
    const before = requests.length;
    assert.equal((await submit({ ...many, url: many.url + '?PRIVATE' })).status, 400);
    assert.equal((await submit({ ...many, format: 'PDF' })).status, 400);
    assert.equal((await submit({ ...we, url: 'https://evil.example/md5/' + md5 })).status, 400);
    __test.updateSettingsCache({});
    assert.equal((await submit(we)).status, 409);
    assert.equal((await submit(many)).status, 409);
    __test.updateSettingsCache(policy);
    assert.equal(requests.length, before);
    await delay(550);
    for (mode of ['redirect', 'html', 'wrong']) {
      assert.equal((await download(many)).status, 'failed');
      const job = await download(we);
      assert.equal(job.status, 'failed', JSON.stringify(job));
      assert.doesNotMatch(JSON.stringify(job), /PRIVATE/);
      assert.equal((await request('/api/book/' + we.hash)).status, 404);
    }
    assert.ok(!requests.some(r => r.startsWith('evil.example')));
    checks.push('Disabled imports, off-site links, interstitials and wrong hashes refused');
    mode = 'normal';
    for (const source of sources) {
      const edition = editions.find(e => e.source === source && e.format === 'EPUB');
      const job = await download(edition);
      assert.equal(job.status, 'complete', JSON.stringify(job.error));
      const endpoint = '/api/book/' + job.result.bookId;
      const opened = await (await request(endpoint)).json();
      assert.equal(opened.chapters.length, 3);
      assert.match(opened.chapters[0].text, /synthetic prose/);
      const stored = await fs.readFile(path.join(root, 'books.json'), 'utf8');
      const provenance = JSON.parse(stored)[job.result.bookId].sourceProvenance;
      assert.equal(provenance.provider, source);
      assert.equal(provenance.itemId, edition.hash);
      assert.equal(provenance.sourceUrl, edition.url.replace(/\/$/, ''));
      assert.equal(provenance.rightsStatus, 'unverified');
      assert.doesNotMatch(stored, /PRIVATE/);
      assert.ok((await request(endpoint, undefined, 'DELETE')).ok);
      checks.push(source + ' search to readable EPUB with provenance');
    }
    await fs.writeFile(path.join(output, engine + '-report.json'), JSON.stringify({ checks, passed: true }, null, 2) + '\n');
    console.log(checks.length + ' passed');
  } finally {
    await browser?.close();
    server?.closeAllConnections();
    server?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(checks, error); process.exitCode = 1; }).finally(() => process.exit(process.exitCode || 0));
