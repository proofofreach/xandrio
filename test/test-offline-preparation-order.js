// Offline preparation: the listener's chapter first, one bad chapter never
// stops a book, and status tells the device what is really prepared.
const assert = require('assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const GenerationJournal = require('../lib/generation-journal');
const { createOfflinePreparationCoordinator } = require('../lib/offline-preparation-coordinator');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'offline-order-'));
  try {
    await fn(new GenerationJournal(path.join(dir, 'state.json')), path.join(dir, 'state.json'));
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${error.stack}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
async function eventually(check) {
  const deadline = Date.now() + 3000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
function deferred() {
  let resolve;
  return { promise: new Promise(done => { resolve = done; }), resolve: value => resolve(value) };
}

// A narrator over `count` chapters. `packaged` is the disk: it outlives a coordinator.
function setup(journal, { count = 5, packaged = new Set(), narrate = async () => {}, finalize = async () => {}, ...options } = {}) {
  const narrated = [];
  const coordinator = createOfflinePreparationCoordinator({
    stateStore: journal,
    getBookChapters: async bookId => ({
      book: { id: bookId }, chapters: Array.from({ length: count }, () => ({ text: 'x'.repeat(5000) }))
    }),
    chapterStatus: async ({ chapterIndex }) => ({
      ready: packaged.has(chapterIndex), size: packaged.has(chapterIndex) ? 100 : 0, totalChunks: 1, readyChunks: 0
    }),
    prepareChapter: async request => {
      narrated.push(request.chapterIndex);
      await narrate(request);
      return {};
    },
    finalizeChapter: async request => {
      await finalize(request);
      packaged.add(request.chapterIndex);
    },
    ...options
  });
  return { coordinator, narrated, packaged };
}

(async () => {
  await test('narrates from the listener chapter to the end, then the start', async journal => {
    const { coordinator, narrated } = setup(journal);
    await coordinator.request('book', { startChapter: 3 });
    await coordinator.waitForIdle('book');
    assert.deepStrictEqual(narrated, [3, 4, 0, 1, 2]);
    const record = await journal.getOfflinePreparation('book');
    assert.deepStrictEqual([record.state, record.nextChapter, record.readyChapters, record.preparedBytes], ['ready', 5, 5, 500]);
  });

  await test('the durable record stays readable by the previous release while chapters are out of order', async journal => {
    const gate = deferred();
    const { coordinator, packaged } = setup(journal, { narrate: ({ chapterIndex }) => chapterIndex === 0 ? gate.promise : null });
    await coordinator.request('book', { startChapter: 3 });
    await eventually(async () => (await journal.getOfflinePreparation('book')).preparedChapters === 2);
    const record = await journal.getOfflinePreparation('book');
    assert.deepStrictEqual([record.nextChapter, record.readyChapters, record.preparedBytes], [0, 0, 0]);
    const status = await coordinator.status('book');
    assert.strictEqual(status.readyChapters, 2, 'the device hears about every prepared chapter');
    assert.strictEqual(status.bytesPrepared, 200);
    assert.strictEqual(status.percent, 40);
    gate.resolve();
    await coordinator.waitForIdle('book');
    assert.strictEqual(packaged.size, 5);
    assert.notStrictEqual((await coordinator.status('book')).revision, status.revision);
  });

  await test('a chapter that cannot be inspected does not stop the ones after it', async journal => {
    const packaged = new Set();
    const { coordinator, narrated } = setup(journal, {
      packaged, retryDelaysMs: [],
      chapterStatus: async ({ chapterIndex }) => {
        if (chapterIndex === 2) throw new Error('unreadable sidecar');
        return { ready: packaged.has(chapterIndex), size: 100, totalChunks: 1, readyChunks: 0 };
      }
    });
    await coordinator.request('book');
    await coordinator.waitForIdle('book');
    assert.deepStrictEqual(narrated, [0, 1, 3, 4]);
    assert.deepStrictEqual((await coordinator.status('book')).failedChapters, [2]);
  });

  await test('a narrator that is not valid stops the book at once', async journal => {
    const { coordinator, narrated } = setup(journal, { count: 8, narrate: async () => { throw new Error('Invalid voice'); } });
    await coordinator.request('book');
    await coordinator.waitForIdle('book').catch(() => {});
    assert.strictEqual((await coordinator.status('book')).state, 'error');
    assert.ok(narrated.length <= 2, `${narrated.length} chapters tried`);
  });

  await test('an earlier request that loads slowly does not replace a later place', async journal => {
    const slow = deferred();
    const hold = deferred();
    let loads = 0;
    const { coordinator } = setup(journal, {
      narrate: () => hold.promise,
      getBookChapters: async bookId => {
        loads += 1;
        if (loads === 1) await slow.promise;
        return { book: { id: bookId }, chapters: Array.from({ length: 5 }, () => ({ text: 'x' })) };
      }
    });
    const earlier = coordinator.request('book', { startChapter: 1 });
    await coordinator.request('book', { startChapter: 3 });
    slow.resolve();
    await earlier;
    assert.strictEqual((await journal.getOfflinePreparation('book')).startChapter, 3);
    hold.resolve();
    await coordinator.waitForIdle('book');
  });

  await test('a new place applies at the next chapter; a request without one keeps it', async journal => {
    const gate = deferred();
    const { coordinator, narrated } = setup(journal, { count: 6, narrate: ({ chapterIndex }) => chapterIndex === 1 ? gate.promise : null });
    await coordinator.request('book', { startChapter: 1 });
    await eventually(() => narrated.includes(1));
    await coordinator.request('book', { startChapter: 4 });
    await coordinator.request('book');
    gate.resolve();
    await coordinator.waitForIdle('book');
    assert.deepStrictEqual(narrated, [1, 4, 5, 0, 2, 3]);
  });

  await test('a restart keeps the place and narrates nothing twice', async (journal, file) => {
    const gate = deferred();
    const first = setup(journal, { narrate: ({ chapterIndex }) => chapterIndex === 4 ? gate.promise : null });
    await first.coordinator.request('book', { startChapter: 3 });
    await eventually(async () => (await journal.getOfflinePreparation('book')).preparedChapters === 1);
    const next = setup(new GenerationJournal(file), { packaged: new Set([3]) });
    await next.coordinator.restore();
    await next.coordinator.waitForIdle('book');
    assert.deepStrictEqual(next.narrated, [4, 0, 1, 2]);
  });

  await test('one chapter that cannot be narrated leaves the rest prepared and names itself', async (journal, file) => {
    const broken = async ({ chapterIndex }) => { if (chapterIndex === 1) throw new Error('bad chapter (422)'); };
    const { coordinator, narrated, packaged } = setup(journal, { narrate: broken, retryDelaysMs: [1, 1] });
    await coordinator.request('book');
    await eventually(async () => (await journal.getOfflinePreparation('book')).state === 'error');
    assert.deepStrictEqual([...packaged].sort(), [0, 2, 3, 4]);
    assert.deepStrictEqual(narrated, [0, 1, 2, 3, 4], 'a permanent failure is not repeated');
    const status = await coordinator.status('book');
    assert.deepStrictEqual([status.state, status.readyChapters, status.failedChapters], ['error', 4, [1]]);
    // A restart must not begin the same failure again.
    const next = setup(new GenerationJournal(file), { packaged, narrate: broken });
    await next.coordinator.restore();
    await next.coordinator.waitForIdle('book');
    assert.deepStrictEqual(next.narrated, []);
    // The listener asking again does.
    await next.coordinator.request('book', { ownerId: 'phone' });
    await next.coordinator.waitForIdle('book');
    assert.deepStrictEqual(next.narrated, [1]);
  });

  await test('a packaging failure also leaves the rest of the book alone', async journal => {
    let failures = 0;
    const { coordinator, packaged } = setup(journal, {
      finalize: async ({ chapterIndex }) => { if (chapterIndex === 2 && failures++ < 1) throw new Error('ffmpeg exited with code 1'); },
      retryDelaysMs: [1]
    });
    await coordinator.request('book');
    await eventually(async () => (await journal.getOfflinePreparation('book')).state === 'ready');
    assert.strictEqual(packaged.size, 5);
  });

  await test('transient failures are retried after the other chapters, a bounded number of times', async (journal, file) => {
    const { coordinator, narrated } = setup(journal, {
      narrate: async ({ chapterIndex }) => { if (chapterIndex === 0) throw new Error('engine busy (503)'); }, retryDelaysMs: [1, 1]
    });
    await coordinator.request('book');
    await eventually(async () => (await journal.getOfflinePreparation('book')).state === 'error');
    assert.deepStrictEqual(narrated, [0, 1, 2, 3, 4, 0, 0]);
    const next = setup(new GenerationJournal(file), {});
    await next.coordinator.restore();
    await next.coordinator.waitForIdle('book');
    assert.deepStrictEqual(next.narrated, [], 'the budget survives a restart');
  });

  await test('an engine that is down does not spend every chapter budget', async journal => {
    let down = true;
    const { coordinator, narrated } = setup(journal, {
      count: 12, narrate: async () => { if (down) throw new Error('fetch failed'); }, retryDelaysMs: [30, 30]
    });
    await coordinator.request('book');
    await eventually(() => narrated.length === 3);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.strictEqual(narrated.length, 3);
    down = false;
    await eventually(async () => (await journal.getOfflinePreparation('book')).state === 'ready');
  });

  await test('three chapters that fail in a row do not hide the ones after them', async (journal, file) => {
    for (const [kind, error, delays] of [
      ['permanent', () => Object.assign(new Error('no words'), { status: 422 }), []],
      ['passing', () => new Error('engine hiccup'), [1, 1]]
    ]) {
      const narrate = async ({ chapterIndex }) => { if (chapterIndex < 3) throw error(); };
      const packaged = new Set();
      const first = setup(journal, { count: 7, packaged, retryDelaysMs: delays, narrate });
      await first.coordinator.request(kind);
      await eventually(async () => (await journal.getOfflinePreparation(kind)).state === 'error');
      assert.deepStrictEqual([...packaged].sort(), [3, 4, 5, 6], kind);
      assert.deepStrictEqual((await first.coordinator.status(kind)).failedChapters.sort(), [0, 1, 2], kind);
      const second = setup(new GenerationJournal(file), { count: 7, packaged, retryDelaysMs: delays, narrate });
      await second.coordinator.restore();
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.deepStrictEqual(second.narrated, [], `${kind}: a restart gives no new attempts`);
    }
  });

  await test('a restart in the middle keeps the attempts already spent', async (journal, file) => {
    const narrate = async ({ chapterIndex, signal }) => {
      if (chapterIndex === 0) throw Object.assign(new Error('no words'), { status: 422 });
      if (chapterIndex === 1) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))));
    };
    await setup(journal, { narrate }).coordinator.request('book');
    await eventually(async () => (await journal.getOfflinePreparation('book')).failures?.length === 1);
    const record = await journal.getOfflinePreparation('book');
    await journal.putOfflinePreparation({ ...record, state: 'error' });
    const second = setup(new GenerationJournal(file));
    await second.coordinator.restore();
    await second.coordinator.waitForIdle('book');
    assert.deepStrictEqual(second.narrated, [1, 2, 3, 4]);
  });

  await test('a place asked for while a chapter is narrated survives a restart', async (journal, file) => {
    const gates = { 1: deferred(), 4: deferred() };
    const packaged = new Set();
    const first = setup(journal, { packaged, narrate: ({ chapterIndex }) => gates[chapterIndex]?.promise });
    await first.coordinator.request('book', { startChapter: 1 });
    await eventually(() => first.narrated.length === 1);
    await first.coordinator.request('book', { startChapter: 4 });
    gates[1].resolve();
    await eventually(() => first.narrated.includes(4));
    await eventually(() => packaged.has(1));
    const second = setup(new GenerationJournal(file), { packaged });
    await second.coordinator.restore();
    await second.coordinator.waitForIdle('book');
    assert.deepStrictEqual(second.narrated, [4, 0, 2, 3]);
    gates[4].resolve();
    await first.coordinator.waitForIdle('book');
  });

  await test('a restart and an additional owner respect the existing retry deadline', async (journal, file) => {
    const down = async () => { throw Object.assign(new Error('busy'), { retryAt: Date.now() + 120000 }); };
    const first = setup(journal, { count: 1, narrate: down, retryDelaysMs: [60000] });
    await first.coordinator.request('book', { ownerId: 'a' });
    await first.coordinator.waitForIdle('book');
    const record = await journal.getOfflinePreparation('book');
    assert(record.retryAt > Date.now() + 100000, 'provider delay must survive the journal');
    assert.equal((await first.coordinator.status('book')).state, 'waiting');
    const second = setup(new GenerationJournal(file), { count: 1, retryDelaysMs: [60000] });
    await second.coordinator.restore();
    await second.coordinator.request('book', { ownerId: 'b' });
    await second.coordinator.waitForIdle('book');
    assert.deepStrictEqual(second.narrated, []);
    assert.equal((await journal.getOfflinePreparation('book')).retryAt, record.retryAt);
    await second.coordinator.cancel('book', { remove: true });
    await first.coordinator.cancel('book', { remove: true });
    await journal.putOfflinePreparation({ ...record, retryAt: Date.now() - 1 });
    const after = setup(new GenerationJournal(file), { count: 1, retryDelaysMs: [60000] });
    await after.coordinator.restore();
    await after.coordinator.waitForIdle('book');
    assert.deepStrictEqual(after.narrated, [0]);
    assert.equal((await journal.getOfflinePreparation('book')).retryAt, 0);
  });

  await test('storage, authentication and configuration stops need an explicit retry', async (journal, file) => {
    for (const reason of [
      { code: 'ENOSPC' }, { httpStatus: 403 }, { httpStatus: 404 },
      { code: 'EACCES' }, { code: 'ENOENT', syscall: 'spawn ffmpeg' }
    ]) {
      const first = setup(journal, { narrate: async () => { throw Object.assign(new Error('blocked'), reason); } });
      await first.coordinator.request('book');
      await first.coordinator.waitForIdle('book');
      assert.deepStrictEqual(first.narrated, [0]);
      const second = setup(new GenerationJournal(file));
      await second.coordinator.restore();
      await second.coordinator.waitForIdle('book');
      assert.deepStrictEqual(second.narrated, []);
      await second.coordinator.request('book');
      await second.coordinator.waitForIdle('book');
      assert.equal((await journal.getOfflinePreparation('book')).state, 'ready');
      await second.coordinator.cancel('book', { remove: true });
    }
  });

  await test('an exhausted audio validation budget never loops at the chapter level', async journal => {
    const { coordinator, narrated } = setup(journal, {
      narrate: async ({ chapterIndex }) => {
        if (chapterIndex === 0) throw Object.assign(new Error('bad take'), { code: 'NANO_AUDIO_STATIC' });
      }, retryDelaysMs: [1, 1]
    });
    await coordinator.request('book');
    await eventually(async () => (await journal.getOfflinePreparation('book')).state === 'error');
    assert.deepStrictEqual(narrated, [0, 1, 2, 3, 4]);
  });

  await test('a replacement text gets its own attempts on restart', async (journal, file) => {
    const first = setup(journal, {
      count: 1, preparationIdentity: () => ({ sourceTextRevision: 'old' }),
      narrate: async () => { throw Object.assign(new Error('invalid text'), { status: 422 }); }
    });
    await first.coordinator.request('book');
    await first.coordinator.waitForIdle('book');
    const second = setup(new GenerationJournal(file), {
      count: 1, preparationIdentity: () => ({ sourceTextRevision: 'new' })
    });
    await second.coordinator.restore();
    await second.coordinator.waitForIdle('book');
    assert.deepStrictEqual(second.narrated, [0]);
    assert.equal((await journal.getOfflinePreparation('book')).state, 'ready');
  });

  await test('a full disk stops the title at once', async journal => {
    const { coordinator, narrated } = setup(journal, {
      narrate: async () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); }, retryDelaysMs: [1, 1]
    });
    await coordinator.request('book');
    await coordinator.waitForIdle('book');
    assert.deepStrictEqual(narrated, [0]);
    assert.strictEqual((await journal.getOfflinePreparation('book')).state, 'error');
  });

  await test('cancelling during the wait for a retry stops it', async journal => {
    const { coordinator, narrated } = setup(journal, {
      narrate: async ({ chapterIndex }) => { if (chapterIndex === 0) throw new Error('engine busy (503)'); }, retryDelaysMs: [40]
    });
    await coordinator.request('book', { ownerId: 'a' });
    await eventually(() => narrated.length === 5);
    await coordinator.waitForIdle('book');
    await coordinator.cancel('book', { ownerId: 'a', remove: true });
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.strictEqual(narrated.length, 5);
    assert.ok(!await journal.getOfflinePreparation('book'));
  });

  await test('ready is reported only after the ready commit, to the owners in it', async journal => {
    const gate = deferred();
    let blocked = false;
    let told = null;
    const { coordinator } = setup(journal, {
      count: 2,
      beforeReadyCommit: async () => { blocked = true; await gate.promise; },
      onReady: async event => { told = event.record.owners; }
    });
    await coordinator.request('book', { ownerId: 'a' });
    await coordinator.request('book', { ownerId: 'b' });
    await eventually(() => blocked);
    assert.strictEqual((await coordinator.status('book')).state, 'preparing');
    await coordinator.cancel('book', { ownerId: 'a', remove: true });
    gate.resolve();
    await eventually(() => told);
    assert.deepStrictEqual(told, ['b']);
  });

  await test('a rough time left appears after enough narration and goes away when it stalls', async journal => {
    let clock = 1_000_000;
    const gate = deferred();
    const { coordinator, narrated } = setup(journal, {
      count: 6, now: () => clock,
      narrate: async ({ chapterIndex }) => { if (chapterIndex === 3) return gate.promise; clock += 60_000; }
    });
    await coordinator.request('book');
    await eventually(() => narrated.includes(3));
    await eventually(async () => (await coordinator.status('book')).readyChapters === 3);
    assert.strictEqual((await coordinator.status('book')).narrationSecondsLeft, 180);
    clock += 20 * 60_000;
    assert.strictEqual((await coordinator.status('book')).narrationSecondsLeft, null);
    gate.resolve();
    await coordinator.waitForIdle('book');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
