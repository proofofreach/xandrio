#!/usr/bin/env node
'use strict';

// Cold application cache on every run. Use the production scheduler, journal,
// recipe checks, encoders and ready commit. No access to the user's library.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { DEFAULT_TEXT } = require('./benchmark-kokoro-split-ab');
const { sourceVariantKey, createOfflineAudioPackage } = require('../lib/offline-audio-package');

function seconds(file) {
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'csv=p=0', file], { encoding: 'utf8' }));
}

// Deliberately serial like the Python executor. Replays existing speech to
// isolate the cost of queueing, encoding and verifying at a chosen engine rate.
async function fixture(rate) {
  const file = path.resolve(__dirname, '../tts-benchmark-samples/kokoro-af-heart.wav');
  const wav = await fs.readFile(file);
  const delay = seconds(file) * 1000 / rate;
  let idle = Promise.resolve();
  const server = http.createServer(async (req, res) => {
    if (req.url === '/health') return res.end(JSON.stringify({
      ok: true, acceleratedProtocol: 1, loaded: true, device: 'cuda', repoId: 'hexgrad/Kokoro-82M'
    }));
    req.resume();
    await (idle = idle.then(() => sleep(delay)));
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length, 'x-xandrio-device': 'cuda' });
    res.end(wav);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function main() {
  const { values: args } = parseArgs({ options: {
    gpu: { type: 'boolean' }, simulate: { type: 'string' }, chapters: { type: 'string', default: '6' },
    input: { type: 'string' }, baseline: { type: 'string' }, output: { type: 'string' }
  } });
  const count = Number(args.chapters);
  const sim = args.simulate !== undefined;
  const baseline = args.baseline ? JSON.parse(await fs.readFile(args.baseline, 'utf8')) : null;
  if (!Number.isSafeInteger(count) || count < 1 || count > 1000 ||
      (sim && (!(Number(args.simulate) >= 3) || !Number.isFinite(Number(args.simulate)) || args.input)) ||
      (args.baseline !== undefined && (sim || !args.gpu || baseline?.mode !== 'engine' || baseline.gpu ||
        !Number.isFinite(baseline.wallSeconds) || baseline.wallSeconds <= 0))) {
    throw new Error('Use 1–1000 chapters, simulation rate >= 3, and a real primary-engine result as the GPU baseline.');
  }
  if (args.gpu && !sim && !process.env.KOKORO_GPU_URL) throw new Error('Set KOKORO_GPU_URL for --gpu.');
  // Arbitrary local text is sent only to an explicitly selected local engine.
  const primary = new URL(process.env.KOKORO_TTS_URL || 'http://127.0.0.1:8766');
  if (!sim && !['127.0.0.1', '[::1]'].includes(primary.hostname)) throw new Error('Use a loopback primary engine.');
  const texts = args.input ? (await fs.readFile(args.input, 'utf8')).split('\f').filter(t => t.trim())
    : Array.from({ length: count }, (_, i) => {
      const passage = sim ? Array(4).fill(DEFAULT_TEXT.split('\n\n')[1]).map((t, j) =>
        t.replace('Mara', 'Mara ' + (i * 4 + j + 1))).join('\n\n') : DEFAULT_TEXT;
      return 'Chapter number ' + (i + 1) + '. ' + passage;
    });
  if (!texts.length) throw new Error('No chapters');
  const corpus = crypto.createHash('sha256').update(JSON.stringify(texts)).digest('hex');
  if (baseline && baseline.corpus !== corpus) throw new Error('Baseline text differs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-narration-'));
  const data = path.join(root, 'data');
  const cache = path.join(root, 'cache');
  let standin;
  let hooks;
  const id = 'benchmark-fixture';
  try {
    await fs.mkdir(data);
    await fs.mkdir(cache);
    Object.assign(process.env, { DATA_DIR: data, CACHE_DIR: cache, XANDRIO_TOKEN: crypto.randomUUID(),
      XANDRIO_VOICE_PROVIDERS: 'kokoro', KOKORO_AUTO_START: 'false', CHATTERBOX_AUTO_START: 'false',
      KOKORO_TTS_URL: primary.origin, KOKORO_TTS_AUDIO_FORMAT: 'wav' });
    if (sim) {
      standin = await fixture(Number(args.simulate));
      process.env.KOKORO_TTS_URL = 'http://127.0.0.1:' + standin.address().port;
      process.env.KOKORO_REPO_ID = 'hexgrad/Kokoro-82M';
      process.env.KOKORO_GPU_URL = process.env.KOKORO_TTS_URL;
    }
    if (!args.gpu) process.env.KOKORO_GPU_URL = '';
    const book = { id, title: 'Benchmark', language: 'en', addedAt: '2026-01-01', path: path.join(cache, id + '.epub') };
    await fs.writeFile(book.path, 'benchmark');
    await fs.utimes(book.path, new Date(0), new Date(0));
    await fs.writeFile(path.join(cache, id + '.chapters.json'), JSON.stringify({ _cacheVersion: 31,
      chapters: texts.map((text, i) => ({ title: 'Chapter ' + (i + 1), text })) }));
    await fs.writeFile(path.join(data, 'books.json'), JSON.stringify({ [id]: book }));
    await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({ voice: 'kokoro:af_heart' }));
    hooks = require('../server').__test;
    const coordinator = hooks.offlinePreparationCoordinator;
    const start = performance.now();
    await coordinator.request(id);
    await coordinator.waitForIdle(id);
    const wallSeconds = (performance.now() - start) / 1000;
    const status = await coordinator.status(id);
    if (status.state !== 'ready') throw new Error('Preparation failed: ' + JSON.stringify(status));
    const manifest = await hooks.getOfflineTransferManifest(id);
    const packages = createOfflineAudioPackage({ cacheDir: cache });
    let audioSeconds = 0;
    if (manifest.state !== 'ready' || manifest.chapters.length !== texts.length) throw new Error('Incomplete manifest');
    for (const item of manifest.chapters) {
      const pkg = await packages.inspectChapter({ bookId: id, chapterIndex: item.index,
        sourceVariantKey: sourceVariantKey(manifest.packageVariantKey) });
      if (!pkg.ready || pkg.provenance !== 'verified' || pkg.artifactId !== item.artifactId) {
        throw new Error('Unverified package ' + item.index);
      }
      const digest = crypto.createHash('sha256');
      for await (const bytes of require('node:fs').createReadStream(pkg.path)) digest.update(bytes);
      if ('sha256-' + digest.digest('hex') !== item.artifactId) throw new Error('Invalid package digest');
      audioSeconds += seconds(pkg.path);
    }
    const gpu = hooks.ttsQueue.accelerator?.snapshot();
    const chunks = hooks.ttsQueue.getQueueStatus().completed;
    const speedup = baseline ? baseline.wallSeconds / wallSeconds : undefined;
    const realtime = audioSeconds / wallSeconds;
    if (!chunks || !Number.isFinite(realtime) || realtime <= 0) throw new Error('Invalid measurement');
    if (args.gpu && (!gpu?.responses || gpu.fallbacks || gpu.responses !== chunks)) {
      throw new Error('Incomplete GPU coverage: ' + JSON.stringify(gpu));
    }
    if (baseline && (baseline.variant !== manifest.packageVariantKey || baseline.chunks !== chunks ||
        baseline.chapters !== texts.length || !(Math.abs(audioSeconds / baseline.audioSeconds - 1) <= 0.02))) {
      throw new Error('Baseline voice, chunking, chapter count or duration differs');
    }
    const report = JSON.stringify({
      mode: sim ? 'simulation' : 'engine', simulatedRealtime: sim ? Number(args.simulate) : undefined,
      corpus, variant: manifest.packageVariantKey, chapters: texts.length, chunks,
      wallSeconds, audioSeconds, realtime, gpu, speedup, fivefold: speedup === undefined ? undefined : speedup >= 5
    }, null, 2);
    if (args.output) await fs.writeFile(args.output, report + '\n', { flag: 'wx' });
    console.log(report);
    if (speedup && speedup < 5) process.exitCode = 1;
  } finally {
    await hooks?.offlinePreparationCoordinator.waitForIdle(id);
    await hooks?.offlinePlaybackStitcher.waitForIdle(id);
    standin?.close();
    standin?.closeAllConnections();
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().then(() => process.exit(process.exitCode || 0), error => { console.error(error); process.exit(1); });
