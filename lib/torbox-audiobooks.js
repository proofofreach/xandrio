'use strict';

const fs = require('node:fs/promises');
const { isIP } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { FormData } = require('undici');
const { isSafeRemoteUrl, readBoundedBuffer, requestRemote } = require('./remote-fetch');
const { streamResponseToFile } = require('./remote-download');
const { describeRelease, matchBook, audioFiles, words } = require('./audiobook-selection');

const API = 'https://api.torbox.app/v1/api/';
const TYPES = { torrent: ['torrents', 'torrent_id'], usenet: ['usenet', 'usenet_id'], webdl: ['webdl', 'web_id'] };
const validHash = value => typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : '';
const validId = id => Number.isSafeInteger(id) && id > 0;
const ready = item => item?.download_present === true && item.download_finished === true && !item.airlocked;
const hasFileIds = files => files.every(f => Number.isSafeInteger(f.id) && f.id >= 0) &&
  new Set(files.map(f => f.id)).size === files.length;

class AudiobookError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

async function readJson(url, { signal, headers = {}, body } = {}) {
  const { response, close } = await requestRemote(url, {
    timeoutMs: 10000, maxRedirects: 0, signal, method: body ? 'POST' : 'GET', body,
    headersForUrl: () => ({ Accept: 'application/json', 'User-Agent': 'Xandrio/1.0', ...headers })
  });
  try {
    const data = JSON.parse((await readBoundedBuffer(response, 3 * 1024 * 1024)).toString('utf8'));
    if (!response.ok || data?.success === false) {
      // Upstream messages and URLs can include credentials.
      throw Object.assign(new Error('Source request failed'), { providerCode: data?.error, httpStatus: response.status });
    }
    return data;
  } finally { close(); }
}

async function torbox(config, endpoint, query, signal, body) {
  const url = new URL(endpoint, API);
  url.search = new URLSearchParams(query);
  const headers = { Authorization: 'Bearer ' + config.apiKey };
  if (typeof body === 'string') headers['Content-Type'] = 'application/json';
  const result = await readJson(url, { signal, headers, body });
  if (result?.success !== true) throw new Error('Invalid TorBox response');
  return result.data;
}

function catalogUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const normalized = value.trim().replace(/^stremio:\/\//i, 'https://');
  if (!/^https:\/\/[^/]/i.test(normalized) || /[\\\s?#]/.test(normalized) || !isSafeRemoteUrl(normalized)) return null;
  const url = new URL(normalized);
  // A custom add-on can select a public DNS name on HTTPS, never a literal
  // address, a local search-domain name or a nonstandard service port.
  // requestRemote checks all DNS answers and pins the connection on every call.
  if (url.port || isIP(url.hostname) || !url.pathname.endsWith('/manifest.json')) return null;
  const labels = url.hostname.split('.');
  if (labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null;
  try { decodeURI(url.href); } catch { return null; }
  return url.href;
}

async function verifyConnection({ apiKey, manifestUrl, autoSearch }, signal) {
  const manifest = manifestUrl ? catalogUrl(manifestUrl) : '';
  if (manifestUrl && !manifest) throw new AudiobookError('Use a public domain on HTTPS port 443 with a path ending in /manifest.json.', 400);
  if (typeof apiKey !== 'string' || !/^[A-Za-z0-9-]{16,128}$/.test(apiKey)) {
    throw new AudiobookError('Enter a valid TorBox API key.', 400);
  }
  if (manifest && decodeURI(manifest).toLowerCase().includes(apiKey.toLowerCase())) {
    throw new AudiobookError('Keep the TorBox API key out of the Stremio URL.', 400);
  }
  try {
    await torbox({ apiKey }, 'user/me', {}, signal);
  } catch (err) {
    if ([400, 401, 403].includes(err.httpStatus) || err.providerCode === 'BAD_TOKEN') {
      throw new AudiobookError('TorBox rejected the API key.', 400);
    }
    throw new AudiobookError('Could not verify the TorBox connection. Try again.', 502);
  }
  let catalogId = '';
  if (manifest) {
    try {
      const data = await readJson(manifest, { signal });
      const catalog = data.catalogs.find(c => c?.type === 'audiobook' && typeof c.id === 'string' &&
        c.id.length <= 160 && c.id && !/^\.+$/.test(c.id) &&
        (c.extra?.some(extra => extra.name === 'search') || c.extraSupported?.includes('search')) &&
        !c.extra?.some(extra => extra.isRequired && extra.name !== 'search'));
      if (!catalog) throw new Error();
      catalogId = catalog.id;
    } catch {
      throw new AudiobookError('The Stremio add-on must offer a searchable audiobook catalog.', 400);
    }
  }
  return { apiKey, manifestUrl: manifest, catalogId, autoSearch: autoSearch === true };
}

async function mapLimited(items, fn) {
  let next = 0;
  const results = [];
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }));
  return results.filter(Boolean);
}

function itemDetails(config, type, id, signal) {
  return torbox(config, TYPES[type][0] + '/myitem', { id, files: true, bypass_cache: true }, signal);
}

function candidate(item, source, type, book, credit) {
  const files = audioFiles(item?.files);
  if (!files.length || (source === 'torbox' && (!ready(item) || !hasFileIds(files)))) return null;
  const release = describeRelease(item);
  if (!release) return null;
  // Catalog labels can disagree with what is actually in the cache.
  // Require matching title evidence from TorBox itself before using the credit.
  const target = book || credit;
  const match = target && matchBook(target, release);
  if (target && !match) return null;
  // Standalone account names may be in either order. Use an exact match
  // against the main filename to disambiguate "Author - Title".
  const main = files.length === 1 && describeRelease({ name: files[0].name.split('/').pop() });
  const reversed = release.author && (words(release.author) === words(target?.title)
    || (!target && main && words(release.author) === words(main.title)));
  const title = reversed ? release.author : release.title;
  const author = reversed ? release.title : release.author;
  const recommended = Boolean(book && (match === 'strong' || matchBook(book, credit) === 'strong'));
  return {
    type, id: item.id, hash: validHash(item.hash), files, source, recommended,
    name: release.name, title: book?.title || credit?.title || title,
    author: recommended ? book.author : credit?.author || author, narrator: credit?.narrator || release.narrator,
    language: credit?.language || release.language || book?.language || '',
    bytes: files.reduce((sum, file) => sum + file.size, 0)
  };
}

async function accountMatches(config, query, book, signal, warn) {
  // TorBox rejects more than 10 words or 200 characters. The full ebook
  // title is still required by candidate() before making a recommendation.
  const terms = Array.from(query.trim().split(/\s+/).slice(0, 10).join(' ')).slice(0, 200).join('');
  const rows = await torbox(config, 'downloads/search', { query: terms, files: true, limit: 40 }, signal);
  if (!Array.isArray(rows)) throw new Error('Invalid downloads');
  const inputs = rows.filter(item => Object.hasOwn(TYPES, item?.download_type) && validId(item.id) &&
    !item.airlocked && item.download_present !== false && item.download_finished !== false &&
    (item.files == null || audioFiles(item.files).length)).slice(0, 12);
  return mapLimited(inputs, async item => {
    const type = item.download_type;
    try {
      const details = ready(item) && item.files ? item : await itemDetails(config, type, item.id, signal);
      if (details?.id !== item.id) return null;
      return candidate(details, 'torbox', type, book);
    } catch { warn('TorBox could not check all matching downloads.'); }
  });
}

async function cachedItems(config, hashes, signal) {
  const data = await torbox(config, 'torrents/checkcached', { format: 'list', list_files: true }, signal, JSON.stringify({ hashes }));
  if (!data || typeof data !== 'object') throw new Error('Invalid cache response');
  const items = Array.isArray(data) ? data : Object.entries(data).map(([hash, item]) => ({ hash, ...item }));
  return items.filter(item => hashes.includes(validHash(item?.hash)));
}

async function catalogMatches(config, query, book, signal, warn) {
  if (!config.manifestUrl) return [];
  const manifest = catalogUrl(config.manifestUrl);
  if (!manifest) throw new AudiobookError('Check the Stremio manifest URL in Book sources.');
  const base = new URL('.', manifest);
  const resource = relative => readJson(new URL(relative, base), { signal });
  const data = await resource(`catalog/audiobook/${encodeURIComponent(config.catalogId)}/search=${encodeURIComponent(query)}.json`);
  if (!Array.isArray(data.metas)) throw new Error('Invalid catalog');
  const titles = data.metas.slice(0, 60).filter(meta => !meta?.type || meta.type === 'audiobook')
    .map(meta => ({ id: meta?.id, credit: describeRelease(meta) }))
    .filter(({ id, credit }) => credit && typeof id === 'string' && id.length && id.length <= 1024 &&
      (!book || matchBook(book, credit))).slice(0, 10);
  const matches = await mapLimited(titles, async ({ id, credit }) => {
    try {
      const { streams } = await resource(`stream/audiobook/${encodeURIComponent(id)}.json`);
      // Only hashes cross this boundary. Never request a stream URL, open
      // an archive, forward headers or execute add-on playback instructions.
      const hashes = new Set(streams.slice(0, 512).map(stream => validHash(stream?.infoHash)).filter(Boolean));
      if (streams.length && !hashes.size) warn('This Stremio add-on returned no torrent hashes for TorBox.');
      return { credit, hashes };
    } catch { warn('Some Stremio audiobook details were unavailable.'); }
  });
  const credits = new Map();
  for (const { credit, hashes } of matches) {
    for (const hash of hashes) if (!credits.has(hash) && credits.size < 50) credits.set(hash, credit);
  }
  if (!credits.size) return [];
  let cached;
  try { cached = await cachedItems(config, [...credits.keys()], signal); }
  catch { warn('TorBox could not check Stremio availability.'); return []; }
  return cached.map(item => candidate(item, 'stremio', 'torrent', book, credits.get(validHash(item.hash)))).filter(Boolean);
}

async function discover(config, { query, book, signal: cancelled }) {
  const deadline = AbortSignal.timeout(25000);
  const signal = cancelled ? AbortSignal.any([deadline, cancelled]) : deadline;
  const warnings = new Set();
  const warn = message => warnings.add(message);
  const [account, catalog] = await Promise.all([
    accountMatches(config, query, book, signal, warn).catch(() => { warn('TorBox download search is unavailable.'); return []; }),
    catalogMatches(config, query, book, signal, warn).catch(() => { warn('The Stremio audiobook catalog is unavailable.'); return []; })
  ]);
  const unique = new Map();
  for (const item of [...account, ...catalog]) {
    const key = item.hash || item.type + ':' + item.id;
    const existing = unique.get(key);
    if (!existing) unique.set(key, item);
    else if (existing.source === 'torbox' && item.source === 'stremio' && matchBook(existing, item)) {
      // Prefer the existing download. Fill missing credits from the same
      // cached release without sending another add request to TorBox.
      existing.narrator ||= item.narrator;
      existing.author ||= item.author;
      existing.language ||= item.language;
      existing.recommended ||= item.recommended;
    }
  }
  const results = [...unique.values()].sort((a, b) => Number(b.recommended) - Number(a.recommended) ||
    Number(b.source === 'torbox') - Number(a.source === 'torbox') || Number(!!b.narrator) - Number(!!a.narrator));
  return { results: results.slice(0, 12), warnings: [...warnings] };
}

function checkFiles(item, choice) {
  const files = audioFiles(item?.files);
  if ((choice.hash && choice.hash !== validHash(item?.hash)) || describeRelease(item)?.name !== choice.name ||
      files.length !== choice.files.length || files.some((f, i) => f.name !== choice.files[i].name || f.size !== choice.files[i].size)) {
    throw new AudiobookError('The TorBox files changed. Search again to check this edition.');
  }
  return files;
}

async function resolveFiles(config, choice, signal) {
  let id = choice.id;
  if (choice.source === 'stremio') {
    const [cached] = await cachedItems(config, [choice.hash], signal);
    if (!cached) throw new AudiobookError('This audiobook is no longer cached on TorBox. Search again.');
    checkFiles(cached, choice);
    const form = new FormData();
    form.set('magnet', 'magnet:?xt=urn:btih:' + choice.hash);
    form.set('add_only_if_cached', 'true');
    form.set('allow_zip', 'false');
    form.set('seed', '3');
    try {
      const created = await torbox(config, 'torrents/createtorrent', {}, signal, form);
      id = created?.torrent_id;
    } catch (err) {
      if (err.providerCode !== 'DUPLICATE_ITEM') throw new AudiobookError('TorBox could not add this cached audiobook. Search again.');
      const items = await torbox(config, 'torrents/mylist', { bypass_cache: true, limit: 100, files: false }, signal);
      id = items.find(row => validHash(row.hash) === choice.hash)?.id;
    }
  }
  if (!validId(id)) throw new AudiobookError('Could not locate the selected TorBox download.');
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await delay(1000 * attempt, undefined, { signal });
    const item = await itemDetails(config, choice.type, id, signal);
    if (item?.id === id && ready(item)) {
      const files = checkFiles(item, choice);
      if (!hasFileIds(files)) break;
      return { id, files };
    }
    if (choice.source !== 'stremio') break;
  }
  throw new AudiobookError('The selected TorBox download is not ready. Try again later.');
}

async function downloadFile(config, { type, id }, file, destination, signal) {
  const [group, idField] = TYPES[type];
  for (let attempt = 0; attempt < 2; attempt++) {
    const link = await torbox(config, group + '/requestdl', {
      token: config.apiKey, [idField]: id, file_id: file.id, redirect: false
    }, signal);
    if (!isSafeRemoteUrl(link) || link.includes(config.apiKey)) throw new AudiobookError('TorBox returned an invalid download link.');
    const { response, close } = await requestRemote(link, { signal, timeoutMs: 30 * 60 * 1000, maxRedirects: 2 });
    try {
      if (!attempt && [401, 403, 410].includes(response.status)) continue;
      if (response.status !== 200) throw new AudiobookError('TorBox could not deliver this audiobook.');
      await streamResponseToFile(response, destination, file.size);
      if ((await fs.stat(destination)).size !== file.size) throw new AudiobookError('TorBox sent an incomplete audio file.');
      return;
    } finally { close(); }
  }
}

module.exports = { AudiobookError, verifyConnection, discover, resolveFiles, downloadFile };
