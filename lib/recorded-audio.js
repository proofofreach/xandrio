'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { writeFileAtomic } = require('./write-file-atomic');
const { MAX_FILES, MAX_BYTES, label } = require('./audiobook-selection');
const { AudiobookError, downloadFile, resolveFiles } = require('./torbox-audiobooks');
const { RANGE_THRESHOLD } = require('./audiobook-transfer');
const { createOpening } = require('./audiobook-opening');

const MAX_SECONDS = 60 * 60 * 60;
// Immutable recording IDs identify the original media. This legacy key is
// also part of the compact offline MP3 identity, independent of its input.
const RECORDING_VARIANT = 'recorded:mp3-v1';
const isRecordingId = id => /^recording-[a-f0-9]{32}$/.test(id);
const isRecordingDirectory = file => typeof file === 'string' && /^recording-[a-f0-9]{32}\.recording$/.test(path.basename(file));

async function recordedChapters(directory) {
  const chapters = JSON.parse(await fs.readFile(path.join(directory, 'chapters.json'), 'utf8'));
  if (!Array.isArray(chapters) || !chapters.length || chapters.length > MAX_FILES ||
      chapters.some((chapter, i) => chapter?.index !== i || !(chapter.estimatedDuration > 0))) {
    throw new Error('Invalid recording chapter list');
  }
  return chapters;
}

// Timings use the next chapter's start, never the preceding end. A gap in a
// publisher's chapter table must not cut words or introductory credits.
function chapterPlan(info, file, duration) {
  const markers = info.chapters || [];
  const starts = [], titles = [];
  const fallback = label(path.parse(path.basename(file.name)).name.replace(/_/g, ' '));
  for (const chapter of markers) {
    const start = Number(chapter.start_time);
    if (!Number.isFinite(start) || start < 0 || start >= duration - 0.1 || start <= starts.at(-1)) continue;
    starts.push(start);
    titles.push(label(chapter.tags?.title));
  }
  if (starts.length) {
    if (starts[0] > 1) {
      starts.unshift(0);
      titles.unshift('Opening');
    } else starts[0] = 0;
  } else {
    // Break long, unchaptered files into seekable parts for the player and
    // offline downloader. Ordinary single-track chapters stay intact.
    const parts = duration > 3600 ? Math.ceil(duration / 1800) : 1;
    for (let i = 0; i < parts; i++) {
      starts.push(i * duration / parts);
      titles.push(parts === 1 ? (label(info.format?.tags?.title) || fallback) : `${fallback} · Part ${i + 1}`);
    }
  }
  return { starts, titles };
}

async function splitFile({ directory, file, input, chapters, totals, signal, ensureSpace }) {
  const options = { cwd: directory, signal, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' };
  // Force the expected demuxer and allow only a local file. In particular,
  // never let a disguised playlist, external reference or URL reach ffmpeg.
  const source = ['-v', 'error', '-max_alloc', '134217728', '-protocol_whitelist', 'file',
    '-f', file.ext === 'mp3' ? 'mp3' : 'mov', '-i', input];
  const { stdout } = await execFile('ffprobe', [...source, '-print_format', 'json', '-select_streams', 'a',
    '-show_entries', 'format=duration:format_tags=title:stream=codec_name,profile,channels,duration:chapter=start_time:chapter_tags=title'],
  { ...options, timeout: 30000 });
  const info = JSON.parse(stdout);
  const stream = info.streams?.[0];
  const duration = Number(stream?.duration || info.format?.duration);
  if (!['aac', 'mp3', 'alac'].includes(stream?.codec_name) || !Number.isFinite(duration) ||
      duration <= 0 || totals.duration + duration > MAX_SECONDS) {
    throw new AudiobookError('This audio file is unsupported, damaged or too long.');
  }
  const { starts, titles } = chapterPlan(info, file, duration);
  if (chapters.length + starts.length > MAX_FILES) throw new AudiobookError('This audiobook has too many chapters.');
  // Copy ordinary AAC into independently seekable M4A chapters. Keep the
  // original packets and strip all container metadata and non-audio tracks.
  // ALAC and less portable AAC profiles still use the MP3 compatibility path.
  const nativeAac = stream.codec_name === 'aac' && stream.profile === 'LC' && [1, 2].includes(stream.channels);
  const copy = nativeAac || stream.codec_name === 'mp3';
  const ext = nativeAac ? 'm4a' : 'mp3';
  const reserve = copy ? file.size : Math.ceil(duration * 16000);
  if (totals.bytes + reserve > MAX_BYTES) throw new AudiobookError('This recording needs more than 2 GB.');
  await ensureSpace(reserve);
  const encoding = copy ? ['-c:a', 'copy'] : ['-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100',
    '-ac', stream.channels === 1 ? '1' : '2'];
  const times = starts.length > 1 ? ['-segment_times', starts.slice(1).join(',')] : ['-segment_time', String(MAX_SECONDS + 1)];
  // Decode AAC to a null output in the same pass. A damaged packet must
  // still fail the import even when the chapter writer uses stream copy.
  const validate = nativeAac ? ['-map', '0:a:0', '-t', String(duration + 1), '-threads', '1', '-f', 'null', '-'] : [];
  const mux = nativeAac ? ['-segment_format', 'mp4', '-segment_format_options', 'movflags=+faststart'] : ['-segment_format', 'mp3'];
  await execFile('ffmpeg', ['-nostdin', '-xerror', ...source, '-map', '0:a:0', '-map_metadata', '-1',
    '-map_chapters', '-1', '-t', String(duration + 1), ...encoding, '-f', 'segment', ...mux,
    '-reset_timestamps', '1', ...times, '-segment_start_number', String(chapters.length),
    '-segment_list', 'segments.csv', '-segment_list_type', 'csv', '%d.' + ext, ...validate], { ...options, timeout: 45 * 60 * 1000 });
  const segments = (await fs.readFile(path.join(directory, 'segments.csv'), 'utf8')).trim().split('\n');
  await fs.unlink(path.join(directory, 'segments.csv'));
  if (segments.length !== starts.length) throw new Error('Incomplete audio segments');
  for (const [i, segment] of segments.entries()) {
    const [name, start, end] = segment.split(',');
    const index = chapters.length;
    const seconds = Number(end) - Number(start);
    if (name !== index + '.' + ext || !Number.isFinite(seconds) || seconds <= 0 ||
        Math.abs(Number(start) - starts[i]) > 0.5 || Math.abs(Number(end) - (starts[i + 1] || duration)) > 1) {
      throw new Error('Incomplete audio segment');
    }
    const { size } = await fs.stat(path.join(directory, name));
    if (size < 256 || (totals.bytes += size) > MAX_BYTES) throw new Error('Invalid audio size');
    totals.duration += seconds;
    chapters.push({ index, title: titles[i] || `Chapter ${index + 1}`, type: 'chapter', estimatedDuration: seconds,
      ...(nativeAac ? { audioFormat: 'm4a' } : {}) });
  }
}

async function saveRecording({ config, choice, directory, signal, progress, ensureSpace, checkCurrent, onOpening }) {
  progress(1, 'Checking TorBox availability');
  const { id, files } = await resolveFiles(config, choice, signal);
  const chapters = [];
  const opening = onOpening && (files.length > 1 || files[0].size >= 512 * 1024)
    ? createOpening({ directory, file: files[0], chapters, signal, onOpening, ensureSpace }) : null;
  try {
    await processTracks({ id, files, config, choice, directory, signal, progress, ensureSpace, checkCurrent, chapters, opening });
  } finally { await opening?.close(); }
  signal.throwIfAborted();
  await writeFileAtomic(path.join(directory, 'chapters.json'), JSON.stringify(chapters));
  return chapters;
}

async function processTracks({ id, files, config, choice, directory, signal, progress, ensureSpace, checkCurrent, chapters, opening }) {
  const totals = { duration: 0, bytes: 0 };
  for (let index = 0; index < files.length;) {
    signal.throwIfAborted();
    checkCurrent();
    progress(2, `TorBox · File ${index + 1} of ${files.length}`);
    // Reserve the whole group before opening connections. Large transfers
    // own the range budget alone. Small tracks can arrive out of order,
    // but only the ordered writer assigns chapter numbers.
    const batch = [files[index]];
    while (batch.length < 4 && batch[0].size < RANGE_THRESHOLD &&
           files[index + batch.length]?.size < RANGE_THRESHOLD) batch.push(files[index + batch.length]);
    await ensureSpace(batch.reduce((sum, file) => sum + file.size, 0));
    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal]);
    const staged = batch.map((file, slot) => {
      const input = 'source-' + slot + '.' + file.ext;
      const destination = path.join(directory, input);
      const ready = downloadFile(config, { id, type: choice.type }, file, destination, active,
        index === 0 && slot === 0 ? opening : null);
      return { file, input, destination, ready };
    });
    const transfers = staged.map(item => item.ready);
    try {
      await Promise.all(transfers);
    } catch (err) {
      controller.abort();
      await Promise.allSettled(transfers);
      throw err;
    }
    for (const { file, input, destination } of staged) {
      signal.throwIfAborted();
      checkCurrent();
      progress(index === files.length - 1 ? 5 : 2, `Checking audio · File ${index + 1} of ${files.length}`);
      try {
        await splitFile({ directory, file, input, chapters, totals, signal, ensureSpace });
      } catch (err) {
        if (err instanceof AudiobookError || err.code === 'INSUFFICIENT_STORAGE') throw err;
        throw new AudiobookError('The TorBox audio could not be read. Choose another recording.');
      }
      await fs.unlink(destination);
      opening?.ready();
      index++;
    }
  }
}

// Existing players can ask for a whole chapter, a seekable audio file, a
// continuous stream or the older chunk manifest. All point to the same
// immutable chapter, with no queue, text plan or invalidation methods.
function recordedNarrationContext(book) {
  if (!book || !isRecordingId(book.id) || book.sourceFormat !== 'Audiobook' ||
      path.basename(book.path) !== book.id + '.recording') {
    throw Object.assign(new Error('Book not found'), { statusCode: 404 });
  }
  const format = index => book.recordingFormats?.[index] === 'm4a' ? 'm4a' : 'mp3';
  const chapterPath = (id, index) => {
    if (id !== book.id || !Number.isSafeInteger(index) || index < 0 || index >= book.chapterCount) {
      throw Object.assign(new Error('Chapter not found'), { statusCode: 404 });
    }
    return path.join(book.path, index + '.' + format(index));
  };
  const tts = {
    chapterPath, cleanChapterPath: chapterPath, currentOutputFormat: format,
    variantKeyProvider: () => RECORDING_VARIANT,
    chunkPath: (id, index, chunk) => chunk === 0 ? chapterPath(id, index) : null,
    getChapterManifest: (id, index) => {
      chapterPath(id, index);
      return { totalChunks: 1, textLength: 0, chunks: [
        { index: 0, textLength: 0, duration: book.chapterDurations[index], status: 'ready' }
      ] };
    },
    prioritizeChunk: () => false
  };
  return { bookId: book.id, voice: 'recorded', voiceId: 'recorded', actualVoiceId: 'recorded',
    requestedVoiceId: 'recorded', tier: 'recorded', servedTier: 'recorded', premiumActive: false,
    variantKey: RECORDING_VARIANT, tts };
}

module.exports = { isRecordingId, isRecordingDirectory, recordedChapters, saveRecording, recordedNarrationContext, RECORDING_VARIANT };
