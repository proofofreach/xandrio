'use strict';

// Measure the normal UI, including its job subscription and the time it takes
// to enable playback. Only replace the upstream HTTP boundary. All media is
// generated from Xandrio's local speech fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { chromium, webkit } = require('playwright');
const { makeChapteredBook } = require('./benchmark-recordings');

async function mp3(dir, minutes, bitrate = '96k') {
  const wav = path.resolve(__dirname, '../../tts-benchmark-samples/kokoro-af-heart.wav');
  const minute = path.join(dir, 'minute.mp3');
  await exec('ffmpeg', ['-y', '-nostdin', '-v', 'error', '-stream_loop', '-1', '-i', wav,
    // Leave room for encoder padding so the three-hour book stays at six parts.
    '-t', '59.9', '-ar', '44100', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', bitrate,
    '-id3v2_version', '0', '-write_xing', '0', minute]);
  const sample = await fs.readFile(minute);
  const file = await fs.open(path.join(dir, 'voice.mp3'), 'w');
  try { for (let i = 0; i < minutes; i++) await file.writeFile(sample); }
  finally { await file.close(); }
}

const books = [
  { mode: 'listen-m4b', title: 'The Quiet City', generate: makeChapteredBook, chapters: 12 },
  { mode: 'listen-parts', title: 'Along the River', generate: dir => mp3(dir, 5), chapters: 12 },
  { mode: 'listen-mp3', title: 'The Long Trail', generate: dir => mp3(dir, 180), chapters: 6 },
  // About 14 h 44 min and 810 MiB. Opt in so a quick run stays small.
  { mode: 'listen-large', title: 'In the Mountains', generate: dir => mp3(dir, 885, '128k'), chapters: 30, large: true }
];

async function measure({ browser, dir, origin, headers, json, mode, trace, until }, book, run, hold) {
  const release = path.join(dir, 'release-listen');
  if (hold) await fs.rm(release, { force: true });
  await mode(book.mode + (hold === 'damage' ? '-damaged-hold' : hold ? '-hold' : ''));
  const profile = { viewport: { width: 390, height: 844 }, colorScheme: 'dark',
    ...(hold ? { isMobile: true, hasTouch: true } : {}),
    extraHTTPHeaders: { Authorization: headers.Authorization } };
  const page = await browser.newPage(profile);
  const errors = [];
  const starts = [];
  let bookmarkedAt;
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => {
    const media = new URL(req.url());
    if (media.pathname.startsWith('/api/') && (media.pathname.includes('/import-player-') ||
        req.postData()?.includes('"import-player-'))) errors.push('provisional library request ' + media.pathname);
    if (media.pathname.startsWith('/api/') && media.pathname.includes('recording-') && req.resourceType() === 'media') {
      starts.push([media.pathname, Number(media.searchParams.get('offsetSeconds'))]);
    }
    if (!req.url().startsWith(origin + '/') && /^https?:/.test(req.url())) errors.push('unexpected external URL');
  });
  page.setDefaultTimeout(book.large ? 120000 : 60000);
  try {
    if (hold === 'damage') {
      // A proxy without streaming support must still expose Play and revoke it.
      await page.route('**/api/download/*/events', route => route.fulfill({ status: 503 }));
    }
    await page.goto(origin + '/#/search');
    await page.locator('#search-filter-toggle').click();
    await page.locator('[data-format="audiobook"]').click();
    await page.locator('#search-filter-close').click();
    await page.locator('#search-input').fill(book.title);
    await page.locator('#search-input').press('Enter');
    // Select the exact transfer under test even if the library contains
    // a different recording with this title and an immediate Open button.
    const row = page.locator('#audiobook-results .recording-result').filter({
      has: page.locator('.result-card-edition-meta').filter({ hasText: book.mode === 'listen-parts' ? '12 × MP3'
        : book.mode === 'listen-m4b' ? 'M4B' : 'MP3' })
    });
    const action = row.locator('.result-card-action');
    await action.waitFor();
    assert.equal(await row.locator('h3').innerText(), book.title);
    if (hold) {
      const previous = page.locator('[data-import-dismiss]:visible');
      while (await previous.count()) await previous.first().click();
    }
    assert.equal(await action.innerText(), 'Add');
    const baseline = (await trace()).length;
    await row.evaluate(result => {
      const m = window.playTimes = {};
      const now = () => Math.round(performance.now() - m.start);
      document.addEventListener('click', event => {
        if (event.target.closest('#audiobook-results .result-card-action')) m.start ??= performance.now();
      }, true);
      document.addEventListener('playing', event => {
        const a = event.target;
        if (!m.start || !(a instanceof HTMLAudioElement) || a.muted || !a.volume || a.readyState < 2) return;
        if (a.id !== 'audio-player') return;
        if (!a.closest('[data-importing]') && m.playing) {
          m.resumed ??= now();
          m.position ??= a.currentTime;
        } else if (a.closest('[data-importing]') && m.source !== a.currentSrc) {
          m.source = a.currentSrc;
          m.segments = (m.segments || 0) + 1;
        }
        m.playing ??= now();
        const starting = a.currentTime;
        const verify = () => {
          if (a.paused || m.advanced) return;
          if (a.currentTime > starting + 0.2) m.advanced = now();
          else requestAnimationFrame(verify);
        };
        verify();
      }, true);
      document.addEventListener('ended', event => {
        const audio = event.target;
        if (m.playing && audio.id === 'audio-player' && audio.closest('[data-importing]')) {
          m.played = (m.played || 0) + audio.currentTime;
        }
      }, true);
      document.addEventListener('timeupdate', event => {
        const audio = event.target;
        if (m.playing && audio.id === 'audio-player' && audio.closest('[data-importing]') && audio.readyState) {
          m.lastHeard = (m.played || 0) + audio.currentTime;
        }
      }, true);
      new MutationObserver(() => {
        if (!m.start) return;
        const button = result.querySelector('.result-card-action:enabled');
        if (button && /^(Open|Play|Play now)$/.test(button.textContent)) m.action ??= now();
        if (m.jobId && document.querySelector('[data-import-job="' + m.jobId + '"][data-status="complete"]')) m.completed ??= now();
      }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'data-status'] });
    });
    const adding = page.waitForResponse(r => r.url().endsWith('/api/audiobooks/import'));
    const activate = button => hold ? button.tap() : button.click();
    await activate(action);
    const submitted = await adding;
    assert.equal(submitted.status(), 202);
    const { jobId } = await submitted.json();
    await page.evaluate(id => { window.playTimes.jobId = id; }, jobId);
    await page.waitForFunction(() => window.playTimes.action !== undefined);
    const label = await action.innerText();
    if (hold) assert.equal(label, 'Play');
    assert.equal(await page.evaluate(() => window.playTimes.playing), undefined, 'never autoplay on Add');
    await activate(action);
    if (label === 'Open') {
      await page.waitForURL(/#\/player\/recording-/);
      await page.locator('#play-pause-btn:enabled').click();
    }
    if (hold) await page.locator('#player-view.active[data-importing] #play-pause-btn').waitFor({ timeout: 3000 });
    await page.waitForFunction(() => window.playTimes.advanced);
    if (hold) {
      const card = page.locator('[data-import-job="' + jobId + '"]');
      const play = card.locator('[data-import-play]');
      const audio = page.locator('#audio-player');
      assert.equal(await page.locator('body > audio').count(), 0);
      assert.equal(await page.locator('#book-title').textContent(), book.title);
      assert((await page.locator('#book-author-header').textContent()).trim());
      assert.equal(await page.locator('#import-activity').isVisible(), false);
      assert.equal(await page.locator('#chapter-sheet-btn').isVisible(), false);
      assert(await page.locator('#player-import-status').isVisible());
      assert(await audio.evaluate(a => !a.paused && a.currentSrc.startsWith('blob:')));
      const output = path.resolve(__dirname, '../../output/recorded-audiobooks', process.env.RECORDINGS_BROWSER || 'chromium');
      await fs.mkdir(output, { recursive: true });
      await page.screenshot({ path: path.join(output, 'first-play-' + hold + '.png') });
      assert.equal(await play.innerText(), 'Pause');
      assert.equal(await action.innerText(), 'Pause');
      if (hold === 'damage') {
        await page.locator('#back-btn').tap();
        const catalog = async () => (await json('/api/library')).books.map(b => b.id).sort();
        const before = await catalog();
        await fs.writeFile(release, '');
        await page.locator('[data-import-job="' + jobId + '"][data-status="failed"]').waitFor({ timeout: 20000 });
        assert.equal(await page.locator('body > audio').count(), 0);
        assert(await audio.evaluate(a => a.paused && !a.getAttribute('src')));
        assert(!(await page.locator('#mini-player').isVisible()));
        await page.evaluate(() => { location.hash = '#/search'; });
        await action.waitFor();
        assert.equal(await action.innerText(), 'Retry');
        assert.deepEqual(await catalog(), before);
        assert.equal((await page.request.get(origin + '/api/audiobooks/import/' + jobId + '/play/0')).status(), 404);
        assert.deepEqual(errors, []);
        console.log('PASS polling fallback revokes playback on later corruption without publishing a partial book');
        return;
      }
      if (hold === 'pause') {
        await page.locator('#play-pause-btn').tap();
        assert.equal(await action.innerText(), 'Play');
        assert(await audio.evaluate(a => a.paused));
        for (const [width, height] of [[320, 568], [1440, 900], [390, 844]]) {
          await page.setViewportSize({ width, height });
          await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          const box = await page.locator('#play-pause-btn').boundingBox();
          assert(box && box.y >= 0 && box.y + box.height <= height, 'transport on screen at ' + width);
          await page.screenshot({ path: path.join(output, 'first-play-' + width + '.png'), animations: 'disabled' });
        }
        await page.locator('#timer-btn-inline').tap();
        assert(!await page.locator('.timer-option[data-mode="chapter"]').isVisible());
        await page.locator('.timer-option[data-minutes="15"]').tap();
        await page.locator('#timer-btn-inline.timer-armed').tap();
        await page.locator('#cancel-timer-btn').tap();
        await page.locator('#speed-sheet-btn').tap();
        await page.locator('#speed-scope-book').tap();
        await page.locator('#speed-stepper-up').tap();
        await page.locator('#close-speed-sheet-btn').tap();
        await page.waitForFunction(() => document.querySelector('#audio-player').playbackRate > 1);
        await page.locator('#skip-forward-btn').tap();
        await page.waitForFunction(() => parseInt(document.querySelector('#chapter-progress-current').textContent.split(':').pop()) >= 15);
        await page.locator('#skip-back-btn').tap();
        await page.waitForFunction(() => document.querySelector('#audio-player').currentTime < 3);
        const seekTime = await page.locator('#progress-slider').evaluate(el => {
          const target = Number(el.dataset.duration) * 0.1;
          el.value = 10;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return target;
        });
        await page.waitForFunction(t => Math.abs(document.querySelector('#audio-player').currentTime - t) < 0.1, seekTime);
        assert(await audio.evaluate(a => a.paused));
        bookmarkedAt = await audio.evaluate(a => a.currentTime);
        await page.locator('#utility-bookmark-btn').tap();
        await page.locator('#back-btn').tap();
        assert.equal(await page.locator('#mini-player-title').textContent(), book.title);
        await page.locator('#mini-player-play').tap();
        await page.waitForFunction(() => !document.querySelector('#audio-player').paused);
        await page.locator('#mini-player-open').tap();
        await page.locator('#play-pause-btn').tap();
        assert(await audio.evaluate(a => a.paused));
        await page.locator('#back-btn').tap();
        await page.waitForURL(/#\/library$/);
      } else {
        await page.waitForFunction(() => window.playTimes.lastHeard > 8.25, undefined, { timeout: 15000 });
        assert.equal((await json('/api/download/' + jobId + '/status')).status, 'running');
      }
      await fs.writeFile(release, '');
    }
    await page.waitForFunction(() => window.playTimes.completed);
    if (label === 'Play' && hold !== 'pause') {
      await page.waitForFunction(() => {
        const audio = document.querySelector('#audio-player');
        return window.playTimes.resumed && !audio.paused && audio.currentTime > window.playTimes.position + 0.2;
      }, undefined, { timeout: 8000 });
    }
    const timings = await page.evaluate(() => window.playTimes);
    const job = await json('/api/download/' + jobId + '/status');
    assert.equal(job.status, 'complete');
    const id = job.result.bookId;
    const { chapters } = await json('/api/book/' + id);
    assert.equal(chapters.length, book.chapters);
    if (hold === 'pause') {
      const saved = await until(async () => (await json('/api/position/' + id)).position, 'paused bookmark');
      assert(saved.timestamp > 0 && Math.abs(saved.timestamp - timings.lastHeard) < 0.5);
      assert.equal(await page.locator('body > audio').count(), 0);
      assert(await page.locator('#audio-player').evaluate(audio => audio.paused));
      assert(page.url().endsWith('#/library'));
      await page.locator('#mini-player-open').tap();
      await page.waitForURL('**/#/player/' + id);
      await page.locator('#chapter-sheet-btn').waitFor();
      const bookmarks = (await json('/api/bookmarks/' + id)).bookmarks;
      assert.equal(bookmarks.length, 1);
      assert(Math.abs(bookmarks[0].timestamp - bookmarkedAt) < 0.1, 'bookmark at the scrubbed position');
      await page.locator('#play-pause-btn').tap();
      await page.waitForFunction(() => !document.querySelector('#audio-player').paused);
      assert(await page.locator('#audio-player').evaluate(a => a.playbackRate > 1));
    } else if (label === 'Play') {
      assert(timings.playing < timings.completed);
      if (book.large || hold === 'continue') assert(timings.segments >= 2, 'continue beyond the opening');
      // A continuous stream starts media time at zero for the requested
      // chapter offset. Compare book time rather than raw media time.
      const bookTime = await page.locator('#progress-slider').evaluate(node => +node.value / 100);
      timings.chapterTime = bookTime * chapters[0].estimatedDuration;
      assert(timings.chapterTime >= timings.lastHeard - 0.25 && timings.chapterTime < timings.lastHeard + 1.5,
        'resume at the heard position');
      assert(page.url().includes('#/player/' + id));
    }
    const calls = (await trace()).slice(baseline);
    assert.doesNotMatch(calls, /UNEXPECTED|LEAK|tracker connect|createtorrent/);
    const bytes = (await fs.stat(path.join(dir, book.mode.includes('m4b') ? 'voice.m4b' : 'voice.mp3'))).size *
      (book.mode.includes('parts') ? 12 : 1);
    const transfers = (calls.match(/requestdl/g) || []).length;
    assert.equal(transfers, book.mode.includes('parts') ? 12 : 1);
    assert.deepEqual(errors, []);
    if (hold) console.log('PASS ' + (hold === 'pause' ? 'pause during import stays paused and saves the listening position'
      : 'multiple verified parts play during transfer and hand off at the heard position'));
    else console.log(JSON.stringify({ run, book: book.title, format: book.mode.slice(7), bytes,
      actionMs: timings.action, playingMs: timings.playing, advancedMs: timings.advanced,
      segments: timings.segments,
      completeMs: timings.completed, heard: timings.lastHeard, resumedAt: timings.chapterTime, handoffMs: timings.resumed && timings.resumed - timings.completed,
      action: label, transfers }));
    await page.close();
    await json('/api/book/' + id, 'DELETE');
  } catch (err) {
    console.error('First play failed', book.title, errors, starts, await page.evaluate(() => ({
      time: [document.querySelector('#chapter-progress-current')?.textContent, document.querySelector('#progress-slider')?.value],
      times: window.playTimes, action: document.querySelector('#audiobook-results .result-card-action')?.outerHTML,
      state: document.querySelector('#import-activity')?.innerText, hash: location.hash,
      audio: [...document.querySelectorAll('audio')].map(a => [a.id, a.paused, a.currentTime, a.error?.message])
    })).catch(() => 'closed'));
    throw err;
  } finally { if (!page.isClosed()) await page.close(); }
}

async function playFromPicker({ browser, dir, origin, headers, json, mode, until }) {
  const release = path.join(dir, 'release-listen');
  await fs.rm(release, { force: true });
  await mode(books[0].mode + '-hold');
  const page = await browser.newPage({ serviceWorkers: 'block', isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 },
    extraHTTPHeaders: { Authorization: headers.Authorization } });
  const metadata = Promise.withResolvers();
  page.setDefaultTimeout(10000);
  try {
    await page.goto(origin + '/#/player/quiet');
    await page.locator('#play-pause-btn:enabled').waitFor();
    await page.locator('#player-more-btn').tap();
    await page.locator('#voice-btn').tap();
    const offer = page.locator('#audiobook-offer');
    await offer.getByText('Find a recorded audiobook').tap();
    const adding = page.waitForResponse(r => r.url().endsWith('/api/audiobooks/import'));
    await offer.getByRole('button', { name: /Add The Quiet City/ }).tap();
    const { jobId } = await (await adding).json();
    await offer.getByRole('button', { name: /Play The Quiet City/ }).tap();
    await page.locator('#voice-sheet').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => {
      const a = document.querySelector('#player-view[data-importing] #audio-player');
      return a && !a.paused && a.currentTime > 0.5;
    });
    assert(page.url().includes('#/player/import-player-'));
    // A late metadata reply must not undo a Pause during the changeover.
    const details = /\/api\/book\/recording-[^/?]+\?playback=1\b/;
    await page.route(details, async route => {
      await metadata.promise;
      await route.continue();
    });
    const requested = page.waitForRequest(details, { timeout: 30000 });
    await fs.writeFile(release, '');
    await requested;
    const button = page.locator('#play-pause-btn');
    assert.equal(await button.getAttribute('aria-label'), 'Pause');
    await button.tap();
    assert.notEqual(await button.getAttribute('aria-label'), 'Pause');
    metadata.resolve();
    const id = await until(async () => (await json('/api/download/' + jobId + '/status')).result?.bookId,
      'paired recording finished');
    await page.waitForURL('**/#/player/' + id);
    await page.locator('#play-pause-btn:enabled[aria-label="Play"]').waitFor();
    assert(await page.locator('#audio-player').evaluate(a => a.paused));
    await button.tap();
    await page.waitForFunction(() => !document.querySelector('#audio-player').paused);
    await page.goBack();
    await page.waitForURL('**/#/player/quiet');
    assert(!await page.evaluate(() => history.state?.xandrioSheet), 'Back must leave the picker out of history');
    await page.locator('#book-author-header').filter({ hasText: /^Mira Reed$/ }).waitFor();
    await json('/api/book/' + id, 'DELETE');
    console.log('PASS Play replaces the narrator picker, Pause survives the handoff and Back returns to the ebook');
  } finally { metadata.resolve(); await page.close(); }
}

async function switchRecordings({ browser, dir, origin, headers, json, mode, until }) {
  const file = name => path.join(dir, 'release-' + name);
  const start = async (book, suffix) => {
    await mode(book.mode + suffix);
    const { results } = await json('/api/audiobooks/search', 'POST', { query: book.title }, 200,
      { ...headers, 'Cache-Control': 'no-cache' });
    const matches = results.filter(row => row.title === book.title && row.selection);
    assert.equal(matches.length, 1);
    const { jobId } = await json('/api/audiobooks/import', 'POST', { selection: matches[0].selection }, 202);
    const status = () => json('/api/download/' + jobId + '/status');
    await until(async () => (await status()).canPlay, 'concurrent import ' + book.title);
    return { jobId, status };
  };
  await fs.rm(file('listen'), { force: true });
  await fs.rm(file('second'), { force: true });
  const first = await start(books[0], '-hold');
  const second = await start(books[1], '-second-hold');
  assert.notEqual(first.jobId, second.jobId);
  const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 },
    extraHTTPHeaders: { Authorization: headers.Authorization } });
  const control = job => page.locator('[data-import-job="' + job.jobId + '"] [data-import-play]');
  const heard = async (from = 0) => {
    const audio = page.locator('#audio-player');
    await page.waitForFunction(position => {
      const a = document.querySelector('#player-view.active[data-importing] #audio-player');
      return a && !a.paused && a.currentTime > position + 0.4;
    }, from);
    return audio.evaluate(a => a.currentTime);
  };
  try {
    await page.goto(origin + '/#/search');
    await control(first).tap();
    await page.locator('#player-view.active[data-importing]').waitFor({ timeout: 3000 });
    await heard();
    await page.locator('#play-pause-btn').tap();
    const firstTime = await page.locator('#audio-player').evaluate(a => a.currentTime);
    const leave = async () => { await page.goBack(); await page.locator('#search-view.active').waitFor(); };
    await leave();
    await control(second).tap();
    await heard();
    await leave();
    await control(first).tap();
    assert.equal(await control(second).innerText(), 'Play');
    await heard(firstTime);
    await page.locator('#play-pause-btn').tap();
    const place = await page.locator('#audio-player').evaluate(a => a.currentTime);
    await leave();
    await control(second).tap();
    await heard();
    await fs.writeFile(file('listen'), '');
    const id = await until(async () => (await first.status()).result?.bookId, 'first recording done');
    const saved = await until(async () => (await json('/api/position/' + id)).position, 'bookmark after switching imports');
    assert(Math.abs(saved.timestamp - place) < 0.2 && saved.timestamp > 0);
    assert.equal(await control(second).innerText(), 'Pause');
    assert.equal(await page.locator('#book-title').textContent(), books[1].title);
    await heard();
    // Reuse the same element across ordinary library and import playback.
    await page.evaluate(id => { location.hash = '#/player/' + id; }, id);
    await page.locator('#player-view:not([data-importing]) #play-pause-btn:enabled').waitFor();
    await page.locator('#play-pause-btn').tap();
    await page.waitForFunction(() => {
      const audio = document.querySelector('#audio-player');
      return !audio.paused && audio.currentTime > 0.2 && !audio.currentSrc.startsWith('blob:');
    });
    await page.evaluate(() => { location.hash = '#/search'; });
    await control(second).tap();
    await heard();
    assert.equal(await page.locator('#book-title').textContent(), books[1].title);
    await json('/api/download/' + second.jobId + '/cancel', 'POST', {});
    await until(async () => (await second.status()).status === 'cancelled', 'second recording cancelled');
    await page.locator('#player-view[data-importing]').waitFor({ state: 'detached' });
    assert(await page.locator('#audio-player').evaluate(a => a.paused && !a.getAttribute('src')));
    assert.equal(await page.locator('#mini-player').isVisible(), false);
    await json('/api/book/' + id, 'DELETE');
    console.log('PASS switching between imports and saved books keeps one active source and independent positions');
  } finally { await page.close(); }
}

// Simulate a stale activity feed. Publication retires the opening between
// the listener's tap and the first media request arriving at the server.
async function finishOnTap({ browser, dir, origin, headers, json, mode, until }) {
  const release = path.join(dir, 'release-listen');
  await fs.rm(release, { force: true });
  await mode(books[0].mode + '-hold');
  const { results } = await json('/api/audiobooks/search', 'POST', { query: books[0].title }, 200,
    { ...headers, 'Cache-Control': 'no-cache' });
  const { jobId } = await json('/api/audiobooks/import', 'POST', { selection: results[0].selection }, 202);
  const status = () => json('/api/download/' + jobId + '/status');
  const ready = await until(async () => {
    const job = await status();
    return job.canPlay && job;
  }, 'a playable opening');
  // Route interception must see the first GET even if a worker takes
  // control before the tap. The other scenarios exercise the real worker.
  const page = await browser.newPage({ serviceWorkers: 'block',
    isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 },
    extraHTTPHeaders: { Authorization: headers.Authorization } });
  let id, retired;
  const events = [];
  page.on('pageerror', err => events.push(err.message));
  page.on('response', r => {
    const pathname = new URL(r.url()).pathname;
    if (/\/api\/(?:imports|audiobooks\/import|download|audio-continuous|book\/)/.test(pathname)) {
      events.push([r.status(), pathname]);
    }
  });
  try {
    await page.route('**/api/imports', route => route.fulfill({ json: { jobs: [ready] } }));
    await page.route('**/api/download/*/events', route => route.fulfill({ status: 503 }));
    await page.route('**/api/audiobooks/import/*/play/0', async route => {
      await fs.writeFile(release, '');
      id = await until(async () => (await status()).result?.bookId, 'published on first tap');
      const response = await route.fetch();
      retired = response.status();
      await route.fulfill({ response });
    });
    await page.goto(origin + '/#/search');
    await page.locator('[data-import-job="' + jobId + '"] [data-import-play]').tap();
    await page.waitForFunction(() => {
      const a = document.querySelector('#audio-player');
      return location.hash.startsWith('#/player/recording-') && !a.paused && a.currentTime > 0.2;
    }, undefined, { timeout: 12000 });
    assert.equal(retired, 404);
    assert(page.url().endsWith('#/player/' + id));
    console.log('PASS one Play tap starts the saved edition when publication retires the opening in flight');
  } catch (err) {
    console.error('Publication race', { id, retired, events, state: await page.evaluate(() => {
      const a = document.querySelector('#audio-player');
      return [location.hash, a.paused, a.currentTime, a.error?.message, document.querySelector('#import-activity').innerText];
    }) });
    throw err;
  } finally {
    await page.close();
    if (id) await json('/api/book/' + id, 'DELETE');
  }
}

module.exports = async function benchmarkFirstPlay(options, verify = false) {
  const { credentials, json, dir } = options;
  await json('/api/audiobooks/config', 'PUT', { apiKey: credentials.apiKey, catalog: 'none' });
  if (verify) await require('./check-first-play')(options, books);
  if (verify && !process.argv.includes('--browser') && !process.argv.includes('--first-play-only')) return;
  if (verify) {
    // The short-file checks deliberately replace an account file in place.
    // Start the browser with a fresh selection for the restored recording.
    await json('/api/audiobooks/config', 'DELETE');
    await json('/api/audiobooks/config', 'PUT', { apiKey: credentials.apiKey, catalog: 'none' });
  }
  const engine = process.env.RECORDINGS_BROWSER || 'chromium';
  const runs = Number(process.env.RECORDING_RUNS || 3);
  assert(Number.isInteger(runs) && runs > 0);
  const sample = books.filter(book => process.env.RECORDING_CASE
    ? process.env.RECORDING_CASE === book.mode.slice(7) : !book.large);
  assert(sample.length, 'RECORDING_CASE must be m4b, parts, mp3 or large');
  const browser = await { chromium, webkit }[engine].launch();
  try {
    if (verify) {
      await playFromPicker({ ...options, browser });
      await finishOnTap({ ...options, browser });
      await switchRecordings({ ...options, browser });
      await measure({ ...options, browser }, books[0], 1, 'continue');
      await measure({ ...options, browser }, books[1], 1, 'pause');
      await measure({ ...options, browser }, books[0], 1, 'damage');
      return;
    }
    for (const book of sample) {
      await book.generate(dir);
      for (let i = 1; i <= runs; i++) {
        await measure({ ...options, browser }, book, i);
      }
    }
  } finally { await browser.close(); }
};
