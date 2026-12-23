'use strict';

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { MASTERING_POLICY } = require('./audio-quality');
const {
  captureStderr,
  createOutputPacer,
  decodeInto,
  killChild,
  pcmBytesForSeconds,
  waitForChild
} = require('./chapter-audio-stream');

const PLAYLIST_CONTENT_TYPE = 'application/vnd.apple.mpegurl';
// One deadline contract, shared with the client.
//
// The client abandons a media load after CLIENT_LOAD_DEADLINE_MS (kept in sync
// with the exported constant of the same name in
// public/js/single-file-chapter-player.js, and asserted by
// test/test-playback-routes.js). Cancellation here is disconnect-driven:
// servePlaylist aborts the session controller on the request's 'aborted' event
// and the response's 'close' event, so a session the client has given up on
// dies within milliseconds and its waiter-less, not-yet-ready state evicts it.
//
// This timeout is therefore not the mechanism that reclaims abandoned work — it
// is the backstop for a socket that never closes (a proxy holding it open). It
// must stay above the client deadline, so a client that is still waiting never
// has its in-flight encoder destroyed underneath it, and low enough that a
// wedged socket cannot hold an ffmpeg process for minutes. It was five minutes,
// which no legitimate client could ever reach.
const CLIENT_LOAD_DEADLINE_MS = 30000;
const HLS_READY_TIMEOUT_MS = CLIENT_LOAD_DEADLINE_MS * 2;
const DEFAULT_MAX_ACTIVE_SESSIONS = 16;
// `ownerKey` includes a client-chosen `owner` component (playback-routes.js),
// so a caller can defeat the single-session-per-owner replacement rule simply
// by varying it. This second cap is keyed on `rateKey` (the authenticated
// account or IP), which the caller does not control, so it holds even when
// `ownerKey` is being cycled specifically to dodge eviction.
const DEFAULT_MAX_ACTIVE_SESSIONS_PER_ACCOUNT = 4;
const DEFAULT_MAX_RETAINED_SESSIONS = 128;
const DEFAULT_MAX_STORAGE_BYTES = 4 * 1024 * 1024 * 1024;
const DEFAULT_STORAGE_ACCESS_LEASE_MS = 2 * 60 * 1000;
const DEFAULT_CREATION_WINDOW_MS = 60 * 1000;
const DEFAULT_MAX_CREATIONS_PER_ACCOUNT = 12;
// Encoded audio a session may hold past the last segment its listener fetched.
// The wall-clock pacer alone let a paused listener's encoder (and its
// narration generation) run hours ahead. iOS fetches segments only while it
// plays, so the feed waits here once this lead is reached. It stays far above
// the initial 30-second burst, so startup never waits on a fetch.
const DEFAULT_MAX_LEAD_SECONDS = 5 * 60;
// An encode started ahead of its playlist request is dropped when nobody asks
// for it. An owner whose player used its stream this recently may still be
// listening, so nothing starts ahead of it.
const PRESTART_CLAIM_MS = 30 * 1000;
const OWNER_LISTENING_MS = 30 * 1000;
// A ready playlist that failed answers 410 to its old URL for this long, or
// until its owner opens another stream. The client's recovery rotates the
// session id, so the tombstone only stops the stale player's own reloads.
const FAILED_PLAYLIST_RETENTION_MS = 12 * 60 * 60 * 1000;
const MAX_FAILED_PLAYLISTS = 1024;
const PCM_BYTES_PER_SECOND = MASTERING_POLICY.sampleRate * MASTERING_POLICY.channels * 2;
const SAFE_SEGMENT = /^(?:init\.mp4|segment-\d{6}\.m4s)$/;
const MEDIA_SEGMENT = /^segment-(\d{6})\.m4s$/;
const SAFE_SESSION = /^[a-f0-9-]{36}$/;

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function statusError(statusCode, message, retryAfterSeconds = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (Number.isInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
    error.retryAfterSeconds = retryAfterSeconds;
    error.retryAfter = retryAfterSeconds;
  }
  return error;
}

function abortError(message = 'HLS playlist request disconnected') {
  return Object.assign(new Error(message), {
    name: 'AbortError',
    code: 'ABORT_ERR'
  });
}

function accountKeyForOwner(ownerKey) {
  const value = String(ownerKey || 'anonymous');
  const tierSeparator = value.lastIndexOf(':');
  if (tierSeparator < 0) return value;
  const withoutTier = value.slice(0, tierSeparator);
  const bookSeparator = withoutTier.lastIndexOf(':');
  return bookSeparator < 0 ? value : withoutTier.slice(0, bookSeparator);
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function cleanupStaleSessionRoots({
  baseDir,
  currentPid = process.pid,
  isProcessAlive = processIsAlive
}) {
  let entries;
  try {
    entries = await fsp.readdir(baseDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const removed = [];
  await Promise.all(entries.map(async entry => {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) return;
    const pid = Number(entry.name);
    if (pid === currentPid || isProcessAlive(pid)) return;
    await fsp.rm(path.join(baseDir, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }));
  return removed;
}

async function directoryBytes(directory) {
  let entries;
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  let total = 0;
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(entryPath);
    else if (entry.isFile()) total += (await fsp.stat(entryPath)).size;
  }
  return total;
}

function hlsEncoderArgs(directory, segmentSeconds) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 's16le',
    '-ar', String(MASTERING_POLICY.sampleRate),
    '-ac', String(MASTERING_POLICY.channels),
    '-i', 'pipe:0',
    '-map_metadata', '-1',
    '-vn',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', String(MASTERING_POLICY.sampleRate),
    '-ac', String(MASTERING_POLICY.channels),
    '-f', 'hls',
    '-hls_time', String(segmentSeconds),
    '-hls_list_size', '0',
    '-hls_playlist_type', 'event',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'init.mp4',
    '-hls_segment_filename', path.join(directory, 'segment-%06d.m4s'),
    '-hls_flags', 'independent_segments+temp_file',
    path.join(directory, 'index.m3u8')
  ];
}

function rewritePlaylist(playlist, sessionId) {
  const route = fileName => (
    `/api/audio-hls-segment/${encodeURIComponent(sessionId)}/${encodeURIComponent(fileName)}`
  );
  const rewritten = String(playlist)
    .replace(/URI="([^"]+)"/g, (_match, fileName) => `URI="${route(fileName)}"`)
    .split('\n')
    .map(line => line && !line.startsWith('#') ? route(line) : line)
    .join('\n');
  if (rewritten.includes('#EXT-X-START:')) return rewritten;
  return rewritten.replace(
    /(#EXT-X-PLAYLIST-TYPE:EVENT\n)/,
    '$1#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n'
  );
}

function firstAudioDiagnostics(source) {
  try {
    const details = typeof source.firstAudioDiagnostics === 'function'
      ? source.firstAudioDiagnostics()
      : source.firstAudioDiagnostics;
    return details && typeof details === 'object' ? details : null;
  } catch {
    return null;
  }
}

// One log line per first segment. Carries stage timings and cache state only:
// no book, chapter text or account identifiers.
function formatFirstSegmentLog({ waitedMs, stages, source, backgroundWorkInFlight } = {}) {
  const parts = [];
  if (stages) {
    const admit = Number.isFinite(stages.admitMs) ? `admit ${stages.admitMs}ms, ` : '';
    parts.push(
      `${admit}prepare ${stages.prepareMs}ms, first chunk ${stages.firstChunkMs}ms, encode ${stages.encodeMs}ms`
    );
  }
  if (source?.origin === 'final') {
    parts.push('source final file');
  } else if (source?.origin === 'chunks') {
    parts.push(
      `source chunks start=${source.startChunkStatus} ready=${source.readyChunks}/${source.totalChunks}` +
      `${source.seek ? ' seek' : ''}`
    );
  }
  if (source?.voiceId) parts.push(`voice ${source.voiceId}`);
  if (source?.tier) parts.push(`tier ${source.tier}`);
  if (backgroundWorkInFlight) parts.push('TTS generation already in flight');
  return `[playback] first HLS segment in ${waitedMs}ms${parts.length ? ` (${parts.join('; ')})` : ''}`;
}

function createHlsAudioStreamer({
  serveAudioFile,
  spawnProcess = spawn,
  rootDir = path.join(os.tmpdir(), 'xandrio-hls', String(process.pid)),
  segmentSeconds = 4,
  readyTimeoutMs = HLS_READY_TIMEOUT_MS,
  maxActiveSessions = positiveInteger(
    process.env.XANDRIO_HLS_MAX_ACTIVE_SESSIONS,
    DEFAULT_MAX_ACTIVE_SESSIONS
  ),
  maxActiveSessionsPerAccount = positiveInteger(
    process.env.XANDRIO_HLS_MAX_ACTIVE_SESSIONS_PER_ACCOUNT,
    DEFAULT_MAX_ACTIVE_SESSIONS_PER_ACCOUNT
  ),
  maxRetainedSessions = DEFAULT_MAX_RETAINED_SESSIONS,
  maxStorageBytes = positiveInteger(
    process.env.XANDRIO_HLS_MAX_STORAGE_BYTES,
    DEFAULT_MAX_STORAGE_BYTES
  ),
  storageAccessLeaseMs = DEFAULT_STORAGE_ACCESS_LEASE_MS,
  creationWindowMs = DEFAULT_CREATION_WINDOW_MS,
  maxCreationsPerAccount = DEFAULT_MAX_CREATIONS_PER_ACCOUNT,
  maxLeadSeconds = positiveInteger(
    process.env.XANDRIO_HLS_MAX_LEAD_SECONDS,
    DEFAULT_MAX_LEAD_SECONDS
  ),
  prestartClaimMs = PRESTART_CLAIM_MS,
  maintenanceIntervalMs = 60 * 1000,
  // Diagnostics hook: called once per session when its first HLS segment
  // exists. Instrumentation only — nothing here changes scheduling. Reports
  // the whole wait from admission plus its stages and the source's own
  // first-audio attribution, so a slow start can be traced to one stage.
  onFirstSegment = null,
  // Reports whether non-background TTS work was already running when a session
  // was admitted, so a slow first segment can be attributed rather than guessed.
  backgroundWorkProbe = null,
  now = Date.now
} = {}) {
  if (typeof serveAudioFile !== 'function') {
    throw new TypeError('createHlsAudioStreamer requires serveAudioFile');
  }

  const sessionsByKey = new Map();
  const sessionsById = new Map();
  const sessionsByOwner = new Map();
  // Readiness can reject before source setup stops. Retain its physical
  // capacity separately from the mappings removed when a session is evicted.
  const preparingSessions = new Set();
  const encodingSessions = new Set();
  const creationWindows = new Map();
  // key -> { ownerKey, expiresAt } for ready playlists that failed.
  const failedPlaylists = new Map();
  const rootName = path.basename(rootDir);
  const rootPid = /^\d+$/.test(rootName) ? Number(rootName) : null;
  const startupCleanupPromise = rootPid === null
    ? Promise.resolve([])
    : cleanupStaleSessionRoots({
        baseDir: path.dirname(rootDir),
        currentPid: rootPid
      }).catch(() => []);
  let maintenancePromise = null;
  let maintenanceTimer = null;
  let disposed = false;
  const resolvedStorageAccessLeaseMs = Number.isFinite(Number(storageAccessLeaseMs))
    ? Math.max(0, Number(storageAccessLeaseMs))
    : DEFAULT_STORAGE_ACCESS_LEASE_MS;
  // Below three segments the first playlist write could wait on a fetch that
  // needs that playlist.
  const resolvedMaxLeadSeconds = Math.max(
    segmentSeconds * 3,
    Number(maxLeadSeconds) || DEFAULT_MAX_LEAD_SECONDS
  );

  // An EVENT playlist is append-only. Once a URL has served a ready playlist,
  // a failure must not be followed by a new encode from the original offset
  // under that same URL; the player is told to rebuild instead.
  function recordFailedPlaylist(session) {
    failedPlaylists.delete(session.key);
    failedPlaylists.set(session.key, {
      ownerKey: session.ownerKey,
      expiresAt: now() + FAILED_PLAYLIST_RETENTION_MS
    });
    while (failedPlaylists.size > MAX_FAILED_PLAYLISTS) {
      failedPlaylists.delete(failedPlaylists.keys().next().value);
    }
  }

  function playlistFailed(key) {
    const failure = failedPlaylists.get(key);
    if (!failure) return false;
    if (failure.expiresAt > now()) return true;
    failedPlaylists.delete(key);
    return false;
  }

  // Record a ready session's failure, then refuse its URL.
  function assertPlaylistUsable(key, session) {
    if (session?.error && session.ready && !session.evicted) recordFailedPlaylist(session);
    if (!playlistFailed(key)) return;
    if (session) void evictSession(session);
    throw statusError(410, 'HLS playback session failed');
  }

  function leadSeconds(session) {
    return session.encodedSeconds - session.fetchedSeconds;
  }

  function notifyFetchProgress(session) {
    for (const resolve of session.fetchWaiters) resolve();
    session.fetchWaiters.clear();
  }

  // Resolves on the next segment fetch; rejects when the signal aborts.
  function nextFetch(session, signal) {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        session.fetchWaiters.delete(done);
        reject(abortError('HLS session was cancelled'));
      };
      const done = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      if (signal?.aborted) return onAbort();
      session.fetchWaiters.add(done);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function waitForLeadBelow(session, seconds, signal) {
    while (leadSeconds(session) >= seconds) await nextFetch(session, signal);
  }

  function removeSessionMappings(session) {
    sessionsById.delete(session.id);
    if (sessionsByKey.get(session.key) === session) sessionsByKey.delete(session.key);
    if (sessionsByOwner.get(session.ownerKey) === session) sessionsByOwner.delete(session.ownerKey);
  }

  function evictSession(session) {
    if (!session || session.evicted) return session?.cleanupPromise || Promise.resolve();
    // A live playlist evicted under its player (account cap, storage,
    // capacity reclaim) is a failure to that player like any other: its next
    // poll gets 410 and it rebuilds from its real position, not a new encode
    // from the original offset under the same URL. A completed playlist has
    // ENDLIST, so its player never polls it again.
    if (session.ready && session.running && !disposed) recordFailedPlaylist(session);
    session.evicted = true;
    removeSessionMappings(session);
    if (session.running) session.controller.abort();
    const initialCleanup = fsp.rm(session.directory, { recursive: true, force: true });
    session.cleanupPromise = initialCleanup;
    initialCleanup.catch(() => {});
    session.backendCompletion = (async () => {
      // The readiness race is not a backend-completion promise. A source may
      // ignore cancellation, or finish creating its directory after eviction.
      await session.preparationPromise?.catch(() => {});
      await session.runPromise?.catch(() => {});
      await initialCleanup.catch(() => {});
      await fsp.rm(session.directory, { recursive: true, force: true });
    })();
    session.backendCompletion.catch(() => {});
    return session.cleanupPromise;
  }

  function touch(session) {
    if (session.evicted) return;
    session.lastAccessAt = now();
  }

  function pruneCreationWindows(timestamp = now()) {
    const cutoff = timestamp - creationWindowMs;
    for (const [accountKey, timestamps] of creationWindows) {
      const retained = timestamps.filter(value => value > cutoff);
      if (retained.length) creationWindows.set(accountKey, retained);
      else creationWindows.delete(accountKey);
    }
  }

  function creationRateKey(ownerKey, rateKey) {
    return String(rateKey || accountKeyForOwner(ownerKey));
  }

  function assertCreationAllowed(ownerKey, rateKey) {
    if (maxCreationsPerAccount <= 0 || creationWindowMs <= 0) return;
    const timestamp = now();
    pruneCreationWindows(timestamp);
    const timestamps = creationWindows.get(creationRateKey(ownerKey, rateKey)) || [];
    if (timestamps.length >= maxCreationsPerAccount) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((timestamps[0] + creationWindowMs - timestamp) / 1000)
      );
      throw statusError(429, 'Too many HLS playback sessions started', retryAfterSeconds);
    }
  }

  function recordCreation(ownerKey, rateKey) {
    if (maxCreationsPerAccount <= 0 || creationWindowMs <= 0) return;
    const accountKey = creationRateKey(ownerKey, rateKey);
    const timestamps = creationWindows.get(accountKey) || [];
    timestamps.push(now());
    creationWindows.set(accountKey, timestamps);
  }

  async function maintain() {
    if (maintenancePromise) return maintenancePromise;
    maintenancePromise = (async () => {
      await startupCleanupPromise;
      pruneCreationWindows(now());
      const cleanup = [];
      const inactive = [...sessionsById.values()]
        .filter(session => !session.running)
        .sort((left, right) => right.lastAccessAt - left.lastAccessAt);
      const retainedSet = new Set(
        inactive.slice(0, Math.max(0, maxRetainedSessions))
      );
      for (const session of inactive) {
        if (!retainedSet.has(session)) cleanup.push(evictSession(session));
      }

      if (maxStorageBytes > 0) {
        const sessions = [...sessionsById.values()];
        const sizes = await Promise.all(sessions.map(async session => ({
          session,
          bytes: await directoryBytes(session.directory)
        })));
        let totalBytes = sizes.reduce((sum, item) => sum + item.bytes, 0);
        // `running` describes the encoder, not the listener: a completed
        // session may still be playing, while an abandoned encoder may remain
        // running. Playlist and segment reads refresh lastAccessAt, so protect
        // recently accessed sessions and let quota cleanup reclaim either kind
        // after the lease expires. This can exceed the cap while requests keep
        // retained sessions in active use, but does not strand a live
        // playlist or exempt a stalled encoder forever.
        const oldestFirst = sizes
          .filter(item => (
            item.session.waiters === 0 &&
            now() - item.session.lastAccessAt >= resolvedStorageAccessLeaseMs
          ))
          .sort((left, right) => left.session.lastAccessAt - right.session.lastAccessAt);
        for (const item of oldestFirst) {
          if (totalBytes <= maxStorageBytes) break;
          totalBytes -= item.bytes;
          cleanup.push(evictSession(item.session));
        }
      }
      await Promise.all(cleanup);
    })().finally(() => {
      maintenancePromise = null;
    });
    return maintenancePromise;
  }

  function occupiedSlots() {
    return new Set([
      ...[...sessionsById.values()].filter(session => session.running),
      ...preparingSessions,
      ...encodingSessions
    ]);
  }

  function createSession(key, ownerKey, rateKey, createSource, requestedAt = null, bookId = null) {
    const prior = ownerKey ? sessionsByOwner.get(ownerKey) : null;
    assertCreationAllowed(ownerKey, rateKey);
    const accountKey = creationRateKey(ownerKey, rateKey);
    // A seek/chapter replacement must cancel its old transport even when
    // capacity is full. Its physical work remains counted until it settles.
    if (prior && prior.key !== key) void evictSession(prior);
    // The owner has moved to another stream, so its old player no longer
    // polls a failed URL; that tuple may be loaded fresh again.
    if (ownerKey) {
      for (const [failedKey, failure] of failedPlaylists) {
        if (failure.ownerKey === ownerKey && failedKey !== key) failedPlaylists.delete(failedKey);
      }
    }
    const activeSessions = occupiedSlots();
    if (activeSessions.size >= maxActiveSessions) {
      // An encoder held at its lead limit costs nothing while its listener is
      // paused, but would otherwise keep its slot until that listener returns.
      // Under pressure, reclaim the longest-idle one; its listener rebuilds
      // from the real position on the 410 that follows. Its slot frees when
      // it settles, so this request still asks for a retry.
      const stale = [...activeSessions]
        .filter(session => (
          session.holding && !session.evicted && session.waiters === 0 &&
          now() - session.lastAccessAt >= resolvedStorageAccessLeaseMs
        ))
        .sort((left, right) => left.lastAccessAt - right.lastAccessAt)[0];
      if (stale) void evictSession(stale);
      throw statusError(503, 'HLS playback capacity is temporarily full');
    }
    // Count retained preparations together with mapped encoders. Only evict
    // encoders whose preparation finished: cancelling a pending source does
    // not free its physical capacity until that source actually settles.
    let accountEvictions = [];
    if (maxActiveSessionsPerAccount > 0) {
      const accountActive = [...activeSessions].filter(session => (
        session.accountKey === accountKey
      ));
      const overflow = accountActive.length - maxActiveSessionsPerAccount + 1;
      if (overflow > 0) {
        if (accountActive.some(session => session.evicted)) {
          // An account eviction is already freeing capacity. Retries from
          // any device must wait rather than cancelling another listener.
          throw statusError(503, 'HLS playback capacity is temporarily full');
        }
        const cancellable = accountActive.filter(session => (
          session.running && !session.evicted && !preparingSessions.has(session)
        )).sort((left, right) => left.lastAccessAt - right.lastAccessAt);
        if (cancellable.length < overflow) {
          throw statusError(503, 'HLS source preparation capacity is temporarily full');
        }
        accountEvictions = cancellable.slice(0, overflow);
      }
    }
    for (const session of accountEvictions) void evictSession(session);
    if (accountEvictions.some(session => encodingSessions.has(session))) {
      // A cancelled encoder can still have an input awaiting uncancellable
      // narration work. Let a retry claim its slot only after both tasks stop.
      throw statusError(503, 'HLS playback capacity is temporarily full');
    }
    recordCreation(ownerKey, rateKey);
    const id = crypto.randomUUID();
    const directory = path.join(rootDir, id);
    const session = {
      id,
      key,
      ownerKey,
      accountKey,
      // The book whose chapters this encode spans, so a rebuild can retire it.
      bookId,
      directory,
      playlistPath: path.join(directory, 'index.m3u8'),
      createdAt: now(),
      // When the first request for this session arrived, before admission.
      requestedAt: null,
      lastAccessAt: now(),
      running: true,
      ready: false,
      waiters: 0,
      evicted: false,
      cleanupPromise: null,
      backendCompletion: null,
      error: null,
      controller: new AbortController(),
      readyPromise: null,
      preparationPromise: null,
      runPromise: null,
      // Seconds of audio fed to the encoder, and the media time at the end of
      // the furthest segment a listener has fetched.
      encodedSeconds: 0,
      fetchedSeconds: 0,
      fetchWaiters: new Set(),
      holding: false,
      // Whether a playlist request has asked for this session.
      claimed: true,
      backgroundWorkAtAdmission: (() => {
        try { return Boolean(backgroundWorkProbe?.()); } catch { return false; }
      })()
    };
    session.requestedAt = Number.isFinite(requestedAt) ? Math.min(requestedAt, session.createdAt) : session.createdAt;
    sessionsByKey.set(key, session);
    sessionsById.set(id, session);
    if (ownerKey) sessionsByOwner.set(ownerKey, session);

    // The startup deadline includes source preparation, which can wait on
    // storage or generation before an encoder exists. Eviction must also
    // release playlist waiters while that preparation is still pending.
    const readinessTimeout = setTimeout(() => {
      session.controller.abort(new Error('Timed out waiting for the first HLS audio segment'));
    }, readyTimeoutMs);
    readinessTimeout.unref?.();
    let onReadinessAbort;
    const readinessAborted = new Promise((_, reject) => {
      onReadinessAbort = () => reject(session.controller.signal.reason || abortError());
      session.controller.signal.addEventListener('abort', onReadinessAbort, { once: true });
    });
    preparingSessions.add(session);
    session.preparationPromise = (async () => {
      await startupCleanupPromise;
      if (session.controller.signal.aborted) throw abortError('HLS session was cancelled');
      await fsp.mkdir(directory, { recursive: true });
      if (session.controller.signal.aborted) {
        // mkdir can finish after eviction has already removed the directory.
        await fsp.rm(directory, { recursive: true, force: true });
        throw abortError('HLS session was cancelled');
      }
      const source = await createSource(session.controller.signal);
      if (session.controller.signal.aborted) throw abortError('HLS session was cancelled');
      const timing = { sourceReadyAt: now(), firstInputAt: null };
      const encoder = spawnProcess('ffmpeg', hlsEncoderArgs(directory, segmentSeconds), {
        stdio: ['pipe', 'ignore', 'pipe']
      });
      const stderr = captureStderr(encoder);
      const exit = waitForChild(
        encoder,
        'HLS audio encoder',
        stderr,
        session.controller.signal
      );
      const abort = () => killChild(encoder);
      session.controller.signal.addEventListener('abort', abort, { once: true });

      const pacing = source.outputPacing || {
        burstAudioSeconds: 30,
        realtimeMultiplier: 4
      };
      const wallClockPace = createOutputPacer({ format: 'wav', ...pacing });
      const pace = async byteLength => {
        await wallClockPace(byteLength);
        session.encodedSeconds += byteLength / PCM_BYTES_PER_SECOND;
        if (leadSeconds(session) <= resolvedMaxLeadSeconds) return;
        session.holding = true;
        try {
          while (leadSeconds(session) > resolvedMaxLeadSeconds) {
            await nextFetch(session, session.controller.signal);
          }
        } finally {
          session.holding = false;
        }
      };
      // Lets the source tell urgent narration from narration the listener
      // will not reach for minutes.
      const transport = {
        leadSeconds: () => leadSeconds(session),
        waitForLeadBelow: (seconds, signal) => waitForLeadBelow(session, seconds, signal)
      };
      const skipState = {
        remaining: pcmBytesForSeconds(
          source.decodeStartOffsetSeconds ?? source.startOffsetSeconds
        )
      };
      const input = (async () => {
        for await (const inputItem of source.iterateInputs(session.controller.signal, transport)) {
          if (timing.firstInputAt === null) timing.firstInputAt = now();
          const descriptor = typeof inputItem === 'string'
            ? { path: inputItem }
            : inputItem;
          const skipBefore = skipState.remaining;
          const pcmBytes = await decodeInto(
            descriptor.path,
            encoder,
            session.controller.signal,
            spawnProcess,
            { pace, skipState, seekable: descriptor.seekable === true }
          );
          const skippedPcmBytes = skipBefore - skipState.remaining;
          source.onInputDecoded?.(descriptor, pcmBytes, { skippedPcmBytes });
          if (descriptor.lastInChapter && descriptor.chapterIndex === source.chapterIndex) {
            skipState.remaining = 0;
          }
        }
        encoder.stdin.end();
      })();

      encodingSessions.add(session);
      session.runPromise = Promise.all([input, exit])
        .catch(async error => {
          session.error = error;
          if (session.ready && !session.evicted) recordFailedPlaylist(session);
          // Promise.all rejects as soon as either side fails. The other side
          // can still be waiting for a narration chunk, so cancel its source
          // before marking the session stopped.
          session.controller.abort();
          await Promise.allSettled([input, exit]);
        })
        .finally(() => {
          session.running = false;
          session.controller.signal.removeEventListener('abort', abort);
          killChild(encoder);
          if (!encoder.stdin.destroyed) encoder.stdin.destroy();
          encodingSessions.delete(session);
        });

      const startedAt = now();
      const deadline = startedAt + readyTimeoutMs;
      while (now() < deadline) {
        if (session.error) throw session.error;
        try {
          const stat = await fsp.stat(session.playlistPath);
          if (stat.size > 0) {
            session.ready = true;
            // Time to first segment is the number that decides whether the TTS
            // priority inversion is worth acting on. Measurement only — no
            // scheduling behaviour changes on it. See the thresholds recorded
            // in the incident plan before proposing preemption.
            //
            // Isolated deliberately: a diagnostic hook that throws must never
            // reject readiness or evict a session a listener is waiting on.
            try {
              const readyAt = now();
              const firstInputAt = timing.firstInputAt ?? readyAt;
              onFirstSegment?.({
                key: session.key,
                // From the first request, so admission (runway and seek
                // checks) and source preparation are both included.
                waitedMs: readyAt - session.requestedAt,
                stages: {
                  // Runway and seek checks before the session existed.
                  admitMs: session.createdAt - session.requestedAt,
                  // Tier selection, manifest and seek planning.
                  prepareMs: timing.sourceReadyAt - session.createdAt,
                  // Waiting for the first narration chunk or final file.
                  firstChunkMs: Math.max(0, firstInputAt - timing.sourceReadyAt),
                  // Decode, encode and the first playlist write.
                  encodeMs: Math.max(0, readyAt - firstInputAt)
                },
                source: firstAudioDiagnostics(source),
                backgroundWorkInFlight: Boolean(session.backgroundWorkAtAdmission)
              });
            } catch (diagnosticError) {
              console.warn(`HLS first-segment diagnostic failed: ${diagnosticError.message}`);
            }
            return session;
          }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      session.controller.abort();
      throw new Error('Timed out waiting for the first HLS audio segment');
    })().finally(() => preparingSessions.delete(session));
    session.readyPromise = Promise.race([session.preparationPromise, readinessAborted]).catch(error => {
      session.error = error;
      session.controller.abort();
      session.running = false;
      if (!session.evicted) void evictSession(session);
      throw error;
    }).finally(() => {
      clearTimeout(readinessTimeout);
      session.controller.signal.removeEventListener('abort', onReadinessAbort);
    });
    session.readyPromise.catch(() => {});

    return session;
  }

  async function sessionFor(key, ownerKey, rateKey, createSource, signal = null, admit = null, bookId = null) {
    // Storage maintenance scans every retained segment. Run it on the
    // maintenance timer (or explicitly), not on each playlist refresh: a
    // long session can contain thousands of files. Admission limits remain
    // synchronous in createSession.
    const requestedAt = now();
    let session = sessionsByKey.get(key);
    // Only a session that failed before its first playlist may be recreated
    // under the same URL. A ready one has already published segments.
    assertPlaylistUsable(key, session);
    if (session?.error) {
      void evictSession(session);
      session = null;
    }
    if (!session) {
      if (signal?.aborted) throw abortError();
      // Readiness/seek planning is an admission check, not playlist polling
      // work. Run it before charging a creation slot or replacing the owner.
      await admit?.();
      if (signal?.aborted) throw abortError();
      // Another request can admit this identity while the gate is pending.
      session = sessionsByKey.get(key);
      assertPlaylistUsable(key, session);
      if (session?.error) {
        void evictSession(session);
        session = null;
      }
      if (!session) session = createSession(key, ownerKey, rateKey, createSource, requestedAt, bookId);
    }
    session.claimed = true;
    session.waiters += 1;
    let disconnected = false;
    let onAbort;
    const disconnectedPromise = signal
      ? new Promise((_, reject) => {
          onAbort = () => {
            disconnected = true;
            reject(abortError());
          };
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        })
      : null;
    try {
      await (disconnectedPromise
        ? Promise.race([session.readyPromise, disconnectedPromise])
        : session.readyPromise);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      session.waiters = Math.max(0, session.waiters - 1);
      if (disconnected && !session.ready && session.waiters === 0) {
        void evictSession(session);
        await session.backendCompletion;
      }
    }
    touch(session);
    return session;
  }

  /**
   * Start encoding a stream the player is about to request, so its playlist
   * request joins an encode under way instead of waiting for all of it. Only a
   * head start: it never replaces a stream that may be playing, it always
   * leaves a free slot for the stream the player really asks for, and a refusal
   * leaves the playlist request to start its own encode and report the reason.
   */
  function prestart({ key, ownerKey, rateKey, bookId = null, createSource }) {
    const prior = sessionsByOwner.get(ownerKey);
    if (disposed || sessionsByKey.has(key) || playlistFailed(key)) return false;
    if (prior && now() - prior.lastAccessAt < OWNER_LISTENING_MS) return false;
    const occupied = [...occupiedSlots()];
    const accountKey = creationRateKey(ownerKey, rateKey);
    // Half of the account's starts stay for streams its players ask for.
    if (maxCreationsPerAccount > 0
      && (creationWindows.get(accountKey) || []).filter(at => at > now() - creationWindowMs).length >= maxCreationsPerAccount / 2) return false;
    if (occupied.length + 1 >= maxActiveSessions) return false;
    if (maxActiveSessionsPerAccount > 0
      && occupied.filter(session => session.accountKey === accountKey).length + 1 >= maxActiveSessionsPerAccount) return false;
    let session;
    try {
      session = createSession(key, ownerKey, rateKey, createSource, null, bookId);
    } catch {
      return false;
    }
    session.claimed = false;
    const timer = setTimeout(() => {
      if (!session.claimed) void evictSession(session);
    }, prestartClaimMs);
    timer.unref?.();
    return true;
  }

  async function servePlaylist(req, res, {
    key,
    ownerKey = null,
    rateKey = null,
    bookId = null,
    createSource,
    admit = null
  }) {
    const requestController = new AbortController();
    const disconnect = () => requestController.abort();
    req.once?.('aborted', disconnect);
    res.once?.('close', disconnect);
    let session;
    try {
      session = await sessionFor(
        key,
        ownerKey,
        rateKey,
        createSource,
        requestController.signal,
        admit,
        bookId
      );
    } catch (error) {
      if (requestController.signal.aborted) {
        // sessionFor has detached this waiter and cancelled an abandoned
        // session. Complete the request's permit lifecycle even though its
        // socket closed before a playlist response could be written.
        if (!res.writableEnded) res.end();
        return;
      }
      if (error.statusCode === 410 && !res.headersSent) {
        res.set('Cache-Control', 'no-store');
        return res.status(410).json({ error: error.message });
      }
      if ((error.statusCode === 429 || error.statusCode === 503) && !res.headersSent) {
        if (error.retryAfterSeconds) {
          res.set('Retry-After', String(error.retryAfterSeconds));
        }
        return res.status(error.statusCode).json({ error: error.message });
      }
      throw error;
    } finally {
      req.off?.('aborted', disconnect);
      res.off?.('close', disconnect);
    }
    const playlist = rewritePlaylist(
      await fsp.readFile(session.playlistPath, 'utf8'),
      session.id
    );
    const body = Buffer.from(playlist);
    res.status(200);
    res.set({
      'Cache-Control': 'no-store',
      'Content-Length': String(body.length),
      'Content-Type': PLAYLIST_CONTENT_TYPE,
      'X-Accel-Buffering': 'no'
    });
    res.end(body);
  }

  async function serveSegment(req, res, sessionId, fileName) {
    if (!SAFE_SESSION.test(sessionId) || !SAFE_SEGMENT.test(fileName)) {
      return res.status(400).json({ error: 'Invalid HLS segment identifier' });
    }
    const session = sessionsById.get(sessionId);
    // Two different failures used to share one status code, and the difference
    // matters to the player. A segment that is merely not written yet is
    // transient — the encoder is still running and the next poll will find it.
    // A session that no longer exists is permanent: its directory was removed,
    // so every remaining segment of that stream is gone too.
    // Reporting the second as 404 let a player that resumed after a long pause
    // retry a stream that could never come back, which is how an iOS listener
    // ended up in silence with the client still polling (see the stall
    // watchdog in public/js/single-file-chapter-player.js). 410 says "stop
    // retrying this stream and rebuild it" and shows up in the access log as
    // exactly that.
    if (!session) return res.status(410).json({ error: 'HLS playback session expired' });
    touch(session);
    const filePath = path.join(session.directory, fileName);
    try {
      await fsp.access(filePath);
    } catch {
      if (session.error) {
        return res.status(410).json({ error: 'HLS playback session failed' });
      }
      return res.status(404).json({ error: 'HLS segment not ready' });
    }
    // The listener's progress is what releases a held encoder.
    const segment = MEDIA_SEGMENT.exec(fileName);
    if (segment) {
      const fetchedSeconds = (Number(segment[1]) + 1) * segmentSeconds;
      if (fetchedSeconds > session.fetchedSeconds) {
        session.fetchedSeconds = fetchedSeconds;
        notifyFetchProgress(session);
      }
    }
    return serveAudioFile(req, res, filePath);
  }

  // A chapter rebuild renumbers the book under every live encode of it. Each
  // listener gets 410 on its next poll or segment and reloads at its own
  // position, instead of hearing chapters the book no longer has.
  async function evictBook(bookId) {
    const sessions = [...new Set([...sessionsById.values(), ...preparingSessions, ...encodingSessions])]
      .filter(session => session.bookId === bookId);
    for (const session of sessions) {
      // A request still waiting for the first segment gets the same answer.
      if (!session.evicted) session.controller.abort(statusError(410, 'HLS playback session ended: the book changed'));
    }
    await Promise.all(sessions.map(evictSession));
    return sessions.length;
  }

  async function dispose() {
    disposed = true;
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    maintenanceTimer = null;
    await Promise.all([...new Set([...sessionsById.values(), ...preparingSessions, ...encodingSessions])].map(evictSession));
    await fsp.rm(rootDir, { recursive: true, force: true });
    sessionsByKey.clear();
    sessionsById.clear();
    sessionsByOwner.clear();
    creationWindows.clear();
    failedPlaylists.clear();
  }

  if (maintenanceIntervalMs > 0) {
    maintenanceTimer = setInterval(() => {
      if (!disposed) void maintain().catch(() => {});
    }, maintenanceIntervalMs);
    maintenanceTimer.unref?.();
  }

  return {
    prestart,
    servePlaylist,
    serveSegment,
    evictBook,
    dispose,
    maintain,
    sessionsByKey,
    sessionsById,
    limits: {
      maxActiveSessions,
      maxActiveSessionsPerAccount,
      maxCreationsPerAccount,
      maxRetainedSessions,
      maxStorageBytes,
      maxLeadSeconds: resolvedMaxLeadSeconds,
      storageAccessLeaseMs: resolvedStorageAccessLeaseMs
    }
  };
}

module.exports = {
  DEFAULT_MAX_ACTIVE_SESSIONS,
  DEFAULT_MAX_LEAD_SECONDS,
  accountKeyForOwner,
  cleanupStaleSessionRoots,
  createHlsAudioStreamer,
  formatFirstSegmentLog,
  hlsEncoderArgs,
  rewritePlaylist
};
