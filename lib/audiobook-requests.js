'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const store = require('./json-store');
const { AudiobookError, requestDownload, requestedDownload, refreshSources } = require('./torbox-audiobooks');
const { pollDelay } = require('./audiobook-progress');
const { checkTarget, editionKey } = require('./audiobook-editions');

const MAX_WAIT = 7 * 24 * 60 * 60 * 1000;
// Manual search destinations are independent of confirmed transfers.
// Keep the pre-index connection identity for existing pending jobs.
const connectionId = ({ pirateBay, knaben, checkIndexSeeders, ...config }) => crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex');

// Persist only a provider-accepted request. Recovery can read an existing
// transfer, never submit another one. No API key, poster URL or file list.
function createAudiobookRequests({ configFile, booksStore, emitImportJob, canContinueRequest, searchCoverService }, activeCount) {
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
      resume({ choice, jobId, id, accountId, started, refreshPeers: record.refreshPeers === true });
    }
  }

  async function wait({ job, config, choice: request, checkCurrent, accountId, id, started = Date.now(), refreshPeers, onWaiting, onAvailability }) {
    const signal = job.controller.signal;
    // Discovery hints are only needed for the initial POST. Never persist
    // catalog paths or tracker addresses, including across a restart.
    const { listing, trackers, ...choice } = request;
    const report = ({ label, percentage = '', detail: message }) => {
      job.transferPercent = percentage;
      const status = [percentage, message].filter(Boolean).join(' · ');
      const detail = (status ? status + (status.endsWith('.') ? ' ' : ' · ') : '') +
        'Cancel stops the library import. Manage the download in TorBox.';
      if (label !== job.label || detail !== job.detail) emitImportJob(job, 'progress', { step: 1, label, detail });
    };
    if (id === undefined) {
      checkCurrent();
      signal.throwIfAborted();
      ({ id, refreshPeers } = await requestDownload(config, request, signal));
      await store.update(file, records => {
        records[job.id] = { id, started, accountId, choice, refreshPeers, connection: connectionId(config) };
      });
      // A long wait can outlive the private poster descriptor. Cache the
      // selected artwork now, without retaining its URL or delaying audio.
      if (choice.coverKey && !signal.aborted) void searchCoverService.resolve(choice.coverKey).catch(() => {});
    }
    onWaiting();
    report({ label: 'Waiting for TorBox' });
    let failures = 0, interval = 0, lastChange = Date.now(), previous;
    while (Date.now() - started < MAX_WAIT) {
      signal.throwIfAborted();
      checkCurrent();
      if (!(await canContinueRequest(accountId))) throw new AudiobookError('Administrator access has changed.');
      const books = await booksStore.load();
      checkTarget(books, choice);
      try {
        const result = await requestedDownload(config, choice, id, choice.bookId ? books[choice.bookId] : null, signal, started);
        checkCurrent();
        job.sourceUnavailable = Boolean(result.sourceUnavailable);
        onAvailability(job.sourceUnavailable);
        if (result.error) throw new AudiobookError(result.error);
        failures = 0;
        if (result.selected) {
          const selected = { ...choice, ...result.selected, key: editionKey(result.selected), needsRequest: false };
          checkTarget(books, selected);
          return selected;
        }
        if (result.percentage !== previous?.percentage || result.label !== previous?.label) lastChange = Date.now();
        previous = result;
        report(result);
        const age = Date.now() - started;
        interval = pollDelay(result, interval, age, Date.now() - lastChange);
        if (refreshPeers && result.noPeers && age >= 90000) {
          // Record the attempt before the POST. A lost response or restart
          // must never cause another refresh, even for a week-long wait.
          refreshPeers = false;
          const claimed = await store.update(file, records => {
            const record = records[job.id];
            if (!record?.refreshPeers || record.id !== id || record.choice.hash !== choice.hash) return false;
            record.refreshPeers = false;
            return true;
          }).catch(() => false);
          checkCurrent();
          if (claimed) {
            await refreshSources(config, id, signal).catch(() => {});
            interval = 2000;
          }
        }
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof AudiobookError) throw err;
        if (++failures >= 5 || [401, 403].includes(err.httpStatus)) {
          throw new AudiobookError('Could not check this download. Check your TorBox downloads before trying again.');
        }
        interval = err.httpStatus === 429 ? Math.min(900000, err.retryAfterMs || 60000)
          : Math.min(30000, 2000 * 2 ** failures);
        report({ label: 'Reconnecting to TorBox' });
      }
      // Limit sustained polling to 200/min even when twelve requests
      // are finishing at once. Leave room for interactive TorBox calls.
      await delay(Math.max(interval, activeCount() * 300), undefined, { signal });
    }
    throw new AudiobookError('TorBox did not finish in seven days. If it finishes later, search again to add it.');
  }
  return { wait, remove, recover };
}

module.exports = { createAudiobookRequests };
