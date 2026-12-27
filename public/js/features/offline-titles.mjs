/**
 * What a downloaded title means to the rest of the app: which chapter layout it
 * holds, whether it can be opened without the server, and what to call it.
 */

import { readJSON, writeJSON } from '../util/storage.js';
import { deviceState } from '../util/library-status.mjs';
import { session } from './offline-session.mjs';
import {
  getOfflineManifest, hasCachedChapter, offlineDownloadsSupported, offlineEntryForBook, offlineScopeId,
  offlineState, offlineTitleRequest, storageStopKey, validTitleData
} from './offline-store.mjs';

// The chapter layout the server last reported for each book, per account.
const OFFLINE_LAYOUTS_KEY = 'xandrio_offline_layouts';

export function shouldUseOfflineBookFallback(error, online = navigator.onLine) {
  if (!online) return true;
  const status = Number(error?.status);
  return !Number.isFinite(status) || status >= 500;
}

/** Where the listener is: { chapterIndex (null when unknown), timestamp, speed }. */
function listeningPlace(bookId, chapterCount = Infinity) {
  const place = session.app?.getListeningPlace?.(bookId);
  const speed = Number(place?.speed) > 0 ? Number(place.speed) : 1;
  const index = place?.chapterIndex;
  return Number.isInteger(index) && index >= 0 && index < chapterCount
    ? { chapterIndex: index, timestamp: Math.max(0, Number(place.timestamp) || 0), speed }
    : { chapterIndex: null, timestamp: 0, speed };
}

/** The chapter to prepare and save first. */
export function listeningChapter(bookId, entry = null) {
  return listeningPlace(bookId).chapterIndex ?? Math.max(0, Number(entry?.startChapter) || 0);
}

const OFFLINE_BITRATE_KBPS = 48;

/**
 * How far the listener can go without a connection, from their place to the
 * first chapter that is not on this device, at their speed.
 */
function offlineCoverage(entry) {
  const place = listeningPlace(entry.bookId, entry.chapterEntries.length);
  const start = place.chapterIndex ?? 0;
  const bytesPerSecond = (Number(entry.packageBitrateKbps) || OFFLINE_BITRATE_KBPS) * 125;
  const chapters = entry.titleData?.chapters || [];
  let seconds = 0;
  let index = start;
  let first = true;
  for (; index < entry.chapterEntries.length; index += 1) {
    if (chapters[index]?.empty) continue;
    const saved = entry.chapterEntries[index];
    if (!saved) break;
    const length = Number(saved.size) / bytesPerSecond;
    seconds += index === start ? Math.max(0, length - place.timestamp) : length;
    first = false;
  }
  const savedToEnd = index >= entry.chapterEntries.length;
  return {
    offlineSeconds: seconds / place.speed,
    currentSaved: !first || savedToEnd,
    savedToEnd
  };
}

function offlineChapterSnapshot(chapter, index) {
  const text = String(chapter?.text || '');
  return {
    index: Number.isInteger(chapter?.index) ? chapter.index : index,
    title: chapter?.title || `Chapter ${index + 1}`,
    fromToc: chapter?.fromToc,
    titleSource: chapter?.titleSource,
    tocTitleSource: chapter?.tocTitleSource,
    rawTitle: chapter?.rawTitle || chapter?.title || '',
    type: chapter?.type || 'chapter',
    empty: Boolean(chapter?.empty),
    estimatedDuration: Number(chapter?.estimatedDuration) || 0,
    // The start-chapter heuristic only needs to distinguish substantial
    // narrative content. Keeping a short prefix avoids duplicating the book
    // text into localStorage while preserving that behavior offline.
    // Recorded tracks have no text field. Adding an empty one would mark
    // every track silent in the shared chapter playability check.
    ...(chapter?.text == null ? {} : { text: text.slice(0, 256) }),
    textTruncated: Boolean(chapter?.textTruncated || text.length > 256),
    ...(Number.isFinite(chapter?.textLength) ? { textLength: chapter.textLength } : {}),
    ...(Number.isFinite(chapter?.normalizedTextLength) ? { normalizedTextLength: chapter.normalizedTextLength } : {})
  };
}

export function offlineTitleData(book, chapters) {
  return {
    book: structuredClone(book),
    chapters: chapters.map(offlineChapterSnapshot)
  };
}

// Downloaded audio is addressed by chapter index, so it is only correct for
// the chapter layout it was downloaded under. A rebuild, a re-segmentation or
// a same-key text remap changes what an index names without touching the
// download. `titleData.book` is the snapshot taken when the chapters were
// fetched, and every writer that refreshes it either keeps the same layout or
// drops the chapters it carried (reusableChapterEntries). The server's
// `chapterLayoutKey` is `<structureKey>~<text cut>`; a record without the text
// part (an older snapshot, or a book whose text identity is not recorded yet)
// is compared by structure key alone.
function chapterLayout(book) {
  const structureKey = String(book?.chapterStructureKey || '');
  const layoutKey = String(book?.chapterLayoutKey || '');
  return {
    structureKey,
    textCut: structureKey && layoutKey.startsWith(`${structureKey}~`) ? layoutKey.slice(structureKey.length + 1) : ''
  };
}

function chapterLayoutsDiffer(held, current) {
  if (!held.structureKey || !current.structureKey) return false;
  if (held.structureKey !== current.structureKey) return true;
  return Boolean(held.textCut && current.textCut && held.textCut !== current.textCut);
}

function offlineLayoutsKey(scopeId = offlineScopeId()) {
  return `${OFFLINE_LAYOUTS_KEY}:${scopeId}`;
}

// Library rows ask once per download, so the parsed map is kept per scope.
// Another tab's later note is seen after a reload; playback itself compares
// against the open book, not this map.
let knownLayouts = { key: '', value: {} };

function knownServerLayouts(scopeId = offlineScopeId()) {
  const key = offlineLayoutsKey(scopeId);
  if (knownLayouts.key !== key) {
    const stored = readJSON(key, {});
    knownLayouts = { key, value: stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {} };
  }
  return knownLayouts.value;
}

function knownServerLayout(bookId, scopeId = offlineScopeId()) {
  const record = knownServerLayouts(scopeId)[String(bookId)];
  return record && typeof record === 'object'
    ? { structureKey: String(record.structureKey || ''), textCut: String(record.textCut || '') }
    : null;
}

/**
 * Record the chapter layout of a book record the server just returned. Only
 * server responses may call this: an offline snapshot names its own layout.
 */
export function noteServerBookLayout(book, scopeId = offlineScopeId()) {
  noteServerBookLayouts([book], scopeId);
}

// The library list carries every book's layout, so a re-cut book is marked
// "Chapters changed" without being opened first. One write for the batch.
export function noteServerBookLayouts(books, scopeId = offlineScopeId()) {
  const known = knownServerLayouts(scopeId);
  let next = null;
  for (const book of Array.isArray(books) ? books : []) {
    const id = String(book?.id || '');
    const layout = chapterLayout(book);
    if (!id || !layout.structureKey) continue;
    const previous = (next || known)[id];
    if (previous?.structureKey === layout.structureKey && String(previous?.textCut || '') === layout.textCut) continue;
    next = { ...(next || known), [id]: layout };
  }
  if (next && writeJSON(offlineLayoutsKey(scopeId), next)) knownLayouts = { key: offlineLayoutsKey(scopeId), value: next };
}

/**
 * Does this download hold audio for another chapter layout than `book` (or,
 * without a book, the layout the server last reported)? Unknown is not stale.
 */
export function offlineEntryLayoutStale(entry, book = null) {
  const held = chapterLayout(entry?.titleData?.book);
  if (!held.structureKey) return false;
  const current = book ? chapterLayout(book) : knownServerLayout(entry.bookId || entry.titleData.book.id);
  return Boolean(current) && chapterLayoutsDiffer(held, current);
}

// The layout the player's chapter indexes refer to: the open book when it is
// this one (possibly an offline snapshot), else what the server last said.
export function playerLayoutBook(bookId) {
  const open = session.app.getCurrentBook?.();
  return open && String(open.id) === String(bookId) ? open : null;
}

// Chapters an existing entry may carry into a new entry for `book`.
export function reusableChapterEntries(existing, book) {
  if (!Array.isArray(existing?.chapterEntries)) return [];
  return offlineEntryLayoutStale(existing, book) ? [] : existing.chapterEntries;
}

// Deliberately two predicates, not one with a flag.
//
// These answer different questions and previously did not: one predicate served
// both "can the player rebuild itself from this?" and "is this Downloaded?",
// so a partial download was filed under Downloaded and failed to play. Keeping
// them separate means broadening one cannot silently broaden the other.

/**
 * Can the app rebuild a player, library card or cover from this entry offline?
 *
 * Intentionally broad: a partially downloaded book is still worth opening for
 * the chapters it does have, and that partial offline playback is a supported
 * feature. Never use this to decide what to call Downloaded.
 */
export function isHydratableOfflineEntry(entry) {
  if (entry?.mode !== 'full' || !validTitleData(entry)) return false;
  // A progressive download keeps its verified chapters while the server
  // prepares the rest, so the preparation states are partial copies too.
  return [
    'ready', 'repairing', 'incomplete', 'verifying',
    'preparing', 'preparation-waiting', 'prepared', 'preparation-error', 'preparation-paused'
  ].includes(offlineState(entry));
}

/**
 * Is this book completely on this device and proven playable from it?
 *
 * The only predicate that may drive Downloaded semantics. `ready` is reached
 * exclusively by finishing every chapter, verifying bytes against the server
 * hash, and confirming the scoped worker route serves them.
 */
function isCompletedOfflineEntry(entry) {
  return isHydratableOfflineEntry(entry) && offlineState(entry) === 'ready';
}

// While online, a snapshot the server has since re-cut is not a fallback: it
// would open the old chapter list beside server positions and audio for the
// new one. Offline, the snapshot and its own audio still agree and play.
function usableOfflineSnapshot(entry, online = globalThis.navigator?.onLine !== false) {
  return isHydratableOfflineEntry(entry) && hasCachedChapter(entry) &&
    !(online && offlineEntryLayoutStale(entry));
}

export function hasOfflineBookData(bookId) {
  return usableOfflineSnapshot(offlineEntryForBook(bookId));
}

export function getOfflineBookData(bookId) {
  const entry = offlineEntryForBook(bookId);
  if (!usableOfflineSnapshot(entry)) return null;
  const data = structuredClone(entry.titleData);
  if (data.book.hasCover) data.book.coverUrl = offlineTitleRequest(bookId).url;
  return data;
}

export function getOfflineLibraryBooks() {
  return Object.values(getOfflineManifest())
    .filter(entry => isHydratableOfflineEntry(entry) && hasCachedChapter(entry))
    .sort((a, b) => String(b.downloadedAt || '').localeCompare(String(a.downloadedAt || '')))
    .map(entry => {
      const book = structuredClone(entry.titleData.book);
      if (book.hasCover) book.coverUrl = offlineTitleRequest(book.id).url;
      return book;
    });
}

function availableDownloadStatus(cachedChapters = 0, totalChapters = 0) {
  if (!offlineDownloadsSupported()) {
    return {
      kind: 'download-unavailable',
      label: 'Downloads unavailable in this browser',
      downloaded: false,
      cachedChapters,
      totalChapters
    };
  }
  if (!navigator.onLine) {
    return {
      kind: 'download-offline',
      label: 'Connect to download',
      downloaded: false,
      cachedChapters,
      totalChapters
    };
  }
  return {
    kind: 'ready-to-prepare',
    label: 'Download',
    downloaded: false,
    cachedChapters,
    totalChapters
  };
}

export function offlineStatusForBook(bookId, manifest = getOfflineManifest()) {
  let entry = manifest[bookId] || null;
  if (!entry) return availableDownloadStatus();
  const needed = session.storageStops.get(storageStopKey(bookId));
  if (needed !== undefined) entry = { ...entry, state: 'incomplete', problem: 'storage', storageNeededBytes: needed };
  const status = entryStatus(entry);
  if (entry.mode === 'rolling' || !hasCachedChapter(entry)) return { ...status, savedChapters: 0 };
  return { ...status, savedChapters: status.cachedChapters, online: navigator.onLine, ...offlineCoverage(entry) };
}

function entryStatus(entry) {
  const cachedChapters = Array.isArray(entry.chapterEntries)
    ? entry.chapterEntries.filter(Boolean).length
    : 0;
  const totalChapters = Number(entry.chapters) || 0;
  if (cachedChapters > 0 && offlineEntryLayoutStale(entry)) {
    return {
      kind: 'repair-needed',
      label: 'Chapters changed · Update download',
      downloaded: false,
      layoutChanged: true,
      cachedChapters,
      totalChapters
    };
  }
  if (entry.mode === 'rolling') {
    return {
      kind: 'partial',
      label: `${cachedChapters} chapter${cachedChapters === 1 ? '' : 's'} cached`,
      downloaded: false,
      cachedChapters,
      totalChapters
    };
  }
  const state = offlineState(entry);
  if (state === 'preparing') {
    return {
      kind: 'preparing',
      label: cachedChapters > 0
        ? `${cachedChapters} of ${totalChapters} chapters on this device · Preparing the rest`
        : `Preparing audio · ${Number(entry.preparedChapters) || 0} of ${totalChapters} · Safe to close`,
      downloaded: false,
      cachedChapters,
      totalChapters,
      preparedChapters: Number(entry.preparedChapters) || 0,
      narrationSecondsLeft: entry.narrationSecondsLeft ?? null
    };
  }
  if (state === 'preparation-waiting') {
    return {
      kind: 'preparation-waiting',
      label: cachedChapters > 0
        ? `${cachedChapters} of ${totalChapters} chapters on this device · Waiting for audio`
        : `Waiting for audio · ${Number(entry.preparedChapters) || 0} of ${totalChapters}`,
      downloaded: false,
      cachedChapters,
      totalChapters
    };
  }
  if (state === 'preparation-paused') {
    return {
      kind: 'preparation-paused',
      label: 'Offline setup paused · Resume',
      downloaded: false,
      cachedChapters,
      totalChapters
    };
  }
  if (state === 'prepared') {
    if (offlineDownloadsSupported() && !navigator.onLine && cachedChapters > 0) {
      return {
        kind: 'partial-download',
        label: `${cachedChapters} of ${totalChapters} chapters downloaded`,
        downloaded: false,
        cachedChapters,
        totalChapters
      };
    }
    if (!offlineDownloadsSupported() || !navigator.onLine) {
      return availableDownloadStatus(cachedChapters, totalChapters);
    }
    return {
      kind: 'prepared',
      autoResume: entry.autoResume === true,
      label: entry.autoResume ? 'Waiting to download · Keep Xandrio open' : 'Audio prepared · Download to this device',
      downloaded: false,
      cachedChapters,
      totalChapters,
      bytesTotal: Math.max(0, Number(entry.packageBytes) || 0)
    };
  }
  if (state === 'preparation-error') {
    return {
      kind: 'preparation-error',
      failedChapters: entry.failedChapters || [],
      failedTitles: (entry.failedChapters || []).map(index =>
        String(entry.titleData?.chapters?.[index]?.title || '').trim() || `Chapter ${index + 1}`),
      label: 'Retry audio preparation',
      downloaded: false,
      cachedChapters,
      totalChapters
    };
  }
  if (state === 'preparation-capacity') {
    return {
      kind: 'preparation-capacity',
      label: 'Offline queue is full · Try again',
      downloaded: false,
      cachedChapters,
      totalChapters
    };
  }
  // Routed through the strict predicate on purpose: this is the single place
  // that may report `downloaded: true`, and it must not widen with the
  // hydration predicate.
  if (isCompletedOfflineEntry(entry)) {
    return {
      kind: 'downloaded',
      label: 'Downloaded',
      downloaded: true,
      cachedChapters,
      totalChapters
    };
  }
  if (state === 'repairing') {
    return {
      kind: 'downloading',
      label: `Downloading · ${cachedChapters} of ${totalChapters} chapters`,
      downloaded: false,
      cachedChapters,
      totalChapters
    };
  }
  // Stored and byte-verified, but the scoped playback route is unconfirmed.
  // Never reported as downloaded — that claim is what failed the user before.
  if (state === 'verifying') {
    return {
      kind: 'verifying',
      label: 'Verifying download — reopen Xandrio to finish',
      downloaded: false,
      cachedChapters,
      totalChapters
    };
  }
  if (state === 'incomplete' && entry.problem === 'storage') {
    return {
      kind: 'storage-full',
      label: 'Not enough space on this device',
      storageNeededBytes: Number(entry.storageNeededBytes) || 0,
      downloaded: false,
      cachedChapters,
      totalChapters
    };
  }
  if (state === 'incomplete' && isHydratableOfflineEntry(entry) && cachedChapters > 0) {
    return {
      kind: 'partial-download',
      label: `${cachedChapters} of ${totalChapters} chapters downloaded`,
      downloaded: false,
      cachedChapters,
      totalChapters
    };
  }
  return {
    kind: 'repair-needed',
    label: state === 'stale' ? 'Update download' : 'Download incomplete',
    downloaded: false,
    cachedChapters,
    totalChapters
  };
}

export function isBookDownloadedForOffline(bookId, chapterIndex = 0) {
  const entry = offlineEntryForBook(bookId);
  if (offlineEntryLayoutStale(entry, playerLayoutBook(bookId))) return false;
  const legacyReady = entry?.manifestVersion === 2 &&
    entry?.mode === 'full' &&
    entry?.state === 'ready' &&
    Array.isArray(entry?.chapterEntries);
  return Boolean(
    entry && (isHydratableOfflineEntry(entry) || entry.mode === 'rolling' || legacyReady) &&
    Array.isArray(entry.chapterEntries) &&
    chapterIndex >= 0 && chapterIndex < entry.chapterEntries.length &&
    entry.chapterEntries[chapterIndex]
  );
}

export function offlineStateLabel(entry) {
  if (entry?.mode === 'rolling') {
    const count = entry.chapterEntries?.filter(Boolean).length || 0;
    return `Auto-cached · ${count} chapter${count === 1 ? '' : 's'}`;
  }
  if (offlineState(entry) === 'ready') return `Offline ready · ${entry.voiceLabel || 'Voice'}`;
  if (offlineState(entry) === 'stale') return 'Offline audio · current voice changed';
  return deviceState(offlineStatusForBook(entry.bookId, { [entry.bookId]: entry })).long;
}
