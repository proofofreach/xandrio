/**
 * Transfers: a full title, or the rolling window around the chapter in play.
 */

import { API_BASE, apiSend, serverNow } from '../api.js';
import { confirmSheet } from '../ui/confirm.js';
import { showToast } from '../ui/toast.js';
import {
  canReuseChapter, contentIdentityFromHeaders, downloadAbortError, downloadAndVerifyChapter,
  dropChangedChapters, fetchDownloadResponse, fetchTransferManifest, getChapterAudioStatus,
  prepareChapter, preparedChapterCount, storedChapterMatches, storeVerifiedChapter,
  throwIfDownloadAborted, waitingStateForTransfer
} from './offline-chapter-audio.mjs';
import { probeOfflinePlaybackRoute } from './offline-playback.mjs';
import {
  carryTransferRetry, clearTransferRetry, preparationEntry, prepareBookForOffline,
  schedulePreparationPoll, scheduleTransferRetry, transientTransferError
} from './offline-preparation.mjs';
import { session } from './offline-session.mjs';
import {
  getOfflineManifest, hasCachedChapter, OFFLINE_AUDIO_CACHE, OFFLINE_MANIFEST_VERSION,
  OFFLINE_TITLE_CACHE, offlineAudioRequest, offlineCacheName, offlineDownloadsSupported,
  offlineEntryForBook, offlineState, offlineTitleRequest, persistWorkingEntry, saveOfflineManifest
} from './offline-store.mjs';
import { offlineEntryLayoutStale, offlineTitleData, reusableChapterEntries } from './offline-titles.mjs';
import { renderOfflineManager, renderOfflineState, verifyOfflineEntry } from './offline-upkeep.mjs';
import { holdDownloadWakeLock, releaseDownloadWakeLock } from './offline-wake-lock.mjs';
import { certifyOfflineWorkerController, loadOfflineDevice, offlineWorkerControllerState } from './offline-worker.mjs';
import { planRollingOfflineWindow } from './rolling-offline.mjs';

const FULL_DOWNLOAD_CONCURRENCY = 2;
// Cross-tab exclusion for the CacheStorage writer. The browser releases a Web
// Lock when its page dies, so a killed download never strands the next launch.
const OFFLINE_DOWNLOAD_LOCK = 'xandrio-offline-cache-download';
const DESCRIPTOR_REFRESH_LIMIT = 2;
let activeDownloadActivity = null;

function emitDownloadActivity(activity = activeDownloadActivity) {
  if (typeof document?.dispatchEvent !== 'function' || typeof globalThis.CustomEvent !== 'function') return;
  document.dispatchEvent(new CustomEvent('xandrio:downloadactivity', {
    detail: { downloads: activity ? [{ ...activity }] : [] }
  }));
}

function setDownloadActivity(book, percent, phase, telemetry = {}) {
  activeDownloadActivity = {
    id: String(book.id),
    title: book.title || 'Untitled',
    author: book.author || 'Unknown Author',
    hasCover: Boolean(book.hasCover),
    percent: Math.max(0, Math.min(100, Math.round(Number(percent) || 0))),
    phase: phase || 'Downloading',
    bytesReceived: Math.max(0, Number(telemetry.bytesReceived) || 0),
    bytesTotal: Math.max(0, Number(telemetry.bytesTotal) || 0),
    bytesPerSecond: Math.max(0, Number(telemetry.bytesPerSecond) || 0),
    etaSeconds: Number.isFinite(telemetry.etaSeconds)
      ? Math.max(0, Number(telemetry.etaSeconds))
      : null
  };
  emitDownloadActivity();
}

function clearDownloadActivity() {
  activeDownloadActivity = null;
  emitDownloadActivity(null);
}

function downloadProgressTracker(book, chapters, working, showOverlay) {
  const weights = chapters.map(chapter => {
    const duration = Number(chapter?.estimatedDuration);
    if (Number.isFinite(duration) && duration > 0) return duration;
    const suppliedLength = Number(chapter?.textLength);
    const textLength = Number.isFinite(suppliedLength) && suppliedLength >= 0
      ? suppliedLength : String(chapter?.text || '').length;
    return textLength > 0 ? textLength : 1;
  });
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0) || chapters.length;
  const fractions = chapters.map(() => 0);
  const chapterBytes = chapters.map((_, index) => Number(working.chapterEntries?.[index]?.size) || 0);
  const initialBytes = chapterBytes.reduce((sum, value) => sum + value, 0);
  const expectedBytes = Math.max(initialBytes, Number(working.packageBytes) || 0);
  const transferStartedAt = Date.now();
  let lastPercent = -1;
  let lastPhase = '';

  return (chapterIndex, fraction, phase = 'Preparing', transfer = null) => {
    if (Number.isInteger(chapterIndex) && chapterIndex >= 0 && chapterIndex < fractions.length) {
      fractions[chapterIndex] = Math.max(
        fractions[chapterIndex],
        Math.max(0, Math.min(1, Number(fraction) || 0))
      );
    }
    if (
      Number.isInteger(chapterIndex) &&
      chapterIndex >= 0 &&
      chapterIndex < chapterBytes.length &&
      Number.isFinite(transfer?.received)
    ) {
      chapterBytes[chapterIndex] = Math.max(chapterBytes[chapterIndex], Number(transfer.received));
    }
    const completedWeight = fractions.reduce(
      (sum, value, index) => sum + (value * weights[index]),
      0
    );
    const chapterProgress = fractions.reduce((sum, value) => sum + value, 0)
      / Math.max(1, fractions.length);
    const weightedProgress = completedWeight / totalWeight;
    const allComplete = fractions.every(value => value >= 1);
    // Short front matter should still produce visible progress. Duration
    // weighting remains useful for large chapters, while chapter progress is
    // the floor that matches the server's sequential preparation workflow.
    const receivedBytes = chapterBytes.reduce((sum, value) => sum + value, 0);
    const byteProgress = expectedBytes > 0 ? Math.min(1, receivedBytes / expectedBytes) : null;
    const percent = allComplete
      ? 99
      : Math.min(98, Math.round((
        byteProgress == null ? Math.max(weightedProgress, chapterProgress) : byteProgress
      ) * 100));
    const elapsedSeconds = Math.max(0.001, (Date.now() - transferStartedAt) / 1000);
    const transferredThisRun = Math.max(0, receivedBytes - initialBytes);
    const bytesPerSecond = transferredThisRun > 0 ? transferredThisRun / elapsedSeconds : 0;
    const remainingBytes = Math.max(0, expectedBytes - receivedBytes);
    const etaSeconds = bytesPerSecond > 0 ? remainingBytes / bytesPerSecond : null;
    working.progressPercent = percent;
    working.progressPhase = phase;
    if (percent === lastPercent && phase === lastPhase) return;
    lastPercent = percent;
    lastPhase = phase;
    setDownloadActivity(book, percent, phase, {
      bytesReceived: receivedBytes,
      bytesTotal: expectedBytes,
      bytesPerSecond,
      etaSeconds
    });
    if (showOverlay) {
      session.app.showAudioLoading?.('Downloading book for offline', {
        detail: phase,
        percent,
        status: 'generating'
      });
    }
  };
}

function currentVoiceLabel() {
  return document.getElementById('player-voice-name')?.textContent?.trim() || 'Current voice';
}

export function downloadCurrentBook(options = {}) {
  const book = session.app.getCurrentBook?.();
  const chapters = session.app.getChapters?.() || [];
  return downloadBookForOffline(book, chapters, options);
}

export async function prepareAndDownloadBookForOffline(book, chapters, options = {}) {
  const {
    notificationSetup = Promise.resolve(false),
    ...downloadOptions
  } = options;
  const notificationReady = Promise.resolve(notificationSetup).catch(() => false);
  const blockDownload = await startBlockOfflineDownload(book, chapters, downloadOptions);
  if (blockDownload.handled) {
    const [downloaded] = await Promise.all([blockDownload.completion, notificationReady]);
    return downloaded;
  }
  const ready = await prepareBookForOffline(book, chapters, { showReadyToast: false, autoResume: true });
  // Chapters are saved as each one is prepared, so a running preparation is
  // not a reason to wait. Errors, capacity, pauses and cancellation are.
  const entry = offlineEntryForBook(book.id);
  if (!ready && !(entry?.autoResume && ['preparing', 'preparation-waiting'].includes(offlineState(entry)))) {
    await notificationReady;
    return false;
  }
  return downloadBookForOffline(book, chapters, { ...downloadOptions, confirmForeground: false, requireIntent: true });
}

async function startBlockOfflineDownload(book, chapters, options = {}) {
  const device = await loadOfflineDevice();
  if (!device?.writerEnabled?.()) return { handled: false, completion: null };
  await certifyOfflineWorkerController({ timeoutMs: 1500 }).catch(() => offlineWorkerControllerState());
  if (!device.writerCapable?.()) return { handled: false, completion: null };
  if (!navigator.onLine || document.hidden) {
    showToast('Open Xandrio while connected to start this download', 'error');
    return { handled: true, completion: Promise.resolve(false) };
  }
  const existing = offlineEntryForBook(book.id);
  const entry = {
    ...preparationEntry(book, chapters, existing),
    revision: existing?.revision || `pending-${Date.now()}`,
    state: 'preparing',
    autoResume: true,
    storageBackend: 'idb'
  };
  // Persistence is advisory. Do not let a stuck browser prompt retain the
  // user-owned transfer for more than three seconds.
  void Promise.race([
    requestPersistentOfflineStorage(),
    new Promise(resolve => setTimeout(() => resolve(false), 3000))
  ]).catch(() => false);
  void cacheOfflineCover(book).catch(error => {
    console.warn('Offline cover could not be cached:', error);
    showToast('The cover could not be saved offline. Audio download continues.', 'error');
  });
  const completion = device.startFull(book, chapters, entry);
  if (!completion) return { handled: false, completion: null };
  return {
    handled: true,
    completion: Promise.resolve(completion).then(downloaded => {
      showToast(downloaded ? 'Book downloaded for offline' : 'Offline download paused. Tap Retry to continue.', downloaded ? undefined : 'error');
      renderOfflineState({ audit: false });
      return Boolean(downloaded);
    })
  };
}

async function requestPersistentOfflineStorage() {
  const storage = navigator.storage;
  if (!storage?.persist) return false;
  try {
    if (await storage.persisted?.()) return true;
    return Boolean(await storage.persist());
  } catch {
    // Persistence is an eviction preference, not a prerequisite. Browsers
    // that deny or fail the request must still allow a best-effort download.
    return false;
  }
}

/**
 * Exclusive ownership of the CacheStorage writer across tabs and windows.
 * Resolves to a release function, or null when another page holds it.
 */
function acquireOfflineDownloadLock() {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== 'function') return Promise.resolve(() => {});
  return new Promise((resolve, reject) => {
    locks.request(OFFLINE_DOWNLOAD_LOCK, { ifAvailable: true }, lock => {
      if (!lock) {
        resolve(null);
        return undefined;
      }
      return new Promise(release => resolve(release));
    }).catch(reject);
  });
}

/**
 * Save a title for offline use, chapter by chapter, as the server prepares it.
 *
 * Each pass reads the transfer descriptor, drops only the stored chapters
 * whose server identity changed, and stores every newly prepared chapter in
 * reading order. When preparation is still running the pass ends with the
 * title in a preparing state that keeps its verified chapters playable; the
 * preparation poll starts the next pass once more chapters are ready. The
 * title becomes Downloaded only after every playable chapter is stored and
 * verified and the scoped worker route has served one of them.
 */
export async function downloadBookForOffline(book, chapters, options = {}) {
  if (!book?.id || !Array.isArray(chapters) || chapters.length === 0) return false;
  if (!offlineDownloadsSupported()) return false;
  const blockDownload = await startBlockOfflineDownload(book, chapters, options);
  if (blockDownload.handled) return blockDownload.completion;
  if (session.downloadAbort) {
    if (options.requireIntent) return false;
    if (String(session.downloadBookId) === String(book.id)) {
      session.downloadAbort.abort();
    } else {
      showToast('Another book is already downloading', 'error');
    }
    return false;
  }
  // An automatic pass that cannot read the descriptor keeps its title
  // pollable and retries on the bounded backoff instead of every poll.
  const deferAutomaticPass = error => {
    const entry = offlineEntryForBook(book.id);
    if (!options.requireIntent || !entry || !transientTransferError(error)) return;
    scheduleTransferRetry(entry);
    try { persistWorkingEntry(book.id, entry); } catch {}
  };
  let transfer;
  try {
    transfer = await fetchTransferManifest(book.id);
  } catch (error) {
    if (!options.requireIntent) showToast('Could not check this book’s audio. Try again.', 'error');
    deferAutomaticPass(error);
    return false;
  }
  if (options.requireIntent && !offlineEntryForBook(book.id)?.autoResume) return false;
  if (session.downloadAbort) return false;
  if (transfer.chapters.length !== chapters.length) {
    const changed = offlineEntryForBook(book.id);
    if (changed && options.requireIntent) {
      try { persistWorkingEntry(book.id, { ...changed, autoResume: false, state: 'incomplete' }); } catch {}
    }
    showToast('This book changed on the server. Open it and download again.', 'error');
    return false;
  }
  // The server cannot finish without being asked when its intent is ready
  // but a chapter package is missing ('repair-needed'): every pass asks once,
  // and passes are spaced by the transfer backoff. A user asking to finish a
  // partial download also restarts preparation that is no longer running; an
  // automatic pass respects that it stopped.
  const repairNeeded = !transfer.complete && transfer.state === 'repair-needed';
  const restartStopped = !transfer.complete && !options.requireIntent &&
    ['not-requested', 'paused'].includes(transfer.state);
  if (repairNeeded || restartStopped) {
    if (repairNeeded) {
      await apiSend('POST', `/api/offline/preparation/${encodeURIComponent(book.id)}`).catch(() => null);
    } else if (!await prepareBookForOffline(book, chapters, { showReadyToast: false, autoResume: true }).catch(() => false)) {
      const entry = offlineEntryForBook(book.id);
      if (!entry?.autoResume) return false;
    }
    try {
      transfer = await fetchTransferManifest(book.id);
    } catch (error) {
      deferAutomaticPass(error);
      return false;
    }
    if (session.downloadAbort) return false;
  }
  const existing = offlineEntryForBook(book.id);
  const hasWork = transfer.chapters.some((descriptor, index) =>
    descriptor.state === 'ready' && !storedChapterMatches(existing?.chapterEntries?.[index], descriptor)
  );
  if (!transfer.complete && !hasWork) {
    // Nothing new is prepared yet. Record that and let the poll come back.
    const waiting = createWorkingEntry(book, chapters, existing, options.voiceLabel || existing?.voiceLabel || currentVoiceLabel());
    carryTransferRetry(waiting, existing);
    // A package still awaiting repair is asked again only after the backoff.
    if (transfer.state === 'repair-needed') scheduleTransferRetry(waiting);
    else clearTransferRetry(waiting);
    const dropped = dropChangedChapters(waiting, transfer);
    const prepared = preparedChapterCount(transfer);
    Object.assign(waiting, {
      variantKey: transfer.packageVariantKey || waiting.variantKey,
      packageVariantKey: transfer.packageVariantKey || existing?.packageVariantKey || '',
      preparedChapters: prepared,
      transferCheckedPrepared: prepared,
      progressPercent: Math.min(99, Math.round((prepared / Math.max(1, chapters.length)) * 100)),
      progressPhase: 'Preparing audio',
      autoResume: options.requireIntent ? existing?.autoResume === true : true,
      state: waitingStateForTransfer(transfer)
    });
    if (['not-requested', 'paused'].includes(transfer.state)) {
      waiting.autoResume = false;
      waiting.state = 'incomplete';
    }
    try {
      if (waiting.state === 'incomplete' && !hasCachedChapter(waiting)) {
        const manifest = getOfflineManifest();
        delete manifest[book.id];
        saveOfflineManifest(manifest);
      } else {
        persistWorkingEntry(book.id, waiting);
      }
    } catch {
      showToast('Could not save offline download state', 'error');
      return false;
    }
    await deleteDroppedChapters(book.id, dropped);
    if (!options.requireIntent) {
      showToast(waiting.state === 'incomplete'
        ? 'Audio preparation stopped. Tap Download to start it again.'
        : 'Audio is still preparing. Chapters save as they are ready.');
    }
    schedulePreparationPoll();
    return false;
  }
  if (options.confirmForeground !== false) {
    const packageBytes = transfer.bytesTotal || transfer.bytesPrepared;
    const packageSize = packageBytes >= 1024 * 1024 * 1024
      ? `${(packageBytes / 1024 / 1024 / 1024).toFixed(1)} GB`
      : `${Math.max(1, Math.round(packageBytes / 1024 / 1024))} MB`;
    const sizeNote = transfer.complete ? '' : ' so far, with more as chapters are prepared';
    const dataSaverNote = navigator.connection?.saveData ? ' Data Saver is on.' : '';
    const confirmed = await confirmSheet({
      title: 'Keep Xandrio visible',
      message: `This download is about ${packageSize}${sizeNote} and may use Wi-Fi or mobile data.${dataSaverNote} Do not close Xandrio, switch apps, or lock the screen until it finishes. The system may stop the transfer.`,
      confirmLabel: 'Start download',
      danger: false
    });
    if (!confirmed) return false;
    if (session.downloadAbort) {
      showToast('Another book is already downloading', 'error');
      return false;
    }
  }
  // Downloads are background activity. Callers may explicitly request the
  // legacy blocking overlay, but the normal surface is the Activity pane.
  const showOverlay = options.showOverlay === true;
  const working = createWorkingEntry(
    book,
    chapters,
    existing,
    options.voiceLabel || currentVoiceLabel()
  );
  working.variantKey = transfer.packageVariantKey || working.variantKey;
  working.packageVariantKey = transfer.packageVariantKey || existing?.packageVariantKey || '';
  working.packageBytes = transfer.bytesTotal || transfer.bytesPrepared;
  working.packageBitrateKbps = Math.max(0, Number(existing?.packageBitrateKbps) || 0);
  working.preparedChapters = preparedChapterCount(transfer);
  carryTransferRetry(working, existing);
  const droppedAtStart = dropChangedChapters(working, transfer);
  const reportProgress = downloadProgressTracker(book, chapters, working, showOverlay);
  session.downloadAbort = new AbortController();
  session.downloadBookId = book.id;
  let resolveDownloadCompletion;
  session.downloadCompletion = new Promise(resolve => { resolveDownloadCompletion = resolve; });
  const signal = session.downloadAbort.signal;
  let completed = false;
  let releaseLock = null;
  try {
    releaseLock = await acquireOfflineDownloadLock().catch(() => () => {});
    if (!releaseLock) {
      // Another Xandrio page is saving audio. It owns the transfer; this page
      // picks up its verified chapters from the shared manifest.
      return false;
    }
    await holdDownloadWakeLock();
    await requestPersistentOfflineStorage();
    session.rollingAbort?.abort();
    session.rollingAbort = null;
    session.rollingRequestKey = '';
    reportProgress(-1, 0, 'Starting download');
    // Changed chapters leave the manifest before their bytes leave the cache,
    // so no reader can see a pointer to bytes that are about to change.
    persistWorkingEntry(book.id, working);
    renderOfflineState({ audit: false });
    if (showOverlay) {
      session.app.showAudioLoading?.('Downloading book for offline', {
        detail: 'Checking storage...',
        percent: 0,
        status: 'generating'
      });
    }
    const cache = await caches.open(offlineCacheName(OFFLINE_AUDIO_CACHE));
    for (const index of droppedAtStart) {
      await cache.delete(offlineAudioRequest(book.id, index)).catch(() => {});
    }
    const estimate = await navigator.storage?.estimate?.();
    const available = estimate?.quota && estimate?.usage ? Math.max(0, estimate.quota - estimate.usage) : null;
    if (showOverlay && available != null) {
      session.app.showAudioLoading?.('Downloading book for offline', {
        detail: `${Math.round(available / 1024 / 1024)} MB storage available`,
        percent: 0,
        status: 'generating'
      });
    }

    let descriptorRefreshes = 0;
    while (true) {
      throwIfDownloadAborted(signal);
      for (let index = 0; index < chapters.length; index++) {
        if (transfer.chapters[index].state !== 'empty' && !chapters[index]?.empty) continue;
        if (working.chapterEntries[index]) working.chapterEntries[index] = null;
        await cache.delete(offlineAudioRequest(book.id, index)).catch(() => {});
        reportProgress(index, 1, `Skipping empty section ${index + 1} of ${working.chapters}`);
      }
      // A recorded chapter must still be in the cache under the same
      // identity. Header metadata answers that without reading the body;
      // anything evicted or replaced is dropped and fetched again.
      let evicted = false;
      for (const descriptor of transfer.chapters) {
        const stored = working.chapterEntries[descriptor.index];
        if (!storedChapterMatches(stored, descriptor)) continue;
        const present = await cache.match(offlineAudioRequest(book.id, descriptor.index)).catch(() => null);
        const identity = present ? contentIdentityFromHeaders(present.headers) : null;
        if (identity && canReuseChapter(stored, identity, stored.variantKey)) continue;
        working.chapterEntries[descriptor.index] = null;
        evicted = true;
      }
      if (evicted) persistWorkingEntry(book.id, working);
      const candidates = transfer.chapters
        .filter(descriptor =>
          descriptor.state === 'ready' &&
          !chapters[descriptor.index]?.empty &&
          !storedChapterMatches(working.chapterEntries[descriptor.index], descriptor)
        )
        .map(descriptor => descriptor.index);
      for (const index of working.chapterEntries.keys()) {
        if (working.chapterEntries[index]) reportProgress(index, 1, 'Downloading');
      }
      let nextCandidate = 0;
      let firstError = null;
      const worker = async () => {
        while (!firstError && nextCandidate < candidates.length) {
          const chapterIndex = candidates[nextCandidate++];
          try {
            await processFullDownloadChapter({
              book,
              descriptor: transfer.chapters[chapterIndex],
              working,
              cache,
              signal,
              reportProgress
            });
          } catch (error) {
            firstError ||= error;
          }
        }
      };
      const workerCount = Math.min(FULL_DOWNLOAD_CONCURRENCY, candidates.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (firstError?.code === 'DESCRIPTOR_CHANGED' && descriptorRefreshes < DESCRIPTOR_REFRESH_LIMIT && !signal.aborted) {
        descriptorRefreshes += 1;
      } else if (firstError) {
        throw firstError;
      } else if (transfer.complete) {
        break;
      } else if (candidates.length === 0) {
        break;
      }
      // Preparation continues on the server. Pick up chapters that became
      // ready (or changed) while this batch transferred.
      transfer = await fetchTransferManifest(book.id);
      throwIfDownloadAborted(signal);
      if (transfer.chapters.length !== chapters.length) {
        throw Object.assign(
          new Error('This book changed on the server. Open it and download again.'),
          { code: 'BOOK_CHANGED' }
        );
      }
      working.preparedChapters = preparedChapterCount(transfer);
      working.packageBytes = transfer.bytesTotal || transfer.bytesPrepared || working.packageBytes;
      const dropped = dropChangedChapters(working, transfer);
      if (dropped.length > 0) {
        persistWorkingEntry(book.id, working);
        for (const index of dropped) {
          await cache.delete(offlineAudioRequest(book.id, index)).catch(() => {});
        }
      }
    }

    if (!transfer.complete) {
      // Every prepared chapter is stored and verified; the rest are still
      // being prepared. Keep the verified chapters playable and wait.
      const prepared = preparedChapterCount(transfer);
      Object.assign(working, {
        preparedChapters: prepared,
        transferCheckedPrepared: prepared,
        progressPercent: Math.min(99, Math.round((prepared / Math.max(1, chapters.length)) * 100)),
        progressPhase: 'Preparing audio',
        state: waitingStateForTransfer(transfer),
        autoResume: true
      });
      if (['not-requested', 'paused'].includes(transfer.state)) {
        working.state = 'incomplete';
        working.autoResume = false;
      }
      if (transfer.state === 'repair-needed') scheduleTransferRetry(working);
      else clearTransferRetry(working);
      persistWorkingEntry(book.id, working);
      return false;
    }

    clearTransferRetry(working);
    reportProgress(-1, 0, 'Verifying download');
    await cacheOfflineCover(book, signal);
    if (signal.aborted) throw new Error('Download cancelled');
    if (!await verifyOfflineEntry(cache, working)) {
      throw Object.assign(new Error('Offline audio verification failed'), { code: 'VERIFICATION_FAILED' });
    }
    if (signal.aborted) throw new Error('Download cancelled');

    // The bytes are right. Now prove the route that will play them is right.
    // A failure here is not a broken download — the audio is stored and
    // verified — so nothing is discarded; the entry waits in `verifying` and
    // re-probes on the next launch or worker change.
    const probeChapter = working.chapterEntries.findIndex(Boolean);
    const routeCheck = probeChapter < 0
      ? { ok: false, swVersion: '', reason: 'no-chapters' }
      : await probeOfflinePlaybackRoute(
        book.id,
        probeChapter,
        working.chapterEntries[probeChapter]?.size
      );
    working.autoResume = false;
    working.progressPercent = 100;
    working.preparedChapters = chapters.length;
    working.downloadedAt = new Date(serverNow()).toISOString();
    working.probedSwVersion = routeCheck.swVersion || '';
    working.probedContractVersion = routeCheck.contractVersion || 0;
    working.state = routeCheck.ok ? 'ready' : 'verifying';
    working.progressPhase = routeCheck.ok ? 'Downloaded' : 'Verifying';
    persistWorkingEntry(book.id, working);
    setDownloadActivity(book, 100, working.progressPhase);
    completed = true;
    showToast(routeCheck.ok
      ? (offlineState(existing) === 'ready' ? 'Offline download repaired' : 'Book downloaded for offline')
      : 'Download saved — reopen Xandrio to finish verifying it');
  } catch (err) {
    const cancelled = err?.name === 'AbortError' || err?.message === 'Download cancelled';
    const transient = !cancelled && transientTransferError(err);
    if (transient) {
      // A network blip or a 5xx is not a failed download. Keep the verified
      // chapters, stay pollable while preparation runs, and retry on the
      // bounded backoff.
      scheduleTransferRetry(working);
      working.state = transfer?.complete ? 'incomplete' : waitingStateForTransfer(transfer);
      working.autoResume = true;
      working.progressPhase = 'Retrying soon';
    } else {
      working.state = 'incomplete';
      working.autoResume = !cancelled;
      working.progressPhase = cancelled ? 'Cancelled' : 'Interrupted';
    }
    try {
      // A title removed while its chapter was in flight stays removed.
      if (offlineEntryForBook(book.id)) persistWorkingEntry(book.id, working);
    } catch {}
    if (!(transient && options.requireIntent)) showToast(err.message || 'Offline download failed', 'error');
  } finally {
    releaseLock?.();
    resolveDownloadCompletion();
    session.downloadAbort = null;
    session.downloadBookId = '';
    session.downloadCompletion = null;
    if (session.deviceActivities.size === 0) await releaseDownloadWakeLock();
    clearDownloadActivity();
    if (showOverlay) session.app.hideAudioLoading?.();
    renderOfflineState();
    schedulePreparationPoll();
  }
  return completed;
}

async function deleteDroppedChapters(bookId, indexes) {
  if (!indexes.length || !('caches' in globalThis)) return;
  const cache = await caches.open(offlineCacheName(OFFLINE_AUDIO_CACHE)).catch(() => null);
  for (const index of indexes) {
    await cache?.delete(offlineAudioRequest(bookId, index)).catch(() => {});
  }
}

async function processFullDownloadChapter({
  book,
  descriptor,
  working,
  cache,
  signal,
  reportProgress
}) {
  throwIfDownloadAborted(signal);
  const chapterIndex = descriptor.index;
  reportProgress(chapterIndex, 0.01, 'Downloading');
  const identity = await storeVerifiedChapter({
    bookId: book.id,
    descriptor,
    cache,
    signal,
    onProgress: (fraction, transfer) => reportProgress(chapterIndex, fraction, 'Downloading', transfer)
  });
  throwIfDownloadAborted(signal);
  // The manifest records a chapter only after its stored body has verified.
  working.chapterEntries[chapterIndex] = identity;
  // Progress resets the retry backoff.
  clearTransferRetry(working);
  working.bytes = working.chapterEntries.reduce(
    (total, chapter) => total + (Number(chapter?.size) || 0),
    0
  );
  reportProgress(chapterIndex, 1, 'Downloading');
  if (!offlineEntryForBook(book.id)) throw downloadAbortError();
  persistWorkingEntry(book.id, working);
}

export async function ensureRollingOfflineWindow(book, chapters, chapterIndex, options = {}) {
  if (!options.enabled || !book?.id || !Array.isArray(chapters) || chapters.length === 0) return;
  if (!offlineDownloadsSupported() || !navigator.onLine || navigator.connection?.saveData) return;
  const existing = offlineEntryForBook(book.id);
  if (session.downloadAbort || (existing && existing.mode !== 'rolling')) return;

  const device = await loadOfflineDevice();
  if (device?.writerEnabled?.()) {
    await certifyOfflineWorkerController({ timeoutMs: 1500 }).catch(() => offlineWorkerControllerState());
    if (device.writerCapable?.()) {
      const cachedChapters = reusableChapterEntries(existing, book)
        .map((entry, index) => entry ? index : null)
        .filter(index => index !== null);
      const plan = planRollingOfflineWindow({
        currentChapter: chapterIndex,
        chapterCount: chapters.length,
        cachedChapters
      });
      const entry = {
        ...(existing || {}),
        bookId: book.id,
        title: book.title,
        chapters: chapters.length,
        chapterEntries: Array.from(
          { length: chapters.length },
          (_, index) => reusableChapterEntries(existing, book)[index] || null
        ),
        titleData: offlineTitleData(book, chapters),
        manifestVersion: OFFLINE_MANIFEST_VERSION,
        mode: 'rolling',
        state: 'partial',
        autoResume: true,
        storageBackend: 'idb',
        windowIndexes: plan.retain.slice(0, 4),
        currentChapter: chapterIndex
      };
      await device.startWindow(book, chapters, entry, plan.retain, chapterIndex);
      return;
    }
  }

  const requestKey = `${book.id}:${chapterIndex}:${chapters.length}`;
  if (requestKey === session.rollingRequestKey) return;
  session.rollingRequestKey = requestKey;
  session.rollingAbort?.abort();
  session.rollingAbort = new AbortController();
  let resolveRollingCompletion;
  const rollingCompletion = new Promise(resolve => { resolveRollingCompletion = resolve; });
  session.rollingCompletions.set(requestKey, rollingCompletion);
  const signal = session.rollingAbort.signal;
  const oldEntries = reusableChapterEntries(existing, book);
  const working = {
    bookId: book.id,
    title: book.title,
    voiceLabel: currentVoiceLabel(),
    variantKey: existing?.variantKey || '',
    chapters: chapters.length,
    chapterEntries: Array.from({ length: chapters.length }, (_, index) => oldEntries[index] || null),
    titleData: offlineTitleData(book, chapters),
    bytes: Number(existing?.bytes) || 0,
    downloadedAt: existing?.downloadedAt || null,
    manifestVersion: OFFLINE_MANIFEST_VERSION,
    mode: 'rolling',
    state: 'partial'
  };

  try {
    const cache = await caches.open(offlineCacheName(OFFLINE_AUDIO_CACHE));
    const currentStatus = await getChapterAudioStatus(book.id, chapterIndex, signal, 'active');
    const currentVariantKey = String(currentStatus.variantKey || '');
    const variantChanged = Boolean(working.variantKey && currentVariantKey && working.variantKey !== currentVariantKey);
    const staleChapters = variantChanged
      ? working.chapterEntries.map((entry, index) => entry ? index : null).filter(index => index !== null)
      : [];
    if (variantChanged) {
      working.chapterEntries.fill(null);
      working.variantKey = currentVariantKey;
    }
    const cachedChapters = working.chapterEntries
      .map((entry, index) => entry ? index : null)
      .filter(index => index !== null);
    const plan = planRollingOfflineWindow({
      currentChapter: chapterIndex,
      chapterCount: chapters.length,
      cachedChapters
    });
    for (const index of plan.prepare) {
      if (signal.aborted) return;
      if (chapters[index]?.empty) continue;
      const status = await prepareChapter(book.id, index, signal);
      const variantKey = String(status.variantKey || 'default');
      const url = status.url || `/api/audio/${encodeURIComponent(book.id)}/${index}`;
      working.chapterEntries[index] = {
        ...await downloadAndVerifyChapter(
          cache,
          offlineAudioRequest(book.id, index),
          `${API_BASE}${url}`,
          signal,
          index
        ),
        variantKey
      };
      if (!working.variantKey) working.variantKey = variantKey;
      working.bytes = working.chapterEntries.reduce((sum, entry) => sum + (Number(entry?.size) || 0), 0);
      persistWorkingEntry(book.id, working);
    }
    const retained = new Set(plan.retain);
    const staleOutsideWindow = staleChapters.filter(index => !retained.has(index));
    for (const index of [...new Set([...staleOutsideWindow, ...plan.evict])]) {
      if (signal.aborted) return;
      await cache.delete(offlineAudioRequest(book.id, index));
      working.chapterEntries[index] = null;
    }
    working.bytes = working.chapterEntries.reduce((sum, entry) => sum + (Number(entry?.size) || 0), 0);
    working.downloadedAt = new Date(serverNow()).toISOString();
    persistWorkingEntry(book.id, working);
    renderOfflineManager();
  } catch (error) {
    if (error.name !== 'AbortError' && error.message !== 'Download cancelled') {
      console.warn('Automatic offline cache failed:', error);
      throw error;
    }
  } finally {
    resolveRollingCompletion();
    session.rollingCompletions.delete(requestKey);
    if (session.rollingRequestKey === requestKey) {
      session.rollingAbort = null;
      session.rollingRequestKey = '';
    }
  }
}

function createWorkingEntry(book, chapters, existing, voiceLabel) {
  const chapterCount = chapters.length;
  const canReuseExisting = offlineState(existing) !== 'stale' && !offlineEntryLayoutStale(existing, book);
  const oldEntries = canReuseExisting && Array.isArray(existing?.chapterEntries)
    ? existing.chapterEntries
    : [];
  return {
    bookId: book.id,
    title: book.title,
    voiceLabel,
    variantKey: canReuseExisting ? (existing?.variantKey || '') : '',
    chapters: chapterCount,
    chapterEntries: Array.from({ length: chapterCount }, (_, index) => oldEntries[index] || null),
    titleData: offlineTitleData(book, chapters),
    bytes: canReuseExisting ? (Number(existing?.bytes) || 0) : 0,
    downloadedAt: existing?.downloadedAt || null,
    downloadStartedAt: new Date(serverNow()).toISOString(),
    progressPercent: 0,
    progressPhase: 'Starting',
    autoResume: true,
    manifestVersion: OFFLINE_MANIFEST_VERSION,
    mode: 'full',
    state: 'repairing'
  };
}

async function cacheOfflineCover(book, signal) {
  if (!book?.hasCover) return true;
  const request = offlineTitleRequest(book.id);
  const response = await fetchDownloadResponse(request, signal, 'Could not save this title’s cover for offline use');
  if (!String(response.headers.get('Content-Type') || '').toLowerCase().startsWith('image/')) {
    throw new Error('Could not save this title’s cover for offline use');
  }
  const cache = await caches.open(offlineCacheName(OFFLINE_TITLE_CACHE));
  await cache.put(request, response);
  if (!await cache.match(request)) throw new Error('Offline cover verification failed');
  return true;
}
