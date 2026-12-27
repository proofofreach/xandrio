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
  assert.match(res.headers.get('content-type'), /x-ndjson/);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let body = '';
  while (!body.includes('\n')) {
    const part = await reader.read();
    assert(!part.done);
    body += part.value;
  }
  assert.doesNotMatch(await calls(), /tracker close/, 'show requestable books while trackers are still pending');
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    body += value;
  }
  const frames = body.trim().split('\n').map(line => JSON.parse(line));
  const first = frames[0], last = frames.at(-1);
  assert(first.partial && first.requests.length && !last.partial);
  assert.deepEqual(last.requests.slice(0, 3).map(x => [x.title, x.seeders]),
    [['On the Road', 11], ['Big Sur', 3], ['Tristessa', 1]], 'highest observation per release without double counting');
  assert.equal(last.requests.length, 10);
  assert(last.requests.slice(3).every(x => x.seeders === 0), 'zero is a valid observation');
  for (const item of first.requests) assert.equal(last.requests.find(x => x.title === item.title).selection, item.selection);
  assert.doesNotMatch(body, /00000000.{32}|opentrackr|stealth\.si|torrent\.eu|announce|infoHash|only-a-test/);
  assert.equal((await calls()).match(/tracker scrape \d 8,9,10,11,12,13,14,15,16,17\n/g)?.length, 3);
  assert.equal((await calls()).match(/tracker close/g)?.length, 3);
  const warm = await look(query);
  assert.equal(warm.requests[0].seeders, 11);
  assert.equal((await calls()).match(/tracker connect/g)?.length, 3, 'one batched scrape per tracker, reused on repeat search');
  await json(search, 'POST', query, 200, { ...headers, 'X-Xandrio-User-Id': 'other-owner' });
  assert.equal((await calls()).match(/tracker connect/g)?.length, 6, 'scope counts to the current admin');

  await mode('seeds-partial');
  const partial = await look(query, true);
  assert.equal(partial.requests[0].title, 'Big Sur');
  assert.equal(partial.requests[0].seeders, 3, 'use a valid response when another tracker fails');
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
  const abort = await request(search, 'POST', query, stream);
  await until(async () => (await trace()).slice(previous).includes('tracker scrape'), 'a scrape in flight');
  await abort.body.cancel();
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
  assert.doesNotMatch(await calls(), /UNEXPECTED|createtorrent|requestdl|controltorrent|audiobookbay\.lu|torrentinfo|\.m4b/);
  await json(config, 'DELETE');
  console.log('PASS read-only tracker counts, batched ranking, warm search, private sources, failure isolation and cancellation');
};
