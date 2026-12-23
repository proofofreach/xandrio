#!/usr/bin/env node
'use strict';

const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let passed = 0;
let failed = 0;
async function test(name, callback) {
  try {
    await callback();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ✗ ${name}\n    ${error.stack || error}`);
  }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 5));

(async () => {
  const { createWarmStart } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/features/warm-start.js')));

  function harness(overrides = {}) {
    const events = new EventTarget();
    const calls = { warmed: [], released: 0, details: [] };
    const state = { visible: true, idle: true, clock: 0, library: { id: 'b1', title: 'One' }, streams: true };
    const warm = createWarmStart({
      events,
      delayMs: 0,
      now: () => state.clock,
      isVisible: () => state.visible,
      isIdle: () => state.idle,
      getLikelyBook: () => ({ bookId: 'b1', chapterIndex: 3, startOffsetSeconds: 12, streams: state.streams }),
      getLibraryBook: () => state.library,
      fetchDetails: async (bookId, signal) => { calls.details.push(signal); return { book: { id: bookId } }; },
      getPlayer: () => ({
        warmStart: async (...args) => { calls.warmed.push(args.slice(0, 3)); },
        releaseWarmStart: () => { calls.released++; }
      }),
      ...overrides
    });
    const emit = (type, detail) => events.dispatchEvent(Object.assign(new Event(type), { detail }));
    return { warm, calls, state, emit };
  }

  await test('the first library render warms the likely book once', async () => {
    const { warm, calls, emit } = harness();
    emit('xandrio:libraryloaded');
    emit('xandrio:libraryloaded');
    await settle();
    emit('xandrio:libraryloaded');
    await settle();
    assert.deepStrictEqual(calls.warmed, [['b1', 3, 12]]);
    emit('xandrio:viewchange', { view: 'player' });
    assert.deepStrictEqual(await warm.claim('b1'), { book: { id: 'b1' } });
    assert.strictEqual(calls.released, 0, 'the player keeps the stream for the load that follows');
    assert.strictEqual(warm.claim('b1'), null, 'details are used once');
  });

  await test('nothing is warmed while hidden, busy or without a book in progress', async () => {
    for (const prepare of [h => { h.state.visible = false; }, h => { h.state.idle = false; }]) {
      const h = harness();
      prepare(h);
      h.emit('xandrio:libraryloaded');
      await settle();
      assert.strictEqual(h.calls.details.length + h.calls.warmed.length, 0);
    }
    const none = harness({ getLikelyBook: () => null });
    none.emit('xandrio:libraryloaded');
    await settle();
    assert.strictEqual(none.calls.details.length, 0);
  });

  await test('a downloaded chapter fetches only the details', async () => {
    const { calls, state, emit } = harness();
    state.streams = false;
    emit('xandrio:libraryloaded');
    await settle();
    assert.strictEqual(calls.details.length, 1);
    assert.strictEqual(calls.warmed.length, 0);
  });

  await test('another book, another screen or a hidden page ends the guess', async () => {
    const ends = [
      h => assert.strictEqual(h.warm.claim('b2'), null),
      h => h.emit('xandrio:viewchange', { view: 'settings' }),
      h => { h.state.visible = false; h.emit('visibilitychange'); },
      h => h.warm.release()
    ];
    for (const end of ends) {
      const h = harness();
      h.emit('xandrio:libraryloaded');
      await settle();
      end(h);
      assert.strictEqual(h.calls.released, 1);
      assert.ok(h.calls.details[0].aborted);
      assert.strictEqual(h.warm.claim('b1'), null);
    }
  });

  await test('old or changed details are fetched again', async () => {
    for (const change of [
      state => { state.clock = 3 * 60 * 1000; },
      state => { state.library = { id: 'b1', title: 'Renamed' }; }
    ]) {
      const { warm, state, emit } = harness();
      emit('xandrio:libraryloaded');
      await settle();
      change(state);
      assert.strictEqual(warm.claim('b1'), null);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
