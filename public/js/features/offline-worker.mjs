/**
 * The two engines behind offline audio: the service worker that serves it, and
 * the block-storage coordinator that writes it.
 */

import { serverNow, syncHeaders } from '../api.js';
import { session } from './offline-session.mjs';
import {
  migrateLegacyCache, migrateLegacyOfflineCaches, OFFLINE_LEGACY_CACHE_OWNER_KEY, OFFLINE_TITLE_CACHE,
  offlineDeviceSnapshot, offlineScopeId, publishDeviceSnapshot, readLegacyOfflineManifest
} from './offline-store.mjs';
import { holdDownloadWakeLock, releaseDownloadWakeLock } from './offline-wake-lock.mjs';

/**
 * The worker build shipped with this shell. Exact identity is the synchronous
 * fast path during boot; compatible older/newer workers prove route semantics
 * with OFFLINE_ROUTE_CONTRACT_VERSION instead of tying downloads to a build id.
 * This value MUST equal CACHE_VERSION in public/sw.js.
 */
export const EXPECTED_OFFLINE_SW_VERSION = 'xandrio-v284';
export const MINIMUM_OFFLINE_ROUTE_CONTRACT = 1;
export const BLOCK_OFFLINE_ROUTE_CONTRACT = 2;
let certifiedOfflineController = null;
let certifiedOfflineContract = 0;
let certifiedOfflineVersion = '';
let offlineDeviceLoading = null;

export async function loadOfflineDevice() {
  if (session.device) return session.device;
  if (offlineDeviceLoading) return offlineDeviceLoading;
  if (!globalThis.indexedDB) return null;
  offlineDeviceLoading = import('./offline-device.mjs').then(({ createOfflineDeviceCoordinator }) => {
    session.device = createOfflineDeviceCoordinator({
      getScope: offlineScopeId,
      // Download stamps are compared with server deletion times.
      stampNow: serverNow,
      getRequestHeaders: syncHeaders,
      getWorkerState: offlineWorkerControllerState,
      onSnapshot: publishDeviceSnapshot,
      onActivity: activity => {
        if (typeof document?.dispatchEvent !== 'function' || typeof globalThis.CustomEvent !== 'function') return;
        const bookId = String(activity?.bookId || '');
        if (bookId && ['complete', 'paused', 'removed', 'error'].includes(activity?.state)) {
          session.deviceActivities.delete(bookId);
        } else if (bookId) {
          const savedBook = offlineDeviceSnapshot[bookId]?.titleData?.book || {};
          const title = offlineDeviceSnapshot[bookId]?.title || savedBook.title || 'Untitled';
          session.deviceActivities.set(bookId, {
            id: bookId,
            title,
            author: savedBook.author || 'Unknown Author',
            hasCover: Boolean(savedBook.hasCover),
            percent: Number(activity.progressPercent) || 0,
            phase: activity.state === 'downloading' ? 'Downloading' : 'Preparing audio',
            bytesReceived: Number(activity.verifiedBytes) || 0,
            bytesTotal: Number(activity.size) || 0
          });
        }
        document.dispatchEvent(new CustomEvent('xandrio:downloadactivity', {
          detail: { downloads: [...session.deviceActivities.values()] }
        }));
        if (session.deviceActivities.size > 0) {
          // Wake-lock permission is advisory and can hang behind a browser
          // prompt. Start it best-effort without retaining the transfer owner.
          void Promise.race([
            holdDownloadWakeLock(),
            new Promise(resolve => setTimeout(() => resolve(false), 3000))
          ]).catch(() => false);
        } else if (!session.downloadAbort) {
          void releaseDownloadWakeLock();
        }
      }
    });
    return session.device;
  }).catch(error => {
    console.warn(`Block offline storage is unavailable: ${error?.message || error}`);
    return null;
  }).finally(() => { offlineDeviceLoading = null; });
  return offlineDeviceLoading;
}

export function offlineWorkerControllerState() {
  const controller = globalThis.navigator?.serviceWorker?.controller || null;
  return {
    controlled: Boolean(controller),
    scriptURL: controller?.scriptURL || '',
    contractVersion: controller === certifiedOfflineController ? certifiedOfflineContract : 0,
    workerVersion: controller === certifiedOfflineController ? certifiedOfflineVersion : '',
    compatible: hasCompatibleOfflineWorkerController()
  };
}

export function hasCompatibleOfflineWorkerController() {
  const controller = globalThis.navigator?.serviceWorker?.controller || null;
  if (!controller) return false;
  if (controller === certifiedOfflineController && certifiedOfflineContract >= MINIMUM_OFFLINE_ROUTE_CONTRACT) {
    return true;
  }
  // The exact worker shipped with this app is trusted synchronously. This keeps
  // chapter selection free of a MessageChannel round trip; boot certification
  // covers compatible workers from other builds.
  try {
    return new URL(controller.scriptURL, globalThis.location?.origin || 'https://localhost')
      .searchParams.get('v') === EXPECTED_OFFLINE_SW_VERSION;
  } catch {
    return false;
  }
}

export async function certifyOfflineWorkerController(options = {}) {
  const controller = options.controller || globalThis.navigator?.serviceWorker?.controller || null;
  if (!controller?.postMessage || typeof MessageChannel === 'undefined') {
    return offlineWorkerControllerState();
  }
  const timeoutMs = Math.max(50, Number(options.timeoutMs) || 1500);
  const channel = new MessageChannel();
  const result = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    channel.port1.onmessage = event => {
      clearTimeout(timer);
      resolve(event.data || null);
    };
    try {
      controller.postMessage({ type: 'XANDRIO_OFFLINE_CONTRACT_QUERY' }, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
  const contractVersion = Number(result?.contractVersion) || 0;
  if (contractVersion >= MINIMUM_OFFLINE_ROUTE_CONTRACT) {
    certifiedOfflineController = controller;
    certifiedOfflineContract = contractVersion;
    certifiedOfflineVersion = String(result?.workerVersion || '');
    session.device?.wake?.({ workerCertified: true });
  }
  return offlineWorkerControllerState();
}

// The latest storage preparation per scope. Deletion reconciliation waits
// for it: block-backed downloads are invisible until the device snapshot is
// hydrated, and a deletion decided without them would be lost.
export const offlineStoragePreparations = new Map();
// Scopes whose device snapshot could not be read. Their block-backed titles
// cannot play either, so deletion sync does not wait for them.
export const deviceHydrationFailures = new Set();

export function prepareOfflineStorage(options = {}) {
  const scope = offlineScopeId();
  const preparation = prepareOfflineStorageForScope(scope, options);
  offlineStoragePreparations.set(scope, preparation);
  return preparation;
}

async function prepareOfflineStorageForScope(scope, { waitForAudio = false } = {}) {
  const manifest = readLegacyOfflineManifest(scope);
  if (
    'caches' in window &&
    localStorage.getItem(OFFLINE_LEGACY_CACHE_OWNER_KEY) === scope
  ) {
    await migrateLegacyCache(OFFLINE_TITLE_CACHE, scope, manifest).catch(error => {
      console.warn('Offline cover migration failed:', error);
    });
  }
  // Audio can be large. Keep the first render responsive; playback migrates
  // only its requested chapter if that chapter is still in the legacy cache.
  const audioMigration = migrateLegacyOfflineCaches().catch(error => {
    console.warn('Offline cache migration failed:', error);
  });
  if (waitForAudio) await audioMigration;
  // Hydration completes before the library reads the synchronous facade. New
  // block-backed entries live in IndexedDB; localStorage remains a projection
  // for legacy CacheStorage downloads only.
  await certifyOfflineWorkerController({ timeoutMs: 1500 }).catch(() => offlineWorkerControllerState());
  const device = await loadOfflineDevice();
  deviceHydrationFailures.delete(scope);
  await device?.hydrate(scope, manifest).catch(error => {
    deviceHydrationFailures.add(scope);
    console.warn('Offline title snapshot could not be loaded:', error);
  });
}

/**
 * Prove the exact scoped service-worker route can serve a downloaded chapter.
 *
 * Byte-exact storage was already verified against the server hash; what this
 * adds is that the route the media element actually uses answers correctly.
 * Deliberately not an audio-element probe: on iOS that costs a media element,
 * interacts with activation rules, and cannot be run per chapter — a two-byte
 * Range request through the same URL is deterministic and nearly free.
 *
 * @returns {Promise<{ok: boolean, swVersion: string, reason: string}>}
 */
export function hasOfflineWorkerController() {
  return Boolean(globalThis.navigator?.serviceWorker?.controller);
}

/**
 * The script URL this shell registers. Versioning forces the browser to install
 * this build; compatibility is still decided by the explicit route contract.
 */
export const OFFLINE_WORKER_SCRIPT_URL = `/sw.js?v=${EXPECTED_OFFLINE_SW_VERSION}`;
