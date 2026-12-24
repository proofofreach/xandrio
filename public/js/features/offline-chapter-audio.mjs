/**
 * One chapter's audio: ask the server to prepare it, fetch it, prove its bytes
 * against the server's identity, and store it. Knows nothing of titles.
 */

import { telemetryMark } from '../admin-telemetry.mjs';
import { API_BASE, apiSend } from '../api.js';
import { createSha256 } from '../util/sha256-stream.mjs';
import { watchTransfer } from './offline-deadline.mjs';
import { OFFLINE_BODY_VERIFICATION_VERSION, offlineAudioRequest } from './offline-store.mjs';

const OFFLINE_CONTENT_HASH_HEADER = 'X-Xandrio-Content-SHA256';
const DOWNLOAD_PREPARE_TIMEOUT_MS = 30 * 60 * 1000;
const DOWNLOAD_RETRY_DELAYS_MS = [0, 350, 1000];
// Waiting for a chapter to be narrated used to mean a status request every
// 1.5 seconds for as long as DOWNLOAD_PREPARE_TIMEOUT_MS allows — up to 1200
// requests for one chapter, all of them landing on the same server that is
// trying to generate the audio. Poll quickly while progress is arriving and
// back off when it is not; any real progress resets the interval.
const PREPARE_POLL_MIN_MS = 1500;
const PREPARE_POLL_MAX_MS = 15000;
const PREPARE_POLL_BACKOFF = 1.5;
const MANIFEST_TIMEOUT_MS = 30_000;
const OFFLINE_TRANSFER_SCHEMA_VERSION = 1;
const SHA256_IDENTITY = /^sha256-[a-f0-9]{64}$/;

/**
 * One prepared chapter as the server's transfer descriptor names it. Anything
 * that does not carry a complete identity is treated as not yet prepared:
 * an incomplete descriptor can never authorise a download or a reuse.
 */
function normalizeChapterDescriptor(item, index) {
  if (item?.state === 'empty') return { index, state: 'empty' };
  const size = Number(item?.size);
  const blockSize = Number(item?.blockSize);
  const ready = item?.state === 'ready' &&
    SHA256_IDENTITY.test(String(item.artifactId || '')) &&
    item.contentHash === item.artifactId &&
    Number.isSafeInteger(size) && size > 0 &&
    Number.isSafeInteger(blockSize) && blockSize > 0 &&
    Array.isArray(item.blockHashes) &&
    item.blockHashes.length === Math.ceil(size / blockSize) &&
    item.blockHashes.every(hash => SHA256_IDENTITY.test(String(hash || ''))) &&
    typeof item.variantKey === 'string' && item.variantKey.length > 0;
  if (!ready) return { index, state: item?.state === 'error' ? 'error' : 'pending' };
  return {
    index,
    state: 'ready',
    artifactId: item.artifactId,
    contentHash: item.contentHash,
    etag: typeof item.etag === 'string' && item.etag ? item.etag : `"${item.artifactId}"`,
    size,
    blockSize,
    blockHashes: item.blockHashes.slice(),
    variantKey: item.variantKey,
    url: typeof item.url === 'string' && item.url.startsWith('/api/offline/audio/') ? item.url : ''
  };
}

/**
 * The per-chapter transfer descriptor: which chapters are prepared right now
 * and the exact bytes (size, whole-file and per-block SHA-256) each one is.
 */
export async function fetchTransferManifest(bookId) {
  const manifest = await apiSend(
    'GET',
    `/api/offline/preparation/${encodeURIComponent(bookId)}/manifest`,
    null,
    { timeoutMs: MANIFEST_TIMEOUT_MS }
  );
  if (
    manifest?.schemaVersion !== OFFLINE_TRANSFER_SCHEMA_VERSION ||
    String(manifest.bookId) !== String(bookId) ||
    !Array.isArray(manifest.chapters) ||
    Number(manifest.totalChapters) !== manifest.chapters.length
  ) {
    throw new Error('The server described this title’s audio in an unexpected way');
  }
  const chapters = manifest.chapters.map(normalizeChapterDescriptor);
  return {
    state: String(manifest.state || ''),
    packageVariantKey: String(manifest.packageVariantKey || ''),
    bytesPrepared: Math.max(0, Number(manifest.bytesPrepared) || 0),
    bytesTotal: Math.max(0, Number(manifest.bytesTotal) || 0),
    chapters,
    // Until the server commits the title, its chapters may still be replaced.
    complete: manifest.state === 'ready' && chapters.length > 0 && chapters.every(item => ['ready', 'empty'].includes(item.state))
  };
}

export function preparedChapterCount(transfer) {
  return transfer.chapters.filter(item => ['ready', 'empty'].includes(item.state)).length;
}

function chapterIdentityFromDescriptor(descriptor) {
  return {
    size: descriptor.size,
    contentHash: descriptor.contentHash,
    etag: descriptor.etag,
    variantKey: descriptor.variantKey,
    artifactId: descriptor.artifactId,
    blockSize: descriptor.blockSize,
    blockHashes: descriptor.blockHashes.slice(),
    bodyVerificationVersion: OFFLINE_BODY_VERIFICATION_VERSION
  };
}

export function storedChapterMatches(stored, descriptor) {
  return Boolean(
    stored && descriptor?.state === 'ready' &&
    stored.contentHash === descriptor.contentHash &&
    stored.size === descriptor.size &&
    stored.variantKey === descriptor.variantKey
  );
}

/**
 * Drop exactly the stored chapters the server no longer stands behind: a
 * chapter whose prepared bytes changed, one that is now empty, or one from a
 * different narration package. Every other verified chapter is kept.
 *
 * @returns {number[]} chapter indexes whose stored bytes must be deleted
 */
export function dropChangedChapters(entry, transfer) {
  const dropped = [];
  entry.chapterEntries.forEach((stored, index) => {
    if (!stored) return;
    const descriptor = transfer.chapters[index];
    const stale = !descriptor || descriptor.state === 'empty'
      ? true
      : descriptor.state === 'ready'
        ? !storedChapterMatches(stored, descriptor)
        : Boolean(transfer.packageVariantKey) && stored.variantKey !== transfer.packageVariantKey;
    if (!stale) return;
    entry.chapterEntries[index] = null;
    dropped.push(index);
  });
  entry.bytes = entry.chapterEntries.reduce((sum, chapter) => sum + (Number(chapter?.size) || 0), 0);
  return dropped;
}

/**
 * Stream a stored chapter back out of CacheStorage and check every block
 * against the server's per-block SHA-256. Holds at most one block (1 MiB) in
 * memory, so verification never materialises a whole chapter on iOS.
 */
export async function cachedBodyMatchesDescriptor(response, descriptor, signal = null) {
  if (!response || descriptor?.state !== 'ready') return false;
  const declared = Number(response.headers?.get?.('Content-Length'));
  if (Number.isFinite(declared) && declared > 0 && declared !== descriptor.size) return false;
  const block = new Uint8Array(Math.min(descriptor.blockSize, descriptor.size));
  let filled = 0;
  let blockIndex = 0;
  let received = 0;
  const blockLength = () => Math.min(descriptor.blockSize, descriptor.size - (blockIndex * descriptor.blockSize));
  const consume = async chunk => {
    let offset = 0;
    while (offset < chunk.byteLength) {
      if (blockIndex >= descriptor.blockHashes.length) return false;
      const take = Math.min(blockLength() - filled, chunk.byteLength - offset);
      block.set(chunk.subarray(offset, offset + take), filled);
      filled += take;
      offset += take;
      if (filled === blockLength()) {
        if (await hashBytes(block.subarray(0, filled)) !== descriptor.blockHashes[blockIndex]) return false;
        blockIndex += 1;
        filled = 0;
      }
    }
    return true;
  };
  if (!response.body?.getReader) {
    // Only reached by engines without response streams; none of them is iOS.
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== descriptor.size) return false;
    if (!await consume(bytes)) return false;
    return blockIndex === descriptor.blockHashes.length && filled === 0;
  }
  const reader = response.body.getReader();
  let finished = false;
  try {
    while (true) {
      throwIfDownloadAborted(signal);
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      received += chunk.byteLength;
      if (received > descriptor.size || !await consume(chunk)) return false;
    }
  } finally {
    // Not awaited: cancelling one branch of a teed (cloned) body settles only
    // once every branch is cancelled.
    if (!finished) void reader.cancel().catch(() => {});
  }
  return received === descriptor.size && blockIndex === descriptor.blockHashes.length && filled === 0;
}

function descriptorChangedError(chapterIndex) {
  const error = new Error(`The server replaced the audio for chapter ${chapterIndex + 1}`);
  error.code = 'DESCRIPTOR_CHANGED';
  // Not transient: retrying the same descriptor cannot succeed.
  error.status = 409;
  return error;
}

/**
 * Store one chapter so that it is either complete and verified or absent.
 *
 * CacheStorage commits an entry only after its whole body has been read, so
 * an interrupted transfer leaves nothing behind. The stored body is then
 * re-read and checked block by block before the caller may record it. A
 * chapter that a killed run committed but never recorded is verified in
 * place and adopted instead of being downloaded again.
 */
export async function storeVerifiedChapter({ bookId, descriptor, cache, signal, onProgress = null }) {
  const chapterIndex = descriptor.index;
  const request = offlineAudioRequest(bookId, chapterIndex);
  const identity = chapterIdentityFromDescriptor(descriptor);
  const leftover = await cache.match(request).catch(() => null);
  if (leftover) {
    const stored = contentIdentityFromHeaders(leftover.headers);
    if (
      stored?.contentHash === descriptor.contentHash &&
      stored.size === descriptor.size &&
      await cachedBodyMatchesDescriptor(leftover, descriptor, signal)
    ) {
      onProgress?.(1, { received: descriptor.size, total: descriptor.size });
      return identity;
    }
    await cache.delete(request).catch(() => {});
  }
  const route = descriptor.url ||
    `/api/offline/audio/${encodeURIComponent(bookId)}/${chapterIndex}` +
    `?variant=${encodeURIComponent(descriptor.variantKey)}&artifact=${encodeURIComponent(descriptor.artifactId)}`;
  return retryDownloadOperation(() => withTransferWatch(signal, async watch => {
    const response = await fetch(`${API_BASE}${route}`, {
      signal: watch.signal,
      headers: { 'X-Xandrio-Offline-Download': '1' }
    });
    watch.arrived();
    if (!response.ok) {
      await response.body?.cancel?.().catch?.(() => {});
      if (response.status === 409) throw descriptorChangedError(chapterIndex);
      const error = new Error(`Audio download failed for chapter ${chapterIndex + 1}`);
      error.status = response.status;
      throw error;
    }
    const declared = Number(response.headers.get('Content-Length'));
    const served = response.headers.get(OFFLINE_CONTENT_HASH_HEADER);
    if (
      (Number.isFinite(declared) && declared > 0 && declared !== descriptor.size) ||
      (served && served !== descriptor.contentHash)
    ) {
      await response.body?.cancel?.().catch?.(() => {});
      throw descriptorChangedError(chapterIndex);
    }
    // The stored headers carry the descriptor's identity, so later presence
    // checks and audits can compare without reading the body again.
    const headers = new Headers(response.headers);
    headers.set('Content-Length', String(descriptor.size));
    headers.set(OFFLINE_CONTENT_HASH_HEADER, descriptor.contentHash);
    headers.set('ETag', descriptor.etag);
    if (!headers.get('Content-Type')) headers.set('Content-Type', 'audio/mpeg');
    const streamed = responseStreamWithProgress(response, signal, onProgress, watch);
    await cache.put(request, new Response(streamed.body, { status: 200, headers }));
    const saved = await cache.match(request);
    if (!await cachedBodyMatchesDescriptor(saved, descriptor, signal)) {
      await cache.delete(request).catch(() => {});
      throw Object.assign(
        new Error(`Offline cache verification failed for chapter ${chapterIndex + 1}`),
        { code: 'VERIFICATION_FAILED' }
      );
    }
    onProgress?.(1, { received: descriptor.size, total: descriptor.size });
    return identity;
  }), signal);
}

async function withTransferWatch(signal, run) {
  const watch = watchTransfer(signal);
  try {
    return await run(watch);
  } catch (error) {
    throw watch.explain(error);
  } finally {
    watch.finish();
  }
}

/** The device has no room left: for the audio, or for the record of it. */
export function isStorageFullError(error) {
  return error?.code === 'STORAGE_FULL' || error?.name === 'QuotaExceededError';
}

export function waitingStateForTransfer(transfer) {
  if (transfer.state === 'error') return 'preparation-error';
  if (transfer.state === 'waiting') return 'preparation-waiting';
  return 'preparing';
}

export function downloadAbortError() {
  const error = new Error('Download cancelled');
  error.name = 'AbortError';
  return error;
}

export function throwIfDownloadAborted(signal) {
  if (signal?.aborted) throw downloadAbortError();
}

export function isTransientDownloadError(error) {
  if (isStorageFullError(error)) return false;
  const status = Number(error?.status);
  return !Number.isFinite(status) || status === 408 || status === 425 || status === 429 || status >= 500;
}

function waitForDownloadRetry(delayMs, signal) {
  throwIfDownloadAborted(signal);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(done, delayMs);
    const onAbort = () => done(downloadAbortError());
    function done(error) {
      clearTimeout(timeout);
      signal?.removeEventListener?.('abort', onAbort);
      if (error) reject(error);
      else resolve();
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function retryDownloadOperation(operation, signal) {
  for (let attempt = 0; ; attempt++) {
    throwIfDownloadAborted(signal);
    try {
      return await operation(attempt);
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw downloadAbortError();
      if (!isTransientDownloadError(error) || attempt >= DOWNLOAD_RETRY_DELAYS_MS.length) throw error;
      await waitForDownloadRetry(DOWNLOAD_RETRY_DELAYS_MS[attempt], signal);
    }
  }
}

export async function fetchDownloadResponse(url, signal, errorMessage) {
  return retryDownloadOperation(async () => {
    const response = await fetch(url, { signal });
    if (!response.ok) {
      const error = new Error(errorMessage);
      error.status = response.status;
      throw error;
    }
    return response;
  }, signal);
}

export async function prepareChapter(bookId, chapterIndex, signal, onProgress = null, purpose = 'background') {
  const path = `/api/chunks/${encodeURIComponent(bookId)}/${chapterIndex}/prepare-chapter-audio`;
  const requestPreparation = () => apiSend(
    'POST',
    path,
    purpose === 'offline-download' ? { purpose } : null,
    { signal }
  );
  await retryDownloadOperation(requestPreparation, signal);

  const deadline = Date.now() + DOWNLOAD_PREPARE_TIMEOUT_MS;
  let recoveryAttempts = 0;
  const poll = preparePollBackoff();
  while (Date.now() < deadline) {
    throwIfDownloadAborted(signal);
    const status = await getChapterAudioStatus(bookId, chapterIndex, signal, 'active');
    const total = Math.max(0, Number(status.totalChunks) || 0);
    const ready = Math.max(0, Number(status.readyChunks) || 0);
    const progress = { readyChunks: ready, totalChunks: total };
    if (total > 0) onProgress?.(Math.min(1, ready / total), progress);
    if (status.ready) {
      onProgress?.(1, progress);
      return status;
    }
    if (Number(status.errorChunks) > 0 && recoveryAttempts < 2) {
      recoveryAttempts += 1;
      await retryDownloadOperation(requestPreparation, signal);
      continue;
    }
    if (Number(status.errorChunks) > 0) {
      throw new Error(`Audio generation failed for chapter ${chapterIndex + 1}`);
    }
    await waitForDownloadRetry(poll.next(ready), signal);
  }
  throw new Error(`Timed out preparing chapter ${chapterIndex + 1}`);
}

/** Wait for a chapter's narration, then name the file the network serves it from. */
export async function prepareNetworkChapterUrl(bookId, chapterIndex, signal) {
  const status = await prepareChapter(bookId, chapterIndex, signal);
  return `${API_BASE}${status.url || `/api/audio/${encodeURIComponent(bookId)}/${chapterIndex}`}`;
}

/**
 * Poll interval that stays fast while chunks keep landing and stretches out
 * while they do not. A chapter that is generating steadily is worth watching
 * closely; one that has not moved in a minute is not.
 */
function preparePollBackoff() {
  let delayMs = PREPARE_POLL_MIN_MS;
  let lastReady = -1;
  return {
    next(readyChunks) {
      if (readyChunks !== lastReady) {
        lastReady = readyChunks;
        delayMs = PREPARE_POLL_MIN_MS;
      } else {
        delayMs = Math.min(PREPARE_POLL_MAX_MS, Math.round(delayMs * PREPARE_POLL_BACKOFF));
      }
      return delayMs;
    }
  };
}

export async function getChapterAudioStatus(bookId, chapterIndex, signal, tier = null) {
  const tierQuery = tier ? `?tier=${encodeURIComponent(tier)}` : '';
  const url = `${API_BASE}/api/chunks/${encodeURIComponent(bookId)}/${chapterIndex}/chapter-audio-status${tierQuery}`;
  return retryDownloadOperation(async () => {
    const response = await fetch(url, { signal });
    if (!response.ok) {
      const error = new Error(`Could not check audio for chapter ${chapterIndex + 1}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }, signal);
}

export function canReuseChapter(expected, actual, variantKey) {
  return Boolean(
    expected && expected.variantKey === variantKey &&
    expected.size === actual.size && expected.contentHash === actual.contentHash &&
    (!expected.etag || expected.etag === actual.etag)
  );
}

async function hashBytes(bytes) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Offline cache verification requires Web Crypto support');
  }
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  return `sha256-${Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

// Reads (consumes) the body when it has to be verified. The body is hashed as
// a stream: never cloned, never buffered whole. A clone would tee the stream,
// and the unread branch then holds every byte the hash reads.
export async function contentIdentity(response, { verifyBody = false } = {}) {
  const storedIdentity = contentIdentityFromHeaders(response.headers);
  if (storedIdentity && !verifyBody) return storedIdentity;
  return streamedContentIdentity(response, response.headers.get('ETag') || '');
}

const HASH_YIELD_BYTES = 4 * 1024 * 1024;

function yieldToEventLoop() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

async function streamedContentIdentity(response, etag = '') {
  const startedAt = globalThis.performance?.now?.() ?? Date.now();
  if (!response.body?.getReader) {
    // Engines without response streams; none of them is iOS.
    const bytes = new Uint8Array(await response.arrayBuffer());
    return contentIdentityForBytes(bytes, etag);
  }
  const hash = createSha256();
  const reader = response.body.getReader();
  let size = 0;
  let sinceYield = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      hash.update(chunk);
      size += chunk.byteLength;
      sinceYield += chunk.byteLength;
      if (sinceYield >= HASH_YIELD_BYTES) {
        // Let input, rendering and media callbacks run between slices.
        sinceYield = 0;
        await yieldToEventLoop();
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const contentHash = `sha256-${hash.digestHex()}`;
  telemetryMark('offline:hash', {
    mb: Math.round(size / 104857.6) / 10,
    ms: Math.round((globalThis.performance?.now?.() ?? Date.now()) - startedAt)
  });
  return { size, contentHash, etag };
}

export function contentIdentityFromHeaders(headers) {
  const size = Number(headers.get('Content-Length'));
  const contentHash = headers.get(OFFLINE_CONTENT_HASH_HEADER) || '';
  if (!Number.isInteger(size) || size <= 0 || !/^sha256-[a-f0-9]{64}$/.test(contentHash)) {
    return null;
  }
  return {
    size,
    contentHash,
    etag: headers.get('ETag') || ''
  };
}

// Takes the verified entry's headers only: its body was consumed by the hash.
// A rewrite streams a fresh read of the stored entry back into the cache.
export async function backfillContentIdentity(cache, request, storedHeaders, identity) {
  const storedSize = Number(storedHeaders.get('Content-Length'));
  const storedHash = storedHeaders.get(OFFLINE_CONTENT_HASH_HEADER) || '';
  if (
    Number.isInteger(storedSize) &&
    storedSize > 0 &&
    /^sha256-[a-f0-9]{64}$/.test(storedHash)
  ) return;
  const fresh = await cache.match(request);
  if (!fresh) return;
  const headers = new Headers(fresh.headers);
  headers.set('Content-Length', String(identity.size));
  headers.set(OFFLINE_CONTENT_HASH_HEADER, identity.contentHash);
  await cache.put(request, new Response(fresh.body, {
    status: fresh.status,
    statusText: fresh.statusText,
    headers
  }));
}

async function contentIdentityForBytes(bytes, etag = '') {
  return {
    size: bytes.byteLength,
    contentHash: await hashBytes(bytes),
    etag
  };
}

async function responseBytesWithProgress(response, signal, onProgress) {
  const total = Math.max(0, Number(response.headers.get('Content-Length')) || 0);
  if (!response.body?.getReader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    onProgress?.(0.75, { received: bytes.byteLength, total: bytes.byteLength });
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  while (true) {
    throwIfDownloadAborted(signal);
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    if (total > 0) {
      onProgress?.(Math.min(0.85, (received / total) * 0.85), { received, total });
    }
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onProgress?.(0.85, { received, total: total || received });
  return bytes;
}

function responseStreamWithProgress(response, signal, onProgress, watch = null) {
  if (!response.body?.getReader) return response;
  const total = Math.max(0, Number(response.headers.get('Content-Length')) || 0);
  const reader = response.body.getReader();
  let received = 0;
  const body = new ReadableStream({
    async pull(controller) {
      try {
        throwIfDownloadAborted(signal);
        watch?.waiting();
        const { done, value } = await reader.read();
        watch?.arrived();
        if (done) {
          if (total > 0 && received !== total) {
            throw new Error('Audio download ended before the expected file size');
          }
          onProgress?.(0.9, { received, total: total || received });
          controller.close();
          return;
        }
        received += value.byteLength;
        if (total > 0) {
          onProgress?.(Math.min(0.9, (received / total) * 0.9), { received, total });
        }
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

export async function downloadAndVerifyChapter(cache, cacheRequest, url, signal, chapterIndex, onProgress = null) {
  return retryDownloadOperation(() => withTransferWatch(signal, async watch => {
    const response = await fetch(url, {
      signal: watch.signal,
      headers: { 'X-Xandrio-Offline-Download': '1' }
    });
    watch.arrived();
    if (!response.ok) {
      const error = new Error(`Audio download failed for chapter ${chapterIndex + 1}`);
      error.status = response.status;
      throw error;
    }
    const serverIdentity = contentIdentityFromHeaders(response.headers);
    if (serverIdentity) {
      await cache.put(cacheRequest, responseStreamWithProgress(response, signal, onProgress, watch));
      const saved = await cache.match(cacheRequest);
      const savedIdentity = saved
        ? await contentIdentity(saved, { verifyBody: true })
        : null;
      if (
        !savedIdentity ||
        savedIdentity.size !== serverIdentity.size ||
        savedIdentity.contentHash !== serverIdentity.contentHash
      ) {
        throw new Error(`Offline cache verification failed for chapter ${chapterIndex + 1}`);
      }
      onProgress?.(1, { received: serverIdentity.size, total: serverIdentity.size });
      return {
        ...serverIdentity,
        bodyVerificationVersion: OFFLINE_BODY_VERIFICATION_VERSION
      };
    }

    const headers = new Headers(response.headers);
    const bytes = await responseBytesWithProgress(response, signal, onProgress);
    const identity = await contentIdentityForBytes(bytes, headers.get('ETag') || '');
    if (identity.size <= 0) throw new Error(`Downloaded audio was empty for chapter ${chapterIndex + 1}`);
    onProgress?.(0.9, { received: identity.size, total: identity.size });
    headers.set('Content-Length', String(identity.size));
    headers.set(OFFLINE_CONTENT_HASH_HEADER, identity.contentHash);
    await cache.put(cacheRequest, new Response(bytes, { status: response.status, headers }));
    const saved = await cache.match(cacheRequest);
    const savedIdentity = saved
      ? await contentIdentity(saved, { verifyBody: true })
      : null;
    if (
      !savedIdentity ||
      savedIdentity.size !== identity.size ||
      savedIdentity.contentHash !== identity.contentHash
    ) {
      throw new Error(`Offline cache verification failed for chapter ${chapterIndex + 1}`);
    }
    onProgress?.(1, { received: identity.size, total: identity.size });
    return {
      ...identity,
      bodyVerificationVersion: OFFLINE_BODY_VERIFICATION_VERSION
    };
  }), signal);
}
