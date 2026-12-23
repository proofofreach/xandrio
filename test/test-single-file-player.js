const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error(`    ${error.message}`);
  }
}

// Minimal stand-in for an HTMLAudioElement: records listeners so a test can
// fire media events by hand and assert which loads they settle.
function fakeAudio() {
  const listeners = new Map();
  return {
    listeners,
    src: '',
    preload: '',
    volume: 1,
    playbackRate: 1,
    currentTime: 0,
    duration: 10,
    readyState: 4,
    networkState: 1,
    paused: true,
    ended: false,
    error: null,
    buffered: {
      length: 1,
      start() { return 0; },
      end() { return 10; }
    },
    loadCalls: 0,
    playCalls: 0,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    countFor(type) {
      return listeners.get(type)?.size || 0;
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) || [])]) fn({ type });
    },
    load() { this.loadCalls += 1; },
    pause() { this.paused = true; },
    async play() { this.playCalls += 1; this.paused = false; },
    removeAttribute() { this.src = ''; }
  };
}

(async () => {
  const lifecycleSource = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'lifecycle.js'),
    'utf8'
  );
  Function(lifecycleSource)();
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'single-file-chapter-player.js'),
    'utf8'
  );
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  const { SingleFileChapterPlayer } = await import(moduleUrl);

  function makePlayer(audio, extra = {}) {
    const ready = [];
    const player = new SingleFileChapterPlayer(audio, {
      onReady: () => ready.push(player.chapterIndex),
      loadTimeoutMs: 50,
      playTimeoutMs: 50,
      preparePlaybackRunway: false,
      ...extra
    });
    return { player, ready };
  }

  await test('continuous transports wait for the shared playback runway', async () => {
    for (const iosLike of [false, true]) {
      const audio = fakeAudio();
      audio.canPlayType = type => type === 'application/vnd.apple.mpegurl' ? 'maybe' : '';
      const requests = [];
      let statusPolls = 0;
      let generating = true;
      const { player } = makePlayer(audio, {
        isIOSLike: () => iosLike,
        getChapterCount: () => 4,
        getContinuousEndChapter: () => 3,
        resolveServedTier: async () => 'instant',
        preparePlaybackRunway: true,
        runwayPollIntervalMs: 1,
        fetch: async (url, options = {}) => {
          requests.push({ url, options });
          const polls = options.method === 'POST' ? 0 : ++statusPolls;
          const ready = options.method !== 'POST' && polls >= 2 && !generating;
          return {
            ok: true,
            status: ready ? 200 : 202,
            async json() {
              return {
                ready,
                status: ready ? 'ready' : 'generating',
                servedTier: 'instant',
                readyChunks: ready ? 8 : polls,
                totalChunks: 8
              };
            }
          };
        }
      });
      player.setSpeed(1.25);

      const load = player.loadChapter('book1', 2, { startOffsetSeconds: 45 });
      await new Promise(resolve => setTimeout(resolve, 1));
      assert.strictEqual(audio.src, '', 'media transport stays closed while runway is generating');
      generating = false;
      const deadline = Date.now() + 5000;
      while (!audio.src && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));

      const preparations = requests.filter(request => request.options.method === 'POST');
      assert.strictEqual(preparations.length, 1, 'the server owns the complete runway');
      assert.match(preparations[0].url, /\/api\/chunks\/book1\/2\/prepare-chapter-audio\?purpose=playback-runway/);
      assert.deepStrictEqual(JSON.parse(preparations[0].options.body), {
        purpose: 'playback-runway',
        playbackRate: 1.25,
        offsetSeconds: 45,
        endChapterIndex: 3
      });
      assert(
        requests.some(request => (
          request.url.includes('/chapter-audio-status')
          && request.url.includes('purpose=playback-runway')
          && request.url.includes('endChapter=3')
          && request.url.includes('playbackRate=1.25')
        )),
        'readiness is polled with the listener speed and without holding a media encoder open'
      );
      const mediaUrl = new URL(audio.src, 'https://xandrio.test');
      assert.strictEqual(
        mediaUrl.pathname,
        iosLike
          ? '/api/audio-hls/book1/2/index.m3u8'
          : '/api/audio-continuous/book1/2'
      );
      assert(mediaUrl.searchParams.get('session'));

      audio.emit('loadedmetadata');
      await load;
    }
  });

  await test('a primed runway answer replaces only an identical, ready preparation', async () => {
    const cases = [
      { name: 'same position', load: ['book1', 2, 45], own: 0 },
      { name: 'other offset', load: ['book1', 2, 46], own: 1 },
      { name: 'other chapter', load: ['book1', 3, 45], own: 1 },
      { name: 'other book', load: ['book2', 2, 45], own: 1 },
      { name: 'chapter limit', load: ['book1', 2, 45], endChapter: 2, own: 1 },
      { name: 'not ready yet', load: ['book1', 2, 45], primed: { ready: false, status: 'generating' }, own: 1 },
      { name: 'server error', load: ['book1', 2, 45], primedStatus: 503, own: 1 },
      { name: 'network failure', load: ['book1', 2, 45], primedThrows: true, own: 1 },
      { name: 'too old', load: ['book1', 2, 45], age: 10_001, own: 1 },
      { name: 'cancelled open', load: ['book1', 2, 45], abort: true, own: 1 }
    ];
    for (const item of cases) {
      const audio = fakeAudio();
      const posts = [];
      let clock = 1_000_000;
      const { player } = makePlayer(audio, {
        now: () => clock,
        getChapterCount: () => 5,
        getContinuousEndChapter: () => item.endChapter ?? null,
        preparePlaybackRunway: true,
        runwayPollIntervalMs: 1,
        fetch: async (url, options = {}) => {
          if (options.method !== 'POST') return { ok: true, status: 200, json: async () => ({ ready: true, status: 'ready', servedTier: 'instant' }) };
          posts.push(url);
          const primed = posts.length === 1;
          if (primed && item.primedThrows) throw new TypeError('network down');
          if (primed && options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          const status = primed && item.primedStatus ? item.primedStatus : 200;
          const body = primed && item.primed ? item.primed : { ready: true, status: 'ready', servedTier: 'instant', voiceId: 'v1' };
          return { ok: status < 400, status, json: async () => body };
        }
      });
      const controller = new AbortController();
      if (item.abort) controller.abort();
      player.primeRunway('book1', 2, 45, controller.signal);
      assert.strictEqual(audio.src, '', `${item.name}: priming never touches the media element`);
      clock += item.age || 0;
      const [bookId, chapterIndex, startOffsetSeconds] = item.load;
      const load = player.loadChapter(bookId, chapterIndex, { startOffsetSeconds });
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.strictEqual(posts.length, 1 + item.own, `${item.name}: ${item.own} further preparation`);
      const media = new URL(audio.src, 'https://xandrio.test');
      assert.ok(media.pathname.endsWith(`/${bookId}/${chapterIndex}`), `${item.name}: opens the requested chapter`);
      assert.strictEqual(media.searchParams.get('tier'), 'instant', `${item.name}: keeps the prepared tier`);
      audio.emit('loadedmetadata');
      await load;
      assert.strictEqual(player._primedRunway, null, `${item.name}: an answer is used at most once`);
    }
  });

  await test('a native HLS player opens the stream its primed runway named', async () => {
    for (const { iosLike, offset } of [{ iosLike: true, offset: 45 }, { iosLike: true, offset: 46 }, { iosLike: false, offset: 45 }]) {
      const audio = fakeAudio();
      audio.canPlayType = type => type === 'application/vnd.apple.mpegurl' ? 'maybe' : '';
      const bodies = [];
      const { player } = makePlayer(audio, {
        isIOSLike: () => iosLike,
        getChapterCount: () => 5,
        preparePlaybackRunway: true,
        fetch: async (_url, options = {}) => {
          if (options.method === 'POST') bodies.push(JSON.parse(options.body));
          return { ok: true, status: 200, json: async () => ({ ready: true, status: 'ready', servedTier: 'instant', voiceId: 'v1' }) };
        }
      });
      player.primeRunway('book1', 2, 45);
      const load = player.loadChapter('book1', 2, { startOffsetSeconds: offset });
      await new Promise(resolve => setTimeout(resolve, 5));
      const media = new URL(audio.src, 'https://xandrio.test');
      const { stream } = bodies[0];
      if (!iosLike) assert.strictEqual(stream, undefined, 'other transports have no encode to start');
      else {
        assert.strictEqual(media.searchParams.get('owner'), stream.owner);
        assert.strictEqual(media.searchParams.get('session') === stream.session, offset === 45,
          'only the exact position joins the named stream');
      }
      audio.emit('loadedmetadata');
      await load;
    }
  });

  await test('a warm start buffers the likely book, and only its exact load adopts the stream', async () => {
    const cases = [
      { name: 'exact, already buffered', load: ['book1', 2, 45], readyState: 3, warm: true },
      { name: 'exact, still loading', load: ['book1', 2, 45], readyState: 0, warm: true },
      { name: 'exact, stream failed before the tap', load: ['book1', 2, 45], readyState: 0, error: { code: 4 }, warm: false },
      { name: 'other position', load: ['book1', 2, 60], readyState: 3, warm: false },
      { name: 'other book', load: ['book2', 2, 45], readyState: 3, warm: false },
      { name: 'downloaded copy', load: ['book1', 2, 45], readyState: 3, standard: true, warm: false }
    ];
    for (const item of cases) {
      const audio = fakeAudio();
      audio.canPlayType = type => type === 'application/vnd.apple.mpegurl' ? 'maybe' : '';
      audio.removeAttribute = name => { if (name === 'src') audio.src = ''; };
      let loads = 0;
      let plays = 0;
      audio.load = () => { loads++; };
      audio.play = async () => { plays++; };
      const posts = [];
      const { player } = makePlayer(audio, {
        isIOSLike: () => true,
        getChapterCount: () => 5,
        preparePlaybackRunway: true,
        fetch: async (url, options = {}) => {
          if (options.method === 'POST') posts.push(JSON.parse(options.body));
          return { ok: true, status: 200, json: async () => ({ ready: true, status: 'ready', servedTier: 'instant', voiceId: 'v1' }) };
        }
      });
      assert.strictEqual(await player.warmStart('book1', 2, 45), true, item.name);
      const warmUrl = audio.src;
      const media = new URL(warmUrl, 'https://xandrio.test');
      assert.strictEqual(media.searchParams.get('session'), posts[0].stream.session, 'opens the encode it asked for');
      assert.strictEqual(media.searchParams.get('tier'), 'instant');
      assert.strictEqual(player.bookId, null, 'no book is open');
      assert.strictEqual(plays, 0, 'nothing plays');
      assert.strictEqual(loads, 1);
      player.primeRunway('book1', 2, 45);
      assert.strictEqual(posts.length, 1, 'opening the same position does not prepare it twice');

      audio.readyState = item.readyState;
      audio.error = item.error || null;
      player.preferStandardAudio = Boolean(item.standard);
      const [bookId, chapterIndex, startOffsetSeconds] = item.load;
      const load = player.loadChapter(bookId, chapterIndex, { startOffsetSeconds });
      await new Promise(resolve => setTimeout(resolve, 5));
      if (item.warm) {
        assert.strictEqual(audio.src, warmUrl, `${item.name}: keeps the buffered stream`);
        assert.strictEqual(loads, 1, `${item.name}: does not reload it`);
        assert.strictEqual(posts.length, 1, `${item.name}: no second preparation`);
      } else {
        assert.notStrictEqual(audio.src, warmUrl, `${item.name}: opens its own source`);
      }
      if (!(item.warm && item.readyState)) audio.emit('loadedmetadata');
      await load;
      assert.strictEqual(player._warm, null, item.name);
      assert.ok(player.ownsReadySource(bookId, chapterIndex), `${item.name}: is ready to play`);
      if (item.warm) {
        assert.strictEqual(player.playbackSessionId, posts[0].stream.session);
        assert.strictEqual(player.getCurrentTime(), 45, 'chapter time starts at the saved position');
      }
    }
  });

  await test('a warm stream that fails after the tap is reopened, and an ignored one is closed', async () => {
    const make = () => {
      const audio = fakeAudio();
      audio.removeAttribute = name => { if (name === 'src') audio.src = ''; };
      const sources = [];
      audio.load = () => { sources.push(audio.src); };
      const { player } = makePlayer(audio, {
        isIOSLike: () => false,
        getChapterCount: () => 5,
        preparePlaybackRunway: true,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ ready: true, status: 'ready' }) })
      });
      return { audio, sources, player };
    };
    const failing = make();
    failing.audio.readyState = 0;
    await failing.player.warmStart('book1', 2, 45);
    const load = failing.player.loadChapter('book1', 2, { startOffsetSeconds: 45 });
    await new Promise(resolve => setTimeout(resolve, 5));
    failing.audio.emit('error');
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepStrictEqual(failing.sources, [failing.sources[0], failing.sources[0]], 'the same stream is opened again');
    failing.audio.emit('loadedmetadata');
    await load;
    assert.strictEqual(failing.player.isContinuous, true);

    const ignored = make();
    await ignored.player.warmStart('book1', 2, 45, { keepMs: 5 });
    assert.notStrictEqual(ignored.audio.src, '');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.strictEqual(ignored.audio.src, '', 'an ignored guess stops using the network');

    const busy = make();
    const controller = new AbortController();
    const warming = busy.player.warmStart('book1', 2, 45, { signal: controller.signal });
    controller.abort();
    assert.strictEqual(await warming, false);
    assert.strictEqual(busy.audio.src, '', 'an abandoned guess never touches the element');
  });

  await test('runway polls briskly at first so fast engines are not held by the poll interval', async () => {
    const audio = fakeAudio();
    const pollTimes = [];
    const { player } = makePlayer(audio, {
      preparePlaybackRunway: true,
      runwayPollIntervalMs: 1000,
      fetch: async (url, options = {}) => {
        if (options.method !== 'POST') pollTimes.push(Date.now());
        const ready = pollTimes.length >= 2;
        return {
          ok: true,
          status: 200,
          async json() {
            return { ready, status: ready ? 'ready' : 'generating', readyChunks: ready ? 2 : 1, totalChunks: 4 };
          }
        };
      }
    });
    const startedAt = Date.now();
    // Only the runway timing matters here; the fake media never loads.
    const load = player.loadChapter('book1', 0, { startOffsetSeconds: 0 }).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 700));
    assert(pollTimes.length >= 2, 'at least two status polls within the first second');
    assert(pollTimes[1] - startedAt < 700, `second poll after ${pollTimes[1] - startedAt} ms`);
    await load;
  });

  await test('a failed runway stops preparation instead of polling forever', async () => {
    const audio = fakeAudio();
    const errors = [];
    const { player } = makePlayer(audio, {
      preparePlaybackRunway: true,
      onError: error => errors.push(error),
      fetch: async () => ({
        ok: true,
        status: 202,
        async json() {
          return { ready: false, status: 'error', errorChunks: 1, totalChunks: 8 };
        }
      })
    });

    await assert.rejects(
      player.loadChapter('book1', 0),
      /Narration generation failed while preparing playback runway/
    );
    assert.strictEqual(audio.src, '');
    assert.strictEqual(errors.length, 1);
  });

  await test('an automatic runway tier pins the media transport when the tier probe fails', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, {
      preparePlaybackRunway: true,
      resolveServedTier: async () => { throw new Error('tier probe unavailable'); },
      fetch: async () => ({
        ok: true,
        status: 200,
        async json() {
          return {
            ready: true,
            status: 'ready',
            servedTier: 'premium',
            readyChunks: 8,
            totalChunks: 8
          };
        }
      })
    });

    const load = player.loadChapter('book1', 0);
    await new Promise(resolve => setTimeout(resolve, 1));
    const mediaUrl = new URL(audio.src, 'https://xandrio.test');
    assert.strictEqual(mediaUrl.searchParams.get('tier'), 'premium');
    audio.emit('loadedmetadata');
    await load;
  });

  await test('a superseded load rejects promptly and never fires onReady', async () => {
    const audio = fakeAudio();
    const { player, ready } = makePlayer(audio);

    const first = player.loadChapter('book1', 0);
    const second = player.loadChapter('book1', 1);
    const firstCancelled = assert.rejects(first, error => error?.cancelled === true);
    audio.emit('loadedmetadata');
    await Promise.all([firstCancelled, second]);

    assert.deepStrictEqual(ready, [1], 'only the current chapter reports ready');
  });

  await test('loads one continuous book stream first and falls back on the same media element', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio);

    const load = player.loadChapter('book 1', 2);
    assert.match(audio.src, /^\/api\/audio-continuous\/book%201\/2\?session=/);

    audio.error = { message: 'stream unavailable' };
    audio.emit('error');
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(audio.src, '/api/audio/book%201/2');
    audio.error = null;
    audio.emit('loadedmetadata');
    await load;
  });

  await test('downloaded playback uses the account-scoped offline media URL', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, {
      preferStandardAudio: true,
      resolveOfflineAudioUrl: (bookId, chapterIndex) =>
        `/api/audio/${bookId}/${chapterIndex}?xandrio-offline-scope=account_a`
    });

    const load = player.loadChapter('book1', 2);
    assert.strictEqual(
      audio.src,
      '/api/audio/book1/2?xandrio-offline-scope=account_a'
    );
    audio.emit('loadedmetadata');
    await load;
  });

  await test('play refuses an in-flight load until the new source is ready', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio);
    const load = player.loadChapter('book1', 1);
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(player.isPreparingSource(), true, 'a load in flight is preparing');
    assert.strictEqual(
      player.ownsReadySource('book1', 1),
      false,
      'the requested chapter is not playable before media is ready'
    );
    await assert.rejects(
      player.play(),
      error => error?.code === 'SOURCE_NOT_READY',
      'play() must not start the previous source during a chapter load'
    );
    assert.strictEqual(audio.playCalls, 0);

    audio.emit('loadedmetadata');
    await load;
    assert.strictEqual(player.isPreparingSource(), false);
    assert.strictEqual(player.ownsReadySource('book1', 1), true);
    assert.strictEqual(player.ownsReadySource('book1', 0), false);

    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    assert.strictEqual(audio.playCalls, 1);
  });

  await test('a ready continuous source still owns later chapters in its range', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, { getChapterCount: () => 4 });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    assert.strictEqual(player.ownsReadySource('book1', 0), true);
    assert.strictEqual(player.ownsReadySource('book1', 2), true);
    assert.strictEqual(player.ownsReadySource('other', 0), false);
  });

  await test('continuous first listening needs only the original play call', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio);
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;

    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 45;
    audio.emit('timeupdate');
    await play;
    audio.currentTime = 90;
    audio.emit('timeupdate');

    assert.match(audio.src, /^\/api\/audio-continuous\/book1\/0\?session=/);
    assert.strictEqual(audio.playCalls, 1);
    assert.deepStrictEqual(
      { backend: player.getPosition().backend, isPlaying: player.getPosition().isPlaying },
      { backend: 'audio-stream', isPlaying: true }
    );
  });

  await test('streamed WAV uses chapter timing and preserves the resolved tier', async () => {
    const audio = fakeAudio();
    audio.duration = Infinity;
    audio.currentTime = 30;
    const { player } = makePlayer(audio, {
      getEstimatedDuration: (_bookId, chapterIndex) => chapterIndex === 2 ? 120 : 0,
      resolveServedTier: async () => 'instant'
    });
    const load = player.loadChapter('book1', 2);
    await new Promise(resolve => setImmediate(resolve));
    audio.emit('loadedmetadata');
    await load;

    assert.strictEqual(player.getTotalTime(), 120);
    assert.strictEqual(player.getProgressPercent(), 25);
    assert.strictEqual(player.servedTier, 'instant');
    assert.strictEqual(player.getPosition().totalEstimatedTime, 30);
    assert.match(audio.src, /^\/api\/audio-continuous\/book1\/2\?tier=instant&session=/);
  });

  await test('iOS-like native HLS is selected without an open-ended MP3 probe', async () => {
    const audio = fakeAudio();
    audio.canPlayType = type => type === 'application/vnd.apple.mpegurl' ? 'maybe' : '';
    const { player } = makePlayer(audio, { isIOSLike: () => true });
    const load = player.loadChapter('book1', 0);
    assert.match(audio.src, /^\/api\/audio-hls\/book1\/0\/index\.m3u8\?session=/);
    const hlsUrl = new URL(audio.src, 'https://xandrio.test');
    assert.match(hlsUrl.searchParams.get('owner'), /^[A-Za-z0-9_-]{8,64}$/);
    audio.emit('loadedmetadata');
    await load;
    assert.strictEqual(player.isContinuous, true);
  });

  await test('a failed HLS stream is rebuilt under a new session id even at the same position', async () => {
    // The server answers 410 to a failed ready playlist's URL instead of
    // re-encoding it from its original offset. Recovery at an unchanged
    // position must therefore not reuse that URL's session id.
    for (const failure of ['error', 'stall']) {
      const audio = fakeAudio();
      audio.canPlayType = type => type === 'application/vnd.apple.mpegurl' ? 'maybe' : '';
      audio.buffered = { length: 1, start: () => 0, end: () => 10 };
      let clockMs = 0;
      const errors = [];
      const { player } = makePlayer(audio, {
        isIOSLike: () => true,
        now: () => clockMs,
        stallTimeoutMs: 20000,
        onError: error => errors.push(error)
      });
      const session = () => new URL(audio.src, 'https://xandrio.test').searchParams.get('session');
      const load = player.loadChapter('book1', 0);
      audio.emit('loadedmetadata');
      await load;
      const failed = session();
      audio.paused = false;
      audio.emit('playing');
      if (failure === 'error') {
        audio.emit('error');
      } else {
        player._checkForStall();
        for (let elapsed = 0; elapsed < 20000; elapsed += 2000) {
          clockMs += 2000;
          player._checkForStall();
        }
      }
      assert.strictEqual(errors.length, 1, `${failure} is reported once`);
      const reload = player.loadChapter('book1', 0);
      audio.emit('loadedmetadata');
      await reload;
      assert.notStrictEqual(session(), failed, `${failure} recovery must not reuse the failed session`);
    }
  });

  await test('a refused MP3 reconnect is recovered at the listener position, not as the end of the stream', async () => {
    // The server answers 410 to a `Range: bytes=N-` reconnect it cannot
    // resume. Chromium fails the load and the element raises a media error;
    // the engine must report it with the listener's position so the app
    // reloads there, and must not report a chapter end.
    const audio = fakeAudio();
    const errors = [];
    const ends = [];
    const { player } = makePlayer(audio, {
      onError: error => errors.push(error),
      onChapterEnd: event => ends.push(event)
    });
    const params = () => new URL(audio.src, 'https://xandrio.test').searchParams;
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    assert.strictEqual(player.isContinuous, true);
    const firstSession = params().get('session');
    audio.paused = false;
    audio.emit('playing');
    audio.currentTime = 42;
    audio.emit('timeupdate');

    audio.error = { code: 2, message: 'MEDIA_ELEMENT_ERROR: network error' };
    audio.emit('error');
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].chapterIndex, 0);
    assert.strictEqual(errors[0].chapterTime, 42);
    assert.deepStrictEqual(ends, []);

    audio.error = null;
    const reload = player.loadChapter('book1', 0, { startOffsetSeconds: errors[0].chapterTime });
    assert.strictEqual(params().get('offsetSeconds'), '42', 'the reload starts at the listener position');
    assert.notStrictEqual(params().get('session'), firstSession, 'the reload is a new stream, not the refused one');
    audio.emit('loadedmetadata');
    await reload;
  });

  await test('iOS without native HLS skips open-ended MP3 and loads finite chapter audio', async () => {
    const audio = fakeAudio();
    audio.canPlayType = () => '';
    const { player } = makePlayer(audio, { isIOSLike: () => true });
    const load = player.loadChapter('book1', 0);

    assert.strictEqual(audio.src, '/api/audio-ios/book1/0');
    audio.emit('loadedmetadata');
    await load;
    assert.strictEqual(player.isContinuous, false);
  });

  await test('playback session identity uses secure random bytes when randomUUID is unavailable', () => {
    const values = Array.from({ length: 16 }, (_value, index) => index);
    const { player } = makePlayer(fakeAudio(), {
      cryptoProvider: {
        getRandomValues(bytes) {
          bytes.set(values);
          return bytes;
        }
      }
    });
    assert.strictEqual(
      player._newPlaybackSessionId(),
      '00010203-0405-4607-8809-0a0b0c0d0e0f'
    );
  });

  await test('native HLS falls back directly to finite chapter audio', async () => {
    const audio = fakeAudio();
    audio.canPlayType = type => type === 'application/vnd.apple.mpegurl' ? 'maybe' : '';
    const { player } = makePlayer(audio, { isIOSLike: () => true });
    const load = player.loadChapter('book1', 0);
    audio.error = { message: 'HLS unavailable' };
    audio.emit('error');
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(audio.src, '/api/audio-ios/book1/0');
    audio.error = null;
    audio.emit('loadedmetadata');
    await load;
    assert.strictEqual(player.isContinuous, false);
  });

  await test('end-of-chapter transport limits reload with a stable HLS owner', async () => {
    const audio = fakeAudio();
    audio.canPlayType = type => type === 'application/vnd.apple.mpegurl' ? 'maybe' : '';
    const { player } = makePlayer(audio, {
      isIOSLike: () => true,
      getChapterCount: () => 4,
      getEstimatedDuration: () => 60
    });
    const load = player.loadChapter('book1', 1);
    audio.emit('loadedmetadata');
    await load;
    const initial = new URL(audio.src, 'https://xandrio.test');
    audio.paused = false;
    player._isPlaying = true;

    const arm = player.setContinuousEndChapter(1);
    await new Promise(resolve => setImmediate(resolve));
    const armed = new URL(audio.src, 'https://xandrio.test');
    assert.strictEqual(armed.searchParams.get('endChapter'), '1');
    assert.strictEqual(armed.searchParams.get('owner'), initial.searchParams.get('owner'));
    audio.emit('loadedmetadata');
    await arm;

    const cancel = player.setContinuousEndChapter(null);
    await new Promise(resolve => setImmediate(resolve));
    const cancelled = new URL(audio.src, 'https://xandrio.test');
    assert.strictEqual(cancelled.searchParams.has('endChapter'), false);
    assert.strictEqual(cancelled.searchParams.get('owner'), initial.searchParams.get('owner'));
    audio.emit('loadedmetadata');
    await cancel;
    assert.strictEqual(audio.playCalls, 2, 'arming and cancellation both preserve active playback');
  });

  await test('a nonseekable progressive stream reconnects at a server-side offset', async () => {
    const audio = fakeAudio();
    audio.seekable = { length: 0, start() { return 0; }, end() { return 0; } };
    const { player } = makePlayer(audio, {
      getEstimatedDuration: () => 60
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    const originalSource = audio.src;

    const seek = player.seek(18);
    await new Promise(resolve => setImmediate(resolve));
    assert.notStrictEqual(audio.src, originalSource);
    assert.match(audio.src, /offsetSeconds=18/);
    audio.currentTime = 0;
    audio.emit('loadedmetadata');
    await seek;
    assert.strictEqual(player.getCurrentTime(), 18);
  });

  await test('a false-positive seekable range cannot strand a restored stream outside its buffer', async () => {
    const audio = fakeAudio();
    audio.seekable = {
      length: 1,
      start() { return 0; },
      end() { return Infinity; }
    };
    audio.buffered = {
      length: 0,
      start() { return 0; },
      end() { return 0; }
    };
    const { player } = makePlayer(audio, {
      getEstimatedDuration: () => 60
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    const originalSource = audio.src;

    const seek = player.seek(18);
    await new Promise(resolve => setImmediate(resolve));

    assert.notStrictEqual(
      audio.src,
      originalSource,
      'an unbuffered target must reopen the transport instead of trusting seekable'
    );
    assert.match(audio.src, /offsetSeconds=18/);
    audio.currentTime = 0;
    audio.emit('loadedmetadata');
    await seek;
    assert.strictEqual(player.getCurrentTime(), 18);
  });

  await test('timeline pauses polling when complete and backs off incomplete maps until play', async () => {
    const audio = fakeAudio();
    let tick;
    let clears = 0;
    let calls = 0;
    let durations = [6, null];
    const clock = { setInterval(fn) { tick = fn; return 1; }, clearInterval() { clears++; } };
    const { player } = makePlayer(audio, {
      clock, getChapterCount: () => 2,
      fetch: async () => { calls++; return { ok: true, json: async () => ({
        startChapterIndex: 0, durations, complete: true
      }) }; }
    });
    player.bookId = 'book1'; player.chapterIndex = 0; player.startChapterIndex = 0;
    player.playbackSessionId = 'session'; player.isContinuous = true;
    player._attach(); player._startTimelinePolling();
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 14; i++) tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(calls, 1);
    durations = [6, 8];
    audio.paused = false; audio.emit('play');
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(calls, 2);
    assert.strictEqual(clears, 1);
    tick(); audio.emit('play');
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(calls, 2);
    player.dispose();
  });

  await test('prewarm uses wall-clock time at the playback speed', async () => {
    const audio = fakeAudio();
    audio.duration = 300; audio.currentTime = 160; audio.playbackRate = 3;
    const { player } = makePlayer(audio, {
      getChapterCount: () => 2, resolveNextChapterUrl: async () => 'next', fetch: async () => ({})
    });
    player.chapterIndex = 0; player._isPlaying = true;
    const warmed = [];
    player._prewarmChapter = async index => { warmed.push(index); };
    player._maybePrewarmNextChapter();
    assert.deepStrictEqual(warmed, []);
    audio.currentTime = 165;
    player._maybePrewarmNextChapter();
    assert.deepStrictEqual(warmed, [1]);
    player.dispose();
  });

  await test('timeline polling replaces estimates with decoded chapter durations', async () => {
    const audio = fakeAudio();
    const fetchCalls = [];
    const { player } = makePlayer(audio, {
      getChapterCount: () => 2,
      getEstimatedDuration: () => 10,
      fetch: async url => {
        fetchCalls.push(url);
        return {
          ok: true,
          async json() {
            return {
              startChapterIndex: 0,
              durations: [6, 8]
            };
          }
        };
      }
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    await new Promise(resolve => setImmediate(resolve));
    audio.currentTime = 6.5;
    audio.emit('timeupdate');
    assert.strictEqual(player.chapterIndex, 1);
    assert.strictEqual(player.getCurrentTime(), 0.5);
    assert.strictEqual(fetchCalls.length >= 1, true);
    player.dispose();
  });

  await test('timeline polling applies the server-clamped seek offset', async () => {
    const audio = fakeAudio();
    audio.buffered = {
      length: 0,
      start() { return 0; },
      end() { return 0; }
    };
    let fetchCalls = 0;
    const { player } = makePlayer(audio, {
      getChapterCount: () => 1,
      getEstimatedDuration: () => 60,
      fetch: async () => {
        fetchCalls += 1;
        return {
          ok: true,
          async json() {
            return {
              startChapterIndex: 0,
              startOffsetSeconds: fetchCalls === 1 ? 0 : 30,
              durations: [40]
            };
          }
        };
      }
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    await new Promise(resolve => setImmediate(resolve));

    const seek = player.seek(50);
    await new Promise(resolve => setImmediate(resolve));
    audio.currentTime = 0;
    audio.emit('loadedmetadata');
    await seek;
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(player.streamStartOffset, 30);
    assert.strictEqual(player.getCurrentTime(), 30);
    assert.strictEqual(player.requestedStartOffset, 40);
    assert.strictEqual(
      player.openedAtOffset(0, 40),
      true,
      'the immutable requested offset survives a mapped timeline update'
    );
    player.dispose();
  });

  await test('maps continuous stream time across chapters without replacing src', async () => {
    const audio = fakeAudio();
    audio.duration = Infinity;
    const transitions = [];
    const durations = [10, 20, 30];
    const { player } = makePlayer(audio, {
      getChapterCount: () => durations.length,
      getEstimatedDuration: (_bookId, chapterIndex) => durations[chapterIndex],
      onChapterTransition: detail => transitions.push(detail)
    });
    const load = player.loadChapter('book1', 1);
    audio.emit('loadedmetadata');
    await load;
    durations.forEach((duration, index) => player._timelineDurations.set(index, duration));
    const source = audio.src;
    const loadCalls = audio.loadCalls;

    audio.currentTime = 21;
    audio.emit('timeupdate');

    assert.strictEqual(audio.src, source);
    assert.strictEqual(audio.loadCalls, loadCalls);
    assert.strictEqual(player.chapterIndex, 2);
    assert.strictEqual(player.getCurrentTime(), 1);
    assert.strictEqual(player.getTotalTime(), 30);
    assert.deepStrictEqual(transitions, [{
      previousChapterIndex: 1,
      chapterIndex: 2,
      chapterTime: 1,
      streamTime: 21
    }]);
  });

  await test('skips zero-duration structural chapters in the continuous time map', async () => {
    const audio = fakeAudio();
    audio.duration = Infinity;
    const transitions = [];
    const durations = [10, 0, 20];
    const { player } = makePlayer(audio, {
      getChapterCount: () => durations.length,
      getEstimatedDuration: (_bookId, chapterIndex) => durations[chapterIndex],
      onChapterTransition: detail => transitions.push(detail)
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    durations.forEach((duration, index) => player._timelineDurations.set(index, duration));

    audio.currentTime = 11;
    audio.emit('timeupdate');

    assert.strictEqual(player.chapterIndex, 2);
    assert.strictEqual(player.getCurrentTime(), 1);
    assert.strictEqual(transitions.at(-1).chapterIndex, 2);
  });

  await test('treats premature continuous EOF as recoverable instead of finishing the book', async () => {
    const audio = fakeAudio();
    audio.duration = Infinity;
    const errors = [];
    let chapterEnds = 0;
    const durations = [10, 20, 30];
    const { player } = makePlayer(audio, {
      getChapterCount: () => durations.length,
      getEstimatedDuration: (_bookId, chapterIndex) => durations[chapterIndex],
      onChapterEnd: () => { chapterEnds += 1; },
      onError: error => errors.push(error)
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    durations.forEach((duration, index) => player._timelineDurations.set(index, duration));

    audio.currentTime = 15;
    audio.ended = true;
    audio.emit('ended');

    assert.strictEqual(player.chapterIndex, 1);
    assert.strictEqual(chapterEnds, 0);
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].code, 'CONTINUOUS_STREAM_EOF');
    assert.strictEqual(errors[0].recoverable, true);
  });

  await test('continuous EOF finishes at the end of the final chapter', async () => {
    const audio = fakeAudio();
    audio.duration = Infinity;
    const errors = [];
    let chapterEnds = 0;
    const durations = [10, 20, 30];
    const { player } = makePlayer(audio, {
      getChapterCount: () => durations.length,
      getEstimatedDuration: (_bookId, chapterIndex) => durations[chapterIndex],
      onChapterEnd: () => { chapterEnds += 1; },
      onError: error => errors.push(error)
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    durations.forEach((duration, index) => player._timelineDurations.set(index, duration));

    audio.currentTime = 60;
    audio.ended = true;
    audio.emit('ended');

    assert.strictEqual(player.chapterIndex, 2);
    assert.strictEqual(chapterEnds, 1);
    assert.deepStrictEqual(errors, []);
  });

  await test('server EOF at an explicit chapter limit is intentional and never recoverable', async () => {
    const audio = fakeAudio();
    audio.duration = Infinity;
    const errors = [];
    const chapterEnds = [];
    const { player } = makePlayer(audio, {
      getChapterCount: () => 3,
      getEstimatedDuration: () => 20,
      getContinuousEndChapter: () => 1,
      onChapterEnd: detail => chapterEnds.push(detail),
      onError: error => errors.push(error)
    });
    const load = player.loadChapter('book1', 1);
    assert.match(audio.src, /[?&]endChapter=1(?:&|$)/);
    audio.emit('loadedmetadata');
    await load;

    audio.currentTime = 20;
    audio.ended = true;
    audio.emit('ended');

    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(chapterEnds, [{
      reason: 'continuous-limit',
      endChapterIndex: 1
    }]);
    assert.strictEqual(
      player.ownsReadySource('book1', 1),
      false,
      'an ended chapter-limit stream is not a ready source'
    );
    await assert.rejects(
      player.play(),
      error => error?.code === 'SOURCE_NOT_READY'
    );
  });

  await test('offline playback keeps the per-chapter standard audio source', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, {
      isIOSLike: () => true
    });
    player.preferStandardAudio = true;

    const load = player.loadChapter('book1', 2);
    audio.emit('loadedmetadata');
    await load;

    assert.strictEqual(audio.src, '/api/audio/book1/2');
    assert.strictEqual(player.isContinuous, false);
  });

  // A locked phone suspends the page and its service worker the moment audio
  // stops, so a per-chapter source that is only fetched after `ended` never
  // loads: the boundary becomes a permanent pause with a dead lock screen.
  // These cover the pre-warm that keeps the handoff off the network.
  async function playDownloadedChapter(player, audio, options = {}) {
    const load = player.loadChapter('book1', options.chapterIndex ?? 0);
    audio.emit('loadedmetadata');
    await load;
    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    // Let the pre-warm fetch and its blob read settle.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
  }

  function downloadedPlayer(audio, extra = {}) {
    const fetched = [];
    const advances = [];
    const chapterEnds = [];
    const { player } = makePlayer(audio, {
      preferStandardAudio: true,
      getChapterCount: () => 3,
      resolveOfflineAudioUrl: (bookId, chapterIndex) => `/offline/${bookId}/${chapterIndex}`,
      resolveNextChapterUrl: async (bookId, chapterIndex) => `/offline/${bookId}/${chapterIndex}`,
      fetch: async url => {
        fetched.push(url);
        return { ok: true, status: 200, async blob() { return new Blob(['audio']); } };
      },
      onChapterAdvance: detail => advances.push(detail),
      onChapterEnd: detail => chapterEnds.push(detail ?? null),
      ...extra
    });
    return { player, fetched, advances, chapterEnds };
  }

  await test('a downloaded next chapter takes over the element inside the ended event', async () => {
    const audio = fakeAudio();
    const { player, fetched, advances, chapterEnds } = downloadedPlayer(audio);
    await playDownloadedChapter(player, audio);

    assert.deepStrictEqual(fetched, ['/offline/book1/1']);
    const playCallsBeforeBoundary = audio.playCalls;

    audio.currentTime = 10;
    audio.ended = true;
    audio.emit('ended');

    // Asserted before any await: the swap and the play() call both have to
    // happen in the media event's own task, with no load and no network.
    assert.match(audio.src, /^blob:/);
    assert.strictEqual(audio.playCalls, playCallsBeforeBoundary + 1);
    assert.strictEqual(player.chapterIndex, 1);
    assert.deepStrictEqual(advances, [{
      previousChapterIndex: 0,
      chapterIndex: 1,
      chapterTime: 0
    }]);
    assert.deepStrictEqual(chapterEnds, []);
    player.dispose();
  });

  // Production 2026-10-18: a section divider followed chapter 11 and its
  // audio request returned 500 three times. Sections without narration are
  // never pre-warmed or advanced into.
  await test('the boundary pre-warm skips a section without narration', async () => {
    const audio = fakeAudio();
    const { player, fetched, advances } = downloadedPlayer(audio, {
      getChapterCount: () => 4,
      isChapterPlayable: (_bookId, chapterIndex) => chapterIndex !== 1
    });
    await playDownloadedChapter(player, audio);
    assert.deepStrictEqual(fetched, ['/offline/book1/2'], 'only the next narrated chapter is fetched');

    audio.currentTime = 10;
    audio.ended = true;
    audio.emit('ended');
    assert.strictEqual(player.chapterIndex, 2);
    assert.deepStrictEqual(advances, [{ previousChapterIndex: 0, chapterIndex: 2, chapterTime: 0 }]);
    player.dispose();
  });

  await test('an unplayable runway result is a typed terminal error without retries', async () => {
    const audio = fakeAudio();
    const requests = [];
    const errors = [];
    const { player } = makePlayer(audio, {
      getChapterCount: () => 3,
      preparePlaybackRunway: true,
      runwayPollIntervalMs: 1,
      onError: error => errors.push(error),
      fetch: async (url, options = {}) => {
        requests.push({ url, method: options.method || 'GET' });
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ready: false,
              status: 'unplayable',
              code: 'CHAPTER_UNSPEAKABLE',
              retryable: false,
              nextPlayableChapterIndex: 2
            };
          }
        };
      }
    });
    await assert.rejects(player.loadChapter('book1', 1), error => (
      error.unplayable === true
      && error.code === 'CHAPTER_UNSPEAKABLE'
      && error.chapterIndex === 1
      && error.nextPlayableChapterIndex === 2
    ));
    assert.strictEqual(requests.length, 1, 'the terminal result is not retried or polled');
    assert.strictEqual(audio.src, '', 'no media request is made for the section');
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].unplayable, true);
    player.dispose();
  });

  await test('a typed 422 from an older route is also terminal', async () => {
    const audio = fakeAudio();
    let requests = 0;
    const { player } = makePlayer(audio, {
      getChapterCount: () => 3,
      preparePlaybackRunway: true,
      runwayPollIntervalMs: 1,
      fetch: async () => {
        requests += 1;
        return {
          ok: false,
          status: 422,
          headers: { get: () => null },
          async json() { return { error: 'Chapter has no narration', code: 'CHAPTER_UNSPEAKABLE', retryable: false }; }
        };
      }
    });
    await assert.rejects(player.loadChapter('book1', 1), error => error.unplayable === true);
    assert.strictEqual(requests, 1);
    player.dispose();
  });

  await test('continuous time maps past a section without narration even before the server reports it', async () => {
    const audio = fakeAudio();
    audio.duration = Infinity;
    const transitions = [];
    const { player } = makePlayer(audio, {
      getChapterCount: () => 3,
      getEstimatedDuration: () => 10,
      isChapterPlayable: (_bookId, chapterIndex) => chapterIndex !== 1,
      onChapterTransition: detail => transitions.push(detail)
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    player._timelineDurations.set(0, 10);
    audio.currentTime = 12;
    audio.emit('timeupdate');
    assert.strictEqual(player.chapterIndex, 2);
    assert.strictEqual(player.getCurrentTime(), 2);
    assert.deepStrictEqual(transitions.map(item => item.chapterIndex), [2]);
    player.dispose();
  });

  await test('a chapter with no local successor still ends the ordinary way', async () => {
    const audio = fakeAudio();
    const { player, fetched, advances, chapterEnds } = downloadedPlayer(audio, {
      resolveNextChapterUrl: async () => null
    });
    await playDownloadedChapter(player, audio);

    assert.deepStrictEqual(fetched, []);
    audio.ended = true;
    audio.emit('ended');

    assert.strictEqual(player.chapterIndex, 0);
    assert.deepStrictEqual(advances, []);
    assert.strictEqual(chapterEnds.length, 1);
  });

  await test('a chapter that cannot be pre-warmed is looked up once, not every timeupdate', async () => {
    const audio = fakeAudio();
    const lookups = [];
    const { player, fetched } = downloadedPlayer(audio, {
      resolveNextChapterUrl: async (_bookId, chapterIndex) => {
        lookups.push(chapterIndex);
        return null;
      }
    });
    await playDownloadedChapter(player, audio);
    for (let tick = 0; tick < 5; tick++) {
      audio.currentTime += 1;
      audio.emit('timeupdate');
      await new Promise(resolve => setImmediate(resolve));
    }

    assert.deepStrictEqual(lookups, [1]);
    assert.deepStrictEqual(fetched, []);
  });

  await test('a failed pre-warm is not retried for the rest of the chapter', async () => {
    const audio = fakeAudio();
    const attempts = [];
    const { player } = downloadedPlayer(audio, {
      fetch: async url => {
        attempts.push(url);
        return { ok: false, status: 503 };
      }
    });
    await playDownloadedChapter(player, audio);
    for (let tick = 0; tick < 5; tick++) {
      audio.currentTime += 1;
      audio.emit('timeupdate');
      await new Promise(resolve => setImmediate(resolve));
    }

    assert.deepStrictEqual(attempts, ['/offline/book1/1']);
  });

  // A streamed session normally rides one continuous transport, which never
  // changes source at a chapter end. When it has fallen back to finite chapter
  // audio it has the same boundary to cross as a download, over the network.
  await test('a streamed chapter fallback pre-warms its own next chapter source', async () => {
    const audio = fakeAudio();
    audio.canPlayType = () => '';
    const fetched = [];
    const advances = [];
    const { player } = makePlayer(audio, {
      isIOSLike: () => true,
      getChapterCount: () => 3,
      resolveServedTier: async () => 'premium',
      resolveNextChapterUrl: async () => null,
      fetch: async url => {
        fetched.push(url);
        return { ok: true, status: 200, async blob() { return new Blob(['audio']); } };
      },
      onChapterAdvance: detail => advances.push(detail)
    });

    const load = player.loadChapter('book1', 0);
    await new Promise(resolve => setImmediate(resolve));
    audio.emit('loadedmetadata');
    await load;
    assert.strictEqual(player.isContinuous, false, 'iOS without HLS uses finite chapter audio');

    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    assert.deepStrictEqual(fetched, ['/api/audio-ios/book1/1?tier=premium']);

    audio.ended = true;
    audio.emit('ended');
    assert.match(audio.src, /^blob:/);
    assert.strictEqual(advances.length, 1);
    player.dispose();
  });

  await test('a download never pre-warms a streamed chapter behind the listener\'s back', async () => {
    const audio = fakeAudio();
    const fetched = [];
    const { player } = downloadedPlayer(audio, {
      resolveNextChapterUrl: async () => null,
      fetch: async url => {
        fetched.push(url);
        return { ok: true, status: 200, async blob() { return new Blob(['audio']); } };
      }
    });
    await playDownloadedChapter(player, audio);

    assert.deepStrictEqual(fetched, []);
  });

  await test('a boundary reached mid-download completes the pre-warm and then advances', async () => {
    const audio = fakeAudio();
    audio.canPlayType = () => '';
    let aborted = false;
    let finishFetch;
    const advances = [];
    const chapterEnds = [];
    const { player } = makePlayer(audio, {
      isIOSLike: () => true,
      getChapterCount: () => 3,
      resolveNextChapterUrl: async () => null,
      fetch: (_url, options = {}) => new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
        finishFetch = () => resolve({
          ok: true,
          status: 200,
          async blob() { return new Blob(['audio']); }
        });
      }),
      onChapterAdvance: detail => advances.push(detail),
      onChapterEnd: detail => chapterEnds.push(detail ?? null)
    });

    const load = player.loadChapter('book1', 0);
    await new Promise(resolve => setImmediate(resolve));
    audio.emit('loadedmetadata');
    await load;
    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    await new Promise(resolve => setImmediate(resolve));

    audio.ended = true;
    audio.emit('ended');
    assert.strictEqual(aborted, false);
    assert.strictEqual(player.chapterIndex, 0);
    assert.strictEqual(player._isPlaying, true);
    assert.strictEqual(audio.autoplay, true);
    assert.deepStrictEqual(advances, []);
    assert.deepStrictEqual(chapterEnds, []);

    finishFetch();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(aborted, false);
    assert.match(audio.src, /^blob:/);
    assert.strictEqual(player.chapterIndex, 1);
    assert.deepStrictEqual(advances, [{
      previousChapterIndex: 0,
      chapterIndex: 1,
      chapterTime: 0
    }]);
    assert.deepStrictEqual(chapterEnds, []);
    player.dispose();
  });

  await test('a late pre-warm keeps autoplay when play is rejected without a gesture', async () => {
    const audio = fakeAudio();
    audio.canPlayType = () => '';
    let finishFetch;
    const advances = [];
    const playbackChanges = [];
    const { player } = makePlayer(audio, {
      isIOSLike: () => true,
      getChapterCount: () => 3,
      resolveNextChapterUrl: async () => null,
      fetch: (_url, options = {}) => new Promise(resolve => {
        finishFetch = () => resolve({
          ok: true,
          status: 200,
          async blob() { return new Blob(['audio']); }
        });
      }),
      onChapterAdvance: detail => advances.push(detail),
      onPlaybackChange: (playing, detail) => playbackChanges.push([playing, detail?.reason])
    });

    const load = player.loadChapter('book1', 0);
    await new Promise(resolve => setImmediate(resolve));
    audio.emit('loadedmetadata');
    await load;
    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    await new Promise(resolve => setImmediate(resolve));

    audio.play = async () => {
      audio.playCalls += 1;
      const error = new Error('not allowed');
      error.name = 'NotAllowedError';
      throw error;
    };
    audio.ended = true;
    audio.emit('ended');
    finishFetch();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    assert.match(audio.src, /^blob:/);
    assert.strictEqual(player.chapterIndex, 1);
    assert.strictEqual(audio.autoplay, true);
    assert.strictEqual(player._isPlaying, true);
    assert.strictEqual(advances.length, 1);
    assert.deepStrictEqual(
      playbackChanges.filter(change => change[1] === 'chapter-advance'),
      []
    );
    player.dispose();
  });

  await test('a source-change pause keeps autoplay so native fallback can continue', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio);
    audio.autoplay = true;
    player.pause('source-change');
    assert.strictEqual(audio.autoplay, true);
    player.pause();
    assert.strictEqual(audio.autoplay, false);
    player.dispose();
  });

  await test('a stale pre-warm cannot cancel a newer same-chapter handoff', async () => {
    const audio = fakeAudio();
    let resolveFirstLookup;
    let lookups = 0;
    let finishFetch;
    const advances = [];
    const { player } = makePlayer(audio, {
      preferStandardAudio: true,
      getChapterCount: () => 3,
      resolveOfflineAudioUrl: (bookId, chapterIndex) => `/offline/${bookId}/${chapterIndex}`,
      resolveNextChapterUrl: () => {
        lookups += 1;
        if (lookups === 1) {
          return new Promise(resolve => {
            resolveFirstLookup = () => resolve('/offline/book1/1');
          });
        }
        return Promise.resolve('/offline/book1/1');
      },
      fetch: (_url, options = {}) => new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
        finishFetch = () => resolve({
          ok: true,
          status: 200,
          async blob() { return new Blob(['audio']); }
        });
      }),
      onChapterAdvance: detail => advances.push(detail)
    });

    let load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    let play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(lookups, 1);

    load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    audio.currentTime = 0;
    play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(lookups, 2);

    audio.ended = true;
    audio.emit('ended');
    assert.strictEqual(player.chapterIndex, 0);

    resolveFirstLookup();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(player.chapterIndex, 0);

    finishFetch();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(player.chapterIndex, 1);
    assert.strictEqual(advances.length, 1);
    player.dispose();
  });

  await test('Play during a boundary wait does not restart the finished chapter', async () => {
    const audio = fakeAudio();
    audio.canPlayType = () => '';
    let finishFetch;
    const { player } = makePlayer(audio, {
      isIOSLike: () => true,
      getChapterCount: () => 3,
      resolveNextChapterUrl: async () => null,
      fetch: (_url, options = {}) => new Promise(resolve => {
        finishFetch = () => resolve({
          ok: true,
          status: 200,
          async blob() { return new Blob(['audio']); }
        });
      })
    });

    const load = player.loadChapter('book1', 0);
    await new Promise(resolve => setImmediate(resolve));
    audio.emit('loadedmetadata');
    await load;
    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    await new Promise(resolve => setImmediate(resolve));

    audio.ended = true;
    audio.paused = true;
    audio.emit('ended');
    const playCallsAtBoundary = audio.playCalls;
    await player.play();
    assert.strictEqual(audio.playCalls, playCallsAtBoundary);
    assert.strictEqual(player.chapterIndex, 0);

    finishFetch();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(player.chapterIndex, 1);
    player.dispose();
  });

  await test('a hung boundary pre-warm gives up and ends the ordinary way', async () => {
    const audio = fakeAudio();
    const chapterEnds = [];
    const { player } = makePlayer(audio, {
      preferStandardAudio: true,
      getChapterCount: () => 3,
      resolveOfflineAudioUrl: (bookId, chapterIndex) => `/offline/${bookId}/${chapterIndex}`,
      resolveNextChapterUrl: async (bookId, chapterIndex) => `/offline/${bookId}/${chapterIndex}`,
      fetch: () => new Promise(() => {}),
      boundaryPrewarmTimeoutMs: 20,
      onChapterEnd: detail => chapterEnds.push(detail ?? null)
    });

    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    await new Promise(resolve => setImmediate(resolve));

    audio.ended = true;
    audio.emit('ended');
    assert.strictEqual(chapterEnds.length, 0);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.strictEqual(player.chapterIndex, 0);
    assert.strictEqual(chapterEnds.length, 1);
    player.dispose();
  });

  await test('a deferred chapter start that never plays reports a recoverable failure', async () => {
    const audio = fakeAudio();
    audio.canPlayType = () => '';
    let finishFetch;
    const errors = [];
    const { player } = makePlayer(audio, {
      isIOSLike: () => true,
      getChapterCount: () => 3,
      resolveNextChapterUrl: async () => null,
      chapterAdvancePlayWatchdogMs: 20,
      fetch: () => new Promise(resolve => {
        finishFetch = () => resolve({
          ok: true,
          status: 200,
          async blob() { return new Blob(['audio']); }
        });
      }),
      onError: error => errors.push(error)
    });

    const load = player.loadChapter('book1', 0);
    await new Promise(resolve => setImmediate(resolve));
    audio.emit('loadedmetadata');
    await load;
    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    await new Promise(resolve => setImmediate(resolve));

    audio.play = async () => {
      audio.playCalls += 1;
      const error = new Error('not allowed');
      error.name = 'NotAllowedError';
      throw error;
    };
    audio.ended = true;
    audio.emit('ended');
    finishFetch();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(player.chapterIndex, 1);
    assert.strictEqual(audio.autoplay, true);

    await new Promise(resolve => setTimeout(resolve, 50));
    assert.strictEqual(errors[0]?.code, 'CHAPTER_ADVANCE_NOT_ALLOWED');
    assert.strictEqual(audio.autoplay, false);
    assert.strictEqual(player._isPlaying, false);
    player.dispose();
  });

  await test('a boundary reached mid-download that then fails still ends the ordinary way', async () => {
    const audio = fakeAudio();
    audio.canPlayType = () => '';
    let finishFetch;
    const advances = [];
    const chapterEnds = [];
    const { player } = makePlayer(audio, {
      isIOSLike: () => true,
      getChapterCount: () => 3,
      resolveNextChapterUrl: async () => null,
      fetch: (_url, options = {}) => new Promise((resolve, reject) => {
        finishFetch = () => reject(Object.assign(new Error('unavailable'), { name: 'TypeError' }));
      }),
      onChapterAdvance: detail => advances.push(detail),
      onChapterEnd: detail => chapterEnds.push(detail ?? null)
    });

    const load = player.loadChapter('book1', 0);
    await new Promise(resolve => setImmediate(resolve));
    audio.emit('loadedmetadata');
    await load;
    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    await new Promise(resolve => setImmediate(resolve));

    audio.ended = true;
    audio.emit('ended');
    assert.strictEqual(player.chapterIndex, 0);
    assert.deepStrictEqual(chapterEnds, []);

    finishFetch();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(player.chapterIndex, 0);
    assert.deepStrictEqual(advances, []);
    assert.strictEqual(chapterEnds.length, 1);
    player.dispose();
  });

  await test('a sleep timer armed after pre-warm starts still stops at the boundary', async () => {
    const audio = fakeAudio();
    let stopAtCurrentChapter = false;
    let aborted = false;
    const { player, advances, chapterEnds } = downloadedPlayer(audio, {
      getContinuousEndChapter: () => (stopAtCurrentChapter ? 0 : null),
      fetch: (_url, options = {}) => new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      })
    });

    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    await new Promise(resolve => setImmediate(resolve));
    stopAtCurrentChapter = true;

    audio.ended = true;
    audio.emit('ended');
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(aborted, true);
    assert.deepStrictEqual(advances, []);
    assert.strictEqual(chapterEnds.length, 1);
    player.dispose();
  });

  await test('a sleep timer that stops at this chapter neither pre-warms nor advances', async () => {
    const audio = fakeAudio();
    const { player, fetched, advances, chapterEnds } = downloadedPlayer(audio, {
      getContinuousEndChapter: () => 0
    });
    await playDownloadedChapter(player, audio);

    assert.deepStrictEqual(fetched, []);
    audio.ended = true;
    audio.emit('ended');

    assert.deepStrictEqual(advances, []);
    assert.strictEqual(chapterEnds.length, 1);
  });

  await test('a sleep timer armed mid-chapter still stops at the boundary', async () => {
    const audio = fakeAudio();
    let stopAtCurrentChapter = false;
    const { player, advances, chapterEnds } = downloadedPlayer(audio, {
      getContinuousEndChapter: () => (stopAtCurrentChapter ? 0 : null)
    });
    await playDownloadedChapter(player, audio);
    stopAtCurrentChapter = true;

    audio.ended = true;
    audio.emit('ended');

    assert.deepStrictEqual(advances, []);
    assert.strictEqual(chapterEnds.length, 1);
  });

  await test('a chapter further away than the lead is not pre-warmed yet', async () => {
    const audio = fakeAudio();
    audio.duration = 600;
    const { player, fetched } = downloadedPlayer(audio, { prewarmLeadSeconds: 45 });
    await playDownloadedChapter(player, audio);
    assert.deepStrictEqual(fetched, []);

    audio.currentTime = 580;
    audio.emit('timeupdate');
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(fetched, ['/offline/book1/1']);
    player.dispose();
  });

  const settle = async () => {
    for (let turn = 0; turn < 4; turn++) await new Promise(resolve => setImmediate(resolve));
  };

  await test('a downloaded chapter hands over to one that is not on the device', async () => {
    // A locked iPhone cannot start a new stream once this chapter ends, so the
    // missing chapter has to be in memory before then.
    const audio = fakeAudio();
    audio.duration = 600;
    const prepared = [];
    const { player, fetched, advances, chapterEnds } = downloadedPlayer(audio, {
      resolveNextChapterUrl: async () => null,
      prepareNextChapterUrl: async (bookId, chapterIndex) => {
        prepared.push(chapterIndex);
        return `/api/audio/${bookId}/${chapterIndex}`;
      }
    });
    await playDownloadedChapter(player, audio);
    assert.deepStrictEqual(prepared, [], 'nothing is prepared ten minutes ahead');

    audio.currentTime = 350;
    audio.emit('timeupdate');
    await settle();
    assert.deepStrictEqual(prepared, [1]);
    assert.deepStrictEqual(fetched, ['/api/audio/book1/1']);

    audio.currentTime = 600;
    audio.ended = true;
    audio.emit('ended');
    assert.match(audio.src, /^blob:/, 'the swap needs no load or network');
    assert.strictEqual(advances.length, 1);
    assert.deepStrictEqual(chapterEnds, []);
    player.dispose();
  });

  await test('the early attempt leaves a downloaded next chapter to the ordinary lead', async () => {
    const audio = fakeAudio();
    audio.duration = 600;
    const { player, fetched } = downloadedPlayer(audio, {
      prepareNextChapterUrl: async () => { throw new Error('a local chapter needs no network'); }
    });
    await playDownloadedChapter(player, audio);
    audio.currentTime = 350;
    audio.emit('timeupdate');
    await settle();
    assert.deepStrictEqual(fetched, []);
    audio.currentTime = 580;
    audio.emit('timeupdate');
    await settle();
    assert.deepStrictEqual(fetched, ['/offline/book1/1']);
    player.dispose();
  });

  await test('a failed early attempt is retried once at the ordinary lead', async () => {
    const audio = fakeAudio();
    audio.duration = 600;
    let attempts = 0;
    const { player, fetched } = downloadedPlayer(audio, {
      resolveNextChapterUrl: async () => null,
      prepareNextChapterUrl: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('connection lost');
        return '/api/audio/book1/1';
      }
    });
    await playDownloadedChapter(player, audio);
    for (const seconds of [350, 351, 352]) {
      audio.currentTime = seconds;
      audio.emit('timeupdate');
      await settle();
    }
    assert.strictEqual(attempts, 1, 'a failure does not retry on every timeupdate');
    audio.currentTime = 580;
    audio.emit('timeupdate');
    await settle();
    assert.strictEqual(attempts, 2);
    assert.deepStrictEqual(fetched, ['/api/audio/book1/1']);
    player.dispose();
  });

  await test('a chapter still being narrated at the boundary streams instead of waiting', async () => {
    const audio = fakeAudio();
    let signal;
    const { player, chapterEnds } = downloadedPlayer(audio, {
      resolveNextChapterUrl: async () => null,
      prepareNextChapterUrl: (_bookId, _chapterIndex, abortSignal) => {
        signal = abortSignal;
        return new Promise(() => {});
      }
    });
    await playDownloadedChapter(player, audio);
    audio.ended = true;
    audio.emit('ended');
    assert.strictEqual(chapterEnds.length, 1, 'the app may start the stream from its first chunk');
    assert.strictEqual(signal.aborted, true);
    player.dispose();
  });

  await test('a pre-warmed chapter is released instead of pinning its blob forever', async () => {
    const audio = fakeAudio();
    const revoked = [];
    const originalRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = url => {
      revoked.push(url);
      return originalRevoke.call(URL, url);
    };
    try {
      const { player } = downloadedPlayer(audio);
      await playDownloadedChapter(player, audio);
      const prewarmedUrl = player._prewarm?.objectUrl;
      assert.match(String(prewarmedUrl), /^blob:/);
      player.dispose();
      assert.deepStrictEqual(revoked, [prewarmedUrl]);
    } finally {
      URL.revokeObjectURL = originalRevoke;
    }
  });

  await test('reports media starvation and lifecycle-relevant events with bounded details', async () => {
    const audio = fakeAudio();
    const events = [];
    const { player } = makePlayer(audio, {
      onDiagnosticEvent: event => events.push(event)
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;

    audio.currentTime = 2;
    for (const type of ['waiting', 'stalled', 'suspend', 'abort', 'emptied']) audio.emit(type);
    audio.emit('timeupdate');

    assert.deepStrictEqual(
      events.filter(event => ['waiting', 'stalled', 'suspend', 'abort', 'emptied'].includes(event.type))
        .map(event => event.type),
      ['waiting', 'stalled', 'suspend', 'abort', 'emptied']
    );
    assert(events.every(event => !Object.hasOwn(event, 'src')));
  });

  await test('the second load\'s events cannot resolve the first load', async () => {
    const audio = fakeAudio();
    const { player, ready } = makePlayer(audio);

    const first = player.loadChapter('book1', 0);
    // The first load's listeners must be gone before the second one arms its own.
    const second = player.loadChapter('book1', 1);
    const firstCancelled = assert.rejects(first, error => error?.cancelled === true);
    assert.strictEqual(audio.countFor('loadedmetadata'), 1, 'stale listener was left attached');
    assert.strictEqual(audio.countFor('canplay'), 1, 'stale listener was left attached');

    audio.emit('canplay');
    await Promise.all([firstCancelled, second]);
    assert.deepStrictEqual(ready, [1]);
  });

  await test('a superseded load rejects instead of hanging forever', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio);

    const first = player.loadChapter('book1', 0);
    const second = player.loadChapter('book1', 1);
    const firstCancelled = assert.rejects(first, error => error?.cancelled === true);
    audio.emit('loadedmetadata');

    // Neither promise may outlive the test; a hung first load would time out here.
    await Promise.race([
      Promise.all([firstCancelled, second]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('superseded load did not settle')), 5000))
    ]);
  });

  await test('a stalled media element rejects instead of hanging', async () => {
    const audio = fakeAudio();
    const errors = [];
    const { player, ready } = makePlayer(audio, { onError: error => errors.push(error) });

    // No 'canplay', no 'error' — exactly the backgrounded-iOS stall case.
    await assert.rejects(player.loadChapter('book1', 0), /playback failed/i);
    assert.deepStrictEqual(ready, [], 'a timed-out load must not report ready');
    assert.strictEqual(errors.length, 1, 'a timed-out load must clear the loading UI through onError');
  });

  await test('a settled load leaves no listeners or timer behind', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio);

    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;

    assert.strictEqual(audio.countFor('loadedmetadata'), 0);
    assert.strictEqual(audio.countFor('canplay'), 0);
    // 'error' keeps only the long-lived engine handler attached by _attach().
    assert.strictEqual(audio.countFor('error'), 1);
  });

  await test('a rejected play attempt removes its fallback listeners immediately', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio);
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    audio.play = async () => { throw new Error('autoplay denied'); };

    await assert.rejects(player.play(), /autoplay denied/);
    assert.strictEqual(audio.countFor('playing'), 1, 'only the engine-level playing listener should remain');
    assert.strictEqual(audio.countFor('error'), 1, 'only the engine-level error listener should remain');
  });

  await test('a rejected play reports paused state to the session UI', async () => {
    const audio = fakeAudio();
    const changes = [];
    const { player } = makePlayer(audio, {
      onPlaybackChange: (playing, detail) => changes.push([playing, detail.reason])
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    audio.play = async () => {
      const error = new Error('autoplay denied');
      error.name = 'NotAllowedError';
      throw error;
    };

    await assert.rejects(player.play(), error => error.name === 'NotAllowedError');

    assert.strictEqual(player.isPlaying, false);
    assert.deepStrictEqual(changes, [[false, 'app']]);
  });

  await test('a play call that never reaches playing rejects instead of claiming success', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio);
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    await assert.rejects(
      player.play(),
      error => error.code === 'MEDIA_PLAY_TIMEOUT'
    );
    assert.strictEqual(player.isPlaying, false);
  });

  await test('a stale stream that claims playing without advancing rejects', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, { playProgressTimeoutMs: 25 });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;

    const play = player.play();
    audio.emit('playing');

    await assert.rejects(
      play,
      error => error.code === 'MEDIA_PROGRESS_TIMEOUT'
    );
    assert.strictEqual(player.isPlaying, false);
  });

  await test('a resume that must refill its buffer first is not treated as a dead stream', async () => {
    // iOS drops a paused stream's buffer, reports `playing`, then fetches.
    const audio = fakeAudio();
    const { player } = makePlayer(audio, { playProgressTimeoutMs: 20, playTimeoutMs: 400 });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    const play = player.play();
    audio.emit('playing');
    audio.readyState = 2;
    await new Promise(resolve => setTimeout(resolve, 90));
    assert.strictEqual(audio.paused, false, 'the refill keeps its chance to play');
    audio.readyState = 4;
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    player.dispose();
  });

  await test('a resume whose buffer never refills still fails within the start budget', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, { playProgressTimeoutMs: 20, playTimeoutMs: 100 });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    const play = player.play();
    audio.emit('playing');
    audio.readyState = 2;
    await assert.rejects(play, error => error.code === 'MEDIA_PROGRESS_TIMEOUT');
    assert.strictEqual(player.isPlaying, false);
  });

  await test('distinguishes app controls from native playback interruptions', async () => {
    const audio = fakeAudio();
    const changes = [];
    const { player } = makePlayer(audio, {
      onPlaybackChange: (playing, detail) => changes.push([playing, detail.reason])
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;

    const play = player.play();
    audio.emit('play');
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    player.pause();
    audio.emit('pause');

    audio.paused = false;
    audio.emit('play');
    audio.emit('playing');
    audio.paused = true;
    audio.emit('pause');

    assert.deepStrictEqual(changes, [
      [true, 'app'],
      [false, 'app'],
      [true, 'external'],
      [false, 'external']
    ]);
  });

  await test('preserves the explicit chapter sleep-timer pause reason', async () => {
    const audio = fakeAudio();
    const events = [];
    const { player } = makePlayer(audio, {
      onDiagnosticEvent: event => events.push(event)
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    audio.paused = false;

    player.pause('sleep-timer-chapter');
    audio.emit('pause');

    assert.strictEqual(events.at(-1).type, 'pause');
    assert.strictEqual(events.at(-1).reason, 'sleep-timer-chapter');
  });

  await test('a rejected native play does not leave an unhandled media wait rejection', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio);
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    audio.play = async () => { throw new Error('autoplay denied'); };
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await assert.rejects(player.play(), /autoplay denied/);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepStrictEqual(unhandled, []);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  await test('a media error during load notifies onError exactly once', async () => {
    const audio = fakeAudio();
    const errors = [];
    const { player } = makePlayer(audio, { onError: error => errors.push(error) });
    const load = player.loadChapter('book1', 0);
    audio.error = { message: 'decode failed' };
    audio.emit('error');

    await assert.rejects(load, /decode failed/);
    assert.strictEqual(errors.length, 1);
  });

  await test('dispose during a load suppresses onReady', async () => {
    const audio = fakeAudio();
    const { player, ready } = makePlayer(audio);

    const load = player.loadChapter('book1', 0);
    player.dispose();
    audio.emit('loadedmetadata');
    await assert.rejects(load, error => error?.cancelled === true);

    assert.deepStrictEqual(ready, [], 'a disposed engine must not report ready');
  });

  // --- Resume churn: one server session per canonical request tuple ---------
  // The server keys an HLS session on the request tuple *including* the client
  // session id, so a fresh id per retry spawns a fresh ffmpeg encoder that must
  // reach its first segment before the playlist returns. Retrying the identical
  // tuple must therefore reuse the identical id.

  function sessionParam(src) {
    return new URL(src, 'https://reader.test').searchParams.get('session');
  }

  await test('retrying the identical request tuple reuses one playback session id', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, { isIOSLike: () => false });

    const first = player.loadChapter('book1', 3);
    const firstSession = sessionParam(audio.src);
    audio.emit('loadedmetadata');
    await first;

    const second = player.loadChapter('book1', 3);
    const secondSession = sessionParam(audio.src);
    audio.emit('loadedmetadata');
    await second;

    assert.ok(firstSession, 'the continuous source carries a session id');
    assert.strictEqual(
      secondSession,
      firstSession,
      'an identical retry must join the existing server session, not spawn a new one'
    );
  });

  await test('a different chapter mints a new playback session id', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, { isIOSLike: () => false });

    const first = player.loadChapter('book1', 0);
    const firstSession = sessionParam(audio.src);
    audio.emit('loadedmetadata');
    await first;

    const second = player.loadChapter('book1', 1);
    const secondSession = sessionParam(audio.src);
    audio.emit('loadedmetadata');
    await second;

    assert.notStrictEqual(
      secondSession,
      firstSession,
      'a genuinely different media tuple must not share a session'
    );
  });

  await test('an explicit seek relocation mints a new playback session id', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, { isIOSLike: () => false });

    const load = player.loadChapter('book1', 0);
    const initialSession = sessionParam(audio.src);
    audio.emit('loadedmetadata');
    await load;

    // Nothing buffered at the target, so this is a genuine relocation.
    audio.buffered = { length: 0, start() { return 0; }, end() { return 0; } };
    const seek = player.seek(600);
    const relocatedSession = sessionParam(audio.src);
    audio.emit('loadedmetadata');
    await seek;

    assert.notStrictEqual(
      relocatedSession,
      initialSession,
      'relocating to an unbuffered offset is a new media tuple'
    );
  });

  // --- Activation-safe resume ----------------------------------------------
  // iOS grants a play() call only while the user-activation window from the tap
  // is still open. Anything that awaits a media event first — notably reloading
  // a nonseekable HLS source to satisfy a rewind — closes that window.

  await test('trySeekSync relocates a seekable source without awaiting', () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio);
    player.bookId = 'book1';
    player.chapterIndex = 0;
    player.startChapterIndex = 0;

    const applied = player.trySeekSync(4);

    assert.strictEqual(applied, true, 'a buffered target applies immediately');
    assert.strictEqual(audio.currentTime, 4);
    assert.strictEqual(audio.loadCalls, 0, 'no reload is needed for a buffered target');
  });

  await test('trySeekSync refuses an unbuffered continuous target instead of reloading', () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio);
    player.bookId = 'book1';
    player.chapterIndex = 0;
    player.startChapterIndex = 0;
    player.isContinuous = true;
    audio.buffered = { length: 0, start() { return 0; }, end() { return 0; } };
    audio.currentTime = 300;

    const applied = player.trySeekSync(295);

    assert.strictEqual(applied, false, 'an unbuffered continuous target must be refused');
    assert.strictEqual(audio.loadCalls, 0, 'refusing must never reload the source');
    assert.strictEqual(audio.src, '', 'refusing must never replace the media source');
    assert.strictEqual(audio.currentTime, 300, 'the position is left untouched');
  });

  await test('seek with allowReload false refuses rather than relocating', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, { isIOSLike: () => false });

    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;

    const loadsBefore = audio.loadCalls;
    audio.buffered = { length: 0, start() { return 0; }, end() { return 0; } };

    const applied = await player.seek(600, { allowReload: false });

    assert.strictEqual(applied, false, 'the caller is told the seek did not happen');
    assert.strictEqual(
      audio.loadCalls,
      loadsBefore,
      'a rewind-originated seek must never reload a nonseekable stream'
    );
  });

  await test('a failed continuous relocation reports onError at the requested offset', async () => {
    const audio = fakeAudio();
    const errors = [];
    const { player } = makePlayer(audio, {
      getEstimatedDuration: () => 100,
      onError: error => errors.push(error)
    });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    audio.buffered = { length: 1, start() { return 0; }, end() { return 2; } };

    const seek = player.seek(18);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(player.isPreparingSource(), true);
    audio.error = { message: 'reload failed' };
    audio.emit('error');
    await assert.rejects(seek);
    assert.strictEqual(player.isPreparingSource(), false);
    assert.strictEqual(player.ownsReadySource('book1', 0), false);
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].code, 'MEDIA_RELOCATE_FAILED');
    assert.strictEqual(errors[0].chapterTime, 18);
    assert.strictEqual(errors[0].recoverable, true);
  });

  // --- Rate-limit classification -------------------------------------------
  // A media element reports only "it failed" — never the HTTP status. When a
  // continuous source fails, one cheap probe recovers the reason so the app can
  // tell the user to wait instead of retrying into the same rate limit.

  await test('preparation throttling preserves Retry-After before any media is loaded', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, {
      preparePlaybackRunway: true,
      fetch: async () => new Response(JSON.stringify({ error: 'Too many narration generation requests' }), {
        status: 429,
        headers: { 'Retry-After': '23' }
      })
    });
    await assert.rejects(player.loadChapter('book1', 0), error => {
      assert.strictEqual(error.status, 429);
      assert.strictEqual(error.retryAfterSeconds, 23);
      return true;
    });
  });

  await test('a failed continuous load is classified as rate limited', async () => {
    const audio = fakeAudio();
    audio.canPlayType = () => 'maybe';
    const probes = [];
    const { player } = makePlayer(audio, {
      isIOSLike: () => true,
      cryptoProvider: { randomUUID: () => 'session-1' },
      fetch: async (url) => {
        probes.push(url);
        return new Response('', {
          status: 429,
          headers: { 'Retry-After': '17' }
        });
      }
    });

    const load = player.loadChapter('book1', 0);
    audio.error = { message: 'network error' };
    audio.emit('error');

    const error = await load.then(() => null, err => err);
    assert.ok(error, 'the load fails');
    assert.strictEqual(error.status, 429, 'the rate limit is surfaced on the error');
    assert.strictEqual(error.retryAfterSeconds, 17, 'Retry-After is carried through');
    assert.strictEqual(probes.length, 1, 'exactly one classification probe is made');
  });

  await test('a failed continuous load is not misreported when the probe is fine', async () => {
    const audio = fakeAudio();
    audio.canPlayType = () => 'maybe';
    const { player } = makePlayer(audio, {
      isIOSLike: () => true,
      cryptoProvider: { randomUUID: () => 'session-2' },
      fetch: async () => new Response('#EXTM3U', { status: 200 })
    });

    const load = player.loadChapter('book1', 0);
    audio.error = { message: 'decode error' };
    audio.emit('error');

    const error = await load.then(() => null, err => err);
    assert.ok(error, 'the load still fails');
    assert.strictEqual(error.status, undefined, 'a healthy playlist adds no false status');
  });

  // --- Recovery at a nonzero offset ----------------------------------------
  // Recovery used to load the continuous transport at offset 0 and then seek to
  // the resume position, which relocated and therefore created a *second*
  // server session for every attempt. The load itself must start at the exact
  // captured offset.

  await test('loadChapter starts the continuous transport at the requested offset', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, { isIOSLike: () => false });

    const load = player.loadChapter('book1', 2, { startOffsetSeconds: 412.5 });
    const url = new URL(audio.src, 'https://reader.test');
    audio.emit('loadedmetadata');
    await load;

    assert.strictEqual(
      url.searchParams.get('offsetSeconds'),
      '412.5',
      'the initial source carries the resume offset'
    );
    assert.strictEqual(audio.loadCalls, 1, 'exactly one source is assigned');
  });

  await test('seeking to the offset it loaded at does not relocate', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, { isIOSLike: () => false });

    const load = player.loadChapter('book1', 2, { startOffsetSeconds: 412.5 });
    audio.emit('loadedmetadata');
    await load;
    const loadsAfterOpen = audio.loadCalls;
    const sessionAfterOpen = new URL(audio.src, 'https://reader.test').searchParams.get('session');

    // This is what playbackSession does after the transition commits.
    const applied = await player.seek(412.5);

    assert.strictEqual(applied, true, 'the position is applied');
    assert.strictEqual(audio.loadCalls, loadsAfterOpen, 'no reload is triggered');
    assert.strictEqual(
      new URL(audio.src, 'https://reader.test').searchParams.get('session'),
      sessionAfterOpen,
      'the session is unchanged'
    );
  });

  await test('every retry of one recovery snapshot reuses a single session tuple', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, { isIOSLike: () => false });
    const snapshot = { startOffsetSeconds: 412.5, endChapterIndex: 5, servedTier: 'premium' };
    const seen = [];

    for (let attempt = 0; attempt < 3; attempt++) {
      const load = player.loadChapter('book1', 2, snapshot);
      seen.push(new URL(audio.src, 'https://reader.test'));
      audio.emit('loadedmetadata');
      await load;
      await player.seek(snapshot.startOffsetSeconds);
    }

    const sessions = new Set(seen.map(url => url.searchParams.get('session')));
    assert.strictEqual(sessions.size, 1, 'all three attempts share one session id');
    assert.strictEqual(
      new Set(seen.map(url => `${url.pathname}?${url.searchParams.toString()}`)).size,
      1,
      'all three attempts request the byte-identical canonical tuple'
    );
    assert.strictEqual(seen[0].searchParams.get('offsetSeconds'), '412.5');
    assert.strictEqual(seen[0].searchParams.get('endChapter'), '5');
    assert.strictEqual(seen[0].searchParams.get('tier'), 'premium');
    assert.strictEqual(
      audio.loadCalls,
      3,
      'three attempts assign three sources — never six from offset-0-plus-relocation'
    );
  });

  // --- Underestimated chapter duration -------------------------------------
  // seek() clamps the target to the estimated chapter duration. When that
  // estimate is *below* the resume offset the clamp drags the target backwards,
  // the position is no longer buffered, and the stream relocates — a second
  // session for a resume that had already opened in exactly the right place.

  await test('a continuous source reports the offset it opened at', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, {
      isIOSLike: () => false,
      // Deliberately far below the resume offset.
      getEstimatedDuration: () => 100
    });

    const load = player.loadChapter('book1', 2, { startOffsetSeconds: 412.5 });
    audio.emit('loadedmetadata');
    await load;

    assert.strictEqual(player.openedAtOffset(2, 412.5), true);
    assert.strictEqual(player.openedAtOffset(2, 0), false, 'a different offset is not a match');
    assert.strictEqual(player.openedAtOffset(3, 412.5), false, 'a different chapter is not a match');
  });

  await test('an underestimated duration cannot relocate an already-correct stream', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, {
      isIOSLike: () => false,
      getEstimatedDuration: () => 100
    });

    const load = player.loadChapter('book1', 2, { startOffsetSeconds: 412.5 });
    audio.emit('loadedmetadata');
    await load;
    const loadsAfterOpen = audio.loadCalls;

    // The offset is valid even when it exceeds the UI's duration estimate.
    const seek = player.seek(412.5);
    audio.emit('loadedmetadata');
    await seek;

    assert.strictEqual(audio.loadCalls, loadsAfterOpen, 'a duration estimate cannot force a transport reload');
    assert.strictEqual(player.getCurrentTime(), 412.5, 'the source remains at its requested chapter offset');
  });

  await test('skipping the redundant seek keeps one source URL and one session', async () => {
    const audio = fakeAudio();
    const { player } = makePlayer(audio, {
      isIOSLike: () => false,
      getEstimatedDuration: () => 100
    });
    const sources = [];

    for (let attempt = 0; attempt < 3; attempt++) {
      const load = player.loadChapter('book1', 2, { startOffsetSeconds: 412.5 });
      sources.push(audio.src);
      audio.emit('loadedmetadata');
      await load;
      // Exactly what app.js does: skip the seek the source already satisfies.
      if (!player.openedAtOffset(2, 412.5)) await player.seek(412.5);
    }

    const sessions = new Set(
      sources.map(src => new URL(src, 'https://reader.test').searchParams.get('session'))
    );
    assert.strictEqual(sessions.size, 1, 'one session id across all attempts');
    assert.strictEqual(new Set(sources).size, 1, 'one source URL across all attempts');
    assert.strictEqual(audio.loadCalls, 3, 'three loads, not six');
  });

  // A manual clock plus a manual probe: the watchdog's decision is a pure
  // function of two counters and elapsed time, so drive both by hand.
  function stallHarness(extra = {}) {
    const audio = fakeAudio();
    audio.buffered = {
      length: 1,
      start: () => 0,
      end: () => audio.bufferedEnd
    };
    audio.bufferedEnd = 10;
    let clockMs = 0;
    const errors = [];
    const { player } = makePlayer(audio, {
      isIOSLike: () => false,
      stallTimeoutMs: 20000,
      stallProbeIntervalMs: 2000,
      now: () => clockMs,
      onError: error => errors.push(error),
      ...extra
    });
    return {
      audio,
      player,
      errors,
      advance: ms => { clockMs += ms; },
      // One probe tick, as the interval would deliver it.
      probe: () => player._checkForStall()
    };
  }

  async function playingPlayer(harness, chapterIndex = 0) {
    const load = harness.player.loadChapter('book1', chapterIndex);
    harness.audio.emit('loadedmetadata');
    await load;
    harness.audio.paused = false;
    harness.audio.emit('playing');
    return harness;
  }

  await test('a frozen playhead and frozen buffer report a recoverable stall', async () => {
    const harness = await playingPlayer(stallHarness());
    harness.probe();
    for (let elapsed = 0; elapsed < 20000; elapsed += 2000) {
      harness.advance(2000);
      harness.probe();
    }
    assert.strictEqual(harness.errors.length, 1, 'exactly one stall report');
    assert.strictEqual(harness.errors[0].code, 'MEDIA_STALLED');
    assert.strictEqual(harness.errors[0].recoverable, true);
  });

  await test('time spent suspended does not count as a stall', async () => {
    const harness = await playingPlayer(stallHarness());
    harness.probe();
    harness.advance(10 * 60 * 1000);
    harness.probe();
    assert.strictEqual(harness.errors.length, 0, 'the first probe after waking gives audio time to continue');
    for (let elapsed = 0; elapsed < 10000; elapsed += 2000) {
      harness.advance(2000);
      harness.probe();
    }
    assert.strictEqual(harness.errors.length, 1, 'a stream that stays frozen is still reported');
  });

  await test('an advancing playhead never reports a stall', async () => {
    const harness = await playingPlayer(stallHarness());
    for (let elapsed = 0; elapsed < 120000; elapsed += 2000) {
      harness.audio.currentTime += 2;
      harness.advance(2000);
      harness.probe();
    }
    assert.strictEqual(harness.errors.length, 0, 'playback that advances is alive');
  });

  await test('a growing buffer keeps a parked playhead alive', async () => {
    // The live edge of a still-growing playlist: nothing plays out, but
    // segments keep arriving. That is a slow transport, not a dead one.
    const harness = await playingPlayer(stallHarness());
    for (let elapsed = 0; elapsed < 120000; elapsed += 2000) {
      harness.audio.bufferedEnd += 1;
      harness.advance(2000);
      harness.probe();
    }
    assert.strictEqual(harness.errors.length, 0, 'a filling buffer is liveness');
  });

  await test('a paused listener is never treated as stalled', async () => {
    const harness = await playingPlayer(stallHarness());
    harness.audio.paused = true;
    harness.audio.emit('pause');
    for (let elapsed = 0; elapsed < 120000; elapsed += 2000) {
      harness.advance(2000);
      harness.probe();
    }
    assert.strictEqual(harness.errors.length, 0, 'a pause is not a stall');
  });

  await test('the stall probe stops once playback pauses and restarts on play', async () => {
    const harness = await playingPlayer(stallHarness());
    assert(harness.player._stallWatchdog, 'watchdog runs while playing');
    harness.audio.paused = true;
    harness.audio.emit('pause');
    assert.strictEqual(harness.player._stallWatchdog, null, 'watchdog stops on pause');
    harness.audio.paused = false;
    harness.audio.emit('playing');
    assert(harness.player._stallWatchdog, 'watchdog resumes on play');
  });

  await test('a stall reports the position playback died at, once', async () => {
    const harness = await playingPlayer(stallHarness());
    harness.audio.currentTime = 137.5;
    harness.probe();
    for (let elapsed = 0; elapsed < 40000; elapsed += 2000) {
      harness.advance(2000);
      harness.probe();
    }
    assert.strictEqual(harness.errors.length, 1, 'a dead stream is reported once, not repeatedly');
    assert.strictEqual(harness.errors[0].chapterTime, 137.5, 'recovery resumes where it died');
  });

  await test('buffering feedback follows audible starvation without restarting media', async () => {
    const audio = fakeAudio();
    const states = [];
    const { player } = makePlayer(audio, { onBufferingChange: state => states.push(state) });
    const load = player.loadChapter('book1', 0);
    audio.emit('loadedmetadata');
    await load;
    audio.emit('waiting');
    assert.deepStrictEqual(states, [], 'paused or loading audio must not claim buffering');
    audio.paused = false;
    audio.emit('playing');
    const loadCalls = audio.loadCalls;
    audio.emit('stalled');
    assert.deepStrictEqual(states, [], 'a stalled download with buffered audio is not audible starvation');
    audio.emit('waiting');
    audio.emit('waiting');
    assert.deepStrictEqual(states, [true], 'show buffering once before the recovery timeout');
    audio.emit('timeupdate');
    assert.deepStrictEqual(states, [true], 'a frozen timeupdate does not clear buffering');
    audio.currentTime += 1;
    audio.emit('timeupdate');
    assert.deepStrictEqual(states, [true, false]);
    audio.emit('waiting');
    audio.emit('playing');
    assert.deepStrictEqual(states, [true, false, true, false]);
    audio.emit('waiting');
    player.pause();
    assert.strictEqual(states.at(-1), false);
    assert.strictEqual(audio.loadCalls, loadCalls, 'feedback must not restart the source');
    audio.paused = false;
    audio.emit('playing');
    audio.emit('waiting');
    player.dispose();
    assert.strictEqual(states.at(-1), false, 'disposing clears the previous session status');
  });

  await test('a currentTime reset without a seek is reported once with the high-water position', async () => {
    // A continuous stream's chapter position is start offset + currentTime.
    // When the media pipeline resets after a transport failure, currentTime
    // drops back near zero and every save, stall report and recovery would
    // otherwise relocate the listener to the start of the stream.
    const harness = await playingPlayer(stallHarness());
    const { audio, player, errors } = harness;
    assert.strictEqual(player.isContinuous, true);
    for (let seconds = 1; seconds <= 300; seconds += 1) {
      audio.currentTime = seconds;
      audio.emit('timeupdate');
    }
    assert.strictEqual(player.getCurrentTime(), 300);
    audio.currentTime = 3.03;
    audio.emit('timeupdate');
    assert.strictEqual(errors.length, 1, 'the reset is reported');
    assert.strictEqual(errors[0].code, 'MEDIA_STREAM_RESET');
    assert.strictEqual(errors[0].recoverable, true);
    assert.strictEqual(errors[0].chapterTime, 300, 'recovery resumes where the listener was');
    assert.strictEqual(errors[0].chapterIndex, 0);
    assert.strictEqual(player.getCurrentTime(), 300, 'the lost element time is not the saved position');
    assert.strictEqual(player.getPosition().currentTime, 300);
    audio.currentTime = 4;
    audio.emit('timeupdate');
    audio.currentTime = 5;
    audio.emit('timeupdate');
    assert.strictEqual(errors.length, 1, 'reported once, not on every tick');
    assert.strictEqual(player.getCurrentTime(), 300, 'held until a new source or a seek');
    // The stall probe does not add a second recovery for the same event.
    for (let elapsed = 0; elapsed < 40000; elapsed += 2000) {
      harness.advance(2000);
      harness.probe();
    }
    assert.strictEqual(errors.length, 1);
  });

  await test('a backward seek is not a position reset', async () => {
    const harness = await playingPlayer(stallHarness());
    const { audio, player, errors } = harness;
    for (let seconds = 1; seconds <= 120; seconds += 1) {
      audio.currentTime = seconds;
      audio.emit('timeupdate');
    }
    // Any seek — the app's, or the platform's from the lock screen — fires
    // `seeking` before currentTime moves.
    audio.emit('seeking');
    audio.currentTime = 10;
    audio.emit('timeupdate');
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(player.getCurrentTime(), 10);
    // Noise below the threshold is not a reset either.
    audio.currentTime = 9.5;
    audio.emit('timeupdate');
    assert.deepStrictEqual(errors, []);
  });

  await test('app seeks are not resets even though seeking fires later', async () => {
    for (const run of [
      player => player.seek(60),
      player => player.trySeekSync(60),
      player => player.skip(-30)
    ]) {
      const harness = await playingPlayer(stallHarness());
      const { audio, player, errors } = harness;
      audio.bufferedEnd = 200;
      audio.duration = 600;
      for (let seconds = 1; seconds <= 120; seconds += 1) {
        audio.currentTime = seconds;
        audio.emit('timeupdate');
      }
      // Real browsers queue 'seeking' after the currentTime assignment.
      await run(player);
      audio.emit('timeupdate');
      audio.emit('seeking');
      assert.deepStrictEqual(errors, []);
    }
  });

  await test('a time update during a native seek is not a reset', async () => {
    const harness = await playingPlayer(stallHarness());
    const { audio, errors } = harness;
    for (let seconds = 1; seconds <= 120; seconds += 1) {
      audio.currentTime = seconds;
      audio.emit('timeupdate');
    }
    audio.seeking = true;
    audio.currentTime = 20;
    audio.emit('timeupdate');
    audio.seeking = false;
    audio.emit('seeking');
    audio.emit('timeupdate');
    assert.deepStrictEqual(errors, []);
  });

  await test('a stall after a position reset reports the high-water position', async () => {
    const harness = await playingPlayer(stallHarness());
    const { audio, errors } = harness;
    for (let seconds = 1; seconds <= 200; seconds += 1) {
      audio.currentTime = seconds;
      audio.emit('timeupdate');
    }
    audio.currentTime = 0;
    audio.emit('timeupdate');
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].code, 'MEDIA_STREAM_RESET');
    // Recovery is in flight; a native error during that window must agree.
    audio.error = { code: 2, message: 'network' };
    audio.emit('error');
    assert.strictEqual(errors.length, 2);
    assert.strictEqual(errors[1].chapterTime, 200);
    assert.strictEqual(errors[1].chapterIndex, 0);
  });

  await test('a new source starts a fresh progress history', async () => {
    const harness = await playingPlayer(stallHarness());
    const { audio, player, errors } = harness;
    for (let seconds = 1; seconds <= 90; seconds += 1) {
      audio.currentTime = seconds;
      audio.emit('timeupdate');
    }
    audio.currentTime = 0;
    const load = player.loadChapter('book1', 1, { startOffsetSeconds: 400 });
    audio.emit('loadedmetadata');
    await load;
    audio.paused = false;
    audio.emit('playing');
    audio.emit('timeupdate');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    assert.deepStrictEqual(errors, [], 'zero on a new source is where it starts');
    assert.strictEqual(player.getCurrentTime(), 401);
  });

  // A sleep timer stopped a downloaded chapter at its end. The element plays
  // again from zero, so the progress baseline must be zero, not the duration.
  await test('Play after a finite chapter ended measures progress from the restart', async () => {
    const audio = fakeAudio();
    audio.play = async function play() {
      this.playCalls += 1;
      if (this.ended) {
        this.currentTime = 0;
        this.ended = false;
      }
      this.paused = false;
    };
    const { player, chapterEnds } = downloadedPlayer(audio, {
      getContinuousEndChapter: () => 0,
      playProgressTimeoutMs: 50
    });
    await playDownloadedChapter(player, audio);
    audio.currentTime = 10;
    audio.ended = true;
    audio.paused = true;
    audio.emit('ended');
    assert.strictEqual(chapterEnds.length, 1);

    const play = player.play();
    await Promise.resolve();
    audio.emit('playing');
    audio.currentTime = 0.5;
    audio.emit('timeupdate');
    await play;
    assert.strictEqual(player.isPlaying, true);
    player.dispose();
  });

  // The selected chapter changed, but its source never committed. The element
  // still holds the previous chapter's audio and time; neither describes the
  // chapter the engine now names.
  await test('a chapter switch reports the requested start until its source commits', async () => {
    const audio = fakeAudio();
    const errors = [];
    const { player } = makePlayer(audio, {
      getChapterCount: () => 10,
      getEstimatedDuration: () => 900,
      onError: error => errors.push(error)
    });
    const first = player.loadChapter('book1', 2);
    audio.emit('loadedmetadata');
    await first;
    audio.currentTime = 1500;
    audio.duration = 1600;
    assert.strictEqual(player.getCurrentTime(), 1500);

    let answerRunway;
    player.preparePlaybackRunway = true;
    player.fetch = () => new Promise(resolve => { answerRunway = resolve; });
    const switching = player.loadChapter('book1', 7, { startOffsetSeconds: 30 });
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(player.chapterIndex, 7);
    assert.strictEqual(player.getCurrentTime(), 30, 'pending chapter time is the requested start');
    assert.strictEqual(player.getPosition().currentTime, 30);
    assert.strictEqual(player.getTotalTime(), 900, 'pending chapter length is its own estimate');

    answerRunway({
      ok: false,
      status: 429,
      headers: { get: () => '30' },
      async json() { return { error: 'Too many requests' }; }
    });
    await assert.rejects(switching, error => error.status === 429);
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].chapterIndex, 7, 'a load error names the chapter it was for');
    assert.strictEqual(errors[0].chapterTime, 30, 'a load error carries the requested start');
    assert.strictEqual(player.getCurrentTime(), 30, 'a failed switch keeps the pending chapter time');

    // A media failure on the replacement source is stamped the same way.
    player.preparePlaybackRunway = false;
    const mediaFailure = player.loadChapter('book1', 8);
    audio.emit('error');
    await assert.rejects(mediaFailure);
    assert.strictEqual(errors.at(-1).chapterIndex, 8);
    assert.strictEqual(errors.at(-1).chapterTime, 0);
    assert.strictEqual(player.getCurrentTime(), 0);

    player.preferStandardAudio = true;
    const committed = player.loadChapter('book1', 8, { startOffsetSeconds: 12 });
    audio.currentTime = 12;
    audio.emit('loadedmetadata');
    await committed;
    audio.currentTime = 13;
    assert.strictEqual(player.getCurrentTime(), 13, 'a committed source reports its own time');
    player.dispose();
  });

  await test('Play during a boundary wait keeps waiting for the next narrated chapter', async () => {
    const audio = fakeAudio();
    audio.canPlayType = () => '';
    let finishFetch;
    const chapterEnds = [];
    const { player } = makePlayer(audio, {
      isIOSLike: () => true,
      getChapterCount: () => 4,
      isChapterPlayable: (_bookId, chapterIndex) => chapterIndex !== 1,
      resolveNextChapterUrl: async () => null,
      onChapterEnd: detail => chapterEnds.push(detail ?? null),
      fetch: () => new Promise(resolve => {
        finishFetch = () => resolve({
          ok: true,
          status: 200,
          async blob() { return new Blob(['audio']); }
        });
      })
    });

    const load = player.loadChapter('book1', 0);
    await new Promise(resolve => setImmediate(resolve));
    audio.emit('loadedmetadata');
    await load;
    const play = player.play();
    audio.emit('playing');
    audio.currentTime = 1;
    audio.emit('timeupdate');
    await play;
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(player._prewarmInFlight, 2, 'the pre-warm skips the section without narration');

    audio.ended = true;
    audio.paused = true;
    audio.emit('ended');
    await player.play();
    assert.deepStrictEqual(chapterEnds, [], 'Play does not abandon the in-flight pre-warm');

    finishFetch();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(player.chapterIndex, 2);
    player.dispose();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
