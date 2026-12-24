const crypto = require('crypto');
const {
  GENERATION_ORIGIN,
  GENERATION_PRIORITY
} = require('./audio-generation-intent');
const { isPermanentGenerationError } = require('./chunked-tts');

function requestAbortError() {
  const error = new Error('Offline preparation request was cancelled');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function preparationIdentityChanged(identity, record) {
  return Boolean((identity?.packageVariantKey && identity.packageVariantKey !== record?.packageVariantKey) ||
    (identity?.sourceTextRevision && identity.sourceTextRevision !== record?.sourceTextRevision) ||
    String(identity?.retainedPackageRevision || '') !== String(record?.retainedPackageRevision || ''));
}

// A problem with the server, not with one chapter: going on to the next
// chapter would only fail again.
const TITLE_WIDE_CODES = new Set(['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM']);
const EXHAUSTED_TAKES = new Set(['NANO_AUDIO_STATIC', 'NANO_AUDIO_SHORT', 'AUDIO_OVERLONG', 'AUDIO_UNVERIFIED']);

function stopsTitle(error) {
  const status = Number(error?.httpStatus || error?.status || error?.statusCode);
  return TITLE_WIDE_CODES.has(error?.code) || [401, 403].includes(status) ||
    (error?.code === 'ENOENT' && /spawn/.test(error.syscall || '')) ||
    /invalid (?:voice|language)|no space left on device|read-only file system|permission denied/i.test(error?.message || '') ||
    [404, 405].includes(Number(error?.httpStatus || error?.statusCode)) ||
    /\((?:401|403)\)|authentication failed/i.test(String(error?.message || ''));
}

// Trying again cannot help: bad input, or a chapter whose own narration
// attempts are already spent.
function permanentFailure(error) {
  const status = Number(error?.httpStatus || error?.statusCode);
  return EXHAUSTED_TAKES.has(error?.code) || isPermanentGenerationError(error) ||
    (status >= 400 && status < 500 && status !== 408 && status !== 429) ||
    /retry budget|provenance/i.test(String(error?.message || ''));
}

// This many chapters failing in a row means the narrator is down. The pass
// ends there, so an outage does not spend the budget of every chapter.
const OUTAGE_FAILURES = 3;
// Before a time is shown: two narrated chapters, or this much narration.
const PACE_MIN_CHAPTERS = 2;
const PACE_MIN_CHARS = 20000;
const PACE_WINDOW_CHAPTERS = 12;
const PACE_STALL_ALLOWANCE_MS = 2 * 60 * 1000;

function chapterChars(chapter) {
  return String(chapter?.text || '').length;
}

function aggregateStatus(bookId, statuses, intent) {
  const totalChapters = statuses.length;
  const readyChapters = statuses.filter(status => status?.ready).length;
  const errorChapters = statuses.filter(status => Number(status?.errorChunks) > 0).length;
  const readyChunks = statuses.reduce((sum, status) => sum + (Number(status?.readyChunks) || 0), 0);
  const totalChunks = statuses.reduce((sum, status) => sum + (Number(status?.totalChunks) || 0), 0);
  let state = 'preparing';
  if (!intent && readyChapters < totalChapters) state = 'not-requested';
  else if (errorChapters > 0 || intent?.state === 'error') state = 'error';
  else if (readyChapters === totalChapters && totalChapters > 0) state = 'ready';
  else if (intent?.state === 'paused') state = 'paused';
  return {
    bookId,
    state,
    readyChapters,
    totalChapters,
    readyChunks,
    totalChunks,
    errorChapters,
    nextChapter: Math.max(0, Number(intent?.nextChapter) || 0),
    percent: totalChapters > 0 ? Math.round((readyChapters / totalChapters) * 100) : 0
  };
}

function failureList(record) {
  return Array.isArray(record?.failures) ? record.failures.filter(item => Number.isInteger(item?.index)) : [];
}

function progressStatus(bookId, totalChapters, intent, current = null, narrationSecondsLeft = null) {
  const total = Math.max(0, Number(totalChapters) || 0);
  const count = (sparse, prefix) => Math.max(0, Number(intent?.[sparse]) || 0, Number(intent?.[prefix]) || 0);
  let readyChapters = Math.min(total, count('preparedChapters', 'readyChapters'));
  if (intent?.state === 'ready') readyChapters = total;
  const currentReadyChunks = Math.max(0, Number(current?.readyChunks) || 0);
  const currentTotalChunks = Math.max(0, Number(current?.totalChunks) || 0);
  const currentFraction = currentTotalChunks > 0
    ? Math.min(1, currentReadyChunks / currentTotalChunks)
    : 0;
  // Every chapter can be packaged before the title is committed as ready.
  // Only the commit makes it ready.
  const state = intent?.state || 'not-requested';
  const progress = total > 0 ? Math.min(total, readyChapters + currentFraction) / total : 0;
  const bytesPrepared = intent?.state === 'ready'
    ? Math.max(0, Number(intent?.preparedBytes) || 0)
    : count('preparedTotalBytes', 'preparedBytes');
  const failedChapters = state === 'ready' ? [] : failureList(intent).map(item => item.index);
  return {
    bookId,
    state,
    readyChapters,
    totalChapters: total,
    readyChunks: currentReadyChunks,
    totalChunks: currentTotalChunks,
    errorChapters: failedChapters.length || (Number(current?.errorChunks) > 0 ? 1 : 0),
    failedChapters,
    nextChapter: Math.min(total, Math.max(0, Number(intent?.nextChapter) || 0)),
    percent: state === 'ready' ? 100 : Math.max(0, Math.min(99, Math.round(progress * 100))),
    bytesPrepared,
    bytesTotal: state === 'ready' ? bytesPrepared : null,
    packageVariantKey: String(intent?.packageVariantKey || current?.variantKey || ''),
    bitrateKbps: Math.max(0, Number(intent?.bitrateKbps || current?.bitrateKbps) || 0),
    // Changes whenever there may be something new to fetch.
    revision: `${intent?.requestId || ''}:${state}:${readyChapters}:${bytesPrepared}`,
    narrationSecondsLeft: state === 'preparing' ? narrationSecondsLeft : null
  };
}

function createSlot(limit) {
  const capacity = Math.max(1, Math.floor(Number(limit) || 1));
  const waiters = [];
  let active = 0;
  return async function runInSlot(task, signal) {
    if (signal?.aborted) throw requestAbortError();
    if (active < capacity) {
      active += 1;
    } else {
      await new Promise((resolve, reject) => {
        const waiter = { resolve, signal, onAbort: null };
        waiter.onAbort = () => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(requestAbortError());
        };
        signal?.addEventListener('abort', waiter.onAbort, { once: true });
        waiters.push(waiter);
      });
    }
    try {
      return await task();
    } finally {
      const waiter = waiters.shift();
      if (waiter) {
        waiter.signal?.removeEventListener('abort', waiter.onAbort);
        waiter.resolve();
      } else {
        active -= 1;
      }
    }
  };
}

function createOfflinePreparationCoordinator({
  stateStore,
  getBookChapters,
  chapterStatus,
  prepareChapter,
  // Optional second phase. With it, prepareChapter only narrates and returns a
  // source handle; finalizeChapter packages that source. Narration of later
  // chapters then overlaps packaging of earlier ones.
  finalizeChapter = null,
  maxConcurrentFinalizations = 1,
  // Returns a release function. The chapter's narrated audio must survive
  // cache eviction from narration until its package commits or fails.
  retainChapter = () => () => {},
  preparationIdentity = () => null,
  shouldPrepareChapter = () => true,
  cancelRequest = () => 0,
  discardRequest = async () => 0,
  forgetFailures = async () => {},
  maxConcurrentTitles = null,
  maxTrackedTitles = 24,
  createRequestId = () => crypto.randomBytes(8).toString('hex'),
  now = Date.now,
  onError = () => {},
  beforeReadyCommit = async () => {},
  // Waits before chapters that failed for a passing reason are tried again.
  // Each wait is one more attempt; none means a failure is final.
  retryDelaysMs = [],
  onReady = async () => {}
} = {}) {
  if (!stateStore || typeof stateStore.putOfflinePreparation !== 'function') {
    throw new TypeError('Offline preparation requires a durable state store');
  }
  if (
    typeof getBookChapters !== 'function' ||
    typeof chapterStatus !== 'function' ||
    typeof prepareChapter !== 'function' ||
    typeof shouldPrepareChapter !== 'function' ||
    (finalizeChapter !== null && typeof finalizeChapter !== 'function')
  ) {
    throw new TypeError('Offline preparation requires chapter loading, status, and preparation');
  }
  const pipelined = typeof finalizeChapter === 'function';
  // Packaging is bounded across every title. The TTS engine already holds
  // most host CPU, so one encode at a time keeps narration fed.
  const finalizeSlot = createSlot(maxConcurrentFinalizations);

  const capacity = Math.max(
    1,
    Number.isFinite(Number(maxConcurrentTitles)) && Number(maxConcurrentTitles) > 0
      ? Math.floor(Number(maxConcurrentTitles))
      : Math.max(1, Number(maxTrackedTitles) || 24)
  );
  const trackedCapacity = Math.max(capacity, Number(maxTrackedTitles) || 24);
  const workers = new Map();
  const pending = [];
  const activeBooks = new Set();
  const controllers = new Map();
  const rerun = new Set();
  const paused = new Set();
  const removed = new Set();
  const requestEpochs = new Map();
  const requestInvocations = new Map();
  const persistedRequestEpochs = new Map();
  const persistedOwnerEpochs = new Map();
  // Latest place asked for, by book: read at every chapter boundary.
  const startChapters = new Map();
  // Requests are numbered as they arrive; loading a title can let a later one
  // overtake. The place of the latest that named one counts.
  const startChapterOrder = new Map();
  let requestCount = 0;
  // Chapters proven prepared for one request, so a worker that yields and
  // returns does not inspect them all again.
  const provenChapters = new Map();
  const retryTimers = new Map();
  const narrating = new Map();
  const paces = new Map();
  let activeTitles = 0;
  let mutations = Promise.resolve();

  function mutate(work) {
    const result = mutations.then(work, work);
    mutations = result.catch(() => {});
    return result;
  }

  function currentRequestEpoch(bookId) {
    return requestEpochs.get(bookId) || 0;
  }

  function bumpRequestEpoch(bookId) {
    const next = currentRequestEpoch(bookId) + 1;
    requestEpochs.set(bookId, next);
    return next;
  }

  function invocationSet(bookId) {
    let records = requestInvocations.get(bookId);
    if (!records) {
      records = new Set();
      requestInvocations.set(bookId, records);
    }
    return records;
  }

  function assertInvocationCurrent(invocation) {
    if (
      invocation.controller.signal.aborted ||
      currentRequestEpoch(invocation.bookId) !== invocation.epoch
    ) throw requestAbortError();
  }

  function retireInvocations(bookId, ownerId, nextEpoch) {
    const records = requestInvocations.get(bookId);
    if (!records) return [];
    const selected = [...records].filter(record => ownerId === null || record.ownerId === ownerId);
    for (const record of records) {
      if (selected.includes(record)) record.controller.abort();
      else record.epoch = nextEpoch;
    }
    return selected;
  }

  async function loadTarget(bookId) {
    const target = await getBookChapters(bookId);
    if (!Array.isArray(target?.chapters) || target.chapters.length === 0) {
      const error = new Error('Book has no downloadable chapters');
      error.statusCode = 400;
      throw error;
    }
    return target;
  }

  async function status(bookId, resolvedIdentity = null) {
    const { chapters } = await loadTarget(bookId);
    const intent = await stateStore.getOfflinePreparation?.(bookId);
    if (!intent) return progressStatus(bookId, chapters.length, null);
    const identity = resolvedIdentity || await preparationIdentity({ bookId });
    if (preparationIdentityChanged(identity, intent)) {
      return progressStatus(bookId, chapters.length, {
        ...identity,
        state: 'not-requested',
        nextChapter: 0,
        readyChapters: 0,
        preparedBytes: 0
      });
    }
    const nextChapter = narrating.get(bookId) ?? Math.min(
      Math.max(0, Number(intent.nextChapter) || 0),
      Math.max(0, chapters.length - 1)
    );
    const current = intent.state === 'ready'
      ? null
      // It only refines the percentage; the record says how the book stands.
      : await chapterStatus({ bookId, chapterIndex: nextChapter, ...identity }).catch(() => null);
    const waiting = intent.state === 'preparing' && (intent.retryAt > now() ||
      (!activeBooks.has(bookId) && pending.some(entry => entry.bookId === bookId)));
    return progressStatus(bookId, chapters.length, waiting ? { ...intent, state: 'waiting' } : intent,
      current?.ready ? null : current, waiting ? null : narrationSecondsLeft(bookId, chapters, intent, current));
  }

  /**
   * Seconds until the rest of the title is narrated, from its own recent rate:
   * new narration per second that passed, so time spent on playback or other
   * titles counts. Null when there is too little to go on, or it has stalled.
   */
  function narrationSecondsLeft(bookId, chapters, intent, current) {
    const pace = paces.get(bookId);
    const proven = provenChapters.get(bookId);
    if (!pace || pace.requestId !== intent.requestId || proven?.requestId !== intent.requestId) return null;
    const samples = pace.samples;
    const chars = samples.reduce((sum, item) => sum + item.chars, 0);
    if (samples.length < PACE_MIN_CHAPTERS && chars < PACE_MIN_CHARS) return null;
    const last = samples[samples.length - 1];
    const elapsed = last ? last.at - samples[0].from : 0;
    if (!(chars > 0) || !(elapsed > 0)) return null;
    const msPerChar = elapsed / chars;
    const active = narrating.get(bookId);
    const activeChars = Number.isInteger(active) ? chapterChars(chapters[active]) : 0;
    if (now() - last.at > activeChars * msPerChar * 3 + PACE_STALL_ALLOWANCE_MS) return null;
    const failedNow = new Set(failureList(intent).map(item => item.index));
    let left = 0;
    chapters.forEach((chapter, index) => {
      if (chapter?.empty || proven.done.has(index) || failedNow.has(index) || pace.narrated.has(index)) return;
      left += chapterChars(chapter);
    });
    const fraction = Number(current?.totalChunks) > 0 ? Math.min(1, Number(current.readyChunks) / Number(current.totalChunks)) : 0;
    left -= activeChars * (Number.isInteger(active) ? fraction : 0);
    return Math.max(0, Math.round(left * msPerChar / 1000));
  }

  async function persistUnlocked(record, updates = {}) {
    if (removed.has(record.bookId)) return;
    const payload = {
      ...record,
      ...updates,
      updatedAt: now()
    };
    if (!Object.prototype.hasOwnProperty.call(updates, 'owners')) delete payload.owners;
    await stateStore.putOfflinePreparation(payload);
  }

  // Ownership is checked and written inside one mutation, so a pause or
  // replacement committed after a worker's last check is never overwritten.
  // Only the worker's own pause acknowledgement may write over a pause.
  async function persist(record, updates = {}, { allowPaused = false, committed = null } = {}) {
    return mutate(async () => {
      if (removed.has(record.bookId)) return false;
      if (!allowPaused && paused.has(record.bookId)) return false;
      const current = await stateStore.getOfflinePreparation?.(record.bookId);
      if (!current || current.requestId !== record.requestId) return false;
      if (!allowPaused && current.state === 'paused') return false;
      // A place asked for since this worker began is newer than its own.
      await persistUnlocked({ ...record, startChapter: current.startChapter ?? record.startChapter }, updates);
      if (committed) committed.owners = Array.isArray(current.owners) ? current.owners.slice() : [];
      return true;
    });
  }

  async function recordIsCurrent(record, signal = null) {
    if (signal?.aborted) return false;
    if (removed.has(record.bookId) || paused.has(record.bookId)) return false;
    const current = await stateStore.getOfflinePreparation?.(record.bookId);
    return Boolean(current && current.requestId === record.requestId);
  }

  async function runBook(bookId, signal) {
    if (signal?.aborted) return;
    const { book, chapters } = await loadTarget(bookId);
    if (signal?.aborted) return;
    const record = await stateStore.getOfflinePreparation(bookId);
    if (!record || record.state === 'paused' || signal?.aborted) return;
    // The journal owns the deadline. Rejoining the title or restarting the
    // process must not turn a scheduled retry into immediate engine work.
    if (record.state === 'preparing' && record.retryAt > now()) {
      armRetry(bookId, record.retryAt);
      return;
    }
    const wasReady = record.state === 'ready';
    let repairRequired = false;
    let preparedAnyChapter = false;
    const repairPass = record.state === 'ready';
    // The durable frontier counts from chapter one, whatever order chapters
    // are narrated in: an older release resumes from it, and it must never
    // pass a chapter that is not ready. Chapters prepared beyond it are found
    // again from their published files. A repair pass proves every chapter.
    const savedFrontier = repairPass ? 0 : Math.min(chapters.length, Math.max(0, Number(record.nextChapter) || 0));
    const savedBytes = repairPass ? 0 : Math.max(0, Number(record.preparedBytes) || 0);
    let proven = provenChapters.get(bookId);
    if (repairPass || proven?.requestId !== record.requestId) {
      proven = { requestId: record.requestId, done: new Map() };
      for (let index = 0; index < savedFrontier; index += 1) proven.done.set(index, index === 0 ? savedBytes : 0);
      provenChapters.set(bookId, proven);
    }
    const { done } = proven;
    if (paces.get(bookId)?.requestId !== record.requestId) {
      paces.set(bookId, { requestId: record.requestId, samples: [], narrated: new Set() });
    }
    const pace = paces.get(bookId);
    const failures = new Map(failureList(record).map(item => [item.index, { ...item }]));
    // Chapters this pass is finished with, in whatever way.
    const visited = new Set(done.keys());
    let failuresInARow = 0;
    let retryAfter = 0;
    // Set once a chapter fails again: the narrator may be well and the chapter
    // bad, so chapters never tried go before another repeat.
    let untriedFirst = false;
    const attemptsAllowed = 1 + retryDelaysMs.length;
    const spent = failure => failure.permanent || failure.attempts >= attemptsAllowed;
    for (const failure of failures.values()) if (spent(failure)) visited.add(failure.index);

    function progressFields() {
      let nextChapter = 0;
      let preparedBytes = 0;
      while (done.has(nextChapter)) {
        preparedBytes += done.get(nextChapter);
        nextChapter += 1;
      }
      const keepsReady = wasReady && !repairRequired;
      return {
        state: keepsReady ? 'ready' : 'preparing',
        nextChapter,
        readyChapters: nextChapter,
        preparedBytes: keepsReady ? record.preparedBytes : preparedBytes,
        preparedChapters: done.size,
        preparedTotalBytes: [...done.values()].reduce((sum, bytes) => sum + bytes, 0),
        retryAt: retryAfter,
        failures: [...failures.values()]
      };
    }

    // The listener's chapter, then on to the end, then the start.
    function nextToPrepare() {
      const start = startChapters.get(bookId) ?? (Number(record.startChapter) || 0);
      let retry = -1;
      for (let step = 0; step < chapters.length; step += 1) {
        const index = (start + step) % chapters.length;
        if (visited.has(index)) continue;
        if (!untriedFirst || !failures.has(index)) return index;
        if (retry < 0) retry = index;
      }
      return retry;
    }

    function recordFailure(chapterIndex, error) {
      const attempts = (failures.get(chapterIndex)?.attempts || 0) + 1;
      const permanent = permanentFailure(error);
      if (Number.isSafeInteger(error?.retryAt)) retryAfter = Math.max(retryAfter, error.retryAt);
      if (attempts > 1) untriedFirst = true;
      failures.set(chapterIndex, {
        index: chapterIndex, attempts, permanent,
        error: String(error?.message || 'Audio preparation failed').slice(0, 300)
      });
      // A chapter that can never be narrated says nothing about the narrator.
      if (!permanent) failuresInARow += 1;
      onError(error, { bookId, chapterIndex });
    }

    // Narration and packaging share one signal. A failure that concerns the
    // whole title aborts narration that has run ahead; cancellation reaches both.
    const pipeline = new AbortController();
    const relayAbort = () => pipeline.abort();
    signal?.addEventListener?.('abort', relayAbort, { once: true });
    if (signal?.aborted) pipeline.abort();
    let commits = Promise.resolve();
    let commitFailure = null;
    let commitStale = false;

    async function commitChapter(chapterIndex, { skipped = false, prepared = false, source, current, pinnedIdentity }) {
      if (prepared) {
        if (pipelined) {
          await finalizeSlot(() => finalizeChapter({
            bookId,
            chapterIndex,
            priority: GENERATION_PRIORITY.DOWNLOAD,
            origin: GENERATION_ORIGIN.OFFLINE_DOWNLOAD,
            requestId: record.requestId,
            signal: pipeline.signal,
            ...pinnedIdentity
          }, source), pipeline.signal);
        }
        // Readiness comes only from the published artifact, never from the
        // finalize call returning.
        current = await chapterStatus({ bookId, chapterIndex, ...pinnedIdentity });
        if (!current?.ready) {
          throw new Error(`Offline audio package is not ready for chapter ${chapterIndex + 1}`);
        }
      }
      if (!skipped && !await recordIsCurrent(record, signal)) return false;
      done.set(chapterIndex, skipped ? 0 : Math.max(0, Number(current?.size) || 0));
      failures.delete(chapterIndex);
      failuresInARow = 0;
      return persist(record, progressFields());
    }

    // Every queued step runs, even after a failure or a stale request, so
    // each chapter hold is released exactly when its step settles.
    function enqueueCommit(chapterIndex, step) {
      commits = commits.then(async () => {
        try {
          if (commitFailure || commitStale) return;
          if (!await commitChapter(chapterIndex, step)) commitStale = true;
        } catch (error) {
          if (pipeline.signal.aborted || stopsTitle(error)) throw error;
          recordFailure(chapterIndex, error);
          if (!await persist(record, progressFields())) commitStale = true;
        } finally {
          step.release?.();
        }
      }).catch(error => {
        commitFailure = commitFailure || error;
        pipeline.abort();
      });
    }

    // Resolves true when every queued chapter committed and this worker still
    // owns the request.
    async function flushCommits() {
      await commits;
      if (commitFailure) throw commitFailure;
      return !commitStale;
    }

    try {
      for (let chapterIndex = nextToPrepare(); chapterIndex >= 0; chapterIndex = nextToPrepare()) {
        if (commitFailure) break;
        if (failuresInARow >= OUTAGE_FAILURES || retryAfter > now()) break;
        visited.add(chapterIndex);
        if (!await recordIsCurrent(record, signal)) return;
        const currentIdentity = await preparationIdentity({ bookId });
        if (preparationIdentityChanged(currentIdentity, record)) {
          pipeline.abort();
          await commits;
          await request(bookId);
          return;
        }
        const pinnedIdentity = {
          sourceVariantKey: record.sourceVariantKey,
          sourceVoice: record.sourceVoice,
          sourceChunkSize: record.sourceChunkSize,
          sourceTextRevision: record.sourceTextRevision,
          retainedPackageRevision: record.retainedPackageRevision,
          retainedArtifacts: currentIdentity?.retainedArtifacts,
          packageVariantKey: record.packageVariantKey
        };
        let wanted;
        let current = null;
        try {
          wanted = await shouldPrepareChapter({ bookId, chapterIndex, chapter: chapters[chapterIndex] });
          if (wanted) current = await chapterStatus({ bookId, chapterIndex, ...pinnedIdentity });
        } catch (error) {
          // One chapter that cannot be looked at does not hold up the others.
          if (pipeline.signal.aborted || stopsTitle(error)) throw error;
          repairRequired = true;
          recordFailure(chapterIndex, error);
          if (!await persist(record, progressFields())) return;
          continue;
        }
        if (!wanted) {
          enqueueCommit(chapterIndex, { skipped: true });
        } else {
          if (current?.ready) {
            enqueueCommit(chapterIndex, { current, pinnedIdentity });
          } else {
            repairRequired = true;
            if (commitFailure) break;
            const release = retainChapter({ bookId, chapterIndex });
            const startedAt = now();
            let source;
            try {
              if (!await persist(record, progressFields())) {
                release();
                return;
              }
              narrating.set(bookId, chapterIndex);
              source = await prepareChapter({
                bookId,
                chapterIndex,
                priority: GENERATION_PRIORITY.DOWNLOAD,
                origin: GENERATION_ORIGIN.OFFLINE_DOWNLOAD,
                requestId: record.requestId,
                signal: pipeline.signal,
                ...pinnedIdentity
              });
            } catch (error) {
              release();
              if (pipeline.signal.aborted || stopsTitle(error)) throw error;
              recordFailure(chapterIndex, error);
              if (!await persist(record, progressFields())) return;
              continue;
            }
            const cached = Number(current?.totalChunks) > 0
              ? Math.min(1, (Number(current.readyChunks) || 0) / Number(current.totalChunks))
              : 0;
            const fresh = chapterChars(chapters[chapterIndex]) * (1 - cached);
            pace.narrated.add(chapterIndex);
            if (fresh > 0) pace.samples.push({ from: startedAt, at: now(), chars: fresh });
            if (pace.samples.length > PACE_WINDOW_CHAPTERS) pace.samples.shift();
            preparedAnyChapter = true;
            enqueueCommit(chapterIndex, { prepared: true, source, pinnedIdentity, release });
          }
        }
        // Without a separate packaging phase the chapter is already complete;
        // commit it before narrating the next one.
        if (!pipelined && !await flushCommits()) return;
        // Operators may deliberately configure fewer concurrent title workers
        // than tracked intents. Yield after a durable chapter boundary so a
        // pending or newly foregrounded title never waits for an entire book.
        if (pending.length > 0 && (!repairPass || repairRequired)) {
          if (!await flushCommits()) return;
          rerun.add(bookId);
          return;
        }
      }
      if (!await flushCommits()) return;
      if (failures.size > 0) {
        await settleFailures(record, failures, progressFields(), spent, nextToPrepare() >= 0, retryAfter);
        return;
      }
      if (!await recordIsCurrent(record, signal)) return;
      if (preparationIdentityChanged(await preparationIdentity({ bookId }), record)) {
        await request(bookId);
        return;
      }
      const publishedIdentity = await beforeReadyCommit({ book, chapters, record: { ...record, preparedBytes: progressFields().preparedBytes }, signal,
        beforePublish: async () => {
          if (!await recordIsCurrent(record, signal) ||
            preparationIdentityChanged(await preparationIdentity({ bookId }), record)) throw requestAbortError();
        } });
      if (!await recordIsCurrent(record, signal)) return;
      if (publishedIdentity?.packageVariantKey === record.packageVariantKey &&
          publishedIdentity?.sourceTextRevision === record.sourceTextRevision &&
          publishedIdentity.retainedPackageRevision) {
        record.retainedPackageRevision = publishedIdentity.retainedPackageRevision;
      }
      if (preparationIdentityChanged(await preparationIdentity({ bookId }), record)) {
        await request(bookId);
        return;
      }
      const { preparedBytes, preparedTotalBytes } = progressFields();
      const committed = {};
      if (!await persist(record, {
        state: 'ready',
        nextChapter: chapters.length,
        readyChapters: chapters.length,
        preparedBytes,
        preparedChapters: chapters.length,
        preparedTotalBytes,
        retryAt: 0,
        failures: [],
        lastError: null
      }, { committed })) return;
      provenChapters.delete(bookId);
      if (!wasReady || preparedAnyChapter) {
        const readyEvent = {
          book,
          chapters,
          // Owners can come and go while a book is narrated. Tell the ones
          // that hold it now.
          record: { ...record, preparedBytes, owners: committed.owners },
          status: progressStatus(bookId, chapters.length, {
            ...record,
            state: 'ready',
            nextChapter: chapters.length,
            readyChapters: chapters.length,
            preparedBytes
          })
        };
        // Delivery is best-effort and must not retain a title worker or its
        // mutation lifecycle after readiness is durably committed.
        void Promise.resolve()
          .then(() => onReady(readyEvent))
          .catch(error => onError(error, { bookId, phase: 'ready-notification' }));
      }
    } catch (thrown) {
      // Earlier chapters already narrated still commit in order unless the
      // request was cancelled, so the error names the true failing chapter.
      await commits;
      const error = commitFailure || thrown;
      const current = await stateStore.getOfflinePreparation?.(bookId);
      if (!current || current.requestId !== record.requestId || removed.has(bookId)) return;
      // `record` holds the values this run started from. Persist the whole
      // committed frontier so a resume neither repeats nor double-counts work.
      if (paused.has(bookId)) {
        await persist(record, { ...progressFields(), state: 'paused' }, { allowPaused: true });
        return;
      }
      await persist(record, {
        ...progressFields(),
        state: 'error',
        requiresManualRetry: stopsTitle(error),
        lastError: String(error?.message || 'Audio preparation failed').slice(0, 300)
      });
      throw error;
    } finally {
      // Early returns leave no packaging behind a released title worker.
      signal?.removeEventListener?.('abort', relayAbort);
      pipeline.abort();
      await commits;
      narrating.delete(bookId);
    }
  }

  function clearRetry(bookId) {
    clearTimeout(retryTimers.get(bookId));
    retryTimers.delete(bookId);
  }

  /**
   * Every other chapter is done, or the narrator seems down. Failed chapters
   * with attempts left, and ones not reached, get their turn after a wait; a
   * title with only spent failures stops and names them.
   */
  async function settleFailures(record, failures, progress, spent, unreached, retryAfter) {
    const waiting = [...failures.values()].filter(failure => !spent(failure));
    const { bookId } = record;
    if (waiting.length === 0 && !(unreached && retryDelaysMs.length > 0)) {
      const first = [...failures.values()][0];
      await persist(record, {
        ...progress,
        state: 'error',
        lastError: failures.size === 1
          ? `Chapter ${first.index + 1}: ${first.error}`.slice(0, 300)
          : `${failures.size} chapters could not be prepared. Chapter ${first.index + 1}: ${first.error}`.slice(0, 300)
      });
      return;
    }
    const attempt = Math.min(retryDelaysMs.length, ...waiting.map(failure => failure.attempts));
    const delay = retryDelaysMs[attempt - 1];
    const retryAt = Math.max(retryAfter, now() + Math.round(delay * (1 + Math.random() * 0.2)));
    if (await persist(record, { ...progress, state: 'preparing', retryAt })) armRetry(bookId, retryAt);
  }

  function armRetry(bookId, retryAt) {
    clearRetry(bookId);
    const timer = setTimeout(() => {
      retryTimers.delete(bookId);
      schedule(bookId, { afterCurrent: true });
    }, Math.max(1, Math.min(2147483647, retryAt - now())));
    timer.unref?.();
    retryTimers.set(bookId, timer);
  }

  function drain() {
    while (activeTitles < capacity && pending.length > 0) {
      const entry = pending.shift();
      activeTitles += 1;
      activeBooks.add(entry.bookId);
      const controller = new AbortController();
      controllers.set(entry.bookId, controller);
      Promise.resolve()
        .then(() => runBook(entry.bookId, controller.signal))
        .then(entry.resolve, entry.reject)
        .finally(() => {
          activeTitles -= 1;
          activeBooks.delete(entry.bookId);
          if (controllers.get(entry.bookId) === controller) controllers.delete(entry.bookId);
          workers.delete(entry.bookId);
          const shouldRerun = rerun.delete(entry.bookId);
          paused.delete(entry.bookId);
          removed.delete(entry.bookId);
          if (shouldRerun) schedule(entry.bookId);
          drain();
        });
    }
  }

  function schedule(bookId, { afterCurrent = false } = {}) {
    if (workers.has(bookId)) {
      if (afterCurrent) rerun.add(bookId);
      return workers.get(bookId);
    }
    const completion = new Promise((resolve, reject) => {
      pending.push({ bookId, resolve, reject });
    });
    completion.catch(error => onError(error, { bookId }));
    workers.set(bookId, completion);
    drain();
    return completion;
  }

  function request(bookId, { ownerId = null, startChapter = null, keepFailures = false } = {}) {
    const cleanOwnerId = typeof ownerId === 'string' && ownerId ? ownerId.slice(0, 256) : null;
    const invocation = {
      bookId,
      ownerId: cleanOwnerId,
      order: requestCount += 1,
      epoch: currentRequestEpoch(bookId),
      controller: new AbortController(),
      promise: null
    };
    invocationSet(bookId).add(invocation);
    const promise = requestInvocation(bookId, cleanOwnerId, invocation, startChapter, keepFailures)
      .finally(() => {
        const records = requestInvocations.get(bookId);
        records?.delete(invocation);
        if (records?.size === 0) requestInvocations.delete(bookId);
      });
    invocation.promise = promise;
    return promise;
  }

  async function requestInvocation(bookId, cleanOwnerId, invocation, startChapter = null, keepFailures = false) {
    const { chapters } = await loadTarget(bookId);
    assertInvocationCurrent(invocation);
    const identity = await preparationIdentity({ bookId });
    assertInvocationCurrent(invocation);
    const admission = await mutate(async () => {
      assertInvocationCurrent(invocation);
      const existing = await stateStore.getOfflinePreparation?.(bookId);
      assertInvocationCurrent(invocation);
      const identityChanged = Boolean(existing && preparationIdentityChanged(identity, existing));
      if (!existing || existing.state === 'paused' || identityChanged) {
        const intents = await stateStore.listOfflinePreparations?.() || [];
        assertInvocationCurrent(invocation);
        const tracked = intents.filter(intent =>
          intent.bookId !== bookId &&
          intent.state !== 'ready' && intent.state !== 'paused'
        ).length;
        if (tracked >= trackedCapacity) {
          const error = new Error('Too many titles are already waiting for offline preparation');
          error.statusCode = 429;
          throw error;
        }
      }
      const startsFreshRequest = !existing ||
        existing.state === 'paused' ||
        existing?.state === 'error' ||
        identityChanged;
      const resetsProgress = identityChanged;
      const retainedReady = !startsFreshRequest && existing.state === 'ready' && identity?.retained === true &&
        Boolean(identity.retainedPackageRevision) && Number.isSafeInteger(identity.retainedPackageBytes) &&
        identity.retainedPackageBytes >= 0;
      const owners = Array.isArray(existing?.owners) ? existing.owners.slice() : [];
      if (cleanOwnerId && !owners.includes(cleanOwnerId)) owners.push(cleanOwnerId);
      const namesPlace = Number.isInteger(startChapter) && startChapter >= 0 && startChapter < chapters.length &&
        invocation.order > (startChapterOrder.get(bookId) || 0);
      if (namesPlace) startChapterOrder.set(bookId, invocation.order);
      const place = namesPlace
        ? startChapter
        : Math.min(chapters.length - 1, Math.max(0, Number(existing?.startChapter) || 0));
      startChapters.set(bookId, place);
      const record = {
        bookId,
        totalChapters: chapters.length,
        startChapter: place,
        retryAt: startsFreshRequest ? 0 : Number(existing?.retryAt) || 0,
        requiresManualRetry: false,
        preparedChapters: resetsProgress ? 0 : Math.max(0, Number(existing?.preparedChapters) || 0),
        preparedTotalBytes: resetsProgress ? 0 : Math.max(0, Number(existing?.preparedTotalBytes) || 0),
        // Asking again gives every failed chapter a new budget; a restart
        // does not.
        failures: resetsProgress || (startsFreshRequest && !keepFailures) ? [] : failureList(existing),
        requestedAt: existing?.requestedAt || now(),
        requestId: startsFreshRequest ? createRequestId() : existing?.requestId || createRequestId(),
        nextChapter: resetsProgress
          ? 0
          : Math.min(chapters.length, Math.max(0, Number(existing?.nextChapter) || 0)),
        readyChapters: resetsProgress
          ? 0
          : Math.min(chapters.length, Math.max(0, Number(existing?.readyChapters) || 0)),
        preparedBytes: retainedReady ? identity.retainedPackageBytes
          : resetsProgress ? 0 : Math.max(0, Number(existing?.preparedBytes) || 0),
        packageVariantKey: String(identity?.packageVariantKey || existing?.packageVariantKey || ''),
        bitrateKbps: Math.max(0, Number(identity?.bitrateKbps || existing?.bitrateKbps) || 0),
        sourceVariantKey: String(identity?.sourceVariantKey || existing?.sourceVariantKey || ''),
        sourceTextRevision: String(identity?.sourceTextRevision || existing?.sourceTextRevision || ''),
        retainedPackageRevision: String(identity?.retainedPackageRevision || ''),
        sourceVoice: String(identity?.sourceVoice || existing?.sourceVoice || ''),
        sourceChunkSize: Math.max(
          0,
          Number(identity?.sourceChunkSize || existing?.sourceChunkSize) || 0
        ),
        owners,
        state: startsFreshRequest ? 'preparing' : (existing?.state || 'preparing')
      };
      assertInvocationCurrent(invocation);
      paused.delete(bookId);
      removed.delete(bookId);
      await persistUnlocked(record, { owners });
      persistedRequestEpochs.set(bookId, invocation.epoch);
      if (cleanOwnerId) {
        let ownerEpochs = persistedOwnerEpochs.get(bookId);
        if (!ownerEpochs) {
          ownerEpochs = new Map();
          persistedOwnerEpochs.set(bookId, ownerEpochs);
        }
        ownerEpochs.set(cleanOwnerId, invocation.epoch);
      }
      assertInvocationCurrent(invocation);
      // Someone asks again after a failure, perhaps having corrected its cause.
      // What the failed request left behind must not decide this one.
      const retriesFailure = existing?.state === 'error' && !keepFailures;
      return {
        record, startsFreshRequest, retainedReady, retriesFailure,
        replacedRequestId: identityChanged || retriesFailure ? existing?.requestId : null
      };
    });
    assertInvocationCurrent(invocation);
    if (admission.replacedRequestId && admission.replacedRequestId !== admission.record.requestId) {
      controllers.get(bookId)?.abort();
      cancelRequest(admission.replacedRequestId);
      await discardRequest(admission.replacedRequestId);
      assertInvocationCurrent(invocation);
    }
    if (admission.retriesFailure) {
      await forgetFailures({ bookId, sourceVariantKey: admission.record.sourceVariantKey });
      assertInvocationCurrent(invocation);
    }
    if (!admission.retainedReady) {
      clearRetry(bookId);
      schedule(bookId, {
        afterCurrent: Boolean(admission.startsFreshRequest && workers.has(bookId))
      });
    }
    assertInvocationCurrent(invocation);
    return status(bookId);
  }

  function allFailuresSpent(record) {
    const failures = failureList(record);
    return failures.length > 0 &&
      failures.length + (Number(record.preparedChapters) || 0) >= Number(record.totalChapters) &&
      failures.every(failure => failure.permanent || failure.attempts > retryDelaysMs.length);
  }

  // Stopped until someone asks again: the cause is the title's, or every
  // chapter has spent its attempts.
  function needsRetryByHand(record) {
    return record.state === 'error' && (record.requiresManualRetry || allFailuresSpent(record));
  }

  /**
   * Requests that must not be narrated now, whoever replays the queue: their
   * retry is not due yet, or waits for a person.
   */
  async function heldRequests() {
    const intents = await stateStore.listOfflinePreparations?.() || [];
    return new Set(intents
      .filter(intent => needsRetryByHand(intent) || (intent.state === 'preparing' && intent.retryAt > now()))
      .map(intent => intent.requestId).filter(Boolean));
  }

  async function restore() {
    const intents = await stateStore.listOfflinePreparations?.() || [];
    const resumed = [];
    const failed = [];
    const deferred = [];
    for (const intent of intents) {
      if (intent.state === 'ready' || intent.state === 'paused') continue;
      try {
        // Only the same source and package inherit exhausted attempts.
        if (needsRetryByHand(intent)) {
          const identity = await preparationIdentity({ bookId: intent.bookId });
          if (!preparationIdentityChanged(identity, intent)) continue;
        }
        await request(intent.bookId, { keepFailures: true });
        resumed.push(intent.bookId);
      } catch {
        failed.push(intent.bookId);
      }
    }
    return { resumedBooks: resumed.length, failedBooks: failed, deferredBooks: deferred };
  }

  function cancel(bookId, { remove = false, ownerId = null } = {}) {
    const cleanOwnerId = typeof ownerId === 'string' && ownerId ? ownerId.slice(0, 256) : null;
    const cancelEpoch = bumpRequestEpoch(bookId);
    const invocations = retireInvocations(bookId, cleanOwnerId, cancelEpoch);
    return Promise.all(invocations.map(record => record.promise?.catch(() => {})))
      .then(() => cancelAfterInvocations(bookId, { remove, cleanOwnerId, cancelEpoch }));
  }

  async function cancelAfterInvocations(bookId, { remove, cleanOwnerId, cancelEpoch }) {
    return mutate(async () => {
      const record = await stateStore.getOfflinePreparation?.(bookId);
      const liveInvocations = [...(requestInvocations.get(bookId) || [])]
        .filter(invocation => !invocation.controller.signal.aborted);
      const replacementInvocation = liveInvocations.some(invocation =>
        invocation.epoch >= cancelEpoch && (!cleanOwnerId || invocation.ownerId === cleanOwnerId)
      );
      if (replacementInvocation || (!cleanOwnerId && (persistedRequestEpochs.get(bookId) || 0) >= cancelEpoch)) {
        return { bookId, state: record?.state || 'preparing' };
      }
      const pendingOtherOwner = cleanOwnerId && liveInvocations
        .some(invocation => invocation.ownerId !== cleanOwnerId && !invocation.controller.signal.aborted);
      if (cleanOwnerId && Array.isArray(record?.owners) && record.owners.length > 0) {
        if (!record.owners.includes(cleanOwnerId)) {
          return { bookId, state: record.state || 'preparing' };
        }
        if ((persistedOwnerEpochs.get(bookId)?.get(cleanOwnerId) || 0) >= cancelEpoch) {
          return { bookId, state: record.state || 'preparing' };
        }
        const owners = record.owners.filter(owner => owner !== cleanOwnerId);
        persistedOwnerEpochs.get(bookId)?.delete(cleanOwnerId);
        if (owners.length > 0) {
          await persistUnlocked(record, { owners });
          return { bookId, state: record.state || 'preparing' };
        }
        if (pendingOtherOwner) {
          await persistUnlocked(record, { owners: [] });
          return { bookId, state: record.state || 'preparing' };
        }
        record.owners = [];
        if (record.state === 'ready') {
          await persistUnlocked(record, { owners: [] });
          return { bookId, state: 'ready' };
        }
      }
      if (pendingOtherOwner && !record) return { bookId, state: 'preparing' };
      paused.add(bookId);
      controllers.get(bookId)?.abort();
      rerun.delete(bookId);
      clearRetry(bookId);
      provenChapters.delete(bookId);
      paces.delete(bookId);
      if (remove) removed.add(bookId);
      if (record?.requestId) {
        cancelRequest(record.requestId);
        await discardRequest(record.requestId);
      }
      const pendingIndex = pending.findIndex(entry => entry.bookId === bookId);
      if (pendingIndex >= 0) {
        const [entry] = pending.splice(pendingIndex, 1);
        workers.delete(bookId);
        entry.resolve();
      }
      if (remove) {
        await stateStore.removeOfflinePreparation?.(bookId);
        startChapters.delete(bookId);
        startChapterOrder.delete(bookId);
        persistedRequestEpochs.delete(bookId);
        persistedOwnerEpochs.delete(bookId);
        if (!activeBooks.has(bookId)) {
          paused.delete(bookId);
          removed.delete(bookId);
        }
        return { bookId, state: 'removed' };
      }
      if (record) await persistUnlocked(record, { state: 'paused', owners: [] });
      if (!activeBooks.has(bookId)) paused.delete(bookId);
      return { bookId, state: 'paused' };
    });
  }

  function prioritize(bookId) {
    const pendingIndex = pending.findIndex(entry => entry.bookId === bookId);
    if (pendingIndex < 0) return workers.has(bookId);
    if (pendingIndex > 0) {
      const [entry] = pending.splice(pendingIndex, 1);
      pending.unshift(entry);
    }
    return true;
  }

  /**
   * Move one waiting title a single place through the pending order. A title
   * already being prepared holds a worker and is not repositioned — stopping
   * and restarting it would throw away finished chapters.
   *
   * @param {string} bookId
   * @param {'up'|'down'} direction
   * @returns {boolean} whether the pending order changed
   */
  function move(bookId, direction) {
    if (direction !== 'up' && direction !== 'down') return false;
    const index = pending.findIndex(entry => entry.bookId === bookId);
    if (index < 0) return false;
    const target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= pending.length) return false;
    [pending[index], pending[target]] = [pending[target], pending[index]];
    return true;
  }

  async function waitForIdle(bookId) {
    while (workers.has(bookId) || requestInvocations.has(bookId)) {
      const waiting = [workers.get(bookId), ...(requestInvocations.get(bookId) || [])]
        .map(value => value?.promise || value)
        .filter(Boolean)
        .map(promise => promise.catch(() => {}));
      await Promise.all(waiting);
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  return {
    request,
    status,
    restore,
    heldRequests,
    cancel,
    prioritize,
    move,
    waitForIdle
  };
}

module.exports = {
  aggregateStatus,
  createOfflinePreparationCoordinator
};
