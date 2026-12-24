/**
 * Keeping the record honest: audits, server deletions, removal, and the
 * downloads list in Settings.
 */

import { telemetryMark } from '../admin-telemetry.mjs';
import { apiSend } from '../api.js';
import { removePlaybackCheckpoint } from '../playback-checkpoints.mjs';
import { showUndoToast } from '../ui/toast.js';
import { escapeHTML, relativeTime } from '../util/format.js';
import {
  backfillContentIdentity, canReuseChapter, contentIdentity, getChapterAudioStatus
} from './offline-chapter-audio.mjs';
import { probeOfflinePlaybackRoute } from './offline-playback.mjs';
import { schedulePreparationPoll } from './offline-preparation.mjs';
import { session } from './offline-session.mjs';
import {
  changeDownloadIntent, getOfflineManifest, hasCachedChapter, OFFLINE_AUDIO_CACHE, OFFLINE_BODY_VERIFICATION_VERSION,
  OFFLINE_MANIFEST_VERSION, OFFLINE_TITLE_CACHE, offlineAudioRequest, offlineCacheName,
  offlineDeviceSnapshotScope, offlineEntryForBook, offlineScopeId, offlineState, offlineTitleRequest,
  saveOfflineManifest, setOfflineEntryState, validTitleData
} from './offline-store.mjs';
import {
  getOfflineLibraryBooks, isHydratableOfflineEntry, offlineEntryLayoutStale, offlineStateLabel,
  offlineTitleData
} from './offline-titles.mjs';
import {
  deviceHydrationFailures, hasCompatibleOfflineWorkerController, MINIMUM_OFFLINE_ROUTE_CONTRACT,
  offlineStoragePreparations
} from './offline-worker.mjs';
import { removePendingPositionsForBook } from './pending-positions.mjs';

const OFFLINE_DELETION_CURSOR_KEY = 'xandrio_offline_deletion_cursor';
let manifestAudit = null;
// True only while an audit reads stored audio, not while one waits to start.
export let manifestAuditRunning = false;
// A full audit reads stored chapter bodies. Starting it while the page boots
// competes with the library, covers and the restored player for memory and the
// main thread, so it waits until the launch has settled.
const MANIFEST_AUDIT_SETTLE_MS = 20000;
const deletionReconciliations = new Map();

function offlineDeletionCursorKey(scopeId = offlineScopeId()) {
  return `${OFFLINE_DELETION_CURSOR_KEY}:${scopeId}`;
}

export async function getVerifiedOfflineLibraryBooks() {
  if (!('caches' in window)) return [];
  await auditOfflineManifest({ presenceOnly: true });
  return getOfflineLibraryBooks();
}

/**
 * Re-probe every download left in `verifying`, promoting the ones that now pass.
 *
 * A download reaches `verifying` when its bytes are sound but the route could
 * not be confirmed — an uncontrolled page on first install, or a worker from a
 * different build. Both resolve themselves, so this runs at startup and on
 * `controllerchange` rather than asking the user to do anything.
 */
export async function reprobeVerifyingDownloads() {
  if (!('caches' in globalThis) || !hasCompatibleOfflineWorkerController()) return false;
  const manifest = getOfflineManifest();
  let changed = false;
  for (const [bookId, entry] of Object.entries(manifest)) {
    if (entry?.storageBackend === 'idb') continue;
    if (!Array.isArray(entry?.chapterEntries)) continue;
    // Two populations need checking: entries still waiting for certification,
    // and entries certified before this contract existed or against an earlier
    // worker build. The latter are currently claiming Downloaded on the strength
    // of a check that no longer means what it meant.
    const uncertified = entry.state === 'verifying';
    const probedContractVersion = Number(entry.probedContractVersion);
    const staleCertificate = entry.state === 'ready'
      && (
        !Number.isFinite(probedContractVersion)
        || probedContractVersion < MINIMUM_OFFLINE_ROUTE_CONTRACT
      );
    if (!uncertified && !staleCertificate) continue;

    const chapterIndex = entry.chapterEntries.findIndex(Boolean);
    if (chapterIndex < 0) continue;
    // One chapter answers for the route, not for the book: every other one
    // must still be here as well.
    if (uncertified && !await verifyOfflineEntry(await caches.open(offlineCacheName(OFFLINE_AUDIO_CACHE)), entry)) {
      const current = getOfflineManifest();
      if (current[bookId]?.state !== 'verifying') continue;
      current[bookId] = { ...current[bookId], state: 'incomplete', progressPhase: 'Interrupted' };
      saveOfflineManifest(current);
      changed = true;
      continue;
    }
    const check = await probeOfflinePlaybackRoute(
      bookId,
      chapterIndex,
      entry.chapterEntries[chapterIndex]?.size
    ).catch(() => ({ ok: false, swVersion: '' }));

    const latest = getOfflineManifest();
    // Do not fight a download or repair that started after this pass began.
    if (latest[bookId]?.state !== entry.state) continue;
    if (entry.chapterEntries.some((chapter, index) => chapter && !latest[bookId].chapterEntries?.[index])) continue;

    if (check.ok) {
      latest[bookId] = {
        ...latest[bookId],
        state: 'ready',
        progressPhase: 'Downloaded',
        probedSwVersion: check.swVersion,
        probedContractVersion: check.contractVersion
      };
    } else if (staleCertificate) {
      // Bytes are intact and stay intact — but an unconfirmed route cannot keep
      // claiming Downloaded. It returns to verifying and is retried later.
      latest[bookId] = {
        ...latest[bookId],
        state: 'verifying',
        progressPhase: 'Verifying'
      };
    } else {
      // Still uncertified: leave it exactly as it is and try again next time.
      continue;
    }
    saveOfflineManifest(latest);
    changed = true;
  }
  if (changed) renderOfflineState({ audit: false });
  return changed;
}

export function renderOfflineState({ audit = true } = {}) {
  migrateCurrentOfflineEntry();
  void auditCurrentOfflineVariant();
  renderOfflineManager();
  if (audit) void scheduleOfflineManifestAudit();
}

// The deletion feed's revision is a counter on the server. A reply below this
// device's cursor means the feed was reset (a restored or replaced data
// directory); an `epoch` that differs from the stored one says the same even
// when the new counter has already passed the cursor. Either way the whole
// feed is read again from 0.
function offlineDeletionEpochKey(scopeId = offlineScopeId()) {
  return `${OFFLINE_DELETION_CURSOR_KEY}:epoch:${scopeId}`;
}

// Was this download made of the book the tombstone deleted? Both stamps on
// the first path are server times: the import time in the download's title
// snapshot and the deletion time. A download of a later re-import is kept.
// Snapshots without an import time fall back to the download's own stamps,
// which are written with serverNow().
function downloadPredatesDeletion(entry, tombstone) {
  const deletedAt = Date.parse(tombstone?.deletedAt);
  if (!Number.isFinite(deletedAt)) return true;
  const importedAt = Date.parse(entry?.titleData?.book?.addedAt);
  if (Number.isFinite(importedAt)) return importedAt <= deletedAt;
  const localChoiceAt = Math.max(
    Date.parse(entry.downloadedAt) || 0,
    entry.mode === 'full' ? (Date.parse(entry.downloadStartedAt) || 0) : 0
  );
  return localChoiceAt <= deletedAt;
}

export function reconcileDeletedOfflineBooks() {
  if (!navigator.onLine) return Promise.resolve(false);
  const scope = offlineScopeId();
  if (deletionReconciliations.has(scope)) return deletionReconciliations.get(scope);
  const reconciliation = (async () => {
    await offlineStoragePreparations.get(scope)?.catch(() => {});
    if (offlineScopeId() !== scope) return false;
    // Without the device snapshot, block-backed downloads look absent. Leave
    // the cursor where it is so the next pass decides them.
    if (session.device && offlineDeviceSnapshotScope !== scope && !deviceHydrationFailures.has(scope)) return false;
    const cursorKey = offlineDeletionCursorKey(scope);
    const epochKey = offlineDeletionEpochKey(scope);
    const rawCursor = Number(localStorage.getItem(cursorKey));
    const storedCursor = Number.isSafeInteger(rawCursor) && rawCursor >= 0 ? rawCursor : 0;
    const storedEpoch = localStorage.getItem(epochKey) || '';
    let cursor = storedCursor;
    let result = await apiSend('GET', `/api/offline/deletions?since=${cursor}`);
    if (offlineScopeId() !== scope) return false;
    let revision = Number(result?.revision);
    const epoch = typeof result?.epoch === 'string' ? result.epoch : '';
    const feedReset = cursor > 0 && Number.isSafeInteger(revision) && (
      revision < cursor || Boolean(epoch && storedEpoch && epoch !== storedEpoch)
    );
    if (feedReset) {
      cursor = 0;
      result = await apiSend('GET', '/api/offline/deletions?since=0');
      if (offlineScopeId() !== scope) return false;
      revision = Number(result?.revision);
    }
    if (!Number.isSafeInteger(revision) || revision < cursor || !Array.isArray(result?.deletions)) {
      return false;
    }

    let changed = false;
    for (const tombstone of result.deletions) {
      const id = String(tombstone?.bookId || '');
      const entry = id ? offlineEntryForBook(id) : null;
      if (!entry) continue;
      // A title downloaded from a later import of the same id is a newer
      // choice and must not be removed by an older tombstone.
      if (!downloadPredatesDeletion(entry, tombstone)) continue;
      await removeOfflineBook(id, {
        removePlaybackState: true,
        render: false
      });
      changed = true;
    }
    if (offlineScopeId() !== scope) return changed;
    localStorage.setItem(cursorKey, String(revision));
    const nextEpoch = typeof result?.epoch === 'string' ? result.epoch : '';
    if (nextEpoch) localStorage.setItem(epochKey, nextEpoch);
    if (changed) renderOfflineState();
    return changed;
  })().catch(error => {
    console.warn('Offline deletion reconciliation failed:', error);
    return false;
  }).finally(() => {
    deletionReconciliations.delete(scope);
  });
  deletionReconciliations.set(scope, reconciliation);
  return reconciliation;
}

function migrateCurrentOfflineEntry() {
  const book = session.app.getCurrentBook?.();
  const chapters = session.app.getChapters?.() || [];
  if (!book?.id || chapters.length === 0) return false;
  const manifest = getOfflineManifest();
  const entry = manifest[book.id];
  if (entry?.storageBackend === 'idb') return false;
  if (
    entry?.manifestVersion !== 2 ||
    entry?.mode !== 'full' ||
    entry?.state !== 'ready' ||
    !Array.isArray(entry.chapterEntries) ||
    entry.chapterEntries.length !== chapters.length ||
    offlineEntryLayoutStale(entry, book)
  ) {
    return false;
  }
  manifest[book.id] = {
    ...entry,
    manifestVersion: OFFLINE_MANIFEST_VERSION,
    titleData: offlineTitleData(book, chapters)
  };
  saveOfflineManifest(manifest);
  return true;
}

async function auditCurrentOfflineVariant() {
  const book = session.app.getCurrentBook?.();
  if (!book?.id) return;
  const entry = offlineEntryForBook(book.id);
  if (entry?.storageBackend === 'idb') return;
  // A running progressive download checks every chapter against the server
  // descriptor itself and replaces only the chapters that changed.
  if (entry?.autoResume === true) return;
  const sampleChapterIndex = entry?.chapterEntries?.findIndex(Boolean) ?? -1;
  if (
    !isHydratableOfflineEntry(entry) ||
    !entry.variantKey ||
    sampleChapterIndex < 0
  ) return;
  try {
    const status = /:offline-mp3-v\d+:br48k$/.test(entry.variantKey)
      ? await apiSend(
          'GET',
          `/api/offline/preparation/${encodeURIComponent(book.id)}`
        )
      : await getChapterAudioStatus(book.id, sampleChapterIndex, undefined, 'active');
    const currentVariantKey = String(status.packageVariantKey || status.variantKey || '');
    if (!currentVariantKey || !entry.variantKey || currentVariantKey === entry.variantKey) return;
    const latest = offlineEntryForBook(book.id);
    if (latest?.state === entry.state && latest?.variantKey === entry.variantKey) {
      setOfflineEntryState(book.id, 'stale');
    }
  } catch {}
}

export async function verifyOfflineEntry(cache, entry, scopeId = offlineScopeId(), { onChapterVerified = null, audit } = {}) {
  if (offlineState(entry) === 'incomplete' || !Array.isArray(entry?.chapterEntries)) return false;
  if (entry.mode === 'full' && !validTitleData(entry)) return false;
  if (entry.chapterEntries.length !== Number(entry.chapters)) return false;
  for (let i = 0; i < entry.chapterEntries.length; i++) {
    const expected = entry.chapterEntries[i];
    if (entry.titleData?.chapters?.[i]?.empty && !expected) continue;
    if (!expected?.variantKey || !expected.contentHash || !Number.isFinite(expected.size) || expected.size <= 0) return false;
    const request = offlineAudioRequest(entry.bookId, i, scopeId);
    const needsBody = expected.bodyVerificationVersion !== OFFLINE_BODY_VERIFICATION_VERSION;
    audit?.check();
    if (!needsBody && audit?.urls?.has(request.url)) continue;
    const response = await cache.match(request);
    audit?.check();
    if (!response) return false;
    const identity = await contentIdentity(response, { verifyBody: needsBody });
    audit?.check();
    if (!canReuseChapter(expected, identity, expected.variantKey)) return false;
    expected.bodyVerificationVersion = OFFLINE_BODY_VERIFICATION_VERSION;
    await backfillContentIdentity(cache, request, response.headers, identity).catch(() => {});
    // Record each verified chapter as it passes. A page killed halfway through
    // a book then resumes where it stopped instead of re-reading every chapter
    // on every launch.
    if (needsBody) {
      try { onChapterVerified?.(i); } catch {}
    }
  }
  return true;
}

async function verifyOfflineEntryPresence(cache, entry, scopeId, urls) {
  if (offlineState(entry) !== 'ready' || !Array.isArray(entry?.chapterEntries)) return false;
  if (entry.mode !== 'full' || !validTitleData(entry)) return false;
  if (entry.chapterEntries.length !== Number(entry.chapters)) return false;
  for (let i = 0; i < entry.chapterEntries.length; i++) {
    if (entry.titleData?.chapters?.[i]?.empty && !entry.chapterEntries[i]) continue;
    const request = offlineAudioRequest(entry.bookId, i, scopeId);
    if (!entry.chapterEntries[i] || (!urls?.has(request.url) && !await cache.match(request))) {
      return false;
    }
  }
  return true;
}

async function pruneUnavailableChapterEntries(
  cache,
  bookId,
  scopeId,
  { presenceOnly = false, audit } = {}
) {
  // A running transfer owns its title's cache entries and checks them itself.
  // An audit that read the manifest before the transfer replaced a chapter
  // would otherwise delete the freshly verified bytes.
  const transferring = () => String(session.downloadBookId) === String(bookId);
  if (transferring()) return false;
  const manifest = getOfflineManifest(scopeId);
  const entry = manifest[bookId];
  if (!entry || !Array.isArray(entry.chapterEntries)) return false;
  let changed = false;
  for (let index = 0; index < entry.chapterEntries.length; index++) {
    const expected = entry.chapterEntries[index];
    if (!expected) continue;
    const request = offlineAudioRequest(bookId, index, scopeId);
    audit?.check();
    if ((presenceOnly || expected.bodyVerificationVersion === OFFLINE_BODY_VERIFICATION_VERSION)
      && audit?.urls?.has(request.url)) continue;
    const response = await cache.match(request);
    audit?.check();
    const identity = response && !presenceOnly
      ? await contentIdentity(response, {
          verifyBody: expected.bodyVerificationVersion !== OFFLINE_BODY_VERIFICATION_VERSION
        })
      : null;
    audit?.check();
    if (transferring()) return false;
    if (response && (presenceOnly || canReuseChapter(expected, identity, expected.variantKey))) {
      if (!presenceOnly && expected.bodyVerificationVersion !== OFFLINE_BODY_VERIFICATION_VERSION) {
        expected.bodyVerificationVersion = OFFLINE_BODY_VERIFICATION_VERSION;
        await backfillContentIdentity(cache, request, response.headers, identity).catch(() => {});
        changed = true;
      }
      continue;
    }
    await cache.delete(request).catch(() => {});
    entry.chapterEntries[index] = null;
    changed = true;
  }
  if (!changed) return false;
  entry.bytes = entry.chapterEntries.reduce(
    (sum, chapter) => sum + (Number(chapter?.size) || 0),
    0
  );
  if (entry.mode === 'full' && ['ready', 'verifying'].includes(entry.state)) entry.state = 'incomplete';
  // The lost chapter is new work, though the server has nothing new.
  delete entry.transferCheckedRevision;
  delete entry.transferCheckedPrepared;
  saveOfflineManifest(manifest, scopeId);
  schedulePreparationPoll();
  return true;
}

// A restored player can start streaming before the first play event. Treat
// the entire open book as busy, including buffering and background playback.
function deferManifestAudit() {
  return document.hidden || Boolean(session.app.getCurrentBook?.());
}

export function scheduleOfflineManifestAudit() {
  if (manifestAudit) return manifestAudit;
  const sincePageStart = globalThis.performance?.now?.() ?? MANIFEST_AUDIT_SETTLE_MS;
  const wait = Math.max(0, MANIFEST_AUDIT_SETTLE_MS - sincePageStart);
  const settled = wait > 0 ? new Promise(resolve => setTimeout(resolve, wait)) : Promise.resolve();
  manifestAudit = settled
    .then(async () => {
      if (deferManifestAudit()) return false;
      manifestAuditRunning = true;
      const startedAt = globalThis.performance?.now?.() ?? Date.now();
      telemetryMark('offline:audit-start', { urgent: true });
      try {
        return await auditOfflineManifest({ scheduled: true });
      } finally {
        manifestAuditRunning = false;
        telemetryMark('offline:audit-end', {
          ms: Math.round((globalThis.performance?.now?.() ?? Date.now()) - startedAt),
          urgent: true
        });
      }
    })
    .catch(() => {})
    .finally(() => { manifestAudit = null; });
  return manifestAudit;
}

function persistChapterBodyVerification(scopeId, bookId, downloadedAt, index) {
  const manifest = getOfflineManifest(scopeId);
  const latest = manifest[bookId];
  const chapter = latest?.chapterEntries?.[index];
  if (!chapter || latest.downloadedAt !== downloadedAt) return;
  if (chapter.bodyVerificationVersion === OFFLINE_BODY_VERIFICATION_VERSION) return;
  latest.chapterEntries[index] = { ...chapter, bodyVerificationVersion: OFFLINE_BODY_VERIFICATION_VERSION };
  saveOfflineManifest(manifest, scopeId);
  telemetryMark('offline:verified', { book: String(bookId), ch: index, urgent: true });
}

// Cache storage can evict entries independently of localStorage. Audit ready
// manifests on render, but never download from the audit path.
export async function auditOfflineManifest({ presenceOnly = false, scheduled = false } = {}) {
  if (!('caches' in window)) return false;
  const scope = offlineScopeId();
  const entries = Object.values(getOfflineManifest(scope))
    .filter(entry =>
      entry?.storageBackend !== 'idb' && (entry?.mode === 'rolling' ||
      (isHydratableOfflineEntry(entry) && hasCachedChapter(entry))
    ));
  if (entries.length === 0) return false;
  const cache = await caches.open(offlineCacheName(OFFLINE_AUDIO_CACHE, scope));
  // Cache.match can materialize multi-megabyte responses in WebKit. For an
  // eviction check, inventory request keys once. Recheck misses against the
  // live cache before removing anything. Explicit integrity checks still
  // read each chapter, as do upgrades for chapters never verified.
  const audit = {
    urls: null,
    check() {
      // Throw out of the scheduled pass. Returning false from verification
      // would mark the interrupted download as damaged.
      if (scheduled && (deferManifestAudit() || offlineScopeId() !== scope)) {
        throw new DOMException('Offline audit interrupted', 'AbortError');
      }
    }
  };
  audit.check();
  if ((scheduled || presenceOnly) && typeof cache.keys === 'function') {
    audit.urls = new Set((await cache.keys()).map(request => request.url));
  }
  let changed = false;
  for (const entry of entries) {
    audit.check();
    if (entry.mode === 'rolling' || offlineState(entry) !== 'ready') {
      changed = await pruneUnavailableChapterEntries(
        cache,
        entry.bookId,
        scope,
        { presenceOnly, audit }
      ) || changed;
      continue;
    }
    // Empty-chapter slots are null and have no body to verify. Counting them
    // kept the upgrade pending forever, so every launch re-ran the audit over
    // every chapter of every downloaded book.
    const needsBodyVerificationUpgrade = entry.chapterEntries.some(
      chapter => chapter && chapter.bodyVerificationVersion !== OFFLINE_BODY_VERIFICATION_VERSION
    );
    if (!presenceOnly && needsBodyVerificationUpgrade) {
      telemetryMark('offline:verify-book', {
        book: String(entry.bookId),
        chapters: entry.chapterEntries.length,
        pending: entry.chapterEntries.filter(chapter => chapter && chapter.bodyVerificationVersion !== OFFLINE_BODY_VERIFICATION_VERSION).length,
        mb: Math.round((Number(entry.bytes) || 0) / 1048576),
        urgent: true
      });
    }
    const valid = presenceOnly
      ? await verifyOfflineEntryPresence(cache, entry, scope, audit.urls)
      : await verifyOfflineEntry(cache, entry, scope, {
          audit,
          onChapterVerified: index => persistChapterBodyVerification(scope, entry.bookId, entry.downloadedAt, index)
        });
    audit.check();
    if (valid) {
      if (!presenceOnly && needsBodyVerificationUpgrade) {
        const latestManifest = getOfflineManifest(scope);
        const latest = latestManifest[entry.bookId];
        if (latest?.state === 'ready' && latest.downloadedAt === entry.downloadedAt) {
          latestManifest[entry.bookId] = {
            ...latest,
            chapterEntries: latest.chapterEntries.map((chapter, index) => (
              chapter && entry.chapterEntries[index]?.bodyVerificationVersion === OFFLINE_BODY_VERIFICATION_VERSION
                ? {
                    ...chapter,
                    bodyVerificationVersion: OFFLINE_BODY_VERIFICATION_VERSION
                  }
                : chapter
            ))
          };
          saveOfflineManifest(latestManifest, scope);
          changed = true;
        }
      }
      continue;
    }
    const latestManifest = getOfflineManifest(scope);
    const latest = latestManifest[entry.bookId];
    // Do not overwrite a repair that began after this audit captured the
    // manifest. That repair owns the state transition now.
    if (latest?.state === 'ready' && latest.downloadedAt === entry.downloadedAt) {
      latestManifest[entry.bookId] = { ...latest, state: 'incomplete' };
      saveOfflineManifest(latestManifest, scope);
      changed = true;
      changed = await pruneUnavailableChapterEntries(
        cache,
        entry.bookId,
        scope,
        { presenceOnly, audit }
      ) || changed;
    }
  }
  if (changed) {
    if (offlineScopeId() === scope) renderOfflineManager();
  }
  return changed;
}

export function renderOfflineManager() {
  const list = document.getElementById('offline-books-list');
  if (!list) return;
  const entries = Object.values(getOfflineManifest());
  if (entries.length === 0) {
    list.innerHTML = '<p class="settings-hint">No books downloaded on this device.</p>';
    return;
  }
  list.innerHTML = entries.map(entry => `
    <div class="offline-book-row" data-offline-book-id="${escapeHTML(entry.bookId)}">
      <div class="offline-book-copy">
        <strong>${escapeHTML(entry.title || 'Untitled')}</strong>
        <span>${escapeHTML([offlineStateLabel(entry), entry.bytes ? `${Math.round(entry.bytes / 1024 / 1024)} MB` : '', entry.downloadedAt ? relativeTime(entry.downloadedAt) : ''].filter(Boolean).join(' · '))}</span>
      </div>
      <button type="button" class="btn-ghost btn-ghost-danger btn-sm" data-offline-delete="${escapeHTML(entry.bookId)}">Delete</button>
    </div>
  `).join('');
}

export function handleOfflineManagerClick(e) {
  const btn = e.target.closest('[data-offline-delete]');
  if (!btn) return;
  deleteOfflineBook(btn.dataset.offlineDelete, btn.closest('.offline-book-row'));
}

function deleteOfflineBook(bookId, rowEl) {
  if (!offlineEntryForBook(bookId)) return;
  // Optimistic UI removal only — the manifest entry and cached audio stay
  // until the commit fires, so Undo restores the row by re-rendering.
  const list = document.getElementById('offline-books-list');
  if (rowEl) {
    rowEl.remove();
    if (list && !list.querySelector('.offline-book-row')) {
      list.innerHTML = '<p class="settings-hint">No books downloaded on this device.</p>';
    }
  } else {
    renderOfflineManager();
  }

  showUndoToast('Offline download deleted', {
    onUndo: () => renderOfflineState(),
    onCommit: async () => {
      await removeOfflineBook(bookId);
    }
  });
}

function requestBelongsToBook(request, route, bookId) {
  try {
    const url = new URL(typeof request === 'string' ? request : request.url);
    const match = url.pathname.match(new RegExp(`^${route}/([^/]+)(?:/\\d+)?$`));
    return Boolean(match) && decodeURIComponent(match[1]) === String(bookId);
  } catch {
    return false;
  }
}

async function deleteMatchingCacheEntries(cacheName, route, bookId, fallbackCount = 0) {
  const cache = await caches.open(offlineCacheName(cacheName));
  let removed = 0;
  if (typeof cache.keys === 'function') {
    const keys = await cache.keys();
    for (const request of keys) {
      if (!requestBelongsToBook(request, route, bookId)) continue;
      if (await cache.delete(request)) removed++;
    }
    return removed;
  }
  for (let index = 0; index < fallbackCount; index++) {
    const request = route === '/api/cover'
      ? offlineTitleRequest(bookId)
      : offlineAudioRequest(bookId, index);
    if (await cache.delete(request)) removed++;
  }
  return removed;
}

export async function removeOfflineBook(bookId, options = {}) {
  const id = String(bookId || '');
  if (!id) return { removed: false, audioEntries: 0, titleEntries: 0 };
  changeDownloadIntent(id);
  const scope = offlineScopeId();
  const downloadCompletion = session.downloadBookId === id ? session.downloadCompletion : null;
  if (downloadCompletion) session.downloadAbort?.abort();
  const rollingWaits = [...session.rollingCompletions.entries()]
    .filter(([key]) => key.startsWith(`${id}:`))
    .map(([, completion]) => completion);
  if (rollingWaits.length > 0) session.rollingAbort?.abort();
  await Promise.all([downloadCompletion, ...rollingWaits].filter(Boolean));
  if (offlineScopeId() !== scope) return { removed: false, audioEntries: 0, titleEntries: 0 };

  const entry = offlineEntryForBook(id);
  if (entry?.storageBackend === 'idb') {
    const removed = await session.device?.remove(id, offlineScopeId());
    const titleEntries = await deleteMatchingCacheEntries(OFFLINE_TITLE_CACHE, '/api/cover', id);
    if (options.removePlaybackState) {
      localStorage.removeItem(`xandrio_book_meta:${id}`);
      removePlaybackCheckpoint(offlineScopeId(), id);
      removePendingPositionsForBook(id);
    }
    if (options.render !== false) renderOfflineState();
    return { removed: Boolean(removed), audioEntries: 0, titleEntries };
  }
  const audioEntries = await deleteMatchingCacheEntries(
    OFFLINE_AUDIO_CACHE,
    '/api/audio',
    id,
    Number(entry?.chapters) || 0
  );
  const titleEntries = await deleteMatchingCacheEntries(OFFLINE_TITLE_CACHE, '/api/cover', id);

  const manifest = getOfflineManifest(scope);
  const removed = Boolean(manifest[id]);
  delete manifest[id];
  saveOfflineManifest(manifest, scope);
  if (options.removePlaybackState) {
    localStorage.removeItem(`xandrio_book_meta:${id}`);
    removePlaybackCheckpoint(offlineScopeId(), id);
    removePendingPositionsForBook(id);
  }
  if (options.render !== false) renderOfflineState();
  return { removed, audioEntries, titleEntries };
}
