'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

module.exports = async function checkCatalogs({ dir, mode, trace, look, json, finish, credentials, request, headers }) {
  const config = '/api/audiobooks/config';
  const add = '/api/audiobooks/import';
  const query = { query: 'Harry Potter Stephen Fry' };
  const fifth = 'Harry Potter and the Order of the Phoenix';
  const start = (await trace()).length;
  const calls = async () => (await trace()).slice(start);
  // Hold every upstream call until the first actionable frame has arrived.
  // A slower test machine must still prove the same ordering.
  async function preview(provider, query, check, fresh = false) {
    const file = path.join(dir, 'release-' + provider);
    await fs.rm(file, { force: true });
    await mode(provider);
    const offset = (await trace()).length;
    const res = await request('/api/audiobooks/search', 'POST', { query }, {
      ...headers, Accept: 'application/x-ndjson', ...(fresh && { 'Cache-Control': 'no-cache' })
    });
    assert.match(res.headers.get('content-type'), /x-ndjson/);
    let body = '', first;
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      body += chunk;
      if (!first && body.includes('\n')) {
        first = JSON.parse(body.split('\n')[0]);
        assert(first.partial);
        check(first);
        await fs.writeFile(file, '');
      }
    }
    assert.match((await trace()).slice(offset), /waiting /, 'fresh provider work still runs');
    assert.doesNotMatch(body, /magnet:|topsecret|only-a-test|[a-f0-9]{40}/);
    const final = JSON.parse(body.trim().split('\n').at(-1));
    assert.equal(final.partial, false);
    assert.deepEqual(final.warnings, []);
    return final;
  }
  await mode('request-wait');
  await json(config, 'PUT', { apiKey: credentials.apiKey, catalog: 'audiobookbay' });
  const author = await look({ query: 'Jack Kerouac' });
  const previous = author.requests.find(r => r.title === 'Big Sur');
  assert(previous.selection && !author.results.length);
  let choice;
  const repeat = await preview('request-held', 'Jack Kerouac', frame => {
    assert.equal(frame.requests.length, 10);
    assert.equal(frame.results.length, 0);
    choice = frame.requests.find(r => r.title === 'Big Sur').selection;
    assert(choice && choice !== previous.selection);
  });
  assert.equal(repeat.requests.find(r => r.title === 'Big Sur').selection, choice);
  const title = await preview('request-held', 'Big Sur', frame => {
    assert.deepEqual(frame.requests.map(r => r.title), ['Big Sur']);
    assert(frame.requests[0].directMatch && frame.requests[0].selection !== choice);
    choice = frame.requests[0].selection;
  });
  assert.equal(title.requests[0].selection, choice);
  await json(add, 'POST', { selection: choice }, 409);
  await mode('request-now-ready');
  const beforeRecheck = (await trace()).length;
  const upgraded = await look({ query: 'Jack Kerouac' });
  assert.deepEqual(upgraded.results.map(r => r.title), ['Big Sur']);
  assert(upgraded.results[0].selection && !upgraded.requests.some(r => r.title === 'Big Sur'));
  const recheck = (await trace()).slice(beforeRecheck);
  assert.match(recheck, /downloads\/search/);
  assert.equal(recheck.match(/checkcached/g)?.length, 1);
  assert.doesNotMatch(recheck, /\/(?:catalog|stream)\/audiobook/);
  await mode('request-wait');
  const force = (await trace()).length;
  const manuallyRefreshed = await look({ query: 'Jack Kerouac' }, true);
  assert.equal(manuallyRefreshed.results.length, 0);
  assert.match((await trace()).slice(force), /\/catalog\/audiobook/);
  // Two batches have already returned by the time the desired listing
  // arrives. One unrelated slow detail must not hold up the third batch.
  await mode('request-staggered');
  const staggered = (await trace()).length;
  const response = await request('/api/audiobooks/search', 'POST', { query: 'Jack Kerouac' }, {
    ...headers, Accept: 'application/x-ndjson', 'Cache-Control': 'no-cache'
  });
  let frames = '', released = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    frames += chunk;
    if (!released && frames.includes('"Big Sur"')) {
      assert.doesNotMatch((await trace()).slice(staggered), /cancelled request-staggered/);
      await fs.writeFile(path.join(dir, 'release-request-staggered'), '');
      released = true;
    }
  }
  assert(released);
  assert.equal(JSON.parse(frames.trim().split('\n').at(-1)).requests.length, 10);
  assert.equal((await trace()).slice(staggered).match(/checkcached/g)?.length, 4);
  assert.doesNotMatch(await calls(), /createtorrent|requestdl/);
  await json(config, 'DELETE');
  console.log('PASS request-only repeats and title refinements precede live rechecks and still require confirmation');
  await mode('reader-blip');
  const initial = await json(config, 'PUT', { ...credentials, catalog: 'audiobookbay', autoSearch: true });
  const recovered = await look(query, true);
  assert.deepEqual(recovered.warnings, []);
  assert.deepEqual(recovered.results.map(r => [r.title, r.narrator, r.directMatch]), [[fifth, 'Stephen Fry', true]]);
  assert.equal(recovered.unavailable.filter(r => r.reason === 'zip').length, 1);
  assert.equal((await calls()).match(/reader-title\.json/g)?.length, 2);
  assert.equal(initial.pirateBay, false);
  assert.equal(initial.knaben, false);
  await mode('reader-limited');
  const offset = (await trace()).length;
  const partial = await look(query, true);
  assert.equal(partial.results[0].title, fifth);
  assert.deepEqual(partial.warnings, ['AudioBookBay couldn’t load some recording details.']);
  assert.equal((await trace()).slice(offset).match(/reader-zip\.json/g)?.length, 1, 'do not retry a rate limit');
  const restored = await preview('reader-held', query.query, frame => {
    assert.deepEqual(frame.results.map(r => r.title), [fifth]);
  });
  assert.equal(restored.results[0].title, fifth);
  assert.equal(restored.unavailable[0].reason, 'zip');
  await mode('reader-zip');
  const only = await look(query, true);
  assert.deepEqual([only.results, only.requests, only.warnings], [[], [], []]);
  assert.equal(only.unavailable[0].reason, 'zip');
  assert.doesNotMatch(await calls(), /apibay\.org|knaben\.org/);
  console.log('PASS narrator from a verified folder, read retry, actionable partial search and ZIP-only results');

  await mode('reader-wide');
  const bay = await json(config, 'PUT', { pirateBay: true });
  assert.equal(bay.pirateBay, true);
  assert.equal(bay.knaben, false);
  await look({ bookId: 'quiet', automatic: true }, true);
  assert.doesNotMatch(await calls(), /apibay\.org|knaben\.org/);
  await look({ bookId: 'quiet' });
  assert.equal((await calls()).match(/apibay\.org/g)?.length, 1, 'manual searches have their own cache');
  const listing = await look(query, true);
  assert.equal(listing.results.filter(row => row.catalog === 'piratebay').length, 7);
  assert.deepEqual(listing.requests.map(r => [r.catalog, r.title, r.narrator, r.seeders, r.directMatch]),
    [['piratebay', 'Harry Potter and the Sea', 'Stephen Fry', 24, true]]);
  assert.doesNotMatch(await calls(), /knaben\.org/);
  await json(add, 'POST', { selection: listing.requests[0].selection }, 409);
  const settings = await json(config, 'PUT', { knaben: true });
  assert(settings.knaben && settings.pirateBay && settings.autoSearch);
  const beforeOpen = (await trace()).length;
  await look({ bookId: 'quiet', automatic: true }, true);
  assert.doesNotMatch((await trace()).slice(beforeOpen), /apibay\.org|knaben\.org/);
  const cursor = (await trace()).length;
  const all = await look(query, true);
  assert.deepEqual(all.warnings, []);
  assert.equal(all.requests.length, 1);
  const volumes = all.results.filter(row => row.volume);
  assert.deepEqual(volumes.map(r => r.volume), [1, 2, 3, 4, 5, 6, 7]);
  assert(volumes.every(row => row.directMatch && row.author === 'J K Rowling' && row.narrator === 'Stephen Fry' &&
    row.fileCount === 1 && row.format === 'M4B' && !row.recommended));
  assert.doesNotMatch(JSON.stringify(all), /magnet:|other\.example|never-public|\.txt|\.zip|\/Harry Potter/);
  const byProvider = (await trace()).slice(cursor);
  assert.equal(byProvider.match(/apibay\.org/g)?.length, 1);
  assert.equal(byProvider.match(/knaben\.org/g)?.length, 1);
  assert.equal(byProvider.match(/lookup Harry Potter Stephen Fry/g)?.length, 2);
  let volumeChoice;
  const narrowed = await preview('reader-held', 'Harry Potter Order of Phoenix', frame => {
    assert(frame.results.length && frame.results.every(r => r.title === fifth && r.directMatch));
    volumeChoice = frame.results.find(r => r.volume === 5)?.selection;
    assert(volumeChoice && volumeChoice !== volumes[4].selection);
  });
  assert.equal(narrowed.results.find(r => r.volume === 5)?.selection, volumeChoice);
  await json(add, 'POST', { selection: volumeChoice }, 409);
  await mode('reader-wide');
  await json(add, 'POST', { selection: volumes[4].selection }, 409);
  assert.doesNotMatch(await calls(), /LEAK|UNEXPECTED|createtorrent|requestdl|tracker connect|other\.example/);
  const id = await finish(await json(add, 'POST', { selection: volumes[4].selection, confirmSet: true }, 202));
  const { book } = await json('/api/book/' + id);
  assert.deepEqual([book.title, book.author, book.recordingNarrator], [fifth, 'J K Rowling', 'Stephen Fry']);
  assert.deepEqual((await calls()).match(/file \d+/g), ['file 5']);
  const local = await preview('reader-held', fifth, frame => {
    assert.deepEqual(frame.results.map(r => r.recordingId), [id]);
    assert(!frame.results[0].selection && frame.results[0].directMatch);
  }, true);
  assert.equal(local.results.filter(r => r.recordingId === id).length, 1);
  await json('/api/book/' + id, 'DELETE');
  assert(!(await look({ query: fifth })).results.some(r => r.recordingId), 'deletion invalidates the local recording index');
  console.log('PASS manual-only catalogs, deduplication, seed counts and confirmed single-volume playback files');

  await mode('reader-jackets');
  const artOffset = (await trace()).length;
  const found = await look({ query: 'C.S Lewis' });
  const books = [...found.results, ...found.requests];
  assert.equal(found.results.length, 2);
  assert.equal(found.requests.length, 2);
  assert.deepEqual(books.map(r => r.title).sort(), ['Mere Christianity', 'Screwtape Letters', 'Space Trilogy', 'The Great Divorce']);
  assert(books.every(r => r.author === 'C.S. Lewis' && r.directMatch && r.coverUrl));
  assert.equal(books.find(r => r.title === 'Screwtape Letters').narrator, 'John Cleese');
  assert.doesNotMatch((await trace()).slice(artOffset), /openlibrary\.org/);
  for (let run = 0; run < 2; run++) {
    const jackets = await Promise.all(books.map(r => request(r.coverUrl, 'GET')));
    for (const res of jackets) {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/png');
      assert((await res.arrayBuffer()).byteLength > 1200);
    }
  }
  const art = (await trace()).slice(artOffset);
  assert.equal(art.match(/GET openlibrary\.org \/search\.json/g)?.length, 1);
  assert.deepEqual(art.match(/80\d-M\.jpg/g)?.sort(), [801, 802, 803, 804].map(n => n + '-M.jpg'));
  assert.doesNotMatch(art, /requestdl|createtorrent|LEAK/);

  await mode('reader-forbidden');
  const fallback = await look(query, true);
  const fromKnaben = fallback.results.filter(row => row.catalog === 'knaben' && row.volume);
  assert.deepEqual(fromKnaben.map(row => row.volume), [1, 2, 3, 4, 5, 6, 7]);
  assert.ok(fromKnaben.every(row => row.directMatch && row.viaPirateBay && row.narrator === 'Stephen Fry'));
  assert.equal(fallback.requests.length, 1);
  assert.equal(fallback.requests[0].seeders, 24);
  assert.equal(fallback.requests[0].catalog, 'knaben');
  assert.deepEqual(fallback.warnings, [], 'independent Pirate Bay coverage is still available');
  await mode('reader-offline');
  const failed = await look(query, true);
  assert.equal(failed.results[0].title, fifth);
  assert(failed.warnings.some(message => /Knaben/.test(message)));
  const disabled = await json(config, 'PUT', { catalog: 'none' });
  assert.equal(disabled.knaben || disabled.pirateBay, false);
  const end = (await trace()).length;
  await look(query, true);
  assert.doesNotMatch((await trace()).slice(end), /apibay\.org|knaben\.org|\/catalog\//);
  assert.doesNotMatch(await calls(), /LEAK|UNEXPECTED/);
  await json(config, 'DELETE');
  await mode('');
  console.log('PASS partial catalog outage, independent index coverage and source opt-out');
};
