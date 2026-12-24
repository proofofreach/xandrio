/**
 * Waiting for the server to prepare a title's audio, and resuming the transfer
 * when more of it is ready.
 */

import { apiSend } from '../api.js';
import { showToast } from '../ui/toast.js';
import { canTransferNow, mediaActivity } from './offline-media.mjs';
import { isTransientDownloadError } from './offline-chapter-audio.mjs';
import { downloadBookForOffline } from './offline-download.mjs';
import { session } from './offline-session.mjs';
import {
  changeDownloadIntent, downloadIntent, endEarlierWork, getOfflineManifest, hasCachedChapter, intentHolds, OFFLINE_MANIFEST_VERSION,
  offlineDownloadsSupported, storageStopKey,
  offlineEntryForBook, offlineState, persistWorkingEntry, saveOfflineManifest, validTitleData
} from './offline-store.mjs';
import { listeningChapter, offlineTitleData, reusableChapterEntries } from './offline-titles.mjs';

// Whole-book preparation takes hours. Its status poll started at 5 seconds,
// which measured ~440 requests in 37 minutes for one phone. Check every 15
// seconds right after a chapter becomes ready, stretch towards 30 seconds
// while nothing changes, and stop while hidden unless a transfer is running.
const PREPARATION_POLL_MIN_MS = 15000;
const PREPARATION_POLL_MAX_MS = 30000;
const PREPARATION_POLL_BACKOFF = 1.5;
const STATUS_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 60_000;
// A transfer pass that cannot progress (a network blip, a 5xx, or a server
// package that needs repair) waits 15 s, then doubles up to 5 minutes. The
// poll honours this; user-driven triggers (launch, online, foreground) do not.
const TRANSFER_RETRY_MIN_MS = 15000;
const TRANSFER_RETRY_MAX_MS = 5 * 60 * 1000;
// States this device decided by itself. An answer about the server's work does
// not replace them.
const LOCAL_STATES = new Set(['ready', 'verifying', 'repairing', 'incomplete', 'stale']);
let preparationPollTimer = null;

function decidedHere(entry) {
  return Boolean(entry) && LOCAL_STATES.has(offlineState(entry));
}

export function preparationEntry(book, chapters, previous = null) {
  // A new request starts without the last one's trouble.
  const { problem, storageNeededBytes, failedChapters, ...existing } = previous || {};
  const chapterCount = chapters.length;
  const oldEntries = reusableChapterEntries(existing, book);
  return {
    ...existing,
    bookId: book.id,
    title: book.title,
    chapters: chapterCount,
    chapterEntries: Array.from({ length: chapterCount }, (_, index) => oldEntries[index] || null),
    titleData: offlineTitleData(book, chapters),
    bytes: Number(existing?.bytes) || 0,
    downloadedAt: existing?.downloadedAt || null,
    startChapter: listeningChapter(book.id, previous),
    preparationRequestedAt: existing?.preparationRequestedAt || new Date().toISOString(),
    preparedChapters: Number(existing?.preparedChapters) || 0,
    packageBytes: Math.max(0, Number(existing?.packageBytes) || 0),
    packageVariantKey: String(existing?.packageVariantKey || ''),
    packageBitrateKbps: Math.max(0, Number(existing?.packageBitrateKbps) || 0),
    progressPercent: Number(existing?.progressPercent) || 0,
    progressPhase: 'Preparing audio',
    manifestVersion: OFFLINE_MANIFEST_VERSION,
    mode: 'full',
    state: 'preparing'
  };
}

function applyPreparationStatus(bookId, status, seed = null, { showReadyToast = true } = {}) {
  const id = String(bookId || '');
  const totalChapters = Math.max(0, Number(status?.totalChapters) || 0);
  if (!id || totalChapters === 0) return false;
  const manifest = getOfflineManifest();
  const current = manifest[id] || seed;
  if (!current) return status?.state === 'ready';
  // The device coordinator owns block transfer state. Server preparation
  // polling may observe the same title, but it cannot replace local progress.
  if (current.storageBackend === 'idb') return offlineState(current) === 'ready';
  if (offlineState(current) === 'ready') return true;
  if (status?.state === 'paused' || status?.state === 'not-requested') {
    const cachedChapters = current.chapterEntries?.filter(Boolean).length || 0;
    if (cachedChapters === 0) delete manifest[id];
    else manifest[id] = { ...current, state: 'incomplete' };
    saveOfflineManifest(manifest);
    return false;
  }
  const readyChapters = Math.max(0, Math.min(
    totalChapters,
    Number(status?.readyChapters) || 0
  ));
  const state = status?.state === 'ready'
    ? 'prepared'
    : status?.state === 'error'
      ? 'preparation-error'
      : status?.state === 'waiting'
        ? 'preparation-waiting'
        : 'preparing';
  manifest[id] = {
    ...current,
    bookId: id,
    chapters: totalChapters,
    chapterEntries: Array.from(
      { length: totalChapters },
      (_, index) => current.chapterEntries?.[index] || null
    ),
    preparedChapters: readyChapters,
    packageBytes: Math.max(0, Number(status?.bytesTotal || status?.bytesPrepared) || 0),
    packageVariantKey: String(status?.packageVariantKey || current.packageVariantKey || ''),
    packageBitrateKbps: Math.max(0, Number(status?.bitrateKbps || current.packageBitrateKbps) || 0),
    progressPercent: state === 'prepared'
      ? 100
      : Math.max(0, Math.min(99, Math.round(Number(status?.percent) || 0))),
    progressPhase: state === 'prepared'
      ? 'Ready to download'
      : state === 'preparation-paused'
        ? 'Offline setup paused'
        : state === 'preparation-waiting'
          ? 'Waiting for audio'
          : 'Preparing audio',
    manifestVersion: OFFLINE_MANIFEST_VERSION,
    mode: 'full',
    narrationSecondsLeft: Number.isFinite(status?.narrationSecondsLeft) ? status.narrationSecondsLeft : null,
    failedChapters: Array.isArray(status?.failedChapters) ? status.failedChapters.filter(Number.isInteger) : [],
    serverRevision: String(status?.revision || ''),
    state
  };
  saveOfflineManifest(manifest);
  if (
    showReadyToast && !current.autoResume &&
    state === 'prepared' &&
    current.state !== 'prepared' &&
    offlineState(current) !== 'ready'
  ) {
    showToast('Audio is ready to download');
  }
  schedulePreparationPoll();
  return state === 'prepared';
}

let preparationPollDelayMs = PREPARATION_POLL_MIN_MS;
let preparationPollProgress = -1;

/**
 * Delay before the next preparation status check, or null for none.
 *
 * Pure so the cadence can be tested without timers: fast right after a
 * chapter became ready, backing off while nothing changes, and no polling at
 * all while hidden unless this page is actively transferring audio.
 */
export function nextPreparationPollDelay({
  previousDelayMs = PREPARATION_POLL_MIN_MS,
  progressed = false,
  hidden = false,
  transferring = false
} = {}) {
  if (hidden && !transferring) return null;
  if (hidden) return PREPARATION_POLL_MAX_MS;
  if (progressed) return PREPARATION_POLL_MIN_MS;
  return Math.min(
    PREPARATION_POLL_MAX_MS,
    Math.max(PREPARATION_POLL_MIN_MS, Math.round((Number(previousDelayMs) || 0) * PREPARATION_POLL_BACKOFF))
  );
}

function pollablePreparationEntries(manifest = getOfflineManifest()) {
  return Object.values(manifest).filter(entry =>
    entry?.storageBackend !== 'idb' &&
    !session.storageStops.has(storageStopKey(entry?.bookId)) &&
    (['preparing', 'preparation-waiting'].includes(offlineState(entry)) ||
      (entry.autoResume && offlineState(entry) === 'prepared') ||
      // A scheduled transfer retry keeps the poll alive to run it.
      (entry.autoResume && Number(entry.transferRetryAt) > 0) ||
      // So do chapters prepared before the server gave up.
      (entry.autoResume && offlineState(entry) === 'preparation-error' && hasNewPreparedWork(entry)))
  );
}

export function transferRetryDelayMs(attempts = 0) {
  const exponent = Math.max(0, Math.min(20, Number(attempts) || 0));
  return Math.min(TRANSFER_RETRY_MAX_MS, TRANSFER_RETRY_MIN_MS * (2 ** exponent));
}

export function scheduleTransferRetry(entry) {
  const attempts = Math.max(0, Number(entry.transferRetryAttempts) || 0);
  entry.transferRetryAttempts = attempts + 1;
  entry.transferRetryAt = Date.now() + transferRetryDelayMs(attempts);
}

export function clearTransferRetry(entry) {
  delete entry.transferRetryAt;
  delete entry.transferRetryAttempts;
}

export function carryTransferRetry(entry, existing) {
  if (Number(existing?.transferRetryAttempts) > 0) {
    entry.transferRetryAttempts = Number(existing.transferRetryAttempts);
  }
  if (Number(existing?.transferRetryAt) > 0) entry.transferRetryAt = Number(existing.transferRetryAt);
}

export function transientTransferError(error) {
  if (error?.name === 'AbortError' || error?.message === 'Download cancelled') return false;
  if (['VERIFICATION_FAILED', 'DESCRIPTOR_CHANGED', 'BOOK_CHANGED'].includes(error?.code)) return false;
  return isTransientDownloadError(error);
}

function preparationProgressMark(entries) {
  return entries.reduce((sum, entry) => sum + (Number(entry.preparedChapters) || 0), 0);
}

export function schedulePreparationPoll(delayMs = null) {
  watchPreparationVisibility();
  if (
    preparationPollTimer ||
    typeof window.setTimeout !== 'function' ||
    !navigator.onLine
  ) return;
  const entries = pollablePreparationEntries();
  if (entries.length === 0) {
    preparationPollDelayMs = PREPARATION_POLL_MIN_MS;
    preparationPollProgress = -1;
    return;
  }
  const mark = preparationProgressMark(entries);
  const progressed = mark !== preparationPollProgress;
  preparationPollProgress = mark;
  const cadence = nextPreparationPollDelay({
    previousDelayMs: preparationPollDelayMs,
    progressed,
    hidden: Boolean(globalThis.document?.hidden),
    transferring: Boolean(session.downloadAbort) || mediaActivity().playing
  });
  if (cadence === null) {
    // The next visible check starts at the fast cadence.
    preparationPollDelayMs = PREPARATION_POLL_MIN_MS;
    preparationPollProgress = -1;
    return;
  }
  preparationPollDelayMs = cadence;
  const interval = delayMs == null ? cadence : Math.max(0, Number(delayMs) || 0);
  preparationPollTimer = window.setTimeout(() => {
    preparationPollTimer = null;
    void refreshOfflinePreparations({ respectBackoff: true }).finally(() => schedulePreparationPoll());
  }, interval);
}

let preparationVisibilityWatched = false;

/**
 * Hidden pages do not poll. Returning to the app checks at once, so progress
 * is never shown frozen at whatever the last poll saw. Attached on first use
 * rather than at import, because this module is also loaded outside a
 * document.
 */
function watchPreparationVisibility() {
  if (preparationVisibilityWatched || typeof globalThis.document?.addEventListener !== 'function') {
    return;
  }
  preparationVisibilityWatched = true;
  globalThis.document.addEventListener('visibilitychange', () => {
    if (globalThis.document.hidden) {
      if (preparationPollTimer !== null && !session.downloadAbort && !mediaActivity().playing) {
        window.clearTimeout?.(preparationPollTimer);
        preparationPollTimer = null;
      }
      return;
    }
    if (preparationPollTimer !== null) window.clearTimeout?.(preparationPollTimer);
    preparationPollTimer = null;
    preparationPollDelayMs = PREPARATION_POLL_MIN_MS;
    schedulePreparationPoll(0);
  });
}

// What the server says about a title depends on whether it had the request for
// it yet. The record carries a mark that changes when the request is sent and
// again when it is answered, for every window to see.
const openRequests = new Set();
// Answers that only hold while nobody has asked for the title.
const UNASKED_STATES = ['not-requested', 'paused', 'error'];

function requestMark(phase) {
  return `${phase}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
}

function requestIsOpen(entry) {
  const mark = String(entry?.requestMark || '');
  if (openRequests.has(mark)) return true;
  // Another window's. It may have been closed, so only for a while.
  const [phase, sentAt] = mark.split(':');
  return phase === 'sent' && Math.abs(Date.now() - Number(sentAt)) < REQUEST_TIMEOUT_MS;
}

/** Was this answer, asked for when the record was `asked`, overtaken by a request? */
export function overtakenByRequest(state, asked, now) {
  return (now?.requestMark || '') !== (asked?.requestMark || '') ||
    (UNASKED_STATES.includes(state) && requestIsOpen(now));
}

export async function prepareBookForOffline(book, chapters, options = {}) {
  if (!book?.id || !Array.isArray(chapters) || chapters.length === 0) return false;
  if (!navigator.onLine) {
    showToast('Connect to prepare this title for offline use', 'error');
    return false;
  }
  const id = String(book.id);
  const existing = offlineEntryForBook(id);
  if (offlineState(existing) === 'ready') return true;
  const entry = preparationEntry(book, chapters, existing);
  // One tap is one wish, up to the last error it may have to report.
  const intent = options.intent || changeDownloadIntent(id);
  if (!intentHolds(id, intent)) return false;
  const sent = requestMark('sent');
  if (options.autoResume) {
    entry.autoResume = true;
    entry.requestMark = sent;
    persistWorkingEntry(id, entry);
    openRequests.add(sent);
  }
  const answered = () => {
    entry.requestMark = requestMark('answered');
    const latest = offlineEntryForBook(id);
    if (latest) persistWorkingEntry(id, { ...latest, requestMark: entry.requestMark });
  };
  try {
    const status = await apiSend(
      'POST',
      `/api/offline/preparation/${encodeURIComponent(id)}`,
      { startChapter: entry.startChapter },
      { timeoutMs: REQUEST_TIMEOUT_MS }
    );
    if (!intentHolds(id, intent)) return false;
    answered();
    // A transfer pass got to it while the server was answering.
    const latest = options.autoResume ? offlineEntryForBook(id) : null;
    if (decidedHere(latest)) return offlineState(latest) === 'ready';
    const ready = applyPreparationStatus(id, status, entry, options);
    if (!ready) {
      showToast(
        status?.state === 'error'
          ? 'Audio preparation needs attention'
          : 'Download started. Chapters are saved as they are narrated.',
        status?.state === 'error' ? 'error' : undefined
      );
    }
    return ready;
  } catch (error) {
    if (!intentHolds(id, intent)) return false;
    if (options.autoResume && decidedHere(offlineEntryForBook(id))) return false;
    entry.requestMark = requestMark('answered');
    persistWorkingEntry(id, {
      ...entry,
      state: error?.status === 429 ? 'preparation-capacity' : 'preparation-error'
    });
    if (error?.status === 429) {
      showToast('Offline queue is full. Remove another offline setup and try again.');
      return false;
    }
    throw error;
  } finally {
    openRequests.delete(sent);
  }
}

function applicationServerKeyBytes(value) {
  const padding = '='.repeat((4 - (value.length % 4)) % 4);
  const base64 = `${value}${padding}`.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return Uint8Array.from(raw, character => character.charCodeAt(0));
}

export async function enableOfflineReadyNotifications() {
  if (
    typeof Notification === 'undefined' ||
    !('serviceWorker' in navigator) ||
    typeof PushManager === 'undefined'
  ) {
    return false;
  }
  // This call intentionally occurs before any await. Safari and Chromium both
  // require notification permission to originate in the user's prepare tap.
  const permissionRequest = Notification.permission === 'default'
    ? Notification.requestPermission()
    : Promise.resolve(Notification.permission);
  try {
    if (await permissionRequest !== 'granted') return false;
    const config = await apiSend('GET', '/api/offline/notifications');
    if (!config?.enabled || !config.publicKey) return false;
    const registration = await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKeyBytes(config.publicKey)
      });
    }
    await apiSend('POST', '/api/offline/notifications', {
      subscription: subscription.toJSON ? subscription.toJSON() : subscription
    });
    return true;
  } catch (error) {
    console.warn('Offline readiness notifications are unavailable:', error);
    return false;
  }
}

export async function refreshOfflinePreparation(bookId) {
  const id = String(bookId || '');
  if (!id || !navigator.onLine) return false;
  const intent = downloadIntent(id);
  if (!intentHolds(id, intent)) return false;
  const asked = offlineEntryForBook(id);
  const status = await apiSend(
    'GET',
    `/api/offline/preparation/${encodeURIComponent(id)}`,
    null,
    { timeoutMs: STATUS_TIMEOUT_MS }
  );
  // Cancelled, removed or another account's by now.
  if (!intentHolds(id, intent)) return false;
  const existing = offlineEntryForBook(id);
  if (asked && !existing) return false;
  if (overtakenByRequest(status?.state, asked, existing)) return false;
  if (decidedHere(existing)) return offlineState(existing) === 'ready';
  const seed = existing || (status?.state === 'ready' ? {
    bookId: id,
    title: '',
    chapters: Number(status.totalChapters) || 0,
    chapterEntries: Array.from({ length: Number(status.totalChapters) || 0 }, () => null),
    bytes: 0,
    downloadedAt: null,
    manifestVersion: OFFLINE_MANIFEST_VERSION,
    mode: 'full',
    state: 'prepared'
  } : null);
  return applyPreparationStatus(id, status, seed);
}

export async function refreshOfflinePreparations(options = {}) {
  if (!navigator.onLine) return false;
  // Event listeners pass an Event here; only the poll asks for backoff.
  const resume = { respectBackoff: options?.respectBackoff === true };
  const preparingIds = Object.values(getOfflineManifest())
    .filter(entry => entry?.storageBackend !== 'idb' &&
      !session.storageStops.has(storageStopKey(entry?.bookId)) &&
      ['preparing', 'preparation-waiting'].includes(offlineState(entry)))
    .map(entry => String(entry.bookId));
  if (preparingIds.length === 0) return resumeInterruptedOfflineDownloads(resume);
  const results = await Promise.allSettled(preparingIds.map(refreshOfflinePreparation));
  await resumeInterruptedOfflineDownloads(resume);
  schedulePreparationPoll();
  return results.some(result => result.status === 'fulfilled' && result.value);
}

export function cancelOfflineDownload(bookId) {
  const entry = offlineEntryForBook(bookId);
  if (entry?.storageBackend === 'idb') {
    void session.device?.pause(bookId);
    return true;
  }
  if (session.downloadAbort && String(session.downloadBookId) === String(bookId)) {
    session.downloadAbort.abort();
    return true;
  }
  return false;
}

const CANCELLABLE_STATES = [
  'prepared', 'preparing', 'preparation-waiting', 'preparation-error', 'preparation-capacity',
  'preparation-paused', 'repairing', 'verifying', 'incomplete'
];

export async function cancelOfflinePreparation(bookId) {
  const id = String(bookId || '');
  if (!id) return false;
  let intent = changeDownloadIntent(id);
  const key = storageStopKey(id);
  session.settling.set(key, intent);
  // Stop first. Everything after this can fail or take long.
  const running = session.downloadAbort && String(session.downloadBookId) === id ? session.downloadCompletion : null;
  if (running) session.downloadAbort.abort();
  try {
    if (offlineEntryForBook(id)?.storageBackend === 'idb') await session.device?.remove(id);
    // It may be saving a chapter right now: let that settle before deciding
    // what remains.
    await running;
    // Asked for again, or another account's by now.
    if (intent !== downloadIntent(id)) return false;
    // This window has written what it saved. Another one stops here.
    endEarlierWork(id);
    intent = downloadIntent(id);
    session.settling.set(key, intent);
    keepOnlySavedChapters(id);
    const told = !navigator.onLine || await apiSend(
      'DELETE', `/api/offline/preparation/${encodeURIComponent(id)}`, null, { timeoutMs: REQUEST_TIMEOUT_MS }
    ).then(() => true, () => false);
    if (intent !== downloadIntent(id)) return false;
    showToast(told ? 'Download cancelled' : 'Download cancelled here. The server did not answer and may go on narrating.');
    return true;
  } finally {
    if (session.settling.get(key) === intent) session.settling.delete(key);
  }
}

/**
 * Verified chapters already on the device stay playable as a partial
 * download; they are not counted as Downloaded.
 */
function keepOnlySavedChapters(id) {
  const manifest = getOfflineManifest();
  const entry = manifest[id];
  if (!entry || !CANCELLABLE_STATES.includes(offlineState(entry))) return;
  if (hasCachedChapter(entry)) {
    manifest[id] = { ...entry, state: 'incomplete', autoResume: false, progressPhase: 'Cancelled' };
  } else {
    delete manifest[id];
  }
  try {
    saveOfflineManifest(manifest);
  } catch {
    // The device cannot write it down, so this page remembers not to go on.
    session.storageStops.set(storageStopKey(id), 0);
  }
}

let resumingDownload = false;

export async function resumeInterruptedOfflineDownloads(options = {}) {
  if (resumingDownload) return false;
  resumingDownload = true;
  try {
    return await resumeNextOfflineDownload({ respectBackoff: options?.respectBackoff === true });
  } finally {
    resumingDownload = false;
    schedulePreparationPoll();
  }
}

async function resumeNextOfflineDownload({ respectBackoff = false } = {}) {
  if (
    session.downloadAbort ||
    !navigator.onLine ||
    !canTransferNow() ||
    !offlineDownloadsSupported()
  ) {
    return false;
  }
  const candidate = Object.values(getOfflineManifest())
    .filter(entry =>
      entry?.autoResume === true &&
      entry?.storageBackend !== 'idb' &&
      entry?.mode === 'full' &&
      !session.storageStops.has(storageStopKey(entry.bookId)) &&
      validTitleData(entry) &&
      (!respectBackoff || !(Number(entry.transferRetryAt) > Date.now())) &&
      (['prepared', 'repairing', 'incomplete'].includes(offlineState(entry)) ||
        // A server that gave up may still have prepared chapters to fetch.
        (['preparing', 'preparation-waiting', 'preparation-error'].includes(offlineState(entry)) && hasNewPreparedWork(entry)))
    )
    .sort((left, right) =>
      String(left.downloadStartedAt || '').localeCompare(String(right.downloadStartedAt || ''))
    )[0];
  if (!candidate) return false;
  return downloadBookForOffline(
    candidate.titleData.book,
    candidate.titleData.chapters,
    { confirmForeground: false, showOverlay: false, requireIntent: true }
  );
}

/**
 * Has the server prepared something this device has not yet looked at?
 *
 * The status poll is cheap; the per-chapter descriptor is not. A transfer
 * pass records the server's change mark when it last ran, and only another
 * mark starts another pass. Older servers send none: there a higher count, or
 * a different narration package, does.
 */
export function hasNewPreparedWork(entry) {
  if (entry?.serverRevision) return entry.serverRevision !== entry.transferCheckedRevision;
  const checked = Number(entry?.transferCheckedPrepared);
  if (!Number.isFinite(checked)) return true;
  if (
    entry.packageVariantKey && entry.variantKey &&
    entry.packageVariantKey !== entry.variantKey
  ) return true;
  return (Number(entry.preparedChapters) || 0) > checked;
}
