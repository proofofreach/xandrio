import { API_BASE, apiSend, apiGet, getCurrentUserId, syncHeaders } from '../api.js';
import { readJSON, writeJSON } from '../util/storage.js';
import { showToast } from '../ui/toast.js';
import { initImportPlayer, importPlayLabel, importPlaybackStatus, syncImportPlayer, toggleImportPlayer } from './import-player.js';

const jobs = new Map();
export function completedRecordingId(jobId) {
  return jobs.get(jobId)?.result?.bookId;
}
const dismissalTimers = new Map();
const recordingStreams = new Map();
const REQUEST_TIMEOUT_MS = 15000;
const SUCCESS_DURATION_MS = 6000;
let region;
let waiting;
let options = {};
let scope;
let polling = false;
let timer;
const terminal = job => job.status === 'complete' || job.status === 'failed' || job.status === 'cancelled';
const storageKey = () => `xandrio-import-dismissed:${getCurrentUserId()}`;
const dismissed = () => {
  const stored = readJSON(storageKey(), []);
  return new Set(Array.isArray(stored) ? stored : []);
};

function clearDismissal(jobId) {
  clearTimeout(dismissalTimers.get(jobId));
  dismissalTimers.delete(jobId);
}

function findCard(jobId) {
  return [...(region?.children || []), ...(waiting?.children || [])].find(node => node.dataset.importJob === jobId);
}

function updateRegions() {
  region.hidden = !region.childElementCount;
  if (!waiting) return;
  const group = waiting.parentElement;
  group.hidden = !waiting.childElementCount;
  if (group.hidden) group.open = false;
}

function dismissJob(jobId) {
  clearDismissal(jobId);
  const hidden = dismissed();
  hidden.add(jobId);
  writeJSON(storageKey(), [...hidden].slice(-100));
  // Keep the terminal state so polling does not refresh the library again.
  findCard(jobId)?.remove();
  updateRegions();
}

function render(job) {
  if (!region || dismissed().has(job.jobId)) return;
  let card = findCard(job.jobId);
  if (!card) {
    card = document.createElement('article');
    card.className = 'import-activity-card download-progress-panel';
    card.dataset.importJob = job.jobId;
    card.tabIndex = -1;
    card.innerHTML = '<div><strong data-import-title></strong><p data-import-label role="status"></p><p data-import-detail></p></div><div class="import-activity-actions"><button type="button" class="btn-primary" data-import-play hidden>Play</button><button type="button" class="btn-secondary" data-import-cancel hidden>Cancel</button><button type="button" class="btn-secondary" data-import-open hidden>Open book</button><button type="button" class="btn-secondary" data-import-dismiss hidden>Dismiss</button></div>';
    card.querySelector('[data-import-play]').addEventListener('click', () => toggleImportPlayer(jobs.get(card.dataset.importJob)));
    card.querySelector('[data-import-cancel]').addEventListener('click', async event => {
      const button = event.currentTarget;
      button.disabled = true;
      const account = getCurrentUserId();
      try {
        const update = await apiSend('POST', `/api/download/${encodeURIComponent(card.dataset.importJob)}/cancel`, null, { timeoutMs: REQUEST_TIMEOUT_MS });
        if (account === getCurrentUserId()) merge(update);
      } catch (error) {
        card.querySelector('[data-import-detail]').textContent = error.message || 'Could not cancel. Try again.';
        button.disabled = false;
      }
    });
    card.querySelector('[data-import-open]').addEventListener('click', async event => {
      const current = jobs.get(card.dataset.importJob);
      const id = current?.result?.bookId || current?.error?.existingBookId;
      if (!id || card.dataset.opening) return;
      const account = getCurrentUserId();
      const button = event.currentTarget;
      clearDismissal(card.dataset.importJob);
      card.dataset.opening = 'true';
      delete card.dataset.openError;
      button.disabled = true;
      button.textContent = 'Opening…';
      try {
        if (typeof options.openBook !== 'function' || await options.openBook(id) === false) {
          throw new Error('Book did not open');
        }
        if (getCurrentUserId() === account) dismissJob(card.dataset.importJob);
      } catch {
        card.dataset.openError = 'Could not open this book. Try again.';
        card.querySelector('[data-import-detail]').textContent = card.dataset.openError;
      } finally {
        delete card.dataset.opening;
        button.disabled = false;
        button.textContent = 'Open book';
      }
    });
    card.querySelector('[data-import-dismiss]').addEventListener('click', () => {
      dismissJob(card.dataset.importJob);
    });
  }
  card.querySelector('[data-import-title]').textContent = job.title || 'Adding book';
  const done = terminal(job);
  const play = card.querySelector('[data-import-play]');
  const playLabel = importPlayLabel(job);
  play.hidden = !playLabel;
  if (playLabel) {
    play.textContent = playLabel;
    play.setAttribute('aria-label', playLabel + ' ' + job.title);
  }
  card.classList.toggle('download-progress-panel', !done);
  const duplicate = Boolean(job.error?.existingBookId);
  const label = job.status === 'cancelled' ? 'Import cancelled' : job.cancellationRequested ? 'Cancelling…' : job.status === 'complete' ? 'Added to library'
    : duplicate ? 'Already in your library'
      : job.status === 'failed' ? 'Could not add book'
        : playLabel ? importPlaybackStatus(job) : job.label || 'Connecting to source…';
  const labelNode = card.querySelector('[data-import-label]');
  if (labelNode.textContent !== label) labelNode.textContent = label;
  card.querySelector('[data-import-detail]').textContent = card.dataset.openError || (job.status === 'cancelled' ? job.detail || 'You can add this book again from Add books.' : job.status === 'complete'
    ? job.result?.usedAlternative ? 'A different edition was imported because the selected version could not be used reliably.' : ''
    : job.status === 'failed' ? duplicate ? 'Open the existing book to continue.' : job.error?.suggestion || job.error?.error || job.error?.message || 'Try again from Add books.'
      : job.playError || job.detail || (playLabel ? job.label : 'You can keep browsing while this book is added.'));
  card.querySelector('[data-import-open]').hidden = !(job.result?.bookId || job.error?.existingBookId);
  card.querySelector('[data-import-dismiss]').hidden = !done;
  const cancel = card.querySelector('[data-import-cancel]');
  cancel.hidden = (!job.canCancel && !job.cancellationRequested) || done;
  cancel.disabled = Boolean(job.cancellationRequested);
  cancel.textContent = job.cancellationRequested ? 'Cancelling…' : 'Cancel';
  card.dataset.status = job.status;
  // Keep stalled requests manageable on Add books without a banner on
  // every page. Reuse the same controls if this transfer starts moving.
  const target = waiting && job.sourceUnavailable && !done && !playLabel ? waiting : region;
  if (card.parentElement !== target) {
    const focused = card.contains(document.activeElement);
    target.append(card);
    updateRegions();
    if (focused) {
      const summary = target === waiting && !waiting.parentElement.open && waiting.parentElement.querySelector('summary');
      (summary || card).focus({ preventScroll: true });
    }
  }
  // Start once per completion; four-second polling must not extend the toast.
  if (job.status === 'complete' && !card.dataset.opening && !card.dataset.openError && !dismissalTimers.has(job.jobId)) {
    const account = getCurrentUserId();
    dismissalTimers.set(job.jobId, setTimeout(() => {
      clearDismissal(job.jobId);
      if (getCurrentUserId() === account) dismissJob(job.jobId);
    }, SUCCESS_DURATION_MS));
  }
  return card;
}

// A job that finished before this page saw it is usually in the library that
// launch has just loaded; loading it again would double every launch request.
async function showImportedBook(job, watched) {
  try {
    if (!watched && await options.libraryHasBook?.(job.result?.bookId)) return;
    await options.loadLibrary?.();
  } catch {}
}

function merge(job) {
  const previous = jobs.get(job.jobId);
  // Replayed snapshots must not undo a terminal state or overwrite a newer step.
  if (previous?.updatedAt && job.updatedAt < previous.updatedAt) return;
  if (previous && terminal(previous) && (!terminal(job) || previous.status === job.status)) return;
  const next = { ...previous, ...job };
  jobs.set(job.jobId, next);
  syncImportPlayer(next);
  if (terminal(next)) recordingStreams.get(job.jobId)?.abort();
  else if (next.source === 'torbox' && next.step >= 2) followRecording(job.jobId);
  render(next);
  document.dispatchEvent(new Event('xandrio:importchange'));
  if (next.status === 'complete' && previous?.status !== 'complete') void showImportedBook(next, Boolean(previous));
}

// One long TorBox wait can report readiness immediately. Leave connections
// available for local transfers, playback and search. The feed covers overflow.
export function followRecording(id, waiting = false) {
  if (recordingStreams.has(id) || recordingStreams.size >= 2 || !jobs.has(id) || terminal(jobs.get(id))) return;
  if (waiting && [...recordingStreams.keys()].some(key => (jobs.get(key)?.step || 0) < 2)) return;
  const controller = new AbortController();
  const account = getCurrentUserId();
  recordingStreams.set(id, controller);
  const render = job => {
    if (account === getCurrentUserId() && !controller.signal.aborted) merge(job);
  };
  streamImportJob(id, { render }, controller.signal).then(job => {
    if (job) render(job);
  }).finally(() => recordingStreams.delete(id));
}

async function refresh() {
  if (polling || document.hidden || !region) return;
  const account = getCurrentUserId();
  if (scope !== account) {
    for (const jobId of dismissalTimers.keys()) clearDismissal(jobId);
    jobs.clear();
    region.replaceChildren();
    waiting?.replaceChildren();
    updateRegions();
    scope = account;
  }
  polling = true;
  try {
    const data = await apiGet('/api/imports', { timeoutMs: REQUEST_TIMEOUT_MS });
    if (getCurrentUserId() !== account) return;
    for (const job of data.jobs || []) merge(job);
    region.removeAttribute('data-stale');
  } catch {
    if (getCurrentUserId() !== account) return;
    region.dataset.stale = 'true';
    for (const job of jobs.values()) {
      if (!terminal(job)) render({ ...job, detail: 'Connection interrupted. Reconnecting to check progress…' });
    }
  } finally {
    polling = false;
  }
}

export function initImportActivity(deps) {
  options = deps;
  region = document.getElementById('import-activity');
  waiting = document.getElementById('waiting-activity');
  if (!region) return;
  window.addEventListener('xandrio:authscopechange', () => {
    for (const controller of recordingStreams.values()) controller.abort();
  });
  initImportPlayer({
    audio: deps.audio,
    begin: deps.prepareRecording,
    finish: deps.continueRecording,
    stop: deps.stopRecording,
    progress: deps.recordingProgress,
    playback: deps.recordingPlayback,
    async recheck(id, signal) {
      const account = getCurrentUserId();
      const job = await apiGet('/api/download/' + encodeURIComponent(id) + '/status',
        { signal, timeoutMs: 2500, cache: 'no-store' });
      if (!signal.aborted && getCurrentUserId() === account && job.jobId === id) merge(job);
    },
    change(id) {
      const job = jobs.get(id);
      if (!job) return;
      delete job.playError;
      render(job);
      document.dispatchEvent(new Event('xandrio:importchange'));
    },
    interrupted(id) {
      const job = jobs.get(id);
      if (!job) return;
      job.playError = 'Playback stopped. Try Play again or wait for the import to finish.';
      showToast(job.playError, 'error');
      render(job);
      void refresh();
    }
  });
  clearInterval(timer);
  timer = setInterval(refresh, 4000);
  document.addEventListener('visibilitychange', refresh);
  refresh();
}

export function beginImport(result, isCurrent = () => true) {
  const account = getCurrentUserId();
  let id = `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let leftSearch = false;
  const onView = event => { if (event.detail?.view !== 'search') leftSearch = true; };
  document.addEventListener('xandrio:viewchange', onView);
  const job = { jobId: id, title: result.title, requestHash: result.hash || null, status: 'running', label: 'Connecting to source…' };
  jobs.set(id, job);
  render(job)?.focus({ preventScroll: true });
  document.dispatchEvent(new Event('xandrio:importchange'));
  const stop = () => document.removeEventListener('xandrio:viewchange', onView);
  return {
    snapshot() { return getCurrentUserId() === account ? jobs.get(id) : null; },
    attach(jobId) {
      if (getCurrentUserId() !== account) return;
      const current = jobs.get(id);
      const card = findCard(id);
      jobs.delete(id);
      id = jobId;
      const existing = jobs.get(id);
      if (existing) {
        card?.remove();
        updateRegions();
        document.dispatchEvent(new Event('xandrio:importchange'));
        return;
      }
      if (card) card.dataset.importJob = id;
      merge({ ...current, jobId: id });
    },
    render(update) { if (getCurrentUserId() === account) merge({ ...update, jobId: id }); },
    complete(result) { if (getCurrentUserId() === account) merge({ jobId: id, status: 'complete', result }); stop(); },
    fail(error) { if (getCurrentUserId() === account) merge({ jobId: id, status: 'failed', error }); stop(); },
    stop,
    ownsSearch() { return isCurrent() && getCurrentUserId() === account && !leftSearch && /^#\/search(?:[/?#]|$)/.test(location.hash); }
  };
}

export function activeImport(hash) {
  return hash ? [...jobs.values()].find(job => job.requestHash === hash && !terminal(job)) : null;
}

// Opening the result from a recommendation consumes the same completion
// notice as the activity card's own Open button.
export function dismissImportedBook(bookId) {
  for (const job of jobs.values()) {
    if (job.status === 'complete' && job.result?.bookId === bookId && !job.jobId.startsWith('pending-')) {
      dismissJob(job.jobId);
    }
  }
}

// The most recent import of this exact version, in any state. Search rows use
// it to show Adding, Added (with Open) or a failure with Retry.
export function latestImport(hash) {
  if (!hash) return null;
  let found = null;
  // The server lists newest first. Map insertion order also includes local
  // attempts without timestamps, so it cannot alone identify the newest job.
  for (const job of jobs.values()) {
    if (job.requestHash !== hash) continue;
    if (found?.createdAt && job.createdAt && job.createdAt < found.createdAt) continue;
    found = job;
  }
  return found;
}

// The server sends a snapshot as soon as the stream opens and a heartbeat
// every 15 s. Silence beyond these bounds means a proxy is buffering or the
// connection stalled, so the client falls back to polling.
const IMPORT_EVENTS_FIRST_BYTE_MS = 3000;
const IMPORT_EVENTS_STALL_MS = 20000;

// Follows the job's server-sent events so completion is seen immediately
// instead of at the next poll. fetch() carries the same identity headers as
// every other API call, which EventSource cannot. Resolves with the terminal
// snapshot, or null when the stream is unavailable or ends early.
export async function streamImportJob(jobId, downloadProgress, signal) {
  if (typeof TextDecoder !== 'function' || typeof AbortController !== 'function') return null;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  let watchdog;
  const expectDataWithin = ms => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => controller.abort(), ms);
  };
  try {
    expectDataWithin(IMPORT_EVENTS_FIRST_BYTE_MS);
    const response = await fetch(`${API_BASE}/api/download/${encodeURIComponent(jobId)}/events`, {
      headers: syncHeaders({ Accept: 'text/event-stream' }),
      cache: 'no-store',
      signal: controller.signal
    });
    if (!response.ok || typeof response.body?.getReader !== 'function') return null;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) return null;
      expectDataWithin(IMPORT_EVENTS_STALL_MS);
      buffered += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n');
      let boundary;
      while ((boundary = buffered.indexOf('\n\n')) >= 0) {
        const block = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);
        const data = block.split('\n')
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).replace(/^ /, ''))
          .join('\n');
        if (!data) continue;
        let status;
        try { status = JSON.parse(data); } catch { continue; }
        if (!status || typeof status !== 'object') continue;
        if (terminal(status)) return status;
        if (status.status === 'running') downloadProgress.render(status);
      }
    }
  } catch {
    return null;
  } finally {
    clearTimeout(watchdog);
    signal?.removeEventListener('abort', abort);
    controller.abort();
  }
}
