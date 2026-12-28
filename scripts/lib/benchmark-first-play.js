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
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => {
    const media = new URL(req.url());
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
    const action = page.locator('#audiobook-results .result-card-action').first();
    await action.waitFor();
    if (hold) {
      const previous = page.locator('[data-import-dismiss]:visible');
      while (await previous.count()) await previous.first().click();
    }
    assert.equal(await action.innerText(), 'Add');
    const baseline = (await trace()).length;
    await page.evaluate(() => {
      const m = window.playTimes = {};
      const now = () => Math.round(performance.now() - m.start);
      document.addEventListener('click', event => {
        if (event.target.closest('#audiobook-results .result-card-action')) m.start ??= performance.now();
      }, true);
      document.addEventListener('playing', event => {
        const a = event.target;
        if (!m.start || !(a instanceof HTMLAudioElement) || a.muted || !a.volume || a.readyState < 2) return;
        if (a.id === 'audio-player' && m.playing) {
          m.resumed ??= now();
          m.position ??= a.currentTime;
        } else if (a.id !== 'audio-player' && m.source !== a.currentSrc) {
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
        if (m.playing && audio instanceof HTMLAudioElement && audio.id !== 'audio-player') {
          m.played = (m.played || 0) + audio.currentTime;
        }
      }, true);
      document.addEventListener('timeupdate', event => {
        const audio = event.target;
        if (m.playing && audio instanceof HTMLAudioElement && audio.id !== 'audio-player') {
          m.lastHeard = Math.max(m.lastHeard || 0, (m.played || 0) + audio.currentTime);
        }
      }, true);
      new MutationObserver(() => {
        if (!m.start) return;
        const button = document.querySelector('#audiobook-results .result-card-action:enabled');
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
    await page.waitForFunction(() => window.playTimes.advanced);
    if (hold) {
      const card = page.locator('[data-import-job="' + jobId + '"]');
      const play = card.locator('[data-import-play]');
      const output = path.resolve(__dirname, '../../output/recorded-audiobooks', process.env.RECORDINGS_BROWSER || 'chromium');
      await fs.mkdir(output, { recursive: true });
      await page.screenshot({ path: path.join(output, 'first-play-' + hold + '.png') });
      assert.equal(await play.innerText(), 'Pause');
      assert.equal(await action.innerText(), 'Pause');
      if (hold === 'damage') {
        const catalog = async () => (await json('/api/library')).books.map(b => b.id).sort();
        const before = await catalog();
        await fs.writeFile(release, '');
        await page.locator('[data-import-job="' + jobId + '"][data-status="failed"]').waitFor({ timeout: 20000 });
        assert.equal(await page.locator('body > audio').count(), 0);
        assert.equal(await action.innerText(), 'Retry');
        assert.deepEqual(await catalog(), before);
        assert.equal((await page.request.get(origin + '/api/audiobooks/import/' + jobId + '/play/0')).status(), 404);
        assert.deepEqual(errors, []);
        console.log('PASS polling fallback revokes playback on later corruption without publishing a partial book');
        return;
      }
      if (hold === 'pause') {
        await play.tap();
        assert.equal(await action.innerText(), 'Play');
        assert(await page.locator('body > audio').evaluate(audio => audio.paused));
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
      assert(page.url().endsWith('#/search'));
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

async function switchRecordings({ browser, dir, origin, headers, json, mode, until }) {
  const file = name => path.join(dir, 'release-' + name);
  const start = async (book, suffix) => {
    await mode(book.mode + suffix);
    const { results } = await json('/api/audiobooks/search', 'POST', { query: book.title }, 200,
      { ...headers, 'Cache-Control': 'no-cache' });
    const { jobId } = await json('/api/audiobooks/import', 'POST', { selection: results[0].selection }, 202);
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
    const audio = page.locator('body > audio');
    await page.waitForFunction(position => {
      const a = document.querySelector('body > audio');
      return a && !a.paused && a.currentTime > position + 0.4;
    }, from);
    return audio.evaluate(a => a.currentTime);
  };
  try {
    await page.goto(origin + '/#/search');
    await control(first).tap();
    await heard();
    await control(first).tap();
    const firstTime = await page.locator('body > audio').evaluate(a => a.currentTime);
    await control(second).tap();
    await heard();
    await control(first).tap();
    assert.equal(await control(second).innerText(), 'Play');
    assert(await page.locator('body > audio').evaluate(a => a.currentTime) >= firstTime - 0.05);
    await heard(firstTime);
    await control(first).tap();
    const place = await page.locator('body > audio').evaluate(a => a.currentTime);
    await control(second).tap();
    await heard();
    await fs.writeFile(file('listen'), '');
    const id = await until(async () => (await first.status()).result?.bookId, 'first recording done');
    const saved = await until(async () => (await json('/api/position/' + id)).position, 'bookmark after switching imports');
    assert(Math.abs(saved.timestamp - place) < 0.2 && saved.timestamp > 0);
    assert.equal(await control(second).innerText(), 'Pause');
    assert(page.url().endsWith('#/search'));
    await heard();
    await json('/api/download/' + second.jobId + '/cancel', 'POST', {});
    await until(async () => (await second.status()).status === 'cancelled', 'second recording cancelled');
    await page.locator('body > audio').waitFor({ state: 'detached' });
    await json('/api/book/' + id, 'DELETE');
    console.log('PASS switching imports saves the first bookmark and leaves the second recording playing');
  } finally { await page.close(); }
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
