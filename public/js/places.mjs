// Places: spots in a book the listener has left, kept on this device and
// partitioned by account (api.js getOfflineStorageScopeId). A place is never
// guessed: one from an older chapter list is dropped, not moved.
//
// Reasons: 'jump' (before a deliberate jump), 'sleep' (where the sleep timer
// stopped), 'stopped' (where an earlier listening session ended).

import { positionMatchesChapterStructure } from './chapter-navigation.mjs';

const PLACES_PREFIX = 'xandrio_places:';
const SLEEP_STOP_PREFIX = 'xandrio_sleep_stop:';
const LAST_VIEW_PREFIX = 'xandrio_last_view:';
const LOCAL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const REASONS = new Set(['jump', 'sleep', 'stopped']);
const MAX_PLACES = 12;
// Two places this close are the same spot to a listener.
const SAME_SPOT_SECONDS = 30;
// A sleep stop older than this belongs to another day's listening.
const SLEEP_STOP_MAX_AGE_MS = 18 * 60 * 60 * 1000;

function storage() {
  return globalThis.localStorage || null;
}

function scopedKey(prefix, scopeId, suffix = '') {
  const scope = String(scopeId || '');
  if (!LOCAL_ID_PATTERN.test(scope)) return null;
  return suffix ? `${prefix}${scope}:${suffix}` : `${prefix}${scope}`;
}

function read(key) {
  try {
    const raw = key ? storage()?.getItem(key) : null;
    return raw == null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}

function write(key, value) {
  if (!key) return false;
  try {
    storage()?.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function remove(key) {
  try {
    if (key) storage()?.removeItem(key);
  } catch {
    // Storage is best effort.
  }
}

function validPlace(place) {
  return Boolean(place) && REASONS.has(place.reason) &&
    Number.isInteger(place.chapterIndex) && place.chapterIndex >= 0 &&
    Number.isFinite(place.seconds) && place.seconds >= 0 && Number.isFinite(place.at);
}

function sameSpot(a, b) {
  return a.chapterIndex === b.chapterIndex && Math.abs(a.seconds - b.seconds) < SAME_SPOT_SECONDS;
}

/** A place in `book` with the layout it was measured against. */
export function makePlace(book, { reason, chapterIndex, seconds, at = Date.now() }) {
  const place = { reason, chapterIndex, seconds: Math.round(Number(seconds) * 10) / 10, at };
  if (book?.chapterStructureKey) place.chapterStructureKey = book.chapterStructureKey;
  if (book?.textRemapId) place.textRemapId = book.textRemapId;
  return place;
}

/** The book's places, newest first, without any from another chapter list. */
export function listPlaces(scopeId, book) {
  if (book?.id == null) return [];
  const stored = read(scopedKey(PLACES_PREFIX, scopeId, String(book.id)));
  return (Array.isArray(stored) ? stored : [])
    .filter(place => validPlace(place) && positionMatchesChapterStructure(place, book))
    .sort((a, b) => b.at - a.at);
}

export function recordPlace(scopeId, book, details) {
  if (book?.id == null) return false;
  const place = makePlace(book, details);
  if (!validPlace(place)) return false;
  const places = listPlaces(scopeId, book);
  // A spot kept for a clearer reason already covers where listening ended.
  if (place.reason === 'stopped' && places.some(other => other.reason !== 'stopped' && sameSpot(other, place))) return true;
  const kept = places.filter(other => !sameSpot(other, place));
  return write(scopedKey(PLACES_PREFIX, scopeId, String(book.id)), [place, ...kept].slice(0, MAX_PLACES));
}

export function removeBookPlaces(scopeId, bookId) {
  remove(scopedKey(PLACES_PREFIX, scopeId, String(bookId)));
  if (String(read(scopedKey(SLEEP_STOP_PREFIX, scopeId))?.bookId) === String(bookId)) clearSleepStop(scopeId);
}

/** The point `seconds` of audio before a place, crossing chapters. */
export function placeBefore(durations, place, seconds) {
  let chapterIndex = place.chapterIndex;
  let at = place.seconds - Math.max(0, seconds);
  while (at < 0 && chapterIndex > 0) {
    const previous = Number(durations?.[chapterIndex - 1]);
    // Without a length the chapter cannot be measured backwards: stop at the
    // start of the one after it.
    if (!Number.isFinite(previous) || previous < 0) break;
    chapterIndex -= 1;
    at += previous;
  }
  return { chapterIndex, chapterTime: Math.max(0, at) };
}

// ---- The last sleep-timer stop, until the listener plays again ---------------

export function saveSleepStop(scopeId, book, details) {
  if (book?.id == null) return null;
  const stop = { ...makePlace(book, { ...details, reason: 'sleep' }), bookId: String(book.id) };
  return validPlace(stop) && write(scopedKey(SLEEP_STOP_PREFIX, scopeId), stop) ? stop : null;
}

export function readSleepStop(scopeId, book, now = Date.now()) {
  const stop = read(scopedKey(SLEEP_STOP_PREFIX, scopeId));
  if (!validPlace(stop) || String(stop.bookId) !== String(book?.id)) return null;
  if (now - stop.at > SLEEP_STOP_MAX_AGE_MS || !positionMatchesChapterStructure(stop, book)) return null;
  return stop;
}

export function clearSleepStop(scopeId) {
  remove(scopedKey(SLEEP_STOP_PREFIX, scopeId));
}

// ---- The view to return to after a fresh launch ------------------------------

export function saveLastView(scopeId, view, bookId = null) {
  write(scopedKey(LAST_VIEW_PREFIX, scopeId), view === 'player' && bookId != null
    ? { view: 'player', bookId: String(bookId) }
    : { view: 'library' });
}

/** The book to reopen in the player, or null for the library. */
export function lastPlayerBook(scopeId) {
  const last = read(scopedKey(LAST_VIEW_PREFIX, scopeId));
  return last?.view === 'player' && last.bookId ? String(last.bookId) : null;
}

/** Sign-out cleanup: nothing here may reach the next account on the device. */
export function clearPlaces(scopeId) {
  const placesPrefix = scopedKey(PLACES_PREFIX, scopeId);
  if (!placesPrefix) return;
  remove(scopedKey(SLEEP_STOP_PREFIX, scopeId));
  remove(scopedKey(LAST_VIEW_PREFIX, scopeId));
  const store = storage();
  const keys = [];
  for (let index = 0; index < (store?.length || 0); index++) keys.push(store.key(index));
  for (const key of keys) if (key?.startsWith(`${placesPrefix}:`)) remove(key);
}
