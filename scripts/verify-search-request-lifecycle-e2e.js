// Failure-first browser/HTTP coverage: repeated Enter duplicates searches;
// changed input, cleared input and changed language leave obsolete requests open.
// Rendered inspection also found hidden import status styled as visible text.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { chromium, webkit } = require('playwright');
const root = path.resolve(__dirname, '..');
const browserName = process.env.SEARCH_REQUEST_BROWSER || 'chromium';
const phase = process.env.SEARCH_REQUEST_PHASE || `search-${browserName}`;
const output = path.join(root, 'output/server-performance/browser');
const sources = [{ id: 'gutenberg', label: 'Gutenberg', configured: true, enabled: true, searchAvailable: true }];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function payload(title, source = 'gutenberg') {
  const edition = { hash: `hash-${title}`, title, author: 'Fixture Author', source, format: 'EPUB' };
  return { works: [{ id: `work-${title}`, title, author: edition.author, sources: [source], bestEdition: edition, editions: [edition] }], sourceStatus: { [source]: { ok: true, count: 1 } } };
}
(async () => {
  await fs.mkdir(output, { recursive: true });
  const app = express(); app.use(express.json());
  let server, browser, context, requests = [], failNext = false;
  const results = [];
  app.get('/api/auth/status', (_req, res) => res.json({ authenticationRequired: false, authenticated: true }));
  app.get('/api/search/sources', (_req, res) => res.json({ sources }));
  app.post('/api/search', (req, res) => {
    const item = { query: req.body.query, language: req.body.language, closed: false, completed: false, startedAt: performance.now() };
    requests.push(item);
    res.on('close', () => { item.closed = true; item.closedAfterMs = performance.now() - item.startedAt; });
    if (item.query === 'two catalogs') {
      const first = payload('First title');
      const other = { ...first.works[0].bestEdition, hash: 'other', format: 'PDF' };
      first.works[0].editions.push(other);
      res.type('application/x-ndjson');
      res.write(JSON.stringify({ ...first, partial: true }) + '\n');
      item.release = () => {
        const late = payload('Later title', 'internetarchive');
        const work = first.works[0];
        work.editions.reverse();
        work.bestEdition = other;
        work.id = 'merged-id';
        res.end(JSON.stringify({ works: [...late.works, work],
          sourceStatus: { ...first.sourceStatus, ...late.sourceStatus } }) + '\n');
        item.completed = true;
      };
      return;
    }
    if (item.query.startsWith('stream-') && req.get('accept')?.includes('application/x-ndjson')) {
      const first = payload(item.query);
      const edition = first.works[0].bestEdition;
      first.works[0].editions.push({ ...edition, hash: 'other', format: 'PDF' });
      res.type('application/x-ndjson');
      res.write(JSON.stringify(first) + '\n');
      const update = JSON.stringify({ updates: [
        { source: 'zlibrary', hash: edition.hash, coverUrl: '/wrong.jpg' },
        { source: edition.source, hash: edition.hash, coverUrl: '/cover.jpg', openLibraryWorkKey: '/works/OL456W', title: 'Do not replace' }
      ] });
      res.write(update.slice(0, 5));
      item.release = () => {
        if (res.destroyed || res.writableEnded) return;
        item.completed = true;
        res.end(item.query.endsWith('broken') ? 'broken' : update.slice(5) + '\n');
      };
      return;
    }
    item.release = () => { if (!res.destroyed && !res.writableEnded) { item.completed = true; res.json(payload(item.query)); } };
    if (failNext) { failNext = false; item.completed = true; return res.status(503).json({ error: 'Fixture search unavailable' }); }
    if (!item.query.startsWith('held')) item.release();
  });
  app.get('/api/settings/client', (_req, res) => res.json({ settings: { defaultSearchSources: ['gutenberg'] } }));
  app.get('/api/legal/operator-policy', (_req, res) => res.json({ version: 1, acknowledged: true, unverifiedSourcesEnabled: false }));
  app.get('/api/library', (_req, res) => res.json({ books: [] }));
  app.get('/api/listening-queue', (_req, res) => res.json({ queue: { bookIds: [], bookSettings: {} }, books: [] }));
  app.all('/api/*path', (_req, res) => res.json({}));
  const fixtureLimit = rateLimit({ windowMs: 60_000, limit: 1000 });
  if (process.env.SEARCH_REQUEST_SOURCE_FILE) app.get('/js/views/search.js', fixtureLimit, (_req, res) => res.sendFile(path.resolve(process.env.SEARCH_REQUEST_SOURCE_FILE)));
  app.use(fixtureLimit, express.static(path.join(root, 'public')));
  async function until(predicate, description) {
    const deadline = Date.now() + 2500;
    while (!predicate() && Date.now() < deadline) await pause(20);
    assert(predicate(), description);
  }
  const evidence = () => requests.map(({ release, ...item }) => item);
  try {
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await (browserName === 'webkit' ? webkit : chromium).launch();
    async function check(name, run) {
      requests = []; failNext = false;
      // Apply the same HTTP fixture budget independently to each new browser context.
      fixtureLimit.resetKey('127.0.0.1');
      context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
      await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
      const page = await context.newPage(); page.setDefaultTimeout(6000);
      try {
        await page.goto(`${origin}/#/search`);
        await page.locator('[data-search-source="gutenberg"][aria-pressed="true"]').waitFor({ state: 'attached' });
        await page.waitForLoadState('networkidle');
        await run(page);
        results.push({ name, passed: true, requests: evidence() }); console.log(`PASS ${name}`);
      } catch (error) {
        results.push({ name, passed: false, error: error.message, requests: evidence() }); console.error(`FAIL ${name}: ${error.message}`);
      } finally {
        requests.forEach(item => item.release());
        await context.tracing.stop({ path: path.join(output, `${phase}-${results.length}.zip`) });
        await context.close(); context = null;
      }
    }
    async function submit(page, query) {
      await page.locator('#search-input').fill(query); await page.locator('#search-input').press('Enter');
      await until(() => requests.some(item => item.query === query), 'search reaches HTTP server');
    }
    await check('first frame is interactive, metadata preserves choices and an edit cancels the stream', async page => {
      await submit(page, 'stream-fast');
      await page.locator('.edition-count').click();
      assert.equal(await page.locator('#search-btn').isEnabled(), true);
      assert.equal(requests[0].completed, false);
      const option = page.locator('[data-edition-choice="1"]');
      await option.focus();
      requests[0].release();
      await page.locator('[data-result-cover][src$="/cover.jpg"]').waitFor({ state: 'attached' });
      assert.ok(await option.evaluate(el => document.activeElement === el));
      assert.equal(await page.locator('.result-card-title').textContent(), 'stream-fast');
      await submit(page, 'stream-obsolete');
      await page.getByText('stream-obsolete', { exact: true }).first().waitFor();
      await submit(page, 'Changed query');
      await until(() => requests[1].closed, 'unused metadata request was cancelled');
      await page.locator('.result-card-title').filter({ hasText: 'Changed query' }).waitFor();
      await submit(page, 'stream-broken');
      await page.locator('.result-card-title').filter({ hasText: 'stream-broken' }).waitFor();
      requests[3].release();
      await pause(150);
      assert.equal(await page.locator('.result-card-title').textContent(), 'stream-broken');
    });
    await check('late catalogs preserve the selected edition and focus when results merge', async page => {
      await submit(page, 'two catalogs');
      await page.locator('.edition-count').click();
      await page.locator('[data-edition-choice="1"]').focus();
      requests[0].release();
      await page.locator('.result-card-title').filter({ hasText: 'Later title' }).waitFor();
      assert.equal(await page.locator('.result-card').count(), 2);
      assert.equal(await page.locator('details[open] .edition-option:focus').count(), 1);
      assert.match(await page.locator('details[open] .edition-option:focus').innerText(), /PDF/);
      assert.equal(await page.locator('.is-searching').count(), 0);
      await page.screenshot({ path: path.join(output, phase + '-merged.png') });
    });
    await check('repeated Enter shares one active search', async page => {
      await submit(page, 'held-repeat');
      await page.locator('#search-input').press('Enter'); await page.locator('#search-input').press('Enter');
      await pause(250);
      assert.equal(requests.length, 1, 'one query must produce one HTTP request while pending');
      requests[0].release(); await page.locator('.result-card-title').filter({ hasText: 'held-repeat' }).waitFor();
    });
    await check('editing a query cancels its obsolete HTTP request', async page => {
      await submit(page, 'held-old'); await page.locator('#search-input').fill('new query');
      await until(() => requests[0].closed && !requests[0].completed, 'editing closes the obsolete request before it finishes');
      assert.equal(await page.locator('.is-searching').count(), 0, 'source loading state clears with cancelled work');
      await page.locator('#search-input').press('Enter'); await page.locator('.result-card-title').filter({ hasText: 'new query' }).waitFor();
      assert.equal(requests.length, 2);
    });
    await check('clearing the query cancels work and restores controls', async page => {
      await submit(page, 'held-clear'); await page.locator('#search-clear-btn').click();
      await until(() => requests[0].closed && !requests[0].completed, 'clearing closes the obsolete request');
      assert.equal(await page.locator('#search-btn').isEnabled(), true);
      assert.equal(await page.locator('.is-searching').count(), 0);
      assert.equal(await page.locator('#search-results .result-card').count(), 0);
      assert.equal(new URL(page.url()).searchParams.has('q'), false);
    });
    await check('changing language cancels the old search and applies the new language', async page => {
      await submit(page, 'held-language'); await page.locator('#search-filter-toggle').click();
      await page.locator('#language-filter').selectOption('fr');
      await until(() => requests[0].closed && !requests[0].completed, 'language change closes the obsolete request');
      await page.locator('#search-input').fill('French book'); await page.locator('#search-input').press('Enter');
      await page.locator('.result-card-title').filter({ hasText: 'French book' }).waitFor();
      assert.equal(requests.at(-1).language, 'fr');
    });
    await check('late old responses cannot replace current results', async page => {
      await submit(page, 'held-stale'); await submit(page, 'Current book');
      await page.locator('.result-card-title').filter({ hasText: 'Current book' }).waitFor();
      requests[0].release(); await pause(100);
      assert.deepEqual(await page.locator('.result-card-title').allTextContents(), ['Current book']);
      if (process.env.SEARCH_REQUEST_SCREENSHOTS === '1') {
        await page.screenshot({ path: path.join(output, `${phase}-desktop.png`), fullPage: true });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await page.screenshot({ path: path.join(output, `${phase}-phone.png`), fullPage: true });
      }
    });
    await check('a failed search can be retried', async page => {
      failNext = true; await submit(page, 'Retry book');
      await page.locator('[data-search-retry]').click(); await page.locator('.result-card-title').filter({ hasText: 'Retry book' }).waitFor();
      assert.equal(requests.length, 2);
    });
    // A stalled or invalid response must release the controls and offer retry.
    await check('a stalled search stops and can be retried', async page => {
      await page.clock.install();
      await submit(page, 'held-timeout');
      await page.clock.fastForward(90000);
      await until(() => requests[0].closed, 'the browser closes a stalled request');
      await page.locator('[data-search-retry]').click();
      await until(() => requests.length === 2, 'retry starts a new search');
      requests[1].release();
      await page.locator('.result-card-title').waitFor();
    });
    await check('invalid search response offers retry instead of zero matches', async page => {
      await page.route('**/api/search', route => route.fulfill({ json: {} }), { times: 1 });
      await page.locator('#search-input').fill('Retry query');
      await page.locator('#search-input').press('Enter');
      await page.locator('[data-search-retry]').click({ timeout: 2000 });
      await page.locator('.result-card-title').waitFor();
    });
    async function add(page, query) {
      await submit(page, query);
      await page.locator('[data-work-add]').click();
    }
    await check('a delayed import does not open over a new search or refresh twice', async page => {
      let pending, opens = 0, refreshes = 0;
      await page.route('**/api/download', route => { pending = route; });
      await page.route('**/api/book/previous*', route => { opens++; return route.fulfill({ status: 404, json: {} }); });
      await page.route('**/api/library*', route => { refreshes++; return route.fulfill({ json: { books: [] } }); });
      await add(page, 'First choice');
      await until(() => pending, 'import started');
      await submit(page, 'New choice');
      await page.locator('.result-card-title').waitFor();
      await pending.fulfill({ json: { success: true, bookId: 'previous' } });
      await page.locator('[data-import-open]').waitFor();
      await until(() => refreshes, 'library refreshed');
      await pause(150);
      assert.deepEqual({ opens, refreshes }, { opens: 0, refreshes: 1 });
      assert.equal(await page.locator('.result-card-title').textContent(), 'New choice');
    });
    await check('a late failure stays on its activity card without taking focus', async page => {
      let pending;
      await page.route('**/api/download', route => { pending = route; });
      await add(page, 'Slow book');
      await until(() => pending, 'import started');
      await page.locator('#search-input').fill('A different title');
      await pending.fulfill({ status: 503, json: { error: 'Source temporarily unavailable' } });
      await page.locator('[data-import-job][data-status="failed"]').waitFor();
      assert.equal(await page.locator('#download-error').isVisible(), false);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'search-input');
    });
    await check('a generic 429 never claims a Z-Library daily limit', async page => {
      await page.route('**/api/download', route => route.fulfill({ status: 429, json: { error: 'Too many requests' } }));
      await add(page, 'Throttled');
      await page.locator('#download-error').waitFor();
      const message = await page.locator('#download-error').textContent();
      assert.match(message, /Too many requests/);
      assert.doesNotMatch(message, /Z-Library|Anna.s Archive/);
    });
    await check('missing job details leave the edition available for retry', async page => {
      await page.route('**/api/download', route => route.fulfill({ status: 202, json: {} }));
      await add(page, 'Incomplete');
      await page.locator('[data-import-job][data-status="failed"]').waitFor({ timeout: 2000 });
      assert.equal(await page.locator('[data-work-add]').isEnabled(), true);
    });
    await check('a stalled progress request reconnects and sees completion', async page => {
      await page.clock.install();
      let polls = 0;
      await page.route('**/api/download', route => route.fulfill({ status: 202, json: { jobId: 'stalled' } }));
      await page.route('**/api/download/stalled/events', route => route.fulfill({ status: 502 }));
      await page.route('**/api/download/stalled/status', route => {
        if (++polls === 1) return;
        return route.fulfill({ json: { status: 'complete', result: { success: true, bookId: 'finished' } } });
      });
      await add(page, 'Interrupted');
      await until(() => polls === 1, 'poll started');
      await page.locator('#search-input').fill('Moved on');
      await page.clock.fastForward(30000);
      await page.clock.fastForward(3000);
      await until(() => polls === 2, 'poll retried');
      await page.locator('[data-import-open]').waitFor();
    });
    await check('a previous failed attempt cannot hide a newer completed retry after reload', async page => {
      await page.route('**/api/imports', route => route.fulfill({ json: { jobs: [
        { jobId: 'new', requestHash: 'hash-Again', createdAt: '2026-01-02T12:00:00Z', status: 'complete', result: { success: true, bookId: 'added' } },
        { jobId: 'old', requestHash: 'hash-Again', createdAt: '2026-01-01T12:00:00Z', status: 'failed', error: { error: 'Unavailable' } }
      ] } }));
      await page.reload();
      await page.locator('[data-import-job="old"]').waitFor();
      await submit(page, 'Again');
      await page.locator('[data-result-add]').waitFor();
      assert.equal(await page.locator('[data-result-add]').getAttribute('data-state'), 'added');
    });
    await check('a selected edition stays the same when bestEdition is not first', async page => {
      const data = payload('Chosen book');
      data.works[0].editions.unshift(payload('Other edition').works[0].bestEdition);
      let selected;
      await page.route('**/api/search', route => route.fulfill({ json: data }));
      await page.route('**/api/download', route => {
        selected = route.request().postDataJSON().hash;
        return route.fulfill({ status: 202, json: { jobId: 'chosen' } });
      });
      await page.locator('#search-input').fill('Chosen book');
      await page.locator('#search-input').press('Enter');
      await page.locator('[data-result-add]').click();
      await until(() => selected, 'edition requested');
      assert.equal(selected, 'hash-Chosen book');
    });
    await check('an older import cannot open over a second choice in the same results', async page => {
      const data = payload('First');
      data.works.push(payload('Second').works[0]);
      const pending = [];
      let opens = 0;
      await page.route('**/api/search', route => route.fulfill({ json: data }));
      await page.route('**/api/download', route => { pending.push(route); });
      await page.route('**/api/book/first*', route => { opens++; return route.fulfill({ status: 404, json: {} }); });
      await page.locator('#search-input').fill('Two choices');
      await page.locator('#search-input').press('Enter');
      await page.locator('[data-result-add]').first().click();
      await page.locator('[data-result-add]').last().click();
      await until(() => pending.length === 2, 'both editions requested');
      await pending[0].fulfill({ json: { success: true, bookId: 'first' } });
      await page.locator('[data-import-open]:visible').waitFor();
      await pause(150);
      assert.equal(opens, 0);
    });
    await check('cached results are identified with filters closed and clear on edit', async page => {
      const data = payload('Saved book');
      data.sourceStatus.gutenberg.cached = true;
      await page.route('**/api/search', route => route.fulfill({ json: data }));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('#search-input').fill('Saved');
      await page.locator('#search-input').press('Enter');
      await page.locator('.result-card-title').waitFor();
      const summary = page.locator('#search-filter-summary');
      assert.match(await summary.innerText(), /cached/i);
      await page.locator('#search-input').fill('New title');
      assert.doesNotMatch(await summary.innerText(), /cached/i);
    });
    await check('a source timeout offers one-tap retry and preserves filters', async page => {
      await page.route('**/api/search', route => route.fulfill({ json: {
        works: [], sourceStatus: { gutenberg: { ok: false, errorCode: 'SEARCH_TIMEOUT' } }
      } }), { times: 1 });
      await page.locator('#search-input').fill('Timed out');
      await page.locator('#search-input').press('Enter');
      await page.locator('[data-search-retry]').click({ timeout: 2000 });
      await page.locator('.result-card-title').waitFor();
      assert.equal(new URL(page.url()).searchParams.get('sources'), 'gutenberg');
    });
    await check('access errors preserve the server’s recovery instructions', async page => {
      await page.route('**/api/download', route => route.fulfill({
        status: 403, json: { error: 'This catalog is unavailable.', suggestion: 'Check catalog access in Settings.' }
      }));
      await add(page, 'Access');
      await page.locator('#download-error').waitFor();
      assert.match(await page.locator('#download-error').innerText(), /Check catalog access in Settings/);
    });
    for (const width of [390, 1280]) {
      await check(`an unhealthy Z-Library search offers a deliberate Internet Archive retry at ${width}px`, async page => {
        await page.setViewportSize({ width, height: 844 });
        const contacted = [];
        await page.route('**/api/search/sources', route => route.fulfill({
          json: { sources: ['zlibrary', 'internetarchive'].map(id => ({ id, configured: true, enabled: true })) }
        }));
        await page.route('**/api/search', route => {
          const body = route.request().postDataJSON();
          contacted.push(body);
          return route.fulfill({ json: body.sources.includes('zlibrary') ? {
            works: [], sourceStatus: { zlibrary: { ok: false, errorCode: 'ZLIB_SEARCH_DEGRADED' } }
          } : payload('Alternate edition', 'internetarchive') });
        });
        await page.goto(`${origin}/?sources=zlibrary#/search`);
        await page.locator('[data-search-source="zlibrary"][aria-pressed="true"]').waitFor({ state: 'attached' });
        await page.locator('#search-input').fill('Pride & Prejudice #1');
        await page.locator('#search-input').press('Enter');
        const action = page.getByRole('button', { name: 'Search Internet Archive' });
        await action.waitFor();
        assert.equal(await page.locator('#search-results iframe, #search-results a[href^="http"]').count(), 0);
        assert.equal(page.context().pages().length, 1, 'search stays inside Xandrio');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        assert.equal(contacted.length, 1);
        await page.screenshot({ path: path.join(output, `${phase}-degraded-${width}.png`) });
        await action.click();
        await page.locator('.result-card-title').waitFor();
        assert.match(await page.locator('.result-card').innerText(), /Internet Archive/i);
        assert.deepEqual(contacted[1], { ...contacted[0], sources: ['internetarchive'] });
        assert.equal(new URL(page.url()).searchParams.get('sources'), 'internetarchive');
      });
      await check(`retired source is dropped and a login refusal opens Sources at ${width}px`, async page => {
        const contacted = [];
        page.on('request', request => { if (request.url().includes('/api/annas/')) contacted.push(request.url()); });
        await page.setViewportSize({ width, height: 844 });
        await page.route('**/api/settings/client', route => route.fulfill({
          json: { settings: { defaultSearchSources: ['annas', 'zlibrary'] } }
        }));
        await page.route('**/api/search/sources', route => route.fulfill({
          json: { sources: [...sources, { id: 'zlibrary', label: 'Z-Library', configured: true, enabled: true }] }
        }));
        await page.route('**/api/zlibrary/status', route => route.fulfill({ json: { state: 'disconnected' } }));
        await page.route('**/api/search', route => {
          contacted.push(route.request().postDataJSON().sources);
          return route.fulfill({ json: { works: [], sourceStatus: {
            zlibrary: { ok: false, errorCode: 'ZLIB_SEARCH_LOGIN_REQUIRED' }
          } } });
        });
        await page.goto(`${origin}/?sources=annas,zlibrary#/search`);
        await page.locator('[data-search-source="zlibrary"][aria-pressed="true"]').waitFor({ state: 'attached' });
        assert.equal(await page.locator('[data-search-source="annas"], [data-provider="annas"], #annas-form').count(), 0);
        await page.locator('#search-input').fill('Pride and Prejudice');
        await page.locator('#search-input').press('Enter');
        const action = page.getByRole('button', { name: 'Open Z-Library account', exact: true });
        await action.waitFor();
        await page.screenshot({ path: path.join(output, `${phase}-login-${width}.png`) });
        await action.click();
        await page.waitForURL(/#\/settings\/sources$/);
        const row = page.locator('[data-provider="zlibrary"]');
        await page.locator('#zlib-account[open] #zlib-email').waitFor({ timeout: 3000 });
        await page.waitForFunction(() => {
          const field = document.querySelector('#zlib-email').getBoundingClientRect();
          return field.top > 0 && field.bottom < innerHeight - 60;
        }, null, { timeout: 3000 });
        assert.match(await row.innerText(), /linked to the connected account/);
        assert.equal(await row.locator('input').isChecked(), true);
        assert.deepEqual(contacted, [['zlibrary']]);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.screenshot({ path: path.join(output, `${phase}-sources-${width}.png`) });
      });
    }
    await check('idle results do not announce an import that never started', async page => {
      await submit(page, 'Available book'); await page.locator('.result-card-title').waitFor();
      assert.equal(await page.locator('[data-result-import-status]').isVisible(), false);
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.locator('[data-result-import-status]').isVisible(), false);
    });
  } finally {
    requests.forEach(item => item.release()); await context?.close(); await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    await fs.writeFile(path.join(output, `${phase}.json`), JSON.stringify({ browser: browserName, phase, results }, null, 2) + '\n');
  }
  if (results.some(result => !result.passed)) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
