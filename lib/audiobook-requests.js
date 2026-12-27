'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const store = require('./json-store');
const { AudiobookError, requestDownload, requestedDownload } = require('./torbox-audiobooks');
const { checkTarget, editionKey } = require('./audiobook-editions');

const MAX_WAIT = 7 * 24 * 60 * 60 * 1000;
const connectionId = config => crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex');

// Persist only a provider-accepted request. Recovery can read an existing
// transfer, never submit another one. No API key, poster URL or file list.
function createAudiobookRequests({ configFile, booksStore, emitImportJob, canContinueRequest, searchCoverService }) {
  const file = path.join(path.dirname(configFile), 'audiobook-requests.json');
  const remove = jobId => store.update(file, records => { delete records[jobId]; });

  async function recover(config, resume) {
    const records = await store.load(file);
    for (const [jobId, record] of Object.entries(records)) {
      const { choice, id, connection, accountId, started } = record || {};
      if (!config || connection !== connectionId(config) || !/^[a-f\d]{24}$/.test(jobId) ||
          !choice?.needsRequest || !choice.ownerId || !/^[a-f\d]{40}$/.test(choice.hash) ||
          !Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(started) ||
          !(await canContinueRequest(accountId))) {
        await remove(jobId);
        continue;
      }
      resume({ choice, jobId, id, accountId, started });
    }
  }

  async function wait({ job, config, choice, checkCurrent, accountId, id, started = Date.now(), onWaiting }) {
    const signal = job.controller.signal;
    const report = (label, percentage = '') => {
      job.transferPercent = percentage;
      const detail = (percentage ? percentage + ' · ' : '') + 'Cancel stops the library import. Manage the download in TorBox.';
      if (label !== job.label || detail !== job.detail) emitImportJob(job, 'progress', { step: 1, label, detail });
    };
    if (id === undefined) {
      checkCurrent();
      signal.throwIfAborted();
      id = await requestDownload(config, choice, signal);
      await store.update(file, records => {
        records[job.id] = { id, started, accountId, choice, connection: connectionId(config) };
      });
      // A long wait can outlive the private poster descriptor. Cache the
      // selected artwork now, without retaining its URL or delaying audio.
      if (choice.coverKey && !signal.aborted) void searchCoverService.resolve(choice.coverKey).catch(() => {});
    }
    onWaiting();
    report('Requested on TorBox');
    let failures = 0;
    for (let interval = 2000; Date.now() - started < MAX_WAIT; interval = Math.min(120000, interval * 2)) {
      signal.throwIfAborted();
      checkCurrent();
      if (!(await canContinueRequest(accountId))) throw new AudiobookError('Administrator access has changed.');
      const books = await booksStore.load();
      checkTarget(books, choice);
      try {
        const result = await requestedDownload(config, choice, id, choice.bookId ? books[choice.bookId] : null, signal);
        failures = 0;
        if (result.selected) {
          const selected = { ...choice, ...result.selected, key: editionKey(result.selected), needsRequest: false };
          checkTarget(books, selected);
          return selected;
        }
        report(result.label, result.percentage);
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof AudiobookError) throw err;
        if (++failures >= 5 || [401, 403].includes(err.httpStatus)) {
          throw new AudiobookError('Could not check this download. Check your TorBox downloads before trying again.');
        }
        report('Reconnecting to TorBox');
      }
      await delay(interval, undefined, { signal });
    }
    throw new AudiobookError('TorBox did not finish in seven days. If it finishes later, search again to add it.');
  }
  return { wait, remove, recover };
}

module.exports = { createAudiobookRequests };
