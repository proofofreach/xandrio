'use strict';

const { MATCH, searchRelevance: bookRelevance, searchText } = require('./book-search-match');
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

// A reader credit can accompany a title, but can never replace a
// different title or relax the volume constraint in the book matcher.
function searchRelevance(query, release) {
  const score = bookRelevance(query, release);
  const reader = searchText(release.narrator);
  if (!reader || score === MATCH.EXACT) return score;
  const term = searchText(query);
  for (const credit of ['read by ' + reader, 'narrated by ' + reader, reader]) {
    if (term === credit) return Math.max(score, MATCH.FIELD);
    if (term.endsWith(' ' + credit)) return Math.max(score, bookRelevance(term.slice(0, -credit.length - 1), release));
    if (term.startsWith(credit + ' ')) return Math.max(score, bookRelevance(term.slice(credit.length + 1), release));
  }
  return score;
}

// Some index entries name a publisher's numbered collection and its
// reader but credit the author only in the enclosing audio directory.
const readerSet = /^(.+?\s+1\s*[-–—]\s*\d{1,2})\s+(.{1,80}?\s+collection)\s+reader:?\s+(.{1,100}?)\s+m4b$/iu;

function describeRelease(meta) {
  if (typeof meta?.name !== 'string' || /[\\/\r\n]/.test(meta.name)) return null;
  const name = label(meta?.name).replace(/_/g, ' ');
  const scope = contentQualifiers(name);
  const set = name.match(readerSet);
  if (!name || samples.test(name) || excluded.test(set ? name.replace(/ collection reader/i, ' reader') : name) ||
      scope.adapted || scope.derivative) return null;
  const reader = name.replace(format, '').match(/\s*(?:[-–—,;([]\s*|\s+)(?:read|narrated) by\s+([^()[\]]+?)(?=\s+[-–—]\s+|[()[\]]|$)[)\]]?/i);
  const language = name.match(/\b(english|spanish|french|german|italian|russian|chinese|japanese|dutch|portuguese)\b(?=\s*[\])])/i);
  const cleaned = (set?.[1] || name).replace(format, '').replace(reader?.[0] || '', ' ')
    .replace(/\b(?:unabridged|audio ?books?|m4[ab]|mp3|\d{2,3}\s*kb(?:p?s)?|aac)\b|\[(?:abb|librivox)\]/ig, ' ')
    .replace(language?.[0] || '', ' ').replace(/[\[(]\s*[\])]/g, ' ').replace(/[\s–—,;(-]+$/u, '').replace(/\s+/g, ' ').trim();
  const parts = cleaned.replace(/\s+[-–—]\s+(?=(?:the )?complete (?:series|saga|trilogy)\b)/i, ' ')
    .split(/\s+(?:[-–—]|by)\s+/i);
  const credit = label(meta.author || meta.writer || (Array.isArray(meta.authors) && meta.authors[0]));
  if (credit && parts.length === 2 && !parts.some(part => sameCreator(credit, part))) return null;
  const author = credit || (parts.length === 2 ? parts[1] : '');
  const title = parts.length === 2 && words(credit) === words(parts[0]) ? parts[1] : parts[0];
  if (!words(title)) return null;
  return {
    name, title: parts.length > 2 ? cleaned : title, author: /^unknown(?: author)?$/i.test(author) ? '' : author,
    narrator: label(meta.narrator || (Array.isArray(meta.narrators) && meta.narrators[0]) || set?.[3] ||
      reader?.[1].replace(/\s+enhanced edition$/i, '')),
    language: normalizeLanguageCode(label(meta.language || language?.[0]))
  };
}

// An index label can start with the writer and end with a storefront.
// Only reformat the display and artwork credit. The original release must
// still pass file, title and collection checks exactly as it was listed.
const initialledName = /^(?:\p{Lu}\.\s*){1,3}\p{Lu}\.?\s+[\p{Lu}][\p{L}\p{M}’'-]+$/u;
function recordingCredit(item) {
  let { title, author } = item;
  if (item.volume || item.bookId || item.source === 'stremio') return { title, author };
  const parts = !author && typeof title === 'string' ? title.split(/\s+[-–—]\s+/) : [];
  if (parts.length === 3 && /^itunes$/i.test(parts[2]) && parts[0] && parts[1]) {
    [title, author] = parts;
  }
  if (!author && parts.length === 1) {
    const possessive = title.match(/^(.{3,60}?s)['’]\s+(.+)$/u);
    if (possessive && initialledName.test(possessive[1])) {
      return { author: possessive[1], title: possessive[2] };
    }
  }
  if (author && initialledName.test(title) && !initialledName.test(author) &&
      (parts.length === 3 || /\s+[-–—]\s+/.test(item.name || ''))) {
    return { title: author, author: title };
  }
  return { title, author };
}

// Only accept an explicit credit attached to this title on the selected
// audio paths. Do not mine unrelated folders, artwork or adjacent files.
function fileNarrator(book, files) {
  const credits = new Set(), seen = new Set();
  for (const { name } of files) {
    const parts = name.split('/');
    for (const part of parts.slice(-3)) {
      if (seen.has(part) || !/\b(?:read|narrated)[ _]by[ _]/i.test(part)) continue;
      seen.add(part);
      const parsed = describeRelease({ name: part });
      if (!parsed?.narrator || !matchBook(book, parsed) ||
          !/^[\p{L}\p{M} .’',&-]{1,100}$/u.test(parsed.narrator)) return '';
      credits.add(parsed.narrator);
    }
  }
  return credits.size === 1 ? [...credits][0] : '';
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
function validatedAudioFiles(files, collectionFolder = '') {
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
    const checked = collectionFolder && name.startsWith(collectionFolder) ? name.slice(collectionFolder.length) : name;
    if (!Number.isSafeInteger(size) || size <= 0 || (bytes += size) > MAX_BYTES ||
        paths.has(name) || excluded.test(checked.replace(/_/g, ' '))) return [];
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

// Only a release declaring a set can supply volume numbers. Keep the
// declared range as a constraint, independently of the file list. A
// production note after a bitrate-labelled release is not a series name.
function declaredSeries(release) {
  if (!release?.title) return null;
  const range = release.title.match(/\b(?:(?:books?|volumes?|vols?\.?)\s*)?#?(\d{1,2})\s*(?:[-–—]|to|through)\s*#?(\d{1,2})\b/i);
  const list = !range && release.title.match(/\b\d{1,2}(?:\s*\+\s*\d{1,2})+\b/);
  const grouping = range || list;
  const subject = grouping ? release.title.slice(0, grouping.index) : release.title.split(/\s+[-–—]\s+/)[0];
  let name = searchText(subject);
  const completeLabel = /^(?:the )?complete | complete$/;
  const complete = completeLabel.test(name);
  const collective = / (?:series|saga|trilogy)$/.test(name);
  if (!grouping && !complete && !collective) return null;
  if (complete && /\b\d{2,3}\s*kb?p?s\b/i.test(release.name)) {
    name = name.replace(/ (?:updated|remastered|encoded|recorded) .+$/, '');
  }
  name = name.replace(completeLabel, '')
    .replace(/ (?:the )?complete (?:series|saga|trilogy)$/, '').replace(/ (?:series|saga|trilogy)$/, '');
  if (!name || /^(?:the|a|an|series|saga|trilogy)$/.test(name)) return null;
  const numbers = list ? list[0].split('+').map(Number) : null;
  return { name, explicit: Boolean(grouping || collective), numbers,
    first: range && Number(range[1]), last: range && Number(range[2]) };
}

function seriesName(release) {
  return declaredSeries(release)?.name || '';
}

const numberedTrack = /^(?:(.+?)\s+)?(\d{1,2})(?:[.)]| ?[-–—:])\s+(.+?)(?:\s+(?:pt\.?|part)\s+(\d{1,2}))?\.m4b$/i;
const numberedSuffix = /^(.+?),\s*(?:book|volume)\s+(\d{1,2})(?:\s+\(unabridged\))?\.m4b$/i;

// An ordinary "Complete ..." title can be one book with artwork. A
// declared or numbered set must never fall back to chapter handling.
function isNumberedSet(item) {
  const series = declaredSeries(describeRelease(item));
  if (!series || !Array.isArray(item.files)) return false;
  return series.explicit || item.files.some(file => {
    const path = file?.name || file?.short_name;
    if (typeof path !== 'string' || path.length > 1024) return false;
    const leaf = path.split(/[\\/]/).pop();
    return numberedTrack.test(leaf) || numberedSuffix.test(leaf);
  });
}

// A complete series can exceed the per-book size limit. Only split a
// single directory of explicitly numbered, individually titled M4Bs.
// Ordinary chapter files and ambiguous collections never take this path.
function seriesVolumes(item) {
  const files = item?.files;
  if (!Array.isArray(files) || files.length < 2 || files.length > MAX_FILES) return [];
  const release = describeRelease(item);
  const declaration = declaredSeries(release);
  const set = release?.name.match(readerSet);
  if (!declaration || (!release.author && !set)) return [];
  const { name: series, first, last } = declaration;
  const audio = new Set(), companions = [];
  let folder, numbering, author = release.author;
  const groups = new Map();
  for (const file of files) {
    const path = file?.name || file?.short_name;
    if (typeof path !== 'string' || path.length > 1024) return [];
    if (file.infected || file.zipped) return [];
    if (/\.(?:jpe?g|png|webp)$/i.test(path)) continue;
    const name = path.replace(/\\/g, '/');
    const dir = name.slice(0, name.lastIndexOf('/') + 1);
    if (set && folder === undefined) {
      const parts = dir.slice(0, -1).split(/\s+[-–—]\s+/);
      if (parts.length !== 2 || !/^[\p{L}\p{M} .’',-]{1,100}$/u.test(parts[0]) ||
          (author && !sameCreator(author, parts[0])) ||
          words(parts[1]) !== words([set[1], set[3], set[2], 'm4b'].join(' ')) ||
          excluded.test(dir.replace(/\bcollection\b/i, ''))) return [];
      author = parts[0];
    }
    folder ??= dir;
    if (dir !== folder) return [];
    if (set && name === dir + release.name + '.txt') continue;
    // Some providers pair each recording with the same-named ebook.
    // Never include the ebook in a volume or overlook an unrelated file.
    if (/\.(?:epub|mobi|azw3?|pdf)$/i.test(name)) {
      companions.push(name.slice(0, name.lastIndexOf('.')));
      continue;
    }
    const leaf = name.slice(dir.length);
    const suffix = leaf.match(numberedSuffix);
    const match = suffix ? [leaf, '', suffix[2], suffix[1]] : leaf.match(numberedTrack);
    if (!match) return [];
    const [, marker, number, title, part] = match;
    // Bare numbers could be chapters. Require either an explicit book
    // marker on every file or the complete series name in every title.
    const prefix = searchText(marker);
    const explicit = /^(?:book|volume|vol)$/.test(prefix);
    const convention = suffix ? 'suffix' : prefix;
    numbering ??= convention;
    if (numbering !== convention || (prefix && !explicit && prefix !== series)) return [];
    if (!prefix && !(' ' + searchText(title) + ' ').includes(' ' + series + ' ')) return [];
    audio.add(name.slice(0, -4));
    const volume = Number(number);
    const parsed = describeRelease({ name: title });
    if (!volume || parsed?.title !== title ||
        /\b(?:chapters?|track|disc|cd|part|pt|vol(?:ume)?)\b/i.test(title)) return [];
    if (!groups.has(volume)) groups.set(volume, { title, parts: new Map() });
    const group = groups.get(volume);
    const index = part ? Number(part) : 0;
    if ((part && !index) || title !== group.title || group.parts.has(index)) return [];
    group.parts.set(index, file);
  }
  if (groups.size < 2 || (first !== null && (first !== 1 || last !== groups.size))) return [];
  if (declaration.numbers && (declaration.numbers.length !== groups.size ||
      declaration.numbers.some((value, index) => value !== index + 1))) return [];
  if (companions.some(stem => !audio.has(stem))) return [];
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
    const tracks = validatedAudioFiles(ordered, set ? folder : '');
    if (tracks.length !== parts.size) return [];
    volumes.push({ volume, title, series, author, files: tracks });
  }
  return volumes;
}

module.exports = { describeRelease, recordingCredit, matchBook, searchRelevance, fileNarrator, audioFiles, isNumberedSet, seriesName, seriesVolumes, label, words, MAX_FILES, MAX_BYTES };
