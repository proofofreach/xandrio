'use strict';

const assert = require('node:assert/strict');

module.exports = async function checkSeeders({ mode, json, look, request, headers, trace, credentials, until }) {
  const config = '/api/audiobooks/config';
  const search = '/api/audiobooks/search';
  const query = { query: 'Jack Kerouac' };
  const stream = { ...headers, Accept: 'application/x-ndjson', 'Cache-Control': 'no-cache' };
  const start = (await trace()).length;
  const calls = async () => (await trace()).slice(start);
  await mode('seeds-wait');
  assert.equal((await json(config, 'PUT', { ...credentials, catalog: 'audiobookbay' })).checkSeeders, false);
  const off = await look({ ...query, checkSeeders: true, trackers: ['udp://example.com:1337'] });
  assert(off.requests.every(item => !('seeders' in item)));
  assert.doesNotMatch(await calls(), /tracker connect/);
  assert.equal((await json(config, 'PUT', { checkSeeders: true })).checkSeeders, true);
  const res = await request(search, 'POST', query, stream);
  const body = await res.text();
  const frames = body.trim().split('\n').map(line => JSON.parse(line));
  const last = frames.at(-1);
  assert(!last.partial);
  assert(frames.every(frame => frame.requests.every(x => x.seeders > 0)), 'no dead or unverified choices in early frames');
  assert.deepEqual(last.requests.slice(0, 3).map(x => [x.title, x.seeders]),
    [['On the Road', 11], ['Big Sur', 3], ['Tristessa', 1]], 'highest observation per release without double counting');
  assert.equal(last.requests.length, 3);
  for (const frame of frames) for (const item of frame.requests) {
    assert.equal(last.requests.find(x => x.title === item.title).selection, item.selection);
  }
  assert.doesNotMatch(body, /00000000.{32}|opentrackr|stealth\.si|torrent\.eu|announce|infoHash|only-a-test/);
  assert.equal((await calls()).match(/tracker scrape \d 8,9,10,11,12,13,14,15,16,17\n/g)?.length, 3);
  assert.equal((await calls()).match(/tracker close/g)?.length, 3);
  const warm = await look(query);
  assert.equal(warm.requests[0].seeders, 11);
  assert.equal((await calls()).match(/tracker connect/g)?.length, 3, 'one batched scrape per tracker, reused on repeat search');
  await json(search, 'POST', query, 200, { ...headers, 'X-Xandrio-User-Id': 'other-owner' });
  assert.equal((await calls()).match(/tracker connect/g)?.length, 6, 'scope counts to the current admin');
  await mode('seeds-empty');
  const none = await look(query, true);
  assert.deepEqual(none.requests, []);
  await json('/api/audiobooks/import', 'POST', {
    selection: warm.requests.find(r => r.title === 'Big Sur').selection, confirmRequest: true
  }, 409);
  assert.deepEqual((await look({ query: 'Big Sur' })).requests, [], 'an earlier selection cannot restore the title');

  await mode('seeds-partial');
  const partial = await look(query, true);
  assert.equal(partial.requests[0].title, 'Big Sur');
  assert.equal(partial.requests[0].seeders, 3, 'use a valid response when another tracker fails');
  await mode('seeds-invalid');
  assert.equal((await look(query, true)).requests.length, 3, 'a broken recheck cannot undo a recent zero');
  await json(config, 'PUT', { checkSeeders: true }); // isolate the unknown-only cases from earlier observations
  for (const scenario of ['seeds-invalid', 'seeds-private', 'seeds-negative', 'seeds-send-error', 'seeds-silent']) {
    await mode(scenario);
    const offset = (await trace()).length;
    const before = Date.now();
    const result = await look(query, true);
    assert.equal(result.requests.length, 10);
    assert(result.requests.every(x => x.seeders === null), 'unknown for ' + scenario);
    assert(Date.now() - before < 3000, 'tracker failure must be bounded');
    if (scenario === 'seeds-private') assert.doesNotMatch((await trace()).slice(offset), /tracker connect/);
  }
  await mode('seeds-silent');
  const previous = (await trace()).length;
  const stop = new AbortController();
  const abort = fetch(new URL(search, res.url), { method: 'POST', headers: { ...stream, 'Content-Type': 'application/json' },
    body: JSON.stringify(query), signal: stop.signal }).then(r => r.text()).catch(e => e.name);
  await until(async () => (await trace()).slice(previous).includes('tracker scrape'), 'a scrape in flight');
  stop.abort();
  await abort;
  await until(async () => (await trace()).slice(previous).match(/tracker close/g)?.length === 3, 'close cancelled sockets');
  await mode('');
  const account = await look({ query: 'Ayn Rand' }, true);
  assert.deepEqual(account.results.map(x => x.title), ['Atlas Shrugged']);
  assert(account.requests.length && account.requests.some(x => x.seeders > 0));
  const before = (await trace()).length;
  await look({ bookId: 'quiet', automatic: true }, true);
  await json(config, 'PUT', { catalog: 'custom', manifestUrl: credentials.manifestUrl, checkSeeders: true });
  assert.equal((await look(query, true)).requests.length, 9, 'only the built-in source follows a second author page');
  assert.doesNotMatch((await trace()).slice(before), /tracker connect/, 'no public scrapes for automatic lookups or custom catalogs');
  await mode('reader-availability');
  const indexQuery = { query: 'Nora Bell' };
  await json(config, 'PUT', { catalog: 'audiobookbay', pirateBay: true, knaben: true, checkSeeders: true });
  const old = await look(indexQuery, true);
  assert(old.requests.some(row => row.title === 'Eleanor Trent in 90 Minutes' && row.seeders === 1));
  assert(!old.requests.some(row => row.seeders === 0), 'index zeros alone are sufficient to hide a request');
  assert.doesNotMatch((await trace()).slice(before), /tracker connect/, 'an old opt-in covers only AudioBookBay');
  const saved = await json(config, 'PUT', { checkIndexSeeders: true });
  assert(saved.checkIndexSeeders);
  const wide = await request(search, 'POST', indexQuery, stream);
  const checked = (await wide.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.doesNotMatch(JSON.stringify(checked), /Eleanor Trent/i, 'omit the dead release even from legacy metadata');
  for (const frame of checked) assert(frame.requests.every(r => ['Hume in 90 minutes', 'Aristotle in 90 minutes'].includes(r.title)));
  assert.deepEqual(checked.at(-1).requests.map(r => [r.title, r.author, r.seeders]),
    [['Aristotle in 90 minutes', 'Nora Bell', 11], ['Hume in 90 minutes', 'Nora Bell', 3]]);
  const indexed = (await trace()).slice(before);
  assert.match(indexed, /tracker scrape \d (?:8,)?10,11,12,13/);
  assert.match(indexed, /tracker scrape \d 8/);
  await mode('reader-availability-invalid');
  const fallback = await look(indexQuery, true);
  assert(!fallback.requests.some(item => item.title.includes('Eleanor Trent')),
    'a stale index count must not undo a recent tracker zero when the next check fails');
  assert(fallback.requests.some(item => item.title.includes('Hume') && item.seeders === 1),
    'keep a reported count when there is no recent evidence against it');
  const automatic = (await trace()).length;
  await look({ bookId: 'quiet', automatic: true }, true);
  assert.doesNotMatch((await trace()).slice(automatic), /tracker connect|knaben\.org|apibay\.org/);
  assert.doesNotMatch(await calls(), /UNEXPECTED|createtorrent|requestdl|controltorrent|audiobookbay\.lu|torrentinfo|\.m4b/);
  await json(config, 'DELETE');
  console.log('PASS read-only tracker counts, batched ranking, warm search, private sources, failure isolation and cancellation');
};
