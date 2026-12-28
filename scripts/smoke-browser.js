const path = require('path');
const fs = require('fs/promises');
const { startOfflineFixtureServer } = require('./lib/smoke-offline-fixture');
const os = require('os');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const port = Number(process.env.SMOKE_PORT || 8391);
const origin = `http://127.0.0.1:${port}`;
const smokeCoverImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const traceSmoke = label => {
  if (process.env.SMOKE_TRACE === '1' || process.env.CI === 'true') {
    process.stderr.write(`[smoke] ${label}\n`);
  }
};

function smokeCoverKey(value) {
  return Buffer.from(String(value)).toString('hex').slice(0, 32).padEnd(32, '0');
}

async function assertReferencedPwaAssets() {
  const publicRoot = path.join(__dirname, '..', 'public');
  const [html, manifestText, sw] = await Promise.all([
    fs.readFile(path.join(publicRoot, 'index.html'), 'utf8'),
    fs.readFile(path.join(publicRoot, 'manifest.webmanifest'), 'utf8'),
    fs.readFile(path.join(publicRoot, 'sw.js'), 'utf8')
  ]);
  const manifest = JSON.parse(manifestText);
  const htmlVersions = Object.fromEntries(
    [...html.matchAll(/(?:href|src)=["'][^"']*(style-v3\.css|app\.js)\?v=(\d+)["']/g)]
      .map(match => [match[1], Number(match[2])])
  );
  const swVersions = Object.fromEntries(
    [...sw.matchAll(/['"]\/(?:js\/)?(style-v3\.css|app\.js)['"]:\s*(\d+)/g)]
      .map(match => [match[1], Number(match[2])])
  );
  for (const [asset, version] of Object.entries(htmlVersions)) {
    if (swVersions[asset] !== version) {
      throw new Error(`${asset} version mismatch: index.html=${version}, sw.js=${swVersions[asset] ?? 'missing'}`);
    }
  }
  const references = new Set((manifest.icons || []).map(icon => icon.src));
  for (const match of html.matchAll(/(?:href|src)=["']([^"']*(?:icon|favicon)[^"']*)["']/gi)) references.add(match[1]);
  for (const match of sw.matchAll(/["'](\/[^"']*(?:icon|favicon)[^"']*)["']/gi)) references.add(match[1]);
  if (!references.size) throw new Error('No referenced PWA icons were discovered');
  for (const reference of references) {
    const pathname = new URL(reference, 'http://xandrio.local').pathname;
    await fs.access(path.join(publicRoot, pathname.replace(/^\//, '')));
  }
}


function waitForHealth(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = async () => {
      try {
        const response = await fetch(`${origin}/health`);
        if (response.ok) return resolve();
      } catch {}
      if (Date.now() >= deadline) return reject(new Error('Xandrio smoke server did not become healthy'));
      setTimeout(poll, 200);
    };
    poll();
  });
}

async function installBrowserFixtures(page) {
  await page.addInitScript(() => {
    let online = true;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => online });
    window.__setSmokeOnline = value => {
      online = Boolean(value);
      window.dispatchEvent(new Event(online ? 'online' : 'offline'));
    };

    window.__smokeAudios = [];
    const mediaState = new WeakMap();
    const stateFor = element => {
      if (!mediaState.has(element)) {
        mediaState.set(element, {
          src: '',
          currentTime: 0,
          duration: 30,
          paused: true,
          ended: false
        });
        window.__smokeAudios.push(element);
      }
      return mediaState.get(element);
    };
    const mediaPrototype = HTMLMediaElement.prototype;
    const nativeRemoveAttribute = mediaPrototype.removeAttribute;
    Object.defineProperties(mediaPrototype, {
      src: {
        configurable: true,
        get() { return stateFor(this).src; },
        set(value) { stateFor(this).src = String(value); }
      },
      currentTime: {
        configurable: true,
        get() { return stateFor(this).currentTime; },
        set(value) { stateFor(this).currentTime = Number(value) || 0; }
      },
      duration: {
        configurable: true,
        get() { return stateFor(this).duration; }
      },
      paused: {
        configurable: true,
        get() { return stateFor(this).paused; }
      },
      ended: {
        configurable: true,
        get() { return stateFor(this).ended; }
      }
    });
    mediaPrototype.load = function load() {
      const state = stateFor(this);
      queueMicrotask(() => {
        this.dispatchEvent(new Event('loadedmetadata'));
        if (this.autoplay && state.paused) void this.play();
      });
    };
    mediaPrototype.play = async function play() {
      const state = stateFor(this);
      state.paused = false;
      state.ended = false;
      this.dispatchEvent(new Event('play'));
      this.dispatchEvent(new Event('playing'));
    };
    mediaPrototype.pause = function pause() {
      const state = stateFor(this);
      const changed = !state.paused;
      state.paused = true;
      if (changed) this.dispatchEvent(new Event('pause'));
    };
    mediaPrototype.removeAttribute = function removeAttribute(name) {
      if (name === 'src') stateFor(this).src = '';
      return nativeRemoveAttribute.call(this, name);
    };

    class FakeAudio extends EventTarget {
      constructor(src = '') {
        super();
        this.src = src;
        this.currentTime = 0;
        this.duration = 30;
        this.paused = true;
        this.ended = false;
        this.volume = 1;
        this.playbackRate = 1;
        this.preload = 'auto';
        this.error = null;
        window.__smokeAudios.push(this);
      }
      load() { queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata'))); }
      async play() {
        this.paused = false;
        this.ended = false;
        this.dispatchEvent(new Event('play'));
        this.dispatchEvent(new Event('playing'));
      }
      pause() {
        const changed = !this.paused;
        this.paused = true;
        if (changed) this.dispatchEvent(new Event('pause'));
      }
      removeAttribute(name) { if (name === 'src') this.src = ''; }
    }
    window.Audio = FakeAudio;
  });

  const fixtureState = {
    manifestUrls: [],
    libraryDelayMs: 0,
    libraryMode: 'populated',
    pronunciationRequests: [],
    pronunciationRules: [],
    downloadRequests: [],
    downloadMode: 'failure',
    searchRequests: [],
    searchCoverRequests: [],
    operatorPolicy: {
      version: 1,
      acknowledged: false,
      acknowledgedAt: null,
      unverifiedSourcesEnabled: false
    },
    operatorPolicyRequests: [],
    guideMode: 'ready',
    guideAudioRequests: [],
    guideNarrationOverviewReady: false,
    guideNarrationStatusRequests: 0
  };
  const book = {
    id: 'smoke',
    title: 'Smoke Book',
    author: 'Test Author',
    description: 'A deterministic browser verification fixture.',
    language: 'en',
    chapterCount: 2,
    chapterDurations: [60, 45],
    totalDuration: 105,
    studyGuideCategory: 'nonfiction',
    studyGuideCategorySetAt: '2026-08-14T12:00:00.000Z'
  };
  const chapters = [
    {
      title: 'Chapter One', type: 'chapter', estimatedDuration: 60,
      text: 'Doctor Quinn crossed the quiet room and greeted everyone. The morning began without warning.'
    },
    {
      title: 'Chapter Two', type: 'chapter', estimatedDuration: 45,
      text: 'The second chapter is intentionally unavailable when the browser goes offline.'
    }
  ];

  const json = (route, body, status = 200) => route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body)
  });

  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const method = request.method();

    if (pathname === '/api/legal/operator-policy' && method === 'GET') {
      return json(route, fixtureState.operatorPolicy);
    }
    if (pathname === '/api/auth/status') {
      return json(route, {
        authenticationRequired: false,
        authenticated: true,
        accountsConfigured: true,
        user: { id: 'user-smoke', username: 'smoke', displayName: 'Smoke Reader', role: 'member' }
      });
    }
    if (pathname === '/api/legal/operator-policy' && method === 'PUT') {
      const payload = request.postDataJSON();
      fixtureState.operatorPolicyRequests.push(payload);
      fixtureState.operatorPolicy = {
        version: 1,
        acknowledged: payload.acknowledged === true,
        acknowledgedAt: '2026-07-12T12:00:00.000Z',
        unverifiedSourcesEnabled: payload.unverifiedSourcesEnabled === true
      };
      return json(route, fixtureState.operatorPolicy);
    }
    if (pathname === '/api/library') {
      if (fixtureState.libraryDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, fixtureState.libraryDelayMs));
      }
      if (fixtureState.libraryMode === 'error') {
        return json(route, { error: 'Fixture library failure' }, 503);
      }
      if (fixtureState.libraryMode === 'empty') {
        return json(route, { books: [], shelf: [] });
      }
      return json(route, { books: [book] });
    }
    if (pathname === '/api/positions') return json(route, { positions: {} });
    if (pathname === '/api/settings/client') return json(route, { settings: {} });
    if (pathname === '/api/search/sources') return json(route, {
      sources: [
        { id: 'standardebooks', label: 'Standard Ebooks', configured: true },
        { id: 'gutenberg', label: 'Project Gutenberg', configured: true },
        { id: 'zlibrary', label: 'Z-Library', configured: false },
        { id: 'internetarchive', label: 'Internet Archive', configured: true }
      ]
    });
    if (pathname === '/api/search' && method === 'POST') {
      const searchPayload = request.postDataJSON();
      fixtureState.searchRequests.push(searchPayload);
      const result = (hash, title, author, source, workKey, year, coverUrl = `${origin}/api/search-cover/${smokeCoverKey(hash)}`) => ({
        hash, title, author, source, format: 'EPUB', publisher: 'Smoke Press', _year: year,
        openLibraryWorkKey: workKey, language: 'en', isbn: ['9780141182636'], coverUrl
      });
      const hemingwayVersions = [
        { ...result('search-hemingway', 'Complete Works of Ernest Hemingway', 'Ernest Hemingway', 'zlibrary', '/works/hemingway', 2022), publisher: 'Delphi Classics', fallbackGroupId: 'fallback-hemingway-full' },
        { ...result('search-hemingway-alt', 'Delphi Complete Works of Ernest Hemingway', 'Ernest Hemingway', 'internetarchive', '/works/hemingway', 2019), publisher: 'Delphi Classics', fallbackGroupId: 'fallback-hemingway-full' },
        { ...result('search-hemingway-mobi', 'Complete Works of Ernest Hemingway', 'Ernest Hemingway', 'zlibrary', '/works/hemingway', 2018), format: 'MOBI', publisher: 'Delphi Classics', fallbackGroupId: 'fallback-hemingway-full' },
        { ...result('search-hemingway-azw3', 'Complete Works of Ernest Hemingway (Delphi Classics)', 'Ernest Hemingway', 'internetarchive', '/works/hemingway', 2017), format: 'AZW3', publisher: 'Delphi Classics', fallbackGroupId: 'fallback-hemingway-full' },
        { ...result('search-hemingway-epub-2', 'Delphi Complete Works of Ernest Hemingway (Illustrated)', 'Ernest Hemingway', 'zlibrary', '/works/hemingway', 2016), publisher: 'Delphi Classics', fallbackGroupId: 'fallback-hemingway-full' },
        { ...result('search-hemingway-abridged', 'Complete Works of Ernest Hemingway (Abridged Edition)', 'Ernest Hemingway', 'internetarchive', '/works/hemingway', 2015), publisher: 'Delphi Classics', fallbackGroupId: 'fallback-hemingway-abridged' }
      ];
      const seedWorks = [
        { id: 'work-hemingway', title: 'Complete Works of Ernest Hemingway', author: 'Ernest Hemingway', editions: hemingwayVersions, isBestMatch: false },
        { id: 'work-alpha', title: 'Alpha Book', author: 'Ada Writer', editions: [result('search-alpha', 'Alpha Book', 'Ada Writer', 'standardebooks', '/works/alpha', 2024)], isBestMatch: false },
        { id: 'work-beta', title: 'Beta Book', author: 'Ben Author', editions: [result('search-beta', 'Beta Book', 'Ben Author', 'internetarchive', '/works/beta', 2020, 'https://example.com/untrusted-cover.jpg')], isBestMatch: false }
      ];
      const fillerWorks = Array.from({ length: 23 }, (_, index) => {
        const title = `Fixture Work ${String(index + 1).padStart(2, '0')}`;
        const author = `Fixture Author ${index + 1}`;
        return {
          id: `work-fixture-${index + 1}`,
          title,
          author,
          editions: [result(`search-fixture-${index + 1}`, title, author, 'internetarchive', `/works/fixture-${index + 1}`, 2021)],
          isBestMatch: false
        };
      });
      const works = [...seedWorks, ...fillerWorks].map((work, index) => ({
        ...work,
        bestEdition: work.editions[0],
        editionCount: work.editions.length,
        versionCount: work.editions.length,
        sources: [...new Set(work.editions.map(edition => edition.source))],
        sourceCount: new Set(work.editions.map(edition => edition.source)).size,
        searchGroup: 'results',
        _searchOrder: index
      }));
      const responseWorks = searchPayload.query === 'short smoke' ? works.slice(0, 17) : works;
      const sourceStatus = {
        gutenberg: { id: 'gutenberg', label: 'Project Gutenberg', ok: true, count: 1 },
        internetarchive: { id: 'internetarchive', label: 'Internet Archive', ok: true, count: 25 }
      };
      if (searchPayload.query === 'source issue smoke') {
        sourceStatus.standardebooks = {
          id: 'standardebooks', label: 'Standard Ebooks', ok: false,
          errorCode: 'ZLIB_UNAVAILABLE', error: 'Standard Ebooks search is unavailable right now.'
        };
      }
      return json(route, {
        works: responseWorks,
        totalWorks: responseWorks.length,
        totalEditions: responseWorks.reduce((total, work) => total + work.editionCount, 0),
        sourceStatus,
        ...(searchPayload.query === 'smkoe books' ? {
          searchCorrection: {
            originalQuery: 'smkoe books',
            correctedQuery: 'smoke books',
            kind: 'title',
            source: 'openlibrary',
            confidence: 'high'
          }
        } : {})
      });
    }
    if (pathname === '/api/download' && method === 'POST') {
      const payload = request.postDataJSON();
      fixtureState.downloadRequests.push(payload);
      if (fixtureState.downloadMode === 'warning-success') {
        return json(route, {
          success: true,
          bookId: book.id,
          book: {
            ...book,
            needsReview: true,
            validationWarnings: ['Synthetic non-blocking extraction diagnostic']
          },
          validation: {
            valid: true,
            warnings: ['Synthetic non-blocking extraction diagnostic']
          }
        });
      }
      const firstRecommendedImport = payload.hash === 'search-hemingway' &&
        fixtureState.downloadRequests.filter(item => item.hash === 'search-hemingway').length === 1;
      // Hold this response until the timer-update assertion completes. A fixed
      // 1150ms response raced the 1050ms assertion under scheduler load.
      if (firstRecommendedImport) {
        await new Promise(resolve => { fixtureState.releaseRecommendedImport = resolve; });
      } else {
        await new Promise(resolve => setTimeout(resolve, 120));
      }
      return json(route, { error: 'Fixture import failure', suggestion: 'Expected in browser smoke.' }, 400);
    }
    if (pathname.startsWith('/api/search-cover/')) {
      fixtureState.searchCoverRequests.push({ url: request.url(), requestedAt: Date.now() });
      const isHemingway = pathname.endsWith(smokeCoverKey('search-hemingway'));
      if (isHemingway && url.searchParams.get('retry') !== '1') {
        return route.fulfill({ status: 404, body: '' });
      }
      return route.fulfill({ status: 200, contentType: 'image/png', body: smokeCoverImage });
    }
    if (pathname === '/api/book/smoke') return json(route, { book, chapters });
    if (pathname === '/api/book/smoke/guide' && fixtureState.guideMode === 'generating') return json(route, {
      featureEnabled: true,
      status: 'generating',
      canGenerate: true,
      canManage: true,
      progress: { percent: 34, detail: 'Mapping the book’s core ideas.', current: 1, total: 3 }
    });
    if (pathname === '/api/book/smoke/guide') return json(route, {
      featureEnabled: true,
      status: 'ready',
      canGenerate: false,
      canManage: false,
      artifact: {
        createdAt: '2026-08-14T12:00:00.000Z',
        anchors: {
          'feedback-loop-1': { id: 'feedback-loop-1', chapterIndex: 0 },
          'feedback-loop-2': { id: 'feedback-loop-2', chapterIndex: 0 }
        },
        guide: {
          orientation: { thesis: 'Fast feedback improves decisions.', bottomLine: 'Measure outcomes and adapt.' },
          coreIdeas: [{
            title: 'Feedback loops',
            claim: 'Short loops expose errors sooner.',
            anchorIds: ['feedback-loop-1', 'feedback-loop-2']
          }],
          chapterMap: [{ chapterIndex: 0, title: 'Signals', purpose: 'Defines useful feedback.' }],
          review: { questions: [{ question: 'Why shorten a loop?', answer: 'To expose errors sooner.' }] }
        }
      },
      narration: {
        available: true,
        version: '0123456789ab-_ttsfixture',
        sections: [
          { id: 'overview', title: 'Book in brief', guideSectionId: 'guide-overview' },
          { id: 'concept-1', title: 'Feedback loops', guideSectionId: 'guide-concepts' }
        ]
      }
    });
    if (/^\/api\/book\/smoke\/guide\/anchors\/feedback-loop-[12]\/context$/.test(pathname)) {
      const anchorId = pathname.split('/').at(-2);
      return json(route, {
        anchor: { id: anchorId, chapterIndex: 0 },
        chapterTitle: 'Chapter One',
        text: 'Doctor Quinn crossed the quiet room and greeted everyone.'
      });
    }
    if (pathname === '/api/book/smoke/guide/narration/status') {
      fixtureState.guideNarrationStatusRequests++;
      const overviewReady = fixtureState.guideNarrationOverviewReady;
      return json(route, {
        readySections: overviewReady ? 1 : 0,
        totalSections: 2,
        sections: [
          {
            id: 'overview',
            title: 'Book in brief',
            status: overviewReady ? 'ready' : 'preparing',
            readyParts: overviewReady ? 3 : Math.min(2, fixtureState.guideNarrationStatusRequests),
            totalParts: 3
          },
          { id: 'concept-1', title: 'Feedback loops', status: 'not-started', readyParts: 0, totalParts: 0 }
        ]
      });
    }
    if (/^\/api\/book\/smoke\/guide\/narration\/[^/]+\/audio$/.test(pathname)) {
      fixtureState.guideAudioRequests.push(pathname);
      await new Promise(resolve => setTimeout(resolve, 650));
      if (pathname.endsWith('/overview/audio')) fixtureState.guideNarrationOverviewReady = true;
      return route.fulfill({ status: 200, contentType: 'audio/mpeg', body: Buffer.from([0]) });
    }
    if (pathname === '/api/position/smoke') return json(route, { position: null });
    if (pathname === '/api/position') return json(route, { success: true });
    if (pathname === '/api/bookmarks/smoke') return json(route, { bookmarks: [] });
    if (pathname === '/api/narration/smoke') return json(route, {
      bookId: 'smoke', voiceId: 'edge:andrew', voiceName: 'Andrew',
      premiumActive: false, fallbackPolicy: 'wait'
    });
    if (pathname === '/api/voices') return json(route, {
      current: 'edge:andrew',
      voices: [
        { id: 'edge:andrew', name: 'Andrew', provider: 'edge', gender: 'male', tier: 'edge' },
        { id: 'chatterbox:premium', name: 'Premium', provider: 'chatterbox', gender: 'male', tier: 'chatterbox' }
      ]
    });
    if (pathname === '/api/engines/status') return json(route, {
      engines: { edge: { up: true }, chatterbox: { up: true }, kokoro: { up: true } }
    });
    if (pathname.startsWith('/api/voice-cache/')) return json(route, { voices: [] });
    if (pathname.startsWith('/api/premium-prep/')) return json(route, { premiumActive: false, chapters: [] }, 404);
    // Playback now waits on the server-side runway before opening a transport,
    // so a permanently not-ready answer here left the client polling forever
    // and the loading overlay up. Every chunk this fixture serves is ready, and
    // this must say so. The offline fixture above already does.
    if (pathname.endsWith('/chapter-audio-status')) {
      const chapterIndex = Number(pathname.split('/')[4]);
      return json(route, {
        ready: true,
        status: 'ready',
        variantKey: 'instant-fixture',
        servedTier: url.searchParams.get('tier') || 'instant',
        totalChunks: 2,
        readyChunks: 2,
        errorChunks: 0,
        url: `/api/audio/smoke/${Number.isInteger(chapterIndex) ? chapterIndex : 0}`
      });
    }
    if (/^\/api\/chunks\/smoke\/\d+\/status$/.test(pathname)) {
      return json(route, { status: 'ready', servedTier: url.searchParams.get('tier') || 'instant' });
    }
    if (pathname.endsWith('/prepare-chapter-audio')) return json(route, { success: true });
    if (/^\/api\/chunks\/smoke\/\d+\/\d+\/prioritize$/.test(pathname)) return json(route, { success: true });
    if (/^\/api\/chunks\/smoke\/\d+\/manifest$/.test(pathname)) {
      fixtureState.manifestUrls.push(request.url());
      const chapterIndex = Number(pathname.split('/')[4]);
      const tier = url.searchParams.get('tier') || 'instant';
      return json(route, {
        bookId: 'smoke', chapterIndex, totalChunks: 2, servedTier: tier,
        chunks: [0, 1].map(index => ({
          index, status: 'ready', textLength: 45,
          url: `/api/chunks/smoke/${chapterIndex}/${index}?tier=${tier}`
        }))
      });
    }
    if (/^\/api\/chunks\/smoke\/\d+\/\d+$/.test(pathname) || /^\/api\/audio\/smoke\/\d+$/.test(pathname)) {
      return route.fulfill({ status: 200, contentType: 'audio/mpeg', body: Buffer.from([0]) });
    }
    if (pathname === '/api/pronunciations' && method === 'GET') {
      return json(route, { book: fixtureState.pronunciationRules, global: [] });
    }
    if (pathname === '/api/pronunciations' && method === 'POST') {
      const payload = request.postDataJSON();
      fixtureState.pronunciationRequests.push({ method, payload });
      const rule = { ...payload, id: 'smoke-rule' };
      fixtureState.pronunciationRules = [rule];
      return json(route, { success: true, rule, affected: [{ bookId: 'smoke', chapterIndex: 0 }] }, 201);
    }
    if (pathname === '/api/pronunciations/smoke-rule' && method === 'PUT') {
      const payload = request.postDataJSON();
      fixtureState.pronunciationRequests.push({ method, payload });
      const rule = { ...payload, id: 'smoke-rule' };
      fixtureState.pronunciationRules = [rule];
      return json(route, { success: true, rule, affected: [{ bookId: 'smoke', chapterIndex: 0 }] });
    }
    if (pathname === '/api/pronunciations/smoke-rule' && method === 'DELETE') {
      fixtureState.pronunciationRequests.push({ method });
      fixtureState.pronunciationRules = [];
      return json(route, { success: true, affected: [{ bookId: 'smoke', chapterIndex: 0 }] });
    }
    if (pathname.startsWith('/api/cover/')) return route.fulfill({ status: 404, body: '' });
    return json(route, {});
  });
  return fixtureState;
}

async function verifyPlayback(page, fixtureState) {
  await page.goto(`${origin}/#/player/smoke`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#player-view.active');
  await page.waitForFunction(() => document.getElementById('audio-loading')?.style.display === 'none');
  await page.waitForSelector('#operator-notice-dialog.active');
  await page.waitForFunction(() => document.querySelector('#operator-notice-dialog .xandrio-mark use')?.getBBox().width > 0);
  await page.check('#operator-notice-ack');
  await page.click('#operator-notice-continue');
  await page.waitForSelector('#operator-notice-dialog', { state: 'hidden' });
  if (fixtureState.operatorPolicyRequests.length !== 1 ||
      fixtureState.operatorPolicyRequests[0]?.acknowledged !== true ||
      fixtureState.operatorPolicyRequests[0]?.unverifiedSourcesEnabled !== false) {
    throw new Error('First-run operator acknowledgement did not persist the expected instance policy');
  }
  if (await page.textContent('#book-title') !== 'Smoke Book') throw new Error('Mock book did not open');
  if (await page.locator('#download-book-btn, #share-book-btn, .player-book-actions').count() !== 0) {
    throw new Error('Player still duplicates title-level Download or Share actions');
  }
  // Book-wide seeking lives in the player's ••• menu.
  await page.click('#player-more-btn');
  await page.waitForSelector('#player-more-sheet.active');
  if (await page.isDisabled('#player-book-seek-btn')) throw new Error('Measured book timeline did not enable book seeking');
  await page.click('#player-book-seek-btn');
  await page.waitForSelector('#book-seek-sheet.active');
  await page.click('#book-seek-cancel');
  await page.waitForFunction(() => !document.getElementById('book-seek-sheet').classList.contains('active'));

  await page.waitForFunction(() => window.__smokeAudios.includes(document.getElementById('audio-player')));
  const playbackAudioCount = await page.locator('#audio-player').count();
  if (playbackAudioCount !== 1) throw new Error(`Expected one persistent playback element, found ${playbackAudioCount}`);
  await page.click('#play-pause-btn');
  await page.waitForFunction(() => !document.getElementById('audio-player')?.paused);
  await page.click('#skip-forward-btn');
  // The continuous response is intentionally non-seekable. A forward skip
  // reconnects at a server-side chapter offset, so the new media resource
  // starts at native time zero while the player keeps the logical position.
  await page.waitForFunction(() => (
    Number(window.xandrioPlaybackReport?.().position?.currentTime) >= 14
  )).catch(async error => {
    const evidence = await page.evaluate(() => ({
      playback: window.xandrioPlaybackReport?.(),
      loading: document.getElementById('audio-loading')?.outerHTML,
      source: document.getElementById('audio-player')?.src
    }));
    throw new Error(`${error.message}\nForward skip evidence: ${JSON.stringify(evidence)}`);
  });
  await page.click('#play-pause-btn');
  await page.waitForFunction(() => document.getElementById('audio-player')?.paused);

  const playbackSource = await page.evaluate(() => document.getElementById('audio-player')?.src || '');
  if (!playbackSource.includes('/api/audio-continuous/smoke/0?tier=instant')) {
    throw new Error(`Playback tier was not pinned on the continuous stream: ${playbackSource}`);
  }

  await page.evaluate(() => window.__setSmokeOnline(false));
  await page.waitForFunction(() => !document.getElementById('offline-banner').hidden);
  await page.selectOption('#chapter-select', '1');
  await page.waitForFunction(() => document.getElementById('audio-loading')?.dataset.status === 'offline').catch(async error => {
    const state = await page.evaluate(() => ({
      online: navigator.onLine,
      chapter: document.getElementById('chapter-select')?.value,
      loading: document.getElementById('audio-loading')?.outerHTML,
      playback: window.xandrioPlaybackReport?.()
    }));
    throw new Error(`${error.message}\nOffline chapter evidence: ${JSON.stringify(state)}`);
  });
  const offlineMessage = await page.textContent('#loading-text');
  if (!offlineMessage.includes("You're offline")) throw new Error('Offline chapter state was not surfaced');
}

// A route change that interrupts an in-flight view transition rejects the
// transition's `ready` promise. Left unhandled that rejection reaches the page
// as an error, which failed this suite about one run in three depending on how
// the navigations happened to overlap. Interrupt one on purpose so the
// regression is deterministic instead of a race.
async function verifyInterruptedViewTransition(page) {
  await page.goto(`${origin}/#/player/smoke`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#player-view.active');
  if (!await page.evaluate(() => typeof document.startViewTransition === 'function')) {
    throw new Error('View transitions are unavailable, so the interrupted-transition path is untested');
  }
  if (await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
    throw new Error('Reduced motion is on, so the interrupted-transition path is untested');
  }

  const errors = [];
  const record = error => errors.push(error.message);
  page.on('pageerror', record);
  try {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      // Start the transition, then change route again inside the same frame so
      // the first one is skipped mid-flight.
      await page.evaluate(async () => {
        location.hash = '#/library';
        await new Promise(resolve => requestAnimationFrame(resolve));
        location.hash = '#/player/smoke';
      });
      await page.waitForTimeout(80);
    }
    await page.waitForTimeout(250);
  } finally {
    page.off('pageerror', record);
  }

  if (errors.length) {
    throw new Error(`Interrupting a view transition raised page errors:\n${errors.join('\n')}`);
  }
  if (await page.evaluate(() => document.documentElement.dataset.vt !== undefined)) {
    throw new Error('Interrupted view transitions left the data-vt marker behind');
  }
}

// Regression (P1-1): on the phone player the toast is top-docked under the
// nav. A toast shown while a player sheet is open must keep a normal height
// and never cover the sheet; it used to be pinned by both its top and its
// bottom edge and stretched into a giant box.
async function verifyToastOverPlayerSheet(page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/#/player/smoke`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#player-view.active');
  for (const [opener, sheet] of [['#speed-sheet-btn', '#speed-sheet'], ['#player-more-btn', '#player-more-sheet']]) {
    await page.click(opener);
    await page.waitForSelector(`${sheet}.active`);
    await page.waitForTimeout(300);
    const result = await page.evaluate(async (sheetSelector) => {
      const { showToast, hideToast } = await import('/js/ui/toast.js');
      showToast('Smoke toast over a sheet', 'error', { key: `smoke-sheet-${sheetSelector}` });
      await new Promise(resolve => setTimeout(resolve, 300));
      const toast = document.getElementById('success-toast');
      const panel = document.querySelector(`${sheetSelector} .voice-sheet-panel`).getBoundingClientRect();
      const rect = toast.getBoundingClientRect();
      const shown = toast.classList.contains('show');
      const out = {
        shown,
        height: rect.height,
        toastBottom: rect.bottom,
        sheetTop: panel.top,
        inlineTop: toast.style.top,
        inlineBottom: toast.style.bottom
      };
      hideToast();
      return out;
    }, sheet);
    if (result.shown && (result.height > 120 || result.toastBottom > result.sheetTop + 1)) {
      throw new Error(`Toast over the ${sheet} sheet stretched or covered it: ${JSON.stringify(result)}`);
    }
    if (result.inlineBottom && result.inlineTop !== 'auto') {
      throw new Error(`Toast pinned by both edges over ${sheet}: ${JSON.stringify(result)}`);
    }
    await page.keyboard.press('Escape');
    await page.waitForFunction(selector => !document.querySelector(selector).classList.contains('active'), sheet);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function verifyStudyGuideAudio(page, fixtureState) {
  fixtureState.guideMode = 'generating';
  await page.goto(`${origin}/#/guide/smoke`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#guide-view.active [data-state="generating"]');
  const backgroundCopy = await page.locator('.guide-background-note').textContent();
  if (!backgroundCopy.includes('continues on the server')) {
    throw new Error(`Study-guide background processing was not explained: ${backgroundCopy}`);
  }
  await page.click('.guide-generation-actions a[href="#/library"]');
  await page.waitForSelector('#library-view.active');
  if (!page.url().includes('#/library')) throw new Error('Study-guide generating state did not provide a working library exit');
  fixtureState.guideMode = 'ready';
  await page.goto(`${origin}/#/guide/smoke`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#guide-view.active');
  await page.waitForSelector('details.guide-sources');
  const sourceDisclosure = page.locator('details.guide-sources').first();
  if (await sourceDisclosure.getAttribute('open') !== null) {
    throw new Error('Study-guide sources were expanded by default');
  }
  if (await sourceDisclosure.locator('.guide-source-link').first().isVisible()) {
    throw new Error('Study-guide source links were visible before disclosure');
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const sourceSummaryHeight = await sourceDisclosure.locator('summary').evaluate(node => node.getBoundingClientRect().height);
  if (sourceSummaryHeight < 44) {
    throw new Error(`Study-guide source disclosure was smaller than 44px: ${sourceSummaryHeight}`);
  }
  const guideOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  if (guideOverflow) throw new Error('Study-guide source disclosure caused mobile horizontal overflow');
  await sourceDisclosure.locator('summary').click();
  await sourceDisclosure.locator('.guide-source-link').first().waitFor({ state: 'visible' });
  const sourceLabels = await sourceDisclosure.locator('.guide-source-link').allTextContents();
  if (!sourceLabels.some(label => label.includes('Passage 1 of 2'))) {
    throw new Error(`Repeated same-chapter sources were not distinguished: ${sourceLabels.join(', ')}`);
  }
  await page.waitForSelector('[data-guide-listen]');
  await page.evaluate(() => {
    window.__smokeOriginalMediaPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function smokeGuidePreparationPlay() {
      if (this.classList.contains('guide-narration-audio')) return new Promise(() => {});
      return window.__smokeOriginalMediaPlay.call(this);
    };
  });
  await page.click('[data-guide-listen]');
  const preparationState = await page.evaluate(() => {
    const meter = document.querySelector('[data-guide-audio-progress]');
    return { visible: Boolean(meter && !meter.hidden), label: document.querySelector('.guide-narration-now')?.textContent || '' };
  });
  const preparationLabel = preparationState.label;
  if (!preparationState.visible) {
    throw new Error(`Study-guide audio preparation meter was not visible: ${JSON.stringify(preparationState)}`);
  }
  if (!/Starting|Preparing/.test(preparationLabel)) {
    throw new Error(`Study-guide audio preparation progress was not visible: ${preparationLabel}`);
  }
  await page.waitForFunction(() => document.querySelector('.guide-narration-audio')?.src.includes('/guide/narration/overview/audio'));
  const overviewAudioUrl = await page.$eval('.guide-narration-audio', audio => audio.src);
  if (new URL(overviewAudioUrl).searchParams.get('v') !== '0123456789ab-_ttsfixture') {
    throw new Error(`Study-guide audio URL did not include guide and voice identity: ${overviewAudioUrl}`);
  }
  const overviewAudioReachable = await page.evaluate(url => fetch(url).then(response => response.ok), overviewAudioUrl);
  if (!overviewAudioReachable) throw new Error('Study-guide overview audio endpoint was not reachable');
  await page.waitForFunction(() => document.querySelector('[data-guide-audio-section="0"]')?.classList.contains('active'));
  await page.selectOption('[data-guide-audio-speed]', '1.5');
  const speed = await page.$eval('.guide-narration-audio', audio => audio.playbackRate);
  if (speed !== 1.5) throw new Error(`Study-guide playback speed did not apply: ${speed}`);
  await page.click('[data-guide-audio-next]');
  await page.waitForFunction(() => document.querySelector('.guide-narration-audio')?.src.includes('/guide/narration/concept-1/audio'));
  if (!fixtureState.guideAudioRequests.some(pathname => pathname.endsWith('/overview/audio'))) {
    throw new Error('Study-guide overview audio was not requested');
  }
  if (fixtureState.guideNarrationStatusRequests < 1) {
    throw new Error('Study-guide narration progress status was not requested');
  }
  await page.evaluate(() => {
    if (window.__smokeOriginalMediaPlay) HTMLMediaElement.prototype.play = window.__smokeOriginalMediaPlay;
    delete window.__smokeOriginalMediaPlay;
  });
  await sourceDisclosure.locator('.guide-source-link').first().click();
  await page.waitForSelector('#player-view.active');
  if (!page.url().includes('#/player/smoke')) throw new Error('Study-guide source did not return to the book player');
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function verifyLibraryLoadStates(page, fixtureState) {
  fixtureState.libraryMode = 'populated';
  fixtureState.libraryDelayMs = 1500;
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const libraryRequestStarted = page.waitForRequest(request =>
    new URL(request.url()).pathname === '/api/library'
  );
  await page.goto(`${origin}/?library-state=loading#/library`, { waitUntil: 'domcontentloaded' });
  await libraryRequestStarted;
  const loadingState = await page.locator('#library-list').evaluate(list => ({
    busy: list.getAttribute('aria-busy'),
    skeletons: list.querySelectorAll('.book-item.skeleton').length,
    loadingText: list.querySelector('[role="status"]')?.textContent?.trim() || '',
    emptyNotice: list.textContent.includes('No books yet')
  }));
  if (
    loadingState.busy !== 'true' ||
    loadingState.skeletons !== 6 ||
    loadingState.loadingText !== 'Loading library…' ||
    loadingState.emptyNotice
  ) {
    throw new Error(`Cold library load is not truthful: ${JSON.stringify(loadingState)}`);
  }
  if (await page.locator('#library-list .sk-line').first().evaluate(element => getComputedStyle(element).animationName) !== 'none') {
    throw new Error('Library skeleton animation does not honor reduced motion');
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileLoadingBounds = await page.locator('#library-list').evaluate(list => {
    const bounds = list.getBoundingClientRect();
    return {
      left: Math.round(bounds.left),
      right: Math.round(bounds.right),
      viewport: window.innerWidth,
      clientWidth: list.clientWidth,
      scrollWidth: list.scrollWidth
    };
  });
  if (
    mobileLoadingBounds.left < 0 ||
    mobileLoadingBounds.right > mobileLoadingBounds.viewport ||
    mobileLoadingBounds.scrollWidth > mobileLoadingBounds.clientWidth
  ) {
    throw new Error(`Library skeleton overflows the mobile viewport: ${JSON.stringify(mobileLoadingBounds)}`);
  }
  await page.waitForSelector('.book-item:not(.skeleton)', { state: 'attached' });
  await page.waitForFunction(() => document.getElementById('library-list')?.getAttribute('aria-busy') === 'false');
  await page.waitForLoadState('networkidle');
  if ((await page.textContent('#library-list')).includes('No books yet')) {
    throw new Error('Populated library retained the empty notice after loading');
  }

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  fixtureState.libraryDelayMs = 0;
  fixtureState.libraryMode = 'empty';
  await page.goto(`${origin}/?library-state=empty#/library`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() =>
    document.querySelector('#library-list .empty-state-modern h3')?.textContent === 'No books yet'
  );
  if (await page.getAttribute('#library-list', 'aria-busy') !== 'false') {
    throw new Error('True empty library remained marked busy');
  }

  fixtureState.libraryMode = 'error';
  await page.goto(`${origin}/?library-state=error#/library`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() =>
    document.querySelector('#library-list .empty-state-modern h3')?.textContent === "Couldn't load your library"
  );
  if (
    await page.getAttribute('#library-list', 'aria-busy') !== 'false' ||
    await page.locator('#library-list [role="alert"] [data-retry-library]').count() !== 1
  ) {
    throw new Error('Library failure did not settle into the accessible retry state');
  }

  fixtureState.libraryMode = 'populated';
}

async function verifyBookOpeningIndicator(page, fixtureState) {
  // Failure modes: the row-level spinner overlaps the download control;
  // grid and desktop positioning diverge; feedback shifts the row layout;
  // completed opening leaves its indicator behind.
  const output = path.join(__dirname, '..', 'output', 'library-opening-loading');
  await fs.mkdir(output, { recursive: true });
  const evidence = [];
  fixtureState.operatorPolicy.acknowledged = true;
  for (const width of [390, 1280]) {
    for (const grid of [false, true]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${origin}/?opening-indicator=${width}-${grid}#/library`, { waitUntil: 'networkidle' });
      await page.waitForSelector('#library-list .book-item[data-book-id="smoke"]', { state: 'attached' });
      await page.locator('[data-scope-option="all"]').evaluate(option => option.click());
      await page.waitForSelector('#library-list .book-item[data-book-id="smoke"]:not(.hidden)');
      await page.locator('#library-list').evaluate((list, enabled) => list.classList.toggle('grid-view', enabled), grid);
      const card = page.locator('#library-list .book-item[data-book-id="smoke"]');
      const downloadBefore = await card.locator('.book-local-control').boundingBox();
      let releaseBook;
      const pendingBook = new Promise(resolve => { releaseBook = resolve; });
      let markBookRequested;
      const bookRequested = new Promise(resolve => { markBookRequested = resolve; });
      const playbackBook = url => url.pathname === '/api/book/smoke' && url.searchParams.get('playback') === '1';
      const holdBook = async route => { markBookRequested(); await pendingBook; await route.fallback(); };
      await page.route(playbackBook, holdBook);
      try {
        await card.locator('.book-card-open').click();
        await Promise.race([
          bookRequested,
          new Promise((_, reject) => setTimeout(() => reject(new Error('Opening did not request playback metadata')), 5000))
        ]);
        await page.waitForSelector('#library-list .book-item.loading');
        const name = `${width === 390 ? 'phone' : 'desktop'}-${grid ? 'grid' : 'list'}`;
        await page.screenshot({ path: path.join(output, `${name}.png`) });
        const placement = await card.evaluate(row => {
          const cover = row.querySelector('.book-cover-wrap');
          const spinner = getComputedStyle(cover, '::before');
          const rowSpinner = getComputedStyle(row.querySelector('.book-item-inner'), '::after');
          return {
            content: spinner.content, display: spinner.display,
            rowContent: rowSpinner.content,
            centerX: parseFloat(spinner.left) + parseFloat(spinner.marginLeft) + parseFloat(spinner.width) / 2,
            centerY: parseFloat(spinner.top) + parseFloat(spinner.marginTop) + parseFloat(spinner.height) / 2,
            coverWidth: cover.clientWidth, coverHeight: cover.clientHeight
          };
        });
        if (placement.content === 'none' || placement.display === 'none' || placement.rowContent !== 'none' ||
            Math.abs(placement.centerX - placement.coverWidth / 2) > 1 ||
            Math.abs(placement.centerY - placement.coverHeight / 2) > 1) {
          throw new Error(`Opening spinner is not centered on the book cover (${name}): ${JSON.stringify(placement)}`);
        }
        const downloadAfter = await card.locator('.book-local-control').boundingBox();
        if (JSON.stringify(downloadBefore) !== JSON.stringify(downloadAfter)) throw new Error(`Opening shifted the download control (${name})`);
        evidence.push({ name, placement, downloadUnchanged: true });
      } finally {
        releaseBook();
        await page.unroute(playbackBook, holdBook);
      }
      await page.waitForFunction(() => !document.querySelector('#library-list .book-item.loading'));
    }
  }
  await fs.writeFile(path.join(output, 'verified.json'), JSON.stringify({ passed: true, evidence }, null, 2));
  await page.locator('[data-scope-option="shelf"]').evaluate(option => option.click());
  fixtureState.operatorPolicy.acknowledged = false;
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function verifyPronunciations(page, fixtureState) {
  await page.evaluate(() => window.__setSmokeOnline(true));
  await page.selectOption('#chapter-select', '0');
  await page.waitForFunction(() => document.getElementById('chapter-trigger-title')?.textContent.includes('Chapter One'));
  await page.waitForFunction(() => document.getElementById('audio-loading')?.style.display === 'none');
  await page.setViewportSize({ width: 390, height: 844 });
  for (const selector of ['#timer-btn-inline', '#chapter-sheet-btn', '#utility-bookmark-btn', '#speed-sheet-btn', '#player-more-btn']) {
    if (!await page.isVisible(selector)) throw new Error(`Mobile playback tool is not visible: ${selector}`);
  }
  await page.click('#player-more-btn');
  await page.waitForSelector('#player-more-sheet.active');
  if (!await page.isVisible('#pronunciation-repair-btn')) {
    throw new Error('Pronunciation repair is not discoverable in the mobile player');
  }
  // The menu closes first, then the repair dialog opens.
  await page.click('#pronunciation-repair-btn');
  await page.waitForSelector('#pronunciation-repair-dialog.active');
  await page.evaluate(() => {
    const context = document.getElementById('pronunciation-repair-context');
    const text = context.firstChild;
    const start = text.data.indexOf('Doctor Quinn');
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + 'Doctor Quinn'.length);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    context.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  });
  if (await page.inputValue('#pronunciation-source') !== 'Doctor Quinn') {
    throw new Error('Selecting narration context did not seed the source phrase');
  }
  await page.fill('#pronunciation-replacement', 'Doctor Kwin');
  await page.click('#pronunciation-repair-submit');
  await page.waitForFunction(() => document.getElementById('pronunciation-repair-dialog')?.getAttribute('aria-hidden') === 'true');
  if (fixtureState.pronunciationRequests[0]?.method !== 'POST') throw new Error('Pronunciation create was not submitted');

  await page.evaluate(() => document.getElementById('pronunciation-repair-btn').click());
  await page.waitForSelector('[data-pronunciation-edit="smoke-rule"]');
  await page.click('[data-pronunciation-edit="smoke-rule"]');
  await page.fill('#pronunciation-replacement', 'Doctor Quin');
  await page.click('#pronunciation-repair-submit');
  await page.waitForFunction(() => document.getElementById('pronunciation-repair-dialog')?.getAttribute('aria-hidden') === 'true');
  if (fixtureState.pronunciationRequests[1]?.method !== 'PUT' || fixtureState.pronunciationRequests[1]?.payload.replacement !== 'Doctor Quin') {
    throw new Error('Pronunciation edit was not submitted with the updated replacement');
  }

  await page.evaluate(() => document.getElementById('pronunciation-repair-btn').click());
  await page.waitForSelector('[data-pronunciation-rule-id="smoke-rule"]');
  await page.click('[data-pronunciation-rule-id="smoke-rule"]');
  await page.waitForFunction(() => document.getElementById('pronunciation-existing-rules')?.textContent.includes('No saved pronunciations'));
  if (fixtureState.pronunciationRequests[2]?.method !== 'DELETE') throw new Error('Pronunciation delete was not submitted');
}

async function verifyLibraryActions(page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/#/library`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#shelf-empty-hint:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#library-scope-button .xandrio-mark use')?.getBBox().width > 0);
  if (await page.locator('.xandrio-mark:visible').count() !== 1) {
    throw new Error('Expected one visible Xandrio mark on the phone library');
  }
  const libraryOrder = await page.locator('#library-panel').evaluate(panel => {
    const workspace = panel.querySelector('.library-workspace') || panel;
    const contextRail = workspace.querySelector('.library-context-rail');
    const primary = workspace.querySelector('.library-primary') || workspace;
    const workspaceChildren = [...workspace.children];
    const primaryChildren = [...primary.children];
    return {
      contextRail: workspaceChildren.indexOf(contextRail),
      primary: workspaceChildren.indexOf(primary),
      controls: primaryChildren.indexOf(primary.querySelector('.library-controls')),
      bookList: primaryChildren.indexOf(primary.querySelector('#library-list'))
    };
  });
  if (!(libraryOrder.contextRail < libraryOrder.primary &&
        libraryOrder.controls < libraryOrder.bookList)) {
    throw new Error(`Library context, controls, and book list are not in their intended DOM sequence: ${JSON.stringify(libraryOrder)}`);
  }
  if (await page.locator('[data-library-tab="shelf"]').textContent() !== 'My Shelf' ||
      await page.locator('[data-library-tab="downloaded"]').textContent() !== 'Downloaded' ||
      await page.locator('[data-library-tab="all"]').textContent() !== 'Shared Library') {
    throw new Error('Library scopes are not labeled My Shelf, Downloaded, and Shared Library');
  }
  if (await page.getAttribute('[data-library-tab="shelf"]', 'aria-selected') !== 'true' ||
      (await page.textContent('#library-scope-label')).trim() !== 'My Shelf') {
    throw new Error('A new account did not open on My Shelf');
  }
  // Phones choose the scope from the large-title menu: full labels, a check
  // on the active scope, keyboard navigation, Escape and focus return.
  const scopeLabels = await page.locator('#library-scope-menu [data-scope-option]').allTextContents();
  if (scopeLabels.map(label => label.trim()).join('|') !== 'My Shelf|Downloaded|Shared Library') {
    throw new Error(`Scope menu does not list the three full scope names: ${JSON.stringify(scopeLabels)}`);
  }
  await page.focus('#library-scope-button');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#library-scope-menu:not([hidden])');
  if (await page.getAttribute('#library-scope-button', 'aria-expanded') !== 'true' ||
      !await page.evaluate(() => document.activeElement?.getAttribute('aria-checked') === 'true' &&
        document.activeElement?.dataset.scopeOption === 'shelf')) {
    throw new Error('Scope menu does not open on the checked scope');
  }
  await page.keyboard.press('Escape');
  if (!await page.locator('#library-scope-menu').isHidden() ||
      !await page.evaluate(() => document.activeElement?.id === 'library-scope-button')) {
    throw new Error('Escape does not close the scope menu and return focus to the title');
  }
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#downloaded-empty-hint:not([hidden])');
  if (await page.getAttribute('[data-library-tab="downloaded"]', 'aria-selected') !== 'true' ||
      await page.getAttribute('[data-library-tab="downloaded"]', 'tabindex') !== '0' ||
      await page.getAttribute('#library-scope-menu [data-scope-option="downloaded"]', 'aria-checked') !== 'true' ||
      (await page.textContent('#library-scope-label')).trim() !== 'Downloaded' ||
      !await page.evaluate(() => document.activeElement?.id === 'library-scope-button')) {
    throw new Error('Downloaded scope does not support keyboard selection from the scope menu');
  }
  if (await page.evaluate(() => localStorage.getItem('xandrio_library_tab:user-smoke')) !== 'downloaded') {
    throw new Error('Downloaded scope preference was not saved for the signed-in account');
  }
  if (await page.isVisible('#downloaded-device-hint')) {
    throw new Error('Empty Downloaded scope shows the device-transfer paragraph before any download exists');
  }
  // A long one-word label gets the space before the decorative mark.
  await page.setViewportSize({ width: 320, height: 640 });
  const largeText = await page.addStyleTag({ content: 'html { font-size: 24px; }' });
  const scopeFits = await page.locator('#library-scope-button').evaluate(button =>
    button.scrollWidth <= button.clientWidth + 1 && !button.querySelector('.xandrio-mark').getClientRects().length
  );
  if (!scopeFits) throw new Error('Downloaded scope overflows the narrow phone header at large text sizes');
  await largeText.evaluate(style => style.remove());
  await page.setViewportSize({ width: 390, height: 844 });
  // "Shared Library" is never shortened: the large title fits a 390px phone.
  await page.click('[data-browse-shelf]');
  await page.waitForSelector('#shelf-empty-hint:not([hidden])');
  await page.click('[data-add-book-shelf]');
  await page.waitForSelector('#search-view.active');
  await page.goto(`${origin}/#/library`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#shelf-empty-hint:not([hidden])');
  await page.click('[data-browse-shared-library]');
  await page.waitForSelector('.book-item:not(.skeleton)');
  if (await page.getAttribute('[data-library-tab="all"]', 'aria-selected') !== 'true') {
    throw new Error('Empty-shelf action did not open Shared Library');
  }
  const titleBounds = await page.locator('#library-scope-button').evaluate(element => {
    const box = element.getBoundingClientRect();
    return { right: box.right, viewport: innerWidth, text: element.textContent.trim(), scroll: element.scrollWidth, client: element.clientWidth };
  });
  if (titleBounds.text !== 'Shared Library' || titleBounds.right > titleBounds.viewport || titleBounds.scroll > titleBounds.client + 1) {
    throw new Error(`Shared Library title is shortened or overflows a 390px viewport: ${JSON.stringify(titleBounds)}`);
  }
  if (await page.evaluate(() => localStorage.getItem('xandrio_library_tab:user-smoke')) !== 'all' ||
      await page.evaluate(() => localStorage.getItem('xandrio_library_tab')) !== null) {
    throw new Error('Library scope preference is not isolated to the signed-in account');
  }
  if (await page.locator('[data-offline-status] [data-download-book]').count() === 0) {
    throw new Error('Library card has no direct download action');
  }
  if (await page.locator('.shelf-toggle, .queue-toggle, .library-offline-badge').count() !== 0) {
    throw new Error('Library card still renders the old action-pill cluster');
  }
  const listStatus = await page.locator('[data-offline-status]').first().evaluate(element => {
    const bounds = element.querySelector('button, [role="img"]').getBoundingClientRect();
    return { width: bounds.width, height: bounds.height, label: element.querySelector('[aria-label]')?.getAttribute('aria-label') || '' };
  });
  if (listStatus.width < 44 || listStatus.height < 44 || !listStatus.label) {
    throw new Error(`Inline offline control is not a labeled 44px target: ${JSON.stringify(listStatus)}`);
  }
  const gridStatus = await page.locator('[data-offline-status]').first().evaluate(element => {
    const list = element.closest('.book-list');
    list.classList.add('grid-view');
    const bounds = element.getBoundingClientRect();
    const display = getComputedStyle(element).display;
    list.classList.remove('grid-view');
    return { display, width: bounds.width, height: bounds.height, text: element.textContent.trim() };
  });
  if (gridStatus.display === 'none' || gridStatus.width < 44 || gridStatus.height < 44 || !gridStatus.text.includes('Download')) {
    throw new Error(`Undownloaded grid card has no visible download action: ${JSON.stringify(gridStatus)}`);
  }
  // Phones: the row's press-and-hold (context menu) opens the book actions
  // sheet; the "More actions" button stays reachable for keyboards.
  const phoneTrigger = await page.locator('[data-book-menu-toggle]').first().evaluate(trigger => {
    const bounds = trigger.getBoundingClientRect();
    return { width: bounds.width, height: bounds.height, tabbable: trigger.tabIndex >= 0 && !trigger.disabled };
  });
  if (phoneTrigger.width < 44 || phoneTrigger.height < 44 || !phoneTrigger.tabbable) {
    throw new Error(`Phone row actions are not keyboard reachable: ${JSON.stringify(phoneTrigger)}`);
  }
  await page.locator('#library-list .book-item:not(.hidden) .book-card-open').first().dispatchEvent('contextmenu');
  await page.waitForSelector('#book-actions-sheet.active');
  await page.waitForSelector('#book-actions-list [data-download-book]', { state: 'visible' });
  for (const label of ['Download', 'Save to My Shelf', 'Add to Up Next', 'Share', 'Delete from library']) {
    if (!await page.getByRole('menuitem', { name: label, exact: true }).isVisible()) {
      throw new Error(`Book actions sheet is missing ${label}`);
    }
  }
  if (await page.getByRole('menuitem', { name: /mark as nonfiction|nonfiction tag/i }).count() !== 0) {
    throw new Error('Book actions still carry the admin nonfiction tag (it lives in Settings › Study guides)');
  }
  const originalViewport = page.viewportSize();
  for (const width of [390, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(async () => {
      const { getOfflineStorageScopeId } = await import('/js/api.js');
      const id = document.querySelector('[data-offline-status]').dataset.offlineStatus;
      const entry = { bookId: id, mode: 'full', state: 'preparing', chapters: 20,
        preparedChapters: 4, manifestVersion: 3, packageBitrateKbps: 48,
        // Three saved chapters of ten minutes each.
        chapterEntries: Array.from({ length: 20 }, (_, index) => index < 3 ? { size: 3_600_000 } : null) };
      localStorage.setItem(`xandrio_offline_books:${getOfflineStorageScopeId()}`, JSON.stringify({ [id]: entry }));
      document.dispatchEvent(new CustomEvent('xandrio:offlinechange'));
    });
    const status = page.locator('[data-offline-status]').first();
    const row = status.locator('xpath=ancestor::div[contains(@class, "book-item")][1]');
    const rowWords = width < 760
      ? await row.locator('.book-status').innerText()
      : await status.innerText();
    if (!/30m offline/.test(rowWords) ||
        await status.locator('[data-download-book]').count() !== 0 ||
        await status.locator('.offline-ring[style*="--pct:15"]').count() !== 1 ||
        !await page.getByRole('menuitem', { name: 'Cancel download', exact: true }).isVisible() ||
        await page.getByRole('menuitem', { name: 'Download', exact: true }).count() !== 0) {
      throw new Error(`Preparing download must show progress and an active Cancel action (${width}px: ${rowWords})`);
    }
    await page.screenshot({ path: `/tmp/xandrio-download-preparing-${width}.png` });
  }
  await page.evaluate(async () => {
    const { getOfflineStorageScopeId } = await import('/js/api.js');
    localStorage.removeItem(`xandrio_offline_books:${getOfflineStorageScopeId()}`);
    document.dispatchEvent(new CustomEvent('xandrio:offlinechange'));
  });
  await page.keyboard.press('Escape');
  await page.waitForSelector('#book-actions-sheet:not(.active)', { state: 'attached' });
  // Desktop: a persistently visible "More actions" button opens the row menu.
  await page.setViewportSize({ width: 1024, height: 900 });
  const overflowTrigger = await page.locator('[data-book-menu-toggle]').first().evaluate(trigger => {
    const styles = getComputedStyle(trigger);
    const bounds = trigger.getBoundingClientRect();
    return {
      visibility: styles.visibility,
      opacity: Number(styles.opacity),
      color: styles.color,
      width: bounds.width,
      height: bounds.height
    };
  });
  if (overflowTrigger.visibility !== 'visible' || overflowTrigger.opacity === 0 ||
      overflowTrigger.color === 'rgba(0, 0, 0, 0)' ||
      overflowTrigger.width < 44 || overflowTrigger.height < 44) {
    throw new Error(`Library overflow trigger is not persistently visible: ${JSON.stringify(overflowTrigger)}`);
  }
  await page.locator('[data-book-menu-toggle]').first().click();
  await page.waitForSelector('.book-overflow-menu:not([hidden]) [data-download-book]', { state: 'visible' });
  await page.keyboard.press('Escape');
  if (await page.locator('.book-overflow-menu:not([hidden])').count() !== 0) {
    throw new Error('Library overflow menu did not close with Escape');
  }
  await page.setViewportSize(originalViewport);
}

async function verifySearchWorkspace(page, fixtureState) {
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto(`${origin}/#/search`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#search-view.active');
  await page.waitForSelector('[data-search-source]', { state: 'attached' });
  if (await page.getAttribute('#search-filter-toggle', 'aria-expanded') !== 'false' ||
      !await page.locator('#search-filter-panel').evaluate(panel => panel.hidden)) {
    throw new Error('Search filters are not closed on initial page load');
  }
  await page.click('#search-filter-toggle');
  await page.waitForSelector('#search-filter-panel:not([hidden])');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('#search-view.active');
  await page.waitForSelector('[data-search-source]', { state: 'attached' });
  if (await page.getAttribute('#search-filter-toggle', 'aria-expanded') !== 'false' ||
      !await page.locator('#search-filter-panel').evaluate(panel => panel.hidden)) {
    throw new Error('Search filters remained open after a page refresh');
  }
  await page.click('#search-filter-toggle');
  await page.waitForSelector('#search-filter-panel:not([hidden])');
  const filterAlignment = await page.evaluate(() => {
    const languageLabel = document.querySelector('.search-language-filter > span')?.getBoundingClientRect();
    const sourceLabel = document.querySelector('.search-source-shelf-header')?.getBoundingClientRect();
    const languageControl = document.getElementById('language-filter')?.getBoundingClientRect();
    // Pills sit below their group's overline label, so the column alignment
    // guard measures the group cluster, not the first pill.
    const sourceControl = document.querySelector('.search-source-group')?.getBoundingClientRect();
    return {
      labelOffset: Math.abs((languageLabel?.top || 0) - (sourceLabel?.top || 0)),
      controlOffset: Math.abs((languageControl?.top || 0) - (sourceControl?.top || 0))
    };
  });
  if (filterAlignment.labelOffset > 1 || filterAlignment.controlOffset > 1) {
    throw new Error(`Language and source filters are not aligned: ${JSON.stringify(filterAlignment)}`);
  }
  await page.click('#search-filter-toggle');
  for (const width of [360, 390, 412, 480]) {
    await page.setViewportSize({ width, height: width === 412 ? 915 : 844 });
    await page.click('#search-filter-toggle');
    await page.waitForSelector('#search-filter-panel:not([hidden])');
    const sourcePillHeights = await page.locator('[data-search-source]').evaluateAll(buttons =>
      buttons.filter(button => !button.disabled).map(button => button.getBoundingClientRect().height)
    );
    if (sourcePillHeights.some(height => height < 44)) {
      throw new Error(`Search source pill is below the 44px touch target at ${width}px: ${sourcePillHeights.join(', ')}`);
    }
    const filterSheet = await page.locator('#search-filter-panel').evaluate(panel => {
      const bounds = panel.getBoundingClientRect();
      return {
        position: getComputedStyle(panel).position,
        left: Math.round(bounds.left),
        right: Math.round(bounds.right),
        bottom: Math.round(bounds.bottom),
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight
      };
    });
    if (filterSheet.position !== 'fixed' || filterSheet.left < 0 ||
        filterSheet.right > filterSheet.viewportWidth || filterSheet.bottom > filterSheet.viewportHeight) {
      throw new Error(`Mobile search filters are not a viewport-contained sheet at ${width}px: ${JSON.stringify(filterSheet)}`);
    }
    if (!await page.isVisible('#search-filter-scrim') || !await page.isVisible('#search-filter-close') ||
        !await page.isVisible('#search-filter-apply')) {
      throw new Error(`Mobile search filter sheet is missing its scrim or controls at ${width}px`);
    }
    await page.waitForFunction(() => document.activeElement?.id === 'search-filter-close');
    if (!await page.locator('body').evaluate(body => body.classList.contains('search-filters-open'))) {
      throw new Error(`Mobile search filter sheet did not lock background scrolling at ${width}px`);
    }
    await page.click('#search-filter-close');
    if (await page.getAttribute('#search-filter-toggle', 'aria-expanded') !== 'false') {
      throw new Error(`Mobile search filter sheet did not close at ${width}px`);
    }
    if (await page.evaluate(() => document.activeElement?.id) !== 'search-filter-toggle' ||
        await page.locator('body').evaluate(body => body.classList.contains('search-filters-open'))) {
      throw new Error(`Mobile search filter sheet did not restore focus and scrolling at ${width}px`);
    }
  }
  await page.setViewportSize({ width: 412, height: 915 });
  await page.fill('#search-input', 'smoke books');
  if (!await page.isVisible('#search-clear-btn')) throw new Error('Search clear action did not appear for a query');
  await page.click('#search-btn');
  await page.waitForSelector('.result-card:not(.skeleton-result)');

  const cardCount = await page.locator('.result-card:not(.skeleton-result)').count();
  if (cardCount !== 20) throw new Error(`Search progressive rendering showed ${cardCount} cards; expected the first 20-work batch`);
  const mobileCardGeometry = await page.locator('.result-card:not(.skeleton-result)').first().evaluate(card => {
    const cover = card.querySelector('.result-cover-shell').getBoundingClientRect();
    const copy = card.querySelector('.result-card-copy').getBoundingClientRect();
    const bounds = card.getBoundingClientRect();
    return {
      cardHeight: Math.round(bounds.height),
      coverWidth: Math.round(cover.width),
      coverHeight: Math.round(cover.height),
      copyStartsBesideCover: copy.left >= cover.right - 1
    };
  });
  if (mobileCardGeometry.cardHeight > 220 || mobileCardGeometry.coverWidth > 120 ||
      !mobileCardGeometry.copyStartsBesideCover) {
    throw new Error(`Mobile search results are not compact shelf rows: ${JSON.stringify(mobileCardGeometry)}`);
  }
  const mobilePageWidth = await page.evaluate(() => ({
    viewport: window.innerWidth,
    document: document.documentElement.scrollWidth
  }));
  if (mobilePageWidth.document > mobilePageWidth.viewport) {
    throw new Error(`Mobile search introduces horizontal scrolling: ${JSON.stringify(mobilePageWidth)}`);
  }
  await page.evaluate(() => window.scrollTo(0, 300));
  await page.waitForTimeout(50);
  const stickySearchGeometry = await page.locator('.search-workspace').evaluate(workspace => ({
    position: getComputedStyle(workspace).position,
    top: Math.round(workspace.getBoundingClientRect().top),
    viewportTop: Math.round(parseFloat(getComputedStyle(workspace).top) || 0)
  }));
  if (stickySearchGeometry.position !== 'sticky' ||
      Math.abs(stickySearchGeometry.top - stickySearchGeometry.viewportTop) > 1) {
    throw new Error(`Mobile search controls do not remain reachable while scanning results: ${JSON.stringify(stickySearchGeometry)}`);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  const resultColumnCount = await page.locator('.search-results-list').evaluate(element =>
    getComputedStyle(element).gridTemplateColumns.split(' ').filter(Boolean).length
  );
  if (resultColumnCount !== 1) throw new Error(`Mobile search results use ${resultColumnCount} columns instead of one`);
  if (await page.locator('.source-rights-badge, .search-source-rights').count() !== 0) {
    throw new Error('Search repeats rights-status tags even though the instance source checkbox is authoritative');
  }
  if (await page.textContent('#search-results-count') !== '26 works · 31 versions') {
    throw new Error(`Search work/version count is incorrect: ${await page.textContent('#search-results-count')}`);
  }
  const coverUrls = await page.locator('[data-result-cover]').evaluateAll(images => images.map(image => image.src));
  if (coverUrls.length !== 19 || coverUrls.some(src => new URL(src).origin !== origin)) {
    throw new Error(`Search rendered an untrusted or unexpected cover URL: ${coverUrls.join(', ')}`);
  }
  const hemingwayCoverKey = smokeCoverKey('search-hemingway');
  await page.waitForFunction(key => {
    const image = document.querySelector('article[data-work-id="work-hemingway"] [data-result-cover]');
    const imageUrl = image && new URL(image.currentSrc || image.src);
    return image && !image.hidden && imageUrl.searchParams.get('retry') === '1' && imageUrl.pathname.endsWith(key);
  }, hemingwayCoverKey, { timeout: 7000 });
  const hemingwayCoverRequests = fixtureState.searchCoverRequests
    .map(request => ({ ...request, parsedUrl: new URL(request.url) }))
    .filter(request => request.parsedUrl.pathname.endsWith(hemingwayCoverKey));
  if (hemingwayCoverRequests.length !== 2 ||
      hemingwayCoverRequests.some(request => request.parsedUrl.origin !== origin) ||
      hemingwayCoverRequests[0].parsedUrl.searchParams.has('retry') ||
      hemingwayCoverRequests[1].parsedUrl.searchParams.get('retry') !== '1' ||
      !hemingwayCoverRequests[1].parsedUrl.searchParams.has('cachebuster') ||
      hemingwayCoverRequests[1].requestedAt - hemingwayCoverRequests[0].requestedAt < 2800) {
    throw new Error(`Search-cover retry was not one delayed same-origin cache-busted retry: ${hemingwayCoverRequests.map(request => request.url).join(', ')}`);
  }
  if (await page.getAttribute('#search-filter-toggle', 'aria-expanded') !== 'false') {
    throw new Error('Mobile search filters did not collapse after results loaded');
  }
  if (!await page.isVisible('#search-sort-wrap')) throw new Error('Search sort control is not visible with results');

  const hemingwayCard = page.locator('article[data-work-id="work-hemingway"]');
  if (await hemingwayCard.locator('.result-card-title').textContent() !== 'Complete Works of Ernest Hemingway') {
    throw new Error('Resolved work did not use the clean Hemingway display title');
  }
  if (await hemingwayCard.locator('.format-badge, .source-badge').count() !== 0) {
    throw new Error('Search result cards still render colored format or provider badges');
  }
  if (await hemingwayCard.locator('.result-card-edition-meta').count() !== 1 ||
      !(await hemingwayCard.locator('.result-card-edition-meta').textContent()).includes('EPUB') ||
      !(await hemingwayCard.locator('.result-card-edition-meta').textContent()).includes('Z-Library')) {
    throw new Error('Search result cards do not render quiet format/source metadata');
  }
  if (await hemingwayCard.locator('.download-btn, .edition-add-btn').count() !== 0) {
    throw new Error('Search result cards still render separate Add buttons');
  }
  const hemingwayCoverAction = hemingwayCard.locator('.result-cover-action[data-work-add]');
  if (await hemingwayCoverAction.count() !== 1 ||
      await hemingwayCoverAction.evaluate(element => element.tagName) !== 'BUTTON') {
    throw new Error('Search result cover is not the semantic recommended-version action');
  }
  const coverActionLabel = await hemingwayCoverAction.getAttribute('aria-label');
  if (!coverActionLabel?.includes('Add Complete Works of Ernest Hemingway to library') ||
      !coverActionLabel.includes('recommended EPUB from Z-Library')) {
    throw new Error(`Search result cover action has an unclear accessible name: ${coverActionLabel}`);
  }
  const hemingwayVersions = hemingwayCard.locator('.edition-disclosure');
  if (await hemingwayVersions.locator('summary').textContent() !== '6 versions · 2 sources') {
    throw new Error(`Merged work summary is unclear: ${await hemingwayVersions.locator('summary').textContent()}`);
  }
  await hemingwayVersions.locator('summary').focus();
  await page.keyboard.press('Enter');
  if (await hemingwayVersions.locator('[data-edition-choice]').count() !== 6) {
    throw new Error('Version chooser did not expose every provider version');
  }
  if (await hemingwayVersions.locator('[data-edition-choice]').evaluateAll(elements =>
    elements.some(element => element.tagName !== 'BUTTON')
  )) {
    throw new Error('Version chooser rows are not semantic full-row buttons');
  }
  if (await hemingwayVersions.locator('.edition-list').getAttribute('aria-label') !== 'Available versions of Complete Works of Ernest Hemingway') {
    throw new Error('Version chooser does not expose an accurate accessible label');
  }
  if ((await hemingwayVersions.locator('.edition-option-copy strong').allTextContents()).includes('Edition')) {
    throw new Error('Version chooser still repeats the generic Edition label');
  }
  for (const selector of ['summary', '[data-edition-choice="1"]']) {
    const height = await hemingwayVersions.locator(selector).evaluate(element => element.getBoundingClientRect().height);
    if (height < 44) throw new Error(`Version chooser control is below the 44px touch target: ${selector} is ${height}px`);
  }
  if (await hemingwayCard.getAttribute('role')) {
    throw new Error('Search result card is incorrectly exposed as a nested interactive control');
  }

  await hemingwayCard.locator('[data-edition-choice="1"]').click();
  await page.waitForFunction(() => document.querySelector('#download-error .error-box'));
  if (fixtureState.downloadRequests[0]?.hash !== 'search-hemingway-alt') {
    throw new Error(`Version chooser did not add the chosen version: ${JSON.stringify(fixtureState.downloadRequests[0])}`);
  }
  if (fixtureState.downloadRequests[0]?.alternatives?.length !== 4 ||
      fixtureState.downloadRequests[0].alternatives[0].hash !== 'search-hemingway' ||
      fixtureState.downloadRequests[0].alternatives.some(item => item.hash === 'search-hemingway-abridged')) {
    throw new Error(`Automatic fallback crossed version compatibility groups: ${JSON.stringify(fixtureState.downloadRequests[0]?.alternatives)}`);
  }
  if (fixtureState.downloadRequests[0]?.publisher !== 'Delphi Classics' ||
      fixtureState.downloadRequests[0]?.language !== 'en' ||
      fixtureState.downloadRequests[0]?.openLibraryWorkKey !== '/works/hemingway') {
    throw new Error(`Selected version identity metadata was not submitted: ${JSON.stringify(fixtureState.downloadRequests[0])}`);
  }
  await page.waitForSelector('article[data-work-id="work-hemingway"]');
  if (await page.locator('#download-error .error-box').evaluate(error => document.activeElement !== error)) {
    throw new Error('Failed version import did not focus its announced error');
  }

  for (const activation of ['click', 'Enter', 'Space']) {
    const requestsBefore = fixtureState.downloadRequests.length;
    const coverAction = page.locator('article[data-work-id="work-hemingway"] .result-cover-action');
    if (activation === 'click') {
      await coverAction.click();
    } else {
      await coverAction.focus();
      await page.keyboard.press(activation);
    }
    await page.waitForSelector('.download-progress-panel');
    if (await page.locator('.download-progress-panel').evaluate(panel => document.activeElement !== panel)) {
      throw new Error(`Book import progress did not receive focus after cover ${activation}`);
    }
    if (activation === 'click') {
      await page.evaluate(() => { window.__smokeProgressPanel = document.querySelector('.download-progress-panel'); });
      await page.waitForTimeout(1050);
      if (!await page.evaluate(() => window.__smokeProgressPanel?.isConnected &&
          window.__smokeProgressPanel === document.querySelector('.download-progress-panel'))) {
        throw new Error('Book import progress panel was recreated during an elapsed-time update');
      }
      fixtureState.releaseRecommendedImport();
      fixtureState.releaseRecommendedImport = null;
    }
    await page.waitForFunction(() => document.querySelector('#download-error .error-box') === document.activeElement);
    if (fixtureState.downloadRequests.length !== requestsBefore + 1 ||
        fixtureState.downloadRequests.at(-1)?.hash !== 'search-hemingway') {
      throw new Error(`Cover ${activation} did not add exactly the recommended version: ${JSON.stringify(fixtureState.downloadRequests)}`);
    }
    if (await page.locator('#download-error .error-box').evaluate(error => document.activeElement !== error)) {
      throw new Error(`Failed cover ${activation} import did not focus its announced error`);
    }
  }

  // Scrolling the button into view triggers automatic pagination before
  // Playwright can click it. Exercise that path and the manual fallback separately.
  await page.locator('[data-search-load-more]').scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelectorAll('.result-card:not(.skeleton-result)').length === 26);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const miniPlayerClearance = await page.evaluate(() => {
    const miniPlayer = document.getElementById('mini-player');
    const lastResult = [...document.querySelectorAll('.result-card')].at(-1);
    if (!miniPlayer || getComputedStyle(miniPlayer).display === 'none' || !lastResult) return null;
    return {
      resultBottom: Math.round(lastResult.getBoundingClientRect().bottom),
      playerTop: Math.round(miniPlayer.getBoundingClientRect().top)
    };
  });
  if (miniPlayerClearance && miniPlayerClearance.resultBottom > miniPlayerClearance.playerTop) {
    throw new Error(`The mini-player obscures the last mobile search action: ${JSON.stringify(miniPlayerClearance)}`);
  }
  await page.evaluate(() => window.scrollTo(0, 0));

  // Sorting rebuilds the list. Emulate a browser without IntersectionObserver
  // for this one render so a real click must load the second batch.
  const observer = await page.evaluateHandle(() => window.IntersectionObserver);
  try {
    await page.evaluate(() => { delete window.IntersectionObserver; });
    await page.selectOption('#search-sort', 'title');
    if (await page.locator('.result-card:not(.skeleton-result)').count() !== 20) {
      throw new Error('Title sort did not reset search to the first batch');
    }
    await page.click('[data-search-load-more]');
    await page.waitForFunction(() => document.querySelectorAll('.result-card:not(.skeleton-result)').length === 26);
  } finally {
    await page.evaluate(original => { window.IntersectionObserver = original; }, observer);
    await observer.dispose();
  }
  if (await page.textContent('.result-card:first-child .result-card-title') !== 'Alpha Book') {
    throw new Error('Search title sort did not reorder the result grid');
  }
  await page.selectOption('#search-sort', 'source');
  const sourceSortedIds = await page.locator('.result-card').evaluateAll(cards => cards.map(card => card.dataset.workId));
  if (sourceSortedIds.indexOf('work-hemingway') > sourceSortedIds.indexOf('work-alpha') ||
      sourceSortedIds.indexOf('work-hemingway') > sourceSortedIds.indexOf('work-beta')) {
    throw new Error(`Source sorting ignored the merged work source set: ${sourceSortedIds.join(', ')}`);
  }

  await page.fill('#search-input', 'short smoke');
  await page.click('#search-btn');
  await page.waitForFunction(() => document.getElementById('search-results-count')?.textContent === '17 works · 22 versions');
  if (await page.locator('[data-search-load-more]').isVisible()) {
    throw new Error('Load-more control is exposed when every work fits in the first batch');
  }

  await page.fill('#search-input', 'smkoe books');
  await page.click('#search-btn');
  await page.waitForSelector('.search-correction');
  if (await page.textContent('.search-correction') !== 'Showing results for smoke books') {
    throw new Error(`Applied query correction was not disclosed: ${await page.textContent('.search-correction')}`);
  }

  await page.click('#search-clear-btn');
  if (await page.locator('.result-card').count() !== 0 || await page.inputValue('#search-input') !== '') {
    throw new Error('Search clear action did not reset the query and results');
  }
  if (await page.getAttribute('#search-filter-toggle', 'aria-expanded') !== 'false') {
    throw new Error('Clearing search unexpectedly opened the mobile filter sheet');
  }

  await page.fill('#search-input', 'source issue smoke');
  await page.click('#search-btn');
  await page.waitForFunction(() => document.getElementById('search-source-message')?.textContent.includes('Standard Ebooks:'));
  const standardSource = page.locator('[data-search-source="standardebooks"]');
  if (await standardSource.locator('.source-status-dot.is-issue').count() !== 1) {
    throw new Error('Unavailable source is not represented by a subtle source-status dot');
  }
  if ((await standardSource.innerText()).includes('unavailable right now')) {
    throw new Error('Verbose source errors are still expanding source pills');
  }
  const requestsBeforeApply = fixtureState.searchRequests.length;
  await page.click('#search-filter-toggle');
  await page.click('#search-filter-apply');
  await page.waitForSelector('.result-card:not(.skeleton-result)');
  if (fixtureState.searchRequests.length !== requestsBeforeApply + 1 ||
      fixtureState.searchRequests.at(-1)?.query !== 'source issue smoke') {
    throw new Error(`Applying mobile filters did not rerun the current query: ${JSON.stringify(fixtureState.searchRequests.at(-1))}`);
  }
  if (await page.getAttribute('#search-filter-toggle', 'aria-expanded') !== 'false') {
    throw new Error('Applying mobile filters did not close the filter sheet');
  }

  fixtureState.downloadMode = 'warning-success';
  await page.locator('.result-cover-action[data-work-add]').first().click();
  await page.waitForSelector('#player-view.active');
  if (await page.locator('.import-review-panel, [data-import-action="open-book"]').count() !== 0) {
    throw new Error('A successful warning-bearing import still requires a review action');
  }
  if (await page.textContent('#book-title') !== 'Smoke Book') {
    throw new Error('A successful warning-bearing import did not open the imported book');
  }
  fixtureState.downloadMode = 'failure';
}

async function verifyAtomicServiceWorkerUpgrade(page, fixture) {
  const oldCache = await page.evaluate(async () => {
    const source = await (await fetch('/sw.js', { cache: 'no-store' })).text();
    return source.match(/const CACHE_VERSION = '([^']+)'/)?.[1] || '';
  });
  if (!oldCache) throw new Error('Could not discover the current service-worker cache version');
  const brokenCache = `${oldCache}-broken-smoke`;
  const initialKeys = await page.evaluate(() => caches.keys());
  if (!initialKeys.includes(oldCache)) throw new Error(`Initial complete shell cache is missing: ${initialKeys.join(', ')}`);

  fixture.setBrokenUpgrade(brokenCache, '/js/ui/confirm.js');
  try {
    const result = await page.evaluate(async ({ oldCache, brokenCache }) => {
      const registration = await navigator.serviceWorker.ready;
      const found = new Promise(resolve => registration.addEventListener('updatefound', () => resolve(registration.installing), { once: true }));
      await registration.update().catch(() => {});
      const worker = registration.installing || await Promise.race([
        found,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Broken service-worker update was not discovered')), 5000))
      ]);
      if (worker.state !== 'redundant') {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Broken worker remained ${worker.state}`)), 8000);
          worker.addEventListener('statechange', () => {
            if (worker.state === 'redundant' || worker.state === 'activated') {
              clearTimeout(timer);
              resolve();
            }
          });
        });
      }
      const keys = await caches.keys();
      return {
        workerState: worker.state,
        oldCachePresent: keys.includes(oldCache),
        brokenCachePresent: keys.includes(brokenCache),
        controllerState: navigator.serviceWorker.controller?.state || null
      };
    }, { oldCache, brokenCache });
    if (result.workerState !== 'redundant' || !result.oldCachePresent || result.brokenCachePresent || result.controllerState !== 'activated') {
      throw new Error(`Broken shell upgrade was not atomic: ${JSON.stringify(result)}`);
    }
  } finally {
    fixture.restoreShell();
  }
}

async function verifyDownloadedPlaybackDuringWorkerHandoff(context, fixture) {
  const workerSource = await fs.readFile(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  const expectedWorkerVersion = workerSource.match(/const CACHE_VERSION = '([^']+)'/)?.[1] || '';
  if (!expectedWorkerVersion) throw new Error('Could not discover the expected service-worker version');
  const activeLegacyPage = await context.newPage();
  let handoffPage = null;
  try {
    await activeLegacyPage.goto(`${fixture.origin}/legacy-worker-bootstrap.html`, { waitUntil: 'domcontentloaded' });
    await activeLegacyPage.waitForFunction(() => document.documentElement.dataset.workerReady === '1');
    const legacyController = await activeLegacyPage.evaluate(() => navigator.serviceWorker.controller?.scriptURL || '');
    if (!legacyController.endsWith('/legacy-sw.js')) {
      throw new Error(`Could not establish the prior unversioned worker: ${legacyController}`);
    }

    // Keep a genuinely active old-controlled tab alive while a second idle page
    // performs the handoff. It must retain its controller, shell cache, URL and
    // its media source and readiness; activation itself is refused while this
    // tab exists. Headless Chromium may suspend the audio clock in background
    // tabs, so controller, URL, source and readiness are the stable invariants.
    await activeLegacyPage.goto(`${fixture.origin}/legacy-playing.html`, { waitUntil: 'domcontentloaded' });
    await activeLegacyPage.bringToFront();
    await activeLegacyPage.click('#play');
    const playbackStart = await activeLegacyPage.evaluate(async () => {
      const audio = document.getElementById('audio');
      try {
        await audio.play();
        await new Promise(resolve => setTimeout(resolve, 250));
        return {
          currentTime: audio.currentTime,
          paused: audio.paused,
          readyState: audio.readyState,
          networkState: audio.networkState,
          duration: audio.duration,
          error: audio.error?.message || ''
        };
      } catch (error) {
        return { error: error?.message || String(error) };
      }
    });
    if (playbackStart.paused !== false || playbackStart.readyState < 3 || playbackStart.error) {
      throw new Error(`Legacy playback did not start: ${JSON.stringify(playbackStart)}`);
    }
    const activeBefore = await activeLegacyPage.evaluate(() => ({
      currentTime: document.getElementById('audio').currentTime,
      paused: document.getElementById('audio').paused,
      readyState: document.getElementById('audio').readyState,
      source: document.getElementById('audio').currentSrc,
      controller: navigator.serviceWorker.controller?.scriptURL || ''
    }));

    fixture.resetStreamingPlaybackRequests();
    handoffPage = await context.newPage();
    await handoffPage.goto(`${fixture.origin}/#/player/smoke-offline`, { waitUntil: 'domcontentloaded' });
    await handoffPage.waitForSelector('#player-view.active');
    await handoffPage.waitForFunction(() =>
      window.xandrioPlaybackReport?.().events?.some(event => event.type === 'local-source-blocked')
    );
    const blocked = await handoffPage.evaluate(() => ({
      controller: navigator.serviceWorker.controller?.scriptURL || '',
      source: document.getElementById('audio-player')?.src || '',
      reliability: document.getElementById('playback-reliability')?.textContent || '',
      overlay: document.getElementById('audio-loading')?.textContent || '',
      overlayVisible: document.getElementById('audio-loading')?.style.display !== 'none',
      events: window.xandrioPlaybackReport?.().events?.slice(-5) || []
    }));
    if (
      !blocked.controller.endsWith('/legacy-sw.js')
      || blocked.source
      || !blocked.overlayVisible
      || !blocked.overlay.includes('Xandrio needs to finish updating')
    ) {
      throw new Error(`Busy-tab handoff did not block safely: ${JSON.stringify(blocked)}`);
    }
    if (fixture.streamingPlaybackRequests().length) {
      throw new Error(`Blocked downloaded chapter opened a server transport: ${fixture.streamingPlaybackRequests().join(', ')}`);
    }
    const activeAfter = await activeLegacyPage.evaluate(async () => ({
      currentTime: document.getElementById('audio').currentTime,
      paused: document.getElementById('audio').paused,
      readyState: document.getElementById('audio').readyState,
      source: document.getElementById('audio').currentSrc,
      controller: navigator.serviceWorker.controller?.scriptURL || '',
      controllerChanges: window.controllerChanges,
      path: window.location.pathname,
      oldShellCachePresent: await caches.has('xandrio-v120')
    }));
    if (
      activeAfter.controller !== activeBefore.controller
      || activeAfter.controllerChanges !== 0
      || activeAfter.path !== '/legacy-playing.html'
      || activeAfter.source !== activeBefore.source
      || activeAfter.readyState < 3
      || !activeAfter.oldShellCachePresent
    ) {
      throw new Error(`Active legacy tab was disrupted by worker handoff: ${JSON.stringify({ activeBefore, activeAfter })}`);
    }

    // Once the other client closes, this idle page can activate the fully
    // installed worker, reload once, and select the cached source before any
    // server transport is considered.
    await activeLegacyPage.close();
    await handoffPage.reload({ waitUntil: 'domcontentloaded' });
    await handoffPage.waitForSelector('#player-view.active');
    await handoffPage.waitForFunction(
      version => navigator.serviceWorker.controller?.scriptURL.includes(`/sw.js?v=${version}`),
      expectedWorkerVersion
    );
    await handoffPage.waitForFunction(() =>
      document.getElementById('audio-player')?.src.includes('/__xandrio_offline__/audio/default/sha256-')
    );
    const completed = await handoffPage.evaluate(() => ({
      controller: navigator.serviceWorker.controller?.scriptURL || '',
      source: document.getElementById('audio-player')?.src || '',
      reliability: document.getElementById('playback-reliability')?.textContent || '',
      backend: window.xandrioPlaybackReport?.().backend || ''
    }));
    if (fixture.streamingPlaybackRequests().length) {
      throw new Error(`Downloaded chapter opened server transports after safe handoff: ${fixture.streamingPlaybackRequests().join(', ')}`);
    }
    if (completed.backend !== 'single-file') {
      throw new Error(`Completed handoff did not select the local playback backend: ${JSON.stringify(completed)}`);
    }
    return handoffPage;
  } catch (error) {
    await activeLegacyPage.close().catch(() => {});
    await handoffPage?.close().catch(() => {});
    throw error;
  }
}

// This Playwright version tests the Promise itself for truthiness in
// waitForFunction. Poll the resolved value for browser APIs like IndexedDB.
async function waitForBrowserResult(page, check, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let timer;
    try {
      const ready = await Promise.race([
        page.evaluate(check),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Browser check stalled')), deadline - Date.now());
        })
      ]);
      if (ready) return;
    } finally {
      clearTimeout(timer);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Browser condition still false after ${timeoutMs}ms`);
}

async function verifyRealServiceWorkerOffline(browser) {
  const fixture = await startOfflineFixtureServer();
  const context = await browser.newContext({ serviceWorkers: 'allow' });
  // The block writer remains off by default until physical iOS certification.
  // This fixture opts in explicitly so CI exercises the new reader and writer.
  await context.addInitScript(() => {
    // The script also runs in the initial opaque about:blank document, where
    // Chromium denies localStorage. It runs again after origin navigation.
    try { localStorage.setItem('xandrio_offline_block_writer_v1', 'enabled'); } catch {}
  });
  const pageErrors = [];
  const offlineRequests = [];
  const browserLogs = [];
  const observedPages = new WeakSet();
  const trackPageErrors = observedPage => {
    if (observedPages.has(observedPage)) return;
    observedPages.add(observedPage);
    observedPage.on('pageerror', err => pageErrors.push(err.stack || err.message));
    observedPage.on('console', message => {
      if (['error', 'warning'].includes(message.type())) browserLogs.push(`${message.type()}: ${message.text()}`);
    });
    observedPage.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname.includes('/offline/') || url.pathname === '/api/book/smoke-offline') {
        offlineRequests.push(`${request.method()} ${url.pathname}`);
      }
    });
    observedPage.on('response', response => {
      const url = new URL(response.url());
      if (url.pathname.includes('/offline/') || url.pathname === '/api/book/smoke-offline') {
        offlineRequests.push(`${response.status()} ${url.pathname}`);
      }
    });
  };
  context.on('page', trackPageErrors);
  let page = await context.newPage();
  trackPageErrors(page);
  try {
    await page.goto(`${fixture.origin}/#/player/smoke-offline`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#player-view.active');
    await page.waitForFunction(() => document.getElementById('audio-loading')?.style.display === 'none');
    await page.waitForSelector('#operator-notice-dialog.active');
    await page.check('#operator-notice-ack');
    await page.click('#operator-notice-continue');
    await page.waitForSelector('#operator-notice-dialog', { state: 'hidden' });
    // A first install may finish after the app's bounded boot handoff. Without
    // clients.claim(), that is correctly active but cannot control the already
    // open page until navigation. Never wait indefinitely for a controllerchange
    // that cannot occur; wait for activation, then establish control by reload.
    await waitForBrowserResult(page,
      () => navigator.serviceWorker.getRegistration()
        .then(registration => registration?.active?.state === 'activated'),
      15000
    );
    // Make the fixture deterministic across fast local machines and slower CI:
    // navigate once after activation whether or not the app already did so.
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#player-view.active');
    await page.waitForFunction(
      () => Boolean(navigator.serviceWorker.controller),
      null,
      { timeout: 10000 }
    );
    await verifyAtomicServiceWorkerUpgrade(page, fixture);

    // Exercise the shared server package and block-backed device transfer from
    // one action. The preparation POST and verified Range transfer overlap.
    await page.goto(`${fixture.origin}/#/library`, { waitUntil: 'networkidle' });
    await page.click('[data-book-menu-toggle]');
    await page.waitForSelector('[data-download-book="smoke-offline"]', { state: 'visible' });
    if (!await page.getByRole('menuitem', { name: 'Download', exact: true }).isVisible()) {
      throw new Error('Ingested title does not offer offline setup');
    }
    await page.click('[data-download-book="smoke-offline"]');
    try {
      // Progress shows on the book itself; no sheet opens by itself.
      await page.waitForSelector('[data-offline-status="smoke-offline"] :is(.offline-btn--ring, .offline-btn--check):visible');
    } catch {
      const state = await page.evaluate(async () => ({
        writerFlag: localStorage.getItem('xandrio_offline_block_writer_v1'),
        online: navigator.onLine,
        pwaStorageAllowed: document.documentElement.dataset.pwaStorageAllowed || '',
        hash: location.hash,
        controller: navigator.serviceWorker.controller?.scriptURL || '',
        titles: await globalThis.XandrioOfflineStore?.createStore?.().listTitles('default').catch(error => ({ error: error?.message || String(error) })),
        queueHidden: document.getElementById('queue-status')?.hidden,
        sheetClass: document.getElementById('audio-activity-sheet')?.className || '',
        sheetHidden: document.getElementById('audio-activity-sheet')?.getAttribute('aria-hidden'),
        activity: document.getElementById('audio-activity-list')?.textContent?.trim() || '',
        toast: document.querySelector('.toast, [role="status"]')?.textContent?.trim() || ''
      }));
      throw new Error(`Device download did not show on its book: ${JSON.stringify(state)}; preparationRequested=${fixture.offlinePreparationRequested()}; requests=${offlineRequests.join(' | ')}; console=${browserLogs.join(' | ')}; pageErrors=${pageErrors.join(' | ')}`);
    }
    if (await page.locator('#audio-activity-sheet.active').count() !== 0) {
      throw new Error('Device download opened the Activity sheet by itself');
    }
    if (await page.evaluate(() => location.hash) !== '#/library') {
      throw new Error('Library download navigated away from the library');
    }
    try {
      await waitForBrowserResult(page, async () => {
        const store = XandrioOfflineStore.createStore();
        const entry = (await store.listTitles('default'))['smoke-offline'];
        return entry?.state === 'ready' &&
          entry?.storageBackend === 'idb' &&
          entry?.chapters === 1 &&
          entry?.chapterEntries?.length === 1;
      });
    } catch {
      const manifest = await page.evaluate(async () =>
        XandrioOfflineStore.createStore().listTitles('default')
      );
      throw new Error(`Device download did not finish: titles=${JSON.stringify(manifest)}; pageErrors=${pageErrors.join(' | ')}`);
    }
    if (!fixture.offlinePreparationRequested()) {
      throw new Error('Device download bypassed durable server-side audio preparation');
    }
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll('[data-book-id="smoke-offline"]'))
        .some(element => element.dataset.downloaded === '1')
    );
    await page.click('.app-sidebar [data-shell-scope=\"downloaded\"]');
    await page.waitForSelector('.book-item[data-book-id="smoke-offline"]:not(.hidden)');
    const downloadedStatus = page.locator('[data-offline-status="smoke-offline"]:visible');
    if (await downloadedStatus.count() !== 1 || !(await downloadedStatus.innerText()).includes('Downloaded')) {
      throw new Error('Completed download does not render its verified card status');
    }
    await page.click('[data-book-menu-toggle]');
    if (!await page.getByRole('menuitem', { name: 'Remove download', exact: true }).isVisible()) {
      throw new Error('Downloaded book menu does not offer Remove download');
    }
    await page.keyboard.press('Escape');
    const cachedBytes = await page.evaluate(async () => {
      const entry = (await XandrioOfflineStore.createStore().listTitles('default'))['smoke-offline'];
      const response = await fetch(entry.chapterEntries[0].localUrl);
      return response.ok ? (await response.arrayBuffer()).byteLength : 0;
    });
    if (cachedBytes !== fixture.audioBytes) {
      throw new Error(`Offline block reader served ${cachedBytes} audio bytes; expected ${fixture.audioBytes}`);
    }

    // Reproduce a real rollout: the verified download already exists, the
    // prior unversioned worker controls the page, and the newly deployed app
    // registers its version-pinned worker. Playback must wait for the safe
    // handoff and stay local; silently opening a server stream is the incident.
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration?.unregister();
    });
    await page.close();
    page = await verifyDownloadedPlaybackDuringWorkerHandoff(context, fixture);

    // Browser-level network loss is deliberate here: navigator.onLine and
    // media are native. Only the real public/sw.js can satisfy these requests.
    await context.setOffline(true);
    await page.waitForFunction(() => navigator.onLine === false);
    await page.evaluate(() => { location.hash = '#/library'; });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.getElementById('library-list')?.getAttribute('aria-busy') === 'false');
    // Exercise the exact URLs an offline client sees, including version queries.
    await page.waitForFunction(() => document.querySelector('.app-sidebar-brand use')?.getBBox().width > 0);
    if (await page.locator('.xandrio-mark:visible').count() !== 1) {
      throw new Error('Expected only the sidebar mark on the offline desktop library');
    }
    await page.evaluate(async () => {
      for (const rel of ['icon', 'apple-touch-icon']) {
        const image = new Image();
        image.src = document.querySelector(`link[rel="${rel}"]`).href;
        await image.decode();
      }
    });
    const offlineLibraryState = await page.locator('#library-list').evaluate(list => ({
      fallback: list.classList.contains('offline-library-fallback'),
      bookPresent: Boolean(list.querySelector('[data-book-id="smoke-offline"]')),
      bookVisible: !list.querySelector('[data-book-id="smoke-offline"]')?.classList.contains('hidden'),
      text: list.textContent.trim(),
      tab: document.querySelector('[data-library-tab][aria-selected="true"]')?.dataset.libraryTab || '',
      manifest: localStorage.getItem('xandrio_offline_books:default')
    }));
    if (!offlineLibraryState.fallback || !offlineLibraryState.bookPresent || !offlineLibraryState.bookVisible) {
      throw new Error(`Verified offline library did not replace the loading state after network loss: ${JSON.stringify(offlineLibraryState)}`);
    }
    await page.goto(`${fixture.origin}/#/player/smoke-offline`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#player-view.active');
    await page.waitForFunction(() => document.getElementById('audio-loading')?.style.display === 'none');
    await page.waitForFunction(() => !document.getElementById('offline-banner').hidden);
    await page.evaluate(() => {
      const select = document.getElementById('chapter-select');
      select.value = '0';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.waitForFunction(() => document.getElementById('audio-player')?.src.includes('/__xandrio_offline__/audio/default/sha256-'));
    await page.waitForFunction(() => document.getElementById('audio-loading')?.style.display === 'none');
    await page.click('#play-pause-btn');
    await page.waitForFunction(() => {
      const audio = document.getElementById('audio-player');
      return audio && !audio.paused && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
    });
    await page.evaluate(() => {
      const slider = document.getElementById('progress-slider');
      slider.value = '60';
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.waitForFunction(() => document.getElementById('audio-player')?.currentTime >= 1.5);

    const range = await page.evaluate(async () => {
      const response = await fetch(document.getElementById('audio-player').src, {
        headers: { Range: 'bytes=100-199' }
      });
      return {
        status: response.status,
        contentRange: response.headers.get('Content-Range'),
        contentLength: response.headers.get('Content-Length'),
        acceptRanges: response.headers.get('Accept-Ranges'),
        bytes: (await response.arrayBuffer()).byteLength
      };
    });
    const expectedRange = `bytes 100-199/${fixture.audioBytes}`;
    if (range.status !== 206 || range.contentRange !== expectedRange || range.contentLength !== '100' ||
        range.acceptRanges !== 'bytes' || range.bytes !== 100) {
      throw new Error(`Service-worker range regression: ${JSON.stringify(range)}, expected ${expectedRange}`);
    }

    const unsatisfied = await page.evaluate(async () => {
      const response = await fetch(document.getElementById('audio-player').src, {
        headers: { Range: 'bytes=999999-' }
      });
      return { status: response.status, contentRange: response.headers.get('Content-Range') };
    });
    if (unsatisfied.status !== 416 || unsatisfied.contentRange !== `bytes */${fixture.audioBytes}`) {
      throw new Error(`Service-worker unsatisfied range regression: ${JSON.stringify(unsatisfied)}`);
    }

    const malformed = await page.evaluate(async () => {
      const response = await fetch(document.getElementById('audio-player').src, {
        headers: { Range: 'bytes=broken' }
      });
      return {
        status: response.status,
        contentRange: response.headers.get('Content-Range'),
        acceptRanges: response.headers.get('Accept-Ranges')
      };
    });
    if (malformed.status !== 416 || malformed.contentRange !== `bytes */${fixture.audioBytes}` || malformed.acceptRanges !== 'bytes') {
      throw new Error(`Service-worker malformed range regression: ${JSON.stringify(malformed)}`);
    }

    const suffix = await page.evaluate(async () => {
      const response = await fetch(document.getElementById('audio-player').src, {
        headers: { Range: 'bytes=-64' }
      });
      return {
        status: response.status,
        contentLength: response.headers.get('Content-Length'),
        bytes: (await response.arrayBuffer()).byteLength
      };
    });
    if (suffix.status !== 206 || suffix.contentLength !== '64' || suffix.bytes !== 64) {
      throw new Error(`Service-worker suffix range regression: ${JSON.stringify(suffix)}`);
    }
    if (pageErrors.length) throw new Error(`Offline service-worker page errors:\n${pageErrors.join('\n')}`);
  } finally {
    await context.close();
    await fixture.close();
  }
}

async function withBrowserFixtures(browser, verify) {
  // newPage creates a separate browser context, including storage and routes.
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', err => {
    pageErrors.push(err.message);
    traceSmoke(`page error: ${err.stack || err.message}`);
  });
  try {
    const fixtureState = await installBrowserFixtures(page);
    traceSmoke('fixtures installed');
    await verify(page, fixtureState);
    if (pageErrors.length) throw new Error(`Browser page errors:\n${pageErrors.join('\n')}`);
  } finally {
    await page.close();
  }
}

async function verifyAppFlow(page, fixtureState) {
  await verifyLibraryLoadStates(page, fixtureState);
  traceSmoke('library load states verified');
  await verifyPlayback(page, fixtureState);
  traceSmoke('playback verified');
  await verifyInterruptedViewTransition(page);
  traceSmoke('interrupted view transition verified');
  await verifyToastOverPlayerSheet(page);
  traceSmoke('toast over a player sheet verified');
  await verifyStudyGuideAudio(page, fixtureState);
  traceSmoke('study-guide sources and audio verified');
  await verifyPronunciations(page, fixtureState);
  traceSmoke('pronunciations verified');
  await verifyLibraryActions(page);
  traceSmoke('library verified');
  await verifySearchWorkspace(page, fixtureState);
  traceSmoke('search verified');
}

async function main() {
  await assertReferencedPwaAssets();
  const smokeStateRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-browser-smoke-'));
  const server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port), HOST: '127.0.0.1',
      DATA_DIR: path.join(smokeStateRoot, 'data'),
      CACHE_DIR: path.join(smokeStateRoot, 'cache'),
      KOKORO_AUTO_START: 'false', CHATTERBOX_AUTO_START: 'false',
      XANDRIO_PREGENERATE_ON_IMPORT: 'false',
      XANDRIO_TOKEN: 'browser-smoke-token'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverOutput = '';
  server.stdout.on('data', chunk => { serverOutput += chunk; });
  server.stderr.on('data', chunk => { serverOutput += chunk; });

  let browser;
  try {
    await waitForHealth();
    browser = await chromium.launch({ headless: true });
    // Keep stateful interactions in order. Let independent checks finish
    // their own cleanup before closing the shared Chromium process.
    const results = await Promise.allSettled([
      withBrowserFixtures(browser, verifyAppFlow),
      withBrowserFixtures(browser, verifyBookOpeningIndicator)
        .then(() => traceSmoke('book opening indicator verified')),
      verifyRealServiceWorkerOffline(browser)
        .then(() => traceSmoke('service worker verified'))
    ]);
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new Error(failures.map(({ reason }) => reason.stack || reason).join('\n'));
    console.log('Browser smoke passed: library loading/error/offline states, playback/tier/pronunciation, study-guide source disclosure/TTS, library actions, search workspace, warning-bearing import auto-open, atomic shell upgrade failure, PWA icons, and real offline Range 206/416.');
  } catch (err) {
    if (serverOutput) process.stderr.write(`\nServer output:\n${serverOutput}\n`);
    throw err;
  } finally {
    await browser?.close().catch(() => {});
    server.kill('SIGTERM');
    await new Promise(resolve => {
      const timer = setTimeout(() => { server.kill('SIGKILL'); resolve(); }, 3000);
      server.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    await fs.rm(smokeStateRoot, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err.stack || err.message);
  process.exit(1);
});
