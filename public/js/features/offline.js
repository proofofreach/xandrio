/**
 * Offline listening. This file starts it and is what the rest of the app
 * imports; the work is in the modules beside it.
 */

import { showToast } from '../ui/toast.js';
import { retireStalledTransfers } from './offline-deadline.mjs';
import { isLocalOfflineMedia } from './offline-media.mjs';
import { suspectChapters } from './offline-playback.mjs';
import {
  cancelOfflinePreparation, refreshOfflinePreparations,
  resumeInterruptedOfflineDownloads, schedulePreparationPoll
} from './offline-preparation.mjs';
import { session } from './offline-session.mjs';
import {
  legacyCacheMigrations, migrateLegacyOfflineCaches, readLegacyOfflineManifest
} from './offline-store.mjs';
import {
  handleOfflineManagerClick, manifestAuditRunning, reconcileDeletedOfflineBooks, renderOfflineState,
  reprobeVerifyingDownloads, scheduleOfflineManifestAudit
} from './offline-upkeep.mjs';
import {
  certifyOfflineWorkerController, loadOfflineDevice, offlineWorkerControllerState,
  prepareOfflineStorage
} from './offline-worker.mjs';
import {
  flushPendingPositions, pendingPositionFlushControllers, pendingPositionFlushes
} from './pending-positions.mjs';

export {
  OFFLINE_AUDIO_CACHE, OFFLINE_TITLE_CACHE, offlineDownloadsSupported, getOfflineManifest,
  offlineEntryForBook, changeDownloadIntent, intentHolds
} from './offline-store.mjs';
export {
  prepareNetworkChapterUrl
} from './offline-chapter-audio.mjs';
export {
  shouldUseOfflineBookFallback, noteServerBookLayout, noteServerBookLayouts, hasOfflineBookData,
  getOfflineBookData, getOfflineLibraryBooks, offlineStatusForBook, isBookDownloadedForOffline
} from './offline-titles.mjs';
export {
  EXPECTED_OFFLINE_SW_VERSION, MINIMUM_OFFLINE_ROUTE_CONTRACT, offlineWorkerControllerState,
  hasCompatibleOfflineWorkerController, certifyOfflineWorkerController, prepareOfflineStorage,
  hasOfflineWorkerController, OFFLINE_WORKER_SCRIPT_URL
} from './offline-worker.mjs';
export {
  isChapterAvailableOffline, localChapterSource, markLocalChapterSuspect, classifyLocalChapter,
  invalidateLocalChapter, offlinePlaybackUrl
} from './offline-playback.mjs';
export {
  nextPreparationPollDelay, transferRetryDelayMs, prepareBookForOffline,
  enableOfflineReadyNotifications, refreshOfflinePreparation, refreshOfflinePreparations,
  cancelOfflineDownload, cancelOfflinePreparation, resumeInterruptedOfflineDownloads
} from './offline-preparation.mjs';
export {
  downloadCurrentBook, prepareAndDownloadBookForOffline, downloadBookForOffline,
  ensureRollingOfflineWindow
} from './offline-download.mjs';
export {
  getVerifiedOfflineLibraryBooks, reprobeVerifyingDownloads, renderOfflineState,
  reconcileDeletedOfflineBooks, verifyOfflineEntry, auditOfflineManifest, removeOfflineBook
} from './offline-upkeep.mjs';
export {
  queuePendingPosition, flushPendingPositions
} from './pending-positions.mjs';

// True while this page downloads, verifies or migrates offline audio: the work
// that holds whole chapters in memory. Read by the page-exit monitor.
export function offlineWorkInProgress() {
  return Boolean(
    session.downloadCompletion || manifestAuditRunning ||
    session.rollingCompletions.size > 0 || legacyCacheMigrations.size > 0
  );
}

export function initOffline(options = {}) {
  session.app = options;
  // Distrust is session state, and this is the session boundary. A chapter that
  // failed to play last time is given another chance now — the download is
  // verified, and the usual causes (memory pressure, a backgrounded tab) do not
  // survive a relaunch.
  suspectChapters.clear();
  document.getElementById('offline-books-list')?.addEventListener('click', handleOfflineManagerClick);
  document.addEventListener('xandrio:deploymentchange', refreshOfflineAvailability);
  document.removeEventListener('xandrio:cancelofflinedownload', handleOfflineDownloadCancel);
  document.addEventListener('xandrio:cancelofflinedownload', handleOfflineDownloadCancel);
  window.addEventListener('online', flushPendingPositions);
  window.addEventListener('online', reconcileDeletedOfflineBooks);
  window.addEventListener('online', refreshOfflinePreparations);
  window.addEventListener('online', resumeInterruptedOfflineDownloads);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) retireStalledTransfers();
    void resumeInterruptedOfflineDownloads();
  });
  // Playing keeps a page behind the lock screen alive, so saving may go on.
  document.addEventListener('playing', () => schedulePreparationPoll(), true);
  window.addEventListener('online', updateOfflineBanner);
  window.addEventListener('offline', updateOfflineBanner);
  window.addEventListener('resize', updateOfflineBanner);
  window.addEventListener('xandrio:authscopechange', event => {
    const fromScope = String(event?.detail?.fromScope || 'default');
    const toScope = String(event?.detail?.toScope || 'default');
    session.leavingScope = fromScope;
    session.accountChanges += 1;
    const legacyWaits = [
      session.downloadCompletion,
      ...session.rollingCompletions.values(),
      pendingPositionFlushes.get(fromScope)
    ].filter(Boolean);
    session.downloadAbort?.abort();
    session.rollingAbort?.abort();
    pendingPositionFlushControllers.get(fromScope)?.abort();
    // transitionScope aborts writers synchronously before its first await.
    const transition = session.device
      ? session.device.transitionScope(fromScope, toScope, readLegacyOfflineManifest(toScope))
      : loadOfflineDevice().then(device => device?.transitionScope(
          fromScope,
          toScope,
          readLegacyOfflineManifest(toScope)
        ));
    // Cancelled legacy writers may reject, but a failed durable scope fence
    // must stop setCurrentUser from exposing the incoming account.
    event?.detail?.waitUntil?.(Promise.all([transition, Promise.allSettled(legacyWaits)]).catch(error => {
      // The account stays after all, and may download again.
      if (session.leavingScope === fromScope) session.leavingScope = null;
      throw error;
    }));
  });
  document.addEventListener('play', event => {
    if (globalThis.HTMLMediaElement && event.target instanceof HTMLMediaElement) {
      session.device?.setPlaybackActive(!isLocalOfflineMedia(event.target));
    }
  }, true);
  document.addEventListener('pause', event => {
    if (globalThis.HTMLMediaElement && event.target instanceof HTMLMediaElement) {
      if (!isLocalOfflineMedia(event.target)) session.device?.setPlaybackActive(false);
    }
  }, true);
  // A download can finish while the page is uncontrolled (first install) or
  // while an older worker is still in charge. Both resolve on their own, so
  // re-check at startup and whenever the controlling worker changes rather than
  // leaving the user with a book stuck in "Verifying".
  navigator.serviceWorker?.addEventListener?.('message', event => {
    if (event?.data?.type !== 'XANDRIO_OFFLINE_AUDIO_READY') return;
    void refreshOfflinePreparations().catch(() => {});
  });
  navigator.serviceWorker?.addEventListener?.(
    'controllerchange',
    () => {
      void certifyOfflineWorkerController()
        .catch(() => offlineWorkerControllerState())
        .then(() => reprobeVerifyingDownloads())
        .catch(() => {});
    }
  );
  renderOfflineState({ audit: false });
  void reprobeVerifyingDownloads().catch(() => {});
  // Again once cache migration has finished: entries moved into the scoped
  // audio cache are only probeable at their final location, so a pass that ran
  // before migration cannot certify them.
  void migrateLegacyOfflineCaches()
    .catch(() => false)
    .then(() => reprobeVerifyingDownloads())
    .catch(() => {});
  void prepareOfflineStorage({ waitForAudio: true })
    .then(() => resumeInterruptedOfflineDownloads())
    .finally(() => scheduleOfflineManifestAudit());
  void refreshOfflinePreparations();
  updateOfflineBanner();
  flushPendingPositions();
  void reconcileDeletedOfflineBooks();
}

async function handleOfflineDownloadCancel(event) {
  const bookId = String(event?.detail?.bookId || '');
  if (!bookId) return;
  try {
    await cancelOfflinePreparation(bookId);
  } catch {
    showToast('Could not remove offline setup', 'error');
  }
}

function refreshOfflineAvailability() {
  renderOfflineState({ audit: false });
  if (
    typeof document?.dispatchEvent === 'function' &&
    typeof globalThis.CustomEvent === 'function'
  ) {
    document.dispatchEvent(new CustomEvent('xandrio:offlinechange'));
  }
}

function updateOfflineBanner() {
  const banner = document.getElementById('offline-banner');
  if (!banner) return;
  banner.hidden = navigator.onLine;
  const rootStyle = document.documentElement?.style;
  if (!rootStyle) return;
  if (banner.hidden) {
    rootStyle.removeProperty('--offline-banner-offset');
    return;
  }
  rootStyle.setProperty('--offline-banner-offset', `${Math.ceil(banner.getBoundingClientRect().height)}px`);
}
