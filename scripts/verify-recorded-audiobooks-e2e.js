'use strict';

// One real Xandrio instance, synthetic books, the project's speech fixture,
// actual media tools, and deterministic replies at the external HTTP boundary.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawn, execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { checkDiscovery, checkTransfer } = require('./lib/check-recording-speed');

const root = path.resolve(__dirname, '..');
const token = 'recording-test-only';
const config = '/api/audiobooks/config';
const search = '/api/audiobooks/search';
const add = '/api/audiobooks/import';
const credentials = { apiKey: 'only-a-test-torbox-key', manifestUrl: 'https://addon.example/private/manifest.json', autoSearch: true };
const forbidden = /only-a-test|addon\.example\/private|topsecret|never-public|private body|cdn\.example|tb-cdn\.earth|jackets\.example|a{40}|b{40}|d{40}|e{40}|auth_id/;

async function until(check, name) {
  for (let i = 0; i < 200; i++) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + name);
}

async function checkSeries({ mode, trace, look, finish, json, request, headers, dir }) {
  await mode('series-dune');
  const start = (await trace()).length;
  for (const [query, first] of [['Dune', 1], ['Dune Messiah', 2], ['Children of Dune', 3],
    ['Dune Children of Dune', 3], ['Dune Book 5', 5]]) {
    const { results, requests } = await look({ query }, true);
    assert.equal(results[0]?.volume, first, query);
    assert(results[0].directMatch && !results[0].recommended && results[0].selection, query);
    assert.equal(requests.length, 0);
    if (query === 'Dune') {
      assert.deepEqual(results.map(r => r.volume), [1, 2, 3, 4, 5, 6]);
      assert(results.every(r => r.directMatch));
    } else assert.deepEqual(results.filter(r => r.directMatch).map(r => r.volume), [first]);
  }
  const chosen = (await look({ query: 'Dune book 3' }, true)).results[0];
  assert.doesNotMatch((await trace()).slice(start), /createtorrent|requestdl/);
  await json(add, 'POST', { selection: chosen.selection }, 409);
  const added = await finish(await json(add, 'POST', { selection: chosen.selection, confirmSet: true }, 202));
  assert.equal((await json('/api/book/' + added)).book.title, 'Children of Dune');
  assert.deepEqual((await trace()).slice(start).match(/file \d+/g), ['file 3'], 'only the selected volume transfers');
  await json('/api/book/' + added, 'DELETE');
  const query = { query: 'Quiet City' };
  await mode('series');
  let offset = (await trace()).length;
  const { results } = await look(query, true);
  assert.deepEqual(results.map(r => [r.title, r.volume, r.fileCount]), [
    ['Quiet City and the River', 1, 1], ['Quiet City and the Sea', 2, 2], ['Quiet City and the Mystery of the Silver Moon', 3, 1]
  ]);
  assert(results.every(r => r.author === 'Mira Reed' && r.selection && r.source === 'stremio' && r.format === 'M4B'));
  assert.equal(new Set(results.map(r => r.selection)).size, 3);
  assert(results.every(r => r.directMatch), 'a series search keeps every volume');
  for (const text of ['Quiet City mystery of silver moon', 'Mystery of the Silver Moon', 'Quiet City and the Mystery of Silver Moon']) {
    const matches = await look({ query: text }, true);
    assert.deepEqual(matches.results.map(r => [r.volume, r.directMatch]), [[3, true], [1, false], [2, false]], text);
  }
  const near = await look({ query: 'Quiet amber fox' }, true);
  assert(near.results.length && near.results.every(item => item.directMatch === false), 'only related recordings');
  assert.doesNotMatch((await trace()).slice(offset), /createtorrent|requestdl/);
  assert.doesNotMatch(JSON.stringify(results), /Set\/|Pt\.? [12]\.m4b/);
  await mode('series-prefix');
  const shortened = await look({ query: 'Quiet City Mystery of Silver Moon' }, true);
  assert.deepEqual(shortened.results.map(item => item.volume), [3, 1, 2]);
  await mode('series');
  const choice = results[1];
  const addVolume = () => json(add, 'POST', { selection: choice.selection, confirmSet: true }, 202);
  await json(add, 'POST', { selection: choice.selection }, 409);
  assert(choice.bytes < 1024 ** 2);
  for (const scenario of ['series-prefix', 'series-direct-down', 'series-prefix-down', 'series']) {
    await mode(scenario);
    const before = (await trace()).length;
    const exact = await look({ query: choice.title }, true);
    assert.deepEqual(exact.results.map(r => r.title), [choice.title], scenario);
    assert.equal(exact.results[0].volume, 2);
    assert.equal(exact.results[0].fileCount, 2);
    assert.equal((await trace()).slice(before).match(/\/stream\/audiobook\//g)?.length, 1, 'deduplicate the set before checking details');
    if (scenario === 'series-prefix-down') assert.deepEqual(exact.warnings, []);
  }
  assert.deepEqual((await look({ query: 'Quiet City and the Desert' }, true)).results, [], 'never substitute adjacent books');
  for (const scenario of ['series-direct-late', 'series-prefix-late']) {
    await mode(scenario);
    const response = await request(search, 'POST', { query: choice.title }, { ...headers,
      Accept: 'application/x-ndjson, application/json', 'Cache-Control': 'no-cache' });
    assert.match(response.headers.get('content-type'), /^application\/x-ndjson/, scenario);
    await fs.writeFile(path.join(dir, 'release-' + scenario), '');
    const frames = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
    assert(frames[0].partial && !frames.at(-1).partial);
    assert(frames[0].results[0].selection);
    for (const frame of frames) {
      assert.deepEqual(frame.results.map(item => item.title), [choice.title]);
      assert.equal(frame.results[0].selection, frames[0].results[0].selection);
    }
    assert.doesNotMatch((await trace()).slice(offset), /cancelled series-/);
  }
  for (const scenario of ['series-limit', 'series-limit-no-set']) {
    await mode(scenario);
    const before = (await trace()).length;
    await look({ query: choice.title }, true);
    const calls = (await trace()).slice(before);
    assert.equal(calls.match(/\/stream\/audiobook\//g)?.length, 10);
    assert.equal(calls.match(/\/stream\/audiobook\/set-/g)?.length || 0, scenario === 'series-limit' ? 2 : 0);
  }
  await mode('series');
  assert.equal((await look({ bookId: 'quiet' }, true)).results.length, 0, 'no series recommendation for the wrong title');
  assert.doesNotMatch((await trace()).slice(offset), /createtorrent|requestdl/);
  for (const fault of ['series-cache-changed', 'series-changed', 'series-id-collision']) {
    await mode(fault);
    offset = (await trace()).length;
    await finish(await addVolume(), 'failed');
    assert.doesNotMatch((await trace()).slice(offset), /requestdl/);
    if (fault === 'series-cache-changed') assert.doesNotMatch((await trace()).slice(offset), /createtorrent/);
  }
  await mode('series');
  offset = (await trace()).length;
  const id = await finish(await addVolume());
  const log = (await trace()).slice(offset);
  assert.equal(log.match(/createtorrent/g)?.length, 1);
  assert.deepEqual(log.match(/file \d+/g)?.sort(), ['file 3', 'file 6'], 'only the selected book transfers');
  const { book, chapters } = await json('/api/book/' + id);
  assert.equal(book.title, choice.title);
  assert.deepEqual(chapters.map(ch => ch.title), ['Dawn', 'Evening', 'Night', 'Midnight']);
  await mode('series-account');
  const short = await look({ query: 'quiet city mystery of silver moon' }, true);
  assert.deepEqual(short.results.map(r => [r.source, r.volume, r.directMatch]),
    [['torbox', 3, true], ['torbox', 1, false], ['torbox', 2, false]]);
  const local = (await look(query, true)).results;
  assert.equal(local.length, 3);
  assert(local.every(r => r.source === 'torbox'));
  assert.equal(local[1].recordingId, id);
  assert(local[0].selection && local[2].selection && !local[1].selection);
  await json(config, 'PUT', { catalog: 'none' });
  offset = (await trace()).length;
  const saved = await look({ query: choice.title }, true);
  assert.deepEqual(saved.results.map(item => item.recordingId), [id]);
  assert.doesNotMatch((await trace()).slice(offset), /catalog\/audiobook|\/stream\/audiobook|createtorrent|requestdl/);
  await json('/api/book/' + id, 'DELETE');
  await mode('series-standalone');
  const standalone = await look({ query: 'Harry Potter Order of Phoenix' }, true);
  assert.deepEqual(standalone.results.map(item => item.title), ['Harry Potter and the Order of the Phoenix']);
  assert.equal(standalone.results[0].directMatch, true);
  await mode('series-eight');
  const directSet = await look({ query: 'Harry Potter Order of Phoenix' }, true);
  assert.deepEqual(directSet.results.map(item => item.volume), [5, 1, 2, 3, 4, 6, 7, 8]);
  assert.deepEqual(directSet.results.filter(item => item.directMatch).map(item => item.volume), [5]);
  assert.equal(new Set(directSet.results.map(item => item.selection)).size, 8);
  await mode('series-long');
  const broad = await look({ query: 'Harry Potter' }, true);
  assert.deepEqual(broad.results.map(item => item.volume), Array.from({ length: 14 }, (_, i) => i + 1));
  for (const query of ['Harry Potter and the Order of the Phoenix', 'Harry Potter Order of Phoenix',
    'Harry Potter and the Order of Phoenix', 'Harry Potter order opf phoenix']) {
    const response = await look({ query }, true);
    const expected = query === 'Harry Potter and the Order of the Phoenix' ? [5]
      : [5, ...broad.results.map(item => item.volume).filter(volume => volume !== 5)];
    assert.deepEqual(response.results.map(item => item.volume), expected, query);
    assert.deepEqual(response.results.filter(item => item.directMatch).map(item => item.volume), [5], query);
    assert.equal(response.results[0].recommended, false);
  }
  assert.deepEqual((await look({ query: 'Harry Potter and the Order of the Moon' }, true)).results, []);
  await mode('');
  console.log('PASS individual books from a cached set, revalidation, ordered parts, account deduplication and reuse');
}

async function seed(dir) {
  const cache = path.join(dir, 'cache');
  await fs.mkdir(cache);
  const file = path.join(cache, 'quiet.xbook.json');
  const metadata = { title: 'The Quiet City', author: 'Mira Reed', language: 'en' };
  const chapters = [{ title: 'A window', type: 'chapter', text: 'A window was open. The city was quiet.' }];
  await fs.writeFile(file, JSON.stringify({ _xbookVersion: 2, metadata, chapters }));
  const coverPath = path.join(cache, 'quiet_cover.jpg');
  await fs.copyFile(path.join(root, 'test/fixtures/scenarios/covers/cover-driftwood.jpg'), coverPath);
  await fs.writeFile(path.join(dir, 'books.json'), JSON.stringify({ quiet: {
    ...metadata, id: 'quiet', path: file, chapterCount: 1, coverPath, coverCheckedAt: new Date().toISOString()
  } }));
  const operatorPolicy = { version: 1, acknowledgedAt: new Date().toISOString(), unverifiedSourcesEnabled: false };
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ operatorPolicy, premiumPrepEnabled: false, voice: 'kokoro:af_heart' }));
  await fs.writeFile(path.join(dir, 'shelves.json'), JSON.stringify({ users: { default: { books: { quiet: { addedAt: new Date().toISOString() } } } } }));
  await fs.writeFile(path.join(dir, 'mode'), '');
  await fs.writeFile(path.join(dir, 'requests'), '');
  const wav = path.join(root, 'tts-benchmark-samples/kokoro-af-heart.wav');
  const meta = path.join(dir, 'metadata.txt');
  await fs.writeFile(meta, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=3000\ntitle=Dawn\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=3000\nEND=8000\ntitle=Evening\n');
  const encode = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', wav, ...args]);
  encode('-i', meta, '-map_metadata', '1', '-map_chapters', '1', '-t', '8', '-c:a', 'aac', '-f', 'mp4', path.join(dir, 'voice.m4b'));
  const second = (await fs.readFile(meta, 'utf8')).replace('Dawn', 'Night').replace('Evening', 'Midnight');
  await fs.writeFile(meta, second);
  encode('-i', meta, '-map_metadata', '1', '-map_chapters', '1', '-t', '8', '-c:a', 'aac', '-f', 'mp4', path.join(dir, 'second.m4b'));
  encode('-t', '4', '-c:a', 'libmp3lame', path.join(dir, 'voice.mp3'));
  encode('-t', '8', path.join(dir, 'generated.wav'));
}

async function main(group) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-recordings-'));
  let child, origin, log = '';
  const spoken = [];
  const speech = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"ok":true}');
    }
    if (req.url !== '/tts') return res.writeHead(404).end();
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      spoken.push(JSON.parse(body).text);
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      require('node:fs').createReadStream(path.join(dir, 'generated.wav')).pipe(res);
    });
  });
  const mode = value => fs.writeFile(path.join(dir, 'mode'), value);
  const trace = () => fs.readFile(path.join(dir, 'requests'), 'utf8');
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const request = (route, method = 'GET', body, custom = headers) => fetch(origin + route, {
    method, headers: custom, body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
  });
  async function json(route, method = 'GET', body, expected, custom) {
    const res = await request(route, method, body, custom);
    const text = await res.text();
    assert.doesNotMatch(text, forbidden);
    assert(!text.includes(dir));
    assert(expected ? res.status === expected : res.ok, `${route} returned ${res.status} ${text.slice(0, 280)}`);
    return JSON.parse(text);
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    try { await exit; } finally { clearTimeout(timer); }
  }
  async function start() {
    await stop();
    const server = http.createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = String(server.address().port);
    await new Promise(resolve => server.close(resolve));
    origin = 'http://127.0.0.1:' + port;
    child = spawn(process.execPath, ['--require', './test/fixtures/recorded-provider.cjs', 'server.js'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: {
        ...process.env, PORT: port, HOST: '127.0.0.1', DATA_DIR: dir, CACHE_DIR: path.join(dir, 'cache'),
        XANDRIO_TOKEN: token, XANDRIO_VOICE_PROVIDERS: 'kokoro', RATE_LIMIT_WINDOW: '100',
        AUDIBLE_COVER_PROXY_URL: 'http://cover-proxy.example:8888',
        KOKORO_AUTO_START: 'false', CHATTERBOX_AUTO_START: 'false', MOSS_NANO_AUTO_START: 'false',
        KOKORO_TTS_URL: `http://127.0.0.1:${speech.address().port}`
      }
    });
    for (const pipe of [child.stdout, child.stderr]) pipe.on('data', b => { log += b; });
    await until(async () => {
      if (child.exitCode !== null) throw new Error('App exited during startup');
      return request('/api/library').then(r => r.ok, () => false);
    }, 'app startup');
  }
  const policy = enabled => json('/api/legal/operator-policy', 'PUT', { acknowledged: true, unverifiedSourcesEnabled: enabled });
  const look = (body = { bookId: 'quiet' }, fresh = false) => json(search, 'POST', body, 200,
    fresh ? { ...headers, 'Cache-Control': 'no-cache' } : headers);
  const begin = selection => json(add, 'POST', { selection }, 202);
  async function finish({ jobId }, expected = 'complete') {
    const job = await until(async () => {
      const value = await json(`/api/download/${jobId}/status`);
      return value.status !== 'running' && value;
    }, 'import ' + jobId);
    assert.equal(job.status, expected, JSON.stringify(job));
    return job.result?.bookId;
  }
  try {
    await seed(dir);
    speech.listen(0, '127.0.0.1');
    await once(speech, 'listening');
    await start();
    assert.equal((await request(config, 'GET', undefined, {})).status, 401);
    assert.equal((await json(config)).configured, false);
    await json(search, 'POST', { bookId: 'quiet' }, 409);
    await json(config, 'PUT', credentials, 409);
    assert.equal(await trace(), '');
    await policy(true);
    if (process.argv.includes('--series-only')) {
      await json(config, 'PUT', credentials);
      return await checkSeries({ mode, trace, look, finish, json, request, headers, dir });
    }
    if (process.argv.includes('--benchmark-play') || process.argv.includes('--first-play-only')) {
      await require('./lib/benchmark-first-play')({ dir, origin, headers, json, request, mode, trace, credentials, until },
        process.argv.includes('--first-play-only'));
      return;
    }
    if (process.argv.includes('--benchmark-request')) {
      // Use real timers, including the old two-minute polling ceiling. The
      // same simulated release becomes ready at the same time on both builds.
      await json(config, 'PUT', { ...credentials, catalog: 'audiobookbay' });
      await mode('request-wait');
      const { requests } = await look({ query: 'Jack Kerouac' });
      const { selection } = requests.find(row => row.title === 'Big Sur');
      const job = await json(add, 'POST', { selection, confirmRequest: true }, 202);
      await until(async () => (await trace()).includes('torrents/myitem'), 'first download check');
      const started = performance.now();
      await delay(135000);
      await mode('request-near');
      await delay(10000);
      await mode('request-done');
      const ready = performance.now();
      while (!(await trace()).includes('torrents/requestdl')) {
        assert(performance.now() - ready < 125000, 'a ready download should be picked up');
        await delay(50);
      }
      const pickedUp = performance.now();
      const id = await finish(job);
      const audio = await request('/api/audio/' + id + '/0', 'GET', undefined, { ...headers, Range: 'bytes=0-511' });
      assert.equal(audio.status, 206);
      assert.equal((await audio.arrayBuffer()).byteLength, 512);
      assert.equal((await trace()).match(/createtorrent/g)?.length, 1);
      console.log(JSON.stringify({ simulatedTransferMs: Math.round(ready - started),
        pickupMs: Math.round(pickedUp - ready), playableAfterReadyMs: Math.round(performance.now() - ready),
        providerChecks: (await trace()).match(/torrents\/myitem/g)?.length }));
      return;
    }
    if (process.argv.includes('--benchmark-results')) {
      await require('./lib/benchmark-recording-results')({ origin, headers, json, mode, trace, credentials, look, begin, finish });
      return;
    }
    if (process.argv.includes('--benchmark')) {
      await require('./lib/benchmark-recordings')({ dir, request, headers, json, mode, trace, credentials });
      return;
    }
    const checkRequests = () => require('./lib/check-recording-requests')({
      dir, mode, look, json, trace, start, finish, until, policy, credentials, headers
    });
    if (process.argv.includes('--requests-only')) return await checkRequests();
    const checkSeeders = () => require('./lib/check-recording-seeders')({
      mode, json, look, request, headers, trace, credentials, until
    });
    if (process.argv.includes('--seeders-only')) return await checkSeeders();
    const checkCatalogs = () => require('./lib/check-audiobook-catalogs')({ dir, mode, trace, look, json, finish, credentials, request, headers });
    if (process.argv.includes('--catalogs-only')) return await checkCatalogs();
    // Catalog and transfer checks can use a fresh instance. Keep the CLI
    // and browser run end to end, and let the suite runner schedule these
    // independently within its normal job and timeout limits.
    async function checkSources() {
      await json(config, 'PUT', credentials);
      await checkSeries({ mode, trace, look, finish, json, request, headers, dir });
      await json(config, 'DELETE');
      await checkSeeders();
      await checkRequests();
      await checkCatalogs();
    }
    async function checkFirstPlay() {
      // First play replaces these files. The full CLI reuses them below.
      const samples = ['voice.m4b', 'voice.mp3'].map(name => path.join(dir, name));
      const originalSamples = await Promise.all(samples.map(file => fs.readFile(file)));
      await require('./lib/benchmark-first-play')({ dir, origin, headers, json, request, mode, trace, credentials, until }, true);
      await Promise.all(samples.map((file, i) => fs.writeFile(file, originalSamples[i])));
      await json(config, 'DELETE');
    }
    async function checkTrace() {
      assert.doesNotMatch(log, forbidden);
      assert.deepEqual((await trace()).split('\n').filter(line => /UNEXPECTED|LEAK/.test(line)), []);
    }
    if (group === 'sources') {
      await checkSources();
      await checkTrace();
      console.log('12 passed, 0 failed');
      return;
    }
    if (group === 'first-play') {
      await checkFirstPlay();
      await checkTrace();
      console.log('3 passed, 0 failed');
      return;
    }
    for (const manifestUrl of [
      `https://addon.example/${credentials.apiKey}/manifest.json`,
      'http://addon.example/manifest.json', 'https://127.0.0.1/manifest.json',
      'https://addon.example:8080/private/manifest.json', 'https://intranet/manifest.json',
      'https://user@example.org/private/manifest.json', 'https://1.1.1.1/manifest.json',
      'https://addon.example/private/manifest.json?secret=1', [credentials.manifestUrl]
    ]) {
      await json(config, 'PUT', { ...credentials, manifestUrl }, 400);
    }
    assert.equal(await trace(), '', 'Invalid manifests must be rejected before contacting any provider');
    await json(config, 'PUT', { ...credentials, manifestUrl: 'https://mixed.example/manifest.json' }, 400);
    assert.doesNotMatch(await trace(), /mixed\.example/);
    await json(config, 'PUT', { ...credentials, manifestUrl: 'https://addon.example/redirect/manifest.json' }, 400);
    assert.doesNotMatch(await trace(), /GET addon\.example \/private\/manifest/);
    assert.equal((await json(config)).configured, false);
    await json(config, 'PUT', { ...credentials, apiKey: 'invalid-torbox-token' }, 400);
    const custom = { ...credentials, manifestUrl: 'stremio://addon.example:443/private/manifest.json' };
    assert.equal((await json(config, 'PUT', custom)).catalogConfigured, true);
    await checkDiscovery({ dir, request, headers, json, mode, trace, until, forbidden, credentials });
    console.log('PASS custom catalog validation, mixed DNS refusal, no redirects and pinned HTTPS');
    assert.equal((await json(config)).enabled, true);
    assert.equal((await fs.stat(path.join(dir, 'audiobooks.json'))).mode & 0o077, 0);
    await json(add, 'POST', { url: 'https://example.com', selection: 'made-up' }, 409);
    await json(search, 'POST', { bookId: 'quiet', query: 'override' }, 400);
    await json(search, 'POST', { bookId: 'missing' }, 404);
    const original = (await json('/api/book/quiet')).book;
    const originalPlace = { bookId: 'quiet', chapterStructureKey: original.chapterStructureKey, chapterIndex: 0, timestamp: 3 };
    await json('/api/position', 'POST', originalPlace);
    await json('/api/bookmarks', 'POST', { ...originalPlace, note: 'original' });
    const match = await look();
    assert.equal(match.results.length, 1, JSON.stringify(match));
    const [first] = match.results;
    assert(first.recommended && first.selection && first.source === 'stremio');
    assert.equal(first.narrator, 'Lane West');
    assert.doesNotMatch(await trace(), /createtorrent|requestdl|UNEXPECTED|LEAK|abb(%3A|:)[1234]/);
    await mode('slow-search');
    const beforeSlow = (await trace()).length;
    const slow = request(search, 'POST', { bookId: 'quiet' }, { ...headers, 'Cache-Control': 'no-cache' });
    await until(async () => (await trace()).slice(beforeSlow).includes('/private/catalog/'), 'in-flight search');
    await policy(false);
    assert.equal((await slow).status, 409);
    assert.match(await trace(), /cancelled search/);
    await json(add, 'POST', { selection: first.selection }, 409);
    assert.equal((await request(first.coverUrl)).status, 404);
    assert.doesNotMatch(await trace(), /jackets\.example/);
    await policy(true);
    await mode('cache-object');
    assert.equal((await json(config, 'PUT', { catalog: 'audiobookbay', autoSearch: false })).catalog, 'audiobookbay');
    const beforeAuto = await trace();
    await json(search, 'POST', { bookId: 'quiet', automatic: true }, 409);
    assert.equal(await trace(), beforeAuto);
    assert.equal((await look()).results[0].recommended, true);
    assert.match(await trace(), /audiobookbay-stremio.*\/private\/stream/);
    const author = { query: 'Ayn Rand' };
    await mode('slow-details');
    const beforeDetails = (await trace()).length;
    const surviving = await look(author);
    assert.deepEqual(surviving.results.map(item => item.title), ['Atlas Shrugged']);
    assert(surviving.warnings.length);
    assert.match((await trace()).slice(beforeDetails), /cancelled detail/);
    assert.equal(surviving.unavailable.length, 7);
    assert(surviving.unavailable.every(item => item.reason === 'unchecked' && !item.selection));
    await mode('miss');
    const unavailable = await look(author);
    assert.deepEqual(unavailable.results, []);
    assert.equal(unavailable.unavailable.length, 8);
    assert(unavailable.unavailable.every(item => item.reason === 'uncached' && !item.selection));
    await mode('cache-down');
    const outage = await look(author);
    assert(outage.warnings.length && outage.unavailable.every(item => item.reason === 'unchecked'));
    assert.deepEqual(outage.results, []);
    assert.equal(outage.requests.length, 8, 'a failed cache check still permits an explicit request for an identified recording');
    await mode('cache-blip');
    const beforeBlip = (await trace()).length;
    const recovered = await look(author, true);
    assert.deepEqual(recovered.warnings, []);
    assert.deepEqual(recovered.results.map(r => r.title), ['Atlas Shrugged']);
    assert.equal((await trace()).slice(beforeBlip).match(/checkcached/g)?.length, 2);
    assert.doesNotMatch((await trace()).slice(beforeBlip), /createtorrent|requestdl/);
    console.log('PASS slow catalog details preserve a ready recording and distinguish cache misses from failures');

    await mode('');
    // Load the exact file format used before multi-catalog connections.
    await stop();
    const configFile = path.join(dir, 'audiobooks.json');
    const oldConnection = JSON.stringify({ ...credentials, catalogId: 'latest', autoSearch: false });
    await fs.writeFile(configFile, oldConnection, { mode: 0o600 });
    await start();
    assert.equal((await json(config)).catalog, 'custom');
    const previousOffset = (await trace()).length;
    assert.equal((await look(author)).results.length, 2);
    assert.doesNotMatch((await trace()).slice(previousOffset), /audiobookbay-stremio/);
    assert.equal(await fs.readFile(configFile, 'utf8'), oldConnection);
    await json(config, 'PUT', { catalog: 'all', manifestUrl: '' });
    console.log('PASS existing single catalog keeps its scope until explicitly changed');
    const preset = await json(config, 'PUT', { catalog: 'all' });
    assert.equal(preset.customConfigured, false);
    assert.equal((await look(author)).results.length, 1);
    await json(config, 'PUT', { catalog: 'all', manifestUrl: 'https://127.0.0.1/manifest.json' }, 400);
    await json(config, 'PUT', { catalog: 'custom', manifestUrl: credentials.manifestUrl });
    const all = await json(config, 'PUT', { catalog: 'all' });
    assert.equal(all.customConfigured, true);
    assert.equal(all.catalog, 'all');
    await start();
    assert.deepEqual(await json(config), all);
    const offset = (await trace()).length;
    const both = await look(author);
    const calls = (await trace()).slice(offset);
    assert.match(calls, /GET addon\.example \/private\/catalog/);
    assert.match(calls, /GET audiobookbay-stremio.*\/private\/catalog/);
    assert.equal(calls.match(/downloads\/search/g)?.length, 1);
    assert.equal(calls.match(/torrents\/checkcached/g)?.length, 1);
    assert.deepEqual(both.results.map(x => x.title).sort(), ['Atlas Shrugged', 'The Fountainhead']);
    assert.deepEqual(both.results.map(x => x.catalog).sort(), ['audiobookbay', 'custom']);
    assert.equal(both.unavailable.length, 6);
    const atlas = both.results.find(x => x.title === 'Atlas Shrugged');
    const unsafePoster = both.results.find(x => x.title === 'The Fountainhead');
    assert.match(atlas.coverUrl, /^\/api\/search-cover\/[a-f0-9]{32}$/);
    assert(!both.unavailable.some(item => item.coverUrl));
    assert.doesNotMatch(calls, /jackets\.example/);
    const coverResponse = await request(atlas.coverUrl);
    assert.equal(coverResponse.status, 200);
    assert.deepEqual(Buffer.from(await coverResponse.arrayBuffer()), await fs.readFile(path.join(root, 'public/icon-512.png')));
    assert.equal((await request(atlas.coverUrl)).status, 200);
    assert.equal((await request(unsafePoster.coverUrl)).status, 404);
    const coverTrace = (await trace()).slice(offset);
    assert.equal(coverTrace.match(/jackets\.example \/atlas\.png/g)?.length, 1);
    assert.doesNotMatch(coverTrace, /mixed\.example|request\.png|LEAK/);
    await mode('unsafe-cover');
    const guarded = (await look(author, true)).results.find(x => x.title === 'Atlas Shrugged');
    assert.equal((await request(guarded.coverUrl)).status, 404);
    assert.doesNotMatch(await trace(), /LEAK/);
    console.log('PASS server-side cover retrieval, cache reuse and private-address rejection');
    await mode('custom-down');
    const singleCatalog = await look(author, true);
    assert.deepEqual(singleCatalog.results.map(x => x.title), ['Atlas Shrugged']);
    assert.match(singleCatalog.warnings.join(' '), /custom/i);
    assert.doesNotMatch(await trace(), /createtorrent|requestdl|UNEXPECTED|LEAK/);
    await mode('');
    await json(config, 'PUT', { catalog: 'custom', manifestUrl: 'stremio://addon.example/films/manifest.json' }, 400);
    await json(config, 'PUT', { catalog: 'custom', manifestUrl: 'stremio://addon.example/books/v1/manifest.json' });
    assert.deepEqual((await look(author)).results.map(r => r.title), ['Atlas Shrugged']);
    await mode('direct-only');
    const directLink = await look(author, true);
    assert.equal(directLink.results.length, 0);
    assert.match(directLink.warnings.join(' '), /no files/i);
    await mode('');
    const sameOffset = (await trace()).length;
    await json(config, 'PUT', { catalog: 'all', manifestUrl: 'stremio://audiobookbay-stremio.obamarama.workers.dev/manifest.json' });
    assert.deepEqual((await look(author)).results.map(r => r.title), ['Atlas Shrugged']);
    const same = (await trace()).slice(sameOffset);
    assert.equal(same.match(/\/manifest\.json/g)?.length, 1);
    assert.equal(same.match(/\/catalog\/audiobook\//g)?.length, 1);
    assert.equal(same.match(/\/stream\/audiobook\//g)?.length, 8);
    assert.doesNotMatch(same, /createtorrent|requestdl|UNEXPECTED|LEAK/);
    console.log('PASS Stremio base paths, escaped IDs, duplicate preset and rejection of film and direct streaming sources');
    await json(config, 'PUT', { catalog: 'audiobookbay' });
    assert.equal((await json(config)).customConfigured, false);
    console.log('PASS all sources, saved custom catalog, restart, deduplication and independent failure');
    await mode('account-match');
    const duplicateSources = await look();
    assert.equal(duplicateSources.results.length, 1);
    assert.equal(duplicateSources.results[0].source, 'torbox');
    assert.equal(duplicateSources.results[0].narrator, 'Lane West');
    assert.equal((await look({ query: 'The Quiet City' })).results[0].author, 'Mira Reed');
    assert.equal((await json(config, 'PUT', { catalog: 'none' })).catalogConfigured, false);
    assert.deepEqual((await look({ query: 'the quiet city a story about a window and a room in a town' })).warnings, []);
    assert.deepEqual((await look({ query: '城'.repeat(230) })).warnings, []);
    await mode('possible');
    const tentative = (await look()).results[0];
    assert.equal(tentative.recommended, false);
    assert(!tentative.author);
    await json(config, 'PUT', credentials);
    await json(add, 'POST', { selection: first.selection }, 409);
    console.log('PASS opt-in, credential handling, search, filtering, stale and forged choices');

    await mode('addon-down');
    const partial = await look({ query: 'Along the River' });
    assert.equal(partial.results.length, 1);
    assert(partial.warnings.length);
    assert.equal(partial.results[0].fileCount, 3);
    await mode('pipeline');
    const separate = await finish(await begin(partial.results[0].selection));
    const ordered = await json('/api/book/' + separate);
    assert.deepEqual(ordered.chapters.map(c => c.title), ['Chapter 1', 'Chapter 2', 'Chapter 10']);
    assert.deepEqual((await trace()).match(/file \d+/g), ['file 2', 'file 1', 'file 0']);
    assert.equal((await json('/api/library')).books.length, 2);
    assert.equal((await request('/api/audio/' + separate + '/0', 'HEAD')).headers.get('content-type'), 'audio/mpeg');
    console.log('PASS standalone TorBox download, partial failure and natural file order');

    await mode('account-down');
    await json(config, 'PUT', credentials);
    const otherSide = await look();
    assert(otherSide.warnings.length && otherSide.results.length === 1);
    await mode('miss');
    await finish(await begin(otherSide.results[0].selection), 'failed');
    assert.doesNotMatch(await trace(), /createtorrent/);
    for (const fault of ['changed', 'private', 'truncated', 'broken', 'hold', 'disconnect',
      'cdn-lookalike', 'cdn-encoded', 'cdn-path', 'cdn-port', 'cdn-duplicate', 'cdn-http', 'cdn-redirect']) {
      await mode('');
      const { selection } = (await look()).results[0];
      await mode(fault === 'disconnect' ? 'hold' : fault);
      const before = (await trace()).length;
      const job = await begin(selection);
      const cancel = fault === 'hold' || fault === 'disconnect';
      if (cancel) {
        await until(async () => (await trace()).slice(before).includes('cdn.example'), 'download to cancel');
        assert.equal((await begin(selection)).jobId, job.jobId);
        if (fault === 'disconnect') await json(config, 'DELETE');
        else await json(`/api/download/${job.jobId}/cancel`, 'POST', {});
      }
      await finish(job, cancel ? 'cancelled' : 'failed');
      if (fault.startsWith('cdn-')) {
        const calls = (await trace()).slice(before);
        assert.match(calls, /torrents\/requestdl/);
        assert.doesNotMatch(calls, /LEAK|other\.example|UNEXPECTED/);
        if (fault === 'cdn-redirect') assert.match(calls, /GET node\.region\.tb-cdn\.earth \/dld\//);
        else assert.doesNotMatch(calls, /GET node\./);
      }
      if (fault === 'disconnect') await json(config, 'PUT', credentials);
      if (fault === 'changed') {
        assert.doesNotMatch((await trace()).slice(before), /requestdl/);
        await mode('miss');
        assert.equal((await look()).results.length, 0, 'a failed import must evict outdated search results');
      }
      assert.equal((await json('/api/library')).books.length, 2);
    }
    console.log('PASS lost cache, changed files, private CDN, bad bytes, cancellation and duplicate jobs');

    await mode('');
    await checkTransfer({ dir, mode, trace, look, begin, finish, until, json, request, headers });
    await mode('cdn-token');
    const choice = (await look(undefined, true)).results[0];
    assert.equal((await request(choice.coverUrl)).status, 200);
    const beforeToken = (await trace()).length;
    const recording = await finish(await begin(choice.selection));
    assert.match((await trace()).slice(beforeToken), /GET node\.region\.tb-cdn\.earth \/dld\//);
    const storedCover = await request('/api/cover/' + recording + '?size=original');
    assert.deepEqual(Buffer.from(await storedCover.arrayBuffer()), await fs.readFile(path.join(root, 'public/icon-512.png')));
    const { book, chapters } = await json(`/api/book/${recording}?playback=1`);
    assert.equal(book.recordingFor, 'quiet');
    assert(book.hasCover);
    assert.equal(book.sourceFormat, 'Audiobook');
    assert.equal(book.sourceProvenance.rightsStatus, 'unverified');
    assert.deepEqual(chapters.map(c => c.title), ['Dawn', 'Evening']);
    assert(chapters.every(c => !Object.hasOwn(c, 'text')));
    assert(Math.abs(book.totalDuration - 8) < 0.2);
    assert.equal((await json('/api/book/quiet')).book.recordingId, recording);
    assert.equal((await json('/api/library')).books.find(b => b.id === 'quiet').recordingId, recording);
    assert.equal((await look()).recordingId, recording);
    assert.equal((await json('/api/narration/' + recording)).voiceId, 'recorded');
    await json('/api/narration/' + recording, 'POST', { voiceId: 'kokoro:af_heart' }, 409);
    assert.equal((await json('/api/narration/quiet')).voiceId, 'kokoro:af_heart');
    const recordedPlace = { bookId: recording, chapterStructureKey: book.chapterStructureKey, chapterIndex: 1, timestamp: 2 };
    await json('/api/bookmarks', 'POST', { ...recordedPlace, note: 'recording' });
    await json('/api/position', 'POST', recordedPlace);
    assert.equal((await json('/api/position/quiet')).position.timestamp, 3);
    console.log('PASS chapter boundaries, two-way links and separate narration choices');

    await json(config, 'DELETE');
    assert.equal((await json(config)).configured, false);
    await assert.rejects(fs.access(path.join(dir, 'audiobooks.json')), { code: 'ENOENT' });
    await start();
    const registryPath = path.join(dir, 'cache', 'search-covers', 'descriptors.json');
    assert.doesNotMatch(await fs.readFile(registryPath, 'utf8').catch(err => {
      if (err.code !== 'ENOENT') throw err;
      return '';
    }), /jackets\.example|topsecret/);
    const beforePlayback = await trace();
    const status = await json(`/api/chunks/${recording}/0/chapter-audio-status`);
    assert(status.ready && status.voiceId === 'recorded');
    const audio = await request(`/api/audio/${recording}/0`, 'GET', undefined, { ...headers, Range: 'bytes=0-511' });
    assert.equal(audio.status, 206);
    assert.equal((await audio.arrayBuffer()).byteLength, 512);
    assert.equal((await request(`/api/audio/${recording}/12`)).status, 404);
    const stream = await request(`/api/audio-continuous/${recording}/0?offsetSeconds=1&endChapter=1`);
    assert.equal(stream.status, 200);
    assert((await stream.arrayBuffer()).byteLength > 10000);
    const offline = '/api/offline/preparation/' + recording;
    await json(offline, 'POST', { startChapter: 0 });
    await until(async () => {
      const snap = await json(offline);
      assert.notEqual(snap.state, 'error', JSON.stringify(snap));
      return snap.state === 'ready';
    }, 'recording offline');
    const saved = await request(`/api/offline/audio/${recording}/1`);
    assert.equal(saved.status, 200);
    assert((await saved.arrayBuffer()).byteLength > 1000);
    assert.equal((await json('/api/position/' + recording)).position.timestamp, 2);
    assert.equal((await json('/api/bookmarks/' + recording)).bookmarks[0].note, 'recording');
    assert.equal(await trace(), beforePlayback);
    assert.deepEqual(spoken, [], 'recorded playback and offline preparation must never call a speech engine');
    console.log('PASS restart, range, continuous playback, saved place, bookmarks and offline preparation without a provider');

    await json('/api/book/' + recording, 'DELETE');
    await fs.access(path.join(dir, 'cache', 'quiet_cover.jpg'));
    assert(!(await json('/api/book/quiet')).book.recordingId);
    assert.equal((await json('/api/position/quiet')).position.timestamp, 3);
    assert.equal((await json('/api/bookmarks/quiet')).bookmarks[0].note, 'original');
    assert(!(await fs.readdir(path.join(dir, 'cache'))).some(name => name.startsWith(recording + '.recording')));
    if (process.argv.includes('--browser')) {
      await require('./lib/check-recorded-audiobooks-browser')({ origin, headers, credentials, json, until, mode, spoken, stop,
        releaseDetail: (name = 'browser') => fs.writeFile(path.join(dir, 'release-' + name), '') });
      await start();
      const added = (await json('/api/book/quiet')).book.recordingId;
      await json('/api/book/' + added, 'DELETE');
    }
    if (group === 'all') {
      await checkSources();
      await checkFirstPlay();
    }
    // Add the recording independently in the account-only mode. Check
    // automatic pairing, no duplicate fetch, then delete the ebook first.
    await mode('web');
    await json(config, 'PUT', { apiKey: credentials.apiKey, catalog: 'none' });
    const direct = await look({ query: 'The Quiet City' });
    assert.equal((await request(direct.results[0].coverUrl)).status, 200);
    const solo = await finish(await begin(direct.results[0].selection));
    assert.match(await trace(), /webdl\/requestdl/);
    const beforeLocal = await trace();
    assert.equal((await look()).recordingId, solo);
    assert.equal((await json('/api/book/quiet')).book.recordingRecommended, true);
    assert.equal(await trace(), beforeLocal);
    const existing = (await look({ query: 'The Quiet City' })).results[0];
    assert.equal(existing.recordingId, solo);
    assert.equal(existing.coverUrl, '/api/cover/' + solo);
    await json(config, 'DELETE');
    await json('/api/book/quiet', 'DELETE');
    const standaloneCover = await request(existing.coverUrl + '?size=original');
    assert.deepEqual(Buffer.from(await standaloneCover.arrayBuffer()), await fs.readFile(path.join(root, 'public/icon-192.png')));
    assert.equal((await json('/api/book/' + solo)).book.recordingFor, undefined);
    console.log('PASS independent web download, local pairing, reuse and deletion of the ebook first');
    const password = 'not-a-real-password-42';
    await json('/api/accounts', 'POST', { username: 'listener', password, role: 'member' });
    const auth = await request('/api/auth/login', 'POST', { username: 'listener', password });
    const member = { Cookie: auth.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json', Origin: origin };
    for (const [route, method] of [[config, 'GET'], [config, 'PUT'], [config, 'DELETE'], [search, 'POST'], [add, 'POST'],
      [add + '/unknown/play/0', 'GET']]) {
      assert.equal((await request(route, method, method === 'GET' ? undefined : {}, member)).status, 403);
    }
    assert.equal((await request('/api/book/' + separate, 'GET', undefined, member)).status, 200);
    const memberAudio = await request(`/api/audio/${solo}/0`, 'GET', undefined, { ...member, Range: 'bytes=0-511' });
    assert.equal(memberAudio.status, 206);
    assert.equal((await memberAudio.arrayBuffer()).byteLength, 512);
    await checkTrace();
    console.log('PASS independent deletion, member access, no token or signed URL in logs');
    const passed = group === 'library' ? 16 : process.argv.includes('--browser') ? 57 : 31;
    console.log(passed + ' passed, 0 failed');
  } catch (error) {
    if (!forbidden.test(log)) console.error(log.slice(-1600));
    throw error;
  } finally {
    await stop();
    await new Promise(resolve => speech.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
}
function run(group) {
  assert(['all', 'sources', 'library', 'first-play'].includes(group));
  return main(group).catch(error => { console.error(error); process.exitCode = 1; });
}

if (require.main === module) run('all');
module.exports = run;
