'use strict';

// Track presses, skip distance, the paused-chapter copy and the keep-awake
// experiment (public/js/lock-screen.mjs, app.js, single-file-chapter-player.js).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const publicFile = file => path.join(__dirname, '..', 'public', file);
const app = fs.readFileSync(publicFile('app.js'), 'utf8');

let passed = 0;
let failed = 0;
async function test(name, run) {
  try {
    await run();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ✗ ${name}\n    ${error.stack}`);
  }
}
const functionSource = name => {
  const match = app.match(new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^\\}`, 'm'));
  assert.ok(match, `missing function ${name}`);
  return match[0];
};

(async () => {
  const { createTrackJumpMemory, createPauseKeepAwake } = await import(pathToFileURL(publicFile('js/lock-screen.mjs')).href);

  const { chapterStartIndex } = await import('../public/js/util/chapter-labels.mjs');

  // The app's own media-session functions, with the player calls recorded.
  function mediaSession({ seconds = 300, chapter = 4, visibility = 'hidden' } = {}) {
    const clock = { ms: 1_000_000 };
    const calls = [];
    const handlers = {};
    const context = {
      chapterStartIndex, chapters: [],
      currentBook: { id: 'book' }, currentChapter: chapter, chapterLoadIntent: null,
      chunkPlayer: { getCurrentTime: () => context.seconds }, seconds,
      selectedChapterTime: () => context.seconds,
      JUMP_MIN_SECONDS: 15, LONG_SCRUB_SECONDS: 60, places: [],
      getOfflineStorageScopeId: () => 'scope',
      recordPlace: (_scope, _book, place) => { context.places.push([place.reason, place.chapterIndex, place.seconds]); },
      placeLabel: (index, at) => `Chapter ${index + 1} · ${at}`,
      trackJumps: createTrackJumpMemory({ now: () => clock.ms }),
      PREVIOUS_RESTARTS_AFTER_SECONDS: 5,
      document: { visibilityState: visibility },
      navigator: { audioSession: { type: 'auto' }, mediaSession: { setActionHandler: (action, fn) => { handlers[action] = fn; } } },
      changeChapter: direction => { calls.push(['chapter', direction]); context.currentChapter += direction; context.seconds = 0; },
      seekWithinChapter: async value => { calls.push(['seek', value]); context.seconds = value; },
      seekToBookPosition: async target => {
        calls.push(['return', target.chapterIndex, target.chapterTime]);
        context.currentChapter = target.chapterIndex;
        context.seconds = target.chapterTime;
      },
      skip: value => { calls.push(['skip', value]); },
      getSkipInterval: () => 30,
      showToast: (message, type, options) => { calls.push(['toast', message]); context.goBack = options.onAction; },
      recordPlaybackEvent: event => { calls.push([event.type, event.reason]); },
      updatePlaybackUI() {}, pausePlaybackForUser() {},
      resumeNativeSingleFileFromMediaSession: async () => true
    };
    vm.createContext(context);
    vm.runInContext(['jumpFromHere', 'scrubTo', 'scrubWithinChapter', 'changeTrack', 'offerTrackJumpReturn', 'remoteSkipSeconds', 'setupMediaSessionHandlers']
      .map(functionSource).join('\n') + '\nsetupMediaSessionHandlers();', context);
    const press = async (action, details = { action }) => {
      calls.length = 0;
      await handlers[action](details);
      return JSON.parse(JSON.stringify(calls));
    };
    return { press, context, clock, calls, offer: () => { calls.length = 0; context.offerTrackJumpReturn(); return calls.length; } };
  }

  await test('skip uses the distance the platform states, else the listener setting', async () => {
    const { press, context } = mediaSession();
    assert.equal(context.navigator.audioSession.type, 'playback');
    assert.deepEqual(await press('seekforward', { seekOffset: 15 }), [['remote-action', 'seekforward'], ['skip', 15]]);
    assert.deepEqual(await press('seekbackward', { seekOffset: 15 }), [['remote-action', 'seekbackward'], ['skip', -15]]);
    assert.deepEqual((await press('seekforward', {}))[1], ['skip', 30]);
  });

  await test('Previous restarts a chapter first and changes chapter near its start', async () => {
    const { press } = mediaSession({ seconds: 300 });
    assert.deepEqual((await press('previoustrack'))[1], ['seek', 0]);
    assert.deepEqual((await press('previoustrack'))[1], ['chapter', -1]);
  });

  await test('Previous undoes a single Next, and only for a short time', async () => {
    const soon = mediaSession({ seconds: 754, chapter: 4 });
    assert.deepEqual((await soon.press('nexttrack'))[1], ['chapter', 1]);
    soon.clock.ms += 3000;
    assert.deepEqual((await soon.press('previoustrack'))[1], ['return', 4, 754]);
    assert.equal(soon.offer(), 0, 'nothing is left to offer');

    const late = mediaSession({ seconds: 754 });
    await late.press('nexttrack');
    late.clock.ms += 61_000;
    assert.deepEqual((await late.press('previoustrack'))[1], ['chapter', -1]);

    const twice = mediaSession({ seconds: 754 });
    await twice.press('nexttrack');
    await twice.press('nexttrack');
    assert.deepEqual((await twice.press('previoustrack'))[1], ['chapter', -1], 'two Next presses step back one at a time');
  });

  await test('the app offers the original place once, when it is on screen', async () => {
    const session = mediaSession({ seconds: 754, chapter: 4 });
    await session.press('previoustrack');
    await session.press('previoustrack');
    assert.equal(session.offer(), 1);
    assert.equal(session.offer(), 0);
    session.calls.length = 0;
    session.context.goBack();
    assert.deepEqual(JSON.parse(JSON.stringify(session.calls)), [['return', 4, 754]]);

    const early = mediaSession({ seconds: 8 });
    await early.press('nexttrack');
    assert.equal(early.offer(), 0, 'a few seconds are not worth a message');
    const other = mediaSession();
    await other.press('nexttrack');
    assert.deepEqual(JSON.parse(JSON.stringify(other.context.places)), [['jump', 4, 300]]);
    other.context.currentBook = { id: 'another' };
    assert.equal(other.offer(), 0);
    const visible = mediaSession({ visibility: 'visible' });
    assert.ok((await visible.press('nexttrack')).some(([type]) => type === 'toast'));
  });

  await test('buttons in the app follow the same rules and name the place left', async () => {
    const { context, calls } = mediaSession({ seconds: 724, chapter: 3, visibility: 'visible' });
    await context.changeTrack(1);
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['chapter', 1], ['toast', 'Moved from Chapter 4 · 724']]);
    calls.length = 0;
    await context.changeTrack(-1);
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['return', 3, 724]], 'Previous takes the Next back');
  });

  await test('only a long scrub is a jump, on screen and on the lock screen', async () => {
    const { press, context } = mediaSession({ seconds: 300, visibility: 'visible' });
    assert.deepEqual(await press('seekto', { seekTime: 340 }), [['remote-action', 'seekto'], ['seek', 340]]);
    assert.equal(context.places.length, 0);
    assert.equal((await press('seekto', { seekTime: 900 })).at(-1)[0], 'toast');
    assert.deepEqual(JSON.parse(JSON.stringify(context.places)), [['jump', 4, 340]]);
  });

  await test('a jump that fails leaves no offer and no place', async () => {
    const { context, offer } = mediaSession({ seconds: 754 });
    assert.equal(await context.jumpFromHere(async () => false), false);
    await assert.rejects(context.jumpFromHere(async () => { throw new Error('offline'); }), /offline/);
    assert.equal(offer(), 0);
    assert.equal(context.places.length, 0);
  });

  await test('a failed jump does not cost the way back from the one before it', async () => {
    const clock = { ms: 0 };
    const memory = createTrackJumpMemory({ now: () => clock.ms });
    memory.remember({ bookId: 'a', chapterIndex: 2, seconds: 500 });
    clock.ms += 20_000;
    memory.forget(memory.remember({ bookId: 'a', chapterIndex: 7, seconds: 90 }));
    assert.equal(memory.takeOffer('a').chapterIndex, 2);
  });

  await test('keep-awake plays silence for a limited time and stops on refusal', async () => {
    const timers = new Map();
    const changes = [];
    const audio = { playing: false, reject: false, async play() { if (this.reject) throw new Error('no'); this.playing = true; }, pause() { this.playing = false; } };
    let id = 0;
    const keep = createPauseKeepAwake({
      createAudio: () => audio, createUrl: () => 'blob:silence', durationMs: 600,
      setTimer: (fn, ms) => { timers.set(++id, { fn, ms }); return id; }, clearTimer: key => timers.delete(key),
      onChange: change => changes.push(change)
    });
    keep.stop();
    keep.start();
    keep.start();
    assert.equal(timers.size, 1);
    assert.equal(audio.loop, true);
    assert.equal(audio.playing, true);
    keep.stop();
    assert.equal(audio.playing, false);
    assert.equal(timers.size, 0);
    keep.start();
    [...timers.values()][0].fn();
    assert.equal(keep.active, false);
    audio.reject = true;
    keep.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(keep.active, false);
    assert.deepEqual(changes, ['started', 'stopped', 'started', 'expired', 'started', 'refused']);
  });

  // ---- The paused stream's copy ----
  Function(fs.readFileSync(publicFile('js/lifecycle.js'), 'utf8'))();
  const { SingleFileChapterPlayer } = await import(pathToFileURL(publicFile('js/single-file-chapter-player.js')).href);
  const wait = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

  async function pausedStream({ allowed = true, response, measured = 1200, extra = {} } = {}) {
    const listeners = new Map();
    let end = 400;
    const audio = {
      src: '', currentTime: 0, duration: Infinity, readyState: 4, networkState: 1, paused: true, ended: false,
      playbackRate: 1, volume: 1, error: null, log: [],
      buffered: { get length() { return end === null ? 0 : 1; }, start: () => 0, end: () => end },
      canPlayType: () => 'maybe',
      addEventListener(type, fn) { listeners.set(type, (listeners.get(type) || new Set()).add(fn)); },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      emit(type) { for (const fn of [...(listeners.get(type) || [])]) fn({ type }); },
      load() { this.log.push(`load ${this.src}`); setTimeout(() => this.emit('loadedmetadata'), 1); },
      pause() { if (!this.paused) { this.paused = true; this.emit('pause'); } },
      play() {
        this.log.push('play');
        this.paused = false;
        setTimeout(() => {
          this.emit('play');
          this.emit('playing');
          this.currentTime += 1;
          this.emit('timeupdate');
        }, 3);
        return Promise.resolve();
      },
      removeAttribute() { this.src = ''; }
    };
    const fetched = [];
    const diagnostics = [];
    const player = new SingleFileChapterPlayer(audio, {
      isIOSLike: () => true, getChapterCount: () => 9, preparePlaybackRunway: false,
      loadTimeoutMs: 100, playTimeoutMs: 100, playProgressTimeoutMs: 100, holdPausedChapterDelayMs: 0,
      shouldHoldPausedChapter: () => allowed,
      onDiagnosticEvent: event => diagnostics.push(event.type),
      fetch: async (url, options) => {
        if (String(url).includes('/api/audio-timeline/')) return { ok: false };
        fetched.push({ url, signal: options?.signal });
        return response ? response() : { ok: true, blob: async () => new Blob(['chapter']) };
      },
      ...extra
    });
    await player.loadChapter('book', 3, { startOffsetSeconds: 100 });
    if (measured) player._timelineDurations.set(3, measured);
    await player.play();
    audio.currentTime = 200;
    audio.emit('timeupdate');
    player.pause();
    await wait();
    return {
      player, audio, fetched, diagnostics,
      loseBuffer() { end = null; audio.readyState = 2; audio.log.length = 0; },
      giveCopyData() { end = 1200; audio.readyState = 4; audio.duration = 1200; }
    };
  }

  await test('a paused stream that lost its buffer resumes from memory at the same place', async () => {
    const { player, audio, fetched, diagnostics, loseBuffer, giveCopyData } = await pausedStream();
    assert.deepEqual(fetched.map(entry => entry.url), ['/api/audio-ios/book/3']);
    assert.ok(diagnostics.includes('chapter-held'));
    assert.match(audio.src, /audio-hls/, 'the stream keeps the element while it waits');
    loseBuffer();
    const playing = player.play();
    assert.match(audio.log[0], /^load blob:/);
    assert.equal(audio.log[1], 'play', 'play() is reached without waiting');
    assert.equal(player.getCurrentTime(), 300);
    giveCopyData();
    await playing;
    assert.equal(player.isPlaying, true);
    assert.equal(player.isContinuous, false);
    assert.equal(audio.currentTime, 301, 'chapter time is stream time plus the 100 s start offset');
    assert.equal(player.ownsReadySource('book', 3), true);
    player.dispose();
  });

  await test('Smart Rewind moves the copy before it plays', async () => {
    const { player, audio, loseBuffer, giveCopyData } = await pausedStream();
    loseBuffer();
    assert.equal(player.trySeekSync(280), true);
    assert.equal(player.getCurrentTime(), 280);
    assert.equal(player.trySeekSync(270), true, 'a second change before metadata also counts');
    giveCopyData();
    await player.play();
    assert.equal(audio.currentTime, 271);
    player.dispose();
  });

  await test('a stream that still has audio keeps playing', async () => {
    const { player, audio } = await pausedStream();
    await player.play();
    assert.equal(player.isContinuous, true);
    assert.match(audio.src, /audio-hls/);
    player.dispose();
  });

  await test('no copy is made or used where it cannot be trusted', async () => {
    const denied = await pausedStream({ allowed: false });
    assert.equal(denied.fetched.length, 0);
    denied.player.dispose();

    const failed = await pausedStream({ response: () => ({ ok: false, status: 503 }) });
    assert.ok(failed.diagnostics.includes('chapter-hold-failed'));
    failed.loseBuffer();
    failed.player.play().catch(() => {});
    assert.equal(failed.player.isContinuous, true);
    failed.player.dispose();

    for (const measured of [null, 250]) {
      const unmeasured = await pausedStream({ measured });
      unmeasured.loseBuffer();
      unmeasured.player.play().catch(() => {});
      assert.equal(unmeasured.player.isContinuous, true, `measured length ${measured}`);
      unmeasured.player.dispose();
    }

    const finished = await pausedStream();
    finished.loseBuffer();
    finished.audio.ended = true;
    finished.player.play().catch(() => {});
    assert.equal(finished.player.isContinuous, true, 'a finished stream restarts; it does not resume at its last second');
    finished.player.dispose();
  });

  await test('playing again stops an unfinished copy, and a new chapter releases a finished one', async () => {
    const pending = await pausedStream({ response: () => new Promise(() => {}) });
    assert.equal(pending.fetched[0].signal.aborted, false);
    await pending.player.play();
    assert.equal(pending.fetched[0].signal.aborted, true);
    pending.player.dispose();

    const { player } = await pausedStream();
    const url = player._heldChapter.objectUrl;
    const revoked = [];
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = value => { revoked.push(value); revoke.call(URL, value); };
    try {
      await player.loadChapter('book', 5);
      assert.deepEqual(revoked, [url]);
    } finally { URL.revokeObjectURL = revoke; }
    player.dispose();
  });

  await test('after the switch the next chapter is prepared minutes ahead', async () => {
    const prepared = [];
    const { player, audio, loseBuffer, giveCopyData, fetched } = await pausedStream({
      extra: {
        resolveNextChapterUrl: async () => null,
        prepareNextChapterUrl: async (_book, index) => { prepared.push(index); return `/api/audio/book/${index}`; }
      }
    });
    loseBuffer();
    const playing = player.play();
    giveCopyData();
    await playing;
    audio.currentTime = 950;
    audio.emit('timeupdate');
    await wait();
    assert.deepEqual(prepared, [4]);
    assert.equal(fetched.at(-1).url, '/api/audio/book/4');
    assert.equal(player._prewarm?.chapterIndex, 4);
    player.dispose();
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
