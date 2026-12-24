#!/usr/bin/env node
'use strict';

// A new build reaches an installed app with one download and no restart, and a
// launch never waits for a download that is still running.
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { startScenarioEnvironment } = require('./fixtures/scenarios/lib/environment');

const SHIPPED = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8')
  .match(/const CACHE_VERSION = '([^']+)'/)[1];

// The app as the server would publish it under another build number.
async function startPublisher(origin) {
  const state = { build: SHIPPED, held: null, requests: [] };
  const target = new URL(origin);
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, origin);
    state.requests.push(pathname);
    const upstream = http.request({
      host: target.hostname, port: target.port, path: req.url, method: req.method,
      headers: { ...req.headers, host: target.host, 'accept-encoding': 'identity' }
    }, response => {
      const text = /javascript|html/.test(response.headers['content-type'] || '');
      if (!text) {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
        return;
      }
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', async () => {
        const { 'content-length': _length, etag: _etag, ...headers } = response.headers;
        const body = Buffer.concat(chunks).toString('utf8').replaceAll(SHIPPED, state.build);
        if (state.held?.path === pathname) await state.held.promise;
        res.writeHead(response.statusCode, { ...headers, 'cache-control': 'no-store' });
        res.end(body);
      });
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    origin: `http://127.0.0.1:${server.address().port}`,
    hold(pathname) {
      let release;
      const promise = new Promise(resolve => { release = resolve; });
      state.held = { path: pathname, promise };
      return () => { state.held = null; release(); };
    },
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })
  };
}

(async () => {
  const environment = await startScenarioEnvironment({ proxyPort: 0, datasets: ['full'], defaultDataset: 'full' });
  const publisher = await startPublisher(environment.origin);
  const browser = await chromium.launch();
  let passed = 0;
  const pass = message => { passed += 1; console.log(`  ✓ ${message}`); };
  let release = () => {};
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    let documents = 0;
    await page.exposeFunction('documentStarted', () => { documents += 1; });
    await page.addInitScript(() => { if (location.protocol === 'http:') void window.documentStarted(); });

    const launch = async ({ refresh = false } = {}) => {
      if (!refresh) await page.goto('about:blank');
      documents = 0;
      publisher.state.requests.length = 0;
      if (refresh) await page.reload({ waitUntil: 'commit' });
      else await page.goto(`${publisher.origin}/#/library`, { waitUntil: 'commit' });
      await page.waitForFunction(() => document.querySelector('#library-list .book-item:not(.skeleton)'), null, { timeout: 20000 });
      return page.evaluate(async () => (await import('/js/features/offline.js')).EXPECTED_OFFLINE_SW_VERSION);
    };
    const worker = () => page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return { waiting: Boolean(registration?.waiting), installing: Boolean(registration?.installing) };
    });
    const workerBecomes = async key => {
      const deadline = Date.now() + 20000;
      while (!(await worker())[key]) {
        assert.ok(Date.now() < deadline, `no worker is ${key}: ${JSON.stringify(await worker())}`);
        await page.waitForTimeout(50);
      }
    };

    await launch();
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
    assert.equal(await launch(), SHIPPED);

    publisher.state.build = 'xandrio-v9001';
    assert.equal(await launch(), SHIPPED, 'the launch that finds an update keeps running');
    assert.equal(documents, 1);
    await workerBecomes('waiting');
    pass('an update downloads behind a running app');

    assert.equal(await launch(), 'xandrio-v9001');
    // Closing the app let the browser activate the waiting build.
    assert.equal(documents, 1, 'the app does not start twice');
    assert.equal(publisher.state.requests.filter(name => name === '/app.js').length, 0,
      'a downloaded update is not downloaded again');
    await page.waitForTimeout(500);
    assert.deepEqual(await worker(), { waiting: false, installing: false });
    pass('the next launch switches to it without a restart or a second download');

    assert.equal(await launch(), 'xandrio-v9001');
    assert.equal(documents, 1);
    pass('later launches start directly');

    publisher.state.build = 'xandrio-v9002';
    release = publisher.hold('/js/router.js');
    await launch();
    await workerBecomes('installing');
    const startedAt = Date.now();
    assert.equal(await launch(), 'xandrio-v9001');
    assert.ok(Date.now() - startedAt < 4000, `the launch took ${Date.now() - startedAt} ms`);
    assert.equal((await worker()).installing, true, 'the slow download is still running');
    pass('a launch does not wait for an update that is still downloading');

    release();
    await workerBecomes('waiting');
    assert.equal(await launch({ refresh: true }), 'xandrio-v9002');
    assert.equal(documents, 2);
    pass('a refresh, which keeps the old build alive, hands over with one restart');
  } finally {
    release();
    await browser.close();
    await publisher.close();
    await environment.close();
  }
  console.log(`${passed} passed, 0 failed`);
  process.exit(0);
})().catch(error => {
  console.error(error);
  console.log('0 passed, 1 failed');
  process.exit(1);
});
