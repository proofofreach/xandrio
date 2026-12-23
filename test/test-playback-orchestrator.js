const assert = require('assert');
const { EventEmitter } = require('events');
const { createPlaybackOrchestrator } = require('../lib/playback-orchestrator');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

function harness(overrides = {}) {
  const calls = [];
  const manifest = { totalChunks: 2, textLength: 80, chunks: [{ index: 0, status: 'pending' }, { index: 1, status: 'pending' }] };
  const generatedManifests = new Map();
  const tts = Object.assign(new EventEmitter(), {
    getChapterManifest: (bookId, chapterIndex) => generatedManifests.get(`${bookId}:${chapterIndex}`)
      || (overrides.manifest === undefined ? null : overrides.manifest),
    generateChapter: async (...args) => {
      calls.push(['generate', ...args]);
      if (overrides.generateError) throw overrides.generateError;
      // The real ChunkedTTS retains the manifest before generation resolves.
      generatedManifests.set(`${args[0]}:${args[1]}`, manifest);
      return manifest;
    },
    claimChapter: async (...args) => { calls.push(['claim', ...args]); return 1; },
    prioritizeChunk: (...args) => { calls.push(['prioritize', ...args]); return true; },
    reconstructChapterManifest: async (...args) => {
      calls.push(['reconstruct', ...args]);
      if (overrides.reconstructError) throw overrides.reconstructError;
      return overrides.reconstructed || manifest;
    },
    planChapterSeek: async (...args) => {
      calls.push(['planSeek', ...args]);
      const requested = Math.max(0, Number(args[2]) || 0);
      return overrides.seekPlan || {
        targetChunk: 0,
        chunkOffsetSeconds: requested,
        chunkStartSeconds: 0,
        logicalOffsetSeconds: requested,
        estimatedTotalDuration: Number(args[3]) || requested
      };
    },
    planChunks: async () => overrides.splitChunks || ['first', 'second'],
    invalidateCachedChunk: async (...args) => { calls.push(['invalidate', ...args]); },
    chunkPath: (...args) => `/cache/${args.join('-')}.mp3`,
    chapterPath: (...args) => `/cache/${args.join('-')}.mp3`,
    currentOutputFormat: () => 'mp3'
  });
  const orchestrator = createPlaybackOrchestrator({
    isPremiumVoiceActive: () => overrides.premium ?? true,
    premiumChapterReady: async () => overrides.ready ?? false,
    kickPremiumPrep: (...args) => calls.push(['prep', ...args]),
    startProviderForVoice: voice => calls.push(['start', voice]),
    activeInstantVoice: () => 'kokoro:instant',
    ttsForTier: tier => { calls.push(['tts', tier]); return tts; },
    voiceForTier: tier => tier === 'instant' ? 'kokoro:instant' : 'chatterbox:premium',
    manifestNeedsResume: () => overrides.resume ?? false,
    generationPriority: target => index => index === target ? 'immediate' : 'background',
    waitForJob: async jobId => calls.push(['wait', jobId]),
    ensureChapterAudio: async (...args) => { calls.push(['ensureAudio', ...args]); return '/cache/chapter.mp3'; },
    inspectChapterAudio: async (...args) => {
      calls.push(['inspectAudio', ...args]);
      return {
        ready: overrides.audioReadyByChapter?.[args[1]] ?? overrides.audioReady ?? false,
        variantKey: 'variant',
        url: '/api/audio/book-explicit-tier/0'
      };
    },
    prefetchNextChapter: (...args) => calls.push(['prefetch', ...args]),
    getChapterContext: async (_bookId, chapterIndex) => (await overrides.beforeContext?.(), {
      book: { language: 'en' },
      chapter: overrides.chapters?.[chapterIndex] || {
        text: 'Current chapter narration text is long enough for testing.',
        estimatedDuration: overrides.estimatedDuration
      },
      chapters: overrides.chapters || [
        { text: 'Current chapter narration text is long enough for testing.' },
        { text: 'Next chapter narration text is also long enough for testing.' }
      ]
    }),
    inspectStaticAudio: async (...args) => {
      calls.push(['inspectStatic', ...args]);
      return overrides.staticProfile || { staticNoise: false, meanSpectralFlatness: 0.12 };
    }
  });
  return { orchestrator, calls, manifest, tts };
}

(async () => {
  await test('unspeakable chapters return a terminal status without generation', async () => {
    const { orchestrator, calls } = harness({ reconstructError: Object.assign(new Error('Chapter has no speakable text for TTS'), { code: 'CHAPTER_UNSPEAKABLE' }) });
    const status = await orchestrator.chunkStatus({ bookId: 'book', chapterIndex: 15 });
    assert.equal(status.status, 'unplayable');
    assert.equal(status.retryable, false);
    assert.equal(status.code, 'CHAPTER_UNSPEAKABLE');
    assert(!calls.some(call => call[0] === 'generate'));
  });

  // Production 2026-10-18: a section divider reached prepare-chapter-audio
  // and every attempt returned HTTP 500 from CHAPTER_UNSPEAKABLE.
  const dividerBook = () => [
    { title: 'Chapter 11', type: 'chapter', text: 'Chapter eleven has enough narration to speak aloud.' },
    { title: 'Part 2', type: 'divider', empty: true, text: 'Part 2 \nSEX' },
    { title: 'Chapter 12', type: 'chapter', text: 'Chapter twelve also has enough narration to speak.' }
  ];
  const unspeakable = () => Object.assign(new Error('Chapter has no speakable text for TTS'), { code: 'CHAPTER_UNSPEAKABLE' });

  await test('runway preparation of a section divider is a typed terminal result, not an error', async () => {
    const { orchestrator, calls } = harness({ chapters: dividerBook() });
    const status = await orchestrator.startChapterAudio({
      bookId: 'book', chapterIndex: 1, priority: 'immediate', startOffsetSeconds: 0, completeChapter: true
    });
    assert.strictEqual(status.status, 'unplayable');
    assert.strictEqual(status.ready, false);
    assert.strictEqual(status.retryable, false);
    assert.strictEqual(status.code, 'CHAPTER_UNSPEAKABLE');
    assert.strictEqual(status.nextPlayableChapterIndex, 2);
    assert(!calls.some(call => ['generate', 'ensureAudio', 'tts', 'prep'].includes(call[0])),
      'no tier, provider or generation work starts for a structural section');
  });

  await test('text that TTS cannot speak is reported as unplayable instead of thrown', async () => {
    const chapters = dividerBook();
    chapters[1] = { title: 'Chapter 5', type: 'chapter', text: '* * *' };
    const { orchestrator } = harness({ chapters, generateError: unspeakable() });
    const status = await orchestrator.startChapterAudio({
      bookId: 'book', chapterIndex: 1, priority: 'immediate', startOffsetSeconds: 0, completeChapter: true
    });
    assert.strictEqual(status.status, 'unplayable');
    assert.strictEqual(status.nextPlayableChapterIndex, 2);
  });

  await test('status and media preparation report unplayable sections with typed results', async () => {
    const { orchestrator } = harness({ chapters: dividerBook() });
    const status = await orchestrator.chapterAudioStatus({ bookId: 'book', chapterIndex: 1, startOffsetSeconds: 0 });
    assert.strictEqual(status.status, 'unplayable');
    assert.strictEqual((await orchestrator.chunkStatus({ bookId: 'book', chapterIndex: 1 })).status, 'unplayable');
    for (const prepare of [
      () => orchestrator.prepareChapterAudio({ bookId: 'book', chapterIndex: 1 }),
      () => orchestrator.prepareAudioStream({ bookId: 'book', chapterIndex: 1 }),
      () => orchestrator.prepareContinuousAudioStream({ bookId: 'book', chapterIndex: 1, sessionId: 's1' })
    ]) {
      await assert.rejects(prepare, error => error.code === 'CHAPTER_UNSPEAKABLE'
        && error.statusCode === 422 && error.retryable === false && error.nextPlayableChapterIndex === 2);
    }
  });

  await test('continuous playback streams past a section divider with a zero-length timeline entry', async () => {
    const { orchestrator, manifest } = harness({ chapters: dividerBook(), audioReady: true });
    manifest.chunks.forEach(chunk => { chunk.status = 'ready'; });
    const source = await orchestrator.prepareContinuousAudioStream({ bookId: 'book', chapterIndex: 0, sessionId: 'divider' });
    assert.deepStrictEqual(orchestrator.continuousTimeline('divider').durations, [null, 0, null],
      'the divider is known to carry no audio before the stream reaches it');
    const inputs = [];
    for await (const input of source.iterateInputs()) inputs.push(input.chapterIndex);
    assert.deepStrictEqual(inputs, [0, 2], 'no input is requested for the divider');
  });

  await test('a Range resume is honoured only where the first connection proves it lands', async () => {
    const { MASTERING_POLICY } = require('../lib/audio-quality');
    const pcmPerSecond = MASTERING_POLICY.sampleRate * MASTERING_POLICY.channels * 2;
    const { orchestrator, manifest } = harness({ chapters: dividerBook(), audioReady: true });
    manifest.chunks.forEach(chunk => { chunk.status = 'ready'; });
    const open = (sessionId, extra = {}) => orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, sessionId, startOffsetSeconds: 5, ...extra
    });
    const decodeWholeFirstChapter = source => source.onInputDecoded(
      { chapterIndex: 0, lastInChapter: true }, 100 * pcmPerSecond
    );

    // No first connection on record: nothing proves where the bytes are.
    assert.strictEqual((await open('unknown', { resumeSeconds: 30 })).resumeAccepted, false);

    // The first chapter was still being decoded: every held byte is in it.
    await open('decoding');
    const inside = await open('decoding', { resumeSeconds: 30 });
    assert.strictEqual(inside.resumeAccepted, true);
    assert.strictEqual(inside.startOffsetSeconds, 5, 'the logical start is the first connection\'s');

    // Measured at 100 s: a resume that stays inside it is honoured…
    decodeWholeFirstChapter(await open('measured-a'));
    assert.strictEqual((await open('measured-a', { resumeSeconds: 60 })).resumeAccepted, true);
    // …one that runs past its end is refused, and the client gets the full stream.
    decodeWholeFirstChapter(await open('measured-b'));
    const past = await open('measured-b', { resumeSeconds: 120 });
    assert.strictEqual(past.resumeAccepted, false);
    assert.strictEqual(past.startOffsetSeconds, 5);
    // The refused reconnect replaced the timeline; the next one must still
    // know the first chapter's length and refuse too.
    assert.strictEqual((await open('measured-b', { resumeSeconds: 120 })).resumeAccepted, false);
    assert.strictEqual(orchestrator.continuousTimeline('measured-b').durations[0], 100);
  });

  await test('a reconnect that cannot be resumed is refused with 410, not served from the start', async () => {
    // A 200 full stream makes Chromium download and discard every byte it
    // already holds, then stall. The transport refuses instead, and the client
    // reloads at its own position.
    const { MASTERING_POLICY } = require('../lib/audio-quality');
    const pcmPerSecond = MASTERING_POLICY.sampleRate * MASTERING_POLICY.channels * 2;
    const { orchestrator, manifest } = harness({ chapters: dividerBook(), audioReady: true });
    manifest.chunks.forEach(chunk => { chunk.status = 'ready'; });
    const open = (sessionId, extra = {}) => orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, sessionId, startOffsetSeconds: 5, ...extra
    });
    const refused = error => error.statusCode === 410 && error.code === 'CONTINUOUS_RESUME_UNAVAILABLE';

    // No first connection on record: the server restarted, or the 12 h prune.
    await assert.rejects(open('restarted', { resumeSeconds: 30, requireResume: true }), refused);
    assert.strictEqual(orchestrator.continuousTimeline('restarted'), null, 'a refusal registers no timeline');

    // The bytes the client holds run past the measured first chapter.
    (await open('measured')).onInputDecoded({ chapterIndex: 0, lastInChapter: true }, 100 * pcmPerSecond);
    await assert.rejects(open('measured', { resumeSeconds: 120, requireResume: true }), refused);
    assert.strictEqual(orchestrator.continuousTimeline('measured').durations[0], 100,
      'a refusal leaves the live timeline in place');
    assert.strictEqual(
      (await open('measured', { resumeSeconds: 60, requireResume: true })).resumeAccepted,
      true,
      'a provable resume is still honoured'
    );
  });

  await test('continuous playback skips a chapter that TTS finds unspeakable', async () => {
    const chapters = dividerBook();
    chapters[1] = { title: 'Chapter 5', type: 'chapter', text: '* * *' };
    const { orchestrator, tts } = harness({ chapters, audioReady: false });
    const manifest = { totalChunks: 1, textLength: 40, chunks: [{ index: 0, status: 'ready' }] };
    tts.getChapterManifest = (_bookId, chapterIndex) => chapterIndex === 1 ? null : manifest;
    tts.generateChapter = async (_bookId, chapterIndex) => {
      if (chapterIndex === 1) throw unspeakable();
      return manifest;
    };
    const source = await orchestrator.prepareContinuousAudioStream({ bookId: 'book', chapterIndex: 0, sessionId: 'heading' });
    const inputs = [];
    for await (const input of source.iterateInputs()) inputs.push(input.chapterIndex);
    assert.deepStrictEqual(inputs, [0, 2]);
    assert.strictEqual(orchestrator.continuousTimeline('heading').durations[1], 0);
  });

  await test('serves instant while premium audio is not ready', async () => {
    const { orchestrator, calls } = harness({ ready: false });
    const result = await orchestrator.resolveTier('book', 2);
    assert.strictEqual(result.servedTier, 'instant');
    assert(calls.some(call => call[0] === 'start' && call[1] === 'kokoro:instant'));
  });

  await test('serves premium when the chapter is ready', async () => {
    const { orchestrator } = harness({ ready: true });
    const result = await orchestrator.resolveTier('book', 2);
    assert.strictEqual(result.servedTier, 'premium');
  });

  await test('keeps an explicit chapter tier pin', async () => {
    const { orchestrator } = harness({ ready: true });
    const result = await orchestrator.resolveTier('book', 2, 'instant');
    assert.strictEqual(result.tier, 'instant');
  });

  await test('keeps an explicit premium pin on every projected chunk URL', async () => {
    const { orchestrator } = harness({ ready: false });
    const result = await orchestrator.preparePlayback({
      bookId: 'book', chapterIndex: 0, requestedTier: 'premium'
    });
    assert.strictEqual(result.servedTier, 'premium');
    assert.strictEqual(result.chunks[0].url, '/api/chunks/book/0/0?tier=premium');
  });

  await test('legacy filenames redirect to canonical orchestrated chunk access', async () => {
    const { orchestrator } = harness();
    assert.strictEqual(
      orchestrator.legacyChunkRedirect('book_one_tts0123456789_ch2_chunk3.mp3'),
      '/api/chunks/book_one/2/3'
    );
    assert.strictEqual(orchestrator.legacyChunkRedirect('../secret.mp3'), null);
    assert.strictEqual(orchestrator.legacyChunkRedirect('book_ch2_chunkNaN.mp3'), null);
  });

  await test('generates a missing manifest through one orchestration path', async () => {
    const { orchestrator, calls } = harness({ ready: false });
    const result = await orchestrator.prepareManifest({
      bookId: 'book', chapterIndex: 2, text: 'Long enough narration text for testing.', targetChunk: 1
    });
    assert.strictEqual(result.manifest.chunks.length, 2);
    const generation = calls.find(call => call[0] === 'generate');
    assert(generation);
    assert.strictEqual(generation[1], 'book');
    assert.strictEqual(generation[2], 2);
    assert.deepStrictEqual(generation[6].chunkIndexes, [1, 2]);
  });

  await test('prioritizes an existing healthy manifest', async () => {
    const existing = { chunks: [{ status: 'queued' }, { status: 'queued' }] };
    const { orchestrator, calls } = harness({ manifest: existing, ready: false });
    await orchestrator.prepareManifest({ bookId: 'book', chapterIndex: 0, text: 'Narration text', targetChunk: 0 });
    assert.strictEqual(calls.filter(call => call[0] === 'prioritize').length, 2);
    assert(calls.some(call =>
      call[0] === 'claim' &&
      call[1] === 'book' &&
      call[2] === 0 &&
      call[3].origin === 'playback-current' &&
      call[4] === 'immediate' &&
      JSON.stringify(call[5].chunkIndexes) === JSON.stringify([0, 1])
    ));
    assert(!calls.some(call => call[0] === 'generate'));
  });

  await test('invalidates and regenerates a cached static target chunk', async () => {
    const existing = {
      totalChunks: 2,
      chunks: [{ index: 0, status: 'ready' }, { index: 1, status: 'ready' }]
    };
    const { orchestrator, calls } = harness({
      manifest: existing,
      ready: false,
      staticProfile: { staticNoise: true, meanSpectralFlatness: 0.82 }
    });
    await orchestrator.prepareManifest({
      bookId: 'book',
      chapterIndex: 2,
      text: 'Long enough narration text for testing.',
      targetChunk: 1
    });
    assert(calls.some(call => call[0] === 'inspectStatic' && call[1].endsWith('book-2-1.mp3')));
    assert(calls.some(call =>
      call[0] === 'invalidate' && call[1] === 'book' && call[2] === 2 && call[3] === 1
    ));
    assert.strictEqual(calls.filter(call => call[0] === 'generate').length, 1);
  });

  await test('projects playback without treating a view load as listening intent', async () => {
    const { orchestrator, calls } = harness({ ready: false });
    const response = await orchestrator.preparePlayback({ bookId: 'book', chapterIndex: 0 });
    assert.strictEqual(response.servedTier, 'instant');
    assert.strictEqual(response.chunks[0].url, '/api/chunks/book/0/0?tier=instant');
    assert.strictEqual(calls.filter(call => call[0] === 'generate').length, 1);
  });

  await test('single-file audio preparation does not speculate beyond the requested chapter', async () => {
    const { orchestrator, calls } = harness({ ready: false });
    const result = await orchestrator.prepareChapterAudio({ bookId: 'book', chapterIndex: 0, clean: true });
    assert.strictEqual(result.servedTier, 'instant');
    assert.strictEqual(result.path, '/cache/chapter.mp3');
    const ensured = calls.find(call => call[0] === 'ensureAudio');
    assert.deepStrictEqual(ensured[3], { clean: true, priority: 'immediate', tier: 'instant' });
    assert(!calls.some(call => call[0] === 'prefetch'));
  });

  await test('chapter audio status honors an explicit premium pin', async () => {
    const { orchestrator, calls } = harness({ ready: false });
    const result = await orchestrator.chapterAudioStatus({
      bookId: 'book', chapterIndex: 0, requestedTier: 'premium'
    });
    assert.strictEqual(result.tier, 'active');
    assert.strictEqual(result.servedTier, 'premium');
    assert.strictEqual(result.premiumReady, false);
    assert.strictEqual(calls.find(call => call[0] === 'inspectAudio')[3].tier, 'active');
  });

  await test('playback runway preparation keeps foreground generation priority', async () => {
    const { orchestrator, calls } = harness({ ready: false });
    await orchestrator.startChapterAudio({
      bookId: 'book',
      chapterIndex: 0,
      requestedTier: 'instant',
      priority: 'immediate',
      completeChapter: true
    });
    assert(calls.some(call =>
      call[0] === 'ensureAudio' &&
      call[3].priority === 'immediate' &&
      call[3].completeChapter === true &&
      call[3].tier === 'instant'
    ));
  });

  await test('explicit tier inspection does not start full-book premium preparation', async () => {
    const { orchestrator, calls } = harness({ ready: false });

    const result = await orchestrator.chapterAudioStatus({
      bookId: 'book-explicit-tier',
      chapterIndex: 0,
      requestedTier: 'active'
    });

    assert.strictEqual(result.tier, 'active');
    assert.strictEqual(result.url, '/api/audio/book-explicit-tier/0?tier=active');
    assert.strictEqual(calls.filter(call => call[0] === 'prep').length, 0);
  });

  await test('status reconstructs the selected tier manifest after restart', async () => {
    const reconstructed = {
      totalChunks: 2,
      chunks: [{ status: 'ready' }, { status: 'pending' }]
    };
    const { orchestrator, calls } = harness({ ready: false, reconstructed });
    const result = await orchestrator.chunkStatus({ bookId: 'book', chapterIndex: 0 });
    assert.strictEqual(result.status, 'pending');
    assert.strictEqual(result.readyChunks, 1);
    assert(calls.some(call => call[0] === 'reconstruct'));
  });

  await test('seek priority and chunk access resolve through the pinned tier', async () => {
    const existing = { totalChunks: 2, chunks: [{ status: 'queued' }, { status: 'ready' }] };
    const { orchestrator, calls } = harness({ manifest: existing, ready: true });
    const prioritized = await orchestrator.prioritizeChunk({
      bookId: 'book', chapterIndex: 0, chunkIndex: 1, requestedTier: 'instant'
    });
    assert.strictEqual(prioritized.prioritized, true);
    assert.strictEqual(prioritized.servedTier, 'instant');
    assert(calls.some(call =>
      call[0] === 'claim' &&
      call[1] === 'book' &&
      call[2] === 0 &&
      call[3].origin === 'playback-current'
    ));
    const access = await orchestrator.chunkAccess({
      bookId: 'book', chapterIndex: 0, chunkIndex: 1, requestedTier: 'instant'
    });
    assert.strictEqual(access.status, 'ready');
    assert(access.path.endsWith('book-0-1.mp3'));
  });

  await test('voice-change preparation regenerates only the requested chapter', async () => {
    const { orchestrator, calls } = harness({ ready: false });
    const result = await orchestrator.prepareCurrentChapter({
      bookId: 'book', chapterIndex: 0, targetChunk: 99
    });
    assert.strictEqual(result.targetChunk, 1);
    assert.strictEqual(calls.filter(call => call[0] === 'generate').length, 1);
  });

  await test('stable stream source pins one tier and resolves sequential chunk events', async () => {
    const existing = {
      totalChunks: 2,
      chunks: [{ index: 0, status: 'queued' }, { index: 1, status: 'queued' }]
    };
    const { orchestrator, calls, tts } = harness({ manifest: existing, ready: false });
    const source = await orchestrator.prepareAudioStream({
      bookId: 'book', chapterIndex: 0, requestedTier: 'instant'
    });
    assert.strictEqual(source.servedTier, 'instant');
    assert.strictEqual(source.format, 'mp3');
    assert.strictEqual(source.totalChunks, 2);
    assert(calls.some(call => call[0] === 'ensureAudio' && call[3].priority === 'background'));

    const waiting = source.waitForChunk(0);
    existing.chunks[0].status = 'ready';
    tts.emit('chunk:ready', {
      bookId: 'book', chapterIndex: 0, chunkIndex: 0, path: '/cache/book-0-0.mp3'
    });
    assert.strictEqual(await waiting, '/cache/book-0-0.mp3');
    assert.strictEqual(tts.listenerCount('chunk:ready'), 0);
    source.prioritize(0);
    assert(calls.some(call => call[0] === 'prioritize' && call[3] === 0 && call[4] === 'immediate'));
  });

  await test('stable stream bypasses generation when finalized audio is already ready', async () => {
    const { orchestrator, calls } = harness({ audioReady: true, ready: false });
    const source = await orchestrator.prepareAudioStream({ bookId: 'book', chapterIndex: 0 });
    assert.strictEqual(source.finalPath, '/cache/book-0.mp3');
    assert(!calls.some(call => call[0] === 'generate'));
    assert(!calls.some(call => call[0] === 'ensureAudio'));
  });

  await test('an already-aborted stream wait rejects without retaining listeners', async () => {
    const existing = {
      totalChunks: 1,
      chunks: [{ index: 0, status: 'queued' }]
    };
    const { orchestrator } = harness({ manifest: existing, ready: false });
    const source = await orchestrator.prepareAudioStream({ bookId: 'book', chapterIndex: 0 });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(Promise.race([
      source.waitForChunk(0, controller.signal),
      new Promise((_, reject) => setTimeout(() => reject(new Error('abort was not observed')), 5000))
    ]), error => error?.name === 'AbortError');
  });

  await test('continuous stream reports first-audio cache state before any wait', async () => {
    const cold = await harness({ ready: false }).orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, requestedTier: 'instant'
    });
    assert.deepStrictEqual(cold.firstAudioDiagnostics, {
      origin: 'chunks',
      startChunkStatus: 'pending',
      readyChunks: 0,
      totalChunks: 2,
      seek: false,
      voiceId: 'kokoro:instant',
      tier: 'instant'
    });
    const final = await harness({ ready: false, audioReady: true }).orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, requestedTier: 'instant'
    });
    assert.strictEqual(final.firstAudioDiagnostics.origin, 'final');
  });

  await test('continuous stream pins one tier without creating an unowned look-ahead chain', async () => {
    const { orchestrator, calls, tts } = harness({ ready: false });
    const source = await orchestrator.prepareContinuousAudioStream({
      bookId: 'book',
      chapterIndex: 0,
      requestedTier: 'instant'
    });
    assert.strictEqual(source.servedTier, 'instant');
    assert.strictEqual(source.endChapterIndex, 1);

    const iterator = source.iterateInputs();
    const firstInput = iterator.next();
    await new Promise(resolve => setImmediate(resolve));

    const generations = calls.filter(call => call[0] === 'generate');
    assert(generations.some(call => call[2] === 0), 'current chapter generation starts');
    assert(
      !generations.some(call => call[2] === 1),
      'sliding playback coordinator exclusively owns speculative chapters'
    );
    assert.strictEqual(
      calls.filter(call => call[0] === 'tts').length,
      1,
      'tier is resolved once for the complete response'
    );

    tts.emit('chunk:ready', {
      bookId: 'book',
      chapterIndex: 0,
      chunkIndex: 0,
      path: '/cache/book-0-0.mp3'
    });
    assert.deepStrictEqual(await firstInput, {
      value: {
        path: '/cache/book-0-0.mp3',
        chapterIndex: 0,
        lastInChapter: false
      },
      done: false
    });
    await iterator.return();
  });

  await test('continuous timeline records sample-accurate decoded chapter durations', async () => {
    const { orchestrator } = harness({ ready: false });
    const source = await orchestrator.prepareContinuousAudioStream({
      bookId: 'book',
      chapterIndex: 0,
      requestedTier: 'instant',
      sessionId: 'timeline-session',
      startOffsetSeconds: 2
    });
    source.onInputDecoded(
      { chapterIndex: 0, lastInChapter: true },
      4 * 24000 * 2,
      { skippedPcmBytes: 2 * 24000 * 2 }
    );
    const timeline = orchestrator.continuousTimeline('timeline-session');
    assert.deepStrictEqual(timeline.durations, [6, null]);
    assert.strictEqual(timeline.startOffsetSeconds, 2);
    assert.strictEqual(timeline.complete, false);
  });

  await test('continuous deep seek starts at the planned chunk instead of decoding the chapter prefix', async () => {
    const existing = {
      totalChunks: 3,
      textLength: 120,
      chunks: [
        { index: 0, status: 'ready', path: '/cache/chunk-0.mp3', textLength: 40 },
        { index: 1, status: 'ready', path: '/cache/chunk-1.mp3', textLength: 40 },
        { index: 2, status: 'ready', path: '/cache/chunk-2.mp3', textLength: 40 }
      ]
    };
    const { orchestrator, calls } = harness({
      manifest: existing,
      ready: false,
      seekPlan: {
        targetChunk: 2,
        chunkOffsetSeconds: 5,
        chunkStartSeconds: 20,
        logicalOffsetSeconds: 25,
        estimatedTotalDuration: 30
      }
    });
    const source = await orchestrator.prepareContinuousAudioStream({
      bookId: 'book',
      chapterIndex: 0,
      requestedTier: 'instant',
      sessionId: 'targeted-seek-session',
      startOffsetSeconds: 40
    });

    assert.strictEqual(source.startOffsetSeconds, 25);
    assert.strictEqual(source.decodeStartOffsetSeconds, 5);
    assert(calls.some(call =>
      call[0] === 'prioritize' && call[3] === 2 && call[4] === 'immediate'
    ));
    assert.deepStrictEqual(await source.iterateInputs().next(), {
      value: {
        path: '/cache/chunk-2.mp3',
        chapterIndex: 0,
        lastInChapter: true
      },
      done: false
    });
  });

  await test('continuous deep seek initially generates the estimated unrendered chunk', async () => {
    const { orchestrator, calls } = harness({
      ready: false,
      estimatedDuration: 100,
      splitChunks: ['first', 'second', 'third', 'fourth'],
      seekPlan: {
        targetChunk: 3,
        chunkOffsetSeconds: 0,
        chunkStartSeconds: 75,
        logicalOffsetSeconds: 75,
        estimatedTotalDuration: 100
      }
    });
    await orchestrator.prepareContinuousAudioStream({
      bookId: 'book',
      chapterIndex: 0,
      requestedTier: 'instant',
      startOffsetSeconds: 75
    });

    const generation = calls.find(call => call[0] === 'generate');
    assert(generation);
    assert.strictEqual(generation[6].priorityForChunk(3), 'immediate');
    assert.strictEqual(generation[6].priorityForChunk(0), 'background');
    if (generation[6].chunkIndexes) {
      assert.deepStrictEqual(generation[6].chunkIndexes, [3, 4]);
    }
  });

  await test('continuous stream clamps an explicit chapter-end limit', async () => {
    const { orchestrator } = harness({ ready: false });
    const source = await orchestrator.prepareContinuousAudioStream({
      bookId: 'book',
      chapterIndex: 0,
      endChapterIndex: 0
    });
    assert.strictEqual(source.endChapterIndex, 0);
  });

  await test('continuous streams preserve indexes and zero durations across structural and trailing empty chapters', async () => {
    const chapters = [
      { text: 'First playable chapter.' },
      { text: '', empty: true },
      { text: '   ' },
      { text: '***' },
      { text: 'Second playable chapter.' },
      { text: '', empty: true }
    ];
    const { orchestrator, calls } = harness({ chapters, audioReady: true });
    const source = await orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, sessionId: 'structural-session'
    });
    const inputs = [];
    for await (const input of source.iterateInputs()) {
      inputs.push(input);
      source.onInputDecoded(input, 3 * 24000 * 2);
    }
    assert.deepStrictEqual(inputs.map(input => input.chapterIndex), [0, 4]);
    assert(inputs.every(input => input.seekable && input.lastInChapter));
    assert.deepStrictEqual(calls.filter(call => call[0] === 'inspectAudio').map(call => call[2]), [0, 4]);
    const timeline = orchestrator.continuousTimeline('structural-session');
    assert.deepStrictEqual(timeline.durations, [3, 0, 0, 0, 3, 0]);
    assert.strictEqual(timeline.complete, true);
  });

  await test('continuous structural-only ranges complete without creating audio inputs', async () => {
    const { orchestrator, calls } = harness({ chapters: [{ text: '', empty: true }, { text: '   ' }] });
    const source = await orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, startOffsetSeconds: 10, sessionId: 'empty-session'
    });
    assert.strictEqual(source.decodeStartOffsetSeconds, 0);
    for await (const _input of source.iterateInputs()) assert.fail('empty chapter yielded audio');
    assert(!calls.some(call => call[0] === 'generate' || call[0] === 'inspectAudio'));
    assert.deepStrictEqual(orchestrator.continuousTimeline('empty-session').durations, [0, 0]);
    assert.strictEqual(orchestrator.continuousTimeline('empty-session').complete, true);
  });

  await test('continuous traversal skips terminal unspeakable text but surfaces other generation errors', async () => {
    for (const code of ['CHAPTER_UNSPEAKABLE', 'ENGINE_UNAVAILABLE']) {
      const { orchestrator, tts } = harness({ audioReadyByChapter: [true, false] });
      tts.generateChapter = async () => { throw Object.assign(new Error(code), { code }); };
      const source = await orchestrator.prepareContinuousAudioStream({
        bookId: 'book', chapterIndex: 0, sessionId: 'normalization-session'
      });
      const iterator = source.iterateInputs();
      const first = await iterator.next();
      source.onInputDecoded(first.value, 24000 * 2);
      if (code === 'CHAPTER_UNSPEAKABLE') {
        assert.strictEqual((await iterator.next()).done, true);
        assert.deepStrictEqual(orchestrator.continuousTimeline('normalization-session').durations, [1, 0]);
        assert.strictEqual(orchestrator.continuousTimeline('normalization-session').complete, true);
      } else {
        await assert.rejects(iterator.next(), { code });
        assert.strictEqual(orchestrator.continuousTimeline('normalization-session').complete, false);
      }
    }
  });

  await test('cancelled traversal does not prepare later chapters or complete its timeline', async () => {
    const { orchestrator, calls } = harness({ audioReady: true });
    const source = await orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, sessionId: 'cancelled-session'
    });
    const controller = new AbortController();
    const iterator = source.iterateInputs(controller.signal);
    const first = await iterator.next();
    source.onInputDecoded(first.value, 24000 * 2);
    controller.abort();
    await assert.rejects(iterator.next(), { name: 'AbortError' });
    assert.deepStrictEqual(calls.filter(call => call[0] === 'inspectAudio').map(call => call[2]), [0]);
    assert.strictEqual(orchestrator.continuousTimeline('cancelled-session').complete, false);
  });

  await test('skips the stream-open static check for chunks validated at generation', async () => {
    const existing = {
      totalChunks: 2,
      chunks: [{ index: 0, status: 'ready' }, { index: 1, status: 'ready' }]
    };
    const { orchestrator, calls, tts } = harness({ manifest: existing, ready: false });
    const checked = [];
    tts.chunkAudioValidated = async chunkPath => { checked.push(chunkPath); return true; };
    await orchestrator.prepareManifest({
      bookId: 'book', chapterIndex: 2, text: 'Long enough narration text for testing.', targetChunk: 1
    });
    assert.deepStrictEqual(checked, ['/cache/book-2-1.mp3']);
    assert(!calls.some(call => call[0] === 'inspectStatic'));

    // Unvalidated (e.g. legacy or reused) audio is still analyzed.
    tts.chunkAudioValidated = async () => false;
    await orchestrator.prepareManifest({
      bookId: 'book', chapterIndex: 3, text: 'Long enough narration text for testing.', targetChunk: 1
    });
    assert(calls.some(call => call[0] === 'inspectStatic' && call[1].endsWith('book-3-1.mp3')));
  });

  function runwayHarness({ readyTiming, nextTiming, durationSeconds = 27, nextStatus = 'generating' }) {
    const ready = { index: 0, status: 'ready', textLength: 400, path: '/cache/c0.mp3' };
    const next = { index: 1, status: nextStatus, textLength: 800 };
    const manifest = { totalChunks: 3, chunks: [ready, next, { index: 2, status: 'pending', textLength: 1600 }] };
    const context = harness({ manifest, ready: false, premium: false });
    const timings = new Map([[ready, readyTiming], [next, nextTiming]]);
    context.tts.chunkGenerationTiming = chunk => timings.get(chunk) || null;
    context.tts.readyChunkDurationSeconds = async () => durationSeconds;
    return { ...context, manifest, timings, ready, next };
  }

  await test('runway opens on one chunk when measured speed covers the next', async () => {
    const now = Date.now();
    const { orchestrator } = runwayHarness({
      readyTiming: { startedAt: now - 900, synthesisMs: 900 },
      nextTiming: { startedAt: now - 900, synthesisMs: null }
    });
    const status = await orchestrator.chapterAudioStatus({ bookId: 'book', chapterIndex: 0, startOffsetSeconds: 0 });
    assert.strictEqual(status.runwayReadyChunks, 1);
    assert.strictEqual(status.runwayRequiredChunks, 2);
    assert.strictEqual(status.runwayEarlyStart, true);
  });

  await test('runway early start stays granted for the manifest once given', async () => {
    const now = Date.now();
    const { orchestrator, timings, next } = runwayHarness({
      readyTiming: { startedAt: now - 900, synthesisMs: 900 },
      nextTiming: { startedAt: now - 900, synthesisMs: null }
    });
    assert.strictEqual((await orchestrator.chapterAudioStatus({
      bookId: 'book', chapterIndex: 0, startOffsetSeconds: 0
    })).runwayEarlyStart, true);
    // The next chunk is now far past its prediction. A media request that
    // follows the granted status poll must still agree with it.
    timings.set(next, { startedAt: now - 600000, synthesisMs: null });
    assert.strictEqual((await orchestrator.chapterAudioStatus({
      bookId: 'book', chapterIndex: 0, startOffsetSeconds: 0
    })).runwayEarlyStart, true);
  });

  await test('runway keeps the two-chunk rule without trustworthy speed evidence', async () => {
    const now = Date.now();
    const cases = [
      // Slower than real time: 30 s to make 27 s of audio.
      { readyTiming: { startedAt: now - 30000, synthesisMs: 30000 }, nextTiming: { startedAt: now - 1000, synthesisMs: null } },
      // Reused or adopted audio carries no timing.
      { readyTiming: null, nextTiming: { startedAt: now - 100, synthesisMs: null } },
      // The next chunk has not started synthesis.
      { readyTiming: { startedAt: now - 900, synthesisMs: 900 }, nextTiming: null },
      // The next chunk is not scheduled.
      { readyTiming: { startedAt: now - 900, synthesisMs: 900 }, nextTiming: null, nextStatus: 'pending' }
    ];
    for (const input of cases) {
      const { orchestrator } = runwayHarness(input);
      const status = await orchestrator.chapterAudioStatus({ bookId: 'book', chapterIndex: 0, startOffsetSeconds: 0 });
      assert.strictEqual(status.runwayEarlyStart, false, JSON.stringify(input));
    }
  });

  await test('a resumed continuous stream decodes from start + resume but keeps the logical start', async () => {
    // A `Range: bytes=N-` reconnect prepares the encode N seconds into the
    // stream. The timeline the client maps positions through must keep the
    // offset the first connection used, or every chapter position shifts.
    const { orchestrator, calls } = harness({ ready: false });
    // The first connection of the session, still decoding its first chapter.
    await orchestrator.prepareContinuousAudioStream({
      bookId: 'book',
      chapterIndex: 0,
      requestedTier: 'instant',
      sessionId: 'resume-session',
      startOffsetSeconds: 21.6
    });
    calls.length = 0;
    const source = await orchestrator.prepareContinuousAudioStream({
      bookId: 'book',
      chapterIndex: 0,
      requestedTier: 'instant',
      sessionId: 'resume-session',
      startOffsetSeconds: 21.6,
      resumeSeconds: 409.872
    });
    assert.strictEqual(source.resumeAccepted, true);
    const seek = calls.find(call => call[0] === 'planSeek');
    assert(seek, 'the seek plan is consulted for the resumed position');
    assert(Math.abs(seek[3] - (21.6 + 409.872)) < 1e-9, 'chunk selection uses start + resume');
    assert(Math.abs(source.decodeStartOffsetSeconds - (21.6 + 409.872)) < 1e-9);
    assert.strictEqual(source.resumeAppliedToDecodeStart, true);
    assert.strictEqual(source.startOffsetSeconds, 21.6, 'logical start is the first connection\'s');
    const timeline = orchestrator.continuousTimeline('resume-session');
    assert.strictEqual(timeline.startOffsetSeconds, 21.6);

    const plain = await orchestrator.prepareContinuousAudioStream({
      bookId: 'book',
      chapterIndex: 0,
      requestedTier: 'instant',
      sessionId: 'plain-session',
      startOffsetSeconds: 21.6
    });
    assert.strictEqual(plain.decodeStartOffsetSeconds, 21.6);
    assert.strictEqual(plain.startOffsetSeconds, 21.6);
  });

  await test('an abandoned or superseded continuous prepare never replaces the live session timeline', async () => {
    const gate = { promise: null, release: null };
    gate.promise = new Promise(resolve => { gate.release = resolve; });
    let holdNext = true;
    const { orchestrator } = harness({
      ready: false,
      beforeContext: async () => {
        if (!holdNext) return;
        holdNext = false;
        await gate.promise;
      }
    });
    // Session A disconnects while it prepares; B reuses the session id.
    const abandoned = new AbortController();
    const slow = orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, sessionId: 'shared-session', startOffsetSeconds: 0,
      signal: abandoned.signal
    });
    abandoned.abort();
    await orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, sessionId: 'shared-session', startOffsetSeconds: 12
    });
    assert.strictEqual(orchestrator.continuousTimeline('shared-session').startOffsetSeconds, 12);
    gate.release();
    await slow.catch(() => {});
    assert.strictEqual(orchestrator.continuousTimeline('shared-session').startOffsetSeconds, 12,
      'an aborted prepare must not register its timeline');

    // An older prepare that is not aborted still loses to a newer one.
    gate.promise = new Promise(resolve => { gate.release = resolve; });
    holdNext = true;
    const older = orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, sessionId: 'ordered-session', startOffsetSeconds: 0
    });
    await orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, sessionId: 'ordered-session', startOffsetSeconds: 30
    });
    gate.release();
    await older;
    assert.strictEqual(orchestrator.continuousTimeline('ordered-session').startOffsetSeconds, 30,
      'an older prepare must not replace a newer timeline');
  });

  await test('continuous chunks far ahead of the listener wait at look-ahead priority until the listener nears them', async () => {
    const { orchestrator, calls, tts } = harness({ ready: false });
    const source = await orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, requestedTier: 'instant'
    });
    let lead = 0;
    const leadWaiters = [];
    const transport = {
      leadSeconds: () => lead,
      waitForLeadBelow: (seconds, signal) => new Promise((resolve, reject) => {
        const waiter = { seconds, resolve };
        leadWaiters.push(waiter);
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })
    };
    const setLead = value => {
      lead = value;
      for (const waiter of leadWaiters.splice(0)) {
        if (lead < waiter.seconds) waiter.resolve(); else leadWaiters.push(waiter);
      }
    };
    const iterator = source.iterateInputs(undefined, transport);
    const priorities = index => calls
      .filter(call => call[0] === 'prioritize' && call[3] === index)
      .map(call => call[4]);
    // Startup: the listener has nothing yet, so the first chunk is urgent.
    const first = iterator.next();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(priorities(0), ['immediate']);
    tts.emit('chunk:ready', { bookId: 'book', chapterIndex: 0, chunkIndex: 0, path: '/c0.mp3' });
    await first;

    // The encoder is minutes ahead of what the listener fetched.
    setLead(280);
    calls.length = 0;
    const second = iterator.next();
    await new Promise(resolve => setImmediate(resolve));
    assert(!priorities(1).includes('immediate'), 'a chunk minutes ahead must not take immediate priority');
    assert(priorities(1).includes('lookahead'));

    // The listener catches up while the chunk is still pending.
    setLead(30);
    await new Promise(resolve => setImmediate(resolve));
    assert(priorities(1).includes('immediate'), 'a chunk the listener is about to need is promoted');
    tts.emit('chunk:ready', { bookId: 'book', chapterIndex: 0, chunkIndex: 1, path: '/c1.mp3' });
    await second;
    await iterator.return();
  });

  const threeChapterBook = () => [
    { title: 'One', type: 'chapter', text: 'Chapter one has enough narration to speak aloud.' },
    { title: 'Two', type: 'chapter', text: 'Chapter two has enough narration to speak aloud.' },
    { title: 'Three', type: 'chapter', text: 'Chapter three has enough narration to speak aloud.' }
  ];
  const pcmPerSecond = () => {
    const { MASTERING_POLICY } = require('../lib/audio-quality');
    return MASTERING_POLICY.sampleRate * MASTERING_POLICY.channels * 2;
  };

  await test('a continuous stream fails when its book is renumbered under it, and a rebuild evicts its timelines', async () => {
    const chapters = threeChapterBook();
    const { orchestrator } = harness({ chapters, audioReady: true });
    const source = await orchestrator.prepareContinuousAudioStream({ bookId: 'book', chapterIndex: 0, sessionId: 'renumbered' });
    const iterator = source.iterateInputs();
    assert.strictEqual((await iterator.next()).value.chapterIndex, 0);
    // A rebuild inserts a chapter: index 1 is now different text, and the
    // end index and timeline were computed for the old numbering.
    chapters.splice(1, 0, { title: 'Interlude', type: 'chapter', text: 'An interlude that was not in the book before.' });
    await assert.rejects(iterator.next(), error => error.statusCode === 410 && error.code === 'CHAPTER_STRUCTURE_CHANGED');

    // A chapter the stream would reach no longer exists.
    const shrinking = threeChapterBook();
    const shrunk = harness({ chapters: shrinking, audioReady: true });
    const short = (await shrunk.orchestrator.prepareContinuousAudioStream({ bookId: 'book', chapterIndex: 1 })).iterateInputs();
    await short.next();
    shrinking.pop();
    await assert.rejects(short.next(), error => error.code === 'CHAPTER_STRUCTURE_CHANGED');

    await orchestrator.prepareContinuousAudioStream({ bookId: 'other', chapterIndex: 0, sessionId: 'other-book' });
    assert.strictEqual(orchestrator.evictBookTimelines('book'), 1);
    assert.strictEqual(orchestrator.continuousTimeline('renumbered'), null);
    assert.notStrictEqual(orchestrator.continuousTimeline('other-book'), null, 'other books keep their timelines');
  });

  await test('a stream paused ahead of its listener rejects its next chunk after a re-chunk, but not after a resumed generation', async () => {
    const plan = (totalChunks, textLength) => ({
      totalChunks, textLength,
      chunks: Array.from({ length: totalChunks }, (_value, index) => ({ index, status: 'ready' }))
    });
    const open = async () => {
      const { orchestrator, tts } = harness({ chapters: threeChapterBook(), ready: false });
      const state = { manifest: plan(2, 80), textEpoch: 0 };
      tts.getChapterManifest = () => state.manifest;
      tts._chapterTextEpoch = () => state.textEpoch;
      const source = await orchestrator.prepareContinuousAudioStream({
        bookId: 'book', chapterIndex: 0, endChapterIndex: 0, requestedTier: 'instant'
      });
      const iterator = source.iterateInputs();
      assert.strictEqual((await iterator.next()).value.path, '/cache/book-0-0.mp3');
      return { state, iterator };
    };

    // The iterator is suspended at its yield (an HLS lead pause): no wait is
    // pending, so no cancellation event can reach it. A pronunciation repair
    // re-plans the chapter, and another listener regenerates it.
    const repaired = await open();
    repaired.state.textEpoch = 1;
    repaired.state.manifest = plan(3, 95);
    await assert.rejects(repaired.iterator.next(), error => error.statusCode === 410 && error.code === 'CHUNK_PLAN_CHANGED');

    // Same text epoch, different chunking (a chunk-size change).
    const resized = await open();
    resized.state.manifest = plan(3, 80);
    await assert.rejects(resized.iterator.next(), error => error.code === 'CHUNK_PLAN_CHANGED');

    // Resuming failed chunks installs a new manifest object for the same plan.
    const resumed = await open();
    resumed.state.manifest = plan(2, 80);
    const next = await resumed.iterator.next();
    assert.strictEqual(next.value.path, '/cache/book-0-1.mp3');
    assert.strictEqual(next.value.lastInChapter, true);

    // The single-chapter progressive source shares the same wait.
    const { orchestrator, tts } = harness({ ready: false });
    const state = { manifest: plan(2, 80) };
    tts.getChapterManifest = () => state.manifest;
    const progressive = await orchestrator.prepareAudioStream({ bookId: 'book', chapterIndex: 0, requestedTier: 'instant' });
    assert.strictEqual(await progressive.waitForChunk(0), '/cache/book-0-0.mp3');
    state.manifest = plan(4, 120);
    await assert.rejects(progressive.waitForChunk(1), error => error.code === 'CHUNK_PLAN_CHANGED');
  });

  await test('carried durations and resumes are tied to narration, chapter structure and text epoch', async () => {
    const refused = error => error.statusCode === 410 && error.code === 'CONTINUOUS_RESUME_UNAVAILABLE';
    const setup = () => {
      const chapters = threeChapterBook();
      const context = harness({ chapters, ready: false, audioReady: true });
      let epoch = 0;
      context.tts._chapterTextEpoch = () => epoch;
      const open = (sessionId, extra = {}) => context.orchestrator.prepareContinuousAudioStream({
        bookId: 'book', chapterIndex: 0, sessionId, requestedTier: 'instant', ...extra
      });
      const measure = async sessionId => (await open(sessionId)).onInputDecoded(
        { chapterIndex: 0, lastInChapter: true }, 100 * pcmPerSecond()
      );
      return { ...context, chapters, open, measure, bumpEpoch: () => { epoch += 1; } };
    };

    // Control: the same narration, structure and text resume and carry.
    const same = setup();
    await same.measure('same');
    assert.strictEqual((await same.open('same', { resumeSeconds: 30, requireResume: true })).resumeAccepted, true);
    assert.strictEqual(same.orchestrator.continuousTimeline('same').durations[0], 100);

    // A different narrator: the held bytes are another voice's audio.
    const voice = setup();
    await voice.measure('voice');
    await assert.rejects(voice.open('voice', { requestedTier: 'premium', resumeSeconds: 30, requireResume: true }), refused);
    await voice.open('voice', { requestedTier: 'premium' });
    assert.strictEqual(voice.orchestrator.continuousTimeline('voice').durations[0], null,
      'another voice\'s chapter length is not carried');

    // A text change (pronunciation repair) re-narrates the chapter.
    const text = setup();
    await text.measure('text');
    text.bumpEpoch();
    await assert.rejects(text.open('text', { resumeSeconds: 30, requireResume: true }), refused);
    await text.open('text');
    assert.strictEqual(text.orchestrator.continuousTimeline('text').durations[0], null);

    // A metadata refresh changed the chapter structure.
    const structure = setup();
    await structure.measure('structure');
    structure.chapters[2].title = 'Three (revised)';
    await assert.rejects(structure.open('structure', { resumeSeconds: 30, requireResume: true }), refused);
    await structure.open('structure');
    assert.strictEqual(structure.orchestrator.continuousTimeline('structure').durations[0], null);
    assert.ok(structure.orchestrator.continuousTimeline('structure').chapterStructureKey);
  });

  await test('continuous timelines are scoped to the owner that created them', async () => {
    const { orchestrator } = harness({ chapters: threeChapterBook(), audioReady: true });
    const source = await orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, sessionId: 'guessable', ownerKey: 'account:a', startOffsetSeconds: 12
    });
    source.onInputDecoded({ chapterIndex: 0, lastInChapter: true }, 100 * pcmPerSecond());
    assert.strictEqual(orchestrator.continuousTimeline('guessable', 'account:a').durations[0], 100);
    assert.strictEqual(orchestrator.continuousTimeline('guessable', 'account:b'), null,
      'another owner cannot read it by session id');
    assert.strictEqual(orchestrator.continuousTimeline('guessable'), null);

    // Another owner reusing the id neither replaces it nor resumes from it.
    await assert.rejects(orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, sessionId: 'guessable', ownerKey: 'account:b', resumeSeconds: 30, requireResume: true
    }), error => error.code === 'CONTINUOUS_RESUME_UNAVAILABLE');
    await orchestrator.prepareContinuousAudioStream({
      bookId: 'book', chapterIndex: 0, sessionId: 'guessable', ownerKey: 'account:b', startOffsetSeconds: 40
    });
    assert.strictEqual(orchestrator.continuousTimeline('guessable', 'account:a').startOffsetSeconds, 12);
    assert.strictEqual(orchestrator.continuousTimeline('guessable', 'account:b').startOffsetSeconds, 40);
  });

  console.log(`playback-orchestrator tests: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})();

