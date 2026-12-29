'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { writeFileAtomic } = require('./write-file-atomic');
const { chapterStructureKey } = require('./chapter-structure');
const { buildSourceProvenance } = require('./source-provenance');
const { matchBook, recordingCredit, words } = require('./audiobook-selection');
const { AudiobookError } = require('./torbox-audiobooks');
const { saveRecording, isRecordingId } = require('./recorded-audio');

function editionKey(choice) {
  const id = choice.hash || [choice.type, choice.id];
  return crypto.createHash('sha256').update(JSON.stringify([id, choice.files.map(f => [f.name, f.size])])).digest('hex');
}

function bookIdentity(book) {
  return book && JSON.stringify([book.id, book.title, book.author, book.language, book.path, book.addedAt]);
}

// A manual search only needs the saved editions, not every chapter in
// the library. Atomic replacements, in-place edits and deletes invalidate
// this projection. Imports always validate against the full current store.
function createRecordingIndex(booksStore) {
  let stamp, index;
  return async function recordings(books) {
    let next;
    if (!books && booksStore.filePath) {
      const stat = await fs.stat(booksStore.filePath, { bigint: true }).catch(err => {
        if (err.code !== 'ENOENT') throw err;
      });
      if (stat) {
        next = [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':');
        if (next === stamp) return index;
      }
    }
    const entries = new Map();
    for (const book of Object.values(books || await booksStore.load())) {
      if (!book.recordingKey || !isRecordingId(book.id)) continue;
      entries.set(book.recordingKey, { recordingId: book.id, ...recordingCredit(book),
        narrator: book.recordingNarrator, language: book.language, source: 'library',
        coverUrl: book.coverPath ? '/api/cover/' + encodeURIComponent(book.id) : undefined });
    }
    if (next) {
      stamp = next;
      index = entries;
    }
    return entries;
  };
}

// Links are derived from the current catalog, never persisted on the ebook.
// Removing either edition must leave no dangling navigation on its sibling.
function recordingLinks(books) {
  const links = new Map();
  const recordings = Object.values(books).filter(book => isRecordingId(book.id));
  if (!recordings.length) return links;
  const titles = new Map();
  for (const book of Object.values(books)) {
    if (isRecordingId(book.id)) continue;
    const title = words(book.title);
    if (!titles.has(title)) titles.set(title, []);
    titles.get(title).push(book);
  }
  // Explicit imports win over standalone recordings. Auto-pair only an
  // unambiguous work, even when the recording was added before the ebook.
  recordings.sort((a, b) => Number(!!b.recordingFor) - Number(!!a.recordingFor));
  for (const recording of recordings) {
    let book = books[recording.recordingFor];
    if (!book && recording.recordingRecommended !== false) {
      const matches = (titles.get(words(recording.title)) || []).filter(b => matchBook(b, recording) === 'strong');
      if (matches.length === 1) book = matches[0];
    }
    if (!book || links.has(book.id)) continue;
    const match = matchBook(book, recording);
    if (!match) continue;
    links.set(book.id, { recordingId: recording.id, recordingNarrator: recording.recordingNarrator,
      recordingRecommended: recording.recordingRecommended !== false && match === 'strong' });
    links.set(recording.id, { recordingFor: book.id });
  }
  return links;
}

function checkTarget(books, choice) {
  if (Object.values(books).some(b => b.recordingKey === choice.key)) {
    throw new AudiobookError('This recording is already in the library.');
  }
  if (!choice.bookId) return;
  if (bookIdentity(books[choice.bookId]) !== choice.identity || recordingLinks(books).has(choice.bookId)) {
    throw new AudiobookError('The book or its recording changed. Open the book again.');
  }
}

function createRecordingImporter({ cacheDir, booksStore, bookMutationLocks, importClaims, addBookToShelf, ensureSpace, searchCoverService }) {
  return async function importRecording({ ownerId, choice, config, progress, signal, checkCurrent, onOpening }) {
    const id = 'recording-' + crypto.randomBytes(16).toString('hex');
    const directory = path.join(cacheDir, id + '.recording');
    const cover = path.join(cacheDir, id + '_cover.jpg');
    const claim = importClaims.begin();
    await claim.claim(id, [directory, cover]);
    let committed = false;
    try {
      await fs.mkdir(directory, { mode: 0o700 });
      // Reuse the search image or fetch the selected poster alongside the
      // audio. A missing or slow image must never block playback or import.
      const pendingCover = choice.coverKey && searchCoverService.resolve(choice.coverKey).catch(() => null);
      const chapters = await saveRecording({ directory, config, choice, signal, progress, ensureSpace, checkCurrent, onOpening });
      const artwork = pendingCover && (await Promise.race([pendingCover, delay(750, null, { ref: false })]) ||
        await searchCoverService.cachedThumbnail(choice.coverKey));
      const addedAt = new Date().toISOString();
      const durations = chapters.map(c => c.estimatedDuration);
      const record = {
        id, ...recordingCredit(choice), language: choice.language, addedAt, addedBy: ownerId,
        path: directory, sourceFormat: 'Audiobook', downloadSource: 'torbox',
        recordingKey: choice.key, recordingNarrator: choice.narrator, recordingSource: choice.source,
        ...(chapters.some(c => c.audioFormat) ? { recordingFormats: chapters.map(c => c.audioFormat || 'mp3') } : {}),
        ...(choice.bookId ? { recordingFor: choice.bookId, recordingRecommended: choice.recommended } : {}),
        sourceProvenance: buildSourceProvenance({ provider: 'torbox', acquiredAt: addedAt }),
        chapterCount: chapters.length, chapterDurations: durations, chapterStructureKey: chapterStructureKey(chapters),
        totalDuration: durations.reduce((sum, d) => sum + d, 0)
      };
      return await bookMutationLocks.withBookMutationLocks([id, choice.bookId].filter(Boolean), async () => {
        if (artwork && await writeFileAtomic(cover, artwork.buffer).then(() => true, () => false)) {
          record.coverPath = cover;
          record.coverSource = 'selected-search-result';
        } else if (choice.bookId) {
          // Use a separate cover so either book can be deleted first.
          const original = path.join(cacheDir, choice.bookId + '_cover.jpg');
          if (await fs.lstat(original).then(s => s.isFile(), () => false) &&
              await fs.copyFile(original, cover).then(() => true, () => false)) {
            record.coverPath = cover;
          }
        }
        progress(7, 'Saving TorBox audiobook');
        await booksStore.update(books => {
          signal.throwIfAborted();
          checkCurrent();
          checkTarget(books, choice);
          books[id] = record;
        });
        committed = true;
        await addBookToShelf(ownerId, id);
        return record;
      });
    } finally {
      // An atomic catalog write can fail during fsync after the rename.
      // Check ownership before cleaning up even on the error path.
      if (!committed && !(await booksStore.load())[id]) {
        await fs.rm(directory, { force: true, recursive: true });
        await fs.rm(cover, { force: true });
      }
      await claim.close().catch(() => {}); // Startup reclaims abandoned import claims.
    }
  };
}

module.exports = { editionKey, recordingLinks, bookIdentity, checkTarget, createRecordingImporter, createRecordingIndex };
