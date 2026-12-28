'use strict';

// Run the same authenticated search, cover, import and playback routes as the
// app. Only the provider boundary is simulated. No network access or API key.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const execFile = require('node:util').promisify(require('node:child_process').execFile);

const ms = start => Math.round((performance.now() - start) * 10) / 10;

module.exports = async function benchmarkRecordings({ dir, request, headers, json, mode, trace, credentials }) {
  const connect = () => json('/api/audiobooks/config', 'PUT', { apiKey: credentials.apiKey, catalog: 'all' });
  async function search() {
    const offset = (await trace()).length;
    const start = performance.now();
    const res = await request('/api/audiobooks/search', 'POST', { query: 'Ayn Rand' }, {
      ...headers, Accept: 'application/x-ndjson, application/json'
    });
    assert.equal(res.status, 200);
    let buffer = '', first, firstRequest, cover, final;
    for await (const line of res.body.pipeThrough(new TextDecoderStream())) {
      // Each network read can contain part of a line or several complete ones.
      buffer += line;
      const frames = buffer.split('\n');
      buffer = frames.pop();
      for (const frame of frames) if (frame) accept(JSON.parse(frame));
    }
    if (buffer) accept(JSON.parse(buffer));
    const complete = ms(start);
    assert(final && !final.partial && !final.warnings.length);
    assert.deepEqual(final.results.map(r => r.title), ['Atlas Shrugged']);
    assert.equal(final.requests.length, 7);
    assert(firstRequest !== undefined);
    assert.equal(final.unavailable.length, 7);
    const covered = await cover;
    const calls = (await trace()).slice(offset).trim().split('\n').filter(Boolean).length;
    return { first, firstRequest, covered, complete, calls };
    function accept(frame) {
      final = frame;
      if (frame.requests?.length) firstRequest ??= ms(start);
      if (cover || !frame.results?.length) return;
      const match = frame.results[0];
      assert(match.selection && match.title === 'Atlas Shrugged');
      first = ms(start);
      cover = request(match.coverUrl).then(async result => {
        assert.equal(result.status, 200);
        assert((await result.arrayBuffer()).byteLength > 1200);
        return ms(start);
      });
    }
  }
  for (let run = 0; run < 3; run++) {
    await connect();
    await fs.rm(path.join(dir, 'cache/search-covers'), { recursive: true, force: true });
    await mode('timed-normal');
    const fresh = await search();
    const repeat = await search();
    await connect();
    await mode('timed-tail');
    const slowDetail = await search();
    console.log(JSON.stringify({ run, fresh, repeat, slowDetail }));
  }
  await mode('timed-media');
  await connect();
  await makeChapteredBook(dir);
  const { results: [choice] } = await json('/api/audiobooks/search', 'POST', { bookId: 'quiet' });
  const jacket = await request(choice.coverUrl);
  assert.equal(jacket.status, 200);
  await jacket.arrayBuffer();
  for (let run = 0; run < 3; run++) {
    const start = performance.now();
    const { jobId } = await json('/api/audiobooks/import', 'POST', { selection: choice.selection }, 202);
    // Use the same terminal event as the app. Polling adds its own delay.
    const events = await fetch(new URL(`/api/download/${jobId}/events`, jacket.url),
      { headers, signal: AbortSignal.timeout(180000) });
    assert(events.ok);
    let pending = '', id, fetched;
    for await (const chunk of events.body.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const job = JSON.parse(line.slice(6));
        if (job.step === 5) fetched ??= ms(start);
        assert.equal(job.error, null);
        if (job.status === 'complete') id = job.result.bookId;
      }
      if (id) break;
    }
    assert(id && fetched);
    const audio = await request('/api/audio/' + id + '/0', 'GET', undefined, { ...headers, Range: 'bytes=0-511' });
    assert.equal(audio.status, 206);
    assert.equal((await audio.arrayBuffer()).byteLength, 512);
    const playable = ms(start);
    const { chapters } = await json('/api/book/' + id);
    assert.equal(chapters.length, 12);
    assert.equal(chapters.at(-1).title, 'Section 12');
    console.log(JSON.stringify({ run, bytes: choice.bytes, transferAndChecks: fetched,
      prepareAndServe: Math.round((playable - fetched) * 10) / 10, playable, type: audio.headers.get('content-type') }));
    await json('/api/book/' + id, 'DELETE');
  }
};

async function makeChapteredBook(dir) {
  // One hour of the project's own voice sample. Include chapter markers so
  // that timings cover splitting, validation and publishing the whole book.
  const wav = path.resolve(__dirname, '../../tts-benchmark-samples/kokoro-af-heart.wav');
  const meta = path.join(dir, 'long-chapters.txt');
  await fs.writeFile(meta, ';FFMETADATA1\n' + Array.from({ length: 12 }, (_, i) =>
    `[CHAPTER]\nTIMEBASE=1/1\nSTART=${i * 300}\nEND=${i * 300 + 300}\ntitle=Section ${i + 1}\n`).join(''));
  const excerpt = path.join(dir, 'sample.aac');
  const hour = path.join(dir, 'hour.aac');
  await execFile('ffmpeg', ['-y', '-nostdin', '-v', 'error', '-stream_loop', '-1', '-i', wav, '-t', '60', '-ar', '44100',
    '-ac', '2', '-c:a', 'aac', '-b:a', '96k', '-f', 'adts', excerpt]);
  const sample = await fs.readFile(excerpt);
  await fs.rm(hour, { force: true });
  for (let minute = 0; minute < 60; minute++) await fs.appendFile(hour, sample);
  await execFile('ffmpeg', ['-y', '-nostdin', '-v', 'error', '-f', 'aac', '-i', hour, '-i', meta,
    '-map_chapters', '1', '-t', '3600', '-c:a', 'copy', '-f', 'mp4', path.join(dir, 'voice.m4b')]);
}

module.exports.makeChapteredBook = makeChapteredBook;
