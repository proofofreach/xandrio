'use strict';

// Real sockets, queue admission, mastering and chapter publication. The two
// engine stand-ins return the checked-in speech calibration recording.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const TTSQueue = require('../lib/tts-queue');
const GenerationScheduler = require('../lib/generation-scheduler');
const { createOfflineAudioPackage } = require('../lib/offline-audio-package');
const { createOfflinePlaybackStitcher } = require('../lib/offline-playback-stitch');
const { DEFAULT_TEXT } = require('../scripts/benchmark-kokoro-split-ab');

async function main() {
  const wav = await fs.readFile(path.join(__dirname, '../tts-benchmark-samples/kokoro-af-heart.wav'));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-accel-'));
  const servers = [];
  const hits = [];
  const repo = 'hexgrad/Kokoro-82M';
  let mode = 'ok';
  let active = 0;
  let peak = 0;
  async function engine(name) {
    const server = http.createServer(async (req, res) => {
      if (req.url === '/health') {
        res.end(JSON.stringify({ ok: true, acceleratedProtocol: 1, loaded: true, device: 'cuda:0', repoId: mode === 'mismatch' ? 'wrong' : repo }));
        return;
      }
      assert.equal(req.url, '/tts');
      let body = '';
      for await (const chunk of req) body += chunk;
      const args = JSON.parse(body);
      hits.push({ name, args });
      if (mode === 'limited') return res.writeHead(429, { 'Retry-After': '120' }).end();
      if (mode === 'maintenance') {
        return res.writeHead(503, { 'Retry-After': new Date(Date.now() + 120000).toUTCString() }).end();
      }
      if (name === 'gpu') {
        assert.equal(args.require_cuda_repo, repo);
        active++;
        peak = Math.max(peak, active);
        res.once('close', () => { active--; });
        if (mode === 'outage') return res.writeHead(503).end();
        if (mode === 'redirect') return res.writeHead(307, { location: process.env.KOKORO_TTS_URL + '/tts' }).end();
        if (mode === 'bad') return res.writeHead(200, { 'content-type': 'audio/wav' }).end('not audio');
        if (mode === 'hold' || mode === 'stall') {
          res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length, 'x-xandrio-device': 'cuda' });
          res.write(wav.subarray(0, 100));
          return;
        }
        await sleep(60);
      }
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length, 'x-xandrio-device': name === 'gpu' ? 'cuda' : 'cpu' });
      res.end(wav);
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }
  try {
    process.env.KOKORO_TTS_URL = await engine('cpu');
    process.env.KOKORO_GPU_URL = await engine('gpu');
    process.env.KOKORO_REPO_ID = repo;
    process.env.KOKORO_TTS_AUDIO_FORMAT = 'wav';
    let now = Date.now();
    const queue = () => new TTSQueue({ generationScheduler: new GenerationScheduler(), maxConcurrent: 1,
      now: () => now, timeout: mode === 'stall' ? 1000 : 10000 });
    let n = 0;
    const submit = (q, priority = 'download') => q.enqueue({
      text: DEFAULT_TEXT.split('\n\n')[1], voice: 'kokoro:af_heart', priority,
      outputPath: path.join(dir, 'chunk-' + n++ + '.mp3')
    });
    const render = async (q, priority) => q.waitFor(await submit(q, priority));
    const q = queue();
    q.setBookOrder(['sample']);
    const files = await Promise.all(Array.from({ length: 4 }, () => render(q)));
    assert.deepEqual(hits.map(h => h.name), ['gpu', 'gpu', 'gpu', 'gpu']);
    assert.equal(peak, 2, 'overlap transport for at most two independent chunks');
    for (const file of files) assert(await q.isNoiseValidatedOutput(file));
    const pkg = createOfflineAudioPackage({ cacheDir: dir });
    const request = { bookId: 'sample', chapterIndex: 0, sourcePaths: files, sourceVariantKey: 'test',
      provenance: 'verified', sourceFingerprint: 'a'.repeat(64) };
    const published = await pkg.ensureChapter(request);
    assert(published.ready && published.provenance === 'verified');
    const inspected = await pkg.inspectChapter(request);
    inspected.blockHashes[0] = 'corrupted';
    assert.deepEqual((await pkg.inspectChapter(request)).blockHashes, published.blockHashes);
    const descriptor = pkg.integrityPath(request);
    const saved = await fs.readFile(descriptor);
    await fs.writeFile(descriptor, 'corrupt');
    assert.equal((await pkg.inspectChapter(request)).ready, false, 'cached metadata cannot hide corruption');
    await fs.writeFile(descriptor, saved);
    assert((await pkg.inspectChapter(request)).ready);
    await fs.unlink(published.path);
    assert.equal((await pkg.inspectChapter(request)).ready, false, 'cached descriptor cannot mask eviction');

    for (const failure of ['outage', 'bad', 'stall', 'redirect', 'mismatch']) {
      mode = failure;
      hits.length = 0;
      const failing = queue();
      await render(failing);
      await render(failing);
      assert.deepEqual(hits.map(h => h.name), mode === 'mismatch' ? ['cpu','cpu'] : ['gpu','cpu','cpu'], failure);
      assert.equal(hits.at(-1).args.require_cuda_repo, undefined);
      assert.equal(hits.at(-1).args.voice, 'af_heart');
      assert.equal(hits.at(-1).args.text, hits[0].args.text);
      mode = 'ok';
      now += 61000;
      await render(failing);
      assert.equal(hits.at(-1).name, 'gpu', 'worker is probed again after cooldown');
    }

    mode = 'hold';
    hits.length = 0;
    const ids = await Promise.all([submit(q), submit(q)]);
    const pending = ids.map(id => assert.rejects(q.waitFor(id), /cancel/i));
    for (let i = 0; i < 200 && hits.length < 2; i++) await sleep(5);
    assert.deepEqual(hits.map(hit => hit.name), ['gpu', 'gpu']);
    await render(q, 'immediate');
    assert.equal(hits[2].name, 'cpu');
    ids.forEach(id => q.cancel(id));
    await Promise.all(pending);
    assert.equal(hits.length, 3, 'cancellation must never synthesize a local take');
    assert.equal(q.getQueueStatus().active, 0);
    assert.equal(q.getQueueStatus().acceleration.fallbacks, 0);
    hits.length = 0;
    const shared = await submit(q);
    const done = q.waitFor(shared);
    for (let i = 0; i < 200 && hits.length === 0; i++) await sleep(5);
    assert.equal(hits[0].name, 'gpu');
    assert(q.prioritize(shared, 'immediate'), 'playback can reclaim an in-flight download');
    await done;
    assert.deepEqual(hits.map(hit => hit.name), ['gpu', 'cpu']);
    mode = 'ok';
    await render(q);
    assert.equal(hits.at(-1).name, 'gpu', 'a playback promotion must not mark the worker unhealthy');
    process.env.KOKORO_GPU_URL = 'https://example.invalid';
    assert.throws(queue, /loopback/);
    delete process.env.KOKORO_GPU_URL;
    await render(queue());
    assert.equal(hits.at(-1).name, 'cpu');

    // A busy primary must pass its deadline through a real download job
    // without occupying the render slot or making further requests.
    for (mode of ['limited', 'maintenance']) {
      const before = hits.length;
      const start = Date.now();
      await assert.rejects(render(queue()), error =>
        error.retryAt >= start + 119000 && error.retryAt <= Date.now() + 120000);
      assert.equal(hits.length, before + 1);
    }

    let busy = true;
    const stitched = [];
    const stitcher = createOfflinePlaybackStitcher({ shouldDefer: () => busy,
      stitch: async job => stitched.push(job.chapterIndex) });
    stitcher.schedule({ bookId: 'sample', chapterIndex: 1, key: '1' });
    stitcher.schedule({ bookId: 'sample', chapterIndex: 2, key: '2' });
    await sleep(20);
    assert.deepEqual(stitched, []);
    await stitcher.cancelChapter('sample', 1);
    busy = false;
    await stitcher.waitForIdle();
    assert.deepEqual(stitched, [2]);
    console.log('✓ Kokoro acceleration, bounded handoff, verified packages, fallback and playback');
    console.log('1 passed, 0 failed');
  } finally {
    for (const server of servers) { server.close(); server.closeAllConnections(); }
    await fs.rm(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
