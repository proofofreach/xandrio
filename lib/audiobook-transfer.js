'use strict';

const fs = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { requestRemote } = require('./remote-fetch');
const { streamResponseToFile } = require('./remote-download');

const MIB = 1024 ** 2;
const RANGE_THRESHOLD = 16 * MIB;
const EXPIRED = new Set([401, 403, 410]);

function fetchAudio({ url, maxRedirects }, signal, range, etag) {
  return requestRemote(url, {
    signal, timeoutMs: 30 * 60 * 1000, maxRedirects,
    headersForUrl: () => ({
      'Accept-Encoding': 'identity',
      ...(range ? { Range: 'bytes=' + range } : {}),
      ...(etag ? { 'If-Match': etag } : {})
    })
  });
}

async function whole(remote, destination, size) {
  if (EXPIRED.has(remote.response.status)) return false;
  if (remote.response.status !== 200) throw new Error('Audio transfer failed');
  await streamResponseToFile(remote.response, destination, size);
  if ((await fs.stat(destination)).size !== size) throw new Error('Incomplete audio transfer');
  return true;
}

async function writeRange(output, response, etag, start, end, size, signal) {
  const headers = response.headers;
  const length = headers.get('content-length');
  if (response.status !== 206 || headers.get('etag') !== etag ||
      headers.get('content-range') !== `bytes ${start}-${end}/${size}` ||
      (headers.get('content-encoding') || 'identity') !== 'identity' ||
      (length !== null && Number(length) !== end - start + 1)) {
    throw new Error('Audio range changed');
  }
  let position = start;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    if (position + chunk.length > end + 1) throw new Error('Oversized audio range');
    for (let offset = 0; offset < chunk.length;) {
      const { bytesWritten } = await output.write(chunk, offset, chunk.length - offset, position);
      if (!bytesWritten) throw new Error('Audio write failed');
      position += bytesWritten;
      offset += bytesWritten;
    }
  }
  if (position !== end + 1) throw new Error('Incomplete audio range');
}

function checkStatus(response) {
  if (EXPIRED.has(response.status)) throw Object.assign(new Error('Expired link'), { expired: true });
  if (response.status === 429) {
    const retry = response.headers.get('retry-after');
    const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    throw Object.assign(new Error('Audio transfer rate limited'), { retryMs: Number.isNaN(ms) ? 2000 : Math.max(ms, 1000) });
  }
}

async function assembleRanges({ first, target, destination, etag, size, stride, count, controller, signal }) {
  // The caller owns a private staging directory. Only a fully joined,
  // closed file can become an input to the media tools.
  const part = destination + '.part';
  const output = await fs.open(part, 'wx', 0o600);
  let complete = false;
  try {
    const transfers = Array.from({ length: count }, async (_, index) => {
      const start = stride * index, end = Math.min(start + stride, size) - 1;
      const remote = index ? await fetchAudio(target, signal, start + '-' + end, etag) : first;
      try {
        checkStatus(remote.response);
        await writeRange(output, remote.response, etag, start, end, size, signal);
      } finally { remote.close(); }
    });
    try { await Promise.all(transfers); }
    catch (error) {
      controller.abort();
      await Promise.allSettled(transfers);
      throw error;
    }
    signal.throwIfAborted();
    if ((await output.stat()).size !== size) throw new Error('Incomplete audio file');
    complete = true;
  } finally {
    await output.close();
    if (!complete) await fs.rm(part, { force: true });
  }
  await fs.rename(part, destination);
}

// Use the first range as both capability probe and part of the file. TorBox
// supports up to 16 connections per file. Never splice responses without a
// common strong validator, exact byte intervals and the selected total size.
async function transferAudio(target, destination, size, cancelled, { allowRanges = true } = {}) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, cancelled]);
  const count = allowRanges && size >= RANGE_THRESHOLD ? Math.min(16, Math.floor(size / (2 * MIB))) : 1;
  const stride = Math.ceil(size / count);
  const first = await fetchAudio(target, signal, count > 1 ? '0-' + (stride - 1) : null);
  let retryMs = 0;
  try {
    const { response } = first;
    if (count === 1 || response.status === 200) return await whole(first, destination, size);
    checkStatus(response);
    const etag = response.headers.get('etag');
    if (response.status === 206 && /^"[!#-~]{1,240}"$/.test(etag)) {
      await assembleRanges({ first, target, destination, etag, size, stride, count, controller, signal });
      return true;
    }
    if (![206, 400, 416].includes(response.status)) throw new Error('Audio transfer failed');
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    if (error.expired) return false;
    if (!error.retryMs || error.retryMs > 30000) throw error;
    retryMs = error.retryMs;
  } finally { first.close(); }

  // An unsupported range, missing strong validator or a concurrency limit
  // gets one ordinary GET. Never mix that response with any partial bytes.
  if (retryMs) await delay(retryMs, undefined, { signal: cancelled });
  const single = await fetchAudio(target, cancelled);
  try { return await whole(single, destination, size); } finally { single.close(); }
}

module.exports = { transferAudio, RANGE_THRESHOLD };
