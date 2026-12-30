'use strict';

const assert = require('node:assert/strict');
const { transferProgress, pollDelay } = require('../lib/audiobook-progress');

const empty = {
  download_state: 'checking', size: -1, progress: 0, download_speed: 0,
  total_downloaded: 0, active: true, seeds: 0, peers: 0, eta: 8640000
};
assert.deepEqual(transferProgress({}), { label: 'Waiting for TorBox' },
  'an accepted transfer without observed progress is still waiting');
const checking = transferProgress(empty);
assert.equal(checking.label, 'Looking for sources on TorBox');
assert(!checking.percentage);
assert(checking.noPeers);
const stalled = transferProgress({ ...empty, size: 382577298, download_state: 'stalled (no seeds)' });
assert.equal(stalled.label, 'Waiting for someone to share');
assert(stalled.noPeers);
// A peer with no pieces is different from no peers at all. The former
// can leave TorBox fetching metadata indefinitely without a full source.
const incomplete = { ...empty, peers: 1, availability: 0 };
const waited = 80 * 60_000;
const missing = transferProgress(incomplete, waited);
assert.equal(missing.label, 'No complete source found');
assert.match(missing.detail, /0 bytes/);
assert(missing.sourceUnavailable && !missing.noPeers);
assert(transferProgress(empty, waited).sourceUnavailable);
assert(transferProgress({ ...incomplete, download_state: 'stalled (no seeds)' }, waited).sourceUnavailable);
assert(!transferProgress(incomplete, 299999).sourceUnavailable, 'give metadata and the one peer refresh time');
// TorBox can clear the active flag when the last empty peer disappears.
// A known zero is still a stall, but an inactive transfer must not reannounce.
const idle = { ...empty, active: false, availability: 0 };
const idleStatus = transferProgress(idle, 300000);
assert.equal(idleStatus.sourceUnavailable, true, 'losing the last peer is not recovery');
assert.equal(idleStatus.label, missing.label);
assert(!idleStatus.noPeers, 'only an active transfer can ask for more peers');
assert(!transferProgress(idle, 299999).sourceUnavailable);
for (const changed of [
  { active: undefined }, { availability: undefined }, { availability: null }, { availability: 0.1 },
  { peers: undefined }, { peers: 1 }, { seeds: 1 }, { total_downloaded: 1 }, { progress: 0.01 },
  { download_speed: 1 }, { download_present: true }, { download_finished: true }, { size: 200 },
  { download_state: 'queued' }, { download_state: 'paused' }, { download_state: 'stopped' }
]) assert(!transferProgress({ ...idle, ...changed }, waited).sourceUnavailable, JSON.stringify(changed));
for (const changed of [
  { availability: undefined }, { availability: null }, { availability: 1 }, { seeds: 1 },
  { progress: 0.01 }, { total_downloaded: 1 }, { download_speed: 1 }, { active: false },
  { download_state: 'paused' }, { download_state: 'queued' }, { size: 200 }, { download_finished: true }
]) assert(!transferProgress({ ...incomplete, ...changed }, waited).sourceUnavailable, JSON.stringify(changed));
for (const changed of [
  { seeds: 1 }, { peers: 1 }, { peers: undefined }, { total_downloaded: 100 },
  { download_speed: 1500 }, { progress: 0.3 }, { active: false }, { download_state: 'queued' },
  { download_state: 'paused' }, { size: 1000 }, { download_finished: true }
]) assert(!transferProgress({ ...empty, ...changed }).noPeers, JSON.stringify(changed));
console.log('PASS distinguish missing sources from an active or accepted download');

const active = { ...empty, size: 1000000000, download_state: 'downloading', peers: 1, progress: 0.46, download_speed: 1048576 };
const downloading = transferProgress(active);
assert.equal(downloading.label, 'Downloading on TorBox');
assert.equal(downloading.percentage, '46%');
assert.match(downloading.detail, /1\.0 MiB\/s/);
assert.doesNotMatch(downloading.detail, /8640000/);
assert(!transferProgress({ ...active, progress: 0 }).percentage);
assert(!transferProgress({ ...active, progress: 101 }).percentage);
assert.equal(transferProgress({ ...active, progress: 0.004 }).percentage, '<1%');
assert.equal(transferProgress({ ...active, progress: 1 }).label, 'Finishing on TorBox');
assert.equal(transferProgress({ ...active, download_state: 'paused' }).label, 'Paused on TorBox');
console.log('PASS transfer status uses provider data without inventing progress');

const schedule = (status, count, age = 0) => {
  const intervals = [];
  for (let i = 0; i < count; i++) {
    const next = pollDelay(status, intervals.at(-1) || 0, age);
    intervals.push(next);
    age += next;
  }
  return intervals;
};
assert.deepEqual(schedule(checking, 6), [2000, 4000, 8000, 16000, 30000, 30000]);
assert.deepEqual(schedule(downloading, 6), [2000, 4000, 8000, 8000, 8000, 8000]);
assert.equal(pollDelay(stalled, 120000, 3600000), 120000);
assert.equal(pollDelay(downloading, 120000, 3600000), 8000);
assert.equal(pollDelay(transferProgress({ ...active, eta: 3 }), 120000, 3600000), 2000);
assert.equal(pollDelay(transferProgress({ ...active, progress: 0.978 }), 120000, 3600000), 2000);
console.log('PASS a long wait cannot slow pickup of a moving or almost finished download');
console.log('3 passed, 0 failed');
