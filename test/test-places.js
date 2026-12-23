'use strict';

// Places, the sleep-timer stop and the restored view (public/js/places.mjs),
// and the player's page colour (public/js/util/cover-ground.mjs).
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const load = file => import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', file)).href);

let passed = 0;
let failed = 0;
async function test(name, run) {
  const store = new Map();
  globalThis.localStorage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: key => { store.delete(key); },
    key: index => [...store.keys()][index] ?? null,
    get length() { return store.size; }
  };
  try {
    await run(store);
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed++;
    console.error(`  ✗ ${name}\n    ${error.stack}`);
  }
}

(async () => {
  const places = await load('places.mjs');
  const { coverGround, contrastRatio, secondaryOn } = await load('util/cover-ground.mjs');
  const book = { id: 'b1', chapterStructureKey: 'v1' };
  const jump = (chapterIndex, seconds, at) => places.recordPlace('me', book, { reason: 'jump', chapterIndex, seconds, at });

  await test('places are newest first, limited, and one per spot', () => {
    for (let i = 0; i < 20; i++) jump(i, 100, i + 1);
    let list = places.listPlaces('me', book);
    assert.equal(list.length, 12);
    assert.equal(list[0].chapterIndex, 19);
    jump(19, 110, 50);
    list = places.listPlaces('me', book);
    assert.equal(list.length, 12);
    assert.deepEqual([list[0].seconds, list[0].at], [110, 50]);
  });

  await test('an earlier stop does not hide a clearer reason for the same spot', () => {
    places.recordPlace('me', book, { reason: 'sleep', chapterIndex: 3, seconds: 700, at: 10 });
    places.recordPlace('me', book, { reason: 'stopped', chapterIndex: 3, seconds: 701, at: 11 });
    assert.deepEqual(places.listPlaces('me', book).map(place => place.reason), ['sleep']);
  });

  await test('a place from another chapter list is never offered', () => {
    jump(3, 700, 1);
    places.saveSleepStop('me', book, { chapterIndex: 3, seconds: 700 });
    const rebuilt = { ...book, chapterStructureKey: 'v2' };
    assert.deepEqual(places.listPlaces('me', rebuilt), []);
    assert.equal(places.readSleepStop('me', rebuilt), null);
    assert.ok(places.readSleepStop('me', book));
  });

  await test('accounts, books and sign-out are separate', store => {
    jump(3, 700, 1);
    places.saveSleepStop('me', book, { chapterIndex: 3, seconds: 700 });
    places.saveLastView('me', 'player', 'b1');
    assert.deepEqual(places.listPlaces('you', book), []);
    assert.equal(places.lastPlayerBook('you'), null);
    assert.equal(places.readSleepStop('me', { id: 'b2' }), null);
    places.recordPlace('you', book, { reason: 'jump', chapterIndex: 1, seconds: 50, at: 1 });
    places.clearPlaces('me');
    assert.equal(places.lastPlayerBook('me'), null);
    assert.equal([...store.keys()].filter(key => key.includes(':me')).length, 0);
    assert.equal(places.listPlaces('you', book).length, 1);
    places.removeBookPlaces('you', 'b1');
    assert.equal(store.size, 0);
  });

  await test('a sleep stop belongs to one night', () => {
    const at = Date.now();
    places.saveSleepStop('me', book, { chapterIndex: 3, seconds: 700, at });
    assert.equal(places.readSleepStop('me', book, at + 17 * 3600_000).seconds, 700);
    assert.equal(places.readSleepStop('me', book, at + 19 * 3600_000), null);
  });

  await test('the restored view is the player only when it was left open', () => {
    places.saveLastView('me', 'player', 'b1');
    assert.equal(places.lastPlayerBook('me'), 'b1');
    places.saveLastView('me', 'settings', 'b1');
    assert.equal(places.lastPlayerBook('me'), null);
  });

  await test('stepping back crosses chapters and stops at the beginning', () => {
    const durations = [600, 0, 300, 900];
    const back = (chapterIndex, seconds, by) => Object.values(places.placeBefore(durations, { chapterIndex, seconds }, by));
    assert.deepEqual(back(3, 700, 300), [3, 400]);
    assert.deepEqual(back(3, 100, 300), [2, 100]);
    assert.deepEqual(back(3, 100, 900), [0, 100]);
    assert.deepEqual(back(2, 10, 9000), [0, 0]);
    assert.deepEqual(Object.values(places.placeBefore([600, undefined, 300], { chapterIndex: 2, seconds: 10 }, 60)), [2, 0]);
  });

  await test('storage that refuses writes is not an error', () => {
    globalThis.localStorage.setItem = () => { throw new Error('quota'); };
    assert.equal(jump(1, 100, 1), false);
    assert.equal(places.saveSleepStop('me', book, { chapterIndex: 1, seconds: 100 }), null);
  });

  const image = (...colours) => colours.flatMap(([rgb, count]) => Array.from({ length: count }, () => [...rgb, 255]).flat());

  await test('every hue gives a page colour that keeps text readable', () => {
    for (let hue = 0; hue < 360; hue += 10) {
      const channel = offset => Math.round(255 * Math.max(0, Math.min(1, Math.abs(((hue / 60 + offset) % 6) - 3) - 1)));
      const ground = coverGround(image([[channel(0), channel(4), channel(2)], 64]));
      assert.ok(ground, `hue ${hue}`);
      for (const scheme of ['dark', 'light']) {
        assert.ok(contrastRatio(ground[scheme], [255, 255, 255]) >= 7 && contrastRatio(ground[scheme], secondaryOn(ground[scheme])) >= 4.5, `${scheme} ${hue}`);
      }
    }
  });

  await test('grey covers and empty pixels keep the neutral page', () => {
    assert.equal(coverGround(image([[20, 20, 20], 40], [[240, 240, 240], 60])), null);
    assert.equal(coverGround([]), null);
    assert.equal(coverGround([200, 0, 0, 0]), null);
  });

  await test('the page takes the leading colour, not a blend or the paper', () => {
    const { dark } = coverGround(image([[250, 240, 215], 60], [[30, 70, 140], 30], [[210, 120, 30], 8]));
    assert.ok(dark[2] > dark[0], `blue leads: ${dark}`);
  });

  await test('covers that share a hue still get different pages', () => {
    const deep = coverGround(image([[70, 20, 10], 64]));
    const bright = coverGround(image([[235, 110, 80], 64]));
    for (const scheme of ['dark', 'light']) {
      assert.ok(contrastRatio(deep[scheme], bright[scheme]) > 1.2, `${scheme}: ${deep[scheme]} / ${bright[scheme]}`);
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
