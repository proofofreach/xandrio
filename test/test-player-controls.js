const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startScenarioEnvironment } = require('./fixtures/scenarios/lib/environment');

async function main() {
  const environment = await startScenarioEnvironment({ proxyPort: 0, datasets: ['full'], defaultDataset: 'full' });
  const browser = await chromium.launch({ headless: true });
  let passed = 0;
  try {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
      const context = await browser.newContext({ viewport, isMobile: viewport.width < 760, hasTouch: viewport.width < 760, serviceWorkers: 'block', extraHTTPHeaders: { 'X-Xandrio-Scenario': 'player:full' } });
      try {
        const page = await context.newPage();
        await page.goto(`${environment.origin}/#/player/scn-meridian`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => Number(document.getElementById('progress-slider')?.dataset.duration) > 0
          && document.getElementById('audio-loading')?.style.display === 'none');
        const timer = page.locator('#timer-btn-inline');
        await timer.click();
        assert.equal(await page.locator('#cancel-timer-btn').isVisible(), false);
        await page.locator('.timer-option[data-minutes="15"]').click();
        await page.waitForFunction(() => !document.getElementById('timer-modal').classList.contains('active'));
        const deadline = await page.evaluate(() => Number(localStorage.getItem('xandrio_sleep_timer_end')));
        await timer.click();
        assert.equal(await page.locator('#timer-modal').getAttribute('aria-hidden'), 'false');
        await page.locator('#extend-timer-btn').click();
        const extended = await page.evaluate(() => Number(localStorage.getItem('xandrio_sleep_timer_end')));
        assert(Math.abs(extended - deadline - 300000) < 1000);
        await page.locator('#cancel-timer-btn').click();
        await page.waitForFunction(() => !document.getElementById('timer-modal').classList.contains('active'));
        assert.equal(await page.evaluate(() => localStorage.getItem('xandrio_sleep_timer_end')), null);
        passed++;

        const slider = page.locator('#progress-slider');
        const box = await slider.boundingBox();
        assert(box.height >= 44, `seek target is ${box.height}px`);
        assert.equal(await slider.getAttribute('step'), 'any');
        await page.evaluate(async () => {
          const view = await import('/js/views/player-ui.js');
          view.paintChapterTimes({ currentTime: 1800, totalTime: 3600, progressPercent: 50 });
          document.getElementById('progress-slider').addEventListener('change', event => { window.seekValue = Number(event.target.value); }, { capture: true });
        });
        assert.equal(await slider.evaluate(element => element.style.getPropertyValue('--seek-percent')), '50%', 'elapsed track follows playback position');
        await page.evaluate(async () => (await import('/js/views/player-ui.js')).paintScrubPreview(75));
        assert.equal(await slider.evaluate(element => element.style.getPropertyValue('--seek-percent')), '75%', 'elapsed track follows the scrub preview');
        await page.evaluate(async () => (await import('/js/views/player-ui.js')).paintChapterTimes({ currentTime: 1800, totalTime: 3600, progressPercent: 50 }));
        await slider.focus();
        await slider.press('ArrowRight');
        assert(Math.abs(await page.evaluate(() => window.seekValue) - (1805 / 3600 * 100)) < 0.0001, 'keyboard seeks five seconds, not one percent');
        passed++;

        await page.locator('#speed-sheet-btn').click();
        await page.locator('.speed-preset[data-speed="2"]').click();
        await page.locator('#close-speed-sheet-btn').click();
        await page.waitForFunction(() => !document.getElementById('speed-sheet').classList.contains('active'));
        const chapterTimes = await page.evaluate(async () => {
          const view = await import('/js/views/player-ui.js');
          localStorage.setItem('xandrio_time_display', 'remaining');
          view.paintChapterTimes({ currentTime: 120, totalTime: 3600, progressPercent: 120 / 36 });
          return {
            remaining: document.getElementById('chapter-progress-total').textContent,
            accessible: document.getElementById('progress-slider').getAttribute('aria-valuetext')
          };
        });
        assert.equal(chapterTimes.remaining, '−29:00');
        assert.match(chapterTimes.accessible, /2:00 of 60:00.*29:00 listening time left at 2x/);
        assert.match(await page.locator('#player-book-line').textContent(), / left in book$|^Finished$/,
          'the book line states the listening time left');
        assert.equal(await page.locator('#utility-speed-value').textContent(), '2.0×', 'at the speed the Speed tool shows');
        assert.equal(await page.locator('[data-progress-scope]').count(), 0, 'the chapter/book scope selector is gone');
        // Book-wide seeking moved to the ••• menu.
        await page.locator('#player-more-btn').click();
        await page.locator('#player-more-sheet.active').waitFor();
        await page.locator('#player-book-seek-btn').click();
        await page.locator('#book-seek-sheet.active').waitFor();
        await page.waitForFunction(() => !document.getElementById('player-more-sheet').classList.contains('active'));
        const seek = page.locator('#book-seek-slider');
        assert((await seek.boundingBox()).height >= 44, 'book seek target is a full touch target');
        await seek.evaluate(element => { element.value = '50'; element.dispatchEvent(new Event('input', { bubbles: true })); });
        assert.match(await page.locator('#book-seek-preview').textContent(), /into the chapter$/);
        assert.match(await seek.getAttribute('aria-valuetext'), / of /);
        await page.locator('#book-seek-cancel').click();
        await page.waitForFunction(() => !document.getElementById('book-seek-sheet').classList.contains('active'));
        passed++;

        // The download goes on while the menu closes: Cancel never becomes the
        // Remove that took its place, and a partly saved book offers both.
        await page.route('**/api/offline/preparation/**', route => route.request().method() === 'GET' ? route.abort() : route.fulfill({ json: {} }));
        const record = state => page.evaluate(async ({ state }) => {
          const id = location.hash.split('/')[2];
          const { getOfflineStorageScopeId } = await import('/js/api.js');
          const chapters = [0, 1, 2].map(index => ({ index, title: `Chapter ${index + 1}` }));
          localStorage.setItem(`xandrio_offline_books:${getOfflineStorageScopeId()}`, JSON.stringify({ [id]: {
            bookId: id, mode: 'full', manifestVersion: 3, chapters: 3, state, autoResume: false, probedContractVersion: 99,
            chapterEntries: chapters.map(({ index }) => state === 'ready' || index === 0 ? { size: 60000, contentHash: 'x', variantKey: 'v' } : null),
            titleData: { book: { id, title: 'Book' }, chapters }
          } }));
          document.dispatchEvent(new CustomEvent('xandrio:offlinechange'));
        }, { state });
        const label = () => page.locator('#player-download-label').textContent();
        await record('incomplete');
        await page.locator('#player-more-btn').click();
        await page.locator('#player-more-sheet.active').waitFor();
        assert.equal(await label(), 'Download the rest');
        assert.equal(await page.locator('#player-download-remove-btn').isVisible(), true);
        await record('repairing');
        assert.equal(await label(), 'Cancel download');
        assert.equal(await page.locator('#player-download-remove-btn').isVisible(), false);
        await page.evaluate(() => document.getElementById('player-download-btn').click());
        await record('ready');
        await page.waitForFunction(() => !document.getElementById('player-more-sheet').classList.contains('active'));
        await page.waitForTimeout(600);
        assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('xandrio_offline_books:'))
          .some(key => localStorage.getItem(key).includes('"state":"ready"'))), true, 'a late Cancel removed the finished download');
        passed++;

        await page.evaluate(async () => (await import('/js/views/player-ui.js')).setPlaybackBuffering(true));
        assert.equal(await page.locator('#playback-buffering').isVisible(), true);
        await page.evaluate(async () => (await import('/js/views/player-ui.js')).setPlaybackBuffering(false));
        assert.equal(await page.locator('#playback-buffering').isVisible(), false);
        passed++;
        if (process.env.UI_REVIEW_SHOTS) await page.screenshot({ path: `${process.env.UI_REVIEW_SHOTS}/player-${viewport.width}.png`, fullPage: true });
        await page.route('**/poll-regression', route => route.fulfill({ contentType: 'text/html', body:
          '<div id="audio-loading"><span id="loading-text"></span><span id="loading-detail"></span><div id="audio-loading-fill"></div></div>' }));
        await page.goto(`${environment.origin}/poll-regression`);
        await page.evaluate(async () => {
          const view = await import('/js/views/player-ui.js');
          view.initPlayerUI({ getCurrentBook: () => ({ id: 'heading-book' }), getCurrentChapter: () => 15 });
        });
        let statusRequests = 0;
        await page.route('**/api/chunks/*/*/status', route => {
          statusRequests++;
          return route.fulfill({ json: { status: 'unplayable', retryable: false, code: 'CHAPTER_UNSPEAKABLE', totalChunks: 0, readyChunks: 0 } });
        });
        await page.evaluate(async () => (await import('/js/views/player-ui.js')).showAudioLoading('Preparing audio'));
        await page.waitForFunction(() => document.getElementById('audio-loading')?.dataset.status === 'error', null, { timeout: 5000 });
        assert.match(await page.locator('#audio-loading').textContent(), /no playable text/i);
        const requestsAtFailure = statusRequests;
        await page.evaluate(async () => (await import('/js/views/player-ui.js')).showAudioLoading('Preparing audio'));
        await page.waitForTimeout(1800);
        assert.equal(statusRequests, requestsAtFailure, 'terminal status stops loading polls even after another preparing update');
        passed++;

      } finally { await context.close(); }
    }
    console.log(`${passed} passed, 0 failed`);
  } finally { await browser.close(); await environment.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
