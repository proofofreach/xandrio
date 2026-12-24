/**
 * The record of what is downloaded on this device, per account: the manifest in
 * localStorage, the block-storage snapshot laid over it, and the names under
 * which chapter audio and covers are cached.
 */

import { API_BASE, canClaimLegacyOfflineStorage, getOfflineStorageScopeId } from '../api.js';
import { readJSON, writeJSON } from '../util/storage.js';
import { session } from './offline-session.mjs';

export const OFFLINE_AUDIO_CACHE = 'xandrio-offline-audio';
export const OFFLINE_TITLE_CACHE = 'xandrio-offline-titles';
const OFFLINE_BOOKS_KEY = 'xandrio_offline_books';
export const OFFLINE_LEGACY_CACHE_OWNER_KEY = 'xandrio_offline_legacy_cache_owner';
export const OFFLINE_SCOPE_PARAM = 'xandrio-offline-scope';
export const OFFLINE_BODY_VERIFICATION_VERSION = 1;
export const OFFLINE_MANIFEST_VERSION = 3;
export const legacyCacheMigrations = new Map();
export let offlineDeviceSnapshot = {};
export let offlineDeviceSnapshotScope = '';

export function publishDeviceSnapshot(snapshot, scope) {
  offlineDeviceSnapshot = snapshot && typeof snapshot === 'object' ? snapshot : {};
  offlineDeviceSnapshotScope = String(scope || '');
  if (typeof document?.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') {
    document.dispatchEvent(new CustomEvent('xandrio:offlinechange'));
  }
}

export function offlineDownloadsSupported() {
  return typeof window !== 'undefined' &&
    globalThis.document?.documentElement?.dataset?.pwaStorageAllowed !== 'false' &&
    'caches' in window &&
    typeof window.caches?.open === 'function';
}

export function offlineScopeId() {
  return String(getOfflineStorageScopeId() || 'default');
}

function offlineManifestKey(scopeId = offlineScopeId()) {
  return `${OFFLINE_BOOKS_KEY}:${scopeId}`;
}

export function offlineCacheName(baseName, scopeId = offlineScopeId()) {
  return `${baseName}:${scopeId}`;
}

export function readLegacyOfflineManifest(scopeId = offlineScopeId()) {
  const key = offlineManifestKey(scopeId);
  const scoped = readJSON(key, null);
  if (scoped && typeof scoped === 'object') return scoped;
  if (!canClaimLegacyOfflineStorage()) return {};

  // One-time migration from the pre-account manifest. Authentication is
  // resolved before library boot, so ownership is assigned to the currently
  // authenticated (or last authenticated offline) account only.
  const legacy = readJSON(OFFLINE_BOOKS_KEY, null);
  const migrated = legacy && typeof legacy === 'object' ? legacy : {};
  if (writeJSON(key, migrated)) {
    if (Object.keys(migrated).length > 0) {
      localStorage.setItem(OFFLINE_LEGACY_CACHE_OWNER_KEY, scopeId);
    }
    localStorage.removeItem(OFFLINE_BOOKS_KEY);
  }
  return migrated;
}

export function getOfflineManifest(scopeId = offlineScopeId()) {
  const legacy = readLegacyOfflineManifest(scopeId);
  if (offlineDeviceSnapshotScope !== String(scopeId)) return legacy;
  // Imported CacheStorage references are migration input, not IndexedDB
  // authority. Keep reading their live localStorage records while the legacy
  // writer is active; only block-backed titles overlay that projection.
  const blockTitles = Object.fromEntries(Object.entries(offlineDeviceSnapshot).filter(
    ([, entry]) => entry?.storageBackend === 'idb'
  ));
  return { ...legacy, ...blockTitles };
}

export function saveOfflineManifest(manifest, scopeId = offlineScopeId()) {
  const legacyProjection = Object.fromEntries(Object.entries(manifest || {}).filter(
    ([, entry]) => entry?.storageBackend !== 'idb'
  ));
  if (!writeJSON(offlineManifestKey(scopeId), legacyProjection)) {
    throw Object.assign(new Error('Could not save offline download state'), { code: 'STORAGE_FULL' });
  }
  if (typeof document?.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') {
    document.dispatchEvent(new CustomEvent('xandrio:offlinechange'));
    document.dispatchEvent(new CustomEvent('xandrio:preparationactivity', {
      detail: { preparations: offlinePreparationActivities(manifest) }
    }));
  }
}

function offlinePreparationActivities(manifest = getOfflineManifest()) {
  return Object.values(manifest)
    .filter(entry =>
      entry?.mode === 'full' &&
      ['preparing', 'preparation-waiting'].includes(offlineState(entry))
    )
    .map(entry => ({
      id: String(entry.bookId),
      title: entry.title || entry.titleData?.book?.title || 'Untitled',
      author: entry.titleData?.book?.author || 'Unknown Author',
      hasCover: Boolean(entry.titleData?.book?.hasCover),
      percent: Math.max(0, Math.min(99, Math.round(Number(entry.progressPercent) || 0))),
      readyChapters: Math.max(0, Number(entry.preparedChapters) || 0),
      totalChapters: Math.max(0, Number(entry.chapters) || 0),
      narrationSecondsLeft: entry.narrationSecondsLeft ?? null
    }));
}

export function offlineEntryForBook(bookId) {
  return getOfflineManifest()[bookId] || null;
}

export function validTitleData(entry) {
  const data = entry?.titleData;
  return Boolean(
    data?.book?.id &&
    String(data.book.id) === String(entry.bookId) &&
    Array.isArray(data.chapters) &&
    data.chapters.length === Number(entry.chapters)
  );
}

export function hasCachedChapter(entry) {
  return Array.isArray(entry?.chapterEntries) && entry.chapterEntries.some(Boolean);
}

function scopedOfflineRequest(route, scopeId = offlineScopeId()) {
  const url = new URL(`${API_BASE}${route}`);
  url.searchParams.set(OFFLINE_SCOPE_PARAM, scopeId);
  return new Request(url);
}

export function offlineAudioRequest(bookId, chapterIndex, scopeId = offlineScopeId()) {
  return scopedOfflineRequest(
    `/api/audio/${encodeURIComponent(bookId)}/${chapterIndex}`,
    scopeId
  );
}

export function offlineTitleRequest(bookId, scopeId = offlineScopeId()) {
  return scopedOfflineRequest(`/api/cover/${encodeURIComponent(bookId)}`, scopeId);
}

function scopedCopyOfLegacyRequest(request, scopeId) {
  const url = new URL(request.url);
  url.searchParams.set(OFFLINE_SCOPE_PARAM, scopeId);
  return new Request(url, {
    method: request.method,
    headers: request.headers
  });
}

export async function matchLocalChapterCache(cache, request, scopeId) {
  const cached = await cache.match(request);
  if (cached) return cached;
  if (localStorage.getItem(OFFLINE_LEGACY_CACHE_OWNER_KEY) !== scopeId) {
    // Bulk migration may have finished since the first lookup.
    return cache.match(request);
  }

  // First Play must not wait for unrelated books or covers. Copy only the
  // requested chapter; the background pass retains ownership of bulk cleanup.
  // Keep the original until the scoped copy is confirmed, including on failure.
  const url = new URL(request.url);
  url.searchParams.delete(OFFLINE_SCOPE_PARAM);
  const legacyRequest = new Request(url);
  const legacy = await caches.open(OFFLINE_AUDIO_CACHE);
  const response = await legacy.match(legacyRequest);
  if (response && offlineScopeId() === scopeId &&
      localStorage.getItem(OFFLINE_LEGACY_CACHE_OWNER_KEY) === scopeId) {
    await cache.put(request, response);
    if (await cache.match(request)) await legacy.delete(legacyRequest);
  }
  // The background migration can have moved this chapter while we looked for
  // its legacy response. Recheck the destination before reporting a cache miss.
  return cache.match(request);
}

export async function migrateLegacyCache(baseName, scopeId, manifest) {
  const legacy = await caches.open(baseName);
  if (typeof legacy.keys !== 'function') return;
  const target = await caches.open(offlineCacheName(baseName, scopeId));
  for (const request of await legacy.keys()) {
    const url = new URL(request.url);
    if (url.searchParams.has(OFFLINE_SCOPE_PARAM)) continue;
    const match = url.pathname.match(/^\/api\/(?:audio|cover)\/([^/]+)/);
    const bookId = match ? decodeURIComponent(match[1]) : '';
    if (!bookId || !manifest[bookId]) continue;
    const response = await legacy.match(request);
    if (!response) continue;
    const scopedRequest = scopedCopyOfLegacyRequest(request, scopeId);
    await target.put(scopedRequest, response);
    if (await target.match(scopedRequest)) await legacy.delete(request);
  }
}

export function migrateLegacyOfflineCaches() {
  if (!('caches' in window)) return Promise.resolve(false);
  const scope = offlineScopeId();
  if (localStorage.getItem(OFFLINE_LEGACY_CACHE_OWNER_KEY) !== scope) {
    return Promise.resolve(false);
  }
  if (legacyCacheMigrations.has(scope)) return legacyCacheMigrations.get(scope);
  const migration = (async () => {
    const manifest = getOfflineManifest();
    await migrateLegacyCache(OFFLINE_AUDIO_CACHE, scope, manifest);
    await migrateLegacyCache(OFFLINE_TITLE_CACHE, scope, manifest);
    if (offlineScopeId() === scope) {
      localStorage.removeItem(OFFLINE_LEGACY_CACHE_OWNER_KEY);
    }
    return true;
  })().finally(() => legacyCacheMigrations.delete(scope));
  legacyCacheMigrations.set(scope, migration);
  return migration;
}

function endingKey(bookId) {
  return `xandrio_offline_ended:${offlineScopeId()}:${bookId}`;
}

/** Which cancel or removal of this title came last, in any window. */
export function lastEnding(bookId) {
  return localStorage.getItem(endingKey(bookId)) || '';
}

/** Ends everything begun for this title so far, also in other windows. */
export function endEarlierWork(bookId) {
  try {
    localStorage.setItem(endingKey(bookId), `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  } catch {
    // Too full to say so: this window still knows, by its intents.
  }
}

/** Marks this account's current wish for one title; see session.intents. */
export function downloadIntent(bookId) {
  const key = `${offlineScopeId()}:${bookId}`;
  return `${key}:${session.accountChanges}:${session.intents.get(key) || 0}:${lastEnding(bookId)}`;
}

export function changeDownloadIntent(bookId) {
  const key = `${offlineScopeId()}:${bookId}`;
  session.intents.set(key, (session.intents.get(key) || 0) + 1);
  session.storageStops.delete(key);
  return downloadIntent(bookId);
}

/** May work begun for this wish still start, or write what it found? */
export function intentHolds(bookId, intent) {
  return session.leavingScope !== offlineScopeId() && intent === downloadIntent(bookId) &&
    session.settling.get(storageStopKey(bookId)) !== intent;
}

export function storageStopKey(bookId) {
  return `${offlineScopeId()}:${bookId}`;
}

export const TITLE_WAIT_MS = 2 * 60_000;

/**
 * Runs `work` while no other page saves or deletes this title's audio. Asked
 * for in turn, across tabs. When the turn does not come in time, `work` learns
 * that the title is not its own and must leave the audio alone.
 */
export async function withTitleAudio(bookId, work, { signal, waitMs = TITLE_WAIT_MS } = {}) {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== 'function') return work(true);
  const waiting = new AbortController();
  const stop = () => waiting.abort();
  const timer = Number.isFinite(waitMs) ? setTimeout(stop, waitMs) : null;
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop, { once: true });
  const settle = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  };
  let started = false;
  const run = owned => {
    started = true;
    settle();
    return work(owned);
  };
  try {
    return await locks.request(`xandrio-offline-title:${storageStopKey(bookId)}`, { signal: waiting.signal }, () => run(true));
  } catch (error) {
    if (started) throw error;
    // Not waiting any longer, or a browser that refuses locks altogether.
    return run(!waiting.signal.aborted);
  } finally {
    settle();
  }
}

export function persistWorkingEntry(bookId, entry) {
  const manifest = getOfflineManifest();
  manifest[bookId] = entry;
  saveOfflineManifest(manifest);
}

export function setOfflineEntryState(bookId, state) {
  const manifest = getOfflineManifest();
  if (!manifest[bookId] || manifest[bookId].storageBackend === 'idb' || manifest[bookId].state === state) return;
  manifest[bookId] = { ...manifest[bookId], state };
  saveOfflineManifest(manifest);
}

export function offlineState(entry) {
  if (entry?.manifestVersion !== OFFLINE_MANIFEST_VERSION || !Array.isArray(entry?.chapterEntries)) return 'incomplete';
  if (entry.mode === 'rolling') return 'partial';
  if (
    entry.state === 'preparing' ||
    entry.state === 'prepared' ||
    entry.state === 'preparation-error' ||
    entry.state === 'preparation-waiting' ||
    entry.state === 'preparation-capacity' ||
    entry.state === 'preparation-paused'
  ) return entry.state;
  if (!validTitleData(entry)) return 'incomplete';
  if (
    entry.state === 'repairing' ||
    entry.state === 'stale' ||
    entry.state === 'incomplete' ||
    // Stored and byte-verified, but the scoped worker route has not yet been
    // proven to serve it. Playable-but-unconfirmed, never "Downloaded".
    entry.state === 'verifying'
  ) return entry.state;
  return entry.state === 'ready' ? 'ready' : 'incomplete';
}
