'use strict';

// Getting back to a place in the real app: Previous and Next with Go back,
// Places, the sleep-timer card, Recent, and the view a fresh launch restores.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const { startScenarioEnvironment } = require('./fixtures/scenarios/lib/environment');

const BOOK = 'scn-meridian';
let passed = 0;
async function step(name, run) {
  await run();
  passed++;
  console.log(`  ✓ ${name}`);
}

async function main() {
  const environment = await startScenarioEnvironment({ proxyPort: 0, datasets: ['full'], defaultDataset: 'full' });
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const openContext = (engine = browser, viewport = { width: 390, height: 844 }) => engine.newContext({
    viewport, isMobile: true, hasTouch: true, serviceWorkers: 'block', extraHTTPHeaders: { 'X-Xandrio-Scenario': 'player:full' }
  });
  const ready = page => page.waitForFunction(() => Number(document.getElementById('progress-slider')?.dataset.duration) > 0
    && document.getElementById('audio-loading')?.style.display === 'none');
  // Enough for routing checks: the server allows only so many streams a minute.
  const opened = page => page.waitForFunction(() => document.getElementById('player-view').matches('.active[data-book="loaded"]'));
  const seekTo = (page, percent) => page.locator('#progress-slider').evaluate((slider, value) => {
    slider.value = value;
    slider.dispatchEvent(new Event('change', { bubbles: true }));
  }, percent);
  const chapterText = page => page.locator('#chapter-trigger-ordinal').textContent();
  const chapterIs = (page, text) => page.waitForFunction(value => document.getElementById('chapter-trigger-ordinal').textContent === value, text);
  const elapsed = page => page.evaluate(() => {
    const [minutes, seconds] = document.getElementById('chapter-progress-current').textContent.split(':').map(Number);
    return minutes * 60 + seconds;
  });

  try {
    const safari = await webkit.launch({ headless: true });
    try {
      await step('the player fits small iPhones, with a set cover when there is no image', async () => {
        for (const viewport of [{ width: 375, height: 667 }, { width: 393, height: 852 }]) {
          for (const missing of [false, true]) {
            const phone = await openContext(safari, viewport);
            const view = await phone.newPage();
            if (missing) await view.route(`**/api/cover/${BOOK}*`, route => route.fulfill({ status: 404 }));
            await view.goto(`${environment.origin}/#/player/${BOOK}`, { waitUntil: 'domcontentloaded' });
            await ready(view);
            const cover = view.locator(missing ? '#book-cover-type' : '#book-cover');
            await cover.waitFor();
            const box = await cover.boundingBox();
            assert.ok(box.height >= 180 && box.width >= 100, `${viewport.width}: cover ${JSON.stringify(box)}`);
            assert.equal(await view.evaluate(() => document.documentElement.scrollHeight - innerHeight), 0, `${viewport.width}: nothing scrolls`);
            assert.equal(await view.locator(missing ? '#book-cover' : '#book-cover-type').isVisible(), false);
            await phone.close();
          }
        }
      });
    } finally { await safari.close(); }

    const context = await openContext();
    const page = await context.newPage();
    await page.goto(`${environment.origin}/#/player/${BOOK}`, { waitUntil: 'domcontentloaded' });
    await ready(page);
    const narrator = page.locator('#player-voice-status');
    await step('the narrator row stays away in the middle of a book, and ••• names the narrator', async () => {
      await narrator.waitFor({ state: 'hidden' });
      assert.match(await page.locator('#player-more-narrator').textContent(), /Onyx/);
    });
    await page.locator('#chapter-sheet-btn').click();
    await page.locator('#chapter-list [data-chapter-index="0"]').click();
    await chapterIs(page, 'Chapter 1 of 3');
    await ready(page);
    assert.equal(await narrator.isVisible(), false, 'a jump does not move the page');
    await seekTo(page, 40);
    await page.waitForFunction(() => document.getElementById('chapter-progress-current').textContent !== '0:00');
    const from = await elapsed(page);
    assert.ok(from >= 15, `the chapter is long enough to lose a place in (${from} s)`);

    await step('Next offers the way back, and Go back returns to the exact place', async () => {
      await page.waitForTimeout(10_500); // a jump this soon after the chapter pick would be the same gesture
      await page.locator('#next-chapter-btn').click();
      await chapterIs(page, 'Chapter 2 of 3');
      const toast = page.locator('.toast.show', { hasText: 'Moved from Chapter 1' });
      await toast.waitFor();
      const [toastBox, playBox] = [await toast.boundingBox(), await page.locator('#play-pause-btn').boundingBox()];
      assert.ok(toastBox.y >= playBox.y + playBox.height || toastBox.y + toastBox.height <= playBox.y, 'the offer does not cover Play');
      await toast.getByRole('button', { name: 'Go back' }).click();
      await chapterIs(page, 'Chapter 1 of 3');
      await page.waitForFunction(value => {
        const [minutes, seconds] = document.getElementById('chapter-progress-current').textContent.split(':').map(Number);
        return Math.abs(minutes * 60 + seconds - value) <= 2;
      }, from);
    });

    await step('the start of a book offers the narrator, for that whole visit', async () => {
      const revisit = async () => {
        await page.evaluate(() => { location.hash = '#/library'; });
        await page.locator('#library-view.active').waitFor();
        await page.goBack();
        await page.locator('#player-view.active').waitFor();
      };
      await revisit();
      await narrator.waitFor({ state: 'visible' });
      await page.locator('#next-chapter-btn').click();
      await chapterIs(page, 'Chapter 2 of 3');
      assert.equal(await narrator.isVisible(), true, 'the page does not move while it is looked at');
      await revisit();
      await narrator.waitFor({ state: 'hidden' });
      await page.locator('#prev-chapter-btn').click();
      await chapterIs(page, 'Chapter 1 of 3');
      await ready(page);
    });

    await step('Places lists the spot that was left and returns to it', async () => {
      await page.locator('#next-chapter-btn').click();
      await chapterIs(page, 'Chapter 2 of 3');
      await page.locator('#chapter-sheet-btn').click();
      await page.locator('#chapter-sheet-tab-places').click();
      const row = page.locator('#chapter-sheet-places .place-row').first();
      assert.match(await row.textContent(), /Before a jump/);
      await row.click();
      await chapterIs(page, 'Chapter 1 of 3');
      await page.waitForFunction(() => !document.getElementById('chapter-sheet').classList.contains('active'));
    });

    await step('the sleep timer leaves a card that steps back and plays', async () => {
      await page.locator('#play-pause-btn').click();
      await page.waitForFunction(() => { const audio = document.getElementById('audio-player'); return !audio.paused && audio.currentTime > 0; });
      await page.evaluate(async () => (await import('/js/views/sleep-timer.js')).expireSleepTimer('time'));
      await page.locator('#sleep-recovery').waitFor();
      assert.match(await page.locator('#sleep-recovery-place').textContent(), /^Chapter 1 · \d+:\d\d$/);
      assert.equal(await page.locator('#audio-player').evaluate(audio => audio.paused), true);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await ready(page);
      await page.locator('#sleep-recovery').waitFor();
      await page.locator('[data-sleep-back="5"]').click();
      await page.waitForFunction(() => !document.getElementById('audio-player').paused);
      await page.locator('#sleep-recovery').waitFor({ state: 'hidden' });
      assert.ok(await elapsed(page) < 10, 'five minutes back is the start of this short book');
      await page.locator('#play-pause-btn').click();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await ready(page);
      assert.equal(await page.locator('#sleep-recovery').isVisible(), false, 'playing dismissed it for good');
    });

    await step('the title opens About this book with the whole title', async () => {
      await page.locator('#player-about-btn').click();
      await page.locator('#player-more-sheet.active').waitFor();
      assert.equal(await page.locator('#book-about-title').textContent(), await page.locator('#book-title').textContent());
      assert.equal(await page.locator('#book-about-title').isVisible(), true);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.getElementById('player-more-sheet').classList.contains('active'));
    });

    await step('holding the mini player lists other books first and leads to the library', async () => {
      await page.locator('#back-btn').click();
      await page.locator(`.rail-card[data-book-id="${BOOK}"]`).waitFor();
      await page.locator('#mini-player-open').focus();
      await page.keyboard.press('Shift+F10');
      const ids = await page.locator('#recent-sheet-list [data-recent-book]').evaluateAll(rows => rows.map(row => row.dataset.recentBook));
      assert.equal(ids.at(-1), BOOK, `the open book is last: ${ids}`);
      await page.locator('#recent-sheet-all').click();
      await page.waitForFunction(() => location.hash === '#/library' && document.getElementById('library-view').classList.contains('active'));
    });

    await step('a launch restores the view that was left, and Back leads to the library', async () => {
      await page.goto(`${environment.origin}/?source=pwa`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => location.hash === '#/library');
      await page.goto(`${environment.origin}/#/player/${BOOK}`, { waitUntil: 'domcontentloaded' });
      await opened(page);
      const launch = await context.newPage();
      await page.close();
      await launch.goto(`${environment.origin}/?source=pwa`, { waitUntil: 'domcontentloaded' });
      await opened(launch);
      assert.equal(await launch.evaluate(() => location.hash), `#/player/${BOOK}`);
      assert.equal(await launch.locator('#audio-player').evaluate(audio => audio.paused), true, 'it opens paused');
      await launch.goBack();
      await launch.waitForFunction(() => document.getElementById('library-view').classList.contains('active'));
      await launch.goto('about:blank');
      await launch.goto(`${environment.origin}/#/player/${BOOK}`, { waitUntil: 'domcontentloaded' });
      await opened(launch);
      await launch.goto('about:blank');
      await launch.goto(`${environment.origin}/#/settings`, { waitUntil: 'domcontentloaded' });
      await launch.waitForFunction(() => document.getElementById('settings-view').classList.contains('active'));
      await launch.close();
    });

    await step('a book that no longer opens falls back to the library', async () => {
      const launch = await context.newPage();
      await launch.goto(`${environment.origin}/#/library`, { waitUntil: 'domcontentloaded' });
      await launch.waitForFunction(() => Object.keys(localStorage).some(key => key.startsWith('xandrio_last_view:')));
      await launch.evaluate(() => {
        const key = Object.keys(localStorage).find(name => name.startsWith('xandrio_last_view:'));
        localStorage.setItem(key, JSON.stringify({ view: 'player', bookId: 'gone' }));
      });
      await launch.goto('about:blank');
      await launch.goto(`${environment.origin}/`, { waitUntil: 'domcontentloaded' });
      await launch.waitForFunction(() => location.hash === '#/library' && document.getElementById('library-view').classList.contains('active'));
      await launch.close();
    });
    await context.close();

    console.log(`${passed} passed, 0 failed`);
  } finally {
    await browser.close();
    await environment.close();
  }
}
main().catch(error => { console.error(error); console.log(`${passed} passed, 1 failed`); process.exitCode = 1; });
