'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);

const MIB = 1024 ** 2;
const FIRST = 128 * 1024;
const MAX_PREFIX = 16 * MIB;

// Make an immutable, private input. For a trailing MP4 sample index preserve
// the box offsets with a sparse hole. Never hand a growing download to a
// decoder or serve bytes from an unexamined file to the browser.
async function snapshot({ source, prefix, end, size, header }, file, signal) {
  const input = await fs.open(source, 'r');
  try {
    const output = await fs.open(file, 'wx', 0o600);
    try {
      const buffer = Buffer.alloc(128 * 1024);
      async function copy(from, to) {
        while (from < to) {
          signal.throwIfAborted();
          const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, to - from), from);
          if (!bytesRead || (await output.write(buffer, 0, bytesRead, from)).bytesWritten !== bytesRead) {
            throw new Error('Incomplete opening');
          }
          from += bytesRead;
        }
      }
      await copy(0, Math.min(prefix, header + MAX_PREFIX));
      if (end < size) await copy(end, size);
    } finally { await output.close(); }
  } finally { await input.close(); }
}

// Only clean, independently decodable audio can leave the job. Copy the
// original packets, drop metadata, attached pictures and all other streams.
// The full import still runs its own chapter and integrity checks.
async function extract({ input, mp4, start, seconds, directory, signal }) {
  const file = path.join(directory, '.listening.' + (mp4 ? 'm4a' : 'mp3'));
  const options = { signal, timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 65536 };
  const local = ['-v', 'error', '-max_alloc', '134217728', '-protocol_whitelist', 'file', '-f', mp4 ? 'mov' : 'mp3'];
  try {
    await exec('ffmpeg', ['-nostdin', '-xerror', ...local, '-i', input, '-ss', String(start), '-t', String(seconds),
      '-map', '0:a:0', '-map_chapters', '-1', '-map_metadata', '-1', '-c:a', 'copy', '-fs', String(3 * MIB),
      ...(mp4 ? ['-movflags', '+faststart'] : []), file], options);
    const { stdout, stderr } = await exec('ffprobe', [...local, '-i', file, '-count_frames',
      '-show_entries', 'stream=codec_name,profile,channels,duration,nb_read_frames', '-of', 'json'], options);
    const streams = JSON.parse(stdout).streams;
    const stream = streams?.[0];
    if (stderr || streams?.length !== 1 || !(Number(stream.nb_read_frames) > 0) ||
        !(Math.abs(Number(stream.duration) - seconds) < 0.15) || ![1, 2].includes(stream.channels) ||
        (mp4 ? stream.codec_name !== 'aac' || stream.profile !== 'LC' : stream.codec_name !== 'mp3')) return null;
    return { bytes: await fs.readFile(file), type: mp4 ? 'audio/mp4' : 'audio/mpeg', seconds };
  } finally { await fs.rm(file, { force: true }); }
}

// A single bounded producer per active import. Prepare the opening eagerly,
// then only work ahead when the owner is listening. The first part remains
// available for another tab. Old continuation buffers are discarded.
function createOpening({ directory, file, chapters, signal, onOpening, ensureSpace }) {
  const mp4 = file.ext !== 'mp3';
  const copy = path.join(directory, '.opening');
  const buffers = new Map();
  let controller = new AbortController();
  let available, work, threshold = FIRST, next = 0, offset = 0, wanted = 0;
  let retryAfterChapters = 0;
  let closed = false;

  async function render(part, current, active) {
    let start = offset;
    let seconds = part ? 30 : 8;
    const partial = !chapters.length && current && current.prefix < file.size;
    const snapshotBytes = partial ? Math.min(current.prefix, current.header + MAX_PREFIX) + file.size - current.end : 0;
    await ensureSpace(snapshotBytes + 3 * MIB);
    active.throwIfAborted();
    for (const chapter of chapters) {
      if (start >= chapter.estimatedDuration) { start -= chapter.estimatedDuration; continue; }
      const ext = chapter.audioFormat || 'mp3';
      const input = path.join(directory, chapter.index + '.' + ext);
      seconds = Math.min(seconds, chapter.estimatedDuration - start);
      return extract({ input, directory, start, seconds, mp4: ext === 'm4a', signal: active });
    }
    if (chapters.length || !current) return null;
    if (current.prefix === file.size) {
      return extract({ input: current.source, directory, start, seconds, mp4, signal: active });
    }
    try {
      await snapshot(current, copy, active);
      return await extract({ input: copy, directory, start, seconds, mp4, signal: active });
    } finally { await fs.rm(copy, { force: true }); }
  }

  function prepare() {
    if (closed || work || signal.aborted || next > wanted || chapters.length < retryAfterChapters) return;
    const prefix = available?.prefix || 0;
    // A fast-start M4B can begin with megabytes of sample tables. Count
    // only bytes after the index when deciding whether to try decoding.
    const media = prefix - (available?.header || 0);
    if (!chapters.length && prefix < file.size && media < threshold) return;
    const active = AbortSignal.any([signal, controller.signal]);
    const part = next;
    const before = chapters.length;
    work = render(part, available, active).catch(() => null).then(result => {
      if (active.aborted) return;
      if (!result) {
        // A failed probe is optional. Do not repeatedly spawn media tools
        // on identical bytes, even if a listener keeps asking for them.
        if (before || prefix === file.size) retryAfterChapters = before + 1;
        else threshold = media >= MAX_PREFIX ? file.size : Math.max(media * 2, FIRST);
        return;
      }
      buffers.set(part, { ...result, offset });
      if (part > 2) buffers.delete(part - 2);
      next++;
      offset += result.seconds;
      threshold = Math.max(FIRST, (offset + 30) * 8192);
      if (!part) onOpening(opening);
    }).finally(() => {
      work = null;
      if (active.aborted || before !== chapters.length || prefix < (available?.prefix || 0)) prepare();
    });
  }

  const opening = {
    mp4,
    update(source, prefix, end, header = 0) {
      if (closed || (available?.source === source && prefix === available.prefix)) return;
      available = { source, prefix, end, header, size: file.size };
      prepare();
    },
    ready() { prepare(); },
    get(index) {
      if (signal.aborted || index > next || (index < next && !buffers.has(index))) return null;
      const buffer = buffers.get(index);
      wanted = Math.max(wanted, buffer ? index + 1 : index);
      prepare();
      return buffer || { pending: true };
    },
    reset() {
      controller.abort();
      if (buffers.size) onOpening(null);
      buffers.clear();
      controller = new AbortController();
      available = null;
      next = offset = wanted = retryAfterChapters = 0;
      threshold = FIRST;
    },
    async close() {
      closed = true;
      controller.abort();
      await work;
    }
  };
  return opening;
}

module.exports = { createOpening };
