const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAudioCacheBudget, createAudioUseRecorder, TOP_LEVEL_AUDIO } = require('../lib/audio-cache-budget');
const jsonStore = require('../lib/json-store');

let passed = 0;
let failed = 0;

async function test(name, callback) {
  try {
    await callback();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error(`    ${error.stack || error.message}`);
  }
}

const GIB = 1024 ** 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 20);

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xandrio-audio-budget-'));
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(cacheDir);
  return { root, cacheDir };
}

function write(cacheDir, name, bytes, ageDays) {
  const filePath = path.join(cacheDir, name);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(bytes, 1));
  const time = new Date(NOW - ageDays * DAY_MS);
  fs.utimesSync(filePath, time, time);
  return filePath;
}

// statfs reports whatever free space the test sets; every unlink adds the
// removed bytes back, as on a real filesystem.
function fakeFs(initialFree, total = 100 * GIB) {
  let free = initialFree;
  const real = fs.promises;
  return {
    get free() { return free; },
    set free(value) { free = value; },
    readdir: real.readdir,
    readFile: real.readFile,
    lstat: real.lstat,
    async statfs() { return { blocks: total / 4096, bsize: 4096, bavail: Math.floor(free / 4096) }; },
    async unlink(filePath) {
      const stat = await real.lstat(filePath);
      await real.unlink(filePath);
      if (stat.nlink === 1) free += stat.size;
    },
    async rm(target, options) {
      await real.rm(target, options);
    }
  };
}

function worker(manifests = new Map()) {
  return {
    released: [],
    getChapterManifest(bookId, chapterIndex) { return manifests.get(`${bookId}:${chapterIndex}`) || null; },
    async releaseEvictedChapter(bookId, chapterIndex) { this.released.push(`${bookId}:${chapterIndex}`); },
    variantWorkers() { return [this]; }
  };
}

const quiet = { log() {}, warn() {} };

(async () => {
  await test('the audio pattern accepts generated narration and rejects other cache files', () => {
    for (const name of [
      'book_ch3_chunk0.mp3',
      'book_tts0123456789_ch3_chunk12.mp3',
      'book_tts0123456789_ch3_chunk12.mp3.narration-artifact.json',
      'book_tts0123456789_ch3.mp3',
      'book_ch3.m4a',
      'book_tts0123456789_ch3.texthash',
      'book_tts0123456789_ch3_concat_clean.txt'
    ]) assert.ok(TOP_LEVEL_AUDIO.test(name), name);
    for (const name of [
      'book.epub',
      'book.xbook.json',
      'book.chapters.json',
      'book_cover.jpg',
      'book_tts0123456789_ch3_chunk1.mp3.123.abc.4.part.mp3',
      'book_tts0123456789_ch3_concat.txt.1.ab.tmp'
    ]) assert.ok(!TOP_LEVEL_AUDIO.test(name), name);
  });

  await test('does nothing while free space is above the floor', async () => {
    const { root, cacheDir } = fixture();
    try {
      write(cacheDir, 'old_ch0_chunk0.mp3', 1000, 90);
      const fsp = fakeFs(50 * GIB);
      const budget = createAudioCacheBudget({ cacheDir, fsp, now: () => NOW, log: quiet });
      const result = await budget.sweep();
      assert.equal(result.evictedChapters, 0);
      assert.ok(fs.existsSync(path.join(cacheDir, 'old_ch0_chunk0.mp3')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('evicts least recently used chapters until the high-water mark and spares the rest', async () => {
    const { root, cacheDir } = fixture();
    try {
      const big = 2 * 1024 * 1024;
      write(cacheDir, 'a_tts0123456789_ch0_chunk0.mp3', big, 60);
      write(cacheDir, 'a_tts0123456789_ch0_chunk0.mp3.narration-artifact.json', 10, 60);
      write(cacheDir, 'a_tts0123456789_ch0.mp3', big, 60);
      write(cacheDir, 'a_tts0123456789_ch0.texthash', 12, 60);
      write(cacheDir, 'a_narration_artifacts_v1/ch0/' + 'f'.repeat(64) + '.mp3', big, 60);
      write(cacheDir, 'b_ch1_chunk0.mp3', big, 30);
      write(cacheDir, 'c_ch2_chunk0.mp3', big, 10);
      write(cacheDir, 'a.epub', big, 365);
      write(cacheDir, 'a_offline_0123456789abcdef_ch0.mp3', big, 365);
      // Far below the 10 GiB floor: every eligible chapter is evicted.
      const fsp = fakeFs(1);
      const budget = createAudioCacheBudget({ cacheDir, fsp, now: () => NOW, minFreeBytes: 1, log: quiet });
      const result = await budget.sweep();
      assert.equal(result.evictedChapters, 3);
      for (const name of fs.readdirSync(cacheDir)) {
        assert.ok(['a.epub', 'a_offline_0123456789abcdef_ch0.mp3', 'a_narration_artifacts_v1'].includes(name), name);
      }
      assert.deepEqual(fs.readdirSync(path.join(cacheDir, 'a_narration_artifacts_v1')), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('stops once enough space is reclaimed, oldest chapter first', async () => {
    const { root, cacheDir } = fixture();
    try {
      const size = 1024 * 1024;
      write(cacheDir, 'old_ch0_chunk0.mp3', size, 90);
      write(cacheDir, 'mid_ch0_chunk0.mp3', size, 60);
      write(cacheDir, 'new_ch0_chunk0.mp3', size, 30);
      // 10 MiB disk with a 10% floor: low water 1 MiB, high water 1.5 MiB.
      const fsp = fakeFs(1.2 * size, 10 * size);
      const budget = createAudioCacheBudget({ cacheDir, fsp, now: () => NOW, minFreeBytes: 1, log: quiet });
      assert.equal((await budget.sweep()).evictedChapters, 0);
      fsp.free = 0.9 * size;
      const result = await budget.sweep();
      assert.equal(result.evictedChapters, 1);
      assert.deepEqual(fs.readdirSync(cacheDir).sort(), ['mid_ch0_chunk0.mp3', 'new_ch0_chunk0.mp3']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('honours the protection window, recorded use and loaded manifests', async () => {
    const { root, cacheDir } = fixture();
    try {
      write(cacheDir, 'recent_ch0_chunk0.mp3', 1000, 1);
      write(cacheDir, 'played_ch4_chunk0.mp3', 1000, 90);
      write(cacheDir, 'loaded_ch2_chunk0.mp3', 1000, 90);
      write(cacheDir, 'stale_ch1_chunk0.mp3', 1000, 90);
      const fsp = fakeFs(1);
      const manifests = new Map([['loaded:2', { chunks: [] }]]);
      const ttsWorker = worker(manifests);
      const budget = createAudioCacheBudget({
        cacheDir, fsp, now: () => NOW, workers: () => [ttsWorker], log: quiet
      });
      budget.recordUse('played', 4);
      const result = await budget.sweep();
      assert.equal(result.evictedChapters, 1);
      assert.deepEqual(fs.readdirSync(cacheDir).sort(), [
        'loaded_ch2_chunk0.mp3',
        'played_ch4_chunk0.mp3',
        'recent_ch0_chunk0.mp3'
      ]);
      assert.deepEqual(ttsWorker.released, ['stale:1']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('a retained chapter survives every sweep until its last hold is released', async () => {
    const { root, cacheDir } = fixture();
    try {
      write(cacheDir, 'held_ch3_chunk0.mp3', 1000, 90);
      write(cacheDir, 'held_ch3.mp3', 1000, 90);
      const fsp = fakeFs(1);
      const budget = createAudioCacheBudget({ cacheDir, fsp, now: () => NOW, minFreeBytes: 1, log: quiet });
      const first = budget.retain('held', 3);
      const second = budget.retain('held', 3);
      assert.equal((await budget.sweep()).evictedChapters, 0);
      first();
      first();
      assert.equal((await budget.sweep()).evictedChapters, 0, 'a repeated release must not drop another hold');
      second();
      assert.equal((await budget.sweep()).evictedChapters, 1);
      assert.deepEqual(fs.readdirSync(cacheDir), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('spares a chapter whose use is recorded while the sweep runs', async () => {
    const { root, cacheDir } = fixture();
    try {
      write(cacheDir, 'first_ch0_chunk0.mp3', 1000, 90);
      write(cacheDir, 'second_ch0_chunk0.mp3', 1000, 80);
      const fsp = fakeFs(1);
      let budget;
      const removeFile = fsp.unlink;
      fsp.unlink = async filePath => {
        // A playback request for the second chapter lands mid-sweep.
        if (filePath.endsWith('first_ch0_chunk0.mp3')) budget.recordUse('second', 0);
        return removeFile(filePath);
      };
      budget = createAudioCacheBudget({ cacheDir, fsp, now: () => NOW, log: quiet });
      const result = await budget.sweep();
      assert.equal(result.evictedChapters, 1);
      assert.deepEqual(fs.readdirSync(cacheDir), ['second_ch0_chunk0.mp3']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('counts hard-linked audio once and only when every link is evicted', async () => {
    const { root, cacheDir } = fixture();
    try {
      const output = write(cacheDir, 'a_ch0_chunk0.mp3', 4096, 90);
      const artifact = path.join(cacheDir, 'a_narration_artifacts_v1', 'ch0', `${'e'.repeat(64)}.mp3`);
      fs.mkdirSync(path.dirname(artifact), { recursive: true });
      fs.linkSync(output, artifact);
      const outside = path.join(root, 'outside.mp3');
      write(cacheDir, 'b_ch0_chunk0.mp3', 4096, 90);
      fs.linkSync(path.join(cacheDir, 'b_ch0_chunk0.mp3'), outside);
      const budget = createAudioCacheBudget({ cacheDir, fsp: fakeFs(50 * GIB), log: quiet });
      const groups = await budget.scan();
      const bytes = Object.fromEntries(groups.map(group => [group.bookId, budget.reclaimableBytes(group)]));
      assert.equal(bytes.a, 4096);
      assert.equal(bytes.b, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('persists recorded use across restarts', async () => {
    const { root, cacheDir } = fixture();
    try {
      const usageFile = path.join(root, 'audio-cache-usage.json');
      write(cacheDir, 'kept_ch0_chunk0.mp3', 1000, 90);
      write(cacheDir, 'gone_ch0_chunk0.mp3', 1000, 90);
      const first = createAudioCacheBudget({ cacheDir, usageFile, jsonStore, fsp: fakeFs(50 * GIB), now: () => NOW, log: quiet });
      first.recordUse('kept', 0);
      await first.flushUsage();
      const second = createAudioCacheBudget({ cacheDir, usageFile, jsonStore, fsp: fakeFs(1), now: () => NOW, log: quiet });
      const result = await second.sweep();
      assert.equal(result.evictedChapters, 1);
      assert.ok(fs.existsSync(path.join(cacheDir, 'kept_ch0_chunk0.mp3')));
      assert.ok(!fs.existsSync(path.join(cacheDir, 'gone_ch0_chunk0.mp3')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('the usage map is capped, evicting the least recently used entry first', async () => {
    const { root, cacheDir } = fixture();
    try {
      const usageFile = path.join(root, 'audio-cache-usage.json');
      let clock = NOW;
      const budget = createAudioCacheBudget({
        cacheDir, usageFile, jsonStore, maxUsageEntries: 3, fsp: fakeFs(50 * GIB), now: () => ++clock, log: quiet
      });
      for (const bookId of ['a', 'b', 'c']) budget.recordUse(bookId, 0);
      budget.recordUse('a', 0); // a is now the most recent
      budget.recordUse('d', 0); // evicts b, the oldest
      budget.touchUse('never-recorded', 0);
      await budget.flushUsage();
      const stored = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
      assert.deepEqual(Object.keys(stored.chapters).sort(), ['a\u00000', 'c\u00000', 'd\u00000']);
      // A restarted process above the free-space floor never scans. Its save
      // must merge the stored history, keeping the newest entries over the cap.
      const reloaded = createAudioCacheBudget({
        cacheDir, usageFile, jsonStore, maxUsageEntries: 2, fsp: fakeFs(50 * GIB), now: () => ++clock, log: quiet
      });
      await reloaded.sweep();
      reloaded.recordUse('e', 0);
      await reloaded.flushUsage();
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(usageFile, 'utf8')).chapters).sort(), ['d\u00000', 'e\u00000']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('chapter use is recorded only after a route resolves the chapter', async () => {
    const express = require('express');
    const { root, cacheDir } = fixture();
    const usageFile = path.join(root, 'audio-cache-usage.json');
    const budget = createAudioCacheBudget({ cacheDir, usageFile, jsonStore, fsp: fakeFs(50 * GIB), now: () => NOW, log: quiet });
    const app = express();
    app.use(createAudioUseRecorder(budget, { isSafeBookId: id => /^[a-z_]+$/.test(id) }));
    app.get('/api/audio/:bookId/:chapterIndex', (req, res) => {
      if (req.params.bookId !== 'real_book' || req.params.chapterIndex !== '1') return res.status(404).json({});
      res.json({ ok: true });
    });
    app.get('/api/audio-hls/:bookId/:chapterIndex/index.m3u8', (_req, res) => res.status(425).json({}));
    const server = await new Promise(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const statuses = [];
      for (const route of [
        '/api/audio-zz/random_junk/7', // matches the pattern, but is no route
        '/api/audio/missing_book/1', // a route, but no such book
        '/api/audio/real_book/999', // a real book, but no such chapter
        '/api/audio/real_book/1',
        '/api/audio-hls/preparing_book/2/index.m3u8'
      ]) {
        const response = await fetch(`${origin}${route}`);
        await response.text();
        statuses.push(response.status);
      }
      assert.deepEqual(statuses, [404, 404, 404, 200, 425]);
      await new Promise(resolve => setTimeout(resolve, 20));
      await budget.flushUsage();
      const stored = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
      assert.deepEqual(Object.keys(stored.chapters).sort(), ['preparing_book\u00002', 'real_book\u00001']);
    } finally {
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('retires unreachable narration after the grace and keeps every reusable chunk', async () => {
    const { root, cacheDir } = fixture();
    const usageFile = path.join(root, 'audio-cache-usage.json');
    const STALE = '_tts0000000000';
    const CURRENT = '_tts1111111111';
    const store = 'book_narration_artifacts_v1/ch0/';
    const verified = 'a'.repeat(64);
    const unproven = 'b'.repeat(64);
    const unpublished = 'c'.repeat(64);
    const marker = (name, fingerprint) => fs.writeFileSync(
      path.join(cacheDir, `${name}.narration-artifact.json`),
      JSON.stringify({ version: 2, provenance: 'verified', fingerprint })
    );
    const has = name => fs.existsSync(path.join(cacheDir, name));
    try {
      let clock = Date.now() + 2 * DAY_MS;
      let segments = [CURRENT];
      const manifests = new Map([['book:9', {}]]);
      const staleWorker = { ...worker(manifests), currentVariantSegment: () => STALE };
      const open = () => createAudioCacheBudget({
        cacheDir, usageFile, jsonStore, fsp: fakeFs(50 * GIB), now: () => clock, log: quiet,
        workers: () => [staleWorker], currentVariantSegments: () => segments
      });
      write(cacheDir, `${store}${verified}.mp3`, 500, 60);
      marker(`${store}${verified}.mp3`, verified);
      fs.linkSync(path.join(cacheDir, `${store}${verified}.mp3`), path.join(cacheDir, `book${STALE}_ch0_chunk0.mp3`));
      marker(`book${STALE}_ch0_chunk0.mp3`, verified);
      write(cacheDir, `${store}${unproven}.mp3`, 300, 60);
      write(cacheDir, `book${STALE}_ch0_chunk1.mp3`, 200, 60);
      write(cacheDir, `book${STALE}_ch0_chunk2.mp3`, 200, 60);
      marker(`book${STALE}_ch0_chunk2.mp3`, unpublished);
      write(cacheDir, `book${STALE}_ch0.mp3`, 1000, 60);
      write(cacheDir, `book${STALE}_ch0.texthash`, 12, 60);
      const untouched = [
        `book${STALE}_ch9_chunk0.mp3`, // still loaded by a live worker
        `book${CURRENT}_ch0_chunk0.mp3`, `book${CURRENT}_ch0.mp3`,
        'book_ch0_chunk0.mp3', 'book_offline_0123456789abcdef_ch0.mp3', 'book.epub'
      ];
      for (const name of untouched) write(cacheDir, name, 100, 60);

      // Unprovable store files go at once; variant files wait for a rollback.
      assert.deepEqual(await open().retire(), { removedFiles: 1, freedBytes: 300 });
      assert.ok(!has(`${store}${unproven}.mp3`));
      assert.ok(has(`book${STALE}_ch0.mp3`));

      // A rollback makes the variant current again and restarts its grace.
      clock += 6 * DAY_MS;
      segments = [CURRENT, STALE];
      await open().retire();
      segments = [CURRENT];
      clock += 2 * DAY_MS;
      await open().retire();
      assert.ok(has(`book${STALE}_ch0.mp3`));

      // The first-seen time survives a restart: each open() is a new process.
      clock += 7 * DAY_MS;
      const result = await open().retire();
      assert.equal(result.removedFiles, 4);
      for (const name of [`book${STALE}_ch0_chunk0.mp3`, `book${STALE}_ch0_chunk0.mp3.narration-artifact.json`,
        `book${STALE}_ch0_chunk1.mp3`, `book${STALE}_ch0.mp3`, `book${STALE}_ch0.texthash`]) assert.ok(!has(name), name);
      assert.ok(has(`${store}${verified}.mp3`), 'the reusable chunk stays in the store');
      assert.ok(has(`book${STALE}_ch0_chunk2.mp3`), 'a verified chunk the store never received stays');
      for (const name of untouched) assert.ok(has(name), name);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('a low disk frees unreachable narration first, without the grace', async () => {
    const { root, cacheDir } = fixture();
    const has = name => fs.existsSync(path.join(cacheDir, name));
    try {
      const io = fakeFs(10 * GIB - 1);
      const budget = createAudioCacheBudget({
        cacheDir, fsp: { ...io, statfs: async () => {
          // Removing the unreachable file brings back enough space.
          io.free = has('busy_tts0000000000_ch0.mp3') ? 9 * GIB : 20 * GIB;
          return io.statfs();
        } },
        now: () => NOW, log: quiet, currentVariantSegments: () => ['_tts1111111111']
      });
      // Written today in a chapter that is in use: recency must not save it.
      write(cacheDir, 'busy_tts0000000000_ch0.mp3', 1000, 0);
      write(cacheDir, 'busy_tts1111111111_ch0.mp3', 1000, 0);
      write(cacheDir, 'old_tts1111111111_ch0.mp3', 1000, 30);
      budget.recordUse('busy', 0);
      assert.equal((await budget.sweep()).evictedChapters, 0);
      assert.ok(!has('busy_tts0000000000_ch0.mp3'));
      assert.ok(has('busy_tts1111111111_ch0.mp3'));
      assert.ok(has('old_tts1111111111_ch0.mp3'), 'no playable chapter goes when that was enough');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('a low disk frees whole-chapter copies before audio that needs narrating again', async () => {
    const { root, cacheDir } = fixture();
    const has = name => fs.existsSync(path.join(cacheDir, name));
    try {
      for (const book of ['old', 'recent', 'held']) {
        write(cacheDir, `${book}_tts1111111111_ch0_chunk0.mp3`, 1000, book === 'recent' ? 1 : 30);
        write(cacheDir, `${book}_tts1111111111_ch0.mp3`, 1000, book === 'recent' ? 1 : 30);
        write(cacheDir, `${book}_tts1111111111_ch0.mp3.narration-artifact.json`, 10, 30);
      }
      // Its chunks are gone, or belong to another voice: this is the only copy.
      write(cacheDir, 'sole_tts1111111111_ch0.mp3', 1000, 40);
      write(cacheDir, 'sole_tts2222222222_ch0_chunk0.mp3', 1000, 40);
      const low = createAudioCacheBudget({
        cacheDir, now: () => NOW, log: quiet, minFreeBytes: 2000, minFreeRatio: 0,
        fsp: { ...fs.promises, statfs: async () => ({ blocks: 1e9, bsize: 1, bavail: 1990 }) }
      });
      low.retain('held', 0);
      const result = await low.sweep(); // needs 1010 bytes
      assert.equal(result.rebuildableRemoved, 1);
      assert.equal(result.evictedChapters, 0, 'no narrated audio is lost while copies can go');
      assert.ok(!has('old_tts1111111111_ch0.mp3'));
      assert.ok(!has('old_tts1111111111_ch0.mp3.narration-artifact.json'));
      for (const name of ['old_tts1111111111_ch0_chunk0.mp3', 'recent_tts1111111111_ch0.mp3',
        'held_tts1111111111_ch0.mp3', 'sole_tts1111111111_ch0.mp3']) assert.ok(has(name), name);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('a scan reads a few files at a time so requests are served in between', async () => {
    const { root, cacheDir } = fixture();
    try {
      for (let index = 0; index < 400; index++) {
        write(cacheDir, `book_tts1111111111_ch${index}.mp3`, 1, 1);
        write(cacheDir, `book_narration_artifacts_v1/ch${index}/${'a'.repeat(64)}.mp3`, 1, 1);
      }
      let active = 0;
      let peak = 0;
      const lstat = async filePath => {
        peak = Math.max(peak, ++active);
        try { return await fs.promises.lstat(filePath); } finally { active--; }
      };
      const budget = createAudioCacheBudget({ cacheDir, fsp: { ...fakeFs(GIB), lstat }, now: () => NOW, log: quiet });
      const groups = await budget.scan();
      assert.equal(groups.length, 400);
      assert.ok(groups.every(group => group.files.length === 2 && group.artifactDir));
      assert.ok(peak <= 32, `peak ${peak}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('reading a file does not make its chapter look used', async () => {
    const { root, cacheDir } = fixture();
    try {
      const filePath = write(cacheDir, 'book_ch0.mp3', 1000, 30);
      fs.utimesSync(filePath, new Date(NOW), new Date(NOW - 30 * DAY_MS));
      const budget = createAudioCacheBudget({ cacheDir, fsp: fakeFs(5 * GIB), now: () => NOW, log: quiet });
      assert.equal((await budget.sweep()).evictedChapters, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('retires nothing when the current variants are unknown', async () => {
    const { root, cacheDir } = fixture();
    try {
      write(cacheDir, 'book_tts0000000000_ch0.mp3', 100, 90);
      for (const currentVariantSegments of [null, () => []]) {
        const budget = createAudioCacheBudget({ cacheDir, currentVariantSegments, fsp: fakeFs(50 * GIB), now: () => NOW, log: quiet });
        assert.deepEqual(await budget.retire(), { removedFiles: 0, freedBytes: 0 });
      }
      assert.ok(fs.existsSync(path.join(cacheDir, 'book_tts0000000000_ch0.mp3')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('admission sweeps first and refuses writes only below the hard floor', async () => {
    const { root, cacheDir } = fixture();
    try {
      write(cacheDir, 'old_ch0_chunk0.mp3', 1000, 90);
      const fsp = fakeFs(GIB / 2);
      const budget = createAudioCacheBudget({ cacheDir, fsp, now: () => NOW, log: quiet });
      await assert.rejects(budget.ensureWritableSpace(), error => error.code === 'INSUFFICIENT_STORAGE' && error.status === 507);
      assert.ok(!fs.existsSync(path.join(cacheDir, 'old_ch0_chunk0.mp3')));
      fsp.free = 2 * GIB;
      const space = await budget.ensureWritableSpace();
      assert.equal(space.available, 2 * GIB);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
