/**
 * Playing a chapter from this device: is it here, does the route serve it, and
 * what to do when it fails.
 */

import {
  backfillContentIdentity, cachedBodyMatchesDescriptor, canReuseChapter, contentIdentity
} from './offline-chapter-audio.mjs';
import { session } from './offline-session.mjs';
import {
  getOfflineManifest, matchLocalChapterCache, OFFLINE_AUDIO_CACHE, OFFLINE_BODY_VERIFICATION_VERSION,
  offlineAudioRequest, offlineCacheName, offlineEntryForBook, offlineScopeId, saveOfflineManifest
} from './offline-store.mjs';
import { isBookDownloadedForOffline, offlineEntryLayoutStale, playerLayoutBook } from './offline-titles.mjs';
import {
  BLOCK_OFFLINE_ROUTE_CONTRACT, hasCompatibleOfflineWorkerController, hasOfflineWorkerController,
  MINIMUM_OFFLINE_ROUTE_CONTRACT, offlineWorkerControllerState
} from './offline-worker.mjs';

// Markers written by the service worker on every scoped offline audio
// response. See public/sw.js — they are what makes a cache miss distinguishable
// from a transient media error.
const OFFLINE_CACHE_MARKER = 'x-xandrio-offline-cache';
const OFFLINE_SW_VERSION_MARKER = 'x-xandrio-sw';
const OFFLINE_CONTRACT_MARKER = 'x-xandrio-offline-contract';
// A chapter is only ever invalidated after this many playback failures whose
// cheap probe still says the cache is fine. Below it, we assume Safari.
const SUSPECT_FAILURES_BEFORE_HASH = 3;

export async function isChapterAvailableOffline(bookId, chapterIndex = 0) {
  if (!isBookDownloadedForOffline(bookId, chapterIndex)) return false;
  const blockEntry = offlineEntryForBook(bookId);
  if (blockEntry?.storageBackend === 'idb') {
    return Boolean(blockEntry.chapterEntries?.[chapterIndex]?.artifactId);
  }
  if (!('caches' in window)) return false;
  const scope = offlineScopeId();
  const cache = await caches.open(offlineCacheName(OFFLINE_AUDIO_CACHE, scope));
  const manifest = getOfflineManifest(scope);
  const entry = manifest[bookId];
  const request = offlineAudioRequest(bookId, chapterIndex, scope);
  let cached;
  try {
    cached = await matchLocalChapterCache(cache, request, scope);
  } catch {
    // A failed legacy copy is not evidence that the original audio is missing.
    // Keep its manifest pointer so a later migration can retry.
    return false;
  }
  if (offlineScopeId() !== scope) return false;
  const expected = entry?.chapterEntries?.[chapterIndex];
  if (cached && expected) {
    if (expected.bodyVerificationVersion === OFFLINE_BODY_VERIFICATION_VERSION) return true;
    const identity = await contentIdentity(cached, { verifyBody: true }).catch(() => null);
    if (offlineScopeId() !== scope) return false;
    if (identity && canReuseChapter(expected, identity, expected.variantKey)) {
      expected.bodyVerificationVersion = OFFLINE_BODY_VERIFICATION_VERSION;
      saveOfflineManifest(manifest, scope);
      await backfillContentIdentity(cache, request, cached.headers, identity).catch(() => {});
      return offlineScopeId() === scope;
    }
    await cache.delete(request).catch(() => {});
  }

  if (!entry || !Array.isArray(entry.chapterEntries) || !entry.chapterEntries[chapterIndex]) return false;
  entry.chapterEntries[chapterIndex] = null;
  entry.bytes = entry.chapterEntries.reduce((sum, chapter) => sum + (Number(chapter?.size) || 0), 0);
  if (entry.mode !== 'rolling') entry.state = 'incomplete';
  saveOfflineManifest(manifest, scope);
  return false;
}

// Runtime-only distrust, keyed `bookId:chapterIndex`.
//
// `failures` is the tally for this session and survives a clean probe, because
// a two-byte probe cannot prove a whole chapter is playable — a chapter that
// keeps failing while passing it has to be escalated eventually. `distrusted`
// is the routing flag and *is* cleared by a clean probe, so a one-off Safari
// error costs a single chapter load rather than the rest of the session.
// Neither is persisted; the durable manifest is written only on deterministic
// evidence.
export const suspectChapters = new Map();

function suspectKey(bookId, chapterIndex) {
  return `${bookId}:${chapterIndex}`;
}

/**
 * The one strict reading of a scoped offline probe response, shared by download
 * verification and runtime classification so the two can never drift.
 *
 * @returns {{outcome: 'hit'|'miss'|'indeterminate', swVersion: string, reason: string}}
 *   hit           — this exact worker served the chapter from cache. Proof the
 *                   route works.
 *   miss          — this exact worker states the chapter is not cached. The only
 *                   evidence strong enough to write to the manifest.
 *   indeterminate — anything else: no controller, transport failure, a worker
 *                   from another build, a malformed answer, a transient 5xx.
 *                   Proves nothing, so nothing durable may be concluded.
 */
const PROBE_TIMEOUT_MS = 5000;

function withinProbeTime(work, late) {
  let timer;
  return Promise.race([
    work,
    new Promise((resolve, reject) => { timer = setTimeout(() => late(resolve, reject), PROBE_TIMEOUT_MS); })
  ]).finally(() => clearTimeout(timer));
}

async function probeBody(response) {
  try {
    return await withinProbeTime(response.arrayBuffer().then(buffer => buffer.byteLength), resolve => resolve(-1));
  } catch {
    return -1;
  }
}

async function readOfflineProbe(bookId, chapterIndex, options = {}) {
  const probe = options.probe || (request => fetch(request, { cache: 'no-store' }));
  // Certification and classification both require the exact worker *before*
  // fetching. A worker of another build could answer with its own semantics, and
  // its answer — in either direction — is not evidence about this contract.
  const entry = offlineEntryForBook(bookId);
  const blockChapter = entry?.storageBackend === 'idb'
    ? entry.chapterEntries?.[chapterIndex]
    : null;
  const requiredContract = blockChapter ? BLOCK_OFFLINE_ROUTE_CONTRACT : MINIMUM_OFFLINE_ROUTE_CONTRACT;
  if (!hasCompatibleOfflineWorkerController()) {
    return {
      outcome: 'indeterminate',
      swVersion: '',
      reason: hasOfflineWorkerController() ? 'unexpected-controller' : 'uncontrolled'
    };
  }

  let response = null;
  try {
    response = await withinProbeTime(probe(new Request(
      blockChapter?.localUrl || offlineAudioRequest(bookId, chapterIndex),
      { headers: { Range: 'bytes=0-1' } }
    )), (_, reject) => reject(new Error('The worker did not answer')));
  } catch {
    return { outcome: 'indeterminate', swVersion: '', contractVersion: 0, reason: 'probe-failed' };
  }

  // A worker from another build may implement different cache semantics, so
  // nothing it says is evidence about this contract — in either direction.
  const swVersion = response?.headers?.get?.(OFFLINE_SW_VERSION_MARKER) || '';
  const contractVersion = Number(response?.headers?.get?.(OFFLINE_CONTRACT_MARKER)) || 0;
  if (contractVersion < requiredContract) {
    return {
      outcome: 'indeterminate',
      swVersion,
      contractVersion,
      reason: contractVersion ? 'worker-contract-too-old' : 'unversioned-worker'
    };
  }

  const marker = response.headers.get(OFFLINE_CACHE_MARKER);
  if (response.status === 504 && marker === 'miss') {
    return { outcome: 'miss', swVersion, contractVersion, reason: '' };
  }
  if (response.status !== 206 || marker !== 'hit') {
    return { outcome: 'indeterminate', swVersion, contractVersion, reason: 'unexpected-status' };
  }
  if (
    blockChapter &&
    response.headers.get('X-Xandrio-Artifact-SHA256') !== blockChapter.artifactId
  ) {
    return { outcome: 'indeterminate', swVersion, contractVersion, reason: 'artifact-mismatch' };
  }
  if (Number(response.headers.get('Content-Length')) !== 2) {
    return { outcome: 'indeterminate', swVersion, contractVersion, reason: 'bad-length' };
  }
  const range = /^bytes 0-1\/(\d+)$/.exec(response.headers.get('Content-Range') || '');
  if (!range) return { outcome: 'indeterminate', swVersion, contractVersion, reason: 'malformed-range' };
  // Headers alone do not prove that the stored bytes can be read.
  const bytes = await probeBody(response);
  if (bytes !== 2) return { outcome: 'indeterminate', swVersion, contractVersion, reason: 'no-body' };
  return { outcome: 'hit', swVersion, contractVersion, reason: '', totalBytes: Number(range[1]) };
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
export async function probeOfflinePlaybackRoute(bookId, chapterIndex, expectedSize, options = {}) {
  const result = await readOfflineProbe(bookId, chapterIndex, options);
  if (result.outcome !== 'hit') {
    return {
      ok: false,
      swVersion: result.swVersion,
      contractVersion: result.contractVersion || 0,
      reason: result.reason || result.outcome
    };
  }
  // Exact, not merely well-formed: a well-formed range over a different
  // artifact would otherwise pass.
  if (Number(result.totalBytes) !== Number(expectedSize)) {
    return {
      ok: false,
      swVersion: result.swVersion,
      contractVersion: result.contractVersion || 0,
      reason: 'range-mismatch'
    };
  }
  return {
    ok: true,
    swVersion: result.swVersion,
    contractVersion: result.contractVersion || 0,
    reason: ''
  };
}

/**
 * Presence-only local availability for the chapter-load path.
 *
 * Routing must be cheap. Full-body verification already happened at download
 * time, and re-running it here would stall the first play of every chapter by
 * however long it takes to hash tens of megabytes on a phone. Corruption that
 * slipped past download verification surfaces as a playback failure, which
 * classifyLocalChapter then diagnoses off the critical path.
 *
 * @returns {Promise<{available: boolean, url: string|null, mode: string|null}>}
 */
export async function localChapterSource(bookId, chapterIndex = 0) {
  const unavailable = { available: false, url: null, mode: null };
  if (!bookId || !Number.isInteger(chapterIndex) || chapterIndex < 0) return unavailable;
  if (suspectChapters.get(suspectKey(bookId, chapterIndex))?.distrusted) return unavailable;
  const entry = offlineEntryForBook(bookId);
  if (entry?.storageBackend !== 'idb' && !('caches' in globalThis)) return unavailable;
  // Chapter N of the download is not chapter N of the open book. Stream it;
  // the library row offers the re-download.
  if (offlineEntryLayoutStale(entry, playerLayoutBook(bookId))) {
    return { ...unavailable, reason: 'layout-changed' };
  }
  if (!isBookDownloadedForOffline(bookId, chapterIndex)) {
    return { ...unavailable, reason: 'not-downloaded' };
  }

  if (entry?.storageBackend === 'idb') {
    const chapter = entry.chapterEntries?.[chapterIndex];
    const worker = offlineWorkerControllerState();
    if (!chapter?.localUrl) return { ...unavailable, reason: 'not-downloaded' };
    if (!worker.compatible || worker.contractVersion < BLOCK_OFFLINE_ROUTE_CONTRACT) {
      return { ...unavailable, reason: 'worker-update-required', cached: true, mode: entry.mode || null };
    }
    return { available: true, url: chapter.localUrl, mode: entry.mode || null };
  }
  const scope = offlineScopeId();
  const cache = await caches.open(offlineCacheName(OFFLINE_AUDIO_CACHE, scope));
  const request = offlineAudioRequest(bookId, chapterIndex, scope);
  const cached = await matchLocalChapterCache(cache, request, scope).catch(() => null);
  if (offlineScopeId() !== scope) return unavailable;
  if (!cached) return { ...unavailable, reason: 'cache-miss' };
  // The scoped URL only means anything to the service worker. Handed to a media
  // element on an uncontrolled page it reaches the server instead, which serves
  // a different encode of the same chapter — silently streaming while claiming
  // to play locally. Without a controller there is no local playback to offer.
  if (!hasOfflineWorkerController()) {
    return { ...unavailable, reason: 'worker-update-required', cached: true, mode: entry?.mode || null };
  }
  // navigator.onLine is advisory and cannot make a network-first legacy worker
  // safe. Only a certified cache-only contract may receive the scoped URL in
  // any connectivity state.
  if (!hasCompatibleOfflineWorkerController()) {
    return { ...unavailable, reason: 'worker-update-required', cached: true, mode: entry?.mode || null };
  }
  return {
    available: true,
    url: request.url,
    mode: entry?.mode || null
  };
}

/**
 * Distrust one chapter for the rest of this session, without touching storage.
 *
 * Called the moment local playback fails. Falling back to streaming is cheap
 * and reversible; deleting a download is neither, and mobile Safari produces
 * transient media errors often enough that acting durably on one is wrong.
 */
export function markLocalChapterSuspect(bookId, chapterIndex = 0) {
  if (!bookId || !Number.isInteger(chapterIndex) || chapterIndex < 0) return;
  const key = suspectKey(bookId, chapterIndex);
  const current = suspectChapters.get(key) || { failures: 0, distrusted: false };
  suspectChapters.set(key, { failures: current.failures + 1, distrusted: true });
}

// Route locally again, but remember that this chapter has failed before.
function trustLocalChapterAgain(bookId, chapterIndex) {
  const key = suspectKey(bookId, chapterIndex);
  const current = suspectChapters.get(key);
  if (current) suspectChapters.set(key, { ...current, distrusted: false });
}

function clearLocalChapterSuspicion(bookId, chapterIndex) {
  suspectChapters.delete(suspectKey(bookId, chapterIndex));
}

/**
 * Diagnose a suspect chapter away from the playback path.
 *
 * Runs the same scoped service-worker request the media element uses, so it
 * exercises the real route rather than a proxy for it.
 *
 * @returns {Promise<'transient'|'missing'|'corrupt'|'unplayable'|'indeterminate'>}
 *   transient     — this exact worker served the chapter from cache; trust it
 *                   again on the next chapter load.
 *   missing       — this exact worker states it is not cached. The only verdict
 *                   that writes to the manifest, and even then the bytes are
 *                   kept so a repair can revalidate them cheaply.
 *   corrupt       — repeated failures plus a hash mismatch. The only verdict
 *                   that deletes cached audio.
 *   unplayable    — repeated failures but the hash matches. The bytes are the
 *                   bytes we downloaded and this device still cannot play them,
 *                   so keep everything and keep streaming for this session.
 *   indeterminate — nothing was proven. Keep everything, keep streaming.
 */
export async function classifyLocalChapter(bookId, chapterIndex = 0, options = {}) {
  const failures = suspectChapters.get(suspectKey(bookId, chapterIndex))?.failures || 0;
  const { outcome } = await readOfflineProbe(bookId, chapterIndex, options);

  // Only an explicit, current-version miss is strong enough to edit the
  // manifest. A dropped request, an old worker or a momentary 5xx says nothing
  // about whether the download is intact, and acting on one would throw away a
  // good copy over a transient condition.
  if (outcome === 'miss') {
    await invalidateLocalChapter(bookId, chapterIndex, { deleteBytes: false });
    return 'missing';
  }
  if (outcome !== 'hit') return 'indeterminate';

  // The cheap probe reads two bytes, so it cannot prove a whole chapter is
  // sound. Only once a chapter has repeatedly failed despite passing it do we
  // pay for the full hash — and only then may bytes be deleted.
  if (failures >= SUSPECT_FAILURES_BEFORE_HASH) {
    const intact = await localChapterBodyMatchesManifest(bookId, chapterIndex);
    if (!intact) {
      await invalidateLocalChapter(bookId, chapterIndex, { deleteBytes: true });
      return 'corrupt';
    }
    // A matching hash proves the file is the one we downloaded. It does not
    // prove this device can decode it, and three failures are evidence it
    // cannot. Keep the download — it may play elsewhere, or after an OS update
    // — but stop routing this chapter locally for the rest of the session.
    return 'unplayable';
  }

  trustLocalChapterAgain(bookId, chapterIndex);
  return 'transient';
}

async function localChapterBodyMatchesManifest(bookId, chapterIndex) {
  const entry = offlineEntryForBook(bookId);
  const expected = entry?.chapterEntries?.[chapterIndex];
  if (!expected) return false;
  if (entry?.storageBackend === 'idb') {
    return Boolean(await session.device?.verifyArtifact(expected).catch(() => false));
  }
  try {
    const cache = await caches.open(offlineCacheName(OFFLINE_AUDIO_CACHE));
    const cached = await cache.match(offlineAudioRequest(bookId, chapterIndex));
    if (!cached) return false;
    if (Array.isArray(expected.blockHashes) && expected.blockSize > 0) {
      // Block-hashed chapters are checked as a stream, one block at a time.
      return await cachedBodyMatchesDescriptor(cached, { ...expected, state: 'ready' });
    }
    const identity = await contentIdentity(cached, { verifyBody: true });
    return canReuseChapter(expected, identity, expected.variantKey);
  } catch {
    return false;
  }
}

/**
 * Durably drop one chapter from the manifest. Bytes are retained unless they
 * are known bad, so a later repair can revalidate them instead of re-fetching.
 */
export async function invalidateLocalChapter(bookId, chapterIndex, { deleteBytes = false } = {}) {
  clearLocalChapterSuspicion(bookId, chapterIndex);
  const manifest = getOfflineManifest();
  const entry = manifest[bookId];
  if (entry?.storageBackend === 'idb') {
    await session.device?.invalidateChapter(bookId, chapterIndex, { deleteBytes });
    return;
  }
  if (deleteBytes && 'caches' in globalThis) {
    const cache = await caches.open(offlineCacheName(OFFLINE_AUDIO_CACHE));
    await cache.delete(offlineAudioRequest(bookId, chapterIndex)).catch(() => {});
  }
  if (!entry || !Array.isArray(entry.chapterEntries)) return;
  if (!entry.chapterEntries[chapterIndex]) return;
  entry.chapterEntries[chapterIndex] = null;
  entry.bytes = entry.chapterEntries.reduce((sum, chapter) => sum + (Number(chapter?.size) || 0), 0);
  if (entry.mode !== 'rolling') entry.state = 'incomplete';
  saveOfflineManifest(manifest);
}

export function offlinePlaybackUrl(bookId, chapterIndex) {
  const entry = offlineEntryForBook(bookId);
  const localUrl = entry?.storageBackend === 'idb'
    ? entry.chapterEntries?.[chapterIndex]?.localUrl
    : '';
  if (localUrl) return localUrl;
  return offlineAudioRequest(bookId, chapterIndex).url;
}
