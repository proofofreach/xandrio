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

  await mode('reader-jackets-bare');
  const bareOffset = (await trace()).length;
  const bare = await look({ query: 'CS Lewis' }, true);
  const mixed = [...bare.results, ...bare.requests];
  assert.deepEqual([bare.results.length, bare.requests.length], [2, 6]);
  assert(mixed.every(r => r.author === 'C.S. Lewis' && r.coverUrl && r.directMatch && r.selection));
  assert.equal(new Set(mixed.map(r => r.selection)).size, 8, 'each release keeps its own action');
  assert.equal(new Set(mixed.map(r => r.coverUrl)).size, 7, 'both Perelandra listings share artwork');
  assert(mixed.some(r => r.title === 'El león, la bruja y el ropero'));
  const jackets = await Promise.all(mixed.map(r => request(r.coverUrl, 'GET')));
  assert.deepEqual(mixed.filter((_, i) => jackets[i].status !== 200).map(r => r.title), ['A Lost Radio Interview']);
  assert.equal(jackets[mixed.findIndex(r => r.title === 'A Lost Radio Interview')].status, 404);
  const bareLog = (await trace()).slice(bareOffset);
  // A preceding browser run may have put the same jacket in the disk cache.
  assert.match(await trace(), /823-M\.jpg/);
  assert.match(await trace(), /825-M\.jpg/);
  assert.doesNotMatch(bareLog, /82[249]-M\.jpg|createtorrent|requestdl|LEAK/);
  assert((bareLog.match(/GET openlibrary\.org \/search\.json/g) || []).length <= 3, 'batch on-screen edition checks');

  await mode('reader-jackets-originals');
  const originalOffset = (await trace()).length;
  const translated = await look({ query: 'CS Lewis' }, true);
  const titles = [...translated.results, ...translated.requests];
  assert.equal(titles.length, 20);
  const originalCovers = await Promise.all(titles.map(r => request(r.coverUrl, 'GET')));
  assert.deepEqual(titles.filter((_, i) => originalCovers[i].status !== 200).map(r => r.title).sort(),
    ['Desert Cycle', 'Drottning Havet', 'Fel serie del II - Stormen', 'Prins Fjorden', 'Prins Norden',
      'Sagan om havet (del 2)', 'Un autre titre', 'Valter prins av Norden', 'Väärä kirja']);
  const linkedArt = (await trace()).slice(originalOffset);
  assert.equal(linkedArt.match(/GET openlibrary\.org \/api\/books/g)?.length, 1);
  assert.equal(linkedArt.match(/GET query\.wikidata\.org \/sparql/g)?.length, 2, 'one author page and one series page');
  assert.deepEqual(linkedArt.match(/8\d\d-M\.jpg/g)?.sort(), [830, 831, 832, 833, 834, 835, 836, 837, 838, 838, 839].map(n => n + '-M.jpg'));
  assert.doesNotMatch(linkedArt, /createtorrent|requestdl|LEAK/);
  console.log('PASS separate series, edition and original jackets with confirmed authors and no transfers');

  await mode('reader-jackets-credits');
  const creditsOffset = (await trace()).length;
  const credits = await look({ query: 'Project Hail Mary' }, true);
  const recordings = [...credits.results, ...credits.requests];
  assert.equal(recordings.length, 19);
  const typo = recordings.find(r => r.title === 'Frankenstain');
  const original = recordings.find(r => r.title === 'Frankenstein');
  assert(typo?.selection && original?.selection && typo.selection !== original.selection);
  assert.equal(typo.author, 'Mary Shelley');
  const artwork = await Promise.all(recordings.map(r => request(r.coverUrl, 'GET')));
  assert.deepEqual(recordings.filter((_, i) => artwork[i].status !== 200).map(r => r.name).sort(),
    ['Legends of Dune Book 2 The Battle of Corrin - Brian Herbert, Kevin J. Anderson', 'Silent Lake - Winter Rain', 'The Other Book']);
  assert.equal(recordings.find(r => r.title === 'Dawn of the Dreadfuls').author, 'Jane Austen and Steve Hockensmith');
  const creditsLog = (await trace()).slice(creditsOffset);
  assert.deepEqual(creditsLog.match(/85\d-M\.jpg/g)?.sort(), ['851-M.jpg', '851-M.jpg', '853-M.jpg']);
  assert.deepEqual(creditsLog.match(/84\d-M\.jpg/g)?.sort(), [840, 841, 842, 843, 844, 847, 847].map(n => n + '-M.jpg'));
  assert.doesNotMatch(creditsLog, /createtorrent|requestdl|LEAK/);
  console.log('PASS reversed titles, reader credits and repeated jackets without guessing ambiguous books');

  await mode('reader-jackets-posters');
  const posterStart = (await trace()).length;
  const posters = await look({ query: 'First Thought' }, true);
  const posterRows = [...posters.results, ...posters.requests];
  assert.equal(posterRows.length, 7);
  assert.doesNotMatch(JSON.stringify(posterRows), /images-amazon|media-amazon|default_cover|topsecret|9780916366377/);
  assert.doesNotMatch((await trace()).slice(posterStart), /images-amazon|media-amazon|default_cover|images-bn|books\.google/);
  const loaded = [];
  for (const r of posterRows) {
    const response = await request(r.coverUrl, 'GET');
    if (response.status === 200) loaded.push(r.title);
    if (/^The (Passion|Pushcart)/.test(r.title)) {
      const image = Buffer.from(await response.arrayBuffer());
      assert(image.length > 5000, 'the illustrated jacket replaces a sparse scan or a failed poster');
      assert(image.equals(Buffer.from(await (await request(r.coverUrl, 'GET')).arrayBuffer())));
    }
  }
  assert.deepEqual(loaded.sort(), ['An Older Book', 'First Thought Best Thought', 'The Blue Book',
    'The Passion of Ayn Rand', 'The Pushcart Prize X: Best of the Small Presses, 1985-1986']);
  const posterLog = (await trace()).slice(posterStart);
  assert.deepEqual(posterLog.match(/87\d-M\.jpg/g), ['871-M.jpg', '872-M.jpg']);
  assert.equal(posterLog.match(/GET books\.google\.com \/books\/content/g)?.length, 1);
  assert.equal(posterLog.match(/GET m\.media-amazon\.com /g)?.length, 2);
  assert.doesNotMatch(posterLog, /api\.audible|images-amazon|createtorrent|requestdl|LEAK|UNEXPECTED/);
  await mode('reader-jackets-duplicate');
  const albumStart = (await trace()).length;
  const albums = await look({ query: 'Jack Kerouac' }, true);
  const albumRows = [...albums.results, ...albums.requests];
  const indexedAlbum = albumRows.find(r => r.name === 'Readings by Jack Kerouac on the Beat Generation');
  const uncredited = albumRows.find(r => r.name === 'Readings on the Beat Generation');
  assert(indexedAlbum?.selection && uncredited?.selection && !uncredited.author);
  assert.notEqual(indexedAlbum.selection, uncredited.selection, 'separate choices for each source');
  assert.notEqual(indexedAlbum.coverUrl, uncredited.coverUrl, 'an unverified source cannot supply a shared URL');
  assert.doesNotMatch(JSON.stringify(albums), /album-credit|51STORY|images-amazon|media-amazon/);
  assert.doesNotMatch((await trace()).slice(albumStart), /GET audiobookbay\.lu |media-amazon/);
  const albumOffset = (await trace()).length;
  const albumImage = await request(indexedAlbum.coverUrl, 'GET');
  assert.equal(albumImage.status, 200, 'confirm an embedded byline on the duplicate listing');
  const confirmedBytes = Buffer.from(await albumImage.arrayBuffer());
  assert(confirmedBytes.equals(Buffer.from(await (await request(uncredited.coverUrl, 'GET')).arrayBuffer())));
  assert(confirmedBytes.equals(Buffer.from(await (await request(indexedAlbum.coverUrl, 'GET')).arrayBuffer())));
  const albumLog = (await trace()).slice(albumOffset);
  assert.equal(albumLog.match(/GET audiobookbay\.lu \/abss\/album-credit\//g)?.length, 1);
  assert(albumLog.indexOf('GET audiobookbay.lu ') < albumLog.indexOf('GET m.media-amazon.com '));
  assert.doesNotMatch(albumLog, /api\.audible|images-amazon|torbox|tracker|audio\.example|LEAK|UNEXPECTED/);
  console.log('PASS proxied catalog posters skip tracking links, confirm duplicate credits and reject generic images');

  await mode('reader-jackets-audible');
  const proxyStart = (await trace()).length;
  const manual = await look({ query: 'George Orwell' }, true);
  const proxyRows = [...manual.results, ...manual.requests];
  assert.equal(proxyRows.length, 9);
  assert.doesNotMatch(JSON.stringify(proxyRows), /cover-proxy|media-amazon|api\.audible/);
  assert.doesNotMatch((await trace()).slice(proxyStart), /api\.audible|media-amazon/, 'wait for a visible cover');
  const good = [];
  for (const r of proxyRows.sort((a, b) => Number(a.title === 'Proxy Failure') - Number(b.title === 'Proxy Failure'))) {
    if ((await request(r.coverUrl, 'GET')).status === 200) good.push(r.title);
  }
  assert.deepEqual(good.sort(), ['A Hanging', 'TMS World of George Orwell', 'The Four Loves']);
  const proxyLog = (await trace()).slice(proxyStart);
  assert.equal(proxyLog.match(/GET api\.audible\.com /g)?.length, 8);
  assert.equal(proxyLog.match(/GET m\.media-amazon\.com /g)?.length, 3);
  assert.doesNotMatch(proxyLog, /createtorrent|requestdl|LEAK|UNEXPECTED/);
  console.log('PASS manual, proxy-only Audible artwork with no direct retry, redirects or audio');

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
