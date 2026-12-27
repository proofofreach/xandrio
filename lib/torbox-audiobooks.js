'use strict';

const { isIP } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { FormData } = require('undici');
const { isSafeRemoteUrl, readBoundedBuffer, requestRemote } = require('./remote-fetch');
const { transferAudio } = require('./audiobook-transfer');
const { describeRelease, matchBook, audioFiles, seriesPrefix, seriesVolumes, words } = require('./audiobook-selection');

const API = 'https://api.torbox.app/v1/api/';
const AUDIOBOOKBAY = 'https://audiobookbay-stremio.obamarama.workers.dev/manifest.json';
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
    const raw = await readBoundedBuffer(response, 3 * 1024 * 1024);
    let data;
    try { data = JSON.parse(raw.toString('utf8')); }
    catch { throw Object.assign(new Error('Invalid source response'), { httpStatus: response.status }); }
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

// v307 saved a single manifest. Read that connection in place, without
// expanding who receives searches until the operator changes the settings.
function configuredCatalogs(config) {
  if (Array.isArray(config.catalogs)) return config.catalogs;
  return config.manifestUrl ? [{ manifestUrl: config.manifestUrl, catalogId: config.catalogId }] : [];
}

async function verifyConnection({ apiKey, manifestUrls, autoSearch }, signal) {
  const manifests = [...new Set(manifestUrls.map(catalogUrl))];
  if (manifests.includes(null)) throw new AudiobookError('Use a public domain on HTTPS port 443 with a path ending in /manifest.json.', 400);
  if (typeof apiKey !== 'string' || !/^[A-Za-z0-9-]{16,128}$/.test(apiKey)) {
    throw new AudiobookError('Enter a valid TorBox API key.', 400);
  }
  if (manifests.some(manifest => decodeURI(manifest).toLowerCase().includes(apiKey.toLowerCase()))) {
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
  const catalogs = await Promise.all(manifests.map(async manifest => {
    try {
      const data = await readJson(manifest, { signal });
      const catalog = data.catalogs.find(c => c?.type === 'audiobook' && typeof c.id === 'string' &&
        c.id.length <= 160 && c.id && !/^\.+$/.test(c.id) &&
        (c.extra?.some(extra => extra.name === 'search') || c.extraSupported?.includes('search')) &&
        !c.extra?.some(extra => extra.isRequired && extra.name !== 'search'));
      if (!catalog) throw new Error();
      return { manifestUrl: manifest, catalogId: catalog.id };
    } catch {
      if (manifest === AUDIOBOOKBAY) throw new AudiobookError('Could not verify AudioBookBay. Try again or search your downloads only.', 502);
      throw new AudiobookError('The Stremio add-on must offer a searchable audiobook catalog.', 400);
    }
  }));
  return { apiKey, catalogs, autoSearch: autoSearch === true };
}

async function mapLimited(items, fn, limit = 3) {
  let next = 0;
  const results = [];
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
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

function candidates(item, source, type, book, credit) {
  const single = candidate(item, source, type, book, credit);
  if (single) return [single];
  const volumes = seriesVolumes(item);
  if (!volumes.length || (source === 'torbox' && (!ready(item) || !hasFileIds(item.files)))) return [];
  const release = describeRelease(item);
  if (credit && matchBook(credit, release) !== 'strong') return [];
  const matches = [];
  for (const { volume, title, files } of volumes) {
    const language = credit?.language || release.language;
    const match = book && matchBook(book, { ...release, title, language });
    if (book && !match) continue;
    matches.push({
      type, id: item.id, hash: validHash(item.hash), source, files, volume, name: release.name, title,
      author: release.author, narrator: credit?.narrator || release.narrator, language: language || book?.language || '',
      recommended: match === 'strong', bytes: files.reduce((sum, file) => sum + file.size, 0)
    });
  }
  return matches;
}

// A catalog may index "The Complete Quiet City" without indexing any
// file titles. Only try a shorter query for the two-word series pattern
// we can verify, and only use a numbered file matching the original title.
function seriesQuery(query) {
  return query.trim().replace(/\s+/g, ' ').match(/^(\p{L}+ \p{L}+) (?:and|&) (?:the|an?) \S/iu)?.[1];
}

async function checkListings(query, signal, { load, key, limit, concurrency, check, onError }) {
  const prefix = seriesQuery(query);
  const seen = new Set();
  function take(rows, count) {
    const selected = [];
    for (const row of rows) {
      if (selected.length === count) break;
      const id = key(row);
      if (seen.has(id)) continue;
      seen.add(id);
      selected.push(row);
    }
    return selected;
  }
  const main = load(query, signal).catch(() => { onError(); return []; });
  if (!prefix) return mapLimited(take(await main, limit), check, concurrency);

  // Dedicate one worker to the series. Each list can produce results
  // before the other responds, within the original concurrency and item
  // limits. Return unused slots to the title search.
  const reserved = 2;
  const direct = main.then(items => mapLimited(take(items, limit - reserved), check, concurrency - 1));
  async function checkSeries() {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    const extra = await load(prefix, deadline).catch(() => []);
    const sets = take(extra.filter(row => seriesPrefix(row.credit) === words(prefix)), reserved);
    const results = [];
    let index = limit - reserved;
    for (const row of sets) results.push(await check(row, index++, true));
    if (index < limit) {
      const rest = take(await main, limit - index);
      for (const row of rest) results.push(await check(row, index++));
    }
    return results.filter(Boolean);
  }
  return (await Promise.all([direct, checkSeries()])).flat();
}

async function accountMatches(config, query, book, signal, warn, onMatch) {
  // TorBox rejects more than 10 words or 200 characters. The full ebook
  // title is still required by candidate() before making a recommendation.
  const terms = Array.from(query.trim().split(/\s+/).slice(0, 10).join(' ')).slice(0, 200).join('');
  async function load(term, active) {
    const rows = await torbox(config, 'downloads/search', { query: term, files: true, limit: 40 }, active);
    if (!Array.isArray(rows)) throw new Error('Invalid downloads');
    return rows.filter(item => Object.hasOwn(TYPES, item?.download_type) && validId(item.id) &&
      !item.airlocked && item.download_present !== false && item.download_finished !== false)
      .map(item => ({ item, credit: describeRelease(item) }))
      .filter(({ item, credit }) => item.files == null || audioFiles(item.files).length || seriesPrefix(credit));
  }
  async function check({ item }, index, setOnly) {
    const type = item.download_type;
    try {
      const details = ready(item) && item.files ? item : await itemDetails(config, type, item.id, signal);
      if (details?.id !== item.id) return null;
      const editions = candidates(details, 'torbox', type, book)
        .filter(edition => !setOnly || (edition.volume && words(edition.title) === words(query)));
      if (editions.length) onMatch(editions);
      return editions;
    } catch { warn('TorBox could not check all matching downloads.'); }
  }
  const matches = await checkListings(terms, signal, { load, key: ({ item }) => item.download_type + ':' + item.id,
    limit: 12, concurrency: 3, check, onError: () => warn('TorBox download search is unavailable.') });
  return matches.flat();
}

async function cachedItems(config, hashes, signal) {
  const data = await torbox(config, 'torrents/checkcached', { format: 'list', list_files: true }, signal, JSON.stringify({ hashes }));
  if (!data || typeof data !== 'object') throw new Error('Invalid cache response');
  const items = Array.isArray(data) ? data : Object.entries(data).map(([hash, item]) => ({ hash, ...item }));
  return items.filter(item => hashes.includes(validHash(item?.hash)));
}

// A single broken gateway response otherwise loses every title in the
// batch. Retry just this read, never an account change or a rate limit.
async function searchCachedItems(config, hashes, signal) {
  try { return await cachedItems(config, hashes, signal); }
  catch (error) {
    if (![502, 503, 504].includes(error.httpStatus) &&
        !['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code)) throw error;
    await delay(250, undefined, { signal });
    return cachedItems(config, hashes, signal);
  }
}

// Only the catalog's poster field can supply artwork. The cover service
// checks DNS and redirects, limits bytes, and verifies the image itself.
function posterUrl(value, apiKey) {
  if (typeof value !== 'string' || value.length > 2048) return '';
  const https = value.replace(/^http:\/\//i, 'https://');
  if (!isSafeRemoteUrl(https)) return '';
  const url = new URL(https);
  if (url.port || isIP(url.hostname) || !url.hostname.includes('.')) return '';
  url.hash = '';
  try {
    if (decodeURIComponent(url.href).toLowerCase().includes(apiKey.toLowerCase())) return '';
  } catch { return ''; }
  return url.href;
}

async function catalogEntries(catalog, query, book, signal, warn, loadHashes, onEntry) {
  const manifest = catalogUrl(catalog.manifestUrl);
  if (!manifest) throw new AudiobookError('Check the Stremio manifest URL in Book sources.');
  const base = new URL('.', manifest);
  const source = manifest === AUDIOBOOKBAY ? 'audiobookbay' : 'custom';
  async function load(term, active) {
    const path = `catalog/audiobook/${encodeURIComponent(catalog.catalogId)}/search=${encodeURIComponent(term)}.json`;
    const data = await readJson(new URL(path, base), { signal: active });
    if (!Array.isArray(data.metas)) throw new Error('Invalid catalog');
    const titles = data.metas.slice(0, 60).filter(meta => !meta?.type || meta.type === 'audiobook')
      .map(meta => ({ id: meta?.id, credit: describeRelease(meta), poster: meta?.poster }))
      .filter(({ id, credit }) => credit && typeof id === 'string' && id.length && id.length <= 1024 &&
        (!book || matchBook(book, credit) || (seriesPrefix(credit) && words(book.title).startsWith(seriesPrefix(credit) + ' '))));
    // For an author query, check works by that author before works about them.
    const exact = ({ credit }) => words(credit.author) === words(query) || words(credit.title) === words(query);
    if (!book) titles.sort((a, b) => Number(exact(b)) - Number(exact(a)));
    return titles;
  }
  async function check({ id, credit, poster }, index, setOnly) {
    const url = new URL(`stream/audiobook/${encodeURIComponent(id)}.json`, base);
    let hashes = [];
    try {
      signal.throwIfAborted();
      hashes = await loadHashes(url.href, async () => {
        const { streams } = await readJson(url, { signal });
        // Never follow playback links or forward add-on headers.
        const valid = new Set(streams.slice(0, 512).map(stream => validHash(stream?.infoHash)).filter(Boolean));
        if (streams.length && !valid.size) warn('The catalog returned no files TorBox could check.');
        return [...valid];
      });
    } catch {
      warn('Some audiobook details were unavailable. Try again for more results.');
    }
    onEntry({ credit, hashes, source, poster, volumeTitle: setOnly ? words(query) : '' }, index);
  }
  await checkListings(query, signal, { load, key: item => item.id, limit: 10, concurrency: 8, check,
    onError: () => warn(source === 'audiobookbay' ? 'AudioBookBay is unavailable.' : 'The custom audiobook catalog is unavailable.') });
}

function evaluateCatalog(config, book, entries, cached, checked) {
  const matches = [], unavailable = [];
  for (const { credit, hashes, source, poster, overflow, volumeTitle } of entries) {
    let reason = !overflow && hashes.length && hashes.every(hash => checked.has(hash)) ? 'uncached' : 'unchecked';
    for (const hash of hashes) {
      const item = cached.get(hash);
      if (!item) continue;
      const editions = candidates(item, 'stremio', 'torrent', book, credit)
        .filter(edition => !volumeTitle || (edition.volume && words(edition.title) === volumeTitle));
      if (editions.length) {
        for (const match of editions) {
          // A set's jacket is not the artwork for an individual volume.
          matches.push({ ...match, catalog: source, poster: match.volume ? '' : posterUrl(poster, config.apiKey) });
        }
        reason = null;
      } else if (reason) reason = 'unsupported';
    }
    if (reason && !volumeTitle) unavailable.push({ title: credit.title, author: credit.author, language: credit.language, reason });
  }
  return { matches, unavailable };
}

async function catalogMatches(config, query, book, signal, warn, loadHashes, publish) {
  const details = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
  const catalogs = configuredCatalogs(config);
  const batches = catalogs.map(() => []);
  const requested = new Set(), checked = new Set(), cached = new Map();
  const checks = [];
  let timer;

  // Most searches fit into one batch. If a detail or an entire catalog
  // stalls, send up to two early batches, then one final batch. Only the
  // hashes confirmed by a successful request can be called cache misses.
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (signal.aborted) return;
    const hashes = [];
    for (const batch of batches) {
      for (const entry of batch) {
        if (!entry) continue;
        for (const hash of entry.hashes) {
          if (!requested.has(hash)) {
            requested.add(hash);
            hashes.push(hash);
          }
        }
      }
    }
    if (!hashes.length) return;
    checks.push(searchCachedItems(config, hashes, signal).then(rows => {
      for (const hash of hashes) checked.add(hash);
      for (const row of rows) cached.set(validHash(row.hash), row);
      if (rows.length && !signal.aborted) publish(evaluateCatalog(config, book, batches.flat(), cached, checked).matches);
    }, () => warn('TorBox could not check which recordings are ready.')));
  }

  await Promise.all(catalogs.map(async (catalog, i) => {
    const distinct = new Set();
    try {
      await catalogEntries(catalog, query, book, details, warn, loadHashes, (entry, index) => {
        // One add-on cannot crowd out another. Track overflow so it never
        // turns an unchecked edition into a reported cache miss.
        const hashes = entry.hashes.filter(hash => {
          if (distinct.size >= 50) return distinct.has(hash);
          distinct.add(hash);
          return true;
        });
        batches[i][index] = { ...entry, hashes, overflow: hashes.length !== entry.hashes.length };
        if (!timer && checks.length < 2 && hashes.some(hash => !requested.has(hash))) {
          timer = setTimeout(flush, checks.length === 0 ? 25 : 200);
        }
      });
    } catch {
      warn(catalog.manifestUrl === AUDIOBOOKBAY ? 'AudioBookBay is unavailable.' : 'The custom audiobook catalog is unavailable.');
    }
  }));
  flush();
  await Promise.all(checks);
  return evaluateCatalog(config, book, batches.flat(), cached, checked);
}

async function discover(config, { query, book, signal: cancelled, onProgress, loadHashes = (_, fetch) => fetch() }) {
  const deadline = AbortSignal.timeout(25000);
  const signal = cancelled ? AbortSignal.any([deadline, cancelled]) : deadline;
  const warnings = new Set();
  const warn = message => warnings.add(message);
  const downloads = [];
  let early = [];
  const publish = () => {
    if (!signal.aborted && onProgress && (downloads.length || early.length)) {
      onProgress(rankMatches(query, downloads, early).slice(0, 12));
    }
  };
  const [account, catalog] = await Promise.all([
    accountMatches(config, query, book, AbortSignal.any([signal, AbortSignal.timeout(12000)]), warn, matches => {
      downloads.push(...matches);
      if (downloads.length === matches.length) publish();
    }).catch(() => { warn('TorBox download search is unavailable.'); return []; }),
    catalogMatches(config, query, book, signal, warn, loadHashes, matches => {
      early = matches;
      publish();
    })
  ]);
  const results = rankMatches(query, account, catalog.matches);
  const identity = item => JSON.stringify([words(item.title), words(item.author)]);
  const available = new Set(results.map(identity));
  const unavailable = new Map();
  for (const item of catalog.unavailable) {
    const key = identity(item);
    if (!available.has(key) && !unavailable.has(key)) unavailable.set(key, item);
  }
  return { results: results.slice(0, 12), unavailable: [...unavailable.values()], warnings: [...warnings] };
}

function rankMatches(query, account, catalog) {
  const unique = new Map();
  for (const item of [...account, ...catalog]) {
    const key = (item.hash || item.type + ':' + item.id) + ':' + (item.volume || 0);
    const existing = unique.get(key);
    if (!existing) unique.set(key, { ...item });
    else if (item.source === 'stremio' && matchBook(existing, item)) {
      // Prefer the existing download. Fill missing credits from the same
      // cached release without sending another add request to TorBox.
      existing.narrator ||= item.narrator;
      existing.author ||= item.author;
      existing.language ||= item.language;
      existing.poster ||= item.poster;
      existing.recommended ||= item.recommended;
    }
  }
  const term = words(query);
  const exact = item => words(item.author) === term || words(item.title) === term;
  const entries = [...unique.values()];
  const specificVolume = seriesQuery(query) || entries.some(item => item.volume && words(item.title) === term);
  const results = entries.filter(item => !specificVolume || !item.volume || words(item.title) === term)
    .sort((a, b) => Number(b.recommended) - Number(a.recommended) ||
      Number(exact(b)) - Number(exact(a)) ||
      Number(b.source === 'torbox') - Number(a.source === 'torbox') || Number(!!b.narrator) - Number(!!a.narrator));
  return results;
}

function checkFiles(item, choice) {
  const files = choice.volume
    ? seriesVolumes(item).find(v => v.volume === choice.volume && v.title === choice.title)?.files || []
    : audioFiles(item?.files);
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
      if (!hasFileIds(choice.volume ? item.files : files)) break;
      return { id, files };
    }
    if (choice.source !== 'stremio') break;
  }
  throw new AudiobookError('The selected TorBox download is not ready. Try again later.');
}

// requestdl can return the account key itself as ?token= on a direct
// delivery URL. Keep that exception specific to TorBox's CDN and file path.
// https://support.torbox.app/en/articles/12667085
const DELIVERY_HOST = /^(?:[a-z0-9-]+\.)+tb-cdn\.(?:cx|io|pw|sh|st|to|earth)$/;
const DELIVERY_PATH = /^\/dld\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function downloadTarget(link, apiKey) {
  if (typeof link !== 'string' || !isSafeRemoteUrl(link)) return null;
  const url = new URL(link);
  const key = apiKey.toLowerCase();
  try {
    if (!decodeURIComponent(url.href).toLowerCase().includes(key)) return { url, maxRedirects: 2 };
  } catch { return null; }
  if (url.port || url.hash || !DELIVERY_HOST.test(url.hostname) || !DELIVERY_PATH.test(url.pathname) ||
      (url.origin + url.pathname).toLowerCase().includes(key) || url.search !== '?token=' + apiKey) return null;
  // A credential-bearing URL is good for this exact target only, including
  // on range requests, single-stream fallback and link renewal.
  return { url, maxRedirects: 0 };
}

async function downloadFile(config, { type, id }, file, destination, signal) {
  const [group, idField] = TYPES[type];
  for (let attempt = 0; attempt < 2; attempt++) {
    const link = await torbox(config, group + '/requestdl', {
      token: config.apiKey, [idField]: id, file_id: file.id, redirect: false
    }, signal);
    const target = downloadTarget(link, config.apiKey);
    if (!target) throw new AudiobookError('TorBox returned an invalid download link.');
    // A rejected signed link can also signal a connection limit. Retry
    // with a fresh link and exactly one stream, never another range burst.
    if (await transferAudio(target, destination, file.size, signal, { allowRanges: attempt === 0 })) return;
  }
  throw new AudiobookError('TorBox could not deliver this audiobook.');
}

module.exports = { AUDIOBOOKBAY, AudiobookError, configuredCatalogs, verifyConnection, discover, resolveFiles, downloadFile };
