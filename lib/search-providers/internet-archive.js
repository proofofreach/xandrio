const { requestRemote, declaredLength, readBoundedBuffer } = require('../remote-fetch');
const { streamResponseToFile } = require('../remote-download');
const { assertAllowedDownloadHost, INTERNET_ARCHIVE_HOSTS } = require('../download-hosts');
const { normalizeLanguageCode } = require('../book-language');
const { creatorIdentityProfiles, creatorProfilesCompatible } = require('../search-work-normalization');
const { providerBookId } = require('./book-id');

const ADVANCED_SEARCH_URL = 'https://archive.org/advancedsearch.php';
const METADATA_URL = 'https://archive.org/metadata';
const DOWNLOAD_URL = 'https://archive.org/download';
const SEARCH_TIMEOUT_MS = Number(process.env.INTERNET_ARCHIVE_SEARCH_TIMEOUT_MS || 12000);
const METADATA_TIMEOUT_MS = Number(process.env.INTERNET_ARCHIVE_METADATA_TIMEOUT_MS || 8000);
const DOWNLOAD_TIMEOUT_MS = Number(process.env.INTERNET_ARCHIVE_DOWNLOAD_TIMEOUT_MS || 45000);
const MAX_JSON_BYTES = Number(process.env.INTERNET_ARCHIVE_MAX_JSON_BYTES || 4 * 1024 * 1024);
const MAX_DOWNLOAD_BYTES = Number(process.env.INTERNET_ARCHIVE_MAX_DOWNLOAD_BYTES || 1024 * 1024 * 1024);
const USER_AGENT = 'Xandrio-Audiobook-Player/1.0';

function remoteOptions(timeoutMs) {
  return {
    timeoutMs,
    maxRedirects: 3,
    headersForUrl: () => ({ 'User-Agent': USER_AGENT })
  };
}

function safeHash(identifier) {
  return providerBookId('ia-', identifier, 120);
}

// The item a result downloads from. The client sends both `iaIdentifier` and
// `downloadUrl`; when they name different items there is no single answer.
function resultIdentifier(result = {}) {
  const claimed = String(result.iaIdentifier || '');
  if (!result.downloadUrl) return claimed;
  let fromUrl = '';
  try {
    const segments = new URL(result.downloadUrl).pathname.split('/');
    if (segments[1] === 'download' && segments[2]) fromUrl = decodeURIComponent(segments[2]);
  } catch {
    return '';
  }
  if (!fromUrl || (claimed && claimed !== fromUrl)) return '';
  return fromUrl;
}

/** The book id of a result, derived from the item it downloads. */
function bookId(result) {
  const identifier = resultIdentifier(result);
  return identifier ? safeHash(identifier) : null;
}

function firstValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

function fileUrl(identifier, fileName) {
  return `${DOWNLOAD_URL}/${encodeURIComponent(identifier)}/${encodeURIComponent(fileName)}`;
}

function chooseDownloadFile(files = []) {
  const usable = files.filter(file => {
    const name = String(file.name || '');
    const format = String(file.format || '');
    return name && !/lcp|encrypted/i.test(name) && !/encrypted/i.test(format);
  });

  const epub = usable.find(file =>
    String(file.format || '').toLowerCase() === 'epub' &&
    /\.epub$/i.test(String(file.name || ''))
  );
  if (epub) return { file: epub, format: 'EPUB' };

  const pdf = usable.find(file =>
    /text pdf/i.test(String(file.format || '')) &&
    /\.pdf$/i.test(String(file.name || ''))
  );
  if (pdf) return { file: pdf, format: 'PDF' };

  return null;
}

async function fetchJson(url, timeoutMs, signal) {
  const remote = await requestRemote(url, { ...remoteOptions(timeoutMs), signal });
  try {
    const { response } = remote;
    if (!response.ok) throw new Error(`Internet Archive API error: ${response.status} ${response.statusText}`);
    return JSON.parse((await readBoundedBuffer(response, MAX_JSON_BYTES)).toString('utf8'));
  } finally {
    remote.close();
  }
}

// An item's files rarely change, and one slow record can take seconds. Keep
// only the fields a result needs, not the full file list.
const ITEM_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CACHED_ITEMS = 500;
const cachedItems = new Map();

async function itemRecord(identifier, signal) {
  const cached = cachedItems.get(identifier);
  if (cached?.until > Date.now()) return cached.item;
  const body = await fetchJson(`${METADATA_URL}/${encodeURIComponent(identifier)}`, METADATA_TIMEOUT_MS, signal);
  const { title, creator, publisher, language, description } = body.metadata || {};
  const item = { metadata: { title, creator, publisher, language, description }, chosen: chooseDownloadFile(body.files || []) };
  cachedItems.delete(identifier);
  cachedItems.set(identifier, { item, until: Date.now() + ITEM_TTL_MS });
  if (cachedItems.size > MAX_CACHED_ITEMS) cachedItems.delete(cachedItems.keys().next().value);
  return item;
}

async function enrichDoc(doc, signal) {
  const identifier = String(doc.identifier || '');
  if (!identifier) return null;
  const metadata = await itemRecord(identifier, signal);
  const { chosen } = metadata;
  if (!chosen) return null;

  const title = firstValue(doc.title) || firstValue(metadata.metadata?.title) || identifier;
  const author = firstValue(doc.creator) || firstValue(metadata.metadata?.creator) || 'Unknown';
  const downloadUrl = fileUrl(identifier, chosen.file.name);
  return {
    title,
    author,
    format: chosen.format,
    size: formatBytes(chosen.file.size),
    hash: safeHash(identifier),
    iaIdentifier: identifier,
    iaFile: chosen.file.name,
    publisher: firstValue(doc.publisher) || firstValue(metadata.metadata?.publisher) || 'Internet Archive',
    language: normalizeLanguageCode(firstValue(doc.language) || firstValue(metadata.metadata?.language)),
    url: `https://archive.org/details/${encodeURIComponent(identifier)}`,
    source: 'internetarchive',
    downloadUrl,
    filePath: chosen.file.name,
    description: firstValue(metadata.metadata?.description),
    _year: firstValue(doc.year) || String(firstValue(doc.date) || '').slice(0, 4)
  };
}

async function searchIndex(query, rows, signal, timeoutMs = SEARCH_TIMEOUT_MS) {
  const params = new URLSearchParams();
  params.set('q', `(${query}) AND mediatype:texts`);
  params.set('output', 'json');
  params.set('rows', String(rows));
  params.set('page', '1');
  for (const field of ['identifier', 'title', 'creator', 'date', 'year', 'language', 'publisher', 'downloads']) {
    params.append('fl[]', field);
  }
  params.set('sort[]', 'downloads desc');

  const body = await fetchJson(`${ADVANCED_SEARCH_URL}?${params}`, timeoutMs, signal);
  const docs = body.response?.docs;
  if (!Array.isArray(docs)) throw new Error('Invalid Internet Archive search response');
  return { docs: docs.slice(0, rows), more: body.response.numFound > rows };
}

// Search more title records than we can afford to probe for files. Never
// interpolate field expressions, quotes or user-supplied operators here.
const TITLE_ROWS = 160;
// How long slower items may still arrive after the first usable edition, and
// after an edition that matches both the title and the author.
const EDITION_GRACE_MS = 1500;
const ALTERNATIVE_GRACE_MS = 500;
function plainTitle(query) {
  return query.length <= 180 && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} '’.,–—-]*$/u.test(query) &&
    !/\b(?:AND|OR|NOT)\b/.test(query) && !/^[\d -]{10,}[\dX]$/i.test(query);
}

function titleKey(value) {
  return String(value || '').slice(0, 400).normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim().replace(/^(?:the|an|a) /, '');
}

async function authorHint(query, { resolveQueryIdentity, language, signal }) {
  if (!resolveQueryIdentity) return [];
  const budget = AbortSignal.timeout(1500);
  try {
    const identity = await resolveQueryIdentity({ title: query, queryTitle: query, language }, {
      timeoutMs: 1500, signal: signal ? AbortSignal.any([signal, budget]) : budget
    });
    if (identity?.openLibraryWorkKey && ['medium', 'high'].includes(identity.confidence?.level) &&
        titleKey(identity.title) === titleKey(query)) return creatorIdentityProfiles(identity.author);
  } catch { /* Optional metadata cannot veto a title match. */ }
  return [];
}

async function targetTitle(query, opts) {
  const clause = 'title:"' + query + '"';
  const [{ docs, more }, profiles] = await Promise.all([
    searchIndex(clause + ' OR creator:"' + query + '"', TITLE_ROWS, opts.signal),
    authorHint(query, opts)
  ]);
  const title = titleKey(query);
  const language = normalizeLanguageCode(opts.language);
  const acceptsLanguage = doc => {
    const lang = normalizeLanguageCode(firstValue(doc?.language));
    return !language || language === 'all' || !lang || lang === language;
  };
  const sameAuthor = doc => profiles.length > 0 &&
    creatorProfilesCompatible(profiles, creatorIdentityProfiles(firstValue(doc?.creator)));
  // Narrow only when the initial page did not cover the likely author.
  // The tokens come from normalized names and can appear in either order.
  const names = profiles[0]?.split(' ').filter(token => /^[a-z0-9]{2,}$/.test(token)).slice(0, 4);
  if (more && names?.length && !docs.some(doc => acceptsLanguage(doc) && sameAuthor(doc))) {
    const terms = names.map(name => '"' + name + '"').join(' AND ');
    try {
      const focused = await searchIndex(clause + ' AND creator:(' + terms + ')', 12, opts.signal, 1800);
      docs.unshift(...focused.docs);
    } catch { opts.signal?.throwIfAborted(); } // Keep the available title matches.
  }
  const seen = new Set();
  const ranked = [];
  for (const doc of docs) {
    if (!doc?.identifier || seen.has(doc.identifier) || !acceptsLanguage(doc)) continue;
    seen.add(doc.identifier);
    const raw = String(firstValue(doc.title) || '').slice(0, 400);
    const exact = titleKey(raw) === title;
    const parts = raw.split(/:|\s[-–—]\s/).map(titleKey);
    const segment = parts.includes(title);
    const matched = Boolean(title && (exact || segment) && sameAuthor(doc));
    // Some records prefix the actual title with the imprint and author.
    // Reserve a file check for these even when Open Library is offline.
    const creator = titleKey(firstValue(doc.creator));
    const credited = creator.includes(' ') && parts.at(-1) === title &&
      parts.slice(0, -1).some(part => part === creator || part.endsWith(' ' + creator));
    const rank = matched ? 5 : credited ? 4 : exact ? 3 : segment ? 2 : creator === title ? 1 : 0;
    ranked.push({ doc, matched, rank });
  }
  return ranked.sort((a, b) => b.rank - a.rank);
}

async function search(query, opts = {}) {
  const requested = Number(opts.rows || process.env.INTERNET_ARCHIVE_SEARCH_ROWS || 12);
  const rows = Number.isFinite(requested) ? Math.max(1, Math.min(Math.trunc(requested), 30)) : 12;
  let candidates = plainTitle(query) ? await targetTitle(query, opts) : [];
  if (!candidates.length) {
    const { docs } = await searchIndex(query, rows, opts.signal);
    candidates = docs.map(doc => ({ doc }));
  }
  opts.signal?.throwIfAborted();
  // A slow item must not stall the editions that have a usable file. The wait
  // is shorter once the requested book itself is among them.
  const alternatives = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, alternatives.signal]) : alternatives.signal;
  const language = normalizeLanguageCode(opts.language);
  let timer;
  let deadline = Infinity;
  const stopWaitingIn = ms => {
    if (Date.now() + ms >= deadline) return;
    deadline = Date.now() + ms;
    clearTimeout(timer);
    timer = setTimeout(() => alternatives.abort(), ms);
  };
  const enriched = await Promise.allSettled(candidates.slice(0, rows).map(async ({ doc, matched }) => {
    const edition = await enrichDoc(doc, signal);
    if (edition && (!language || language === 'all' || language === edition.language)) {
      if (matched) edition.archiveTitleAuthorMatch = true;
      stopWaitingIn(matched ? ALTERNATIVE_GRACE_MS : EDITION_GRACE_MS);
    }
    return edition;
  }));
  clearTimeout(timer);
  opts.signal?.throwIfAborted();
  if (enriched.length && enriched.every(result => result.status === 'rejected')) throw enriched[0].reason;
  return enriched
    .filter(result => result.status === 'fulfilled' && result.value)
    .map(result => result.value);
}

async function download(result, destPath) {
  const url = result.downloadUrl || (result.iaIdentifier && result.iaFile
    ? fileUrl(result.iaIdentifier, result.iaFile)
    : '');
  if (!url) throw new Error('Internet Archive result has no downloadable file');
  // `downloadUrl` is client-supplied; `fileUrl()` is server-built. Only the
  // former can point elsewhere, and both go through the same check.
  assertAllowedDownloadHost(url, INTERNET_ARCHIVE_HOSTS, 'Internet Archive');
  if (!resultIdentifier(result)) throw new Error('Internet Archive result names no single item');

  const remote = await requestRemote(url, remoteOptions(DOWNLOAD_TIMEOUT_MS));
  try {
    const { response } = remote;
    if (!response.ok) throw new Error(`Internet Archive download failed: ${response.status} ${response.statusText}`);
    if (!response.body) throw new Error('Internet Archive download returned an empty response');
    const length = declaredLength(response);
    if (length !== null && length > MAX_DOWNLOAD_BYTES) {
      throw new Error('Internet Archive download exceeds the allowed size');
    }

    await streamResponseToFile(response, destPath, MAX_DOWNLOAD_BYTES);
  } finally {
    remote.close();
  }
}

module.exports = {
  search,
  download,
  bookId,
  __test: {
    chooseDownloadFile,
    safeHash,
    formatBytes
  }
};
