'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

module.exports = async function checkRequests({ dir, mode, look, json, trace, start, finish, until, policy, credentials, headers }) {
  const query = { query: 'Jack Kerouac' };
  const config = '/api/audiobooks/config';
  const add = '/api/audiobooks/import';
  const submit = selection => json(add, 'POST', { selection, confirmRequest: true }, 202);
  const find = async () => (await look(query, true)).requests.find(x => x.title === 'Big Sur').selection;
  const status = job => json('/api/download/' + job.jobId + '/status');
  const downloading = async job => {
    const value = await status(job);
    assert.equal(value.status, 'running', JSON.stringify(value));
    return value.detail.includes('34%');
  };
  await mode('request-wait');
  await json(config, 'PUT', { ...credentials, catalog: 'audiobookbay' });
  const offset = (await trace()).length;
  const first = await look(query);
  assert.deepEqual(first.results, []);
  assert.equal(first.requests?.length, 10, 'an author with nine cache misses still has nine choices and a matching next page');
  assert(first.requests.every(x => x.author === 'Jack Kerouac' && x.selection && x.coverUrl &&
    !x.recommended && !x.bytes && !x.format && !x.fileCount));
  assert(first.requests.some(x => x.title === 'The Dharma Bums'));
  assert.doesNotMatch(JSON.stringify(first), /00000000.{32}|road-\d|magnet:|announce|abss|first\.example/);
  const choice = first.requests.find(x => x.title === 'Big Sur');
  const previous = await trace();
  const warm = await look(query);
  assert.notEqual(warm.requests[0].selection, first.requests[0].selection);
  const repeated = (await trace()).slice(previous.length);
  assert.doesNotMatch(repeated, /\/(?:catalog|stream)\/audiobook/, 'a repeat needs no new catalog lookup');
  assert.match(repeated, /checkcached/, 'reuse metadata but recheck for newly ready books');
  assert.equal(previous.slice(offset).match(/\/stream\/audiobook/g)?.length, 10);
  await json(add, 'POST', { selection: choice.selection, confirmSet: true }, 409);
  await json(add, 'POST', { selection: choice.selection, confirmRequest: 'yes' }, 409);
  await json(add, 'POST', { selection: choice.selection, confirmRequest: true }, 409, { ...headers, 'X-Xandrio-User-Id': 'elsewhere' });
  await json(add, 'POST', { hash: 'a'.repeat(40), confirmRequest: true }, 409);
  const duplicate = warm.requests.find(x => x.title === 'Big Sur');
  assert.doesNotMatch((await trace()).slice(offset), /createtorrent|requestdl|myitem|audiobookbay\.lu/);
  const [job, again] = await Promise.all([submit(choice.selection), submit(duplicate.selection)]);
  assert.equal(job.jobId, again.jobId);
  await until(() => downloading(job), 'observed TorBox progress');
  for (const checkSeeders of [true, true, false]) {
    await json(config, 'PUT', { checkSeeders });
    assert(await downloading(job), 'saving the metadata setting must preserve an active import');
  }
  assert.equal((await status(job)).canCancel, true);
  assert.doesNotMatch((await trace()).slice(offset), /requestdl/);
  const pending = path.join(dir, 'audiobook-requests.json');
  assert.equal((await fs.stat(pending)).mode & 0o077, 0);
  assert.doesNotMatch(await fs.readFile(pending, 'utf8'), /only-a-test|https:|topsecret|announce|abss|\.example/);
  await start();
  const resumed = await until(async () => (await json('/api/imports')).jobs.find(j => j.status === 'running' &&
    j.title.includes('Big Sur') && j.detail.includes('34%')), 'resume a confirmed request after restart');
  assert.equal(resumed.jobId, job.jobId);
  assert.equal((await submit(await find())).jobId, job.jobId);
  await mode('request-done');
  const id = await finish(resumed);
  const { book } = await json('/api/book/' + id);
  assert.equal(book.title, 'Big Sur');
  assert.equal(book.author, 'Jack Kerouac');
  assert.equal(book.sourceFormat, 'Audiobook');
  assert.equal(book.coverSource, 'selected-search-result');
  const calls = (await trace()).slice(offset);
  assert.equal(calls.match(/torrents\/createtorrent/g)?.length, 1);
  assert.equal(calls.match(/requested Big Sur/g)?.length, 1);
  assert.equal(calls.match(/GET audiobookbay\.lu/g)?.length, 1);
  assert.equal(calls.match(/torrents\/requestdl/g)?.length, 1);
  await json('/api/book/' + id, 'DELETE');
  console.log('PASS selectable uncached books, bounded author pagination, explicit consent and one verified import across restart');

  await mode('request-illustrated');
  const editionStart = (await trace()).length;
  const illustrated = await finish(await submit(await find()));
  const { book: verified } = await json('/api/book/' + illustrated);
  assert.equal(verified.title, 'Big Sur');
  assert.equal(verified.author, 'Jack Kerouac');
  assert.equal((await trace()).slice(editionStart).match(/torrents\/requestdl/g)?.length, 1);
  await json('/api/book/' + illustrated, 'DELETE');

  await mode('request-page-down');
  assert.equal((await look(query, true)).requests.length, 9);
  await mode('request-bad');
  const bad = await look(query, true);
  assert(!bad.requests.some(x => ['Desolation Angels', 'Tristessa'].includes(x.title)));
  const before = (await trace()).length;
  for (const scenario of ['request-archive', 'request-mismatch', 'request-unrelated-file', 'request-hash', 'request-limit']) {
    await mode(scenario);
    const failed = await submit(await find());
    await finish(failed, 'failed');
    const message = (await status(failed)).error.error;
    if (scenario === 'request-limit') assert.match(message, /slot/i);
    if (scenario === 'request-archive') assert.match(message, /ZIP archive/);
    if (scenario === 'request-mismatch' || scenario === 'request-unrelated-file') {
      assert.match(message, /verify.*edition/i);
      assert.doesNotMatch(message, /format/i);
    }
    if (['request-archive', 'request-mismatch', 'request-unrelated-file'].includes(scenario)) {
      assert.equal((await status(failed)).sourceUnavailable, true, 'retire the failed result');
      assert(!(await look(query, true)).requests.some(x => x.title === 'Big Sur'), 'do not offer the same unusable download again');
      await mode('request-now-ready');
      assert((await look(query, true)).results.some(x => x.title === 'Big Sur'), 'allow a verified ready edition');
      await start(); // the next independent case uses the same test hash
    }
  }
  await mode('request-wait');
  const waiting = await submit(await find());
  await until(() => downloading(waiting), 'progress on the chosen book');
  await json('/api/download/' + waiting.jobId + '/cancel', 'POST');
  await finish(waiting, 'cancelled');
  const invalidated = await submit(await find());
  await until(() => downloading(invalidated), 'request before disconnect');
  await policy(false);
  await finish(invalidated, 'cancelled');
  await policy(true);
  await start();
  assert.equal((await json('/api/imports')).jobs.filter(j => j.status === 'running').length, 0);
  assert.doesNotMatch((await trace()).slice(before), /requestdl|controltorrent/);
  for (const scenario of ['request-wrong-page', 'request-listing-outage', 'request-offsite', 'request-redirect']) {
    await mode(scenario);
    const confirmed = await submit(await find());
    const imported = await finish(confirmed);
    await json('/api/book/' + imported, 'DELETE');
  }
  const stalledStart = (await trace()).length;
  await mode('request-peers');
  const stalled = await submit(await find());
  await until(async () => (await status(stalled)).label === 'Looking for sources on TorBox', 'waiting on metadata');
  const record = JSON.parse(await fs.readFile(pending, 'utf8'));
  record[stalled.jobId].started -= 90_000;
  await fs.writeFile(pending, JSON.stringify(record));
  await start();
  await until(async () => (await trace()).slice(stalledStart).includes('asked for peers'), 'one peer refresh for a confirmed request');
  await start();
  await until(async () => (await status(stalled)).label === 'Looking for sources on TorBox', 'recover the waiting transfer');
  await mode('request-stalled');
  await until(async () => (await status(stalled)).label === 'Waiting for someone to share', 'stalled download');
  assert.match((await status(stalled)).detail, /nobody|sharing/i);
  const overdue = JSON.parse(await fs.readFile(pending, 'utf8'));
  overdue[stalled.jobId].started -= 80 * 60000;
  await fs.writeFile(pending, JSON.stringify(overdue));
  await mode('request-incomplete-peer');
  await start();
  const missing = await until(async () => {
    const current = await status(stalled);
    return current.sourceUnavailable && current;
  }, 'identify a peer without a copy on resuming an old request');
  assert.equal(missing.label, 'No complete source found');
  assert.match(missing.detail, /0 bytes/);
  assert(missing.canCancel && missing.status === 'running');
  await mode('request-incomplete-idle');
  await until(async () => (await trace()).slice(stalledStart).includes('inactive transfer'), 'last peer left');
  const inactive = await status(stalled);
  assert(inactive.sourceUnavailable && inactive.canCancel, 'an inactive, empty request must stay hidden and cancellable');
  assert.equal(inactive.label, missing.label);
  await json(config, 'PUT', { checkIndexSeeders: true, knaben: true });
  await start();
  await until(async () => (await status(stalled)).sourceUnavailable, 'keep the inactive request hidden across restart');
  await json(config, 'PUT', { knaben: false });
  for (const input of [query, { query: 'Big Sur' }]) {
    const results = await look(input);
    assert(!results.requests.some(row => row.title === 'Big Sur'), 'hide only the stalled release');
    if (input === query) assert.equal(results.requests.length, 9);
  }
  await mode('request-incomplete-ready');
  assert((await look(query, true)).results.some(row => row.title === 'Big Sur'), 'a verified cached edition needs no seeder');
  await mode('request-wait');
  await until(() => downloading(stalled), 'the original transfer can recover');
  assert.equal((await status(stalled)).sourceUnavailable, false);
  assert((await look(query, true)).requests.some(row => row.title === 'Big Sur'), 'resume tracking the moving release');
  await json('/api/download/' + stalled.jobId + '/cancel', 'POST');
  await finish(stalled, 'cancelled');
  const stalledTrace = (await trace()).slice(stalledStart);
  assert.equal(stalledTrace.match(/asked for peers/g)?.length, 1);
  assert.equal(stalledTrace.match(/createtorrent/g)?.length, 1);
  assert.doesNotMatch(stalledTrace, /requestdl/);
  await mode('request-duplicate-peers');
  const existing = await submit(await find());
  await until(async () => (await status(existing)).label === 'Looking for sources on TorBox', 'existing item');
  const previousRequest = JSON.parse(await fs.readFile(pending, 'utf8'));
  assert.equal(previousRequest[existing.jobId].refreshPeers, false);
  previousRequest[existing.jobId].started -= 120000;
  await fs.writeFile(pending, JSON.stringify(previousRequest));
  const duplicateStart = (await trace()).length;
  await start();
  await until(async () => (await status(existing)).label === 'Looking for sources on TorBox', 'resume existing item');
  await mode('request-done');
  const reusedId = await finish(existing);
  assert.doesNotMatch((await trace()).slice(duplicateStart), /createtorrent|controltorrent/);
  await json('/api/book/' + reusedId, 'DELETE');
  for (const scenario of ['request-duplicate', 'request-lost', 'request-missing']) {
    await mode(scenario);
    const attempt = (await trace()).length;
    const submitted = await submit(await find());
    if (scenario === 'request-missing') {
      await finish(submitted, 'failed');
      assert.match((await status(submitted)).error.error, /check your TorBox downloads/i);
      assert.doesNotMatch((await trace()).slice(attempt), /requestdl|myitem/);
    } else {
      const reused = await finish(submitted);
      assert.equal((await json('/api/book/' + reused)).book.title, 'Big Sur');
      await json('/api/book/' + reused, 'DELETE');
    }
    const sent = (await trace()).slice(attempt);
    assert.equal(sent.match(/torrents\/createtorrent/g)?.length, 1);
    assert.equal(sent.match(/torrents\/mylist/g)?.length, 1);
  }
  await json(config, 'DELETE');
  await mode('');
  console.log('PASS bad streams, ambiguous choices, changed files, limits, cancellation, policy changes and existing requests');
};
