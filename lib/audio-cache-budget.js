'use strict';

// Generated narration audio is a regenerable cache, but nothing used to bound
// it: production filled its disk and imports failed with ENOSPC. This module
// keeps a free-space floor by evicting whole chapters, least recently used
// first, across every narration variant and the shared artifact store.
//
// Only derived audio is eligible. Sources, extracted text, covers, offline
// packages and in-progress temporaries never match the patterns below.
//
// Recency is the later of recorded use and the last write. File access times
// are ignored: the startup artifact backfill reads every current-voice chunk,
// so each restart made the whole cache look used and nothing could be evicted.
//
// It also removes audio no reader can reach, whatever the free space. Every
// narration version bump renames all cached files, and the old names used to
// stay as long as the chapter was in use. See retireNow().
const fs = require('node:fs');
const path = require('node:path');
const { VERIFIED_MARKER_VERSION } = require('./narration-artifact-cache');

const GIB = 1024 ** 3;
const HOUR_MS = 60 * 60 * 1000;
const USAGE_RETENTION_MS = 365 * 24 * HOUR_MS;
// Every flush serializes the whole usage map on the event loop. Far more
// chapters than a library plays in a year; past it the oldest entries go.
const DEFAULT_MAX_USAGE_ENTRIES = 50000;
const ARTIFACT_DIR_SUFFIX = '_narration_artifacts_v1';
const TOP_LEVEL_AUDIO = new RegExp(
  '^(.+?)(?:_tts[a-f0-9]{10})?_ch(\\d+)(?:' +
    '_chunk\\d+\\.(?:mp3|wav)(?:\\.narration-artifact\\.json)?' +
    '|\\.(?:mp3|wav|m4a)(?:\\.narration-artifact\\.json)?' +
    '|\\.texthash' +
    '|_concat(?:_clean)?\\.txt' +
  ')$'
);
// Offline packages carry their own integrity pointers and readiness records.
const OFFLINE_SEGMENT = /_offline(?:-ready)?_[a-f0-9]+/;
const VARIANT_AUDIO = /^(.+?)(_tts[a-f0-9]{10})_ch(\d+)(_chunk\d+)?/;
const VARIANT_CHAPTER = /(_tts[a-f0-9]{10})_ch\d+\.(?:mp3|wav|m4a)(?:\.narration-artifact\.json)?$/;
const MARKER_SUFFIX = '.narration-artifact.json';
// A rolled-back release reads the previous names again, so they outlive it
// while there is room. Below the free-space floor they go first.
const RETIREMENT_GRACE_MS = 7 * 24 * HOUR_MS;
const RETIREMENT_INTERVAL_MS = 24 * HOUR_MS;
// Tens of thousands of files settling in one burst froze playback for seconds,
// so a sweep reads a few at a time and lets requests in between.
const SCAN_CONCURRENCY = 32;
const YIELD_EVERY = 500;
const ARTIFACT_FILE = /^[a-f0-9]{64}\.(?:mp3|wav)(?:\.narration-artifact\.json)?$/;

function insufficientStorageError() {
  return Object.assign(
    new Error('Server storage is full. Try again later.'),
    { code: 'INSUFFICIENT_STORAGE', status: 507 }
  );
}

function formatBytes(bytes) {
  return `${(Math.max(0, bytes) / GIB).toFixed(2)} GiB`;
}

const yieldToRequests = () => new Promise(resolve => setImmediate(resolve));

async function eachLimited(items, limit, visit) {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      if (index % YIELD_EVERY === 0) await yieldToRequests();
      await visit(items[index]);
    }
  }));
}

function usageKey(bookId, chapterIndex) {
  return `${bookId}\0${chapterIndex}`;
}

function createAudioCacheBudget({
  cacheDir,
  workers = () => [],
  // Filename segments (`_tts…`) of every narration variant this server can
  // still produce. Without it nothing is retired.
  currentVariantSegments = null,
  usageFile = null,
  jsonStore = null,
  minFreeBytes = 5 * GIB,
  minFreeRatio = 0.1,
  hardFloorBytes = GIB,
  protectMs = 48 * HOUR_MS,
  intervalMs = 10 * 60 * 1000,
  maxUsageEntries = DEFAULT_MAX_USAGE_ENTRIES,
  fsp = fs.promises,
  now = () => Date.now(),
  log = console
} = {}) {
  if (!cacheDir) throw new TypeError('Audio cache budget requires cacheDir');
  // key -> last use. Insertion order is recency order, oldest first.
  const usage = new Map();
  // Chapters whose audio a caller still needs beyond the recency window, such
  // as narrated chunks waiting for their offline package encode.
  const retained = new Map();
  // variant segment -> when it was first seen without a current voice.
  const retiredVariants = new Map();
  let nextRetirementAt = 0;
  let nextUrgentRetirementAt = 0;
  let usageLoaded = !usageFile;
  let usageDirty = false;
  let running = null;
  let timer = null;

  async function loadUsage() {
    if (usageLoaded) return;
    usageLoaded = true;
    try {
      const stored = await jsonStore.load(usageFile, {});
      for (const [key, value] of Object.entries(stored?.chapters || {})) {
        const recorded = Number(value);
        if (Number.isFinite(recorded) && recorded > (usage.get(key) || 0)) usage.set(key, recorded);
      }
      for (const [segment, value] of Object.entries(stored?.retiredVariants || {})) {
        if (Number.isFinite(Number(value))) retiredVariants.set(segment, Number(value));
      }
      const ordered = [...usage].sort((left, right) => left[1] - right[1]);
      usage.clear();
      for (const [key, value] of ordered) usage.set(key, value);
      trimUsage();
    } catch (error) {
      log.warn?.(`[audio-cache] Usage history unavailable: ${error.message}`);
    }
  }

  function trimUsage() {
    while (usage.size > Math.max(1, maxUsageEntries)) {
      usage.delete(usage.keys().next().value);
      usageDirty = true;
    }
  }

  async function flushUsage() {
    if (!usageFile || !usageDirty) return;
    // Merge the stored history first. Above the free-space floor no sweep
    // scans, so this save would otherwise replace a year of recorded use with
    // only what this process has seen.
    await loadUsage();
    usageDirty = false;
    const oldest = now() - USAGE_RETENTION_MS;
    const chapters = {};
    for (const [key, value] of usage) {
      if (value >= oldest) chapters[key] = value;
      else usage.delete(key);
    }
    try {
      await jsonStore.save(usageFile, {
        version: 1,
        chapters,
        ...(retiredVariants.size ? { retiredVariants: Object.fromEntries(retiredVariants) } : {})
      });
    } catch (error) {
      usageDirty = true;
      log.warn?.(`[audio-cache] Could not save usage history: ${error.message}`);
    }
  }

  function recordUse(bookId, chapterIndex) {
    if (!bookId || !Number.isInteger(chapterIndex) || chapterIndex < 0) return;
    const key = usageKey(bookId, chapterIndex);
    usage.delete(key);
    usage.set(key, now());
    usageDirty = true;
    trimUsage();
  }

  /**
   * Refresh a chapter that already has recorded use, and never add one. For
   * a request that has not yet proved its chapter exists.
   */
  function touchUse(bookId, chapterIndex) {
    if (!bookId || !Number.isInteger(chapterIndex) || chapterIndex < 0) return;
    if (usage.has(usageKey(bookId, chapterIndex))) recordUse(bookId, chapterIndex);
  }

  /**
   * Keep one chapter's audio out of every sweep until the returned release
   * runs. Holds are counted, and each release is idempotent.
   */
  function retain(bookId, chapterIndex) {
    if (!bookId || !Number.isInteger(chapterIndex) || chapterIndex < 0) return () => {};
    const key = usageKey(bookId, chapterIndex);
    retained.set(key, (retained.get(key) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (retained.get(key) || 0) - 1;
      if (remaining > 0) retained.set(key, remaining);
      else retained.delete(key);
    };
  }

  /**
   * Hold one chapter while a stream plays it. Streams that span chapters name
   * only their start chapter in the request path, so the per-request stamp
   * misses the rest. Records use now and on release, and retains in between.
   */
  function holdForPlayback(bookId, chapterIndex) {
    recordUse(bookId, chapterIndex);
    const release = retain(bookId, chapterIndex);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      recordUse(bookId, chapterIndex);
      release();
    };
  }

  function chapterRetained(group) {
    return retained.has(usageKey(group.bookId, group.chapterIndex));
  }

  async function diskSpace() {
    const stat = await fsp.statfs(cacheDir);
    const total = Number(stat.blocks) * Number(stat.bsize);
    const available = Number(stat.bavail) * Number(stat.bsize);
    const lowWater = Math.max(minFreeBytes, total * minFreeRatio);
    return { total, available, lowWater, highWater: Math.min(total, lowWater * 1.5) };
  }

  function groupFor(groups, bookId, chapterIndex) {
    const key = usageKey(bookId, chapterIndex);
    let group = groups.get(key);
    if (!group) {
      group = { bookId, chapterIndex, files: [], artifactDir: null, lastUsedMs: usage.get(key) || 0 };
      groups.set(key, group);
    }
    return group;
  }

  async function addFile(group, filePath) {
    const stat = await fsp.lstat(filePath).catch(() => null);
    if (!stat?.isFile()) return;
    group.files.push({ path: filePath, size: stat.size, ino: `${stat.dev}:${stat.ino}`, nlink: stat.nlink });
    group.lastUsedMs = Math.max(group.lastUsedMs, stat.mtimeMs);
  }

  async function scanArtifactDirectory(groups, bookId, directory) {
    const chapters = await fsp.readdir(directory, { withFileTypes: true }).catch(() => []);
    const files = [];
    for (const chapter of chapters) {
      const match = chapter.isDirectory() && chapter.name.match(/^ch(\d+)$/);
      if (!match) continue;
      const group = groupFor(groups, bookId, Number(match[1]));
      group.artifactDir = path.join(directory, chapter.name);
      for (const name of await fsp.readdir(group.artifactDir).catch(() => [])) {
        if (ARTIFACT_FILE.test(name)) files.push([group, path.join(group.artifactDir, name)]);
      }
    }
    await eachLimited(files, SCAN_CONCURRENCY, ([group, filePath]) => addFile(group, filePath));
  }

  async function scan() {
    await loadUsage();
    const groups = new Map();
    const entries = await fsp.readdir(cacheDir, { withFileTypes: true });
    // addFile tolerates vanished files, so one failed stat cannot abort the scan.
    await eachLimited(entries, SCAN_CONCURRENCY, async entry => {
      if (!entry.isFile() || OFFLINE_SEGMENT.test(entry.name)) return;
      const match = entry.name.match(TOP_LEVEL_AUDIO);
      if (match) await addFile(groupFor(groups, match[1], Number(match[2])), path.join(cacheDir, entry.name));
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.endsWith(ARTIFACT_DIR_SUFFIX)) continue;
      const bookId = entry.name.slice(0, -ARTIFACT_DIR_SUFFIX.length);
      await scanArtifactDirectory(groups, bookId, path.join(cacheDir, entry.name));
    }
    return [...groups.values()].filter(group => group.files.length);
  }

  // Hard links are counted once, and only when every link is in the group,
  // because deleting the group frees nothing while another path survives.
  function reclaimableBytes(group) {
    const inodes = new Map();
    for (const file of group.files) {
      const seen = inodes.get(file.ino) || { size: file.size, nlink: file.nlink, count: 0 };
      seen.count += 1;
      inodes.set(file.ino, seen);
    }
    let bytes = 0;
    for (const inode of inodes.values()) {
      if (inode.count >= inode.nlink) bytes += inode.size;
    }
    return bytes;
  }

  function liveWorkers() {
    const seen = new Set();
    for (const root of workers()) {
      for (const worker of root?.variantWorkers?.() || [root]) {
        if (worker) seen.add(worker);
      }
    }
    return [...seen];
  }

  // A loaded manifest means this process has served, prefetched or generated
  // the chapter since it started, including continuous-stream chapter
  // transitions that never hit a per-chapter route.
  function chapterLoaded(group) {
    return liveWorkers().some(worker => {
      try {
        return Boolean(worker.getChapterManifest?.(group.bookId, group.chapterIndex));
      } catch {
        // An id that fails path validation has no manifest in any worker.
        return false;
      }
    });
  }

  // A whole-chapter file repeats audio its chunks still hold, and joining them
  // again takes seconds. Losing the chunks instead means narrating again.
  function rebuildableFiles(group) {
    const chunked = new Set();
    for (const file of group.files) {
      const match = path.basename(file.path).match(VARIANT_AUDIO);
      if (match?.[4]) chunked.add(match[2]);
    }
    return group.files.filter(file => {
      const match = path.basename(file.path).match(VARIANT_CHAPTER);
      return match && chunked.has(match[1]);
    });
  }

  async function evictGroup(group) {
    await Promise.all(group.files.map(file => fsp.unlink(file.path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })));
    if (group.artifactDir) await fsp.rm(group.artifactDir, { recursive: true, force: true });
    // A request may have rebuilt a manifest from these files while they were
    // being removed. Workers drop or downgrade any chunk whose file is gone.
    await Promise.all(liveWorkers().map(async worker => {
      try {
        await worker.releaseEvictedChapter?.(group.bookId, group.chapterIndex);
      } catch {}
    }));
  }

  async function sweepNow({ reason = 'scheduled' } = {}) {
    let space = await diskSpace();
    if (space.available >= space.lowWater) return { evictedChapters: 0, freedBytes: 0, ...space };
    if (now() >= nextUrgentRetirementAt) {
      // Unreachable audio goes before any chapter a listener could still play.
      nextUrgentRetirementAt = now() + RETIREMENT_INTERVAL_MS;
      await retireNow({ graceMs: 0 });
      space = await diskSpace();
      if (space.available >= space.highWater) return { evictedChapters: 0, freedBytes: 0, ...space };
    }
    const needed = space.highWater - space.available;
    const groups = await scan();
    for (const [index, group] of groups.entries()) {
      if (index % YIELD_EVERY === 0) await yieldToRequests();
      if (chapterLoaded(group)) {
        recordUse(group.bookId, group.chapterIndex);
        group.lastUsedMs = now();
      }
    }
    const cutoff = now() - protectMs;
    const candidates = groups
      .filter(group => group.lastUsedMs < cutoff && !chapterRetained(group))
      .sort((left, right) => left.lastUsedMs - right.lastUsedMs);
    let freedBytes = 0;
    let evictedChapters = 0;
    let rebuildableRemoved = 0;
    // Re-checked before each removal: a request may have used or loaded the
    // chapter during the sweep.
    const inUse = group => (usage.get(usageKey(group.bookId, group.chapterIndex)) || 0) >= cutoff
      || chapterLoaded(group) || chapterRetained(group);
    for (const group of candidates) {
      if (freedBytes >= needed) break;
      if (inUse(group)) continue;
      for (const file of rebuildableFiles(group)) {
        try {
          freedBytes += await removeFile(file.path);
        } catch (error) {
          log.warn?.(`[audio-cache] Could not remove ${path.basename(file.path)}: ${error.message}`);
          continue;
        }
        group.files.splice(group.files.indexOf(file), 1);
        if (!file.path.endsWith(MARKER_SUFFIX)) rebuildableRemoved += 1;
      }
    }
    for (const group of candidates) {
      if (freedBytes >= needed) break;
      if (inUse(group)) continue;
      const bytes = reclaimableBytes(group);
      try {
        await evictGroup(group);
      } catch (error) {
        log.warn?.(`[audio-cache] Could not evict ${group.bookId} chapter ${group.chapterIndex}: ${error.message}`);
        continue;
      }
      usage.delete(usageKey(group.bookId, group.chapterIndex));
      usageDirty = true;
      freedBytes += bytes;
      evictedChapters += 1;
    }
    await flushUsage();
    const after = await diskSpace();
    const message = `[audio-cache] ${reason}: evicted ${evictedChapters} chapter(s), ` +
      `removed ${rebuildableRemoved} rebuildable chapter file(s), freed ${formatBytes(freedBytes)}; ${formatBytes(after.available)} free (target ${formatBytes(space.highWater)})`;
    if (after.available < after.lowWater) log.warn?.(`${message}. Free space is still below the floor.`);
    else log.log?.(message);
    return { evictedChapters, rebuildableRemoved, freedBytes, ...after };
  }

  function sweep(options) {
    if (!running) {
      running = sweepNow(options).finally(() => { running = null; });
    }
    return running;
  }

  async function readMarker(filePath) {
    try {
      return JSON.parse(await fsp.readFile(`${filePath}${MARKER_SUFFIX}`, 'utf8'));
    } catch {
      return null;
    }
  }

  function reusableFingerprint(marker) {
    return marker?.version === VERIFIED_MARKER_VERSION && marker.provenance === 'verified'
      ? marker.fingerprint
      : null;
  }

  // Returns the bytes the disk got back: none while another link survives.
  async function removeFile(filePath) {
    const stat = await fsp.lstat(filePath).catch(() => null);
    if (!stat?.isFile()) return 0;
    try {
      await fsp.unlink(filePath);
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
    return stat.nlink === 1 ? stat.size : 0;
  }

  async function removeAudio(filePath) {
    return await removeFile(filePath) + await removeFile(`${filePath}${MARKER_SUFFIX}`);
  }

  /**
   * Remove audio that nothing can read any more:
   *
   * - Playback files of a variant no current voice produces. Their rendered
   *   chunks stay reusable: the artifact store holds a hard link under a
   *   fingerprint that ignores the narration version. Only the stitched
   *   chapters and the chunks the store cannot prove are really freed.
   * - Store files without a verified marker, which reuse always refuses.
   */
  async function retireNow({ graceMs = RETIREMENT_GRACE_MS } = {}) {
    const current = currentVariantSegments ? new Set(currentVariantSegments()) : null;
    if (!current?.size) return { removedFiles: 0, freedBytes: 0 };
    await loadUsage();
    const timestamp = now();
    const entries = await fsp.readdir(cacheDir, { withFileTypes: true });
    const names = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
    const stale = new Map();
    for (const name of names) {
      if (OFFLINE_SEGMENT.test(name) || !TOP_LEVEL_AUDIO.test(name)) continue;
      const match = name.match(VARIANT_AUDIO);
      if (!match || current.has(match[2])) continue;
      if (!stale.has(match[2])) stale.set(match[2], []);
      stale.get(match[2]).push({ name, bookId: match[1], chapterIndex: Number(match[3]), chunk: Boolean(match[4]) });
    }
    for (const segment of retiredVariants.keys()) {
      if (stale.has(segment)) continue;
      retiredVariants.delete(segment);
      usageDirty = true;
    }

    let removedFiles = 0;
    let freedBytes = 0;
    const remove = async filePath => {
      freedBytes += await removeAudio(filePath);
      removedFiles += 1;
    };
    const live = liveWorkers();
    const inUse = (segment, item) => chapterRetained(item) || live.some(worker => {
      try {
        return worker.currentVariantSegment?.() === segment &&
          Boolean(worker.getChapterManifest?.(item.bookId, item.chapterIndex));
      } catch {
        return false;
      }
    });
    for (const [segment, items] of stale) {
      if (!retiredVariants.has(segment)) {
        retiredVariants.set(segment, timestamp);
        usageDirty = true;
      }
      if (timestamp - retiredVariants.get(segment) < graceMs) continue;
      for (const item of items) {
        if (inUse(segment, item)) continue;
        const filePath = path.join(cacheDir, item.name);
        if (item.name.endsWith(MARKER_SUFFIX)) {
          // Removed together with its audio, below.
          if (!names.has(item.name.slice(0, -MARKER_SUFFIX.length))) freedBytes += await removeFile(filePath);
          continue;
        }
        if (item.chunk) {
          const fingerprint = reusableFingerprint(await readMarker(filePath));
          const stored = fingerprint && path.join(
            cacheDir, `${item.bookId}${ARTIFACT_DIR_SUFFIX}`, `ch${item.chapterIndex}`,
            `${fingerprint}${path.extname(item.name)}`
          );
          // Never published to the store: this is the only copy.
          if (stored && !await fsp.lstat(stored).catch(() => null)) continue;
        }
        await remove(filePath);
      }
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.endsWith(ARTIFACT_DIR_SUFFIX)) continue;
      const bookDirectory = path.join(cacheDir, entry.name);
      for (const chapter of await fsp.readdir(bookDirectory).catch(() => [])) {
        const directory = path.join(bookDirectory, chapter);
        for (const name of await fsp.readdir(directory).catch(() => [])) {
          if (!ARTIFACT_FILE.test(name) || name.endsWith(MARKER_SUFFIX)) continue;
          const filePath = path.join(directory, name);
          if (reusableFingerprint(await readMarker(filePath)) === path.parse(name).name) continue;
          // Publication installs the audio just before its marker.
          const stat = await fsp.lstat(filePath).catch(() => null);
          if (!stat || timestamp - stat.ctimeMs < HOUR_MS) continue;
          await remove(filePath);
        }
      }
    }
    await flushUsage();
    if (removedFiles) {
      log.log?.(`[audio-cache] retired ${removedFiles} unreachable file(s), freed ${formatBytes(freedBytes)}`);
    }
    return { removedFiles, freedBytes };
  }

  async function retireWhenDue() {
    if (now() < nextRetirementAt) return;
    nextRetirementAt = now() + RETIREMENT_INTERVAL_MS;
    await retireNow();
  }

  // Imports call this first. It reclaims cache space when needed and refuses
  // the write only when the disk stays below the hard floor.
  async function ensureWritableSpace(reserveBytes = 0, { reclaim = true } = {}) {
    let space = await diskSpace();
    if (reclaim && space.available - reserveBytes < space.lowWater) {
      await sweep({ reason: 'write admission' }).catch(error => {
        log.warn?.(`[audio-cache] Sweep failed: ${error.message}`);
      });
      space = await diskSpace();
    }
    if (space.available - reserveBytes < hardFloorBytes) {
      log.warn?.(`[audio-cache] Refusing write: ${formatBytes(space.available)} free, floor ${formatBytes(hardFloorBytes)}`);
      throw insufficientStorageError();
    }
    return space;
  }

  function start() {
    if (timer) return;
    // Startup work reads the same directory; retire after it settles.
    nextRetirementAt = now() + intervalMs;
    const run = () => sweep()
      .then(retireWhenDue)
      .then(flushUsage)
      .catch(error => log.warn?.(`[audio-cache] Sweep failed: ${error.message}`));
    timer = setInterval(run, intervalMs);
    timer.unref?.();
    setTimeout(run, 30 * 1000).unref?.();
  }

  async function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    await flushUsage();
  }

  return {
    diskSpace, scan, sweep, retire: retireNow, ensureWritableSpace, recordUse, touchUse, retain, holdForPlayback, flushUsage, start, stop, reclaimableBytes
  };
}

// Every route that serves or prepares one chapter's audio names it as
// /api/<audio route>/:bookId/:chapterIndex.
const AUDIO_USE_PATH = /^\/api\/(?:audio(?:-[a-z]+)?|chunks|offline\/audio|voice-cache)\/([^/]+)\/(\d+)(?:\/|$)/;

// Answers a route gives only after it found the book and the chapter.
function chapterResolvedStatus(status) {
  return (status >= 200 && status < 400) || status === 409 || status === 410 || status === 425;
}

/**
 * Express middleware that records a chapter's use for the cache sweep. A new
 * entry needs a registered route that resolved the chapter: recording before
 * routing let any matching path (an unknown route, book or chapter) add an
 * entry that was kept and rewritten for a year.
 */
function createAudioUseRecorder(budget, { isSafeBookId = () => true } = {}) {
  return (req, res, next) => {
    const match = req.path.match(AUDIO_USE_PATH);
    if (match && isSafeBookId(match[1])) {
      const bookId = match[1];
      const chapterIndex = Number(match[2]);
      // A chapter already on record stays fresh while this request runs.
      budget.touchUse(bookId, chapterIndex);
      // 'close' also fires when the listener drops a media response early.
      res.once('close', () => {
        if (req.route && res.headersSent && chapterResolvedStatus(res.statusCode)) {
          budget.recordUse(bookId, chapterIndex);
        }
      });
    }
    next();
  };
}

module.exports = {
  AUDIO_USE_PATH,
  createAudioCacheBudget,
  createAudioUseRecorder,
  insufficientStorageError,
  TOP_LEVEL_AUDIO
};
