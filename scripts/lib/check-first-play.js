'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

module.exports = async function checkFirstPlay({ dir, mode, request, headers, json, until, trace }, books) {
  const started = (await trace()).length;
  const library = async () => (await json('/api/library')).books.map(b => b.id).sort();
  const initial = await library();
  const search = '/api/audiobooks/search';
  for (const book of books.slice(0, 2)) {
    await fs.rm(path.join(dir, 'release-listen'), { force: true });
    await book.generate(dir);
    await mode(book.mode + '-hold');
    const { results } = await json(search, 'POST', { query: book.title }, 200, { ...headers, 'Cache-Control': 'no-cache' });
    // The full E2E run already owns the three-track edition of Along
    // the River. Exercise the new transfer, never the local Open action.
    const choices = results.filter(row => row.selection);
    assert.equal(choices.length, 1);
    assert.equal(choices[0].title, book.title);
    assert.equal(choices[0].fileCount, book.mode === 'listen-parts' ? 12 : 1);
    assert(results.filter(row => row.recordingId).every(row => initial.includes(row.recordingId) && !row.selection));
    const { jobId } = await json('/api/audiobooks/import', 'POST', { selection: choices[0].selection }, 202);
    const route = '/api/audiobooks/import/' + jobId + '/play/';
    const status = () => json('/api/download/' + jobId + '/status');
    await until(async () => {
      const state = await status();
      assert.equal(state.status, 'running');
      return state.canPlay;
    }, 'playback while the rest of the file is still blocked');
    assert.deepEqual(await library(), initial, 'keep unverified books out of the library');
    assert.equal((await request(route + '0', 'GET', undefined, {})).status, 401);
    assert.equal((await request(route + '0', 'GET', undefined, { ...headers, 'X-Xandrio-User-Id': 'other' })).status, 404);
    assert.equal((await request(route + '123', 'GET')).status, 404);
    const range = await request(route + '0', 'GET', undefined, { ...headers, Range: 'bytes=0-1' });
    assert.equal(range.status, 206);
    assert.equal((await range.arrayBuffer()).byteLength, 2);
    assert.match(range.headers.get('content-range'), /^bytes 0-1\//);
    assert.equal((await request(route + '0', 'GET', undefined, { ...headers, Range: 'bytes=999999999-'})).status, 416);
    for (const index of [0, 1]) {
      const response = await until(async () => {
        const part = await request(route + index);
        return part.status === 202 ? null : part;
      }, 'verified part ' + index);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-audio-offset'), index ? '8' : '0');
      assert.equal(response.headers.get('x-audio-duration'), index ? '30' : '8');
      assert.match(response.headers.get('cache-control'), /no-store/);
      const file = path.join(dir, 'playing-' + index + (book.mode === 'listen-m4b' ? '.m4a' : '.mp3'));
      const bytes = Buffer.from(await response.arrayBuffer());
      assert(bytes.length > 8192);
      assert(!bytes.includes(Buffer.from(book.title)), 'strip source tags');
      await fs.writeFile(file, bytes);
      const raw = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-t', '1', '-f', 's16le', '-']);
      assert(raw.length >= 32000 && raw.some(n => n > 10), 'the opening must decode to real speech');
    }
    if (book.mode === 'listen-m4b') {
      await json('/api/download/' + jobId + '/cancel', 'POST', {});
      await until(async () => (await status()).status === 'cancelled', 'cancellation revokes access');
    } else {
      await fs.writeFile(path.join(dir, 'release-listen'), '');
      const final = await until(async () => {
        const job = await status();
        if (job.status !== 'running') return job;
      }, 'finished MP3 book');
      assert.equal(final.status, 'complete');
      assert.equal((await json('/api/book/' + final.result.bookId)).chapters.length, book.chapters);
      await json('/api/book/' + final.result.bookId, 'DELETE');
    }
    assert(!(await status()).canPlay);
    assert.equal((await request(route + '0')).status, 404);
    assert.doesNotMatch((await trace()).slice(started), /UNEXPECTED|LEAK|tracker connect|createtorrent/);
    assert.deepEqual(await library(), initial);
  }
  console.log('PASS owner-only validated first play before full transfer, continuation, cancellation and atomic publication');
  const offset = (await trace()).length;
  await mode('request-wait');
  await json('/api/audiobooks/config', 'PUT', { catalog: 'audiobookbay' });
  const { requests } = await json(search, 'POST', { query: 'Jack Kerouac' }, 200, { ...headers, 'Cache-Control': 'no-cache' });
  const { selection } = requests.find(item => item.title === 'Big Sur');
  const { jobId } = await json('/api/audiobooks/import', 'POST', { selection, confirmRequest: true }, 202);
  const status = () => json('/api/download/' + jobId + '/status');
  await until(async () => (await status()).detail.includes('34%'), 'a confirmed but unfinished TorBox request');
  assert.equal((await status()).canPlay, false);
  assert.doesNotMatch((await trace()).slice(offset), /requestdl/);
  await fs.rm(path.join(dir, 'release-listen'), { force: true });
  await mode('request-listen');
  await until(async () => (await status()).canPlay, 'rechecked TorBox request becomes playable');
  assert.deepEqual(await library(), initial);
  const audio = await request('/api/audiobooks/import/' + jobId + '/play/0');
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get('content-type'), 'audio/mp4');
  await audio.arrayBuffer();
  await fs.writeFile(path.join(dir, 'release-listen'), '');
  const complete = await until(async () => {
    const job = await status();
    if (job.status !== 'running') return job;
  }, 'confirmed recording automatically added');
  assert.equal(complete.status, 'complete');
  const log = (await trace()).slice(offset);
  assert.equal(log.match(/createtorrent/g)?.length, 1);
  assert.equal(log.match(/torrents\/requestdl/g)?.length, 1);
  const intervals = Array.from(log.matchAll(/^bytes (\d+)-(\d+)$/gm), m => [+m[1], +m[2]]).sort((a, b) => a[0] - b[0]);
  let position = 0;
  for (const [start, end] of intervals) {
    assert.equal(start, position, 'no skipped or repeated bytes');
    position = end + 1;
  }
  assert.equal(position, (await fs.stat(path.join(dir, 'voice.m4b'))).size);
  await json('/api/book/' + complete.result.bookId, 'DELETE');
  await json('/api/audiobooks/config', 'PUT', { catalog: 'none' });
  assert.deepEqual(await library(), initial);
  console.log('PASS no file access until TorBox is ready, one confirmed request, exact byte coverage, automatic import');
  const voice = path.join(dir, 'voice.m4b');
  const full = path.join(dir, 'full.m4b');
  await fs.rename(voice, full);
  for (const [fastStart, seconds] of [[false, 360], [true, 360], [true, 3600]]) {
    execFileSync('ffmpeg', ['-y', '-nostdin', '-v', 'error', '-f', 'aac', '-i', path.join(dir, 'hour.aac'), '-map', '0:a:0',
      '-t', String(seconds), '-c:a', 'copy', ...(fastStart ? ['-movflags', '+faststart'] : []), '-f', 'mp4', voice]);
    const file = await fs.readFile(voice);
    if (seconds === 360) assert(file.length > 2 * 1024 ** 2 && file.length < 16 * 1024 ** 2);
    else assert(file.indexOf('mdat') > 512 * 1024, 'a large opening index');
    assert.equal(file.indexOf('moov') < file.indexOf('mdat'), fastStart);
    await fs.rm(path.join(dir, 'release-listen'), { force: true });
    await mode(seconds === 360 ? 'listen-m4b-hold' : 'listen-m4b-index-' + file.indexOf('mdat') + '-hold');
    const result = await json(search, 'POST', { query: books[0].title }, 200, { ...headers, 'Cache-Control': 'no-cache' });
    const job = await json('/api/audiobooks/import', 'POST', { selection: result.results[0].selection }, 202);
    const route = '/api/download/' + job.jobId;
    await until(async () => (await json(route + '/status')).canPlay, 'playable audio after the sample index');
    await json(route + '/cancel', 'POST', {});
    await until(async () => (await json(route + '/status')).status === 'cancelled', 'short recording cancelled');
    assert.deepEqual(await library(), initial);
  }
  await fs.rename(full, voice);
  console.log('PASS short M4Bs with the index at either end and a large front index with only one chunk of audio');
};
