'use strict';

// A download through the real coordinator, chunk worker, queue and journal,
// against an engine that refuses. The cause must reach the coordinator, a
// deadline must survive a restart, and asking again must really ask again.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const ChunkedTTS = require('../lib/chunked-tts');
const GenerationJournal = require('../lib/generation-journal');
const TTSQueue = require('../lib/tts-queue');
const { GENERATION_ORIGIN } = require('../lib/audio-generation-intent');
const { createOfflinePreparationCoordinator } = require('../lib/offline-preparation-coordinator');

const VOICE = 'kokoro:af_heart';
let passed = 0;
let failed = 0;

(async () => {
  const wav = await fs.readFile(path.join(__dirname, '../tts-benchmark-samples/kokoro-af-heart.wav'));
  const text = 'The sea was calm when Mara reached the harbor, and the lamps along the pier were already lit for the evening boats.';
  let answer = null;
  let requests = 0;
  const server = http.createServer(async (req, res) => {
    req.resume();
    requests += 1;
    const refusal = answer?.(requests);
    if (refusal) return res.writeHead(refusal.status, refusal.headers || {}).end(refusal.body || '');
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length }).end(wav);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.env.KOKORO_TTS_URL = `http://127.0.0.1:${server.address().port}`;
  delete process.env.KOKORO_GPU_URL;

  // The recovery that runs when an engine answers again, as the server has it.
  const source = await fs.readFile(path.join(__dirname, '../server.js'), 'utf8');
  const from = source.indexOf('async function resumeChapterErrors(');
  const engineRecovered = new Function('loadJSON', 'BOOKS_FILE', 'deletedBookIds', 'getChaptersCached', 'ChunkedTTS', 'GENERATION_ORIGIN',
    `${source.slice(from, source.indexOf('async function engineResumeTick('))}; return resumeChapterErrors;`)(
    async () => ({ book: { path: 'book' } }), '', new Set(), async () => [{ text }, { text }, { text }], ChunkedTTS, GENERATION_ORIGIN);

  // One running server: its own memory over a shared data directory.
  function start(dir) {
    const journal = new GenerationJournal(path.join(dir, 'journal.json'));
    const queue = new TTSQueue({ maxConcurrent: 1, timeout: 8000, cacheDir: dir });
    const worker = new ChunkedTTS(dir, queue, {
      variantKeyProvider: () => 'fixture', voiceProvider: () => VOICE, generationJournal: journal
    });
    const ready = new Set();
    const coordinator = createOfflinePreparationCoordinator({
      stateStore: journal,
      getBookChapters: async bookId => ({ book: { id: bookId }, chapters: [{ text }, { text }, { text }] }),
      preparationIdentity: async () => ({ sourceVariantKey: 'fixture', packageVariantKey: 'fixture:br48k' }),
      chapterStatus: async ({ chapterIndex }) => ({ ready: ready.has(chapterIndex), size: 1 }),
      prepareChapter: async ({ bookId, chapterIndex, priority, origin, requestId, signal }) => {
        await worker.generateChapter(bookId, chapterIndex, text, 'en', priority, { origin, requestId, signal, voice: VOICE });
        // The engine can refuse before anyone waits for the chapter.
        await sleep(150);
        await worker.waitForChapter(bookId, chapterIndex, { signal });
        ready.add(chapterIndex);
      },
      discardRequest: requestId => journal.removeChaptersForRequest(requestId),
      forgetFailures: ({ bookId, sourceVariantKey }) => journal.clearBookQuarantine(bookId, sourceVariantKey),
      retryDelaysMs: [60_000, 300_000]
    });
    return { journal, queue, worker, coordinator };
  }

  async function test(name, run) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-provider-'));
    requests = 0;
    try {
      await run(dir);
      passed += 1;
      console.log(`  ✓ ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`  ✗ ${name}\n    ${error.stack}`);
    } finally {
      await sleep(50);
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  await test('a refused narrator stops the book after one request', async dir => {
    answer = () => ({ status: 400, body: 'Invalid voice' });
    const { coordinator } = start(dir);
    await coordinator.request('book');
    await coordinator.waitForIdle('book');
    assert.equal((await coordinator.status('book')).state, 'error');
    assert.equal(requests, 1);
  });

  await test('asking again after the cause is corrected narrates; a restart alone does not', async dir => {
    answer = () => ({ status: 401, body: 'authentication failed' });
    const { coordinator } = start(dir);
    await coordinator.request('book');
    await coordinator.waitForIdle('book');
    assert.equal((await coordinator.status('book')).state, 'error');
    answer = null;
    requests = 0;
    const next = start(dir);
    await next.worker.resumePendingChapters({ recoverAllVariants: true, heldRequests: await next.coordinator.heldRequests() });
    await next.coordinator.restore();
    await next.coordinator.waitForIdle('book');
    assert.equal(requests, 0);
    await next.coordinator.request('book');
    await next.coordinator.waitForIdle('book');
    assert.equal((await next.coordinator.status('book')).state, 'ready');
  });

  await test('the time a provider asks for is kept, also across a restart', async dir => {
    answer = () => ({ status: 429, headers: { 'Retry-After': '120' } });
    const asked = Date.now();
    const { coordinator, journal } = start(dir);
    await coordinator.request('book');
    await coordinator.waitForIdle('book');
    const { retryAt, requestId } = await journal.getOfflinePreparation('book');
    assert.ok(retryAt >= asked + 119_000, `${retryAt - asked} ms`);
    answer = null;
    requests = 0;
    const next = start(dir);
    const held = await next.coordinator.heldRequests();
    assert.deepEqual([...held], [requestId]);
    let report = await next.worker.resumePendingChapters({ recoverAllVariants: true, heldRequests: held });
    await next.coordinator.restore();
    await sleep(300);
    assert.deepEqual([report.resumed.length, requests], [0, 0]);

    // A listener who also wants the chapter does not wait for the download.
    const [chapter] = await next.journal.listChapters();
    await next.journal.addChapterClaim({ ...chapter, origin: 'playback', requestId: 'listener', priority: 'background' });
    report = await next.worker.resumePendingChapters({ recoverAllVariants: true, heldRequests: held });
    assert.equal(report.resumed.length, 1);
    assert.deepEqual(report.resumed[0].entry.claims.map(claim => claim.requestId), ['listener']);
    await next.worker.waitForChapter('book', chapter.chapterIndex);
    await coordinator.cancel('book', { remove: true });
    await next.coordinator.cancel('book', { remove: true });
  });

  await test('an engine that answers again leaves a waiting download alone, and still helps a listener', async dir => {
    answer = () => ({ status: 429, headers: { 'Retry-After': '120' } });
    const { coordinator, journal, worker } = start(dir);
    await coordinator.request('book');
    await coordinator.waitForIdle('book');
    const [failed] = worker.listChaptersWithErrors();
    requests = 0;
    await engineRecovered(worker, VOICE, 'book', failed.chapterIndex);
    await sleep(300);
    assert.equal(requests, 0);
    const claims = () => journal.listChapters().then(list => list.flatMap(chapter => chapter.claims));
    assert.ok((await claims()).every(claim => claim.requestId));

    answer = () => ({ status: 503 });
    const listening = { origin: 'playback', requestId: 'listener', voice: VOICE };
    await worker.generateChapter('book', failed.chapterIndex, text, 'en', 'immediate', listening);
    await worker.waitForChapter('book', failed.chapterIndex).catch(() => {});
    answer = null;
    requests = 0;
    await engineRecovered(worker, VOICE, 'book', failed.chapterIndex);
    assert.ok((await claims()).every(claim => claim.requestId), 'no work in no one’s name');
    await worker.waitForChapter('book', failed.chapterIndex);
    assert.ok(requests > 0);
    await coordinator.cancel('book', { remove: true });
  });

  await test('a listener waits out a short refusal instead of failing', async dir => {
    answer = count => count === 1 ? { status: 503, headers: { 'Retry-After': '1' } } : null;
    const { queue } = start(dir);
    const job = await queue.enqueue({ text, voice: VOICE, priority: 'immediate', outputPath: path.join(dir, 'now.mp3') });
    await queue.waitFor(job);
    assert.equal(requests, 2);
  });

  server.close();
  console.log(`offline-provider-failures tests: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
