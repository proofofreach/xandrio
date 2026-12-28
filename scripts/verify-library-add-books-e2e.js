#!/usr/bin/env node
// Library search and Add books, in a real browser against the scenario server.
//
// Failure cases: typing in the library asks a book source; a book shows twice
// or a shared one is missing; offline, a book that cannot play is offered; an
// edition the library already has is imported again; a list with a source
// missing passes for the whole answer.
//
// Run: node scripts/verify-library-add-books-e2e.js
//   ADD_BOOKS_E2E_BROWSER=webkit   another engine
//   ADD_BOOKS_E2E_SHOTS=<dir>      keep screenshots
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const playwright = require('playwright');
const { startScenarioEnvironment } = require('../test/fixtures/scenarios/lib/environment');

const browserType = playwright[process.env.ADD_BOOKS_E2E_BROWSER || 'chromium'];
const shots = process.env.ADD_BOOKS_E2E_SHOTS || '';
const VIEWPORTS = [
  { name: 'mobile', width: 390, height: 844, mobile: true },
  { name: 'desktop', width: 1280, height: 800, mobile: false }
];
const SHELF = ['scn-meridian', 'scn-lighthouse'];
const ALL_SOURCES = [
  { id: 'gutenberg', label: 'Project Gutenberg', configured: true, enabled: true, searchAvailable: true },
  { id: 'internetarchive', label: 'Internet Archive', configured: true, enabled: true, searchAvailable: true }
];
const ok = { ok: true, count: 1 };
const timedOut = { ok: false, errorCode: 'SEARCH_TIMEOUT' };

const edition = (hash, title, author) => ({ hash, title, author, source: 'gutenberg', format: 'EPUB', size: '1 MB' });
const work = (id, ...editions) => ({
  id, title: editions[0].title, author: editions[0].author, bestEdition: editions[0], editions, sources: ['gutenberg']
});
const OWNED = work('owned', edition('scn-meridian', 'The Meridian Line', 'Adaeze Okonkwo'));
const SHARED = work('shared', edition('scn-fieldnotes', 'Field Notes on Silence', 'June Calder'));
const OTHER = work('other', edition('new-1', 'Driftwood Correspondence', 'Mara Lindqvist'),
  edition('scn-driftwood', 'Driftwood Correspondence', 'Mara Lindqvist'));
const NEW = work('new', edition('new-2', 'A Title Nobody Has', 'Someone New'));

let passed = 0;
async function check(name, run) {
  await run();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

async function openPage(browser, origin, viewport, { dataset = 'full', locale = 'en-US', recordings } = {}) {
  const context = await browser.newContext({
    locale,
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: viewport.mobile,
    hasTouch: viewport.mobile,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
    extraHTTPHeaders: { 'X-Xandrio-Scenario': `library:${dataset}` }
  });
  const page = await context.newPage();
  const state = { searches: [], downloads: [], shelfPosts: [], shelf: [...SHELF], errors: [], libraryDown: false, answer: null };
  page.on('pageerror', error => state.errors.push(error.message));
  if (dataset === 'full') {
    await page.route('**/api/library', async route => {
      if (state.libraryDown) return route.fulfill({ status: 503, json: { error: 'down' } });
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), shelf: state.shelf } });
    });
  }
  await page.route('**/api/shelf/*', route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop());
    state.shelfPosts.push(`${route.request().method()} ${id}`);
    if (route.request().method() === 'POST') state.shelf.push(id);
    return route.fulfill({ json: { success: true } });
  });
  await page.route('**/api/search/sources', route => route.fulfill({ json: { sources: ALL_SOURCES } }));
  await page.route('**/api/search', route => {
    state.searches.push(route.request().postDataJSON());
    return state.answer(route);
  });
  await page.route('**/api/download', route => {
    state.downloads.push(route.request().postDataJSON().hash);
    return route.fulfill({ status: 502, json: { error: 'Fixture stops here' } });
  });
  if (recordings) {
    await page.route('**/api/audiobooks/config', route => route.fulfill({ json: { enabled: true, catalog: 'all' } }));
    await page.route('**/api/audiobooks/search', route => route.fulfill({ json: { results: recordings } }));
  }
  await page.goto(`${origin}/#/library`);
  if (dataset === 'full') await page.locator('#library-list .book-item:not(.skeleton):not(.hidden)').first().waitFor();
  else await page.locator('.library-first-run').waitFor();
  return { page, context, state };
}

const field = page => page.locator('#library-search');
const online = page => page.locator('#library-search-online');

// The list as a reader sees it: headings and book ids, top to bottom.
function listed(page) {
  return page.locator('#library-list').evaluate(list => [...list.children]
    .filter(node => node.offsetParent !== null && !node.matches('[data-library-filter-empty]'))
    .map(node => node.dataset.bookId || `# ${node.textContent.trim()}`));
}

async function shot(page, viewport, name) {
  if (shots) await page.screenshot({ path: path.join(shots, `${viewport.name}-${name}.png`) });
}

async function chooseScope(page, viewport, scope) {
  if (viewport.mobile) {
    await page.locator('#library-scope-button').click();
    await page.locator(`#library-scope-menu [data-scope-option="${scope}"]`).click();
  } else await page.locator(`.app-sidebar [data-shell-scope="${scope}"]`).click();
}

async function openSearchTab(page) {
  await page.locator('[data-shell-tab="search"], [data-shell-nav="search"]').locator('visible=true').first().click();
  await page.locator('#search-view.active').waitFor();
}

const answerWith = (works, sourceStatus) => route => route.fulfill({ json: { works, sourceStatus } });

async function verifyLibrarySearch(browser, origin, viewport) {
  const { page, context, state } = await openPage(browser, origin, viewport);
  const at = name => `${viewport.name}: ${name}`;
  state.answer = answerWith([NEW], { gutenberg: ok });

  await check(at('the search field is in place without a tap'), async () => {
    const box = await field(page).boundingBox();
    const title = await page.locator('.library-title').boundingBox();
    const list = await page.locator('#library-list').boundingBox();
    assert.ok(box.height >= 44);
    assert.ok(box.y + box.height <= list.y);
    if (viewport.mobile) assert.ok(box.y >= title.y + title.height - 1 && box.width > 340);
    else assert.ok(box.x >= title.x + title.width && Math.abs(box.y + box.height / 2 - title.y - title.height / 2) < 6);
    assert.equal(await field(page).getAttribute('placeholder'), 'Search your library');
    assert.equal(await online(page).isVisible(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  });

  await check(at('this scope comes first, then other shared books, each once'), async () => {
    assert.deepEqual(await listed(page), ['scn-meridian', '# Finished', 'scn-lighthouse']);
    await field(page).fill('e');
    assert.deepEqual(await listed(page), [
      'scn-meridian', 'scn-lighthouse', '# In Shared Library', 'scn-fieldnotes', 'scn-driftwood']);
    assert.equal(await page.locator('.book-shelf-save:visible').count(), 2);
    await shot(page, viewport, 'library-search');
    await field(page).fill('calder silence');
    assert.deepEqual(await listed(page), ['# In Shared Library', 'scn-fieldnotes']);
  });

  await check(at('Save to My Shelf moves the book into this scope'), async () => {
    const save = page.getByRole('button', { name: 'Save to My Shelf: Field Notes on Silence' });
    assert.ok((await save.boundingBox()).height >= 44);
    await save.click();
    await page.waitForFunction(() => document.querySelector('[data-book-id="scn-fieldnotes"]').dataset.onShelf === '1');
    assert.deepEqual(state.shelfPosts, ['POST scn-fieldnotes']);
    assert.deepEqual(await listed(page), ['scn-fieldnotes']);
    assert.equal(await page.evaluate(() => document.activeElement.closest('.book-item')?.dataset.bookId), 'scn-fieldnotes');
  });

  await check(at('scope changes keep the search'), async () => {
    await field(page).fill('driftwood');
    await chooseScope(page, viewport, 'all');
    assert.deepEqual(await listed(page), ['scn-driftwood']);
    await chooseScope(page, viewport, 'downloaded');
    assert.deepEqual(await listed(page), ['# Not downloaded', 'scn-driftwood']);
    await chooseScope(page, viewport, 'shelf');
    assert.deepEqual(await listed(page), ['# In Shared Library', 'scn-driftwood']);
    assert.equal(await field(page).inputValue(), 'driftwood');
  });

  await check(at('"/", Escape and Clear work the field'), async () => {
    await field(page).focus();
    await page.keyboard.press('Escape');
    assert.equal(await field(page).inputValue(), '');
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press('/');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'library-search');
    assert.equal(await field(page).inputValue(), '');
    await field(page).fill('x');
    await page.getByRole('button', { name: 'Clear search' }).first().click();
    assert.equal(await field(page).inputValue(), '');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'library-search');
    assert.equal(await page.locator('#library-search-clear').isVisible(), false);
    assert.deepEqual(await listed(page), ['scn-meridian', 'scn-fieldnotes', '# Finished', 'scn-lighthouse']);
  });

  await check(at('typing and Enter never ask a source; the online button asks once'), async () => {
    await field(page).focus();
    await page.keyboard.type('three body');
    await page.keyboard.press('Enter');
    await page.locator('[data-library-filter-empty]').waitFor();
    assert.match(await page.locator('[data-library-filter-empty]').textContent(), /No matching books/);
    await shot(page, viewport, 'library-no-match');
    await page.waitForTimeout(300);
    assert.deepEqual(state.searches, []);
    assert.match(page.url(), /#\/library$/);
    await page.getByRole('button', { name: 'Search online for “three body”' }).click();
    await page.locator('.result-card[data-work-id="new"]').waitFor();
    assert.deepEqual(state.searches.map(search => search.query), ['three body']);
    assert.equal(await page.locator('#search-input').inputValue(), 'three body');
    assert.equal(new URL(page.url()).searchParams.get('q'), 'three body');
    assert.notEqual(await page.evaluate(() => document.activeElement.id), 'search-input');
  });

  await check(at('Back keeps the library search; opening Add again does not search'), async () => {
    await page.goBack();
    await page.locator('#library-view.active').waitFor();
    assert.equal(await field(page).inputValue(), 'three body');
    await openSearchTab(page);
    await page.waitForTimeout(300);
    assert.equal(state.searches.length, 1);
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press('/');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'search-input');
  });

  assert.deepEqual(state.errors, []);
  await context.close();
}

async function verifyOffline(browser, origin, viewport) {
  const { page, context, state } = await openPage(browser, origin, viewport);
  await page.evaluate(() => {
    const id = 'scn-meridian';
    localStorage.setItem('xandrio_offline_books:default', JSON.stringify({ [id]: {
      manifestVersion: 3, mode: 'full', bookId: id, state: 'ready', chapters: 1, chapterEntries: [{ url: 'one' }],
      titleData: { book: { id, title: 'The Meridian Line' }, chapters: [{ index: 0, title: 'One' }] }
    } }));
    document.dispatchEvent(new CustomEvent('xandrio:offlinechange'));
  });
  await check(`${viewport.name}: offline search covers downloaded books only`, async () => {
    await context.setOffline(true);
    await page.waitForFunction(() => document.getElementById('library-title-text').textContent === 'Downloaded');
    assert.equal(await field(page).getAttribute('placeholder'), 'Search downloaded books');
    await field(page).fill('e');
    assert.deepEqual(await listed(page), ['scn-meridian']);
    await chooseScope(page, viewport, 'all');
    assert.deepEqual(await listed(page), ['scn-meridian']);
    assert.equal(await online(page).isVisible(), false);
    await field(page).fill('field notes');
    assert.match(await page.locator('[data-library-filter-empty]').textContent(), /No matching downloads\s*Reconnect to search the rest/);
    await shot(page, viewport, 'offline-no-match');
  });
  await check(`${viewport.name}: offline, Add books says so and sends nothing`, async () => {
    await openSearchTab(page);
    await page.locator('#search-input').fill('dune');
    await page.locator('#search-btn').click();
    assert.match(await page.locator('#search-results').textContent(), /You're offline/);
    assert.deepEqual(state.searches, []);
  });
  await check(`${viewport.name}: reconnecting restores the whole library search`, async () => {
    await page.locator('[data-shell-tab="library"], [data-shell-nav="library"]').locator('visible=true').first().click();
    await page.locator('#library-view.active').waitFor();
    await context.setOffline(false);
    await page.waitForFunction(() => document.getElementById('library-search').placeholder === 'Search your library');
    assert.deepEqual(await listed(page), ['# In Shared Library', 'scn-fieldnotes']);
    assert.equal(await online(page).isVisible(), true);
  });
  await context.close();
}

async function verifyLongResults(browser, origin, viewport) {
  const recordings = [5, 1, 2, 3, 4, 6, 7, 8].map(volume => ({
    title: volume === 5 ? 'Harry Potter and the Order of the Phoenix' : 'Harry Potter ' + volume,
    volume, directMatch: volume === 5, selection: 'recording-' + volume, author: 'J. K. Rowling',
    format: 'M4B', source: 'torbox', bytes: 500000000
  }));
  const { page, context, state } = await openPage(browser, origin, viewport, { recordings });
  await check(viewport.name + ': scroll past book four to the last audiobook and ebook', async () => {
    const works = Array.from({ length: 29 }, (_, i) => work('w' + i, edition('e' + i, 'Novel ' + i, 'Mira Reed')));
    works.splice(0, 3, work('four', ...[1, 2, 3].map(n => edition('four-' + n, 'Harry Potter 4', 'J. K. Rowling'))));
    state.answer = answerWith(works, { gutenberg: ok });
    await openSearchTab(page);
    // Test keyboard paging even when the lazy-load observer hasn't fired.
    // Mobile still follows the normal observer path.
    if (!viewport.mobile) await page.evaluate(() => { delete window.IntersectionObserver; });
    await page.locator('#search-input').fill('Harry Potter Order of Phoenix');
    await page.locator('#search-input').press('Enter');
    await page.getByText('8 audiobooks · 29 ebooks', { exact: true }).waitFor({ timeout: 5000 });
    const rows = page.locator('#audiobook-results .recording-result');
    assert.deepEqual(await rows.locator('.result-card-title').allTextContents(), recordings.map(item => item.title));
    assert.equal(await rows.locator('.result-card-action:enabled').count(), 8);
    assert.equal(await rows.locator('.edition-disclosure').count(), 0);
    const related = page.getByText('Related audiobooks', { exact: true });
    assert.equal(await related.count(), 1);
    assert.equal(await page.getByText(/No direct match/).count(), 0);
    assert((await rows.first().boundingBox()).y < (await related.boundingBox()).y);
    assert((await related.boundingBox()).y < (await rows.nth(1).boundingBox()).y);
    await shot(page, viewport, 'direct-series-match');
    const heading = page.locator('#search-results').getByRole('heading', { name: 'Ebooks', exact: true });
    assert((await rows.last().boundingBox()).y < (await heading.boundingBox()).y);
    await page.locator('#search-results .result-card[data-work-id="four"] .edition-disclosure').waitFor();
    if (!viewport.mobile) {
      await page.bringToFront();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'search-matches');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.keyboard.press('ArrowDown');
      await page.waitForFunction(() => scrollY > 0, null, { timeout: 1500 });
      await page.keyboard.press('PageDown');
      await page.waitForFunction(() => document.querySelectorAll('.recording-result')[4].getBoundingClientRect().bottom < innerHeight,
        null, { timeout: 2000 });
    }
    await page.mouse.move(viewport.width / 2, viewport.height / 2);
    const targets = [rows.last(), page.locator('.result-card[data-work-id="w28"]')];
    if (viewport.mobile) targets.unshift(rows.nth(4));
    const visible = box => box && box.y >= 0 && box.y + box.height <= viewport.height - (viewport.mobile ? 60 : 0);
    for (const row of targets) {
      for (let i = 0; i < 24; i++) {
        const box = await row.count() && await row.boundingBox();
        if (visible(box)) break;
        if (!viewport.mobile) {
          const before = await page.evaluate(() => scrollY);
          await page.keyboard.press('PageDown');
          // WebKit animates page jumps. Wait for progress before the next key.
          await page.waitForFunction(y => scrollY > y ||
            scrollY + innerHeight >= document.documentElement.scrollHeight - 1, before, { timeout: 2500 });
        } else {
          if (browserType === playwright.webkit) await page.evaluate(() => scrollBy(0, 300));
          else await page.mouse.wheel(0, 300);
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        }
      }
      const box = await row.boundingBox({ timeout: 1000 });
      assert(visible(box), JSON.stringify(box));
    }
    assert.deepEqual(state.errors, []);
  });
  await context.close();
}

async function verifyAddBooks(browser, origin, viewport) {
  const { page, context, state } = await openPage(browser, origin, viewport);
  const at = name => `${viewport.name}: ${name}`;
  const card = id => page.locator(`.result-card[data-work-id="${id}"]`);
  const search = async query => {
    await page.locator('#search-input').fill(query);
    await page.locator('#search-btn').click();
  };
  const useBothSources = async () => {
    await page.locator('#search-filter-toggle').click();
    await page.locator('[data-search-source="internetarchive"][aria-pressed="false"]').click();
    if (viewport.mobile) await page.locator('#search-filter-close').click();
    else await page.locator('#search-filter-toggle').click();
  };

  await check(at('Add books is named the same everywhere'), async () => {
    const link = page.locator('[data-shell-tab="search"], [data-shell-nav="search"]').locator('visible=true').first();
    assert.equal((await link.textContent()).trim(), viewport.mobile ? 'Add' : 'Add books');
    await openSearchTab(page);
    assert.equal(await page.locator('.search-header h2').textContent(), 'Add books');
    await page.getByRole('searchbox', { name: 'Title or author to add' }).waitFor();
    await page.getByRole('button', { name: 'Search', exact: true }).waitFor();
    await page.getByRole('button', { name: /^Language and sources/ }).waitFor();
    assert.equal(await page.getByRole('button', { name: /^Upload a file/ }).isVisible(), true);
  });

  await check(at('owned editions open or save; another edition is only a hint'), async () => {
    state.answer = answerWith([OWNED, SHARED, OTHER, NEW], { gutenberg: ok });
    await search('mixed');
    await card('new').waitFor();
    assert.match(await card('owned').textContent(), /On My Shelf/);
    assert.equal(await card('owned').locator('[data-result-add]').textContent(), 'Open');
    assert.match(await card('shared').textContent(), /In Shared Library/);
    assert.equal(await card('shared').locator('[data-result-add]').textContent(), 'Save to My Shelf');
    assert.match(await card('other').locator('[data-result-holding]').textContent(), /^Another edition is in Shared Library$/);
    assert.equal(await card('other').locator('[data-result-add]').textContent(), 'Add');
    assert.equal(await card('new').locator('[data-result-holding]').isVisible(), false);
    await card('other').locator('summary').click();
    assert.match(await card('other').locator('[data-edition-choice="1"]').textContent(), /In Shared Library · Save to My Shelf/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    await shot(page, viewport, 'add-books');
  });

  await check(at('saving an owned edition imports nothing'), async () => {
    await card('shared').locator('[data-result-add]').click();
    await page.waitForFunction(() => document.querySelector('[data-work-id="shared"] [data-result-add-label]').textContent === 'Open');
    assert.match(await card('shared').locator('[data-result-holding]').textContent(), /On My Shelf/);
    // The cover and the version list lead to the same place as the button.
    await card('other').locator('[data-edition-choice="1"]').click();
    await page.waitForFunction(() => /On My Shelf · Open/.test(document.querySelector('[data-edition-choice="1"]').textContent));
    assert.deepEqual(state.shelfPosts, ['POST scn-fieldnotes', 'POST scn-driftwood']);
    assert.deepEqual(state.downloads, []);
  });

  await check(at('another edition can still be added'), async () => {
    await card('other').locator('[data-result-add]').click();
    await page.waitForFunction(() => document.querySelector('[data-work-id="other"] [data-result-add-label]').textContent === 'Retry');
    assert.deepEqual(state.downloads, ['new-1']);
  });

  await check(at('Open goes to the book and imports nothing'), async () => {
    await card('owned').locator('[data-work-add]').click();
    await page.waitForURL(/#\/player\/scn-meridian/);
    // The address changes before the player shows; go back from the player.
    await page.locator('#player-view.active').waitFor();
    assert.deepEqual(state.downloads, ['new-1']);
    await page.goBack();
    await page.locator('#search-view.active').waitFor();
  });

  await check(at('a source that failed is named beside the results'), async () => {
    await useBothSources();
    state.answer = answerWith([NEW], { gutenberg: ok, internetarchive: timedOut });
    await search('partial');
    await page.locator('.search-incomplete').waitFor();
    assert.match(await page.locator('.search-incomplete p').textContent(), /^Could not search Internet Archive \(timed out\)\. Other sources answered\.$/);
    await shot(page, viewport, 'add-books-incomplete');
    state.answer = answerWith([NEW], { gutenberg: ok, internetarchive: ok });
    await page.locator('[data-search-again]').click();
    await page.locator('.search-incomplete').waitFor({ state: 'detached' });
    await card('new').waitFor();
    assert.equal(await page.locator('.search-incomplete').count(), 0);
  });

  await check(at('no match with a source missing is not "No results"'), async () => {
    state.answer = answerWith([], { gutenberg: { ok: true, count: 0 }, internetarchive: timedOut });
    await search('nothing here');
    const text = await page.locator('#search-results .empty-state-modern').textContent();
    assert.match(text, /Search incomplete\s*No matches in Project Gutenberg\. Could not search Internet Archive \(timed out\)\./);
    state.answer = answerWith([], { gutenberg: { ok: false, errorCode: 'GUTENBERG_SEARCH_UNAVAILABLE' }, internetarchive: timedOut });
    await search('nobody answers');
    await page.getByRole('heading', { name: 'Sources unavailable' }).waitFor();
    state.answer = answerWith([], { gutenberg: { ok: true, count: 0 }, internetarchive: { ok: true, count: 0 } });
    await search('truly nothing');
    await page.getByRole('heading', { name: 'No results found' }).waitFor();
  });

  await check(at('a response that ends early says results may be missing'), async () => {
    const frame = { works: [NEW], partial: true, sourceStatus: { gutenberg: ok } };
    state.answer = route => route.fulfill({ contentType: 'application/x-ndjson', body: `${JSON.stringify(frame)}\n` });
    await search('cut short');
    await page.locator('.search-incomplete').waitFor();
    assert.match(await page.locator('.search-incomplete p').textContent(), /stopped early/);
    assert.doesNotMatch(await page.locator('#search-results-count').textContent(), /Searching/);
  });

  assert.deepEqual(state.errors, []);
  await context.close();
}

async function verifyUnknownLibrary(browser, origin, viewport) {
  const { page, context, state } = await openPage(browser, origin, viewport);
  await check(`${viewport.name}: with the library unavailable, results claim nothing about it`, async () => {
    state.libraryDown = true;
    await page.reload();
    await page.locator('[data-retry-library]').waitFor();
    await field(page).fill('meridian');
    assert.equal(await page.locator('[data-library-filter-empty]').isVisible(), false);
    assert.equal(await online(page).isVisible(), false);
    state.answer = answerWith([OWNED], { gutenberg: ok });
    await openSearchTab(page);
    await page.locator('#search-input').fill('meridian');
    await page.keyboard.press('Enter');
    const card = page.locator('.result-card[data-work-id="owned"]');
    await card.waitFor();
    assert.equal(await card.locator('[data-result-holding]').isVisible(), false);
    assert.equal(await card.locator('[data-result-add]').textContent(), 'Add');
  });
  await context.close();
}

async function verifyEmptyLibrary(browser, origin, viewport) {
  const { page, context, state } = await openPage(browser, origin, viewport, { dataset: 'empty' });
  await check(`${viewport.name}: an empty library offers Add a book`, async () => {
    assert.equal(await field(page).isDisabled(), true);
    assert.equal(await online(page).isVisible(), false);
    await shot(page, viewport, 'empty');
    await page.getByRole('button', { name: 'Add a book' }).click();
    await page.locator('#search-view.active').waitFor();
    assert.deepEqual(state.searches, []);
  });
  await context.close();
}

async function verifyChinese(browser, origin, viewport) {
  const { page, context, state } = await openPage(browser, origin, viewport, { locale: 'zh-CN' });
  await check(`${viewport.name}: the new controls are in Chinese`, async () => {
    state.answer = answerWith([OWNED, SHARED], { gutenberg: ok });
    assert.equal(await field(page).getAttribute('placeholder'), '搜索书库');
    await field(page).fill('field');
    assert.deepEqual(await listed(page), ['# 共享书库中', 'scn-fieldnotes']);
    assert.equal(await page.locator('.book-shelf-save:visible').textContent(), '保存到我的书架');
    assert.equal((await online(page).textContent()).trim(), '在线搜索“field”');
    await shot(page, viewport, 'zh-library');
    await online(page).click();
    await page.locator('.result-card[data-work-id="shared"]').waitFor();
    assert.equal(await page.locator('.search-header h2').textContent(), '添加图书');
    assert.equal(await page.locator('#search-btn').textContent(), '搜索');
    assert.equal(await page.locator('#search-input').getAttribute('placeholder'), '要添加的书名或作者');
    assert.equal(await page.locator('[data-work-id="shared"] [data-result-holding]').textContent(), '共享书库中');
    assert.equal(await page.locator('[data-work-id="owned"] [data-result-holding]').textContent(), '已在我的书架');
    await shot(page, viewport, 'zh-add-books');
  });
  await context.close();
}

(async () => {
  if (shots) await fs.mkdir(shots, { recursive: true });
  const environment = await startScenarioEnvironment({ proxyPort: 0, datasets: ['full', 'empty'], defaultDataset: 'full' });
  let browser;
  try {
    browser = await browserType.launch();
    // The viewports share nothing, so they run side by side.
    await Promise.all(VIEWPORTS.map(async viewport => {
      for (const verify of [verifyLongResults, verifyLibrarySearch, verifyOffline, verifyAddBooks, verifyUnknownLibrary, verifyEmptyLibrary, verifyChinese]) {
        await verify(browser, environment.origin, viewport);
      }
    }));
    console.log(`\nLibrary search and Add books: ${passed} passed, 0 failed`);
  } finally {
    await browser?.close();
    await environment.close();
  }
})().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});
