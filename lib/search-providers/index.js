const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { SOURCE_RIGHTS_POLICIES, sourceRightsPolicy } = require('../source-provenance');

// A download's `hash` becomes the book id: cache/<id>.<ext>, the record key
// and sourceHash. The client supplies it, while most providers fetch by other
// fields, so naming one book's id beside another book's download fields used
// to file the second book under the first's id and block that id for every
// user. Each provider below binds the two: md5-addressed sources prove the
// bytes hash to the id, and the others derive the id from the same native
// identifier the download uses.
class BookIdentityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BookIdentityError';
    this.code = 'BOOK_ID_MISMATCH';
    this.statusCode = 400;
  }
}

// A download names its provider in `source`. Only a provider registered here
// can fetch, and only with the fields it fetches by. An unknown, non-string or
// incomplete source used to fall through to Anna's Archive while the book was
// recorded under the requested source, so the operator policy gate and the
// stored provenance named a different provider than the one that served the
// file.
class DownloadSourceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DownloadSourceError';
    this.code = 'INVALID_DOWNLOAD_SOURCE';
    this.statusCode = 400;
  }
}

function present(value) {
  return (typeof value === 'string' && value.trim() !== '') || (typeof value === 'number' && Number.isFinite(value));
}

const DOWNLOAD_FIELDS = Object.freeze({
  annas: result => present(result.hash),
  zlibrary: result => present(result.zlibId),
  gutenberg: result => present(result.gutenbergId) && present(result.downloadUrl),
  internetarchive: result => present(result.downloadUrl) || (present(result.iaIdentifier) && present(result.iaFile)),
  standardebooks: result => present(result.downloadUrl)
});

function hasDownloadFields(providerId, result) {
  const check = DOWNLOAD_FIELDS[providerId] || (candidate => present(candidate.downloadUrl));
  return check(result || {});
}

const MD5_BOOK_ID = /^[a-f0-9]{32}$/i;
// Download URLs have been /ebooks/<id>.epub3.images, /cache/epub/<id>/... and
// gutendex.com/files/<id>/...
const GUTENBERG_URL_ID = /\/(?:ebooks|cache\/epub|files)\/(\d+)(?=[./]|$)/;

async function fileMd5(filePath) {
  const hash = crypto.createHash('md5');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

function gutenbergBookId(result = {}) {
  const id = String(result.gutenbergId || '');
  if (!/^\d+$/.test(id)) return null;
  if (result.downloadUrl) {
    let pathname;
    try {
      pathname = new URL(result.downloadUrl).pathname;
    } catch {
      return null;
    }
    if (pathname.match(GUTENBERG_URL_ID)?.[1] !== id) return null;
  }
  return `pg-${id}`;
}

const ZLIBRARY_LANGUAGE_NAMES = Object.freeze({
  en: 'english',
  de: 'german',
  es: 'spanish',
  fr: 'french',
  it: 'italian',
  pt: 'portuguese',
  ru: 'russian',
  zh: 'chinese',
  ja: 'japanese'
});

function zlibrarySearchLanguages(value) {
  const normalized = String(value || '').trim().toLowerCase().split(/[-_]/, 1)[0];
  if (!normalized || normalized === 'all') return [];
  const language = ZLIBRARY_LANGUAGE_NAMES[normalized] ||
    Object.values(ZLIBRARY_LANGUAGE_NAMES).find(name => name === normalized);
  return language ? [language] : [];
}

function createSearchProviderRegistry(options = {}) {
  const {
    downloadDir = null,
    annas,
    zlibrary,
    gutenberg,
    internetArchive,
    webCatalogs = [],
    opds,
    standardEbooks,
    searchFormats = ['epub'],
    sourceTimeoutMs = 12000,
    sourceTimeoutMsByProvider = {},
    // Once one source has matches, the others get until this long after the
    // search started. A reader with results should not wait for the slowest.
    stragglerTimeoutMs = 6000,
    withTimeout = (promise) => promise
  } = options;

  const providers = [];

  if (annas) {
    providers.push({
      id: 'annas',
      label: "Anna's Archive",
      configured: () => true,
      async search(query) {
        const results = await annas.search(query);
        return results.map(result => ({ ...result, source: 'annas' }));
      },
      bookId: result => (MD5_BOOK_ID.test(String(result?.hash || '')) ? result.hash : null),
      async download(result, destPath) {
        await annas.download(result.hash, destPath);
      },
      // Anna's and LibGen address a file by the md5 of its bytes.
      async verifyDownload(result, destPath) {
        const actual = await fileMd5(destPath);
        if (actual !== String(result.hash).toLowerCase()) {
          throw new BookIdentityError("Anna's Archive download does not match the requested book");
        }
      }
    });
  }

  if (zlibrary) {
    const filters = context => ({
      limit: 20,
      extensions: searchFormats,
      languages: zlibrarySearchLanguages(context.language)
    });
    providers.push({
      id: 'zlibrary',
      label: 'Z-Library',
      // Some mirrors permit guest searches. Report login requirements on refusal.
      configured: () => true,
      async status() {
        return zlibrary.getStatus();
      },
      async search(query, context = {}) {
        return zlibrary.search(query, { ...filters(context), signal: context.signal });
      },
      async cachedSearch(query, context = {}) {
        return zlibrary.getCachedSearch?.(query, filters(context));
      },
      async download(result, destPath) {
        await zlibrary.download(result, destPath);
      }
    });
  }

  if (gutenberg) {
    providers.push({
      id: 'gutenberg',
      label: 'Project Gutenberg',
      configured: () => gutenberg.isEnabled(),
      async search(query, context = {}) {
        if (!gutenberg.isEnabled()) return [];
        return gutenberg.search(query, { language: context.language });
      },
      bookId: gutenbergBookId,
      async download(result, destPath) {
        await gutenberg.downloadBook(result.gutenbergId, result.downloadUrl, destPath);
      }
    });
  }

  if (internetArchive) {
    providers.push({
      id: 'internetarchive',
      label: 'Internet Archive',
      configured: () => true,
      async search(query, context = {}) {
        return internetArchive.search(query, context);
      },
      ...(internetArchive.bookId ? { bookId: result => internetArchive.bookId(result) } : {}),
      async download(result, destPath) {
        await internetArchive.download(result, destPath);
      }
    });
  }

  for (const catalog of webCatalogs) {
    providers.push({
      ...catalog,
      explicitSelection: true,
      configured: () => true,
      async download(result, destPath) {
        try {
          await catalog.download(result, destPath);
        } catch {
          // Remote errors can contain temporary file URLs or form data.
          const error = new Error(catalog.label + ' could not supply this file.');
          error.code = 'CATALOG_DOWNLOAD_UNAVAILABLE';
          throw error;
        }
      },
      ...(catalog.id === 'welib' ? {
        async verifyDownload(result, destPath) {
          if ('welib-' + await fileMd5(destPath) !== result.hash) {
            throw new BookIdentityError('WeLib download does not match the requested book');
          }
        }
      } : {})
    });
  }

  if (standardEbooks) {
    providers.push({
      id: 'standardebooks',
      label: 'Standard Ebooks',
      configured: () => standardEbooks.configured(),
      async search(query, context = {}) {
        if (!standardEbooks.configured()) return [];
        return standardEbooks.search(query, context);
      },
      async download(result, destPath) {
        await standardEbooks.download(result, destPath);
      }
    });
  }

  if (opds) {
    providers.push({
      id: opds.id || 'opds',
      label: opds.label || 'OPDS',
      configured: () => opds.configured(),
      async search(query, context = {}) {
        if (!opds.configured()) return [];
        return opds.search(query, context);
      },
      async download(result, destPath) {
        await opds.download(result, destPath);
      }
    });
  }

  const byId = new Map(providers.map(provider => [provider.id, provider]));

  function providerConfigured(provider) {
    try {
      return provider.configured ? Boolean(provider.configured()) : true;
    } catch {
      return false;
    }
  }

  function describe() {
    return providers.map(provider => ({
      id: provider.id,
      label: provider.label,
      configured: providerConfigured(provider),
      ...sourceRightsPolicy(provider.id)
    }));
  }

  function sourceError(provider, error) {
    if (error?.code === 'SEARCH_TIMEOUT') return { error: 'Search timed out.', errorCode: error.code };
    if (webCatalogs.some(catalog => catalog.id === provider.id)) {
      return error?.code === 'CATALOG_VERIFICATION_REQUIRED'
        ? { error: provider.label + ' requires verification on its site.', errorCode: error.code }
        : { error: provider.label + ' search is unavailable right now.', errorCode: 'CATALOG_UNAVAILABLE' };
    }
    if (provider.id !== 'zlibrary') {
      const publicErrors = {
        annas: {
          error: "Anna's Archive search is unavailable right now.",
          errorCode: 'ANNAS_SEARCH_UNAVAILABLE'
        },
        gutenberg: {
          error: 'Project Gutenberg search is unavailable right now.',
          errorCode: 'GUTENBERG_SEARCH_UNAVAILABLE'
        },
        internetarchive: {
          error: 'Internet Archive search is unavailable right now.',
          errorCode: 'INTERNET_ARCHIVE_SEARCH_UNAVAILABLE'
        },
        standardebooks: {
          error: 'Standard Ebooks search is unavailable right now. If this persists, the OPDS feed credentials may be missing or expired.',
          errorCode: 'STANDARD_EBOOKS_SEARCH_UNAVAILABLE'
        }
      };
      return publicErrors[provider.id] || {
        error: 'Search provider is unavailable right now.',
        errorCode: 'SEARCH_PROVIDER_UNAVAILABLE'
      };
    }

    const publicMessages = {
      ZLIB_AUTH_EXPIRED: 'Reconnect required',
      ZLIB_SEARCH_LOGIN_REQUIRED: 'Connect Z-Library in Settings to search this catalog.',
      ZLIB_SEARCH_DEGRADED: 'Z-Library search is temporarily unavailable. Try another source.',
      ZLIB_TIMEOUT: 'Z-Library timed out. Try again shortly.',
      ZLIB_UNAVAILABLE: 'Z-Library is temporarily unavailable.',
      ZLIB_RATE_LIMITED: 'Z-Library is rate limited. Try again shortly.',
      ZLIB_PROTOCOL: 'Z-Library returned an unexpected response.'
    };
    return {
      error: error.publicMessage || publicMessages[error.code] || 'Z-Library search is unavailable right now.',
      ...(error.code ? { errorCode: error.code } : {})
    };
  }

  function describeResult(provider, result) {
    const source = result?.source || provider.id;
    return {
      ...result,
      source,
      sourceRightsStatus: sourceRightsPolicy(source).rightsStatus
    };
  }

  async function searchAll(query, context = {}) {
    const selectedSources = Array.isArray(context.sources)
      ? new Set(context.sources)
      : null;
    const activeProviders = selectedSources
      ? providers.filter(provider => selectedSources.has(provider.id))
      : providers.filter(provider => !provider.explicitSelection);
    const startedAt = Date.now();
    const timedOut = Symbol('timeout');
    let stragglerTimer = null;
    let stopStragglers;
    const stragglersStopped = new Promise(resolve => { stopStragglers = () => resolve(timedOut); });
    const searches = activeProviders.map(async provider => {
      if (!providerConfigured(provider)) {
        return { provider, results: [], error: null };
      }
      // A deadline is a failed search, never evidence of zero matches.
      // Read the cache only on failure so a live search need not wait on disk.
      const controller = new AbortController();
      const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
      try {
        const providerTimeout = Number(sourceTimeoutMsByProvider[provider.id]);
        const timeout = Number.isFinite(providerTimeout) && providerTimeout > 0
          ? providerTimeout
          : provider.id === 'gutenberg'
            ? Math.min(sourceTimeoutMs, 8000)
            : sourceTimeoutMs;
        const results = await Promise.race([
          withTimeout(
            provider.search(query, { ...context, signal }),
            timeout,
            timedOut,
            `${provider.label} search`
          ),
          stragglersStopped
        ]);
        if (results === timedOut) {
          controller.abort();
          throw Object.assign(new Error('Search timed out'), { code: 'SEARCH_TIMEOUT' });
        }
        return { provider, results: results.map(result => describeResult(provider, result)), error: null };
      } catch (error) {
        const allowCache = !context.signal?.aborted &&
          !['ZLIB_AUTH_EXPIRED', 'ZLIB_SEARCH_LOGIN_REQUIRED'].includes(error?.code);
        const cached = allowCache && await provider.cachedSearch?.(query, context).catch(() => []);
        if (Array.isArray(cached) && cached.length) {
          return { provider, results: cached.map(result => describeResult(provider, result)), cached: true,
            ...(provider.id === 'zlibrary' ? { error } : {}) };
        }
        return { provider, results: [], error: error || new Error('Search failed') };
      }
    });

    const settled = await Promise.all(searches.map(async search => {
      const entry = await search;
      if (entry.results.length) {
        stragglerTimer ??= setTimeout(stopStragglers, Math.max(0, startedAt + stragglerTimeoutMs - Date.now()));
      }
      if (entry.results.length && context.onSource && !context.signal?.aborted) {
        await context.onSource(query, searchResponse([entry]));
      }
      return entry;
    })).finally(() => clearTimeout(stragglerTimer));
    return searchResponse(settled);
  }

  function searchResponse(settled) {
    return {
      resultsByProvider: Object.fromEntries(settled.map(entry => [entry.provider.id, entry.results])),
      sourceStatus: Object.fromEntries(settled.map(entry => [entry.provider.id, {
        id: entry.provider.id,
        label: entry.provider.label,
        configured: providerConfigured(entry.provider),
        ...sourceRightsPolicy(entry.provider.id),
        ok: !entry.error,
        ...(entry.cached ? { cached: true } : {}),
        count: entry.results.length,
        ...(entry.error ? sourceError(entry.provider, entry.error) : {})
      }])),
      results: settled.flatMap(entry => entry.results)
    };
  }

  // A refused download is removed only when its path resolves inside the
  // configured download directory; anything else is left to the caller.
  async function discardDownload(destPath) {
    if (!downloadDir) return;
    const root = path.resolve(downloadDir) + path.sep;
    const resolved = path.resolve(String(destPath || ''));
    if (!resolved.startsWith(root)) return;
    await fs.promises.rm(resolved, { force: true }).catch(() => {});
  }

  // A missing source cannot safely select a provider for a historical hash.
  function resolveDownloadSource(selection = {}) {
    const source = selection?.source;
    if (typeof source !== 'string' || !byId.has(source)) {
      throw new DownloadSourceError('Unsupported download source');
    }
    const catalog = webCatalogs.find(entry => entry.id === source);
    if (catalog) {
      if (!selection.hash || catalog.bookId(selection) !== selection.hash) {
        throw new DownloadSourceError(catalog.label + ' selection does not match its book identifier');
      }
    } else if (!hasDownloadFields(source, selection)) {
      throw new DownloadSourceError(`${byId.get(source).label} download is missing its required fields`);
    }
    return source;
  }

  async function download(result, destPath) {
    const source = resolveDownloadSource(result);
    const provider = byId.get(source);
    // Z-Library requests the file by (zlibId, hash), so its id is bound by the
    // request itself; OPDS providers check the id against their feed.
    if (result.hash !== undefined && provider.bookId && provider.bookId(result) !== result.hash) {
      throw new BookIdentityError(`${provider.label} result does not match its book identifier`);
    }
    await provider.download(result, destPath);
    if (provider.verifyDownload) {
      try {
        await provider.verifyDownload(result, destPath);
      } catch (error) {
        await discardDownload(destPath);
        throw error;
      }
    }
  }

  return {
    providers: () => providers.slice(),
    describe,
    get: id => byId.get(id),
    searchAll,
    resolveDownloadSource,
    download
  };
}

module.exports = { createSearchProviderRegistry, BookIdentityError, DownloadSourceError, SOURCE_RIGHTS_POLICIES, sourceRightsPolicy };
