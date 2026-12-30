'use strict';

const { MATCH, mentionsSeries, namesSeries, searchFragments, listingFilter, titleWithinSeries } = require('./book-search-match');
const { isIP } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { FormData } = require('undici');
const { isSafeRemoteUrl, readBoundedBuffer, requestRemote, createPinnedPool } = require('./remote-fetch');
const { transferAudio } = require('./audiobook-transfer');
const { indexListings } = require('./audiobook-indexes');
const { listingPath, streamTrackers, requestTrackers } = require('./audiobook-trackers');
const { transferProgress } = require('./audiobook-progress');
const { describeRelease, matchBook, matchAudioRelease, searchRelevance, fileNarrator, audioFiles, isNumberedSet, seriesName, seriesVolumes, words } = require('./audiobook-selection');

const API = 'https://api.torbox.app/v1/api/';
const apiOrigin = new URL(API).origin;
const AUDIOBOOKBAY = 'https://audiobookbay-stremio.obamarama.workers.dev/manifest.json';
const searchPool = createPinnedPool(12);
const catalogOrigins = new Set([new URL(AUDIOBOOKBAY).origin, 'https://apibay.org', 'https://api.knaben.org']);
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

async function readJson(url, { signal, headers = {}, body, timeoutMs = 10000 } = {}) {
  const { origin, pathname } = new URL(url);
  const search = catalogOrigins.has(origin) || (origin === apiOrigin &&
    /\/(?:downloads\/search|torrents\/checkcached)$/.test(pathname));
  const { response, close } = await requestRemote(url, {
    pool: search ? searchPool : undefined,
    timeoutMs, maxRedirects: 0, signal, method: body ? 'POST' : 'GET', body,
    headersForUrl: () => ({ Accept: 'application/json', 'User-Agent': 'Xandrio/1.0', ...headers })
  });
  try {
    const raw = await readBoundedBuffer(response, 3 * 1024 * 1024);
    let data;
    try { data = JSON.parse(raw.toString('utf8')); }
    catch { throw Object.assign(new Error('Invalid source response'), { httpStatus: response.status }); }
    if (!response.ok || data?.success === false) {
      // Upstream messages and URLs can include credentials.
      const retryAfter = Number(response.headers.get('retry-after'));
      throw Object.assign(new Error('Source request failed'), { providerCode: data?.error, httpStatus: response.status,
        retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined });
    }
    return data;
  } finally { close(); }
}

async function torbox(config, endpoint, query, signal, body, timeoutMs) {
  const url = new URL(endpoint, API);
  url.search = new URLSearchParams(query);
  const headers = { Authorization: 'Bearer ' + config.apiKey };
  if (typeof body === 'string') headers['Content-Type'] = 'application/json';
  const result = await readJson(url, { signal, headers, body, timeoutMs });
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
  const match = target && matchAudioRelease(target, release, files);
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
    author: recommended ? book.author : credit?.author || author,
    narrator: credit?.narrator || release.narrator || fileNarrator({ title, author }, files),
    language: credit?.language || release.language || book?.language || '',
    bytes: files.reduce((sum, file) => sum + file.size, 0)
  };
}

function candidates(item, source, type, book, credit) {
  if (isNumberedSet(item)) return seriesCandidates(item, source, type, book, credit);
  const single = candidate(item, source, type, book, credit);
  return single ? [single] : [];
}

function seriesCandidates(item, source, type, book, credit) {
  const volumes = seriesVolumes(item);
  if (!volumes.length || (source === 'torbox' && (!ready(item) || !hasFileIds(item.files)))) return [];
  const release = describeRelease(item);
  if (credit?.narrator && release.narrator && words(credit.narrator) !== words(release.narrator)) return [];
  if (credit && matchBook(credit, release) !== 'strong' &&
      (credit.author || release.author || credit.name !== release.name)) return [];
  const matches = [];
  for (const { volume, title, series, author, files } of volumes) {
    const language = credit?.language || release.language;
    const match = book && matchBook(book, { ...release, title, author, language });
    if (book && !match) continue;
    matches.push({
      type, id: item.id, hash: validHash(item.hash), source, files, volume, series, name: release.name, title,
      author, narrator: credit?.narrator || release.narrator, language: language || book?.language || '',
      recommended: match === 'strong', bytes: files.reduce((sum, file) => sum + file.size, 0)
    });
  }
  return matches;
}

// Decide within one verified release, before merging providers. The
// series name can also be the name of its first volume.
function selectEditions(editions, query, supplemental) {
  if (!editions.length) return [];
  const { series } = editions[0];
  if (!series) return supplemental ? editions.filter(item => searchRelevance(query, item)) : editions;
  const term = words(query);
  if (namesSeries(query, series)) return editions;
  const exact = editions.filter(item => words(item.title) === term);
  if (exact.length) return exact;
  if (editions.some(item => searchRelevance(query, item))) return editions;
  // Retain provider suggestions as related results only. A search naming
  // a specific missing book must not offer the set in its place.
  return supplemental || mentionsSeries(query, series) ? [] : editions;
}

// Rank before spending any detail slots. A name on a container gets a
// chance to supply a matching book even when its title is hidden inside.
function rankListings(query, rows) {
  return rows.filter(listingFilter(query)).map(row => {
    const series = seriesName(row.credit);
    const container = mentionsSeries(query, series);
    const score = Math.max(container ? MATCH.FIELD : 0, row.credit ? searchRelevance(query, row.credit) : 0);
    return { ...row, series, container, score };
  }).sort((a, b) => b.score - a.score);
}

async function checkListings(plan, signal, { load, key, limit, concurrency, check, onError, nextPage, catalog = false }) {
  const { query, pages } = plan;
  const fragments = searchFragments(query, { linked: plan.book, catalog });
  const seen = new Set();
  let remaining = limit, index = 0;
  function take(rows, slots) {
    const selected = [];
    for (const row of rows) {
      const id = key(row);
      if (seen.has(id)) continue;
      // Ready account rows already include files, so presenting them
      // costs no detail request, even when found by a shorter phrase.
      if (!row.inline) {
        if (!slots || !remaining) continue;
        slots--;
        remaining--;
      }
      seen.add(id);
      selected.push(row);
    }
    return selected;
  }
  let primary;
  const main = load(query, signal).catch(() => { onError(); return []; })
    .then(rows => (primary = rankListings(query, rows)));
  pages.push(main.then(rows => {
    if (rows.some(row => row.credit?.author && words(row.credit.author) === words(query) &&
        !searchRelevance(query, { title: row.credit.title }))) plan.author = true;
  }));
  // The two paths share the same detail budget, concurrency and ID set.
  // A slow set must not delay looking up an individually indexed book.
  const expand = catalog && !plan.book;
  const reserved = fragments.length || expand ? 2 : 0;
  const workers = reserved ? (catalog ? 2 : 1) : 0;
  const direct = main.then(items => mapLimited(take(items, limit - reserved),
    row => check(row, index++), concurrency - workers));
  const extra = [];
  if (reserved) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    // Give other sources a brief chance to identify an author. A stalled
    // source cannot use up another source's entire fallback deadline.
    if (!fragments.length) await main;
    else if (query.trim().split(/\s+/).length <= 2) {
      await Promise.race([main.then(() => Promise.all(pages)), delay(150, undefined, { ref: false })]);
    }
    const broad = expand && primary?.some(row => namesSeries(query, row.series));
    const terms = broad && !/\bseries$/i.test(query.trim()) ? [query.trim() + ' series'] : fragments;
    const tried = new Set(), pending = [], titleOnly = [];
    let slots = reserved;
    function schedule(rows, count) {
      for (const row of take(rows, count)) {
        if (!row.inline) slots--;
        extra.push(check(row, index++, true));
      }
    }
    while (tried.size < terms.length && !plan.author && !deadline.aborted && slots) {
      const container = !plan.book && !broad && (primary?.find(row => row.container) || pending.find(row => row.container));
      const title = container && titleWithinSeries(query, container.series);
      const term = [title, ...terms].find(value => value && !tried.has(value.toLowerCase()));
      if (!term) break;
      tried.add(term.toLowerCase());
      const rows = rankListings(query, await load(term, deadline).catch(() => []));
      const directHit = primary?.some(row => !row.series && row.score >= MATCH.TITLE);
      const matches = rows.filter(row => row.container || (!directHit && !row.series && row.score));
      pending.push(...matches);
      // A title-only listing may credit the narrator inside the audio
      // directory. Spend only unused fallback slots and require the full
      // query to match the resulting edition before showing anything.
      if (!plan.book && !directHit && words(term).includes(' ') && !matches.length) {
        titleOnly.push(...rows.filter(row => !row.series && !row.credit?.narrator && row.credit &&
          searchRelevance(term, { title: row.credit.title })));
      }
      if (directHit || matches.some(row => !row.series && row.score >= MATCH.TITLE)) break;
      // Publish inline account results immediately. For a catalog, start
      // one promising set, preserving one detail slot for a stronger hit.
      schedule(matches, catalog ? slots - 1 : 0);
    }
    const ranked = pending.sort((a, b) => b.score - a.score);
    if (!ranked.length && !primary?.some(row => row.score)) ranked.push(...titleOnly.slice(0, reserved));
    if (catalog) schedule(ranked, slots);
    else extra.push(...await mapLimited(take(ranked, slots), row => check(row, index++, true), workers));
    for (const row of take(await main, remaining)) extra.push(await check(row, index++));
  }
  const [results, more] = await Promise.all([direct, Promise.all(extra)]);
  if (nextPage && remaining) {
    await mapLimited(take(await nextPage(), remaining), row => check(row, index++, false, true));
  }
  return [...results, ...more.filter(Boolean)];
}

async function accountMatches(config, plan, signal, warn, onMatch) {
  const { query, book } = plan;
  // TorBox rejects more than 10 words or 200 characters. The full ebook
  // title is still required by candidate() before making a recommendation.
  async function load(term, active) {
    const terms = Array.from(term.trim().split(/\s+/).slice(0, 10).join(' ')).slice(0, 200).join('');
    const rows = await torbox(config, 'downloads/search', { query: terms, files: true, limit: 40 }, active);
    if (!Array.isArray(rows)) throw new Error('Invalid downloads');
    return rows.slice(0, 40).filter(item => Object.hasOwn(TYPES, item?.download_type) && validId(item.id) &&
      !item.airlocked && item.download_present !== false && item.download_finished !== false)
      .map(item => ({ item, credit: describeRelease(item), inline: ready(item) && item.files != null }))
      .filter(({ item, credit }) => item.files == null || audioFiles(item.files).length || seriesName(credit));
  }
  async function check({ item }, index, supplemental) {
    const type = item.download_type;
    try {
      const details = ready(item) && item.files ? item : await itemDetails(config, type, item.id, signal);
      if (details?.id !== item.id) return null;
      const found = candidates(details, 'torbox', type, book);
      const editions = selectEditions(found, query, supplemental);
      if (editions.length) onMatch(editions);
      return editions;
    } catch { warn('TorBox could not check all matching downloads.'); }
  }
  const matches = await checkListings(plan, signal, { load, key: ({ item }) => item.download_type + ':' + item.id,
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
async function retrySearchRead(read, signal, detailBudget) {
  try { return await read(); }
  catch (error) {
    const transient = [502, 503, 504].includes(error.httpStatus) ||
      ['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code) || (detailBudget && error.name === 'AbortError');
    if (signal.aborted || !transient || error.retryAfterMs || (detailBudget && !detailBudget())) throw error;
    await delay(250, undefined, { signal });
    return read();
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
  // AudioBookBay uses a valid JPEG of headphones for missing artwork.
  // Omit it before cache keying so even a previously cached icon falls
  // through to the work's actual jacket.
  if (/^\/images\/default_cover\.jpg$/i.test(url.pathname)) return '';
  url.hash = '';
  try {
    if (decodeURIComponent(url.href).toLowerCase().includes(apiKey.toLowerCase())) return '';
  } catch { return ''; }
  return url.href;
}

async function catalogEntries(catalog, plan, signal, warn, loadReleases, onEntry) {
  const { query, book } = plan;
  const manifest = catalogUrl(catalog.manifestUrl);
  if (!manifest) throw new AudiobookError('Check the Stremio manifest URL in Book sources.');
  const base = new URL('.', manifest);
  const source = manifest === AUDIOBOOKBAY ? 'audiobookbay' : 'custom';
  let retries = 2;
  let following = [];
  const author = ({ credit }) => words(credit.author) === words(query);
  async function load(term, active, skip = 0) {
    const extra = skip ? '&skip=' + skip : '';
    const path = `catalog/audiobook/${encodeURIComponent(catalog.catalogId)}/search=${encodeURIComponent(term)}${extra}.json`;
    const data = await readJson(new URL(path, base), { signal: active });
    if (!Array.isArray(data.metas)) throw new Error('Invalid catalog');
    const titles = data.metas.slice(0, 60).filter(meta => !meta?.type || meta.type === 'audiobook')
      .map(meta => ({ id: meta?.id, credit: describeRelease(meta), poster: meta?.poster }))
      .filter(({ id, credit }) => credit && typeof id === 'string' && id.length && id.length <= 1024 &&
        (!book || matchBook(book, credit) || seriesName(credit)));
    // The built-in catalog pages after nine entries. Use the remaining
    // detail budget for that author's books, never unrelated page hits.
    if (!skip && source === 'audiobookbay' && !book && term === query &&
        data.metas.length === 9 && titles.some(author)) {
      const deadline = AbortSignal.any([active, AbortSignal.timeout(2200)]);
      following = load(term, deadline, data.metas.length).then(page => page.filter(author)).catch(() => []);
    }
    return titles;
  }
  async function check({ id, credit, poster }, index, supplemental, optional = false) {
    const url = new URL(`stream/audiobook/${encodeURIComponent(id)}.json`, base);
    let releases = [];
    try {
      const active = optional ? AbortSignal.any([signal, AbortSignal.timeout(2000)]) : signal;
      active.throwIfAborted();
      releases = await loadReleases(url.href, async () => {
        const read = () => readJson(url, { signal: active, timeoutMs: index < 2 ? 5500 : 10000 });
        const data = await retrySearchRead(read, active, () => !optional && retries-- > 0);
        const streams = data.streams.slice(0, 512);
        // Never follow playback links or forward add-on headers.
        const valid = new Set(streams.map(stream => validHash(stream?.infoHash)).filter(Boolean));
        if (streams.length && !valid.size) warn('The catalog returned no files TorBox could check.');
        return [...valid].map(hash => ({ hash, trackers: valid.size === 1 ? streamTrackers(streams, hash) : [] }));
      });
    } catch {
      if (optional) return;
      warn(source === 'audiobookbay' ? 'AudioBookBay couldn’t load some recording details.'
        : 'The custom catalog couldn’t load some recording details.');
    }
    const hashes = releases.map(release => release.hash);
    const listing = source === 'audiobookbay' ? listingPath(id) : undefined;
    onEntry({ credit, hashes, source, poster, listing, trackers: releases[0]?.trackers,
      query, supplemental }, index);
  }
  await checkListings(plan, signal, { load, catalog: true, nextPage: () => following, key: item => item.id, limit: 10, concurrency: 8, check,
    onError: () => warn(source === 'audiobookbay' ? 'AudioBookBay is unavailable.' : 'The custom audiobook catalog is unavailable.') });
}

function evaluateCatalog(book, entries, cached, checked, finished = false) {
  const matches = [], requests = [], unavailable = [];
  for (const { credit, hashes, source, poster, overflow, query, supplemental, listing, trackers, seeders, viaPirateBay } of entries) {
    const origin = source === 'piratebay' || source === 'knaben' ? 'catalog' : 'stremio';
    let reason = !overflow && hashes.length && hashes.every(hash => checked.has(hash)) ? 'uncached' : 'unchecked';
    for (const hash of hashes) {
      const item = cached.get(hash);
      if (!item) continue;
      const found = candidates(item, origin, 'torrent', book, credit);
      const editions = selectEditions(found, query, supplemental);
      if (editions.length) {
        for (const match of editions) {
          // A set's jacket is not the artwork for an individual volume.
          matches.push({ ...match, catalog: source, viaPirateBay, poster: match.volume ? '' : poster,
            ...(!book && !match.volume && !credit.author && poster && listing ? { listing } : {}) });
        }
        reason = null;
      } else if (reason) {
        const zipped = !book && !overflow && hashes.length === 1 && item.files?.length === 1 &&
          /\.zip$/i.test(item.files[0]?.name || item.files[0]?.short_name) && credit.narrator &&
          mentionsSeries(query, seriesName(credit)) && words(query).includes(words(credit.narrator)) &&
          searchRelevance(query, credit) && matchBook(credit, describeRelease(item));
        reason = zipped ? 'zip' : 'unsupported';
      }
    }
    if (reason && (reason === 'zip' || !supplemental || !seriesName(credit))) {
      unavailable.push({ title: credit.title, author: credit.author, language: credit.language, reason });
    }
    // A failed cache check can still offer one identifiable release.
    // Adding it requires an explicit download confirmation.
    const requestable = reason === 'uncached' || (finished && reason === 'unchecked' && !overflow);
    if (requestable && hashes.length === 1 && !seriesName(credit) && (!supplemental || searchRelevance(query, credit))) {
      requests.push({ ...credit, needsRequest: true, type: 'torrent', source: origin, catalog: source, seeders, viaPirateBay,
        hash: hashes[0], listing, trackers, poster, recommended: false });
    }
  }
  return { matches, requests, unavailable };
}

async function catalogMatches(config, plan, signal, warn, loadReleases, publish) {
  const { book } = plan;
  const details = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
  // A repeat of a clean request-only result still needs up-to-date
  // account and cache checks, but already has all the release IDs.
  const catalogs = plan.recheck ? [] : [...configuredCatalogs(config), ...plan.indexes];
  const batches = plan.recheck ? [plan.recheck.entries] : catalogs.map(() => []);
  const requested = new Set(), checked = new Set(), cached = new Map();
  const checks = [];
  let timer;

  // Most searches fit into one batch. If a detail or an entire catalog
  // stalls, reserve a third early batch for late direct matches. Only the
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
    while (hashes.length) {
      const group = hashes.splice(0, 100);
      checks.push(retrySearchRead(() => cachedItems(config, group, signal), signal).then(rows => {
        for (const hash of group) checked.add(hash);
        for (const row of rows) cached.set(validHash(row.hash), row);
        if (!signal.aborted) publish(evaluateCatalog(book, batches.flat(), cached, checked));
      }, () => warn('TorBox could not check which recordings are ready.')));
    }
  }

  const failures = new Set();
  await Promise.all(catalogs.map(async (catalog, i) => {
    const distinct = new Set();
    function record(entry, index) {
      // One catalog cannot crowd out another. Track overflow so it never
      // turns an unchecked edition into a reported cache miss.
      const hashes = entry.hashes.filter(hash => {
        if (distinct.size >= 50) return distinct.has(hash);
        distinct.add(hash);
        return true;
      });
      batches[i][index] = { ...entry, poster: posterUrl(entry.poster, config.apiKey),
        hashes, overflow: hashes.length !== entry.hashes.length };
      if (!timer && checks.length < 3 && hashes.some(hash => !requested.has(hash))) {
        const direct = searchRelevance(plan.query, entry.credit) >= MATCH.FIELD;
        if (checks.length < 2 || direct) {
          timer = setTimeout(flush, checks.length === 0 ? 25 : direct ? 60 : 200);
        }
      }
    }
    try {
      if (typeof catalog === 'string') {
        const listings = await indexListings(catalog, plan, readJson, details);
        // Index results already include release IDs. Use the same TorBox
        // file checks as add-ons and never follow an index download link.
        const ranked = rankListings(plan.query, listings);
        for (const { credit, hash, seeders, viaPirateBay } of ranked) {
          if (distinct.has(hash)) continue;
          record({ credit, hashes: [hash], source: catalog, query: plan.query, seeders, viaPirateBay }, distinct.size);
          if (distinct.size === 20) break;
        }
        // An index supplies all its IDs together. No need to wait for
        // the add-ons' gathering timer before checking the first batch.
        if (!checks.length && distinct.size) flush();
      } else await catalogEntries(catalog, plan, details, warn, loadReleases, record);
    } catch {
      if (typeof catalog === 'string') failures.add(catalog);
      else warn(catalog.manifestUrl === AUDIOBOOKBAY ? 'AudioBookBay is unavailable.' : 'The custom audiobook catalog is unavailable.');
    }
  }));
  if (failures.has('knaben')) warn('Knaben is unavailable.');
  if (failures.has('piratebay') && !batches.some(batch => batch.some(entry => entry?.viaPirateBay))) {
    warn('The Pirate Bay is unavailable.');
  }
  flush();
  await Promise.all(checks);
  const entries = batches.flat();
  return { ...evaluateCatalog(book, entries, cached, checked, true), entries };
}

async function discover(config, { query, book, signal: cancelled, onProgress, getSeeders, canRequest, indexes = [], paused, recheck,
  loadReleases = (_, fetch) => fetch() }) {
  const deadline = AbortSignal.timeout(25000);
  const signal = cancelled ? AbortSignal.any([deadline, cancelled]) : deadline;
  const warnings = new Set();
  const warn = message => warnings.add(message);
  // Keep headroom for requestable releases in the 128-selection store.
  const readyLimit = 60;
  const downloads = [];
  let accountUpdate;
  let early = { matches: [], requests: [] };
  const estimates = new Map(), checks = [];
  let ready = [], candidates = [], finalizing = false;
  function publish() {
    if (!signal.aborted && (ready.length || candidates.length)) {
      onProgress?.([...ready.slice(0, readyLimit), ...rankRequests(query, candidates, estimates, canRequest)], finalizing);
    }
  }
  function update(account, catalog) {
    ready = rankMatches(query, account, catalog.matches);
    candidates = requestCandidates(query, ready, catalog.requests);
    if (!getSeeders || signal.aborted) return;
    // Reuse TorBox's bounded batches. A slow detail must not delay counts
    // for the other books. Only public, individually requestable releases
    // qualify, even if a custom catalog also supplied tracker addresses.
    const publicReleases = new Set(catalog.requests.filter(item => item.catalog === 'audiobookbay'
      ? config.checkSeeders : config.checkIndexSeeders && indexes.includes(item.catalog)).map(item => item.hash));
    const hashes = candidates.map(item => item.hash).filter(hash => publicReleases.has(hash) && !estimates.has(hash));
    if (!hashes.length) return;
    for (const hash of hashes) estimates.set(hash, undefined);
    checks.push(getSeeders(hashes, signal).then(counts => {
      for (const hash of hashes) estimates.set(hash, counts.get(hash) ?? null);
      publish();
    }, () => {
      for (const hash of hashes) estimates.set(hash, null);
    }));
  }
  const plan = { query, book, pages: [], indexes, paused, recheck, author: recheck?.author };
  const [account, catalog] = await Promise.all([
    accountMatches(config, plan, AbortSignal.any([signal, AbortSignal.timeout(12000)]), warn, matches => {
      downloads.push(...matches);
      // Batch rows that came back together, but don't wait for another
      // download or catalog before showing every verified account hit.
      accountUpdate ??= setImmediate(() => {
        accountUpdate = undefined;
        update(downloads, early);
        publish();
      });
    }).catch(() => { warn('TorBox download search is unavailable.'); return []; }),
    catalogMatches(config, plan, signal, warn, loadReleases, matches => {
      early = matches;
      update(downloads, early);
      publish();
    })
  ]);
  clearImmediate(accountUpdate);
  finalizing = true;
  update(account, catalog);
  if (checks.length) {
    publish();
    await Promise.all(checks);
  }
  const requests = rankRequests(query, candidates, estimates, canRequest);
  const identity = item => JSON.stringify([words(item.title), words(item.author)]);
  const available = new Set(ready.map(identity));
  // Don't resurrect dead releases in the legacy list of cache misses.
  // A different, obtainable edition of the same work can still be shown.
  const hidden = new Set(candidates.map(identity));
  for (const item of requests) hidden.delete(identity(item));
  const unavailable = new Map();
  for (const item of catalog.unavailable) {
    const key = identity(item);
    if ((item.reason === 'uncached' || item.reason === 'unchecked') && hidden.has(key)) continue;
    if (!available.has(key) && !unavailable.has(key)) unavailable.set(key, item);
  }
  if (ready.length > readyLimit) warn('Showing the first 60 ready audiobooks. Try a more specific title.');
  const result = { results: ready.slice(0, readyLimit), requests,
    unavailable: [...unavailable.values()], warnings: [...warnings] };
  if (!book && !ready.length && result.requests.length && !warnings.size) {
    result.recheck = { entries: catalog.entries, author: plan.author };
  }
  return result;
}

// An unrelated source may answer before the one that supplied the
// preview. Keep the book visible, but let current release data win.
function withPreview(query, live, preview) {
  const known = new Set(live.map(item => item.hash || item.type + ':' + item.id));
  const missing = preview.filter(item => !known.has(item.hash || item.type + ':' + item.id));
  if (!missing.length) return live;
  const rows = [...live, ...missing];
  const ready = rankMatches(query, [], rows.filter(item => !item.needsRequest)).slice(0, 60);
  const requests = requestCandidates(query, ready, rows.filter(item => item.needsRequest));
  return [...ready, ...rankRequests(query, requests, new Map())];
}

function requestCandidates(query, ready, requests) {
  const unique = requests.filter(item => !requests.some(other =>
    other.hash === item.hash && !matchBook(item, other)));
  return rankMatches(query, [], unique).filter(item => !ready.some(other => {
    if (other.hash === item.hash) return true;
    // Some indexes put the narrator in a bare "by" field. Suppress
    // that ambiguous request only when the same reading is ready.
    if (item.source === 'catalog' && !item.narrator && other.narrator && /\sby\s/i.test(item.name) &&
        words(item.author) === words(other.narrator) &&
        (!item.language || !other.language || item.language === other.language) &&
        searchRelevance(item.title, { title: other.title }) >= MATCH.TITLE) return true;
    const match = matchBook(item, other);
    const sameReader = item.narrator && words(item.narrator) === words(other.narrator);
    return match === 'strong' ? !item.narrator || sameReader : match === 'possible' && sameReader && !item.author;
  }));
}

function rankRequests(query, candidates, estimates, canRequest = () => true) {
  // A live tracker count supersedes a stale index in either direction.
  // Withhold the action during the check. A timeout preserves what the
  // index knew. Drop dead hashes before picking one release per reading.
  const usable = [];
  for (const item of candidates) {
    const checking = estimates.has(item.hash);
    const observed = checking ? estimates.get(item.hash) : item.seeders;
    if (checking && observed === undefined) continue;
    // A failed recheck may fall back to an index hint. That hint cannot
    // override a recent tracker zero for the same hash.
    const seeders = observed === null ? item.seeders ?? null : observed;
    if (!canRequest(item.hash, seeders === 0 ? 0 : observed) || seeders === 0) continue;
    usable.push(seeders === item.seeders ? item : { ...item, seeders });
  }
  const ranked = estimates.size ? rankMatches(query, [], usable) : usable;
  const seen = new Set();
  return ranked.filter(item => {
    const key = JSON.stringify([words(item.title), words(item.author), item.language, words(item.narrator)]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function rankMatches(query, account, catalog) {
  const unique = new Map();
  for (const item of [...account, ...catalog]) {
    const key = (item.hash || item.type + ':' + item.id) + ':' + (item.volume || 0);
    const existing = unique.get(key);
    if (!existing) unique.set(key, { ...item });
    else if (item.source !== 'torbox' && matchBook(existing, item)) {
      // Prefer the existing download. Fill missing credits from the same
      // cached release without sending another add request to TorBox.
      existing.narrator ||= item.narrator;
      existing.author ||= item.author;
      existing.language ||= item.language;
      existing.poster ||= item.poster;
      if ((item.seeders ?? -1) > (existing.seeders ?? -1)) existing.seeders = item.seeders;
      existing.recommended ||= item.recommended;
    }
  }
  const entries = [...unique.values()];
  const score = new Map(entries.map(item => [item, searchRelevance(query, item)]));
  const results = entries
    .sort((a, b) => Number(b.recommended) - Number(a.recommended) ||
      score.get(b) - score.get(a) ||
      (b.seeders ?? -1) - (a.seeders ?? -1) ||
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

async function createTorrent(config, hash, signal, onlyCached, trackers = []) {
  const form = new FormData();
  form.set('magnet', 'magnet:?xt=urn:btih:' + hash + trackers.map(url => '&tr=' + encodeURIComponent(url)).join(''));
  if (onlyCached) form.set('add_only_if_cached', 'true');
  form.set('allow_zip', 'false');
  form.set('seed', '3');
  try {
    // An uncached magnet may need time for metadata. Only this background
    // operation has a longer deadline, never the interactive search.
    const created = await torbox(config, 'torrents/createtorrent', {}, signal, form, onlyCached ? undefined : 45000);
    if (created?.hash && validHash(created.hash) !== hash) throw new AudiobookError('TorBox returned a different recording.');
    const id = created?.torrent_id ?? created?.id;
    if (validId(id) || onlyCached) return { id, refreshPeers: !onlyCached && validHash(created?.hash) === hash };
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof AudiobookError) throw err;
    if (err.providerCode !== 'DUPLICATE_ITEM') {
      if (onlyCached) throw new AudiobookError('TorBox could not add this cached audiobook. Search again.');
      if (err.providerCode === 'ACTIVE_LIMIT') throw new AudiobookError('No TorBox download slot is free. Try again later.');
      if (err.httpStatus === 429) throw new AudiobookError('TorBox reached its request limit. Try again later.');
      if (err.providerCode === 'DOWNLOAD_TOO_LARGE') throw new AudiobookError('This download exceeds your TorBox size limit.');
      if (err.httpStatus >= 400 && err.httpStatus < 500) {
        throw new AudiobookError('TorBox rejected this download. Check your TorBox account or choose another edition.');
      }
    }
  }
  // A duplicate or lost reply may already have a transfer. Reconcile once
  // by exact hash, without resubmitting or guessing based on the title.
  const items = await torbox(config, 'torrents/mylist', { bypass_cache: true, limit: 100, files: false }, signal)
    .catch(() => null);
  signal?.throwIfAborted();
  const id = Array.isArray(items) ? items.find(row => validHash(row?.hash) === hash)?.id : undefined;
  return { id, refreshPeers: false };
}

// Only a confirmed download can create a transfer on a cache miss.
// Never retry this POST, even if the connection breaks after submission.
async function requestDownload(config, choice, signal) {
  if (!choice.needsRequest || !validHash(choice.hash)) throw new AudiobookError('Search again to choose a recording.');
  const trackers = await requestTrackers(choice, config, signal);
  const created = await createTorrent(config, choice.hash, signal, false, trackers);
  if (!validId(created.id)) throw new AudiobookError('Could not find this download. Check your TorBox downloads before trying again.');
  return created;
}

function refreshSources(config, id, signal) {
  return torbox(config, 'torrents/controltorrent', {}, signal,
    JSON.stringify({ torrent_id: id, operation: 'reannounce' }), 5000);
}

async function requestedDownload(config, choice, id, book, signal, started) {
  const item = await itemDetails(config, 'torrent', id, signal);
  const verified = validHash(item?.hash) === choice.hash;
  if (item?.id !== id || (!verified && (item.hash || ready(item)))) {
    throw new AudiobookError('TorBox returned a different recording. No audio was imported.');
  }
  const state = String(item.download_state || '');
  if (/failed|error|cancelled|deleted|dead/i.test(state) || item.airlocked) {
    throw new AudiobookError('TorBox could not finish this recording. Check the download in TorBox.');
  }
  if (!ready(item)) {
    const status = transferProgress(item, verified ? Date.now() - started : 0);
    if (!verified) status.noPeers = false;
    return status;
  }
  // A finished but unusable release should not lead back to a new download
  // of the same hash. Incomplete metadata can still be retried.
  const unusable = error => ({ sourceUnavailable: true, error });
  if (!Array.isArray(item.files) || !item.files.length) {
    throw new AudiobookError('The TorBox file list is incomplete. Search again to check this edition.');
  }
  const selected = candidate(item, 'torbox', 'torrent', book, choice);
  if (!selected) {
    const files = audioFiles(item.files);
    if (!files.length) {
      if (item.files.some(f => f?.zipped || /\.zip$/i.test(f?.name || f?.short_name))) {
        return unusable('TorBox returned a ZIP archive. Choose an unpacked MP3, M4A or M4B edition.');
      }
      return unusable('TorBox didn’t return a playable audiobook. Choose a single MP3, M4A or M4B edition.');
    }
    if (!hasFileIds(files)) throw new AudiobookError('The TorBox file list is incomplete. Search again to check this edition.');
  }
  // For linked ebooks candidate checked the ebook, so check the selected
  // catalog edition independently against the finished recording too.
  if (!selected || (book && !matchAudioRelease(choice, describeRelease(item), selected.files))) {
    return unusable('Xandrio couldn’t verify this edition against the TorBox listing. No audio was imported. Choose another edition.');
  }
  return { selected };
}

async function resolveFiles(config, choice, signal) {
  let id = choice.id;
  if (choice.source !== 'torbox') {
    const [cached] = await cachedItems(config, [choice.hash], signal);
    if (!cached) throw new AudiobookError('This audiobook is no longer cached on TorBox. Search again.');
    checkFiles(cached, choice);
    ({ id } = await createTorrent(config, choice.hash, signal, true));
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
    if (choice.source === 'torbox') break;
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

async function downloadFile(config, { type, id }, file, destination, signal, opening) {
  const [group, idField] = TYPES[type];
  for (let attempt = 0; attempt < 2; attempt++) {
    const link = await torbox(config, group + '/requestdl', {
      token: config.apiKey, [idField]: id, file_id: file.id, redirect: false
    }, signal);
    const target = downloadTarget(link, config.apiKey);
    if (!target) throw new AudiobookError('TorBox returned an invalid download link.');
    // A rejected signed link can also signal a connection limit. Retry
    // with a fresh link and exactly one stream, never another range burst.
    if (await transferAudio(target, destination, file.size, signal, { allowRanges: attempt === 0, opening })) return;
    opening?.reset();
  }
  throw new AudiobookError('TorBox could not deliver this audiobook.');
}

module.exports = { AUDIOBOOKBAY, AudiobookError, configuredCatalogs, verifyConnection, discover, withPreview,
  requestDownload, requestedDownload, refreshSources, resolveFiles, downloadFile };
