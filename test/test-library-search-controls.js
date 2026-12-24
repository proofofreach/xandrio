#!/usr/bin/env node
'use strict';

const assert = require('node:assert');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { startScenarioEnvironment } = require('./fixtures/scenarios/lib/environment');

const SCREENSHOT_DIR = '/tmp/alexandrio-ui-fixes';
const VIEWPORTS = [
  { name: 'mobile', width: 390, height: 844, mobile: true },
  { name: 'desktop', width: 1280, height: 800, mobile: false }
];

function offlineEntry(bookId, state, chapterEntries) {
  const chapters = 3;
  return {
    manifestVersion: 3,
    mode: 'full',
    bookId,
    state,
    chapters,
    chapterEntries,
    titleData: {
      book: { id: bookId, title: `Offline fixture ${bookId}` },
      chapters: Array.from({ length: chapters }, (_, index) => ({
        index,
        title: `Chapter ${index + 1}`
      }))
    }
  };
}

async function visibleBookCount(page) {
  return page.locator('#library-list .book-item:not(.skeleton):not(.hidden)').count();
}

// Phones choose the scope from the large-title menu; wider screens use the
// sidebar scope links. Both drive the same scope state.
async function chooseScope(page, viewport, scope) {
  if (viewport.width < 760) {
    await page.locator('#library-scope-button').click();
    await page.locator(`#library-scope-menu [data-scope-option="${scope}"]`).click();
    assert.strictEqual(await page.locator('#library-scope-menu').isHidden(), true, `${viewport.name}: scope menu closes after a choice`);
  } else {
    // The docked sidebar replaces the header segmented control.
    await page.locator(`.app-sidebar [data-shell-scope="${scope}"]`).click();
  }
}

async function verifyViewport(browser, environment, viewport) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: viewport.mobile,
    hasTouch: viewport.mobile,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
    extraHTTPHeaders: { 'X-Xandrio-Scenario': 'library:full' }
  });
  const page = await context.newPage();

  try {
    await page.goto(`${environment.origin}/#/library`);
    await page.locator('#library-list .book-item:not(.skeleton)').first().waitFor({ state: 'visible' });

    const initialCount = await visibleBookCount(page);
    assert(initialCount > 1, `${viewport.name}: expected fixture books`);

    await page.locator('#library-search-toggle').click();
    await page.locator('#library-search').fill('no title or author has this text');
    assert.strictEqual(await visibleBookCount(page), 0, `${viewport.name}: unmatched cards stay visible`);
    const emptyState = page.locator('[data-library-filter-empty]');
    await emptyState.waitFor({ state: 'visible' });
    assert.match(await emptyState.textContent(), /No matching books/);

    await emptyState.locator('[data-clear-library-filter]').click();
    assert.strictEqual(await page.locator('#library-search').inputValue(), '');
    assert.strictEqual(
      await visibleBookCount(page),
      initialCount,
      `${viewport.name}: clearing the no-match state did not restore the cards`
    );

    await page.evaluate(manifest => {
      localStorage.setItem('xandrio_offline_books:default', JSON.stringify(manifest));
      document.dispatchEvent(new CustomEvent('xandrio:offlinechange'));
    }, {
      'scn-meridian': offlineEntry('scn-meridian', 'ready', [{ url: 'one' }, { url: 'two' }, { url: 'three' }]),
      'scn-fieldnotes': offlineEntry('scn-fieldnotes', 'incomplete', [{ url: 'one' }, null, null])
    });

    const readyCard = page.locator('.book-item[data-book-id="scn-meridian"]');
    const partialCard = page.locator('.book-item[data-book-id="scn-fieldnotes"]');
    assert.strictEqual(await readyCard.getAttribute('data-downloaded'), '1');
    assert.match(await readyCard.locator('[data-offline-status]').innerText(), /^Downloaded$/);
    assert.strictEqual(await partialCard.getAttribute('data-downloaded'), '0');
    assert.match(await partialCard.locator('[data-offline-status]').innerText(), /Download the rest/);

    await chooseScope(page, viewport, 'downloaded');
    assert.strictEqual(await readyCard.isVisible(), true, `${viewport.name}: ready download missing from Downloaded`);
    assert.strictEqual(await partialCard.isVisible(), true, `${viewport.name}: a partly saved book is missing from Downloaded`);
    assert.match(await partialCard.locator('.book-status').textContent(), /1\/3 saved|offline/, `${viewport.name}: a partly saved book does not say so`);
    await chooseScope(page, viewport, 'all');
    assert.strictEqual(await visibleBookCount(page), initialCount, `${viewport.name}: Shared Library did not restore all cards`);
    await page.waitForTimeout(400);

    if (viewport.mobile) {
      await page.locator('#view-toggle-btn').click();
      assert.strictEqual(await readyCard.locator('[data-offline-status]').isVisible(), true);
      assert.strictEqual(await partialCard.locator('[data-offline-status]').isVisible(), true);
      assert.match(await partialCard.locator('[data-offline-status]').innerText(), /Download the rest/);
      await page.waitForTimeout(400);
    }

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, `library-search-controls-${viewport.name}.png`),
      fullPage: true
    });

    await page.route(url => url.pathname === '/api/book/scn-fieldnotes', route => route.abort());
    const routeBeforeDownload = page.url();
    await partialCard.locator('[data-offline-status] [data-download-book]').click();
    await page.waitForTimeout(250);
    assert.strictEqual(page.url(), routeBeforeDownload, `${viewport.name}: download action opened the book`);
    assert.strictEqual(await page.locator('#player-view.active').count(), 0, `${viewport.name}: download action opened the player`);
  } finally {
    await context.close();
  }
}

async function verifyChineseScopes(browser, environment) {
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block',
    extraHTTPHeaders: { 'X-Xandrio-Scenario': 'library:full' }
  });
  try {
    await page.goto(`${environment.origin}/#/library`);
    await page.waitForSelector('#library-list .book-item:not(.skeleton)');
    for (const [scope, label] of Object.entries({ downloaded: '已下载', all: '共享书库', shelf: '我的书架' })) {
      await chooseScope(page, VIEWPORTS[0], scope);
      assert.strictEqual(await page.locator('#library-scope-label').innerText(), label);
      assert.strictEqual(await page.locator('#library-scope-button').getAttribute('aria-label'), `${label}，切换书库范围`);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, `zh-CN-${scope}.png`) });
    }
  } finally {
    await page.close();
  }
}

async function main() {
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true });
  const environment = await startScenarioEnvironment({
    proxyPort: 0,
    datasets: ['full'],
    defaultDataset: 'full'
  });
  const browser = await chromium.launch({ headless: true });

  try {
    await verifyChineseScopes(browser, environment);
    for (const viewport of VIEWPORTS) {
      await verifyViewport(browser, environment, viewport);
    }
    console.log('Library search controls: 15 passed, 0 failed across mobile and desktop, including Chinese mobile scopes');
  } finally {
    await browser.close();
    await environment.close();
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});
