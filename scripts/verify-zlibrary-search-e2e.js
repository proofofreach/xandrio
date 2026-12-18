// Failures to catch: slow primary consumes the search budget, broken or empty
// mirrors win, stored credentials leak, repeated searches hit both catalogs,
// cancellation kills a second reader or leaves network work running, filters
// mix, stale results hide an outage, empty signed-in responses masquerade as
// misses, slow metadata blocks first results, or old Anna links invoke a provider.
// General Search failures: wrong form encoding, following a redirect outside
// search, leaking card/account attributes, accepting ads or unsupported files,
// treating verification as no matches, or delaying a healthy search.
// Run with --baseline on the original revision to record comparable timings.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const baseline = process.argv.includes('--baseline');
const output = path.resolve(__dirname, '../output/search-performance');
const report = { baseline, timings: {}, checks: [], passed: false };
const calls = [];
const primary = 'primary.test';
const backup = 'backup.test';
const webQuery = 'second coming of christ & light';
const card = (id, { language = 'English', extension = 'epub' } = {}, href = '/book/' + id + '/a05bdf/title.html?private=hidden-fixture') => `
  <div class="book-item resItemBoxBooks"><z-bookcard id="${id}" href="${href}"
    extension="${extension}" language="${language}" filesize="1.24 MB" isbn="9780876125557"
    user_token="hidden-fixture" download="/dl/${id}/hidden-fixture">
    <img data-src="https://images.test/token/hidden-fixture">
    <div slot="title"><a href="${href}">The <b>Second Coming</b> of Christ &amp; Light</a></div>
    <div slot="author"><a>Paramahansa Yogananda</a></div>
  </z-bookcard></div>`;
const webPage = `<!doctype html><body>${card(11)}
  <div id="searchResultBox">
    <script>${card(12)}</script>
    ${card(13, { language: 'German' })}${card(14, { extension: 'exe' })}
    ${card(15, {}, '/book/100/abcd12/')}${card(16, {}, '/dl/16/hidden-fixture')}
    ${card(17, {}, 'https://outside.test/book/17/abcd12/')}
    ${card(1165937)}${card(1165937)}
  </div></body>`;
const book = { title: 'Pride and Prejudice', author: 'Jane Austen', extension: 'epub',
  id: 123, hash: 'a'.repeat(32), filesize: 1200000, language: 'English' };
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () =>
  resolve(`http://127.0.0.1:${server.address().port}`)));

async function run() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-search-'));
  const policy = { operatorPolicy: { version: 1, acknowledgedAt: new Date().toISOString(), unverifiedSourcesEnabled: true } };
  process.env.DATA_DIR = root;
  process.env.CACHE_DIR = path.join(root, 'cache');
  process.env.XANDRIO_TOKEN = 'fixture-reader';
  process.env.ZLIBRARY_BASE_URL = 'https://' + primary;
  process.env.SEARCH_SOURCE_TIMEOUT_MS = '6500';
  // Exercise more than 30 searches across distinct scenarios on loopback.
  // Keep the per-window request cap and use a short fixture window.
  process.env.RATE_LIMIT_WINDOW = '500';
  process.env.ANNAS_SECRET_KEY = 'inactive-fixture';
  await fs.mkdir(process.env.CACHE_DIR);
  await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify(policy));
  await fs.writeFile(path.join(root, 'zlibrary-auth.json'), JSON.stringify({
    version: 2, userId: '123', userKey: 'private-fixture', baseUrl: 'https://' + primary
  }));
  let mode = 'slow', clock = Date.now(), active = 0, maxActive = 0;
  const upstream = http.createServer(async (req, res) => {
    const [, host, ...parts] = req.url.split('/');
    const endpoint = parts.join('/').split('?')[0];
    let body = '';
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    const call = { host, endpoint, query: form.get('message'), language: form.get('languages[]'), limit: form.get('limit'), mode };
    calls.push(call);
    active++;
    maxActive = Math.max(maxActive, active);
    res.once('close', () => { active--; call.cancelled = !res.writableEnded; });
    function send(ms, data, status = 200) {
      const timer = setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      }, ms);
      res.once('close', () => clearTimeout(timer));
    }
    if (host === 'openlibrary.org') {
      if (mode === 'stream') return send(130, { docs: [{ key: '/works/OL456W', title: 'Persuasion', author_name: [book.author] }] });
      return send(mode === 'metadata' ? 5000 : 35, { docs: [{ key: '/works/OL123W', title: book.title,
        author_name: [book.author], language: ['eng'] }] });
    }
    if (endpoint === 'eapi/info/domains') return send(5, { domains: [] });
    if (endpoint.startsWith('s/')) {
      call.query = new URL(req.url, 'https://fixture.test').searchParams.get('q');
      call.method = req.method;
      call.signed = req.headers.cookie?.includes('remix_userkey=private-fixture') === true;
      call.html = req.headers.accept === 'text/html';
      if (mode === 'web-redirect') return res.writeHead(302, { location: 'https://outside.test/s/leak' }).end();
      if (mode === 'web-path') return res.writeHead(302, { location: '/account/delete' }).end();
      if (mode === 'web-loop') return res.writeHead(302, { location: '/s/loop' }).end();
      if (mode === 'web-limited') return send(0, {}, 429);
      if (mode === 'web' && endpoint === 's/') {
        call.form = req.url.split('?')[1];
        return res.writeHead(302, { location: '/s/' + encodeURIComponent(webQuery) }).end();
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      if (mode === 'web-stall') return res.write('<html>');
      return res.end(mode === 'web' ? webPage : '<html><h1>Verify your browser</h1></html>');
    }
    if (mode.startsWith('web')) return send(5, { success: 1, books: [] });
    if (mode === 'slow' && host === primary) return send(2300, {}, 503);
    if (mode === 'offline') return send(10, {}, 503);
    if (mode === 'login') return send(10, { error: 'Access denied' }, 400);
    if (mode === 'blank' || mode === 'miss' && call.limit !== '1') {
      if (host !== primary) return send(5, { error: 'Access denied' }, 400);
      return send(call.limit === '1' ? 75 : 10, { success: 1, books: [], pagination: { total_items: 0 } });
    }
    if (mode === 'limited') return send(10, {}, 429);
    if (mode === 'hung') return send(15000, {}, 503);
    if (mode === 'stream') return send(30, { books: [{ ...book, title: 'Persuasion' }] });
    if (mode === 'empty' && host === backup) return send(5, { books: [] });
    if (mode === 'invalid' && host === primary) return send(5, { books: [null, { title: 'Invalid' }] });
    if (mode === 'bad-fields') return send(5, { books: [{ ...book, author: {}, publisher: [], language: {}, href: {} }] });
    const language = call.language === 'french' ? 'French' : book.language;
    return send(mode === 'shared' ? 160 : 30, { success: 1, books: [{ ...book, language }] });
  });
  let appServer;
  try {
    const fixture = await listen(upstream);
    // Only the transport is redirected. Keep the real provider, request limits,
    // registry, policy, metadata, ranking, and Express response path.
    const remote = require('../lib/remote-fetch');
    const requestRemote = remote.requestRemote;
    const leaks = [], signed = [], missingSource = [];
    remote.requestRemote = (url, opts) => requestRemote(url, {
      ...opts,
      lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }],
      fetchImpl: (target, options) => {
        if (target.pathname.startsWith('/eapi/') && options.headers.source !== 'xandrio') missingSource.push(target.hostname);
        if (/remix|private-fixture/i.test(JSON.stringify(options.headers))) {
          if (target.hostname !== primary) leaks.push(target.hostname);
          else if (target.pathname === '/eapi/book/search') signed.push(new URLSearchParams(options.body).get('message'));
          else if (!target.pathname.startsWith('/s/') || options.headers['remix-userkey']) leaks.push(target.pathname);
        }
        return fetch(fixture + '/' + target.hostname + target.pathname + target.search, options);
      }
    });
    const zlib = require('../lib/zlibrary');
    Object.assign(zlib, zlib.createZLibraryClient({ fallbackBaseUrls: ['https://' + backup], now: () => new Date(clock) }));
    const { app, __test } = require('../server');
    __test.updateSettingsCache(policy);
    appServer = http.createServer(app);
    const origin = await listen(appServer);
    const request = (route, body, signal) => fetch(origin + route, {
      method: body ? 'POST' : 'GET', signal,
      headers: { authorization: 'Bearer fixture-reader', 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    async function search(query, language = 'en', signal) {
      const response = await request('/api/search', { sources: ['zlibrary'], query, language }, signal);
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data));
      return data;
    }
    async function timed(name, query) {
      const start = performance.now();
      const offset = calls.length;
      const data = await search(query);
      const elapsedMs = Math.round(performance.now() - start);
      const events = calls.slice(offset);
      report.timings[name] = { elapsedMs, results: data.totalWorks,
        searches: events.filter(c => c.endpoint === 'eapi/book/search').length,
        metadata: events.filter(c => c.host === 'openlibrary.org').length };
      assert.equal(data.recommended?.hash, book.hash, JSON.stringify(data.sourceStatus));
      return data;
    }
    const check = name => report.checks.push(name);
    const until = async fn => {
      for (let i = 0; i < 100 && !fn(); i++) await delay(10);
      assert.ok(fn(), 'timed out waiting for fixture event');
    };
    await timed('slowPrimary', book.title);
    mode = 'healthy';
    await timed('repeat', book.title);
    await timed('nextQuery', 'Jane Austen');
    mode = 'metadata';
    await timed('slowMetadata', 'Austen Pride');
    if (baseline) { report.passed = true; return; }
    assert.ok(report.timings.slowPrimary.elapsedMs < 1200);
    assert.equal(report.timings.repeat.searches + report.timings.repeat.metadata, 0);
    assert.equal(report.timings.nextQuery.searches, 1);
    assert.equal(calls.find(c => c.query === 'Jane Austen').host, backup);
    assert.ok(report.timings.slowMetadata.elapsedMs < 1200);
    assert.ok(calls.some(c => c.host === primary && c.cancelled));
    check('cancelled slow primary, preferred successful mirror, bounded optional metadata, warm cache');
    mode = 'healthy';
    const french = await search(book.title, 'fr');
    assert.equal(french.recommended?.language, 'French');
    assert.equal(calls.filter(c => c.language === 'french').length, 1);
    check('separate filters');
    mode = 'shared';
    const stop = new AbortController();
    const first = search('Shared', 'en', stop.signal).catch(e => e.name);
    await until(() => calls.some(c => c.query === 'Shared'));
    const second = search('Shared');
    await delay(45);
    stop.abort();
    assert.equal(await first, 'AbortError');
    assert.equal((await second).recommended.hash, book.hash);
    assert.equal(calls.filter(c => c.query === 'Shared').length, 1);
    check('concurrent readers share one request and cancel independently');
    mode = 'hung';
    const last = new AbortController();
    const pending = search('Cancelled', 'en', last.signal).catch(e => e.name);
    await until(() => calls.some(c => c.query === 'Cancelled'));
    last.abort();
    assert.equal(await pending, 'AbortError');
    await until(() => calls.some(c => c.query === 'Cancelled' && c.cancelled));
    check('last disconnect closes provider request');
    mode = 'limited';
    const limited = await search('Throttled');
    assert.equal(limited.sourceStatus.zlibrary.errorCode, 'ZLIB_RATE_LIMITED');
    assert.equal(calls.filter(c => c.query === 'Throttled').length, 1);
    check('rate limits stop rotation');
    clock += 60000;
    mode = 'empty';
    assert.equal((await search('Empty first')).recommended?.hash, book.hash);
    mode = 'invalid';
    assert.equal((await search('Invalid first')).recommended?.hash, book.hash);
    mode = 'bad-fields';
    const oddFields = await search('Bad fields', 'all');
    assert.equal(oddFields.recommended?.hash, book.hash);
    assert.equal(typeof oddFields.recommended.author, 'string');
    check('empty or malformed mirror cannot beat valid books');
    mode = 'offline';
    clock += 180000;
    const stale = await search(book.title);
    assert.equal(stale.sourceStatus.zlibrary.cached, true);
    assert.equal(stale.recommended?.hash, book.hash);
    const outage = await search('No cached results');
    assert.equal(outage.sourceStatus.zlibrary.ok, false);
    assert.equal(outage.sourceStatus.zlibrary.errorCode, 'ZLIB_UNAVAILABLE');
    clock += 3600000;
    assert.equal((await search(book.title)).recommended, null);
    check('bounded stale fallback and honest outage status');
    mode = 'stream';
    const start = performance.now();
    const streamed = await fetch(origin + '/api/search', {
      method: 'POST', headers: { authorization: 'Bearer fixture-reader', 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify({ sources: ['zlibrary'], query: 'Persuasion', language: 'en' })
    });
    assert.match(streamed.headers.get('content-type'), /application\/x-ndjson/);
    const frames = [];
    let buffer = '';
    for await (const chunk of streamed.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) frames.push({ ...JSON.parse(line), elapsedMs: Math.round(performance.now() - start) });
    }
    assert.equal(frames.length, 2);
    assert.equal(frames[0].works[0].bestEdition.hash, book.hash);
    assert.equal(frames[1].updates[0].hash, book.hash);
    assert.equal(frames[1].updates[0].openLibraryWorkKey, '/works/OL456W');
    assert.match(frames[1].updates[0].coverUrl, /^\/api\/search-cover\//);
    assert.ok(frames[1].elapsedMs - frames[0].elapsedMs >= 100, 'first frame arrived before metadata');
    assert.equal(calls.filter(c => c.mode === 'stream' && c.endpoint === 'eapi/book/search').length, 1);
    report.stream = { firstMs: frames[0].elapsedMs, enrichedMs: frames[1].elapsedMs };
    check('first results and enriched covers share a single provider request');
    mode = 'blank';
    clock += 180000;
    const blanks = await Promise.all([search('Unknown title'), search('Another title')]);
    for (const blank of blanks) {
      assert.equal(blank.sourceStatus.zlibrary.errorCode, 'ZLIB_SEARCH_DEGRADED');
      assert.equal(blank.sourceStatus.zlibrary.ok, false);
    }
    const saved = await search('Persuasion');
    assert.equal(saved.sourceStatus.zlibrary.cached, true);
    assert.equal(saved.recommended.hash, book.hash);
    assert.equal(calls.filter(c => c.mode === 'blank' && c.limit === '1').length, 1);
    assert.ok(calls.filter(c => c.mode === 'blank' && c.limit === '1').every(c => c.host === primary && !c.language));
    clock += 180000;
    mode = 'miss';
    const miss = await search('Nonexistent book');
    assert.equal(miss.sourceStatus.zlibrary.ok, true);
    assert.equal(miss.totalWorks, 0);
    check('signed-in blank catalog, shared health check, stale recovery and genuine miss');
    const webCalls = () => calls.filter(c => c.mode === mode && c.endpoint.startsWith('s/'));
    assert.equal(webCalls().length, 0, 'a healthy catalog miss needs no General Search');
    mode = 'web';
    clock += 180000;
    const recovered = await search(webQuery);
    assert.equal(recovered.sourceStatus.zlibrary.count, 1, JSON.stringify(recovered.sourceStatus));
    assert.equal(recovered.recommended?.zlibId, '1165937');
    assert.equal(recovered.recommended?.hash, 'a05bdf');
    assert.equal(recovered.recommended?.title, 'The Second Coming of Christ & Light');
    assert.equal(recovered.recommended?.author, 'Paramahansa Yogananda');
    assert.doesNotMatch(JSON.stringify(recovered), /hidden-fixture|private-fixture|user_token/);
    assert.deepEqual(webCalls().map(c => c.endpoint), ['s/', 's/' + encodeURIComponent(webQuery)]);
    assert.equal(webCalls()[0].form, 'q=second+coming+of+christ+%26+light');
    assert.ok(webCalls().every(c => c.host === primary && c.signed && c.html && c.method === 'GET'));
    assert.equal((await search(webQuery)).recommended.hash, 'a05bdf');
    assert.equal(webCalls().length, 2, 'repeat uses normalized books');
    check('General Search GET, canonical redirect, filtered cards and no page tokens');
    for (mode of ['web-redirect', 'web-path', 'web-loop', 'web-check', 'web-limited']) {
      clock += 180000;
      const failed = await search('Uncached ' + mode);
      assert.equal(failed.sourceStatus.zlibrary.errorCode, mode === 'web-limited' ? 'ZLIB_RATE_LIMITED' : 'ZLIB_SEARCH_DEGRADED');
      assert.ok(webCalls().length >= 1 && webCalls().length <= (mode === 'web-loop' ? 3 : 1));
      const before = webCalls().length;
      await search('Next ' + mode);
      assert.equal(webCalls().length, before, 'unavailable General Search backs off');
    }
    assert.ok(!calls.some(c => c.host === 'outside.test' || c.endpoint.startsWith('account/')));
    check('General Search rejects unsafe redirects, verification and rate limits with a cooldown');
    mode = 'web-stall';
    clock += 180000;
    const stopped = new AbortController();
    const stalled = search('Cancel web search', 'en', stopped.signal).catch(e => e.name);
    await until(() => webCalls().length);
    stopped.abort();
    assert.equal(await stalled, 'AbortError');
    await until(() => webCalls()[0].cancelled);
    check('last disconnect cancels the web response body');
    mode = 'healthy';
    await search('Connected');
    assert.ok(signed.includes('Connected'));
    __test.updateSettingsCache({});
    assert.equal((await request('/api/search', { query: 'Connected', sources: ['zlibrary'] })).status, 409);
    __test.updateSettingsCache(policy);
    mode = 'login';
    const expired = await search('Expired');
    assert.equal(expired.sourceStatus.zlibrary.errorCode, 'ZLIB_AUTH_EXPIRED');
    assert.equal((await search('Connected')).sourceStatus.zlibrary.errorCode, 'ZLIB_AUTH_EXPIRED');
    check('session expiry clears previously successful searches');
    await zlib.disconnect();
    const previous = signed.length;
    const guest = await search('Connected');
    assert.equal(guest.sourceStatus.zlibrary.errorCode, 'ZLIB_SEARCH_LOGIN_REQUIRED');
    assert.equal(guest.totalWorks, 0);
    assert.equal(signed.length, previous);
    assert.deepEqual(leaks, []);
    assert.deepEqual(missingSource, []);
    check('identify the client, bind the session to its issuer and drop cached books on disconnect');
    const sources = await (await request('/api/search/sources')).json();
    assert.ok(!sources.sources.some(source => source.id === 'annas'));
    assert.equal((await request('/api/search', { query: 'old', sources: ['annas'] })).status, 400);
    for (const source of ['annas', undefined]) {
      assert.equal((await request('/api/download', { hash: book.hash, filename: 'x.epub', source })).status, 400);
    }
    check('Anna retired, invalid downloads rejected and policy enforced before cache');
    report.passed = true;
  } finally {
    report.maxConcurrentRequests = maxActive;
    report.requests = calls;
    for (const server of [appServer, upstream]) {
      server?.closeAllConnections();
      server?.close();
    }
    await fs.rm(root, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await fs.mkdir(output, { recursive: true });
  const target = path.join(output, baseline ? 'baseline.json' : 'verified.json');
  await fs.writeFile(target, JSON.stringify(report, null, 2));
  console.log(target, report.timings);
  if (report.passed && !baseline) console.log(`${report.checks.length} passed`);
});
