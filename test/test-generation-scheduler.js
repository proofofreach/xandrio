const assert = require('assert');
const GenerationScheduler = require('../lib/generation-scheduler');
const TTSQueue = require('../lib/tts-queue');

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

async function run() {
  let passed = 0;
  let failed = 0;
  const test = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (err) {
      failed++;
      console.error(`  ✗ ${name}: ${err.stack || err.message}`);
    }
  };

  console.log('\nGeneration Scheduler Tests\n');

  await test('foreground GPU work runs before queued background work', async () => {
    const scheduler = new GenerationScheduler({ capacities: { gpu: 1 } });
    const blocker = deferred();
    const order = [];

    const active = scheduler.run({ resource: 'gpu', priority: 'background' }, async () => {
      order.push('active-background');
      await blocker.promise;
    });
    await new Promise(resolve => setImmediate(resolve));

    const background = scheduler.run({ resource: 'gpu', priority: 'background' }, async () => {
      order.push('queued-background');
    });
    const foreground = scheduler.run({ resource: 'gpu', priority: 'immediate' }, async () => {
      order.push('foreground');
    });

    blocker.resolve();
    await Promise.all([active, background, foreground]);
    assert.deepStrictEqual(order, ['active-background', 'foreground', 'queued-background']);
  });

  await test('separate TTS queues share one GPU capacity', async () => {
    let active = 0;
    let maximum = 0;
    class SharedQueue extends TTSQueue {
      async _generateTTS() {
        active++;
        maximum = Math.max(maximum, active);
        await new Promise(resolve => setTimeout(resolve, 20));
        active--;
      }
    }
    const scheduler = new GenerationScheduler({ capacities: { gpu: 1 } });
    const first = new SharedQueue({ generationScheduler: scheduler });
    const second = new SharedQueue({ generationScheduler: scheduler });
    const firstId = await first.enqueue({ text: 'one', outputPath: '/tmp/scheduler-one.mp3', voice: 'kokoro:af_heart' });
    const secondId = await second.enqueue({ text: 'two', outputPath: '/tmp/scheduler-two.mp3', voice: 'chatterbox:default' });
    await Promise.all([first.waitFor(firstId), second.waitFor(secondId)]);
    assert.strictEqual(maximum, 1);
  });

  await test('queued work can be cancelled before scarce-resource admission', async () => {
    const scheduler = new GenerationScheduler({ capacities: { gpu: 1 } });
    const blocker = deferred();
    const active = scheduler.run({}, () => blocker.promise);
    const pending = scheduler.run({}, async () => { throw new Error('cancelled work ran'); });
    assert.strictEqual(pending.cancel(), true);
    await assert.rejects(pending, err => err.name === 'AbortError');
    blocker.resolve();
    await active;
  });

  await test('already-admitted work receives cancellation signal and releases capacity after settling', async () => {
    const scheduler = new GenerationScheduler({ capacities: { gpu: 1 } });
    let observedContext = null;
    let secondStarted = false;
    const admitted = scheduler.run({ resource: 'gpu', priority: 'background' }, context => {
      observedContext = context;
      return new Promise((resolve, reject) => {
        context.signal.addEventListener('abort', () => {
          const error = new Error('cooperative stop');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    });
    await new Promise(resolve => setImmediate(resolve));
    const second = scheduler.run({ resource: 'gpu' }, async () => { secondStarted = true; });
    assert.strictEqual(scheduler.getStatus().active, 1);
    assert.strictEqual(scheduler.getStatus().queued, 1);
    assert.strictEqual(admitted.cancel(), true);
    assert.strictEqual(observedContext.resource, 'gpu');
    assert.strictEqual(observedContext.priority, 'background');
    assert.strictEqual(observedContext.signal.aborted, true);
    assert.strictEqual(secondStarted, false, 'capacity remains held until admitted work settles');
    await assert.rejects(admitted, error => error.name === 'AbortError');
    await second;
    assert.strictEqual(secondStarted, true);
    assert.deepStrictEqual(scheduler.getStatus(), { active: 0, queued: 0 });
    assert.strictEqual(admitted.cancel(), false, 'settled admission cannot be cancelled twice');
  });

  await test('queue cancellation before GPU admission never starts engine work', async () => {
    const scheduler = new GenerationScheduler({ capacities: { gpu: 1 } });
    const blocker = deferred();
    const active = scheduler.run({ resource: 'gpu' }, () => blocker.promise);
    let starts = 0;
    class PendingQueue extends TTSQueue {
      async _generateTTS() { starts++; }
    }
    const queue = new PendingQueue({ generationScheduler: scheduler });
    const id = await queue.enqueue({
      text: 'never starts', outputPath: '/tmp/cancel-before-admission.mp3', voice: 'kokoro:af_heart'
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(queue.cancel(id), true);
    await assert.rejects(queue.waitFor(id), /cancelled|Unknown/);
    assert.strictEqual(starts, 0);
    blocker.resolve();
    await active;
  });

  await test('live priority promotes a TTS job waiting for GPU admission', async () => {
    const scheduler = new GenerationScheduler({ capacities: { gpu: 1 } });
    const blocker = deferred();
    const order = [];
    const active = scheduler.run({ resource: 'gpu' }, () => blocker.promise);
    class PendingQueue extends TTSQueue {
      async _generateTTS() { order.push('stream-next'); }
    }
    const queue = new PendingQueue({ generationScheduler: scheduler });
    const id = await queue.enqueue({
      text: 'next streamed chunk',
      outputPath: '/tmp/promote-before-admission.mp3',
      priority: 'background',
      voice: 'kokoro:af_heart'
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(queue.getStatus(id).status, 'generating');
    assert.strictEqual(queue.prioritize(id, 'immediate'), true);
    const competing = scheduler.run(
      { resource: 'gpu', priority: 'next' },
      async () => order.push('other-next')
    );
    blocker.resolve();
    await Promise.all([active, queue.waitFor(id), competing]);
    assert.deepStrictEqual(order, ['stream-next', 'other-next']);
  });

  await test('aged background work never overtakes newly queued live playback', async () => {
    const scheduler = new GenerationScheduler({ capacities: { gpu: 1 }, backgroundAgingMs: 5 });
    const blocker = deferred();
    const order = [];
    const active = scheduler.run({}, () => blocker.promise);
    const oldBackground = scheduler.run({ priority: 'background' }, async () => order.push('background'));
    await new Promise(resolve => setTimeout(resolve, 12));
    const immediate = scheduler.run({ priority: 'immediate' }, async () => order.push('immediate'));
    blocker.resolve();
    await Promise.all([active, oldBackground, immediate]);
    assert.deepStrictEqual(order, ['immediate', 'background']);
  });

  await test('capacity-one fairness admits a waiting download after four look-ahead chunks', async () => {
    const scheduler = new GenerationScheduler({
      capacities: { gpu: 1 },
      lookaheadBurst: 4,
      downloadMaxWaitMs: 30_000
    });
    const blocker = deferred();
    const order = [];
    const active = scheduler.run({ resource: 'gpu', priority: 'background' }, () => blocker.promise);
    const lookahead = Array.from({ length: 5 }, (_, index) => scheduler.run(
      { resource: 'gpu', priority: 'lookahead' },
      async () => order.push(`lookahead-${index}`)
    ));
    const download = scheduler.run(
      { resource: 'gpu', priority: 'download' },
      async () => order.push('download')
    );

    blocker.resolve();
    await Promise.all([active, ...lookahead, download]);
    assert.deepStrictEqual(order, [
      'lookahead-0',
      'lookahead-1',
      'lookahead-2',
      'lookahead-3',
      'download',
      'lookahead-4'
    ]);
  });

  await test('capacity-one fairness admits a download after thirty seconds of waiting', async () => {
    let clock = 0;
    const scheduler = new GenerationScheduler({
      capacities: { gpu: 1 },
      lookaheadBurst: 100,
      downloadMaxWaitMs: 30_000,
      now: () => clock
    });
    const blocker = deferred();
    const order = [];
    const active = scheduler.run({ resource: 'gpu', priority: 'background' }, () => blocker.promise);
    const download = scheduler.run(
      { resource: 'gpu', priority: 'download' },
      async () => order.push('download')
    );
    const lookahead = scheduler.run(
      { resource: 'gpu', priority: 'lookahead' },
      async () => order.push('lookahead')
    );

    clock = 30_000;
    blocker.resolve();
    await Promise.all([active, download, lookahead]);
    assert.deepStrictEqual(order, ['download', 'lookahead']);
  });

  await test('work can hand its slot back early, exactly once', async () => {
    const scheduler = new GenerationScheduler({ capacities: { gpu: 1 } });
    const mastering = deferred();
    const second = deferred();
    let running = 0;
    const first = scheduler.run({}, async ({ release }) => {
      release();
      release();
      await mastering.promise;
      return 'first';
    });
    const next = scheduler.run({}, async () => { running++; await second.promise; });
    const third = scheduler.run({}, async () => { running++; });
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(running, 1, 'one successor starts while the first is still settling');
    mastering.resolve();
    assert.strictEqual(await first, 'first');
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(running, 1, 'settling must not free the successor\'s slot');
    second.resolve();
    await Promise.all([next, third]);
    assert.deepStrictEqual(scheduler.getStatus(), { active: 0, queued: 0 });
  });

  // Drives the real HTTP synthesis path; only ffmpeg and probing are replaced.
  async function overlapRun({ voice, urlVariable, rejectFirstTake = false }) {
    const http = require('http');
    const os = require('os');
    const path = require('path');
    const fs = require('fs/promises');
    const wav = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVEfmt ', 'latin1'), Buffer.alloc(64)]);
    const seen = { engine: 0, engineMax: 0, mastering: 0, masteringMax: 0, overlapped: false, requests: 0 };
    const server = http.createServer((req, res) => {
      seen.requests++;
      seen.engine++;
      seen.engineMax = Math.max(seen.engineMax, seen.engine);
      if (seen.mastering > 0) seen.overlapped = true;
      setTimeout(() => {
        seen.engine--;
        res.writeHead(200, { 'Content-Type': 'audio/wav' });
        res.end(wav);
      }, 15);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const previous = process.env[urlVariable];
    process.env[urlVariable] = `http://127.0.0.1:${server.address().port}`;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-overlap-'));
    let inspections = 0;
    class Queue extends TTSQueue {
      async _convertWavBufferToOutput(buffer, outputPath) {
        seen.mastering++;
        seen.masteringMax = Math.max(seen.masteringMax, seen.mastering);
        await new Promise(resolve => setTimeout(resolve, 60));
        await fs.writeFile(outputPath, buffer);
        seen.mastering--;
      }
      async _inspectHttpAudio() {
        inspections++;
        return { accepted: !(rejectFirstTake && inspections === 1), measuredDuration: 1, speechSeconds: 1, noiseProfile: null };
      }
    }
    try {
      const queue = new Queue({
        maxConcurrent: 1,
        cacheDir: directory,
        generationScheduler: new GenerationScheduler({ capacities: { gpu: 1 } })
      });
      const ids = [];
      for (let i = 0; i < 6; i++) {
        ids.push(await queue.enqueue({
          text: `This is sentence number ${i} of the test.`,
          outputPath: path.join(directory, `${i}.mp3`),
          voice
        }));
      }
      await Promise.all(ids.map(id => queue.waitFor(id)));
      seen.status = queue.getQueueStatus();
      return seen;
    } finally {
      if (previous === undefined) delete process.env[urlVariable];
      else process.env[urlVariable] = previous;
      await new Promise(resolve => server.close(resolve));
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  await test('Kokoro synthesizes the next chunk while the last one is mastered', async () => {
    const seen = await overlapRun({ voice: 'kokoro:af_heart', urlVariable: 'KOKORO_TTS_URL' });
    assert.strictEqual(seen.overlapped, true);
    assert.strictEqual(seen.engineMax, 1, 'the engine still renders one chunk at a time');
    assert.ok(seen.masteringMax <= 3, `mastering backlog is bounded, saw ${seen.masteringMax}`);
    assert.strictEqual(seen.requests, 6);
    assert.strictEqual(seen.status.active, 0);
    assert.strictEqual(seen.status.completed, 6);
  });

  await test('a rejected Kokoro take is rendered again after its slot was released', async () => {
    const seen = await overlapRun({ voice: 'kokoro:af_heart', urlVariable: 'KOKORO_TTS_URL', rejectFirstTake: true });
    assert.strictEqual(seen.requests, 7);
    assert.strictEqual(seen.status.completed, 6);
  });

  await test('engines that do not opt in keep their slot through mastering', async () => {
    const seen = await overlapRun({ voice: 'chatterbox:default', urlVariable: 'CHATTERBOX_TTS_URL' });
    assert.strictEqual(seen.overlapped, false);
    assert.strictEqual(seen.masteringMax, 1);
    assert.strictEqual(seen.status.completed, 6);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

run();
