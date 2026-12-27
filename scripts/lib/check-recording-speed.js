'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const search = '/api/audiobooks/search';
const config = '/api/audiobooks/config';
const author = { query: 'Ayn Rand' };

// Hold a real provider boundary open until a usable result has crossed HTTP.
// This tests the ordering rather than the speed of the machine running CI.
async function checkDiscovery({ dir, request, headers, json, mode, trace, until, forbidden, credentials }) {
  const fresh = { ...headers, 'Cache-Control': 'no-cache' };
  const stream = async (body = author) => {
    const res = await request(search, 'POST', body, { ...headers, Accept: 'application/x-ndjson, application/json' });
    assert.match(res.headers.get('content-type'), /^application\/x-ndjson/);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    return {
      async frame() {
        while (!pending.includes('\n')) {
          const { value, done } = await reader.read();
          assert(!done, 'Search ended without a final result');
          pending += value;
        }
        const cut = pending.indexOf('\n');
        const line = pending.slice(0, cut);
        pending = pending.slice(cut + 1);
        assert.doesNotMatch(line, forbidden);
        return JSON.parse(line);
      },
      cancel: () => reader.cancel()
    };
  };
  const reset = () => json(config, 'PUT', { catalog: 'audiobookbay', autoSearch: false });
  await reset();
  await mode('delayed-detail');
  const offset = (await trace()).length;
  const first = await stream();
  const partial = await first.frame();
  assert(partial.partial && partial.results[0].selection && !partial.unavailable.length);
  assert.equal(partial.results[0].title, 'Atlas Shrugged');
  assert.equal(partial.requests.length, 6, 'offer checked requests alongside a ready book before the slow detail finishes');
  assert(partial.requests.every(item => item.selection && !item.format));
  assert.match((await trace()).slice(offset), /waiting detail/);
  const other = await stream();
  const shared = await other.frame();
  assert(shared.partial);
  assert.notEqual(shared.results[0].selection, partial.results[0].selection);
  assert.notEqual(shared.requests[0].selection, partial.requests[0].selection);
  await first.cancel();
  await fs.writeFile(path.join(dir, 'release-detail'), '');
  const final = await other.frame();
  assert.equal(final.partial, false);
  assert.equal(final.results[0].selection, shared.results[0].selection);
  assert.equal(final.requests.length, 7);
  for (const choice of shared.requests) {
    assert.equal(final.requests.find(item => item.title === choice.title)?.selection, choice.selection);
  }
  assert.equal(final.unavailable.length, 7);
  assert.deepEqual(final.warnings, []);
  const log = (await trace()).slice(offset);
  assert.equal(log.match(/downloads\/search/g)?.length, 1);
  assert.equal(log.match(/\/stream\/audiobook/g)?.length, 8);
  assert.equal(log.match(/torrents\/checkcached/g)?.length, 2);
  assert.doesNotMatch(log, /cancelled detail|createtorrent|requestdl/);
  await other.cancel();
  console.log('PASS a verified edition is usable before the last detail and coalesced readers can leave independently');
  const before = await trace();
  const warm = await json(search, 'POST', author);
  assert.equal(await trace(), before);
  assert.deepEqual(warm.unavailable, final.unavailable);
  assert.notEqual(warm.results[0].selection, final.results[0].selection);
  const title = await stream({ query: 'Atlas Shrugged' });
  const preview = await title.frame();
  assert(preview.partial && preview.results[0].title === 'Atlas Shrugged');
  assert.notEqual(preview.results[0].selection, warm.results[0].selection);
  await fs.writeFile(path.join(dir, 'release-title'), '');
  let complete;
  do { complete = await title.frame(); } while (complete.partial);
  assert.equal(complete.results[0].selection, preview.results[0].selection);
  const titleCalls = (await trace()).slice(before.length);
  assert.match(titleCalls, /catalog.*Atlas%20Shrugged/);
  assert.match(titleCalls, /checkcached/);
  assert.doesNotMatch(titleCalls, /\/stream\/audiobook/);
  await title.cancel();
  const afterTitle = await trace();
  const alt = { ...headers, 'X-Xandrio-User-Id': 'other-owner' };
  await json('/api/audiobooks/import', 'POST', { selection: warm.results[0].selection }, 409, alt);
  await json(search, 'POST', author, 200, alt);
  assert.match((await trace()).slice(afterTitle.length), /downloads\/search/);
  await mode('miss');
  const refreshed = await json(search, 'POST', author, 200, fresh);
  assert.equal(refreshed.results.length, 0);
  await mode('');
  assert.equal((await json(search, 'POST', author)).results.length, 1);
  await reset();
  await mode('delayed-account');
  const account = await stream();
  assert.equal((await account.frame()).results[0].title, 'Atlas Shrugged');
  await account.cancel();
  await until(async () => (await trace()).includes('cancelled account'), 'last reader cancels remote work');
  await reset();
  const invalidated = await stream();
  assert((await invalidated.frame()).partial);
  await json(config, 'DELETE');
  const ended = await invalidated.frame();
  assert(ended.error && !ended.partial && !ended.results.length);
  await invalidated.cancel();
  await mode('');
  await json(config, 'PUT', credentials);
  console.log('PASS warm search, per-owner selections, live refresh, abandoned requests and disconnect during streaming');
}

async function checkTransfer({ dir, mode, trace, look, begin, finish, until, json, request, headers }) {
  const file = path.join(dir, 'voice.m4b');
  const original = await fs.readFile(file);
  // A legal MP4 padding box exercises the large-file path without storing a
  // large media fixture. Preserve the chapter table and the AAC packets.
  const padding = Buffer.alloc(20 * 1024 * 1024);
  padding.writeUInt32BE(padding.length);
  padding.write('free', 4);
  await fs.appendFile(file, padding);
  try {
    const fallback = ['range-ignored', 'range-weak', 'range-unsupported', 'range-busy', 'range-expired'];
    for (const scenario of ['range-ok', ...fallback, 'range-wrong', 'range-short', 'range-changed', 'range-hold']) {
      await mode(scenario);
      const choice = (await look({ bookId: 'quiet' }, true)).results[0];
      const offset = (await trace()).length;
      const job = await begin(choice.selection);
      if (scenario === 'range-hold') {
        await until(async () => (await trace()).slice(offset).includes('waiting transfer'), 'parallel ranges started');
        await json('/api/download/' + job.jobId + '/cancel', 'POST', {});
        await finish(job, 'cancelled');
        assert.match((await trace()).slice(offset), /cancelled transfer/);
      } else if (scenario === 'range-ok' || fallback.includes(scenario)) {
        const id = await finish(job);
        const audio = await request('/api/audio/' + id + '/0', 'GET', undefined, { ...headers, Range: 'bytes=0-511' });
        assert.equal(audio.status, 206);
        assert.equal(audio.headers.get('content-type'), 'audio/mp4');
        assert.equal((await audio.arrayBuffer()).byteLength, 512);
        const track = path.join(dir, 'cache', id + '.recording', '0.m4a');
        assert.deepEqual((await fs.readdir(path.dirname(track))).sort(), ['0.m4a', '1.m4a', 'chapters.json']);
        assert.equal(execFileSync('ffprobe', ['-loglevel', 'error', '-select_streams', 'a', '-show_entries',
          'stream=codec_name', '-of', 'csv=p=0', track], { encoding: 'utf8' }).trim(), 'aac');
        const packets = input => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', input,
          '-map', '0:a:0', '-c:a', 'copy', '-f', 'adts', 'pipe:1']);
        const joined = Buffer.concat([packets(track), packets(path.join(path.dirname(track), '1.m4a'))]);
        assert(joined.equals(packets(file)), 'chapter splitting must preserve every AAC packet in order');
        await json('/api/book/' + id, 'DELETE');
      } else {
        await finish(job, 'failed');
      }
      const log = (await trace()).slice(offset);
      if (scenario === 'range-ok') {
        const ranges = Array.from(log.matchAll(/bytes (\d+)-(\d+)/g), m => [Number(m[1]), Number(m[2])]).sort((a, b) => a[0] - b[0]);
        assert(ranges.length > 1 && ranges.length <= 16);
        let next = 0;
        for (const [start, end] of ranges) { assert.equal(start, next); next = end + 1; }
        assert.equal(next, original.length + padding.length);
        assert.doesNotMatch(log, /bytes full/);
      } else if (fallback.includes(scenario)) {
        assert.equal(log.match(/bytes full/g)?.length, 1);
        assert.equal(log.match(/requestdl/g)?.length, scenario === 'range-expired' ? 2 : 1);
      }
      assert.equal((await json('/api/library')).books.length, 2);
    }
    // A valid container with damaged AAC packets passes a metadata probe.
    // Stream copy alone would let that file become a playable library entry.
    await mode('');
    const broken = Buffer.from(original);
    const payload = broken.indexOf('mdat') + 4;
    assert(payload > 4);
    broken.fill(0xff, payload + 512, payload + 4096);
    await fs.writeFile(file, broken);
    const invalid = (await look({ bookId: 'quiet' }, true)).results[0];
    await finish(await begin(invalid.selection), 'failed');
    assert.equal((await json('/api/library')).books.length, 2);
    // ALAC has less consistent browser support. Exercise the compatibility path too.
    const pcm = path.join(dir, 'compatibility.m4a');
    await fs.writeFile(file, original);
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', file, '-map', '0:a:0', '-c:a', 'alac', pcm]);
    await fs.copyFile(pcm, file);
    const alac = (await look({ bookId: 'quiet' }, true)).results[0];
    const compatible = await finish(await begin(alac.selection));
    assert.equal((await request('/api/audio/' + compatible + '/0', 'HEAD')).headers.get('content-type'), 'audio/mpeg');
    assert.equal((await json('/api/book/' + compatible)).chapters.length, 2);
    await json('/api/book/' + compatible, 'DELETE');
  } finally {
    await fs.writeFile(file, original);
    await mode('');
  }
  console.log('PASS parallel file ranges, strong validators, whole-file fallback, incomplete data, cancellation and native AAC');
}

module.exports = { checkDiscovery, checkTransfer };
