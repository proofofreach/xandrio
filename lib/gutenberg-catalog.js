'use strict';

/**
 * Local search over Project Gutenberg's own catalog.
 *
 * Project Gutenberg publishes its whole catalog as one weekly CSV file for
 * software to use (https://www.gutenberg.org/ebooks/offline_catalogs.html).
 * Searching a local copy needs no third-party API, so a search cannot be
 * refused, rate limited or slowed by one. The file is about 6 MB compressed.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');

const CATALOG_URL = 'https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv.gz';
const REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const REFRESH_RETRY_MS = 60 * 60 * 1000;
// The index holds about 35 MB. Release it when nobody searches.
const IDLE_RELEASE_MS = 60 * 60 * 1000;
const MAX_RESULTS = 32;
const COLUMNS = ['Text#', 'Type', 'Issued', 'Title', 'Language', 'Authors', 'Subjects'];
const IGNORED_WORDS = new Set(['a', 'an', 'and', 'by', 'in', 'of', 'the', 'to', 'epub', 'ebook']);

function normalize(value) {
  return String(value || '').normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
    .replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const withoutArticle = value => value.replace(/^(?:the|an|a) /, '');

function parseRecord(record) {
  const fields = [];
  const pattern = /(?:"((?:[^"]|"")*)"|([^,]*))(,|$)/gy;
  for (let match; (match = pattern.exec(record));) {
    fields.push(match[1] === undefined ? match[2] : match[1].replaceAll('""', '"'));
    if (!match[3]) break;
  }
  return fields;
}

/** "Austen, Jane, 1775-1817; Someone, Else [Translator]" is "Jane Austen". */
function primaryAuthor(authors) {
  const people = String(authors || '').split(';').map(name => name.trim()).filter(Boolean);
  const person = people.find(name => !/\[[^\]]+\]$/.test(name)) || people[0] || '';
  const parts = person.replace(/\s*\[[^\]]+\]$/, '').split(',').map(part => part.trim()).filter(Boolean);
  // Trailing parts are life dates or titles such as "Emperor of Rome".
  if (parts.length < 2 || /\d| of /.test(parts[1])) return parts[0] || 'Unknown';
  if (/^\p{Ll}/u.test(parts[1])) return `${parts[0]} ${parts[1]}`;
  return `${parts[1].replace(/\s*\([^)]*\)$/, '')} ${parts[0]}`;
}

// A field cut from a larger string keeps all of that string in memory.
const ownCopy = value => Buffer.from(value).toString();

/** Keep only what a search compares; the rest is worked out for matches. */
function toBook(record) {
  const [id, type, , title, language, authors, subjects] = parseRecord(record);
  if (type !== 'Text' || !/^\d+$/.test(id) || !title) return null;
  return {
    id: Number(id),
    title: ownCopy(title.split(/\s*\n\s*/).filter(Boolean).join(': ')),
    authors: ownCopy(authors),
    language: ownCopy(language),
    subjects: ownCopy(subjects.split(';', 8).join(';')),
    // Every word starts after a space, so " word" matches word beginnings only.
    key: ownCopy(` ${normalize(title)} ${normalize(authors)}`)
  };
}

const languageCodes = book => book.language.split(';').map(code => code.trim().toLowerCase()).filter(Boolean);

/** Read the catalog as a stream, so parsing never holds the event loop. */
async function readCatalog(filePath) {
  const books = [];
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let record = '';
  let header = null;
  const finishLine = line => {
    record = record ? `${record}\n${line}` : line;
    // A quoted field can contain line breaks: the record is whole only when
    // its quotes are balanced.
    if ((record.split('"').length - 1) % 2) return;
    const complete = record;
    record = '';
    if (!header) {
      header = parseRecord(complete.replace(/^\uFEFF/, ''));
      if (COLUMNS.some((name, index) => header[index] !== name)) {
        throw new Error('Project Gutenberg catalog has an unexpected format');
      }
      return;
    }
    const book = toBook(complete);
    if (book) books.push(book);
  };
  const source = fs.createReadStream(filePath);
  const gunzip = zlib.createGunzip();
  source.on('error', error => gunzip.destroy(error));
  try {
    for await (const chunk of source.pipe(gunzip)) {
      const lines = (pending + decoder.write(chunk)).split('\n');
      pending = lines.pop();
      for (const line of lines) finishLine(line.replace(/\r$/, ''));
    }
  } finally {
    source.destroy();
  }
  if (pending) finishLine(pending);
  if (books.length === 0) throw new Error('Project Gutenberg catalog is empty');
  return books;
}

function rank(book, phrase, words) {
  const title = withoutArticle(normalize(book.title));
  const mainTitle = withoutArticle(normalize(book.title.split(/[:;]/)[0]));
  if (title === phrase || mainTitle === phrase || normalize(book.author) === phrase) return 4;
  if (title.startsWith(`${phrase} `)) return 3;
  if (` ${title}`.includes(` ${phrase}`)) return 2;
  return words.every(word => ` ${title}`.includes(` ${word}`)) ? 1 : 0;
}

function searchBooks(books, query, language) {
  const phrase = withoutArticle(normalize(query));
  const all = phrase.split(' ').filter(Boolean);
  const meaningful = all.filter(word => !IGNORED_WORDS.has(word));
  const words = meaningful.length ? meaningful : all;
  if (words.length === 0) return [];
  // Han text has no spaces between words, so a match can start anywhere.
  const needles = words.map(word => /\p{Script=Han}/u.test(word) ? word : ` ${word}`);
  return books
    .filter(book => needles.every(needle => book.key.includes(needle))
      && (!language || language === 'all' || languageCodes(book).includes(language)))
    .map(match => {
      const book = { ...match, author: primaryAuthor(match.authors), languages: languageCodes(match) };
      return { book, rank: rank(book, phrase, words) };
    })
    // Low numbers are the classics that were digitized first.
    .sort((a, b) => b.rank - a.rank || a.book.id - b.book.id)
    .slice(0, MAX_RESULTS)
    .map(({ book }) => book);
}

/**
 * `fetchCatalog(url, destination)` publishes the file atomically at
 * `destination`.
 */
function createGutenbergCatalog({ filePath, fetchCatalog, now = Date.now, onError = () => {} }) {
  let index = null;
  let loading = null;
  let refreshing = null;
  let retryAt = 0;
  let idleTimer = null;

  function publish(books) {
    index = { books };
    return index;
  }

  function refresh() {
    refreshing ??= (async () => {
      const incoming = path.join(path.dirname(filePath), `next-${path.basename(filePath)}`);
      try {
        await fetchCatalog(CATALOG_URL, incoming);
        // Read it before it replaces the copy that works.
        const books = await readCatalog(incoming);
        await fs.promises.rename(incoming, filePath);
        return publish(books);
      } catch (error) {
        retryAt = now() + REFRESH_RETRY_MS;
        await fs.promises.rm(incoming, { force: true }).catch(() => {});
        throw error;
      }
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  async function load() {
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (stat) {
      try {
        if (!index) publish(await readCatalog(filePath));
        if (now() - stat.mtimeMs > REFRESH_AFTER_MS && now() >= retryAt) refresh().catch(onError);
        return index;
      } catch (error) {
        onError(error);
      }
    }
    return refresh();
  }

  async function search(query, { language } = {}) {
    loading ??= load().finally(() => { loading = null; });
    const { books } = await loading;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { index = null; }, IDLE_RELEASE_MS);
    idleTimer.unref?.();
    return searchBooks(books, query, language);
  }

  return { search };
}

module.exports = { CATALOG_URL, createGutenbergCatalog, primaryAuthor, readCatalog, searchBooks };
