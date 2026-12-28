'use strict';

const fs = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { requestRemote } = require('./remote-fetch');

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

async function stage(destination, size, signal, opening, write) {
  const part = destination + '.part';
  const output = await fs.open(part, 'wx+', 0o600);
  try {
    try {
      await write(output, part);
      signal.throwIfAborted();
      if ((await output.stat()).size !== size) throw new Error('Incomplete audio transfer');
    } finally { await output.close(); }
    await fs.rename(part, destination);
  } finally { await fs.rm(part, { force: true }); }
  opening?.update(destination, size, size);
  return true;
}

async function whole({ response }, destination, size, signal, opening) {
  if (EXPIRED.has(response.status)) return false;
  const length = response.headers.get('content-length');
  if (response.status !== 200 || (length !== null && Number(length) !== size)) throw new Error('Audio transfer failed');
  return stage(destination, size, signal, opening, (output, part) =>
    writeBody(output, response, 0, size - 1, signal, opening && (position => {
      if (position < size) opening.update(part, position, size);
    })));
}

async function writeRange(output, response, etag, start, end, size, signal, progress) {
  const headers = response.headers;
  const length = headers.get('content-length');
  if (response.status !== 206 || headers.get('etag') !== etag ||
      headers.get('content-range') !== `bytes ${start}-${end}/${size}` ||
      (headers.get('content-encoding') || 'identity') !== 'identity' ||
      (length !== null && Number(length) !== end - start + 1)) {
    throw new Error('Audio range changed');
  }
  await writeBody(output, response, start, end, signal, progress);
}

async function writeBody(output, response, start, end, signal, progress) {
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
    progress?.(position);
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

// MP4 stores the sample index before or after its media. Walk actual box
// boundaries, never search for 'moov' inside arbitrary audio. Missing or
// unusual layouts use the normal transfer order.
async function indexRange(output, firstSize, size) {
  const head = Buffer.alloc(firstSize);
  if ((await output.read(head, 0, firstSize, 0)).bytesRead !== firstSize) return null;
  for (let pos = 0; pos + 16 <= head.length;) {
    const type = head.toString('latin1', pos + 4, pos + 8);
    let length = head.readUInt32BE(pos);
    if (length === 1) length = Number(head.readBigUInt64BE(pos + 8));
    const end = pos + length;
    if (length < 8 || end > size) return null;
    if (type === 'moov') return end > firstSize && end < size ? [firstSize, end] : null;
    if (type === 'mdat') return end > firstSize && end < size ? [end, size] : null;
    pos = end;
  }
  return null;
}

function ranges(from, to, count) {
  const stride = Math.ceil((to - from) / count);
  const tasks = [];
  for (let start = from; start < to; start += stride) {
    tasks.push({ start, position: start, end: Math.min(start + stride, to) - 1 });
  }
  return tasks;
}

async function assembleRanges({ first, target, destination, etag, size, stride, count, controller, signal, opening, probe }) {
  return stage(destination, size, signal, opening, async (output, part) => {
    let priority = [], from = 0, to = size;
    if (probe) {
      await writeRange(output, first.response, etag, 0, stride - 1, size, signal);
      first.close();
      from = stride;
      const index = await indexRange(output, stride, size);
      if (index && index[1] - index[0] <= 16 * MIB) {
        priority = ranges(...index, Math.min(count - 1, Math.ceil((index[1] - index[0]) / (96 * 1024))));
        if (index[0] === stride) from = index[1];
        else to = index[0];
      }
    }
    // Schedule the index first and put workers straight back on the body.
    // An index byte is never requested a second time as part of the body.
    const body = ranges(from, to, count);
    const queue = [...priority, ...body];
    const update = opening && ((range, position) => {
      range.position = position;
      if (priority.some(entry => entry.position <= entry.end)) return;
      const prefix = body.find(entry => entry.position <= entry.end)?.position ?? to;
      if (prefix < size) opening.update(part, prefix, to, from);
    });
    const transfers = Array.from({ length: count }, async () => {
      while (queue.length) {
        signal.throwIfAborted();
        const range = queue.shift();
        const { start, end } = range;
        const remote = start ? await fetchAudio(target, signal, start + '-' + end, etag) : first;
        try {
          checkStatus(remote.response);
          await writeRange(output, remote.response, etag, start, end, size, signal, update && (n => update(range, n)));
        } finally { remote.close(); }
      }
    });
    try { await Promise.all(transfers); }
    catch (error) {
      controller.abort();
      await Promise.allSettled(transfers);
      throw error;
    }
  });
}

// Use the first range as both capability probe and part of the file. TorBox
// supports up to 16 connections per file. Never splice responses without a
// common strong validator, exact byte intervals and the selected total size.
async function transferAudio(target, destination, size, cancelled, { allowRanges = true, opening } = {}) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, cancelled]);
  // A short M4B can still have a trailing index. Give just the opening
  // track two workers below the normal large-file threshold.
  const count = !allowRanges ? 1 : size >= RANGE_THRESHOLD ? Math.min(16, Math.floor(size / (2 * MIB)))
    : opening?.mp4 && size >= 2 * MIB ? 2 : 1;
  const probe = count > 1 && opening?.mp4;
  const stride = probe ? 16 * 1024 : Math.ceil(size / count);
  const first = await fetchAudio(target, signal, count > 1 ? '0-' + (stride - 1) : null);
  let retryMs = 0;
  try {
    const { response } = first;
    if (count === 1 || response.status === 200) return await whole(first, destination, size, signal, opening);
    checkStatus(response);
    const etag = response.headers.get('etag');
    if (response.status === 206 && /^"[!#-~]{1,240}"$/.test(etag)) {
      return await assembleRanges({ first, target, destination, etag, size, stride, count, controller, signal, opening, probe });
    }
    if (![206, 400, 416].includes(response.status)) throw new Error('Audio transfer failed');
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    opening?.reset();
    if (error.expired) return false;
    if (!error.retryMs || error.retryMs > 30000) throw error;
    retryMs = error.retryMs;
  } finally { first.close(); }

  // An unsupported range, missing strong validator or a concurrency limit
  // gets one ordinary GET. Never mix that response with any partial bytes.
  if (retryMs) await delay(retryMs, undefined, { signal: cancelled });
  const single = await fetchAudio(target, cancelled);
  try { return await whole(single, destination, size, cancelled, opening); } finally { single.close(); }
}

module.exports = { transferAudio, RANGE_THRESHOLD };
