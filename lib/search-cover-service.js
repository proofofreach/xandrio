const crypto = require('crypto');
const dns = require('dns').promises;
const fs = require('fs').promises;
const path = require('path');
const net = require('net');
const { readBoundedBuffer, requestRemote } = require('./remote-fetch');
const { verifiedPosterIsbn } = require('./metadata-service');
const { createAudibleJacketLookup, requiresCoverProxy, amazonPosterImage } = require('./audible-jackets');
const { verifiedListingPoster } = require('./audiobook-listing-jackets');

const DEFAULT_DESCRIPTOR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_NEGATIVE_TTL_MS = 15 * 60 * 1000;
const MAX_COVER_BYTES = 8 * 1024 * 1024;
const MAX_COVER_REDIRECTS = 3;
const MAX_DESCRIPTOR_REGISTRY_SIZE = 1200;
// v5 makes cached candidates pass the same visual-information gate as library
// covers, so blank scans from an older resolver cannot remain sticky.
const COVER_CACHE_SCHEMA = 'v5';
const DESCRIPTOR_REGISTRY_SCHEMA = 'v1';

function imageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

function isRestrictedIpv4(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  return parts[0] === 10 || parts[0] === 127 ||
    (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
    (parts[0] === 169 && parts[1] === 254) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 0) ||
    (parts[0] === 192 && parts[1] === 2) ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) ||
    (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) ||
    (parts[0] === 203 && parts[1] === 0 && parts[2] === 113) ||
    parts[0] === 0 || parts[0] >= 224;
}

function ipv6Bytes(address) {
  const normalized = String(address).toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const [left, right = ''] = normalized.split('::');
  if (normalized.split('::').length > 2) return null;
  const leftParts = left ? left.split(':') : [];
  const rightParts = right ? right.split(':') : [];
  const expandIpv4 = parts => {
    const last = parts.at(-1);
    if (!last || !last.includes('.')) return parts;
    if (net.isIP(last) !== 4) return null;
    const octets = last.split('.').map(Number);
    return [...parts.slice(0, -1), ((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16)];
  };
  const expandedLeft = expandIpv4(leftParts);
  const expandedRight = expandIpv4(rightParts);
  if (!expandedLeft || !expandedRight) return null;
  const parts = normalized.includes('::')
    ? [...expandedLeft, ...Array(8 - expandedLeft.length - expandedRight.length).fill('0'), ...expandedRight]
    : expandedLeft;
  if (parts.length !== 8 || parts.some(part => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  return Buffer.from(parts.flatMap(part => {
    const value = parseInt(part, 16);
    return [value >> 8, value & 0xff];
  }));
}

function isRestrictedIpv6(address) {
  const bytes = ipv6Bytes(address);
  if (!bytes) return true;
  const isZero = bytes.every(byte => byte === 0);
  const isLoopback = bytes.subarray(0, 15).every(byte => byte === 0) && bytes[15] === 1;
  const isIpv4Embedded = bytes.subarray(0, 12).every(byte => byte === 0) ||
    (bytes.subarray(0, 10).every(byte => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff);
  if (isZero || isLoopback) return true;
  if (isIpv4Embedded) return isRestrictedIpv4([...bytes.subarray(12)].join('.'));
  if ((bytes[0] & 0xfe) === 0xfc || (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80)) return true;
  if (bytes[0] === 0xff) return true;
  // Global unicast IPv6 is 2000::/3; everything else is reserved or local-use.
  if ((bytes[0] & 0xe0) !== 0x20) return true;
  return bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8;
}

function isSafeRemoteAddress(address) {
  const normalized = String(address || '').replace(/^\[|\]$/g, '');
  const family = net.isIP(normalized);
  if (family === 4) return !isRestrictedIpv4(normalized);
  if (family === 6) return !isRestrictedIpv6(normalized);
  return false;
}

function isSafeRemoteCoverUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
    const address = hostname.replace(/^\[|\]$/g, '');
    if (!hostname || hostname === 'localhost' || hostname.endsWith('.local')) return false;
    if (net.isIP(address) && !isSafeRemoteAddress(address)) return false;
    return true;
  } catch {
    return false;
  }
}

function sanitizedRemoteUrl(value) {
  if (!isSafeRemoteCoverUrl(value)) return '';
  try {
    const url = new URL(String(value));
    url.hash = '';
    return url.toString().slice(0, 2048);
  } catch {
    return '';
  }
}

function normalizeIsbns(value) {
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values
    .map(item => String(item || '').replace(/[^0-9X]/gi, '').toUpperCase())
    .filter(item => item.length === 10 || item.length === 13))];
}

function descriptorFor(result = {}) {
  result = result && typeof result === 'object' ? result : {};
  const source = String(result.source || 'unknown').slice(0, 40);
  const descriptor = {
    source,
    hash: String(result.hash || '').slice(0, 180),
    title: String(result.title || '').slice(0, 300),
    author: String(result.author || '').slice(0, 200),
    language: String(result.language || '').slice(0, 20),
    sourceCoverUrl: isSafeRemoteCoverUrl(result.coverUrl || result.sourceCoverUrl)
      ? String(result.coverUrl || result.sourceCoverUrl)
      : '',
    gutenbergId: String(result.gutenbergId || '').replace(/\D/g, '').slice(0, 12),
    iaIdentifier: String(result.iaIdentifier || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 160),
    openLibraryWorkKey: String(result.openLibraryWorkKey || '').slice(0, 100),
    openLibraryEditionKey: String(result.openLibraryEditionKey || '').slice(0, 100),
    isbn: normalizeIsbns(result.isbn)
  };
  // Do not add an empty field: equivalent descriptors should retain one cache
  // key regardless of whether the provider omitted an optional page URL.
  if (source === 'annas') {
    const sourcePageUrl = sanitizedRemoteUrl(result.sourcePageUrl || result.url);
    if (sourcePageUrl) descriptor.sourcePageUrl = sourcePageUrl;
  }
  // Do not share the reversed-field fallback with a structured byline.
  if (source === 'audiobook' && result.unordered === true) descriptor.unordered = true;
  return descriptor;
}

function descriptorKey(descriptor) {
  return crypto.createHash('sha256')
    .update(`${COVER_CACHE_SCHEMA}|${JSON.stringify(descriptor)}`)
    .digest('hex')
    .slice(0, 32);
}

// Search-sized images must never satisfy a later full-resolution lookup.
function thumbnailKey(key, version = 3) {
  const prefix = version === 1 ? 'thumbnail|' : 'thumbnail:v' + version + '|';
  return crypto.createHash('sha256').update(prefix + key).digest('hex').slice(0, 32);
}

function stableBookIdentity(descriptor) {
  const work = String(descriptor.openLibraryWorkKey || '')
    .replace(/^\/?works\//i, '')
    .trim()
    .toLowerCase();
  if (work) return `work:${work}`;

  const isbn = normalizeIsbns(descriptor.isbn).sort()[0];
  if (isbn) return `isbn:${isbn}`;

  const edition = String(descriptor.openLibraryEditionKey || '')
    .replace(/^\/?books\//i, '')
    .trim()
    .toLowerCase();
  if (edition) return `edition:${edition}`;
  return '';
}

function stableCoverKey(descriptor) {
  const identity = stableBookIdentity(descriptor);
  if (!identity) return '';
  return crypto.createHash('sha256')
    .update(`${COVER_CACHE_SCHEMA}|identity|${identity}`)
    .digest('hex')
    .slice(0, 32);
}

function createSearchCoverService(options = {}) {
  const cacheDir = options.cacheDir;
  if (!cacheDir) throw new Error('createSearchCoverService requires cacheDir');
  const lookupImpl = options.lookupImpl || dns.lookup;
  const getDimensions = options.getDimensions;
  const fetchCoverByISBN = options.fetchCoverByISBN;
  const fetchCoverByOpenLibraryWorkKey = options.fetchCoverByOpenLibraryWorkKey;
  const fetchCoverFromGutenbergId = options.fetchCoverFromGutenbergId;
  const fetchCoverFromAnnasPage = options.fetchCoverFromAnnasPage;
  const fetchCoverFromGoogleBooks = options.fetchCoverFromGoogleBooks;
  const { audibleCoverProxy } = options;
  const audibleJacket = createAudibleJacketLookup(audibleCoverProxy);
  const resolveOpenLibraryIdentity = options.resolveOpenLibraryIdentity;
  const inspectVisualQuality = options.inspectVisualQuality;
  const descriptorTtlMs = options.descriptorTtlMs || DEFAULT_DESCRIPTOR_TTL_MS;
  const negativeTtlMs = options.negativeTtlMs || DEFAULT_NEGATIVE_TTL_MS;
  const registry = new Map();
  const negative = new Map();
  const inflight = new Map();
  const authorPages = new WeakMap();
  const titlePages = new WeakMap();
  const descriptorRegistryPath = path.join(cacheDir, 'descriptors.json');
  let persistence = Promise.resolve();
  let persistenceError = null;
  let registryDirty = false;
  let registryWriteActive = false;

  function trimRegistry() {
    const now = Date.now();
    for (const [key, entry] of registry) {
      if (!entry?.descriptor || entry.signal?.aborted || entry.expiresAt <= now) registry.delete(key);
    }
    while (registry.size > MAX_DESCRIPTOR_REGISTRY_SIZE) registry.delete(registry.keys().next().value);
  }

  const registryReady = (async () => {
    await fs.mkdir(cacheDir, { recursive: true });
    try {
      const saved = JSON.parse(await fs.readFile(descriptorRegistryPath, 'utf8'));
      if (saved?.schema !== DESCRIPTOR_REGISTRY_SCHEMA || !Array.isArray(saved.entries)) return;
      for (const savedEntry of saved.entries) {
        const key = String(savedEntry?.key || '');
        const descriptor = descriptorFor(savedEntry?.descriptor);
        const expiresAt = Number(savedEntry?.expiresAt);
        if (!/^[a-f0-9]{32}$/.test(key) || descriptorKey(descriptor) !== key ||
            !Number.isFinite(expiresAt) || expiresAt <= Date.now()) continue;
        if (!registry.has(key)) registry.set(key, {
          descriptor,
          fingerprint: JSON.stringify(descriptor),
          expiresAt
        });
      }
      trimRegistry();
    } catch {
      // An absent or corrupt registry must not prevent cover lookup.
    }
  })();

  async function writeRegistrySnapshot() {
    await registryReady;
    trimRegistry();
    const saved = {
      schema: DESCRIPTOR_REGISTRY_SCHEMA,
      entries: [...registry.entries()].filter(([, entry]) => !entry.signal).map(([key, entry]) => ({
        key,
        descriptor: entry.descriptor,
        expiresAt: entry.expiresAt
      }))
    };
    const temporaryPath = `${descriptorRegistryPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.part`;
    try {
      await fs.writeFile(temporaryPath, JSON.stringify(saved));
      await fs.rename(temporaryPath, descriptorRegistryPath);
    } finally {
      await fs.unlink(temporaryPath).catch(() => {});
    }
  }

  function persistRegistry() {
    registryDirty = true;
    if (registryWriteActive) return persistence;
    registryWriteActive = true;
    persistence = persistence.then(async () => {
      // Capture the latest registry once per burst. A registration arriving
      // during a write marks it dirty and receives one fresh follow-up snapshot.
      while (registryDirty) {
        registryDirty = false;
        try {
          await writeRegistrySnapshot();
          persistenceError = null;
        } catch (error) {
          // Keep the queue fulfilled so a transient failure cannot poison later
          // writes or become an unhandled rejection when register() is synchronous.
          persistenceError = error;
        }
      }
      registryWriteActive = false;
    }).catch(error => {
      // This guard covers unexpected errors in the drain itself and keeps
      // subsequent registrations able to schedule a new write.
      persistenceError = error;
      registryWriteActive = false;
    });
    return persistence;
  }

  function cachePath(key) {
    const normalizedKey = String(key || '');
    if (!/^[a-f0-9]{32}$/.test(normalizedKey)) return null;
    return path.join(cacheDir, path.basename(`${normalizedKey}.img`));
  }

  async function validCachedCover(key, { inspectVisual = false } = {}) {
    try {
      const filePath = cachePath(key);
      if (!filePath) return null;
      const buffer = await fs.readFile(filePath);
      const contentType = imageType(buffer);
      const dimensions = getDimensions?.(buffer);
      const ratio = dimensions ? dimensions.width / dimensions.height : 0;
      if (!contentType || buffer.length < 1200 || buffer.length > MAX_COVER_BYTES ||
          !dimensions || dimensions.width < 96 || dimensions.height < 128 || ratio < 0.42 || ratio > 1.12) {
        await fs.unlink(filePath).catch(() => {});
        return null;
      }
      let preferAlternative;
      if (inspectVisual && inspectVisualQuality) {
        const visualQuality = await inspectVisualQuality(filePath);
        if (visualQuality?.lowInformation) {
          await fs.unlink(filePath).catch(() => {});
          return null;
        }
        preferAlternative = visualQuality?.preferAlternative;
      }
      return { filePath, buffer, contentType, dimensions, preferAlternative };
    } catch {
      return null;
    }
  }

  async function writeRemoteCover(url, outputPath, { signal, timeoutMs = 12000, proxyUrl, isbnThumbnail = false } = {}) {
    if (!isSafeRemoteCoverUrl(url)) return false;
    let remote;
    try {
      remote = await requestRemote(url, {
        lookupImpl,
        timeoutMs, signal,
        proxyUrl, maxRedirects: proxyUrl || isbnThumbnail ? 0 : MAX_COVER_REDIRECTS,
        // requestImpl/directFetchImpl are inert transport seams in regression
        // checks. Production defaults to the shared pinned Undici connector.
        requestImpl: proxyUrl ? undefined : options.requestImpl,
        directFetchImpl: proxyUrl ? undefined : options.directFetchImpl,
        fetchImpl: proxyUrl || options.requestImpl ? undefined : options.fetchImpl,
        headersForUrl: target => {
          // A provider poster or redirect cannot bypass the opt-in route.
          if (requiresCoverProxy(target.hostname) && !proxyUrl) throw new Error('Cover requires a proxy');
          return {
            Accept: 'image/jpeg,image/png,image/*;q=0.8',
            'User-Agent': 'Xandrio/1.0 (local audiobook cover cache)'
          };
        }
      });
      const { response } = remote;
      if (!response?.ok || response.redirected || (response.url && !isSafeRemoteCoverUrl(response.url))) {
        await response?.body?.cancel?.().catch(() => {});
        return false;
      }
      const declaredLength = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > MAX_COVER_BYTES) {
        await response.body?.cancel?.().catch(() => {});
        return false;
      }
      const buffer = await readBoundedBuffer(response, MAX_COVER_BYTES);
      // The ISBN endpoint can return an HTTP 200 "image not available" PNG.
      if (isbnThumbnail && imageType(buffer) !== 'image/jpeg') return false;
      if (!imageType(buffer) || buffer.length > MAX_COVER_BYTES) return false;
      const partPath = `${outputPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.part`;
      await fs.writeFile(partPath, buffer);
      try {
        await fs.rename(partPath, outputPath);
      } catch (err) {
        await fs.unlink(partPath).catch(() => {});
        throw err;
      }
      return true;
    } catch {
      return false;
    } finally {
      remote?.close();
    }
  }

  async function tryWriter(key, writer) {
    const outputPath = cachePath(key);
    if (!outputPath) return null;
    try {
      if (!await writer(outputPath)) return null;
      return validCachedCover(key, { inspectVisual: true });
    } catch {
      await fs.unlink(outputPath).catch(() => {});
      return null;
    }
  }

  // Shared author pages have work covers only. Fetch one additional
  // edition page solely for a sparse scan. Never cross to another work.
  async function alternateId(identity, entry) {
    if (identity.alternateForMissingOnly) return;
    if (identity.alternateCoverId) return identity.alternateCoverId;
    if (!entry.manual || !['author', 'translation'].includes(identity.matchedFrom) ||
        !identity.openLibraryWorkKey || !identity.title || !entry.descriptor.author) return;
    const edition = await resolveOpenLibraryIdentity({
      title: identity.title, author: entry.descriptor.author,
      language: identity.matchedFrom === 'author' ? entry.descriptor.language : undefined
    }, { timeoutMs: 2500, preferExactCover: true, signal: entry.signal, jacketBatch: {} });
    if (edition?.confidence?.level === 'high' && !edition.alternateForMissingOnly && edition.openLibraryWorkKey === identity.openLibraryWorkKey &&
        edition.coverId === identity.coverId) return edition.alternateCoverId;
  }

  // Stage the comparison separately. A timeout, a bad image or a failed
  // visual probe must leave the first verified jacket usable.
  async function betterThumbnail(cover, identity, entry, byId) {
    if (!cover.preferAlternative || entry.signal?.aborted) return;
    const id = await alternateId(identity, entry);
    if (!Number.isSafeInteger(id) || id <= 0 || String(id) === String(identity.coverId) || entry.signal?.aborted) return;
    const other = await byId('M', id, crypto.randomBytes(16).toString('hex'));
    if (!other) return;
    if (other.preferAlternative === false && !entry.signal?.aborted) {
      try {
        await fs.rename(other.filePath, cover.filePath);
        return { id, cover: { ...other, filePath: cover.filePath } };
      } catch { /* Keep the first jacket. */ }
    }
    await fs.unlink(other.filePath).catch(() => {});
  }

  async function tryOpenLibraryIdentity(key, entry, thumbnail) {
    const { descriptor, signal, byAuthor } = entry;
    if (!resolveOpenLibraryIdentity || !descriptor.title) return null;
    const audio = descriptor.source === 'audiobook';
    if (audio && signal && !entry.jacketBatch && !titlePages.has(signal)) titlePages.set(signal, {});
    if (byAuthor && !authorPages.has(signal)) authorPages.set(signal, new Map());
    const identity = entry.jacket || await resolveOpenLibraryIdentity({
      title: descriptor.title,
      author: descriptor.author,
      ...(descriptor.unordered ? { unordered: true } : {}),
      language: descriptor.language
    }, { timeoutMs: descriptor.sourceCoverUrl ? 2500 : 7000, preferExactCover: audio, signal,
      jacketBatch: audio && (entry.jacketBatch || titlePages.get(signal)),
      authorCovers: byAuthor ? authorPages.get(signal) : undefined });
    if (signal?.aborted || identity?.confidence?.level !== 'high') return null;

    // A high-confidence match often has the jacket ID even when its
    // first edition or ISBN has no image. Avoid serial probes for it.
    const coverId = String(identity.coverId || '').replace(/\D/g, '');
    const byId = (size = 'L', id = coverId, target = size === 'M' ? thumbnailKey(key) : key) => tryWriter(target, outputPath => writeRemoteCover(
      'https://covers.openlibrary.org/b/id/' + id + '-' + size + '.jpg?default=false', outputPath,
      { signal, timeoutMs: size === 'M' ? 3500 : undefined }));
    if (coverId && audio) {
      const ids = [coverId];
      if (Number.isSafeInteger(identity.alternateCoverId) && identity.alternateCoverId > 0) ids.push(identity.alternateCoverId);
      for (const size of thumbnail ? ['M', 'L'] : ['L']) {
        for (const id of ids) {
          const cover = await byId(size, id);
          if (!cover) continue;
          if (size !== 'M') return cover;
          const better = id === coverId && await betterThumbnail(cover, identity, entry, byId).catch(() => null);
          // The full-size import must use the jacket the user saw.
          entry.jacket = { ...identity, coverId: better?.id || id, alternateCoverId: undefined };
          return better?.cover || cover;
        }
      }
    }
    const editionId = String(identity.openLibraryEditionKey || '').replace(/^\/?books\//, '');
    if (editionId) {
      const cover = await tryWriter(key, outputPath =>
        writeRemoteCover(`https://covers.openlibrary.org/b/olid/${encodeURIComponent(editionId)}-L.jpg?default=false`, outputPath));
      if (cover) return cover;
    }
    for (const isbn of normalizeIsbns(identity.isbn).slice(0, 3)) {
      const cover = await tryWriter(key, outputPath => fetchCoverByISBN?.(isbn, outputPath));
      if (cover) return cover;
    }
    if (coverId && descriptor.source !== 'audiobook') {
      const cover = await byId();
      if (cover) return cover;
    }
    if (identity.openLibraryWorkKey) {
      return tryWriter(key, outputPath => fetchCoverByOpenLibraryWorkKey?.(identity.openLibraryWorkKey, outputPath));
    }
    return null;
  }

  async function resolveFresh(key, entry, thumbnail) {
    const { descriptor } = entry;
    await fs.mkdir(cacheDir, { recursive: true });

    const tryKnownCatalogIdentity = async () => {
      const editionId = descriptor.openLibraryEditionKey.replace(/^\/?books\//, '');
      if (editionId) {
        const cover = await tryWriter(key, outputPath => writeRemoteCover(
          `https://covers.openlibrary.org/b/olid/${encodeURIComponent(editionId)}-L.jpg?default=false`,
          outputPath
        ));
        if (cover) return cover;
      }
      for (const isbn of descriptor.isbn.slice(0, 3)) {
        const cover = await tryWriter(key, outputPath => fetchCoverByISBN?.(isbn, outputPath));
        if (cover) return cover;
      }
      if (descriptor.openLibraryWorkKey) {
        const cover = await tryWriter(key, outputPath => fetchCoverByOpenLibraryWorkKey?.(descriptor.openLibraryWorkKey, outputPath));
        if (cover) return cover;
      }
      return null;
    };

    // Scraped catalogs frequently expose a first-page scan as their thumbnail.
    // Prefer a search-ranked, high-confidence catalog identity for those
    // sources; retain the provider thumbnail as a fallback for unmatched work.
    const preferCatalog = descriptor.source === 'annas' || descriptor.source === 'zlibrary';
    if (preferCatalog) {
      const cover = await tryKnownCatalogIdentity();
      if (cover) return cover;
    }

    let poster = descriptor.sourceCoverUrl;
    if (!poster && thumbnail && descriptor.manualAudible && descriptor.listingJacket && !entry.signal.aborted) {
      poster = await verifiedListingPoster(descriptor.listingJacket, {
        signal: entry.signal, lookupImpl, fetchImpl: options.fetchImpl
      });
    }
    if (poster && !preferCatalog) {
      const proxied = requiresCoverProxy(new URL(poster).hostname);
      const image = proxied ? thumbnail && descriptor.manualAudible && amazonPosterImage(poster) : poster;
      if (image) {
        const cover = await tryWriter(key, outputPath => writeRemoteCover(image, outputPath, {
          signal: entry.signal, timeoutMs: thumbnail && descriptor.source === 'audiobook' ? 3500 : undefined,
          proxyUrl: proxied ? audibleCoverProxy : undefined
        }));
        if (cover) return cover;
      }
      if (thumbnail && entry.manual && !entry.signal.aborted) {
        const isbn = await verifiedPosterIsbn(descriptor, { signal: entry.signal, lookupImpl, fetchImpl: options.fetchImpl });
        if (isbn) {
          const cover = await tryWriter(thumbnailKey(key), outputPath => writeRemoteCover(
            'https://books.google.com/books/content?vid=ISBN' + isbn + '&printsec=frontcover&img=1&zoom=1',
            outputPath, { signal: entry.signal, timeoutMs: 2500, isbnThumbnail: true }));
          if (cover) return cover;
        }
      }
    }
    if (descriptor.gutenbergId) {
      const cover = await tryWriter(key, outputPath => fetchCoverFromGutenbergId?.(descriptor.gutenbergId, outputPath));
      if (cover) return cover;
    }
    if (descriptor.iaIdentifier) {
      const cover = await tryWriter(key, outputPath => writeRemoteCover(
        `https://archive.org/services/img/${encodeURIComponent(descriptor.iaIdentifier)}`,
        outputPath
      ));
      if (cover) return cover;
    }
    if (!preferCatalog) {
      const cover = await tryKnownCatalogIdentity();
      if (cover) return cover;
    }

    const openLibraryCover = await tryOpenLibraryIdentity(key, entry, thumbnail);
    if (openLibraryCover || entry.signal?.aborted) return openLibraryCover;
    if (descriptor.source === 'zlibrary' && descriptor.sourceCoverUrl) {
      const cover = await tryWriter(key, outputPath => writeRemoteCover(descriptor.sourceCoverUrl, outputPath));
      if (cover) return cover;
    }
    const googleCover = await tryWriter(key, outputPath => fetchCoverFromGoogleBooks?.(
      descriptor.title,
      descriptor.author,
      outputPath,
      descriptor.source === 'audiobook' ? { audiobook: true, language: descriptor.language, signal: entry.signal } : undefined
    ));
    if (googleCover) return googleCover;

    if (thumbnail && descriptor.manualAudible && !entry.signal.aborted) {
      const jacket = await audibleJacket(descriptor, entry.signal);
      if (jacket) return tryWriter(key, outputPath => writeRemoteCover(jacket.image, outputPath,
        { proxyUrl: jacket.proxyUrl, signal: entry.signal, timeoutMs: 3000 }));
    }

    // Anna edition pages can expose Calibre-style generated title cards. They
    // remain useful when no real cover exists, but must be the final Anna
    // fallback after high-confidence catalog sources have been exhausted.
    if (descriptor.source === 'annas' && descriptor.sourcePageUrl) {
      const pageCover = await tryWriter(key, outputPath =>
        fetchCoverFromAnnasPage?.(descriptor.sourcePageUrl, outputPath));
      if (pageCover) return pageCover;
    }
    return null;
  }

  function register(result, { signal, ttlMs = descriptorTtlMs, byAuthor = false, jacketBatch, manual = false, listingJacket } = {}) {
    const descriptor = descriptorFor(result);
    if (!descriptor.title && !descriptor.hash) return null;
    // Include permission in the cache key. An automatic book-open lookup
    // cannot inherit it from a simultaneous manual search or a saved result.
    if (audibleJacket && descriptor.source === 'audiobook' && manual && signal) {
      descriptor.manualAudible = true;
      // A later streamed batch may add or invalidate a duplicate. Keep
      // its proof out of the cache key used by the earlier snapshot.
      if (listingJacket) descriptor.listingJacket = listingJacket;
    }
    const key = descriptorKey(descriptor);
    const fingerprint = JSON.stringify(descriptor);
    const previous = registry.get(key);
    registry.set(key, { descriptor, fingerprint, signal, expiresAt: Date.now() + ttlMs,
      jacketBatch: signal && jacketBatch,
      manual: Boolean(signal && manual && descriptor.source === 'audiobook'),
      byAuthor: Boolean(signal && byAuthor && descriptor.source === 'audiobook'),
      jacket: previous?.signal === signal ? previous?.jacket : undefined });
    if (previous && previous.fingerprint !== fingerprint) negative.delete(key);

    trimRegistry();
    // A descriptor tied to a connection lives only in memory. Add-on
    // posters can carry private URL components. Only cache the image.
    if (!signal) persistRegistry();
    return { key, url: `/api/search-cover/${key}` };
  }

  async function legacyThumbnail(key, inspectVisual = false) {
    return await validCachedCover(thumbnailKey(key, 2), { inspectVisual }) ||
      validCachedCover(thumbnailKey(key, 1), { inspectVisual });
  }

  async function cachedThumbnail(key) {
    if (!/^[a-f0-9]{32}$/.test(String(key || ''))) return null;
    return await validCachedCover(thumbnailKey(key)) || legacyThumbnail(key);
  }

  async function resolveThumbnail(key, entry) {
    // Inspect each pre-upgrade Open Library preview once. Keep good
    // cached images on disk without another trip to the catalog.
    const legacy = await legacyThumbnail(key, true);
    if (!legacy) return resolveFresh(key, entry, true);
    if (legacy.preferAlternative) {
      const upgraded = await tryOpenLibraryIdentity(key, entry, true).catch(() => null);
      if (upgraded) {
        await fs.unlink(legacy.filePath).catch(() => {});
        return upgraded;
      }
    }
    const filePath = cachePath(thumbnailKey(key));
    try {
      await fs.rename(legacy.filePath, filePath);
      return { ...legacy, filePath };
    } catch { return legacy; }
  }

  async function resolve(key, { retry = false, thumbnail = false } = {}) {
    if (!/^[a-f0-9]{32}$/.test(String(key || ''))) return null;
    const cached = await validCachedCover(key);
    if (cached) return cached;
    await registryReady;

    const entry = registry.get(key);
    if (!entry || entry.signal?.aborted || entry.expiresAt <= Date.now()) {
      registry.delete(key);
      return null;
    }
    const resolvedKey = stableCoverKey(entry.descriptor) || key;
    const sharedCached = resolvedKey === key ? null : await validCachedCover(resolvedKey);
    if (sharedCached) return sharedCached;
    const audio = entry.descriptor.source === 'audiobook';
    if (audio && thumbnail && !inflight.has(resolvedKey)) {
      const preview = await validCachedCover(thumbnailKey(resolvedKey));
      if (preview && !inflight.has(resolvedKey)) return preview;
    }
    if (!retry && (negative.get(resolvedKey) || 0) > Date.now()) return null;
    if (retry) negative.delete(resolvedKey);
    if (inflight.has(resolvedKey)) {
      const result = await inflight.get(resolvedKey);
      if (audio && !thumbnail && result?.filePath === cachePath(thumbnailKey(resolvedKey))) {
        return resolve(key, { retry });
      }
      return result;
    }

    const promise = (audio && thumbnail ? resolveThumbnail(resolvedKey, entry) : resolveFresh(resolvedKey, entry, thumbnail))
      .then(result => {
        if (!result && !entry.signal?.aborted) {
          if (negative.size >= MAX_DESCRIPTOR_REGISTRY_SIZE) negative.delete(negative.keys().next().value);
          negative.set(resolvedKey, Date.now() + (audio ? Math.min(negativeTtlMs, 30_000) : negativeTtlMs));
        }
        return result;
      })
      .finally(() => inflight.delete(resolvedKey));
    inflight.set(resolvedKey, promise);
    return promise;
  }

  async function copyTo(key, outputPath, options = {}) {
    const cover = await resolve(key, options);
    if (!cover) return false;
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const temporaryPath = `${outputPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.part`;
    try {
      await fs.writeFile(temporaryPath, cover.buffer);
      await fs.rename(temporaryPath, outputPath);
      return true;
    } finally {
      await fs.unlink(temporaryPath).catch(() => {});
    }
  }

  async function flush() {
    await registryReady;
    await persistence;
    await Promise.all([...inflight.values()]);
    await persistence;
    if (persistenceError) throw new Error('Unable to persist search-cover descriptor registry');
  }

  return { register, resolve, cachedThumbnail, copyTo, flush };
}

module.exports = {
  createSearchCoverService,
  imageType,
  isSafeRemoteCoverUrl,
  normalizeIsbns
};
