'use strict';

const { EntityDecoder, ALL_ENTITIES } = require('@nodable/entities');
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

// These credits are projections of provider labels. Selection, recommendation
// and file verification must always use the unmodified release and volume.
const decoder = new EntityDecoder({ namedEntities: ALL_ENTITIES });
const initials = /^(?:(?:\p{Lu}\.\s*){1,3}\p{Lu}\.?|(?!THE |AND |US |UK |EU )\p{Lu}{2,4}(?= \p{Lu}\p{Ll}))\s+\p{Lu}[\p{L}\p{M}’'-]+$/u;
const separator = /\s+[-–—]\s+/u;
function writer(name) {
  if (!initials.test(name)) return name;
  return name.replace(/^([\p{Lu}.]+) /u, (_, prefix) => [...prefix.replaceAll('.', '')].join('.') + '. ');
}

function cleanCredit(value) {
  if (!value) return '';
  let decoded;
  try { decoded = value.includes('&') ? label(decoder.decode(value)) : value; }
  catch { return value; }
  // Some UTF-8 names have been read as Latin-1 by an index. Only use
  // the repaired text when the entire byte sequence decodes cleanly.
  if (decoded && /[ÃÂ][\x80-\xbf]/.test(decoded) && !/[^\x00-\xff]/.test(decoded)) {
    const repaired = Buffer.from(decoded, 'latin1').toString('utf8');
    if (!repaired.includes('\ufffd')) decoded = label(repaired);
  }
  return (decoded || value).replace(/\s*\[\s*(?:audible|pdf\s*\+?|librivox|@\d{2,3}|PL|ita|tntvillage)\s*\]/gi, '')
    .replace(/\s*(?:[-–—]\s*(?:äänikirja|audiobook)\s*)?\((?:Finnish|Swedish|Norwegian|Danish)\)$/iu, '')
    .replace(/(?:^|\s*\(?\s+[-–—]\s+)(?:(?:norsk|svensk|dansk)\s+)?(?:lydbok|ljudbok|talbok|unb)\b(?:\s+\(\d{4}\))?(?:\s+\*+reseed\*+)?$/iu, '')
    .replace(/^(?:[-–—:])\s*|,\s*$/g, '').trim();
}

function recordingCredit(item) {
  let { title, author } = item;
  if (item.volume || item.bookId || item.source === 'stremio' || !title) return { title, author };
  title = cleanCredit(title);
  author = cleanCredit(author);
  if (!author) {
    const set = title.match(/^([\p{L}\p{N}.-]+)\.([A-Z]{2,4})\.([\p{Lu}][\p{L}’'-]+)\.Complete(?:\.[A-Za-z]{2,3})?\.?$/u);
    if (set && initials.test(set[2] + ' ' + set[3])) {
      return { title: set[1].replaceAll('.', ' ') + ' (Complete series)', author: writer(set[2] + ' ' + set[3]) };
    }
    // Some filenames use hyphens in place of every space, even around "by".
    if (!title.includes(' ') && /-by-.+-audio-?book$/i.test(title)) {
      title = title.replace(/-audio-?book$/i, '').replaceAll('-', ' ');
    }
    title = title.replace(/^librivox\s+[-–—]\s+/i, '')
      .replace(/(?:['’]s)?\s+[-–—]\s+(?:a\s+)?librivox$/i, '')
      .replace(/\s+[-–—]\s+(?:itunes|audible|(?:19|20)\d\d(?:\s+\([^()]+\))*)$/i, '');
    const possessive = title.match(/^(.{3,60}?s)['’]\s+(.+)$/u);
    if (possessive && initials.test(possessive[1])) {
      return { title: possessive[2], author: writer(possessive[1]) };
    }
    const byline = title.match(/^(.+?)\s+(?:by|av)\s+([^()]{3,80}?)(?:\s+\([^()]+\))?$/iu);
    if (byline && (/\sby\s/i.test(title) || initials.test(byline[2]))) {
      return { title: byline[1], author: writer(byline[2]) };
    }
    const parts = title.split(separator);
    if (parts.length === 2 && parts.every(Boolean)) {
      [title, author] = parts;
    } else if (parts.length === 3 && initials.test(parts[1]) && /\b(?:radio?|production|audio drama)$/i.test(parts[2])) {
      return { title: parts[0], author: writer(parts[1]) };
    } else if (parts.length >= 3 && initials.test(parts[0])) {
      return { title: parts.slice(1).join(' - '), author: writer(parts[0]) };
    }
  }
  if (author) {
    const reader = author.match(/^(.{2,60}?)\.\s+(?:read|narrated)\s+.+/i);
    if (reader && initials.test(reader[1])) author = reader[1];
    // An author-first filename can put a timed title in the byline.
    // Keep ambiguous pairs of names and explicit "by" credits as given.
    const timedTitle = /\bin \d{1,3}\s*(?:min(?:ute)?s?|hours?)$/i.test(author) &&
      /^\p{Lu}[\p{L}’'-]+(?: \p{Lu}[\p{L}’'-]+){1,3}$/u.test(title);
    if ((initials.test(title) || timedTitle) && !initials.test(author) && separator.test(item.name || item.title)) {
      return { title: author, author: writer(title) };
    }
    return { title, author: writer(author) };
  }
  // The title may touch an initialled byline with no separator. Reject
  // references to the writer ("a life of …") and unmarked prose.
  const start = title.match(/^(\S+\s+[\p{L}’'-]+)\s+(\p{Lu}.*)$/u);
  if (start && initials.test(start[1])) {
    return { title: start[2], author: writer(start[1]) };
  }
  const end = title.match(/^(.+?)(,?\s+)(\S+\s+[\p{L}’'-]+)(?:\s+\([\p{L}\p{M} ]+\))?$/u);
  if (end && initials.test(end[3]) && (end[2].includes(',') || !end[1].includes(' '))) {
    return { title: end[1], author: writer(end[3]) };
  }
  return { title, author };
}

// Only strip presentation details from the lookup copy. Keep the provider's
// title, reader, language, and edition qualifiers in the visible result.
const production = /^(?:[A-Z]{2,6} (?:radio|audio) drama|full cast dram(?:a)?ti[sz]ation)(?: \[\d{2,3}\])?$/i;
function workTitle(title) {
  const parts = title.split(separator);
  if (parts.length > 1 && production.test(parts.at(-1))) title = parts.slice(0, -1).join(' - ');
  const reading = title.match(/^[\p{L}\p{M} .’'-]{3,72} reading ["“](.+)["”]$/iu);
  return (reading?.[1] || title)
    .replace(/\s+reader:?\s+\p{Lu}[\p{L}’'-]+(?:\s+\p{Lu}[\p{L}’'-]+){1,3}$/u, '')
    .replace(/\s*\[\s*(?:greek|finnish|swedish|danish|norwegian|[\p{L} ]{1,40} records\s*\d{4})\s*\]$/iu, '')
    .replace(/,\s+(?:19|20)\d\d\s+[\p{L} .'-]{2,50}\s+\([^()]+\)$/u, '')
    .replace(/\s+-\s*(?:svensk|norsk|dansk)$/i, '')
    .replace(/\s+\(\s*[, ]*\s*\)$/, '').replace(/\s+\.$/, '').trim();
}

// Presentation tags can end up attached to either field. Parse only the
// artwork copy, before comparing credits across the search results.
function artworkFields(item, { title, author = '' }) {
  if (item.volume || item.bookId || item.source !== 'catalog') return { title, author };
  if (author) {
    if (/\sby\s/i.test(item.name || '')) {
      author = author.replace(/\s+[-–—]\s+BBC Radio(?:\s+[-–—]\s+[\w-]{1,24})?$/i, '')
        .replace(/(\p{L}) (?:19|20)\d{2}$/u, '$1');
      if (/\s+\[BBC\]$/i.test(title)) {
        title = title.replace(/\s+\[BBC\]$/i, '');
        author = author.replace(/^(\p{Lu}\p{Ll}+ \p{Lu}\p{Ll}+) [A-Z]{4,6}$/u, '$1');
      }
    }
    return { title, author: author.replace(/\s+\(BBC (?:19|20)\d{2}\)$/i, '') };
  }
  let pair = title.replace(/\s+[-–—]\s+(?:chapteri[sz]ed|audible (?:cbr|vbr) \d{2,3}k)$/i, '')
    .replace(/\s+\(\s*[-–—]\s+Naxos\)$/i, '');
  if (/\baudio ?book\s+-\s+mp3\s+-/i.test(item.name || '')) pair = pair.replace(/(?:\s+-){3}\s+[\w-]{1,24}$/, '');
  const parts = pair.split(separator);
  return pair !== title && parts.length === 2 && parts.every(Boolean)
    ? { title: parts[0], author: parts[1] } : { title, author };
}

// A hyphen can separate the fields in either direction. Only consider
// independent, identifiable credits when filling a missing byline.
function recordingPeers(items) {
  const credits = items.map(item => {
    const { title, author } = artworkFields(item, recordingCredit(item));
    return { title: workTitle(title), author, language: item.language, volume: item.volume };
  });
  const firstFields = new Map();
  for (const p of credits) {
    const first = words(p.title);
    if (!firstFields.has(first)) firstFields.set(first, new Set());
    firstFields.get(first).add(words(p.author));
  }
  return credits.map((p, index) => {
    const item = items[index];
    // Two mirrors of "A - B" and "B - A" cannot establish which side
    // is the author. A different book or explicit byline can.
    const other = firstFields.get(words(p.author));
    if (item.volume || item.source === 'stremio' || initials.test(p.author) || /\sby\s/i.test(item.name || '') ||
        (/\p{L}/u.test(p.author) && other && (other.size > 1 || !other.has(words(p.title))))) return p;
    return { ...p, author: '' };
  });
}

function titledVolume(title, author, peers) {
  // "Series Book 3 Title" and "Title (Series #3)" must agree on the
  // complete title, author, series and number before sharing a cover.
  const prefixed = title.match(/^(.{2,80}?)\s+book\s+(\d{1,2})\s+(.+)$/i);
  if (prefixed && peers.some(p => {
    const m = p.title.match(/^(.+?)\s+\((.+?)\s+#(\d{1,2})\)(?:\s+\(REQ\))?$/i);
    return m && words(p.author) === words(author) && words(m[1]) === words(prefixed[3]) &&
      words(m[2]) === words(prefixed[1]) && m[3] === prefixed[2];
  })) return prefixed[3];
  const series = title.match(/^(.+?)\s+[-–—]\s+(.{1,80}\b(?:trilogy|series|saga|cycle))\s+[-–—]\s+book\s+\d{1,2}$/iu) ||
    title.match(/^(.+?)\s+\((.{2,80})\s+book\s+\d{1,2}\)$/i);
  return series && words(series[1]) !== words(series[2]) ? series[1] : title;
}

// Only artwork may borrow a corroborated byline from the same search.
// Keep numbers, word order, and any explicit creator or language conflict.
function jacketCredit({ title, author = '', language }, peers = []) {
  if (production.test(author)) author = '';
  if (/^the .*?\bof\b.+/i.test(author) && (/\(complete\s*\)$/i.test(author) ||
      peers.some(p => p.title && words(p.title) === words(title + ' ' + author)))) {
    title += ' - ' + author.replace(/\s*\(complete\s*\)$/i, '');
    author = '';
  }
  if (author && /^(?:book|vol(?:ume)?\.?)\s+\d+$/i.test(author)) {
    return { title: title + ' - ' + author, author: '' };
  }
  if (author && peers.some(p => p.author && words(p.author) === words(title)) &&
      !peers.some(p => p.author && words(p.author) === words(author) && words(p.title) !== words(title))) {
    [title, author] = [author, title];
  }
  title = workTitle(title);
  if (author) {
    const set = title.match(/^(.{4,80}?)serien$/iu);
    if (set) return { title: set[1] + ' (Complete series)', author };
    return { title: titledVolume(title, author, peers), author };
  }
  // Recover an unspaced separator only for a name credited independently
  // on a second listing. Never split ordinary hyphenated names or words.
  const byline = title.match(/^(.{1,160}?)\s*(?:[-–—]{1,2}|:)\s*(.+)$/u) || title.match(/^(.+?)\s+\(([^()]+)\)$/);
  if (byline) {
    const first = peers.find(p => p.author && words(p.author) === words(byline[1]));
    const last = peers.find(p => p.author && words(p.author) === words(byline[2]));
    if (first && !last) {
      const dated = byline[2].match(/^(?:1[5-9]|20)\d{2}\s+[-–—]\s+(.+)$/);
      if (dated && peers.some(p => words(p.author) === words(first.author) && words(p.title) === words(dated[1]))) {
        return { title: dated[1], author: first.author };
      }
      const numbered = byline[2].match(/^(\d{1,2}) - (.+?) - (.+)$/);
      const volume = numbered && peers.find(p => p.volume === Number(numbered[1]) && sameCreator(p.author, first.author) &&
        words(p.title) === words(numbered[2]) && words(p.title) === words(numbered[3]));
      // Mixed-case uploader tags use several case switches. Keep ordinary
      // qualifiers such as [Abridged], [StudyGuide] and [Book 2].
      const work = byline[2].replace(/\s+\[([\p{L}]{5,20})\]$/u, (raw, tag) =>
        tag.match(/\p{Ll}\p{Lu}/gu)?.length >= 2 ? '' : raw);
      return { title: volume?.title || work, author: first.author };
    }
    if (last && !first) return { title: byline[1], author: last.author };
  }
  const core = value => searchText(value).split(' ').filter(t => !/^(?:and|the|of|an?)$/.test(t)).join(' ');
  const key = core(title);
  const long = key.length >= 14 && key.split(' ').length >= 3;
  const matches = peers.filter(p => p.author && (!language || !p.language || p.language === language) &&
    (long ? core(p.title) === key : words(p.title) === words(title)));
  if (matches.length >= (long ? 1 : 2) && matches.every(p => sameCreator(p.author, matches[0].author))) {
    return { title: matches[0].title, author: matches[0].author };
  }
  return { title, author };
}

function recordingJacket(item, display, peers) {
  let { title, author } = artworkFields(item, display);
  if (item.volume) return { title, author };
  if (item.source === 'stremio' || (author && /\sby\s/i.test(item.name || ''))) {
    return { title: titledVolume(workTitle(title), author, peers), author };
  }
  if (/\bcomplete and unabridged\b/i.test(item.name || '')) title = title.replace(/ complete and$/i, '');
  // A dotted release name or an excerpt can reuse the book's jacket
  // only when its title and byline are independently present together.
  if (!author) {
    const dotted = item.name?.match(/^(.+?)\.audio\.?book\.(?:mp3|m4[ab])(?:-[\w-]{1,20})?$/i);
    const reading = title.match(/^([\p{L}’'-]+) reads excerpts from (.+?) from .{1,60} (?:edition|cd)\b/iu);
    if (dotted || reading) {
      const shared = peers.filter(p => p.author && (dotted
        ? words(dotted[1]) === words(p.title + ' ' + p.author)
        : words(reading[2]) === words(p.title) && words(p.author).split(' ').at(-1) === words(reading[1])));
      if (shared.length && shared.every(p => sameCreator(p.author, shared[0].author))) {
        return { title: shared[0].title, author: shared[0].author };
      }
    }
  }
  const credit = jacketCredit({ title, author, language: item.language }, peers);
  // A single unlabeled "A - B" may be in either order. Check both
  // against catalog data, without reversing an explicit credit.
  if (author && credit.author === author && credit.title === title && item.title === display.title &&
      item.author === display.author && separator.test(item.name || '') && !initials.test(author) &&
      !peers.some(p => words(p.author) === words(author))) credit.unordered = true;
  return credit;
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

// A catalog may omit a print edition label or a saint's honorific. Only
// accept that difference when the single audio filename independently
// identifies the full TorBox title. Never use a prefix or a search score.
function matchAudioRelease(book, release, files) {
  const exact = matchBook(book, release);
  if (exact || !book?.author || !release?.author || files.length !== 1) return exact;
  if (book.narrator && release.narrator && words(book.narrator) !== words(release.narrator)) return null;
  const stem = words(files[0].name.split('/').pop().replace(format, ''));
  let { title, author } = release;
  if (words(author) === stem) [title, author] = [author, title];
  if (!stem || words(title) !== stem) return null;
  const work = stem.replace(/ (?:linked to the bible and )?illustrated(?: edition)?$/, '');
  const byline = value => words(value).replace(/^(?:st|saint) (?=\S+ \S)/, '');
  const writer = byline(author);
  if (!writer.includes(' ') || writer !== byline(book.author)) return null;
  return matchBook(book, { ...release, title: work, author: book.author });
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

module.exports = { describeRelease, recordingCredit, recordingPeers, recordingJacket, jacketCredit, matchBook, matchAudioRelease, searchRelevance, fileNarrator, audioFiles, isNumberedSet, seriesName, seriesVolumes, label, words, MAX_FILES, MAX_BYTES };
