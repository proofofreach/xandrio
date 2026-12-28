'use strict';

const { normalizeLanguageCode } = require('./book-language');
const { creatorIdentityProfiles, creatorProfilesCompatible, contentQualifiers } = require('./search-work-normalization');

const MAX_FILES = 512;
const MAX_BYTES = 2 * 1024 ** 3;
const format = /\.(mp3|m4[ab])$/i;
const samples = /\b(?:sampler?|preview|excerpt|trailer)\b/i;
const excluded = /\b(?:tts|text.to.speech|ai.(?:narrat\w*|voice|generated)|synthetic.voice|virtual.voice|box.?set|omnibus|collection|bundle|abridged|dramati[sz]ed)\b/i;
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

// No provider path, HTML or URI is ever used as a local filename.
function label(value) {
  if (typeof value !== 'string' || /:\/\/|magnet:\?|[a-f0-9]{40}/i.test(value)) return '';
  return value.slice(0, 360).replace(/[\p{C}<>]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function words(value) {
  return label(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Ranking only. Edition pairing, cached credits and import revalidation still
// use matchBook's full title and author. Keep word boundaries and word order.
function searchRelevance(query, { title, author }) {
  const term = words(query);
  if (!term) return 0;
  const name = words(title), writer = words(author);
  if (term === name || term === writer) return 3;
  const significant = text => text.split(' ').filter(word => !/^(?:a|an|the|and)$/.test(word));
  const typed = significant(term);
  const phrase = typed.join(' ');
  const contains = (value, part) => (' ' + value + ' ').includes(' ' + part + ' ');
  if (typed.length > 1) {
    const core = significant(name);
    // Accept a stray letter inside a short connector only between otherwise
    // matching title words. Numbers and distinguishing names stay exact.
    if (core.length === typed.length && core.every((word, i) => word === typed[i] ||
        (i > 0 && i < core.length - 1 && /^(?:of|in|to|on)$/.test(word) &&
          typed[i].length === 3 && typed[i][0] + typed[i][2] === word))) return 2;
    if (contains(core.join(' '), phrase)) return 1;
  }
  return contains(name + ' ' + writer, term) || contains(writer + ' ' + name, term) ? 1 : 0;
}

function describeRelease(meta) {
  if (typeof meta?.name !== 'string' || /[\\/\r\n]/.test(meta.name)) return null;
  const name = label(meta?.name).replace(/_/g, ' ');
  const scope = contentQualifiers(name);
  if (!name || samples.test(name) || excluded.test(name) || scope.adapted || scope.derivative) return null;
  const reader = name.replace(format, '').match(/\s*(?:[-–—,([]\s*|\s+)(?:read|narrated) by\s+([^()[\]]+)[)\]]?/i);
  const language = name.match(/\b(english|spanish|french|german|italian|russian|chinese|japanese|dutch|portuguese)\b(?=\s*[\])])/i);
  const cleaned = name.replace(format, '').replace(reader?.[0] || '', ' ')
    .replace(/\b(?:unabridged|audio ?book|m4[ab]|mp3|\d{2,3}\s*kb(?:p?s)?|aac)\b|\[(?:abb|librivox)\]/ig, ' ')
    .replace(language?.[0] || '', ' ').replace(/[\[(]\s*[\])]/g, ' ').replace(/[\s–—,(-]+$/u, '').trim();
  const parts = cleaned.split(/\s+(?:[-–—]|by)\s+/i);
  const credit = label(meta.author || meta.writer || (Array.isArray(meta.authors) && meta.authors[0]));
  if (credit && parts.length === 2 && !parts.some(part => sameCreator(credit, part))) return null;
  const author = credit || (parts.length === 2 ? parts[1] : '');
  const title = parts.length === 2 && words(credit) === words(parts[0]) ? parts[1] : parts[0];
  if (!words(title)) return null;
  return {
    name, title: parts.length > 2 ? cleaned : title, author: /^unknown(?: author)?$/i.test(author) ? '' : author,
    narrator: label(meta.narrator || (Array.isArray(meta.narrators) && meta.narrators[0]) || reader?.[1]),
    language: normalizeLanguageCode(label(meta.language || language?.[0]))
  };
}

function sameCreator(a, b) {
  if (words(a) === words(b)) return true;
  // The shared catalog matcher supports initials and surname-first order.
  // Avoid comparing only the Latin fragment of a multilingual name.
  if (/[^\p{Script=Latin}\p{P}\p{Z}\p{M}]/u.test(a + b)) return false;
  return creatorProfilesCompatible(creatorIdentityProfiles(a), creatorIdentityProfiles(b));
}

function matchBook(book, release) {
  if (!book?.title || !release) return null;
  if (book.language && release.language && normalizeLanguageCode(book.language) !== release.language) return null;
  let { title, author } = release;
  if (words(author) === words(book.title)) [title, author] = [author, title];
  if (words(title) !== words(book.title)) return null;
  if (!author || !book.author || /^unknown(?: author)?$/i.test(book.author)) return 'possible';
  return sameCreator(author, book.author) ? 'strong' : null;
}

// Select one complete edition. In particular, do not silently import just
// the MP3 half of a mixed book or stitch a directory of unrelated novels.
function validatedAudioFiles(files) {
  if (!Array.isArray(files) || files.length > MAX_FILES + 64) return [];
  const tracks = [], paths = new Set(), folders = new Set(), formats = new Set();
  let bytes = 0;
  for (const file of files) {
    const raw = file?.name || file?.short_name;
    if (typeof raw !== 'string' || raw.length > 1024) return [];
    const name = raw.replace(/\\/g, '/');
    if (file.infected || file.zipped || /\.(?:zip|rar|7z|aax?|flac|wav|ogg|m4p|opus|wma|aac|mp4|mkv|exe|torrent)$/i.test(name)) return [];
    if (!format.test(name) || samples.test(name.replace(/_/g, ' '))) continue;
    const size = Number(file.size);
    if (!Number.isSafeInteger(size) || size <= 0 || (bytes += size) > MAX_BYTES ||
        paths.has(name) || excluded.test(name.replace(/_/g, ' '))) return [];
    const pieces = name.split('/');
    const base = pieces.pop();
    const ext = base.split('.').pop().toLowerCase();
    paths.add(name);
    folders.add(pieces.join('/').replace(/(?:^|\/)(?:cd|dis[ck]|part)\s*[-_. ]?\d+$/i, ''));
    formats.add(ext);
    tracks.push({ id: file.id, name, size, ext });
  }
  if (tracks.length > MAX_FILES || folders.size !== 1 || formats.size !== 1) return [];
  if (tracks.length > 1) {
    const stems = tracks.map(({ name }) => words(name.split('/').pop().replace(format, '')));
    if (stems.some(stem => !/\d/.test(stem))) return [];
    // A set of numbered novels is not a single multi-part audiobook. MP3
    // chapter titles often differ, but volumes and M4B parts must agree.
    if (formats.has('m4b') || stems.some(stem => /\b(?:vol(?:ume)?|book)\s*\d/i.test(stem))) {
      if (new Set(stems.map(stem => stem.replace(/\d+/g, '#'))).size > 1) return [];
    }
  }
  return tracks;
}

function audioFiles(files) {
  return validatedAudioFiles(files).sort((a, b) => collator.compare(a.name, b.name));
}

function seriesPrefix(release) {
  if (!release?.author) return '';
  const prefix = words(release.title).match(/^(?:the )?complete (\S+ \S+)(?: |$)/);
  return prefix?.[1] || '';
}

// A complete series can exceed the per-book size limit. Only split a
// single directory of explicitly numbered, individually titled M4Bs.
// Ordinary chapter files and ambiguous collections never take this path.
function seriesVolumes(item) {
  const files = item?.files;
  if (!Array.isArray(files) || files.length < 2 || files.length > MAX_FILES) return [];
  const prefix = seriesPrefix(describeRelease(item));
  if (!prefix) return [];
  let folder;
  const groups = new Map();
  for (const file of files) {
    const path = file?.name || file?.short_name;
    if (typeof path !== 'string' || path.length > 1024) return [];
    const name = path.replace(/\\/g, '/');
    const dir = name.slice(0, name.lastIndexOf('/') + 1);
    folder ??= dir;
    if (dir !== folder) return [];
    const match = name.slice(dir.length).match(/^(\d{1,2})[.)]\s+(.+?)(?:\s+(?:pt\.?|part)\s+(\d{1,2}))?\.m4b$/i);
    if (!match) return [];
    const [, number, title, part] = match;
    const volume = Number(number);
    const parsed = describeRelease({ name: title });
    if (!volume || parsed?.title !== title || !words(title).startsWith(prefix + ' ') ||
        /\b(?:chapters?|track|disc|cd|part|pt|vol(?:ume)?)\b/i.test(title)) return [];
    if (!groups.has(volume)) groups.set(volume, { title, parts: new Map() });
    const group = groups.get(volume);
    const index = part ? Number(part) : 0;
    if ((part && !index) || title !== group.title || group.parts.has(index)) return [];
    group.parts.set(index, file);
  }
  if (groups.size < 2) return [];
  const volumes = [], titles = new Set();
  for (let volume = 1; volume <= groups.size; volume++) {
    const group = groups.get(volume);
    if (!group || titles.has(words(group.title))) return [];
    titles.add(words(group.title));
    const { title, parts } = group;
    if (parts.size === 1 ? !parts.has(0) : parts.has(0) || Math.max(...parts.keys()) !== parts.size) return [];
    // The numeric suffix is authoritative. A filename comparison can put
    // "Pt 2" before "Pt. 1" even with natural numeric sorting.
    const ordered = [...parts.keys()].sort((a, b) => a - b).map(index => parts.get(index));
    const tracks = validatedAudioFiles(ordered);
    if (tracks.length !== parts.size) return [];
    volumes.push({ volume, title, files: tracks });
  }
  return volumes;
}

module.exports = { describeRelease, matchBook, searchRelevance, audioFiles, seriesPrefix, seriesVolumes, label, words, MAX_FILES, MAX_BYTES };
