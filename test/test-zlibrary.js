/** Offline contract tests for the public Z-Library client interface. */
const assert = require('assert');
const { settlesBefore } = require('./timing-helper');
// How long the stalled-DNS stub parks before resolving.
const STALLED_LOOKUP_MS = 1000;
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { ReadableStream } = require('stream/web');
const { createZLibraryClient, ZLibraryError, BUILT_IN_BASE_URLS } = require('../lib/zlibrary');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (error) { console.error(`  ❌ ${name}`); throw error; }
}
function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}
function bytes(value, headers = {}) {
  return new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(value)); controller.close(); } }), { status: 200, headers: { 'content-type': 'application/epub+zip', ...headers } });
}
function deferredBytes(headers = {}) {
  let controller;
  const requested = new Promise(resolve => {
    controller = { resolve, value: null };
  });
  const body = new ReadableStream({ start(streamController) {
    controller.value = streamController;
    controller.resolve();
  }});
  return {
    response: new Response(body, { status: 200, headers: { 'content-type': 'application/epub+zip', ...headers } }),
    requested,
    finish(value) { controller.value.enqueue(Buffer.from(value)); controller.value.close(); }
  };
}
function nextTick() { return new Promise(resolve => setImmediate(resolve)); }
function queuedFetch(...responses) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (!next) throw new Error('unexpected fetch');
    return typeof next === 'function' ? next(url, options) : next;
  };
  return { fetchImpl, calls };
}
async function tempClient(fetchImpl, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'zlibrary-'));
  return { directory, authFile: path.join(directory, 'auth.json'), client: createZLibraryClient({ fetchImpl, lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }], authFile: path.join(directory, 'auth.json'), baseUrl: 'https://z-library.test', fallbackBaseUrls: [], requestTimeoutMs: 100, downloadTimeoutMs: 100, maxDownloadBytes: 100, maxJsonBytes: 4096, ...options }) };
}
async function writesSession(authFile) { await fs.writeFile(authFile, JSON.stringify({ version: 2, userId: '7', userKey: 'token', baseUrl: 'https://z-library.test', verifiedAt: '2026-01-01T00:00:00.000Z' })); }
async function trackDownloadFileHandle(run) {
  const open = fs.open;
  const handles = [];
  fs.open = async (...args) => {
    const handle = await open(...args);
    handles.push(handle);
    return handle;
  };
  try {
    await run();
    return handles;
  } finally {
    fs.open = open;
  }
}

(async () => {
  console.log('\n━━━ Z-Library client ━━━');
  await test('search is anonymous and encodes repeated filters', async () => {
    const mock = queuedFetch(json({ success: true, books: [{ id: 1, title: 'Book', extension: 'epub', hash: 'h' }] }));
    const { client, directory } = await tempClient(mock.fetchImpl);
    const results = await client.search('book', { limit: 2, extensions: ['epub', 'pdf'], languages: ['english', 'spanish'] });
    assert.equal(results[0].source, 'zlibrary');
    assert.equal(mock.calls[0].options.headers.Cookie, undefined);
    assert.match(mock.calls[0].options.body, /extensions%5B%5D=epub/);
    assert.match(mock.calls[0].options.body, /extensions%5B%5D=pdf/);
    assert.match(mock.calls[0].options.body, /languages%5B%5D=english/);
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('search preserves cover and ISBN metadata needed by result cards', async () => {
    const mock = queuedFetch(json({ success: true, books: [{
      id: 1,
      title: 'Covered Book',
      author: 'Known Author',
      extension: 'epub',
      hash: 'covered',
      cover: 'https://covers.z-library.test/covered.jpg',
      identifier: '9780316284820, 0316284823'
    }] }));
    const { client, directory } = await tempClient(mock.fetchImpl);
    const [result] = await client.search('covered book');
    assert.equal(result.coverUrl, 'https://covers.z-library.test/covered.jpg');
    assert.deepEqual(result.isbn, ['9780316284820', '0316284823']);
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('built-in fallbacks include every public domain from the access guide', async () => {
    assert.deepEqual(BUILT_IN_BASE_URLS, [
      'https://go-to-library.sk',
      'https://z-library.sk',
      'https://z-lib.sk',
      'https://z-lib.fm',
      'https://z-lib.gd'
    ]);
  });

  await test('connect validates then persists token-only v2 session', async () => {
    const mock = queuedFetch(
      json({ success: true, response: { user_id: '7', user_key: 'token' } }),
      json({ success: true, user: { downloads_today: 2, downloads_limit: 10 } })
    );
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    const status = await client.connect({ email: 'reader@example.test', password: 'secret' });
    const saved = JSON.parse(await fs.readFile(authFile, 'utf8'));
    assert.equal(status.downloadsRemaining, 8);
    assert.deepEqual(Object.keys(saved).sort(), ['baseUrl', 'userId', 'userKey', 'verifiedAt', 'version']);
    assert.equal((await fs.stat(authFile)).mode & 0o777, 0o600);
    await fs.rm(directory, { recursive: true, force: true });
  });
  await test('disconnect invalidates an in-flight connect before it can persist a session', async () => {
    let resolveProfile;
    const profile = new Promise(resolve => { resolveProfile = resolve; });
    const mock = queuedFetch(
      json({ success: true, response: { user_id: '7', user_key: 'token' } }),
      () => profile
    );
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    const connecting = client.connect({ email: 'reader@example.test', password: 'secret' });
    await nextTick();
    await client.disconnect();
    resolveProfile(json({ success: true, user: { downloads_today: 0, downloads_limit: 10 } }));
    assert.equal((await connecting).state, 'disconnected');
    assert.equal(client.hasStoredSession(), false);
    await assert.rejects(() => fs.access(authFile));
    await fs.rm(directory, { recursive: true, force: true });
  });
  await test('disconnect invalidates a connect whose credential publication is already in progress', async () => {
    const rename = fs.rename;
    let publicationReached;
    const publicationStarted = new Promise(resolve => { publicationReached = resolve; });
    let releasePublication;
    const release = new Promise(resolve => { releasePublication = resolve; });
    fs.rename = async (...args) => {
      publicationReached();
      await release;
      return rename(...args);
    };
    const mock = queuedFetch(
      json({ success: true, response: { user_id: '7', user_key: 'token' } }),
      json({ success: true, user: { downloads_today: 0, downloads_limit: 10 } })
    );
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    try {
      const connecting = client.connect({ email: 'reader@example.test', password: 'secret' });
      await publicationStarted;
      const disconnecting = client.disconnect();
      releasePublication();
      await disconnecting;
      assert.equal((await connecting).state, 'disconnected');
      assert.equal(client.hasStoredSession(), false);
      await assert.rejects(() => fs.access(authFile));
    } finally {
      fs.rename = rename;
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  await test('connect accepts the current EAPI user token shape', async () => {
    const mock = queuedFetch(
      json({ success: 1, user: { id: 7, remix_userkey: 'token' } }),
      json({ success: 1, user: { downloads_today: 0, downloads_limit: 10 } })
    );
    const { client, authFile, directory } = await tempClient(mock.fetchImpl, { now: () => new Date('2026-07-11T18:00:00.000Z') });
    const status = await client.connect({ email: 'reader@example.test', password: 'secret' });
    assert.equal(JSON.parse(await fs.readFile(authFile, 'utf8')).verifiedAt, '2026-07-11T18:00:00.000Z');
    assert.equal(status.lastVerifiedAt, '2026-07-11T18:00:00.000Z');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('rejected login never creates a credential file', async () => {
    const mock = queuedFetch(json({ success: false, errors: ['bad credentials'] }));
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    await assert.rejects(() => client.connect({ email: 'reader@example.test', password: 'bad' }), error => error.code === 'ZLIB_AUTH_INVALID');
    await assert.rejects(() => fs.access(authFile));
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('legacy sessions are scrubbed before they are used', async () => {
    const mock = queuedFetch(json({ success: 1, user: { downloads_today: 1, downloads_limit: 10 } }));
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    await fs.writeFile(authFile, JSON.stringify({ userId: '7', userKey: 'token', email: 'reader@example.test', password: 'secret', loginAt: Date.now() }));
    assert.equal((await client.getStatus()).state, 'connected');
    const saved = JSON.parse(await fs.readFile(authFile, 'utf8'));
    assert.equal(saved.version, 2);
    assert.equal(Object.hasOwn(saved, 'email'), false);
    assert.equal(Object.hasOwn(saved, 'password'), false);
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('anonymous search failures throw a typed upstream error', async () => {
    const mock = queuedFetch(json({ message: 'down' }, 503), json({ message: 'down' }, 503));
    const { client, directory } = await tempClient(mock.fetchImpl, { sleep: async () => {} });
    await assert.rejects(() => client.search('book'), error => error.code === 'ZLIB_UNAVAILABLE');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('anonymous search discovers a working content domain without auth headers', async () => {
    const mock = queuedFetch(
      json({ message: 'down' }, 503),
      json({ message: 'down' }, 503),
      json({ success: 1, domains: [{ domain: 'working.test', contentAvailable: true, isRedirector: false }] }),
      json({ success: 1, books: [{ id: 1, title: 'Recovered', extension: 'epub', hash: 'h' }] })
    );
    const { client, directory } = await tempClient(mock.fetchImpl, { sleep: async () => {} });
    const results = await client.search('book');
    assert.equal(results[0].title, 'Recovered');
    assert.equal(mock.calls[2].url, 'https://z-library.test/eapi/info/domains');
    assert.equal(mock.calls[2].options.headers.Cookie, undefined);
    assert.equal(mock.calls[3].url, 'https://working.test/eapi/book/search');
    assert.equal(mock.calls[3].options.headers.Cookie, undefined);
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('request aborts classify as timeouts', async () => {
    const abort = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
    const mock = queuedFetch(abort(), abort());
    const { client, directory } = await tempClient(mock.fetchImpl, { sleep: async () => {} });
    await assert.rejects(() => client.search('book'), error => error.code === 'ZLIB_TIMEOUT');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('authenticated JSON requests disable automatic redirects', async () => {
    const mock = queuedFetch(new Response('', {
      status: 302,
      headers: { location: 'https://attacker.example/collect' }
    }));
    const { client, directory } = await tempClient(mock.fetchImpl);
    await assert.rejects(
      () => client.connect({ email: 'reader@example.test', password: 'secret' }),
      error => error.code === 'ZLIB_UNAVAILABLE'
    );
    assert.strictEqual(mock.calls.length, 1);
    assert.strictEqual(mock.calls[0].options.redirect, 'manual');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('JSON responses are bounded before parsing', async () => {
    const mock = queuedFetch(json({ success: 1, books: [], padding: 'x'.repeat(256) }));
    const { client, directory } = await tempClient(mock.fetchImpl, { maxJsonBytes: 64 });
    await assert.rejects(() => client.search('book'), error => error.code === 'ZLIB_UNAVAILABLE');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('request deadline remains active while reading a JSON body', async () => {
    const fetchImpl = async (_url, options) => new Response(new ReadableStream({
      start(controller) {
        options.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          controller.error(error);
        }, { once: true });
        controller.enqueue(Buffer.from('{'));
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const { client, directory } = await tempClient(fetchImpl, { requestTimeoutMs: 20 });
    await assert.rejects(
      Promise.race([
        client.connect({ email: 'reader@example.test', password: 'secret' }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('test deadline exceeded')), 5000))
      ]),
      error => error.code === 'ZLIB_TIMEOUT'
    );
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('search retries only eligible transient responses', async () => {
    for (const [label, firstResponse] of [
      ['HTTP 500', json({ message: 'error' }, 500)],
      ['429 without short Retry-After', json({ message: 'slow down' }, 429)],
      ['HTML challenge', new Response('<html>challenge</html>', { status: 503, headers: { 'content-type': 'text/html' } })]
    ]) {
      const mock = queuedFetch(firstResponse);
      const { client, directory } = await tempClient(mock.fetchImpl, { sleep: async () => {} });
      await assert.rejects(() => client.search('book'), error => error.code === 'ZLIB_UNAVAILABLE' || error.code === 'ZLIB_RATE_LIMITED', label);
      assert.equal(
        mock.calls.filter(call => call.url === 'https://z-library.test/eapi/book/search').length,
        1,
        `${label} must not retry on the same domain`
      );
      await fs.rm(directory, { recursive: true, force: true });
    }

    const retryableMock = queuedFetch(
      json({ message: 'slow down' }, 429, { 'retry-after': '1' }),
      json({ success: 1, books: [] })
    );
    const { client, directory } = await tempClient(retryableMock.fetchImpl, { sleep: async () => {} });
    assert.deepEqual(await client.search('book'), []);
    assert.equal(retryableMock.calls.length, 2, '429 with short Retry-After retries once');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('status distinguishes an expired token and disconnect clears storage', async () => {
    const mock = queuedFetch(json({ message: 'Please login' }, 400));
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    await writesSession(authFile);
    const status = await client.getStatus();
    assert.equal(status.state, 'auth-expired');
    assert.equal(status.searchAvailable, true);
    assert.equal(status.downloadAvailable, false);
    await client.disconnect();
    assert.equal(client.hasStoredSession(), false);
    await assert.rejects(() => fs.access(authFile));
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('status treats a generic authenticated 401 as an expired session', async () => {
    const mock = queuedFetch(json({ message: 'Unauthorized' }, 401));
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    await writesSession(authFile);
    const status = await client.getStatus();
    assert.equal(status.state, 'auth-expired');
    assert.equal(status.errorCode, 'ZLIB_AUTH_EXPIRED');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('status treats a generic authenticated profile 400 as an expired session', async () => {
    const mock = queuedFetch(json({ message: 'Bad request' }, 400));
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    await writesSession(authFile);
    const status = await client.getStatus();
    assert.equal(status.state, 'auth-expired');
    assert.equal(status.errorCode, 'ZLIB_AUTH_EXPIRED');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('IPv4-mapped IPv6 loopback base URLs are rejected before fetch', async () => {
    let fetchCalls = 0;
    const { client, directory } = await tempClient(async () => {
      fetchCalls++;
      throw new Error('must not fetch');
    }, { baseUrl: 'https://[::ffff:127.0.0.1]' });
    await assert.rejects(() => client.search('book'), error => error.code === 'ZLIB_UNAVAILABLE');
    assert.equal(fetchCalls, 0);
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('hostnames resolving to private addresses are rejected before fetch', async () => {
    let fetchCalls = 0;
    const { client, directory } = await tempClient(async () => {
      fetchCalls++;
      throw new Error('must not fetch');
    }, { lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }] });
    await assert.rejects(() => client.search('book'), error => error.code === 'ZLIB_UNAVAILABLE');
    assert.equal(fetchCalls, 0);
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('a stalled DNS lookup is bounded by the request deadline', async () => {
    let fetchCalls = 0;
    const { client, directory } = await tempClient(async () => {
      fetchCalls++;
      throw new Error('must not fetch');
    }, { lookupImpl: async () => new Promise(resolve => {
      const timer = setTimeout(() => resolve([]), STALLED_LOOKUP_MS);
      timer.unref?.();
    }), requestTimeoutMs: 20 });
    // The deadline must fire while the lookup is still stalled. Letting the
    // lookup finish first is the failure, so its duration is the bound.
    const settled = await settlesBefore(
      client.connect({ email: 'reader@example.test', password: 'not-persisted' }),
      STALLED_LOOKUP_MS,
      'the request deadline did not fire before the stalled lookup resolved'
    );
    assert.strictEqual(settled.status, 'rejected');
    assert.strictEqual(settled.reason.code, 'ZLIB_TIMEOUT');
    assert.equal(fetchCalls, 0);
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('stored untrusted domains never receive session credentials', async () => {
    const mock = queuedFetch(json({ success: 1, user: { downloads_today: 1, downloads_limit: 10 } }));
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    await fs.writeFile(authFile, JSON.stringify({
      version: 2,
      userId: '7',
      userKey: 'token',
      baseUrl: 'https://attacker.test',
      verifiedAt: '2026-01-01T00:00:00.000Z'
    }));
    const status = await client.getStatus();
    assert.equal(status.state, 'disconnected');
    assert.equal(mock.calls.length, 0, 'neither the untrusted host nor a replacement receives the old token');
    assert.equal(JSON.parse(await fs.readFile(authFile, 'utf8')).baseUrl, 'https://attacker.test');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('status never fails over a credential to another trusted origin', async () => {
    const mock = queuedFetch(
      json({ message: 'down' }, 503),
      json({ message: 'down' }, 503),
      json({ success: 1, user: { downloads_today: 2, downloads_limit: 10 } })
    );
    const { client, authFile, directory } = await tempClient(mock.fetchImpl, {
      fallbackBaseUrls: ['https://backup.test'],
      sleep: async () => {}
    });
    await writesSession(authFile);
    assert.equal((await client.getStatus()).state, 'unavailable');
    assert.equal(mock.calls.length, 2, 'only same-origin transport retries are attempted');
    assert.equal(JSON.parse(await fs.readFile(authFile, 'utf8')).baseUrl, 'https://z-library.test');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('the edge cookie gate is answered instead of dying on its redirect', async () => {
    // Z-Library's edge answers the first API call 307 back to the SAME url with a
    // Set-Cookie, and serves the retry that returns it. The client followed no hop
    // and returned no cookie, so every request died on the 307 and every mirror
    // looked permanently down at once.
    const mock = queuedFetch(
      new Response('<html>wall</html>', {
        status: 307,
        headers: { location: 'https://z-library.test/eapi/book/search', 'set-cookie': '__diamwall=0xABC; Path=/', 'content-type': 'text/html' }
      }),
      json({ success: 1, books: [{ id: '9', hash: 'b'.repeat(32), title: 'Moby Dick', author: 'Melville', extension: 'epub' }] })
    );
    const { client, directory } = await tempClient(mock.fetchImpl, { sleep: async () => {} });
    const books = await client.search('moby dick');
    assert.equal(books.length, 1, 'the replay behind the cookie gate is served');
    const replay = mock.calls[1];
    assert.match(String(replay.options.headers.Cookie || ''), /__diamwall=0xABC/,
      'the gate cookie is returned on the replay');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('the gate cookie is not carried to a different origin', async () => {
    const mock = queuedFetch(
      new Response('<html>wall</html>', {
        status: 307,
        headers: { location: 'https://elsewhere.test/eapi/book/search', 'set-cookie': '__diamwall=0xABC; Path=/', 'content-type': 'text/html' }
      }),
      json({ success: 1, books: [] })
    );
    const { client, directory } = await tempClient(mock.fetchImpl, { sleep: async () => {} });
    await client.search('moby dick').catch(() => {});
    const offOrigin = mock.calls.find(call => call.url.startsWith('https://elsewhere.test/'));
    assert.equal(offOrigin, undefined, 'a cross-origin redirect is never replayed');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('a walled mirror rotates to one that is still serving the API', async () => {
    // A wall page is terminal for THIS host but says nothing about the others.
    // Treating it as terminal outright stopped the client from ever reaching a
    // mirror that was still up.
    const mock = queuedFetch(
      new Response('<html><title>Access Denied</title></html>', { status: 513, headers: { 'content-type': 'text/html' } }),
      json({ success: 1, books: [{ id: '4', hash: 'c'.repeat(32), title: 'Dracula', author: 'Stoker', extension: 'epub' }] })
    );
    const { client, directory } = await tempClient(mock.fetchImpl, {
      fallbackBaseUrls: ['https://backup.test'],
      sleep: async () => {}
    });
    const books = await client.search('dracula');
    assert.equal(books.length, 1, 'the working mirror answers after the walled one');
    assert.equal(new URL(mock.calls[1].url).origin, 'https://backup.test', 'it rotated to the fallback mirror');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('an empty fallback answer does not pin the domain for later searches', async () => {
    // Z-Library's bot wall answers a blocked client with 200 and an empty book
    // list. Pinning on that response stranded every later search on a domain
    // that could only ever return zero results.
    const mock = queuedFetch(
      json({ message: 'down' }, 503),
      json({ success: 1, books: [] }),
      json({ success: 1, books: [{ id: '5', hash: 'a'.repeat(32), title: 'Dracula', author: 'Stoker', extension: 'epub' }] })
    );
    const { client, directory } = await tempClient(mock.fetchImpl, {
      fallbackBaseUrls: ['https://backup.test'],
      sleep: async () => {}
    });
    assert.deepEqual(await client.search('dracula'), [], 'the empty answer is still returned');
    const second = await client.search('dracula');
    assert.equal(second.length, 1, 'the retry finds the book once the configured host answers');
    const searchHosts = mock.calls.filter(call => call.url.includes('/eapi/book/search'))
      .map(call => new URL(call.url).origin);
    assert.equal(searchHosts[searchHosts.length - 1], 'https://z-library.test',
      'the second search starts from the configured host rather than the unproven fallback');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('anonymous search deduplicates exact requests and isolates cached rows, limits and formats', async () => {
    const response = () => json({ books: [{ id: 1, title: 'Dracula', hash: 'book', identifier: '9780316284820' }] });
    const mock = queuedFetch(response(), response(), response());
    const { client, directory } = await tempClient(mock.fetchImpl);
    try {
      const [first, other] = await Promise.all([client.search(' Dracula '), client.search('Dracula')]);
      first[0].isbn.length = 0;
      assert.equal(other[0].isbn.length, 1);
      assert.equal((await client.search('Dracula'))[0].isbn.length, 1);
      assert.equal(mock.calls.length, 1);
      await client.search('Dracula', { limit: 1 });
      await client.search('Dracula', { extensions: ['pdf'] });
      assert.equal(mock.calls.length, 3);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });

  await test('a failed API can recover through domain discovery on a responsive fallback', async () => {
    const mock = queuedFetch(
      new Response('<html>Unavailable</html>', { status: 513 }),
      json({ success: 0, error: 'Unavailable' }, 503),
      json({ domains: ['localhost', 'discovered.test'] }),
      json({ books: [{ id: 7, title: 'Dracula', hash: 'book' }] })
    );
    const { client, directory } = await tempClient(mock.fetchImpl, { fallbackBaseUrls: ['https://backup.test'] });
    try {
      assert.equal((await client.search('Dracula'))[0].title, 'Dracula');
      assert.equal(mock.calls[2].url, 'https://backup.test/eapi/info/domains');
      assert.equal(mock.calls[3].url, 'https://discovered.test/eapi/book/search');
      assert.ok(mock.calls.every(call => !call.options.headers.Cookie));
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });

  await test('a search deadline aborts all outstanding requests including stalled responses', async () => {
    const calls = [];
    const { client, directory } = await tempClient(async (_url, options) => {
      calls.push(options.signal);
      return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
    }, { searchTimeoutMs: 40, requestTimeoutMs: 1000, fallbackBaseUrls: ['https://backup.test'] });
    try {
      await assert.rejects(client.search('deadline'), error => error.code === 'ZLIB_TIMEOUT');
      assert.ok(calls.length === 1 && calls.every(signal => signal.aborted));
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });

  await test('authenticated profile checks never send the session to an alternate origin', async () => {
    const mock = queuedFetch(
      json({ message: 'down' }, 503),
      json({ message: 'down' }, 503)
    );
    const { client, authFile, directory } = await tempClient(mock.fetchImpl, {
      fallbackBaseUrls: ['https://backup-a.test', 'https://backup-b.test'],
      sleep: async () => {}
    });
    await writesSession(authFile);
    const status = await client.getStatus();
    assert.equal(status.state, 'unavailable');
    const profileUrls = mock.calls.filter(call => call.url.endsWith('/eapi/user/profile')).map(call => call.url);
    assert.deepEqual(profileUrls, [
      'https://z-library.test/eapi/user/profile',
      'https://z-library.test/eapi/user/profile'
    ]);
    assert.equal(
      profileUrls.some(url => !url.startsWith('https://z-library.test/')),
      false,
      'session credentials stay on their issuing origin'
    );
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('zlibId is validated the same way hash is, before it reaches the request path', async () => {
    const { client, authFile, directory } = await tempClient(async () => { throw new Error('must not fetch'); });
    await writesSession(authFile);
    for (const zlibId of ['..', '../../etc/passwd', '', null, undefined, 42, '__proto__']) {
      await assert.rejects(
        () => client.download({ zlibId, hash: 'validhash' }, path.join(directory, 'book.epub')),
        error => error.code === 'ZLIB_PROTOCOL',
        `zlibId ${JSON.stringify(zlibId)} must be rejected`
      );
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('download checks live quota before requesting a file ticket', async () => {
    const mock = queuedFetch(json({ success: true, user: { downloads_today: 10, downloads_limit: 10 } }));
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    await writesSession(authFile);
    await assert.rejects(() => client.download({ zlibId: '1', hash: 'h' }, path.join(directory, 'book.epub')), error => error instanceof ZLibraryError && error.code === 'ZLIB_DAILY_LIMIT');
    assert.equal(mock.calls.length, 1);
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('authenticated file-ticket 400 is an expired session', async () => {
    const mock = queuedFetch(
      json({ success: 1, user: { downloads_today: 1, downloads_limit: 10 } }),
      json({ message: 'Bad request' }, 400)
    );
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    await writesSession(authFile);
    await assert.rejects(
      () => client.download({ zlibId: '1', hash: 'h' }, path.join(directory, 'book.epub')),
      error => error.code === 'ZLIB_AUTH_EXPIRED'
    );
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('malformed download URLs produce a redacted typed error', async () => {
    const mock = queuedFetch(
      json({ success: 1, user: { downloads_today: 1, downloads_limit: 10 } }),
      json({ success: 1, file: { downloadLink: 'not-a-url?token=secret' } })
    );
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    await writesSession(authFile);
    await assert.rejects(
      () => client.download({ zlibId: '1', hash: 'h' }, path.join(directory, 'book.epub')),
      error => error.code === 'ZLIB_DOWNLOAD_INVALID' &&
        !String(error.stack).includes('token=secret') &&
        !JSON.stringify(error).includes('token=secret')
    );
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('malformed redirect URLs produce a redacted typed error', async () => {
    const mock = queuedFetch(
      json({ success: 1, user: { downloads_today: 1, downloads_limit: 10 } }),
      json({ success: 1, file: { downloadLink: 'https://cdn.example.test/book.epub' } }),
      new Response('', { status: 302, headers: { location: 'https://[::1?token=secret' } })
    );
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    await writesSession(authFile);
    await assert.rejects(
      () => client.download({ zlibId: '1', hash: 'h' }, path.join(directory, 'book.epub')),
      error => error.code === 'ZLIB_DOWNLOAD_INVALID' &&
        !String(error.stack).includes('token=secret') &&
        !JSON.stringify(error).includes('token=secret')
    );
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('download streams atomically and does not send cookies to a CDN', async () => {
    const mock = queuedFetch(
      json({ success: true, user: { downloads_today: 1, downloads_limit: 10 } }),
      json({ success: true, file: { downloadLink: 'https://cdn.example.test/book.epub' } }),
      bytes('epub-bytes', { 'content-length': '10' })
    );
    const { client, authFile, directory } = await tempClient(mock.fetchImpl);
    await writesSession(authFile);
    const destination = path.join(directory, 'book.epub');
    await client.download({ zlibId: '1', hash: 'h' }, destination);
    assert.equal(await fs.readFile(destination, 'utf8'), 'epub-bytes');
    assert.equal(mock.calls[2].url, 'https://cdn.example.test/book.epub');
    assert.equal(mock.calls[2].options.headers.Cookie, undefined);
    await assert.rejects(() => fs.access(`${destination}.part`));
    await fs.rm(directory, { recursive: true, force: true });
  });
  await test('download closes its FileHandle exactly once on success and stream failure', async () => {
    const success = queuedFetch(
      json({ success: true, user: { downloads_today: 1, downloads_limit: 10 } }),
      json({ success: true, file: { downloadLink: 'https://cdn.example.test/book.epub' } }),
      bytes('epub-bytes', { 'content-length': '10' })
    );
    const successClient = await tempClient(success.fetchImpl);
    await writesSession(successClient.authFile);
    const [successHandle] = await trackDownloadFileHandle(() =>
      successClient.client.download({ zlibId: '1', hash: 'h' }, path.join(successClient.directory, 'book.epub'))
    );
    assert.equal(successHandle.fd, -1);
    await fs.rm(successClient.directory, { recursive: true, force: true });

    const failure = queuedFetch(
      json({ success: true, user: { downloads_today: 1, downloads_limit: 10 } }),
      json({ success: true, file: { downloadLink: 'https://cdn.example.test/book.epub' } }),
      bytes('epub-bytes', { 'content-length': '10' })
    );
    const failureClient = await tempClient(failure.fetchImpl);
    await writesSession(failureClient.authFile);
    const rename = fs.rename;
    fs.rename = async () => {
      const error = new Error('rename failed');
      error.code = 'EIO';
      throw error;
    };
    try {
      const [failureHandle] = await trackDownloadFileHandle(() =>
        assert.rejects(
          () => failureClient.client.download({ zlibId: '1', hash: 'h' }, path.join(failureClient.directory, 'book.epub')),
          error => error.code === 'ZLIB_DOWNLOAD_INVALID'
        )
      );
      assert.equal(failureHandle.fd, -1);
    } finally {
      fs.rename = rename;
      await fs.rm(failureClient.directory, { recursive: true, force: true });
    }
  });
  await test('concurrent downloads to one destination use isolated temporary files', async () => {
    const slow = deferredBytes({ 'content-length': '10' });
    const fetchImpl = async url => {
      const value = String(url);
      if (value.endsWith('/eapi/user/profile')) return json({ success: 1, user: { downloads_today: 1, downloads_limit: 10 } });
      if (value.includes('/eapi/book/a/')) return json({ success: 1, file: { downloadLink: 'https://cdn.example.test/a.epub' } });
      if (value.includes('/eapi/book/b/')) return json({ success: 1, file: { downloadLink: 'https://cdn.example.test/b.epub' } });
      if (value.endsWith('/a.epub')) return slow.response;
      if (value.endsWith('/b.epub')) return bytes('same-bytes', { 'content-length': '10' });
      throw new Error(`unexpected fetch ${value}`);
    };
    const { client, authFile, directory } = await tempClient(fetchImpl);
    await writesSession(authFile);
    const destination = path.join(directory, 'book.epub');
    const first = client.download({ zlibId: 'a', hash: 'h' }, destination);
    await slow.requested;
    await nextTick();
    const second = client.download({ zlibId: 'b', hash: 'h' }, destination);
    slow.finish('same-bytes');
    await Promise.all([first, second]);
    assert.equal(await fs.readFile(destination, 'utf8'), 'same-bytes');
    await fs.rm(directory, { recursive: true, force: true });
  });

  await test('a failed concurrent download removes only its own temporary file', async () => {
    const slow = deferredBytes({ 'content-length': '10' });
    const fetchImpl = async url => {
      const value = String(url);
      if (value.endsWith('/eapi/user/profile')) return json({ success: 1, user: { downloads_today: 1, downloads_limit: 10 } });
      if (value.includes('/eapi/book/a/')) return json({ success: 1, file: { downloadLink: 'https://cdn.example.test/a.epub' } });
      if (value.includes('/eapi/book/b/')) return json({ success: 1, file: { downloadLink: 'https://cdn.example.test/b.epub' } });
      if (value.endsWith('/a.epub')) return slow.response;
      if (value.endsWith('/b.epub')) return bytes('<html>broken</html>');
      throw new Error(`unexpected fetch ${value}`);
    };
    const { client, authFile, directory } = await tempClient(fetchImpl);
    await writesSession(authFile);
    const destination = path.join(directory, 'book.epub');
    const first = client.download({ zlibId: 'a', hash: 'h' }, destination);
    await slow.requested;
    await nextTick();
    await assert.rejects(() => client.download({ zlibId: 'b', hash: 'h' }, destination), error => error.code === 'ZLIB_DOWNLOAD_INVALID');
    slow.finish('same-bytes');
    await first;
    assert.equal(await fs.readFile(destination, 'utf8'), 'same-bytes');
    await fs.rm(directory, { recursive: true, force: true });
  });

  for (const [label, payload] of [
    ['obvious HTML bytes', '<html><body>challenge</body></html>'],
    ['an oversized stream', 'x'.repeat(101)]
  ]) {
    await test(`invalid download (${label}) removes its part file and preserves destination`, async () => {
      const mock = queuedFetch(
        json({ success: 1, user: { downloads_today: 1, downloads_limit: 10 } }),
        json({ success: 1, file: { downloadLink: 'https://cdn.example.test/book.epub' } }),
        bytes(payload, { 'content-type': 'application/octet-stream' })
      );
      const { client, authFile, directory } = await tempClient(mock.fetchImpl);
      await writesSession(authFile);
      const destination = path.join(directory, 'book.epub');
      await fs.writeFile(destination, 'existing-book');
      await assert.rejects(() => client.download({ zlibId: '1', hash: 'h' }, destination), error => error.code === 'ZLIB_DOWNLOAD_INVALID');
      assert.equal(await fs.readFile(destination, 'utf8'), 'existing-book');
      await assert.rejects(() => fs.access(`${destination}.part`));
      await fs.rm(directory, { recursive: true, force: true });
    });
  }

  console.log(`\n${passed} passed`);
})().catch(error => { console.error(error); process.exit(1); });
