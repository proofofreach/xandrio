#!/usr/bin/env node
'use strict';

// The launch opens the likely book's stream in silence, and the tap plays it.
const assert = require('node:assert');
const { chromium, webkit, devices } = require('playwright');
const { startScenarioEnvironment } = require('./fixtures/scenarios/lib/environment');

let passed = 0;
let failed = 0;

const mediaState = page => page.evaluate(() => {
  const audio = document.querySelector('audio');
  return { src: audio.src, paused: audio.paused, time: audio.currentTime, readyState: audio.readyState, error: audio.error?.code ?? null };
});

async function dismissNotice(page) {
  const notice = await page.waitForSelector('#operator-notice-dialog.active', { timeout: 3000 }).catch(() => null);
  if (!notice) return;
  await page.check('#operator-notice-ack');
  await page.click('#operator-notice-continue');
}

async function launch(page, origin, streams = true) {
  const requests = [];
  const listen = request => requests.push(`${request.method()} ${new URL(request.url()).pathname}`);
  await page.goto('about:blank');
  page.on('request', listen);
  const prepared = streams ? null
    : page.waitForResponse(response => /prepare-chapter-audio/.test(response.url()), { timeout: 20000 });
  await page.goto(`${origin}/#/library`, { waitUntil: 'domcontentloaded' });
  await page.locator('.rail-card').first().waitFor({ state: 'attached' });
  if (streams) {
    await page.waitForFunction(() => document.querySelector('audio')?.readyState >= 2, null, { timeout: 15000 })
      .catch(async error => { throw new Error(`${error.message} ${JSON.stringify(await mediaState(page))}`); });
  } else {
    await prepared;
    await page.waitForTimeout(500);
  }
  return { requests, stop: () => page.off('request', listen) };
}

const waitUntilHeard = page => page.waitForFunction(() => {
  const audio = document.querySelector('audio');
  return !audio.paused && audio.currentTime > 0.2;
}, null, { timeout: 15000 });

async function verify(name, type, options, environment, { withoutHls = false } = {}) {
  const browser = await type.launch();
  try {
    const context = await browser.newContext({ ...options, serviceWorkers: 'block' });
    const page = await context.newPage();
    if (withoutHls) await page.addInitScript(() => { HTMLMediaElement.prototype.canPlayType = () => ''; });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    // Leave a book in progress.
    await page.goto(`${environment.origin}/#/player/scn-meridian`, { waitUntil: 'domcontentloaded' });
    await dismissNotice(page);
    await page.locator('#play-pause-btn').click();
    await waitUntilHeard(page);
    await page.waitForTimeout(1500);
    await page.locator('#play-pause-btn').click();
    await page.waitForTimeout(500);

    // An iPhone streams over HLS only. A WebKit build without it (Linux) has no
    // stream to open early and plays the finished chapter instead.
    const streams = await page.evaluate(() => !/iPhone/.test(navigator.userAgent)
      || Boolean(document.createElement('audio').canPlayType('application/vnd.apple.mpegurl')));
    if (withoutHls) assert.equal(streams, false);
    if (!streams) {
      const { stop } = await launch(page, environment.origin, false);
      assert.equal((await mediaState(page)).src, '', `${name}: nothing opens before the tap`);
      await page.evaluate(() => document.querySelector('.rail-card[data-book-id="scn-meridian"]').click());
      await waitUntilHeard(page);
      assert.match((await mediaState(page)).src, /\/api\/audio(?!-hls|-continuous)[a-z-]*\/scn-meridian\//, `${name}: the tap plays the chapter`);
      stop();
      assert.deepEqual(errors, [], name);
      passed++;
      console.log(`  ✓ ${name} (no HLS in this browser)`);
      return;
    }

    const first = await launch(page, environment.origin);
    const warm = await mediaState(page);
    assert.match(warm.src, /\/api\/audio-(?:hls|continuous)\/scn-meridian\//, `${name}: the stream opens before the tap`);
    assert.ok(warm.paused && warm.time === 0, `${name}: nothing plays before the tap`);
    assert.equal(await page.evaluate(() => location.hash), '#/library');
    first.requests.length = 0;
    await page.evaluate(() => document.querySelector('.rail-card[data-book-id="scn-meridian"]').click());
    await waitUntilHeard(page);
    assert.equal((await mediaState(page)).src, warm.src, `${name}: the tap plays the stream that was ready`);
    assert.equal(first.requests.filter(request => /prepare-chapter-audio$|GET \/api\/book\/scn-meridian$/.test(request)).length, 0,
      `${name}: the tap repeats neither the details nor the preparation`);
    assert.equal(await page.locator('#book-title').textContent(), 'The Meridian Line');
    first.stop();

    // A wrong guess: another book opens and plays its own audio.
    await launch(page, environment.origin);
    const other = await page.evaluate(() => [...document.querySelectorAll('#library-list .book-item[data-book-id]')]
      .map(item => item.dataset.bookId).find(id => id !== 'scn-meridian'));
    assert.ok(other, 'the fixture library has a second book');
    await page.evaluate(id => { location.hash = `#/player/${id}`; }, other);
    await page.waitForFunction(id => document.querySelector('audio').src.includes(`/${id}/`), other, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelector('audio').readyState >= 1, null, { timeout: 20000 });
    await page.locator('#play-pause-btn').click();
    await waitUntilHeard(page);
    assert.ok((await mediaState(page)).src.includes(`/${other}/`), `${name}: the chosen book plays`);

    // Leaving for another screen closes an unused guess.
    await launch(page, environment.origin);
    await page.evaluate(() => { location.hash = '#/settings'; });
    await page.waitForFunction(() => !document.querySelector('audio').getAttribute('src'), null, { timeout: 5000 });
    assert.deepEqual(errors, [], name);
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ✗ ${name}\n    ${error.stack || error}`);
  } finally {
    await browser.close();
  }
}

(async () => {
  const environment = await startScenarioEnvironment();
  try {
    await verify('chromium, progressive stream', chromium, { viewport: { width: 1280, height: 800 } }, environment);
    await verify('webkit as an iPhone', webkit, devices['iPhone 15 Pro'], environment);
    await verify('webkit as an iPhone without HLS', webkit, devices['iPhone 15 Pro'], environment, { withoutHls: true });
  } finally {
    await environment.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
