'use strict';

// A player that opens a book names the HLS stream it will ask for. The server
// then encodes while the player's other requests are on their way.

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const express = require('express');
const { createHlsAudioStreamer } = require('../lib/hls-audio-stream');
const { registerPlaybackRoutes } = require('../lib/routes/playback-routes');
const exec = promisify(execFile);

let passed = 0;
let failed = 0;

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-head-start-'));
  const file = path.join(dir, 'chapter.mp3');
  await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=8', file]);

  async function test(name, options, fn) {
    let clock = Date.now();
    const sources = [];
    const streamer = createHlsAudioStreamer({
      serveAudioFile() {}, rootDir: path.join(dir, randomUUID()), maintenanceIntervalMs: 0,
      now: () => clock, ...options
    });
    const app = express();
    app.use(express.json());
    registerPlaybackRoutes(app, {
      playbackOrchestrator: {
        resolveTier: async () => ({ tier: 'active', servedTier: 'instant', actualVoiceId: 'voice', variantKey: 'variant' }),
        startChapterAudio: async () => ({
          ready: options.ready !== false, status: 'ready', servedTier: 'instant', voiceId: 'voice', runwayRequiredChunks: 1
        }),
        chapterAudioStatus: async () => ({ ready: true, status: 'ready', servedTier: 'instant', voiceId: 'voice' }),
        prepareContinuousAudioStream: async ({ sessionId, startOffsetSeconds }) => {
          sources.push({ sessionId, startOffsetSeconds });
          return {
            chapterIndex: 0, format: 'mp3',
            async *iterateInputs() { yield { path: file, chapterIndex: 0, lastInChapter: true, seekable: true }; }
          };
        }
      },
      ttsForTier: () => ({}),
      generationJournal: {},
      offlinePreparationCoordinator: {},
      chapterAudioStreamer: {},
      hlsAudioStreamer: streamer,
      serveAudioFile() {},
      sendServerError(res, error) { res.status(500).json({ error: error.message }); },
      fs: {},
      getBookChapters: async () => ({ book: {}, chapters: [{ text: 'Some narration to hear.' }, { text: 'More of it.' }] })
    });
    const server = await new Promise(resolve => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const owner = randomUUID();
    const prepare = (session, body = {}) => fetch(`${base}/api/chunks/book/0/prepare-chapter-audio?purpose=playback-runway`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'playback-runway', offsetSeconds: 2.5, stream: session && { session, owner }, ...body })
    }).then(response => response.json());
    const playlist = session => fetch(
      `${base}/api/audio-hls/book/0/index.m3u8?tier=instant&voiceId=voice&session=${session}&offsetSeconds=2.5&owner=${owner}`
    );
    const until = async condition => {
      for (let attempt = 0; attempt < 200 && !condition(); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(condition(), 'condition was not reached');
    };
    try {
      await fn({ prepare, playlist, until, streamer, sources, advance: ms => { clock += ms; } });
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (error) {
      failed++;
      console.error(`  ✗ ${name}\n    ${error.stack}`);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await streamer.dispose();
    }
  }

  await test('the playlist request joins the encode that preparation started', {}, async ({ prepare, playlist, until, streamer, sources }) => {
    const session = randomUUID();
    assert.equal((await prepare(session)).ready, true);
    await until(() => [...streamer.sessionsById.values()][0]?.ready);
    const startedAt = performance.now();
    const response = await playlist(session);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /#EXTM3U[\s\S]*segment-000000\.m4s/);
    assert.ok(performance.now() - startedAt < 150, 'the first segment was already encoded');
    assert.deepEqual(sources, [{ sessionId: session, startOffsetSeconds: 2.5 }], 'one encode served both requests');
  });

  await test('no stream name, or audio that is not ready, starts nothing', { ready: false }, async ({ prepare, streamer }) => {
    await prepare(null);
    await prepare(randomUUID());
    await prepare('../bad', {});
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(streamer.sessionsById.size, 0);
  });

  await test('a head start never replaces a stream that may be playing', {}, async ({ prepare, playlist, until, streamer, advance }) => {
    const playing = randomUUID();
    assert.equal((await playlist(playing)).status, 200);
    const [live] = streamer.sessionsById.values();
    await prepare(randomUUID());
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual([...streamer.sessionsById.values()], [live]);
    advance(60_000);
    await prepare(randomUUID());
    await until(() => [...streamer.sessionsById.values()][0] !== live);
    assert.equal(streamer.sessionsById.size, 1, 'an idle stream of the same owner makes room');
  });

  await test('a head start leaves a free slot for a requested stream', { maxActiveSessions: 2 }, async ({ prepare, streamer }) => {
    const slow = randomUUID();
    streamer.prestart({ key: slow, ownerKey: 'someone-else', rateKey: 'someone-else', createSource: () => new Promise(() => {}) });
    assert.equal(streamer.sessionsById.size, 1);
    await prepare(randomUUID());
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(streamer.sessionsById.size, 1, 'the last slot stays free');
  });

  await test('a head start nobody asks for is dropped', { prestartClaimMs: 60 }, async ({ prepare, playlist, until, streamer }) => {
    await prepare(randomUUID());
    await until(() => streamer.sessionsById.size === 1);
    await until(() => streamer.sessionsById.size === 0);
    const session = randomUUID();
    await playlist(session);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(streamer.sessionsById.size, 1, 'a requested stream stays');
  });

  await fs.rm(dir, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})();
