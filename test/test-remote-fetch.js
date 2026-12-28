const assert = require('assert');
const { execFileSync } = require('child_process');
const https = require('https');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { mkdtempSync, rmSync } = require('fs');
const { Readable } = require('stream');
const { Agent: UndiciAgent } = require('undici');
const { requestRemote, pinnedUndiciFetch, readBoundedBuffer, createPinnedPool } = require('../lib/remote-fetch');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}: ${error.message}`);
  }
}

function responseStream(body) {
  const stream = Readable.from([Buffer.from(body)]);
  stream.statusCode = 200;
  stream.statusMessage = 'OK';
  stream.headers = { 'content-length': String(Buffer.byteLength(body)) };
  stream.rawHeaders = ['content-length', String(Buffer.byteLength(body))];
  return stream;
}

(async () => {
  await test('production transport pins its connection to the validated DNS address', async () => {
    let fetchOptions;
    let dispatcherOptions;
    let dispatcherClosed = false;
    const remote = await requestRemote('https://catalog.example/feed.xml', {
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      requestImpl: () => { throw new Error('legacy https transport used'); },
      directFetchImpl: async (_url, options) => {
        fetchOptions = options;
        return new Response('ok');
      },
      dispatcherFactory: options => {
        dispatcherOptions = options;
        return { close: async () => { dispatcherClosed = true; } };
      }
    });
    try {
      const pinned = await new Promise((resolve, reject) => {
        dispatcherOptions.connect.lookup('catalog.example', {}, (error, address, family) => {
          if (error) reject(error);
          else resolve({ address, family });
        });
      });
      assert.deepStrictEqual(pinned, { address: '93.184.216.34', family: 4 });
      const pinnedAll = await new Promise((resolve, reject) => {
        dispatcherOptions.connect.lookup('catalog.example', { all: true }, (error, records) => {
          if (error) reject(error);
          else resolve(records);
        });
      });
      assert.deepStrictEqual(pinnedAll, [{ address: '93.184.216.34', family: 4 }]);
      assert.strictEqual(fetchOptions.dispatcher !== undefined, true);
      assert.strictEqual((await readBoundedBuffer(remote.response, 16)).toString(), 'ok');
    } finally {
      remote.close();
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(dispatcherClosed, true);
  });

  await test('catalog reuse keeps DNS validation per request and isolates origins and approved addresses', async () => {
    const pool = createPinnedPool(2);
    const closed = [], sent = [];
    let lookups = 0;
    async function read(origin, address) {
      const remote = await requestRemote(origin, {
        pool,
        lookupImpl: async () => { lookups++; return [{ address, family: 4 }]; },
        dispatcherFactory: options => ({ options, close() { closed.push(this); } }),
        directFetchImpl: async (_, { dispatcher }) => { sent.push(dispatcher); return new Response('ok'); }
      });
      try { assert.strictEqual(await remote.response.text(), 'ok'); } finally { remote.close(); }
    }
    try {
      await read('https://catalog.example/one', '93.184.216.34');
      await read('https://catalog.example/two', '93.184.216.34');
      assert.strictEqual(sent[0], sent[1]);
      assert.deepStrictEqual(closed, []);
      await assert.rejects(read('https://catalog.example/three', '127.0.0.1'), /public addresses/);
      await read('https://catalog.example/three', '93.184.216.35');
      await read('https://books.example/three', '93.184.216.35');
      assert.strictEqual(lookups, 5);
      assert.strictEqual(new Set(sent).size, 3);
      assert.deepStrictEqual(closed, [sent[0]]);
    } finally {
      pool.close();
    }
    assert.deepStrictEqual(closed, [sent[0], sent[2], sent[3]]);
  });

  await test('proxy transport sends the hostname authority while preserving TLS identity', async () => {
    let fetchUrl;
    let dispatcherOptions;
    const remote = await requestRemote('https://catalog.example/feed.xml', {
      proxyUrl: 'http://127.0.0.1:3128',
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      requestImpl: () => { throw new Error('legacy proxy transport used'); },
      directFetchImpl: async url => {
        fetchUrl = new URL(url);
        return new Response('ok');
      },
      proxyDispatcherFactory: options => {
        dispatcherOptions = options;
        return { close: async () => {} };
      }
    });
    try {
      // The trusted egress proxy resolves DNS itself; literal-IP authorities
      // are bot-walled by far-side CDNs, so the URL keeps its hostname.
      assert.strictEqual(fetchUrl.hostname, 'catalog.example');
      assert.strictEqual(fetchUrl.port, '');
      assert.strictEqual(dispatcherOptions.uri, 'http://127.0.0.1:3128');
      assert.strictEqual(dispatcherOptions.requestTls.servername, 'catalog.example');
      assert.strictEqual((await readBoundedBuffer(remote.response, 16)).toString(), 'ok');
    } finally {
      remote.close();
    }
  });

  await test('legacy proxied https transport sends the hostname authority', async () => {
    let requestUrl;
    const remote = await requestRemote('https://catalog.example:8443/feed.xml', {
      proxyUrl: 'http://127.0.0.1:3128',
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      requestImpl: (url, _options, callback) => {
        requestUrl = new URL(url);
        queueMicrotask(() => callback(responseStream('ok')));
        return { once: () => {}, end: () => {} };
      }
    });
    try {
      // The trusted egress proxy resolves DNS itself; the CONNECT authority
      // must stay the hostname (with any explicit port preserved).
      assert.strictEqual((await readBoundedBuffer(remote.response, 16)).toString(), 'ok');
      assert.strictEqual(requestUrl.protocol, 'https:');
      assert.strictEqual(requestUrl.hostname, 'catalog.example');
      assert.strictEqual(requestUrl.port, '8443');
    } finally {
      remote.close();
    }
  });

  await test('production transport preserves an explicit method and request body', async () => {
    let requestOptions;
    let endedWith;
    const remote = await requestRemote('https://catalog.example/session', {
      method: 'POST',
      body: 'key=value',
      headersForUrl: () => ({ 'Content-Type': 'application/x-www-form-urlencoded' }),
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      requestImpl: (_url, options, callback) => {
        requestOptions = options;
        queueMicrotask(() => callback(responseStream('{}')));
        return { once: () => {}, end: body => { endedWith = body; } };
      }
    });
    try {
      assert.strictEqual(requestOptions.method, 'POST');
      assert.strictEqual(endedWith, 'key=value');
      assert.strictEqual((await readBoundedBuffer(remote.response, 16)).toString(), '{}');
    } finally {
      remote.close();
    }
  });

  await test('a 303 redirect becomes GET and does not replay the request body', async () => {
    const requests = [];
    const remote = await requestRemote('https://catalog.example/session', {
      method: 'POST',
      body: 'secret=form-value',
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (_url, options) => {
        requests.push({ method: options.method, body: options.body });
        return requests.length === 1
          ? new Response(null, { status: 303, headers: { location: '/result' } })
          : new Response('ok');
      }
    });
    try {
      assert.deepStrictEqual(requests, [
        { method: 'POST', body: 'secret=form-value' },
        { method: 'GET', body: undefined }
      ]);
    } finally {
      remote.close();
    }
  });

  await test('rejects a private target before invoking the HTTP transport', async () => {
    let calls = 0;
    await assert.rejects(
      requestRemote('https://127.0.0.1/private', {
        fetchImpl: async () => { calls += 1; throw new Error('must not fetch'); }
      }),
      /safe public HTTPS URL/
    );
    assert.strictEqual(calls, 0);
  });

  await test('rejects a redirect to a link-local address before following it', async () => {
    let calls = 0;
    await assert.rejects(
      requestRemote('https://catalog.example/redirect', {
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async () => {
          calls += 1;
          return new Response(null, {
            status: 302,
            headers: { location: 'https://169.254.169.254/latest/meta-data/' }
          });
        }
      }),
      /safe public HTTPS URL/
    );
    assert.strictEqual(calls, 1);
  });

  await test('rejects an oversized declared body before consuming or writing it', async () => {
    let bodyAccessed = false;
    const response = {
      headers: { get: name => name === 'content-length' ? '2048' : null },
      get body() {
        bodyAccessed = true;
        return Readable.toWeb(Readable.from([Buffer.from('body')]));
      }
    };
    await assert.rejects(readBoundedBuffer(response, 1024), /exceeds the allowed size/);
    assert.strictEqual(bodyAccessed, false);
  });

  await test('real Undici transport honors address pinning and identity end-to-end', async () => {
    // Generate a throwaway self-signed certificate at runtime so no
    // private-key material is ever committed (the history scanner runs
    // gitleaks over every ref before publication).
    const certDir = mkdtempSync(path.join(os.tmpdir(), 'remote-fetch-tls-'));
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes',
      '-keyout', `${certDir}/key.pem`, '-out', `${certDir}/cert.pem`,
      '-subj', '/CN=catalog.example', '-addext', 'subjectAltName=DNS:catalog.example'
    ], { stdio: 'ignore' });
    const fs = require('fs');
    const tlsOptions = {
      key: fs.readFileSync(`${certDir}/key.pem`),
      cert: fs.readFileSync(`${certDir}/cert.pem`)
    };
    const secureContext = tls.createSecureContext(tlsOptions);
    const captured = {};
    const server = https.createServer({
      ...tlsOptions,
      SNICallback: (servername, callback) => { captured.sni = servername; callback(null, secureContext); }
    }, (req, res) => {
      captured.host = req.headers.host;
      res.end('pinned-ok');
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      // The hostname would resolve publicly on its own; the only way this
      // request reaches the local server is if Undici honors the pinned
      // lookup callback instead of resolving the hostname itself.
      const response = await pinnedUndiciFetch(new URL(`https://catalog.example:${port}/feed.xml`), {
        method: 'GET',
        headers: {},
        signal: controller.signal
      }, { address: '127.0.0.1', family: 4 }, {
        dispatcherFactory: options => new UndiciAgent({
          ...options,
          connect: { ...options.connect, rejectUnauthorized: false }
        })
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(await response.text(), 'pinned-ok');
      assert.strictEqual(captured.host, `catalog.example:${port}`);
      assert.strictEqual(captured.sni, 'catalog.example');
    } finally {
      clearTimeout(timeout);
      await new Promise(resolve => server.close(resolve));
      rmSync(certDir, { recursive: true, force: true });
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
