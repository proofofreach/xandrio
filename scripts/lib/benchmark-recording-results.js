'use strict';

// Time the actual search screen with repeatable networking delays. The
// production server and both browser engines use the same streaming code.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');

module.exports = async function benchmarkResults({ origin, headers, json, credentials, mode, trace, look, begin, finish }) {
  const engine = process.env.RECORDINGS_BROWSER || 'chromium';
  const rttMs = Number(process.env.RECORDINGS_RTT_MS || 0);
  const browser = await ({ chromium, webkit })[engine].launch();
  const errors = [];
  try {
    // Seed one real library entry from the local speech fixture before
    // timing anything. No search in the benchmark may start a transfer.
    await json('/api/audiobooks/config', 'PUT', { apiKey: credentials.apiKey, catalog: 'audiobookbay' });
    const savedId = await finish(await begin((await look()).results[0].selection));
    const offset = (await trace()).length;
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 }, extraHTTPHeaders: { Authorization: headers.Authorization }
    });
    page.on('pageerror', err => errors.push(err.message));
    // Routing disables browser caching and can send Cache-Control:
    // no-cache. Delay the same fetch without changing its headers.
    if (rttMs) await page.addInitScript(ms => {
      const send = window.fetch.bind(window);
      window.fetch = async (url, options) => {
        if (String(url).endsWith('/api/audiobooks/search')) await new Promise(resolve => setTimeout(resolve, ms));
        return send(url, options);
      };
    }, rttMs);
    const input = page.locator('#search-input');
    async function start(provider, wide = false, library = false) {
      await mode(provider);
      await json('/api/audiobooks/config', 'PUT', { apiKey: credentials.apiKey, catalog: 'audiobookbay',
        knaben: wide, pirateBay: wide });
      if (library) {
        await page.goto(origin + '/#/library');
        await page.locator('#library-list [data-book-id="' + savedId + '"]').first().waitFor({ state: 'attached' });
      }
      await page.goto(origin + '/#/search');
      await input.waitFor();
      await page.locator('#search-filter-toggle').click();
      await page.locator('#search-filter-close').click();
    }
    async function search(query, action, title, expected, artwork = true) {
      await input.fill(query);
      await input.evaluate((field, { action, title, artwork }) => {
        window.timing = null;
        field.addEventListener('keydown', () => {
          const start = performance.now();
          const sample = {};
          function check() {
            const ms = Math.round((performance.now() - start) * 10) / 10;
            const box = document.getElementById('audiobook-results');
            const rows = Array.from(box.querySelectorAll('.recording-result'));
            const match = rows.find(row => {
              const button = row.querySelector('button.result-card-action:enabled');
              const bounds = button?.getBoundingClientRect();
              return button?.textContent === action && bounds.width && bounds.bottom > 0 && bounds.top < innerHeight &&
                (!title || row.querySelector('h3').textContent === title);
            });
            if (match) {
              sample.actionMs ??= ms;
              const image = match.querySelector('img');
              if (image?.naturalWidth && image.offsetWidth) sample.coverMs ??= ms;
              if (!box.querySelector('.recording-loading')) {
                sample.completeMs ??= ms;
                sample.count = rows.length;
                if (!artwork || sample.coverMs) {
                  window.timing = sample;
                  return;
                }
              }
            }
            requestAnimationFrame(check);
          }
          requestAnimationFrame(check);
        }, { once: true, capture: true });
      }, { action, title, artwork });
      await input.press('Enter');
      await page.waitForFunction(() => window.timing, null, { timeout: 10000 });
      const timing = await page.evaluate(() => window.timing);
      assert.equal(timing.count, expected, query);
      return timing;
    }
    for (let run = 1; run <= 5; run++) {
      await start('timed-normal', false, true);
      const saved = await search('The Quiet City', 'Open', 'The Quiet City', 1);
      await start('timed-normal');
      const author = () => search('Jack Kerouac', 'Request', '', 10);
      const cold = await author();
      const repeat = await author();
      const book = await search('Big Sur', 'Request', 'Big Sur', 1);
      await start('reader-timed', true);
      const set = await search('Harry Potter Stephen Fry', 'Add', '', 9, false);
      const volume = await search('Harry Potter Order of Phoenix', 'Add', 'Harry Potter and the Order of the Phoenix', 9, false);
      console.log(JSON.stringify({ engine, rttMs, run, saved, cold, repeat, book, set, volume }));
    }
    assert.deepEqual(errors, []);
    assert.doesNotMatch(await trace(), /UNEXPECTED|LEAK/);
    assert.doesNotMatch((await trace()).slice(offset), /createtorrent|requestdl/);
  } finally {
    await browser.close();
  }
};
