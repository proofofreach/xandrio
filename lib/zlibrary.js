/**
 * Bounded Z-Library client. The only persisted credential is a remix
 * session token; passwords deliberately never leave connect().
 */
const fs = require('fs').promises;
const { setTimeout: delay } = require('node:timers/promises');
const fsSync = require('fs');
const dns = require('dns').promises;
const net = require('net');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { createZLibrarySearch } = require('./zlibrary-search');
const { parseSearchPage } = require('./zlibrary-web');
const { isSafeBookId } = require('./request-guards');
const { requestRemote, readBoundedBuffer } = require('./remote-fetch');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const AUTH_FILE = path.join(DATA_DIR, 'zlibrary-auth.json');
const DEFAULT_BASE_URL = 'https://go-to-library.sk';
const BUILT_IN_BASE_URLS = Object.freeze([
  'https://go-to-library.sk',
  'https://z-library.sk',
  'https://z-lib.sk',
  'https://z-lib.fm',
  'https://z-lib.gd'
]);
const USER_AGENT = 'Xandrio/1.1';
// Upper bound on the provider-supplied `/eapi/info/domains` list that search()
// falls back to; that list has no length limit from Z-Library's side.
const DISCOVERED_DOMAIN_LIMIT = 5;
// How long getStatus() may serve a cached result instead of a fresh upstream
// round-trip. Short enough that operator-facing status stays accurate, long
// enough to collapse UI polling and duplicate download-preflight calls.
const STATUS_CACHE_TTL_MS = 5000;

let authFileMutex = Promise.resolve();

function serializeAuthFileOperation(operation) {
  const result = authFileMutex.then(operation, operation);
  authFileMutex = result.catch(() => {});
  return result;
}

const PUBLIC_MESSAGES = {
  ZLIB_SEARCH_DEGRADED: 'Z-Library search returned an empty list even for a known title. Try another source or retry later.',
  ZLIB_SEARCH_LOGIN_REQUIRED: 'Connect Z-Library in Settings to search this catalog.',
  ZLIB_NOT_CONFIGURED: 'Connect Z-Library before downloading.',
  ZLIB_AUTH_INVALID: 'The Z-Library credentials were rejected.',
  ZLIB_AUTH_EXPIRED: 'Your Z-Library session expired. Reconnect to continue.',
  ZLIB_TIMEOUT: 'Z-Library did not respond in time.',
  ZLIB_UNAVAILABLE: 'Z-Library is temporarily unavailable.',
  ZLIB_RATE_LIMITED: 'Z-Library is rate limited. Try again shortly.',
  ZLIB_DAILY_LIMIT: 'Your Z-Library daily download limit has been reached.',
  ZLIB_PROTOCOL: 'Z-Library returned an unexpected response.',
  ZLIB_DOWNLOAD_INVALID: 'Z-Library returned an invalid download.'
};

class ZLibraryError extends Error {
  constructor(code, options = {}) {
    super(options.message || PUBLIC_MESSAGES[code] || 'Z-Library request failed.');
    this.name = 'ZLibraryError';
    this.code = code;
    this.statusCode = options.statusCode || statusForCode(code);
    this.publicMessage = options.publicMessage || PUBLIC_MESSAGES[code] || this.message;
    if (options.details) this.details = options.details;
    if (options.retryable !== undefined) this.retryable = options.retryable === true;
    // Distinct from `retryable`: the same host must not be hammered again, but a
    // *different* mirror is exactly the right next move.
    if (options.mirrorBlocked !== undefined) this.mirrorBlocked = options.mirrorBlocked === true;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.cause) {
      Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false });
    }
  }
}

function statusForCode(code) {
  return ({ ZLIB_SEARCH_LOGIN_REQUIRED: 409, ZLIB_NOT_CONFIGURED: 409, ZLIB_AUTH_INVALID: 401, ZLIB_AUTH_EXPIRED: 401,
    ZLIB_TIMEOUT: 504, ZLIB_UNAVAILABLE: 503, ZLIB_SEARCH_DEGRADED: 503, ZLIB_RATE_LIMITED: 429,
    ZLIB_DAILY_LIMIT: 429, ZLIB_PROTOCOL: 502, ZLIB_DOWNLOAD_INVALID: 502 })[code] || 502;
}

function createZLibraryClient(options = {}) {
  const fetchImpl = options.fetchImpl;
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const lookupImpl = options.lookupImpl || dns.lookup;
  if (typeof lookupImpl !== 'function') throw new TypeError('lookupImpl must be a function');
  const authFile = options.authFile || AUTH_FILE;
  const configuredBaseUrl = options.baseUrl || process.env.ZLIBRARY_BASE_URL || DEFAULT_BASE_URL;
  // A caller that passes fallbackBaseUrls has explicitly named the hosts it
  // trusts. The built-in list is only a convenience default for anonymous
  // search, so it is kept separate from the credentialed trust decision.
  const fallbackBaseUrlsExplicitlyConfigured = options.fallbackBaseUrls !== undefined;
  const configuredFallbackBaseUrls = !fallbackBaseUrlsExplicitlyConfigured
    ? BUILT_IN_BASE_URLS
    : Array.isArray(options.fallbackBaseUrls) ? options.fallbackBaseUrls : [];
  const requestTimeoutMs = positiveInt(options.requestTimeoutMs || process.env.ZLIBRARY_REQUEST_TIMEOUT_MS, 12000);
  const downloadTimeoutMs = positiveInt(options.downloadTimeoutMs || process.env.ZLIBRARY_DOWNLOAD_TIMEOUT_MS, 60000);
  const maxDownloadBytes = positiveInt(options.maxDownloadBytes || process.env.ZLIBRARY_MAX_DOWNLOAD_BYTES, 100 * 1024 * 1024);
  const maxJsonBytes = positiveInt(options.maxJsonBytes || process.env.ZLIBRARY_MAX_JSON_BYTES, 2 * 1024 * 1024);
  const now = options.now || (() => new Date());
  const sleep = options.sleep || ((ms, signal) => delay(ms, undefined, { signal }));
  const timestamp = () => {
    const value = now();
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
  };
  let session = null;
  let disconnected = false;
  let searches;
  function resetSearches() {
    searches?.clear();
    searches = undefined;
  }
  let cachedStatus = null;
  let cachedStatusAt = 0;
  function clearSessionCache() {
    resetSearches();
    cachedStatus = null;
    cachedStatusAt = 0;
  }
  let authEpoch = 0;
  const nowMs = () => { const value = now(); return value instanceof Date ? value.getTime() : new Date(value).getTime(); };

  function authIsCurrent(epoch) {
    return epoch === authEpoch;
  }

  function hasStoredSession() {
    if (disconnected) return false;
    if (usableSession(session)) return true;
    try {
      const stored = JSON.parse(fsSync.readFileSync(authFile, 'utf8'));
      return usableSession(stored) && (!stored.baseUrl || isTrustedAuthenticatedBaseUrl(stored.baseUrl));
    } catch { return false; }
  }

  async function loadSession(epoch = authEpoch) {
    if (disconnected) return null;
    if (usableSession(session)) return session;
    let stored;
    try { stored = JSON.parse(await fs.readFile(authFile, 'utf8')); } catch { return null; }
    if (!authIsCurrent(epoch) || !usableSession(stored)) return null;
    // A base URL change requires a new login. Rewriting an old token's
    // issuer here would send it to a domain that never issued it.
    if (stored.baseUrl && !isTrustedAuthenticatedBaseUrl(stored.baseUrl)) return null;
    const normalized = normalizeSession(stored, configuredBaseUrl, timestamp);
    // Migration is intentionally performed before a remote request so a legacy
    // password is scrubbed even when its old token is already expired.
    if (stored.version !== 2 || stored.email || stored.password || stored.loginAt || stored.baseUrl !== normalized.baseUrl) {
      const persisted = await persistSession(normalized, epoch);
      return persisted || null;
    }
    if (!authIsCurrent(epoch)) return null;
    session = normalized;
    return session;
  }

  async function persistSession(value, epoch = authEpoch) {
    if (!authIsCurrent(epoch)) return null;
    const selectedBaseUrl = safeBaseUrl(value.baseUrl || configuredBaseUrl);
    if (!isTrustedAuthenticatedBaseUrl(selectedBaseUrl)) throw new ZLibraryError('ZLIB_UNAVAILABLE');
    const clean = { version: 2, userId: String(value.userId), userKey: String(value.userKey),
      baseUrl: selectedBaseUrl, verifiedAt: value.verifiedAt || timestamp() };
    return serializeAuthFileOperation(async () => {
      if (!authIsCurrent(epoch)) return null;
      await fs.mkdir(path.dirname(authFile), { recursive: true });
      if (!authIsCurrent(epoch)) return null;
      const temporary = `${authFile}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify(clean, null, 2), { mode: 0o600 });
        if (!authIsCurrent(epoch)) return null;
        await fs.chmod(temporary, 0o600);
        if (!authIsCurrent(epoch)) return null;
        await fs.rename(temporary, authFile);
      } finally { await fs.unlink(temporary).catch(() => {}); }
      if (!authIsCurrent(epoch)) return null;
      resetSearches();
      disconnected = false;
      session = clean;
      return clean;
    });
  }

  async function connect({ email, password } = {}) {
    const epoch = ++authEpoch;
    if (!email || !password) throw new ZLibraryError('ZLIB_AUTH_INVALID');
    const baseUrl = safeBaseUrl(configuredBaseUrl);
    let response;
    try {
      response = await jsonRequest('/eapi/user/login', {
        baseUrl, auth: false, retry: false,
        params: { email, password, site_mode: 'books' }
      });
    } catch (error) {
      if (!authIsCurrent(epoch)) return disconnectedStatus();
      if (error.code === 'ZLIB_AUTH_EXPIRED') throw new ZLibraryError('ZLIB_AUTH_INVALID', { cause: error });
      throw error;
    }
    if (!authIsCurrent(epoch)) return disconnectedStatus();
    const token = parseLogin(response.body, response.headers);
    if (!token) throw new ZLibraryError('ZLIB_AUTH_INVALID');
    const candidate = { ...token, baseUrl, verifiedAt: timestamp() };
    let profile;
    try {
      profile = await fetchProfile(candidate); // validate before persistence
    } catch (error) {
      if (!authIsCurrent(epoch)) return disconnectedStatus();
      throw error;
    }
    if (!authIsCurrent(epoch)) return disconnectedStatus();
    const persisted = await persistSession(candidate, epoch);
    if (!persisted || !authIsCurrent(epoch)) return disconnectedStatus();
    const status = statusFromProfile(profile, timestamp);
    if (!authIsCurrent(epoch)) return disconnectedStatus();
    cachedStatus = status;
    cachedStatusAt = nowMs();
    return cachedStatus;
  }

  async function disconnect() {
    const epoch = ++authEpoch;
    clearSessionCache();
    disconnected = true;
    session = null;
    return serializeAuthFileOperation(async () => {
      if (!authIsCurrent(epoch)) return disconnectedStatus();
      await fs.unlink(authFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
      return disconnectedStatus();
    });
  }

  async function getStatus() {
    const epoch = authEpoch;
    const auth = await loadSession(epoch);
    if (!authIsCurrent(epoch) || !auth) return disconnectedStatus();
    if (cachedStatus && nowMs() - cachedStatusAt < STATUS_CACHE_TTL_MS) return cachedStatus;
    try {
      const validated = await fetchProfileForAuth(auth, epoch);
      if (!authIsCurrent(epoch) || !validated) return disconnectedStatus();
      const profile = validated.profile;
      const status = statusFromProfile(profile, timestamp);
      if (!authIsCurrent(epoch)) return disconnectedStatus();
      cachedStatus = status;
      cachedStatusAt = nowMs();
      session = { ...validated.auth, verifiedAt: status.lastVerifiedAt };
      return status;
    } catch (error) {
      if (!authIsCurrent(epoch)) return disconnectedStatus();
      if (error.code === 'ZLIB_AUTH_EXPIRED') {
        clearSessionCache();
        return failedStatus('auth-expired', error, true);
      }
      return failedStatus('unavailable', normalizeError(error), true);
    }
  }

  async function searchSession() {
    if (searches) return searches;
    const epoch = authEpoch;
    const auth = await loadSession(epoch);
    if (!authIsCurrent(epoch)) throw new ZLibraryError('ZLIB_AUTH_EXPIRED');
    const origins = trustedFallbackBaseUrls();
    // The EAPI can require a signed-in search. Only the saved origin gets
    // that session, including after a fallback has become the fastest host.
    searches ||= createZLibrarySearch({
      origins: auth ? [...new Set([auth.baseUrl, ...origins])] : origins,
      connected: Boolean(auth),
      searchAt: (origin, params, request) => searchAtBaseUrl(origin, params, {
        ...request, auth: origin === auth?.baseUrl ? auth : false
      }),
      searchWeb: auth && ((params, signal) => searchWeb(auth, params, signal)),
      discover: discoverDomains, nowMs, ZLibraryError,
      timeoutMs: positiveInt(options.searchTimeoutMs, 8000)
    });
    return searches;
  }

  function searchParams(query, opts) {
    if (typeof query !== 'string' || !query.trim()) throw new ZLibraryError('ZLIB_PROTOCOL', { publicMessage: 'Enter a search query.' });
    const limit = clampLimit(opts.limit);
    const params = { message: query.trim(), limit: String(limit) };
    addList(params, 'extensions[]', opts.extensions || ['epub']);
    addList(params, 'languages[]', opts.languages || []);
    return params;
  }

  async function search(query, opts = {}) {
    const params = searchParams(query, opts);
    const pool = await searchSession();
    if (pool !== searches) throw new ZLibraryError('ZLIB_AUTH_EXPIRED');
    try {
      return await pool.search(params, opts.signal);
    } catch (error) {
      if (pool === searches && error.code === 'ZLIB_AUTH_EXPIRED') clearSessionCache();
      throw error;
    }
  }

  async function getCachedSearch(query, opts = {}) {
    return searches?.cached(searchParams(query, opts)) || [];
  }

  async function searchAtBaseUrl(baseUrl, params, { signal, retry, auth }) {
    const response = await jsonRequest('/eapi/book/search', { auth, baseUrl, params, retry, signal });
    const body = response.body;
    const books = body?.books || body?.data?.books || body?.response?.books;
    if (!Array.isArray(books)) throw new ZLibraryError('ZLIB_PROTOCOL');
    const valid = books.filter(book => typeof book?.title === 'string' && book.title.trim() &&
      isSafeBookId(book.hash) && isSafeZlibId(String(book.id ?? '')));
    if (books.length && !valid.length) throw new ZLibraryError('ZLIB_PROTOCOL');
    return valid.slice(0, Number(params.limit)).map(normalizeBook);
  }

  // General Search uses a form GET followed by a canonical /s/<title>
  // redirect. Stay at the issuer even if a mirror advertises a new host.
  async function searchWeb(auth, params, signal) {
    const origin = auth.baseUrl;
    let url = new URL('/s/', origin);
    url.searchParams.set('q', params.message);
    for (let hop = 0; hop <= 2; hop++) {
      const headers = {
        Accept: 'text/html', 'User-Agent': USER_AGENT,
        Cookie: [remixCookie(auth), wallCookieHeader(origin)].filter(Boolean).join(' ')
      };
      const remote = await secureRequest(url.href, { headers, signal, redirectAsResponse: true },
        requestTimeoutMs, 'ZLIB_UNAVAILABLE');
      try {
        const { response } = remote;
        if (response.status === 429) throw responseError({}, 429);
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location');
          const next = location && new URL(location, url);
          if (!next || next.origin !== origin || next.username || next.password ||
              !next.pathname.startsWith('/s/')) throw new ZLibraryError('ZLIB_UNAVAILABLE');
          rememberWallCookies(origin, response);
          url = next;
          continue;
        }
        if (response.status !== 200 || !/^text\/html\b/i.test(response.headers.get('content-type') || '')) {
          throw new ZLibraryError('ZLIB_UNAVAILABLE');
        }
        const html = await readBoundedBuffer(response, maxJsonBytes);
        signal.throwIfAborted();
        return parseSearchPage(html.toString('utf8'), origin, params).map(normalizeBook);
      } finally {
        remote.close();
      }
    }
    throw new ZLibraryError('ZLIB_UNAVAILABLE');
  }

  async function download(result, destinationPath) {
    const epoch = authEpoch;
    const auth = await loadSession(epoch);
    if (!authIsCurrent(epoch) || !auth) throw new ZLibraryError('ZLIB_NOT_CONFIGURED');
    if (!result || !isSafeZlibId(result.zlibId) || !result.hash || !destinationPath) throw new ZLibraryError('ZLIB_PROTOCOL');
    const validated = await fetchProfileForAuth(auth, epoch);
    if (!authIsCurrent(epoch) || !validated) throw new ZLibraryError('ZLIB_NOT_CONFIGURED');
    const profile = validated.profile;
    const activeAuth = validated.auth;
    if (profile.downloadsToday >= profile.dailyLimit) {
      throw new ZLibraryError('ZLIB_DAILY_LIMIT', { details: { downloadsToday: profile.downloadsToday, dailyLimit: profile.dailyLimit } });
    }
    const ticket = await jsonRequest(`/eapi/book/${encodeURIComponent(result.zlibId)}/${encodeURIComponent(result.hash)}/file`, {
      auth: activeAuth, method: 'GET', retry: false
    });
    if (!authIsCurrent(epoch)) throw new ZLibraryError('ZLIB_NOT_CONFIGURED');
    const downloadUrl = ticket.body?.file?.downloadLink || ticket.body?.file?.download_link || ticket.body?.downloadLink;
    if (!downloadUrl) throw new ZLibraryError('ZLIB_DOWNLOAD_INVALID');
    return streamDownload(downloadUrl, destinationPath, activeAuth);
  }

  async function fetchProfileForAuth(auth, epoch = authEpoch) {
    // A session token is scoped to the origin that issued it. Automatic
    // credential failover turns transient availability into cross-origin
    // disclosure, even when every alternate is on a static trusted list.
    // Anonymous search may still discover and rotate public mirrors.
    const profile = await fetchProfile(auth);
    return authIsCurrent(epoch) ? { profile, auth } : null;
  }

  function trustedFallbackBaseUrls() {
    const urls = [];
    const seen = new Set();
    for (const value of [configuredBaseUrl, ...configuredFallbackBaseUrls]) {
      try {
        const baseUrl = safeBaseUrl(value);
        if (!seen.has(baseUrl)) {
          seen.add(baseUrl);
          urls.push(baseUrl);
        }
      } catch { /* Ignore unsafe configured fallback entries. */ }
    }
    return urls;
  }

  function trustedAuthenticatedBaseUrls() {
    // Unlike the anonymous search fallback, credentialed requests must never be
    // sprayed across the hard-coded mirror list: those hostnames lapse and get
    // re-registered, and whoever holds one next would receive the session
    // token. Only hosts the operator named explicitly are trusted with it.
    const candidates = [configuredBaseUrl];
    if (fallbackBaseUrlsExplicitlyConfigured) candidates.push(...configuredFallbackBaseUrls);
    const urls = [];
    const seen = new Set();
    for (const value of candidates) {
      try {
        const baseUrl = safeBaseUrl(value);
        if (seen.has(baseUrl)) continue;
        seen.add(baseUrl);
        urls.push(baseUrl);
      } catch { /* Ignore unsafe configured entries. */ }
    }
    return urls;
  }

  function isTrustedAuthenticatedBaseUrl(value) {
    let baseUrl;
    try { baseUrl = safeBaseUrl(value); } catch { return false; }
    return trustedAuthenticatedBaseUrls().includes(baseUrl);
  }

  async function discoverDomains(preferredBaseUrl, signal) {
    const candidates = [];
    const seen = new Set();
    const seeds = [...new Set([preferredBaseUrl, configuredBaseUrl].filter(Boolean))];
    for (const seed of seeds) {
      signal.throwIfAborted();
      try {
        const response = await jsonRequest('/eapi/info/domains', {
          auth: false,
          baseUrl: seed,
          method: 'GET',
          signal: AbortSignal.any([signal, AbortSignal.timeout(1500)])
        });
        if (!Array.isArray(response.body?.domains)) continue;
        for (const entry of response.body.domains) {
          if (entry && typeof entry === 'object' && (entry.contentAvailable === false || entry.isRedirector === true)) continue;
          const value = typeof entry === 'string' ? entry : entry?.domain;
          if (typeof value !== 'string' || !value.trim()) continue;
          try {
            const baseUrl = safeBaseUrl(value.includes('://') ? value : `https://${value}`);
            if (!seen.has(baseUrl)) {
              seen.add(baseUrl);
              candidates.push(baseUrl);
            }
          } catch { /* Ignore unsafe upstream candidates. */ }
          if (candidates.length >= DISCOVERED_DOMAIN_LIMIT) break;
        }
        if (candidates.length) return candidates;
      } catch (error) {
        if (error.code === 'ZLIB_RATE_LIMITED') throw error;
      }
    }
    return candidates;
  }

  async function fetchProfile(auth) {
    const response = await jsonRequest('/eapi/user/profile', { auth, method: 'GET', retry: true });
    const user = response.body?.user || response.body?.data?.user || response.body?.response?.user;
    const downloadsToday = numeric(user?.downloads_today ?? user?.downloadsToday);
    const dailyLimit = numeric(user?.downloads_limit ?? user?.downloadsLimit);
    if (!user || downloadsToday === null || dailyLimit === null || downloadsToday < 0 || dailyLimit < 0 || downloadsToday > dailyLimit) {
      throw new ZLibraryError('ZLIB_PROTOCOL');
    }
    return { downloadsToday, dailyLimit };
  }

  async function jsonRequest(endpoint, request = {}) {
    const auth = request.auth === undefined ? await loadSession() : request.auth;
    if (request.auth !== false && !auth) throw new ZLibraryError('ZLIB_NOT_CONFIGURED');
    const baseUrl = safeBaseUrl(request.baseUrl || auth?.baseUrl || configuredBaseUrl);
    const method = request.method || 'POST';
    const parameters = request.params || {};
    const query = formEncode(parameters);
    const url = method === 'GET' && query ? `${baseUrl}${endpoint}?${query}` : `${baseUrl}${endpoint}`;
    const attempts = request.retry && (method === 'GET' || endpoint.endsWith('/search')) ? 2 : 1;
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        request.signal?.throwIfAborted();
        const remote = await requestThroughWall(url, auth, {
          method, signal: request.signal,
          ...(method !== 'GET' && query ? { body: query } : {})
        }, requestTimeoutMs, 'ZLIB_UNAVAILABLE');
        try {
          const response = remote.response;
          if (response.status === 429) {
            const error = responseError({}, 429);
            const wait = shortRetryAfterMs(response);
            if (wait !== null) {
              error.retryable = true;
              error.retryAfterMs = wait;
            }
            throw error;
          }
          const text = (await readBoundedBuffer(response, maxJsonBytes)).toString('utf8');
          // An HTML body where JSON was promised is the edge's wall page, not the
          // API. Retrying this host is pointless, but the other mirrors are not
          // necessarily walled -- and treating this as terminal is what stopped
          // the client from ever reaching a mirror that was still serving.
          if (looksHtml(response, text)) {
            throw new ZLibraryError('ZLIB_UNAVAILABLE',
              { statusCode: response.status, retryable: false, mirrorBlocked: true });
          }
          let body;
          try { body = text ? JSON.parse(text) : {}; } catch { throw new ZLibraryError('ZLIB_PROTOCOL', { statusCode: response.status }); }
          const unsuccessful = body?.success === false || body?.success === 0;
          if (!response.ok || unsuccessful) {
            if (!auth && endpoint.endsWith('/search') && [400, 401, 403].includes(response.status) &&
                /access denied|please login|login required/i.test(body?.error || body?.message || '')) {
              throw new ZLibraryError('ZLIB_SEARCH_LOGIN_REQUIRED');
            }
            if (!auth && !endpoint.endsWith('/login') && [400, 401, 403].includes(response.status)) {
              throw new ZLibraryError('ZLIB_UNAVAILABLE', { statusCode: response.status, mirrorBlocked: true });
            }
            const authenticatedRejection = auth && request.auth !== false && [400, 401, 403].includes(response.status);
            const error = authenticatedRejection
              ? new ZLibraryError('ZLIB_AUTH_EXPIRED', { statusCode: response.status })
              : endpoint.endsWith('/login') && unsuccessful
              ? new ZLibraryError('ZLIB_AUTH_INVALID', { statusCode: response.status })
              : responseError(body, response.status);
            if (endpoint.endsWith('/search')) error.apiResponded = true;
            throw error;
          }
          return { body, headers: response.headers, status: response.status };
        } finally {
          remote.close();
        }
      } catch (error) {
        lastError = normalizeError(error);
        if (attempt + 1 < attempts && retryable(lastError) && !request.signal?.aborted) {
          await sleep(lastError.retryAfterMs ?? 100, request.signal);
          continue;
        }
        throw lastError;
      }
    }
    throw lastError;
  }

  async function openDownloadTempFile(destinationPath) {
    for (;;) {
      const partPath = `${destinationPath}.${process.pid}.${Math.random().toString(16).slice(2)}.part`;
      try {
        return { partPath, handle: await fs.open(partPath, 'wx') };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
  }

  async function streamDownload(initialUrl, destinationPath, auth) {
    const url = safeDownloadUrl(initialUrl);
    const credentialOrigin = new URL(auth.baseUrl).origin;
    const remote = await secureRequest(url, {
      method: 'GET',
      maxRedirects: 3,
      headersForUrl: current => ({
        'User-Agent': USER_AGENT,
        ...(current.origin === credentialOrigin ? { Cookie: remixCookie(auth) } : {})
      })
    }, downloadTimeoutMs, 'ZLIB_DOWNLOAD_INVALID');
    try {
      const response = remote.response;
      if (!response?.ok || !response.body) throw responseError({}, response?.status || 502, 'ZLIB_DOWNLOAD_INVALID');
      const contentLength = numeric(response.headers.get('content-length'));
      if ((contentLength !== null && (contentLength <= 0 || contentLength > maxDownloadBytes)) || isNonFileResponse(response)) {
        throw new ZLibraryError('ZLIB_DOWNLOAD_INVALID');
      }
      await fs.mkdir(path.dirname(destinationPath), { recursive: true });
      const { partPath, handle } = await openDownloadTempFile(destinationPath);
      let bytes = 0;
      let prefix = Buffer.alloc(0);
      const guard = new Transform({ transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (prefix.length < 512) prefix = Buffer.concat([prefix, chunk.subarray(0, 512 - prefix.length)]);
        if (bytes > maxDownloadBytes || looksLikeHtmlBytes(prefix)) callback(new ZLibraryError('ZLIB_DOWNLOAD_INVALID'));
        else callback(null, chunk);
      }});
      try {
        await pipeline(Readable.fromWeb(response.body), guard, handle.createWriteStream());
        if (!bytes) throw new ZLibraryError('ZLIB_DOWNLOAD_INVALID');
        await fs.rename(partPath, destinationPath);
        return destinationPath;
      } catch (error) {
        await fs.unlink(partPath).catch(() => {});
        throw normalizeError(error, 'ZLIB_DOWNLOAD_INVALID');
      }
    } finally {
      remote.close();
    }
  }

  // Z-Library's edge (DiamWall) gates the API with an ordinary cookie handshake:
  // the first request is answered 307 back to the same URL carrying a Set-Cookie,
  // and the retry that returns that cookie is served normally. This client sent
  // no cookie back and followed no hop, so every request died on the 307 and the
  // provider looked permanently unavailable -- on every domain at once, which is
  // what made this read as "search is broken" rather than "one mirror is down".
  //
  // Cookies are held per origin and never travel to another origin, so this adds
  // no new credential exposure: the redirect is only followed when it points at
  // the origin that issued it, and a cross-origin Location is refused outright.
  const wallCookies = new Map();

  function wallCookieHeader(origin) {
    const jar = wallCookies.get(origin);
    return jar && jar.size ? [...jar].map(([name, value]) => `${name}=${value}`).join('; ') : '';
  }

  function rememberWallCookies(origin, response) {
    const entries = response.headers?.getSetCookie?.() ?? [];
    const jar = wallCookies.get(origin) || new Map();
    let learned = false;
    for (const entry of entries) {
      const match = String(entry).match(/^\s*([^=;\s]+)=([^;]*)/);
      if (!match) continue;
      // remix_* are the session credentials, owned by loadSession/parseLogin.
      // The wall jar only ever holds the edge's own gate cookies.
      if (match[1].startsWith('remix_')) continue;
      if (jar.get(match[1]) !== match[2]) learned = true;
      jar.set(match[1], match[2]);
    }
    if (jar.size) wallCookies.set(origin, jar);
    return learned;
  }

  function headersWithWallCookies(auth, origin) {
    const headers = headersFor(auth);
    const wall = wallCookieHeader(origin);
    if (!wall) return headers;
    headers.Cookie = headers.Cookie ? `${headers.Cookie} ${wall}` : wall;
    return headers;
  }

  // One request, plus at most one replay to satisfy a same-origin cookie gate.
  async function requestThroughWall(url, auth, requestOptions, timeoutMs, rejectionCode) {
    const origin = new URL(url).origin;
    let remote = await secureRequest(url,
      { ...requestOptions, redirectAsResponse: true, headers: headersWithWallCookies(auth, origin) },
      timeoutMs, rejectionCode);
    const status = remote.response.status;
    if (status < 300 || status >= 400) return remote;
    const location = remote.response.headers?.get?.('location');
    const learned = rememberWallCookies(origin, remote.response);
    let target;
    try { target = location ? new URL(location, url) : null; } catch { target = null; }
    // Only a same-origin hop that actually handed us a new cookie is worth
    // replaying; anything else is a real redirect this client does not follow.
    // Refusing it must stay indistinguishable from the old behaviour, so a
    // credential-bearing request still fails closed on an off-origin Location.
    if (!learned || !target || target.origin !== origin) {
      remote.close();
      throw new ZLibraryError(rejectionCode || 'ZLIB_UNAVAILABLE',
        { statusCode: status, retryable: true });
    }
    remote.close();
    return secureRequest(target.toString(),
      { ...requestOptions, headers: headersWithWallCookies(auth, origin) }, timeoutMs, rejectionCode);
  }

  async function secureRequest(url, requestOptions, timeoutMs, rejectionCode) {
    try {
      return await requestRemote(url, {
        fetchImpl,
        lookupImpl,
        requestImpl: options.requestImpl,
        proxyUrl: options.proxyUrl || process.env.BOOK_PROXY_URL || undefined,
        timeoutMs,
        signal: requestOptions.signal,
        maxRedirects: requestOptions.maxRedirects ?? 0,
        // The API path follows nothing on its own; requestThroughWall inspects a
        // redirect and decides whether it is the edge's cookie gate.
        redirectAsResponse: requestOptions.redirectAsResponse === true,
        method: requestOptions.method || 'GET',
        body: requestOptions.body,
        headersForUrl: requestOptions.headersForUrl || (() => requestOptions.headers || {})
      });
    } catch (error) {
      throw normalizeError(error, rejectionCode);
    }
  }

  return {
    hasStoredSession, connect, disconnect, getStatus, search, getCachedSearch, download,
    // Compatibility aliases, retained while legacy callers move to the client API.
    isConfigured: hasStoredSession,
    saveCredentials: async (email, password) => { const value = await connect({ email, password }); return { success: true, userId: session.userId, ...value }; },
    getProfile: async () => { const auth = await loadSession(); if (!auth) throw new ZLibraryError('ZLIB_NOT_CONFIGURED'); return fetchProfile(auth); },
    downloadBook: (zlibId, hash, destinationPath) => download({ zlibId, hash }, destinationPath)
  };
}

// Same anchored shape as the local book-id guard elsewhere in the codebase
// (lib/request-guards.js `isSafeBookId`), applied here so `zlibId` cannot
// carry a dot-segment ("..") or separator into the request path this module
// builds by string interpolation.
const SAFE_ZLIB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
function isSafeZlibId(value) { return typeof value === 'string' && SAFE_ZLIB_ID_PATTERN.test(value); }
function usableSession(value) { return !!(value && value.userId && value.userKey); }
function normalizeSession(value, fallback, timestamp = isoNow) { return { version: 2, userId: String(value.userId), userKey: String(value.userKey), baseUrl: safeBaseUrl(value.baseUrl || fallback), verifiedAt: value.verifiedAt || timestamp() }; }
function positiveInt(value, fallback) { const n = Number(value); return Number.isInteger(n) && n > 0 ? n : fallback; }
function numeric(value) { const n = Number(value); return Number.isFinite(n) ? n : null; }
function isoNow() { return new Date().toISOString(); }
function clampLimit(value) { const n = Number(value ?? 20); if (!Number.isInteger(n) || n < 1) throw new ZLibraryError('ZLIB_PROTOCOL', { publicMessage: 'Search limit must be a positive number.' }); return Math.min(n, 100); }
function addList(target, key, values) { for (const value of Array.isArray(values) ? values : []) if (typeof value === 'string' && value.trim()) { if (!target[key]) target[key] = []; target[key].push(value.trim()); } }
function formEncode(params) { const form = new URLSearchParams(); for (const [key, value] of Object.entries(params)) for (const item of Array.isArray(value) ? value : [value]) form.append(key, String(item)); return form.toString(); }
function headersFor(auth) { return { source: 'xandrio', Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT, ...(auth ? { 'remix-userid': auth.userId, 'remix-userkey': auth.userKey, Cookie: remixCookie(auth) } : {}) }; }
function remixCookie(auth) { return `remix_userid=${auth.userId}; remix_userkey=${auth.userKey};`; }
function parseLogin(body, headers) { const response = body?.response || body?.user || body?.data?.user || body?.data || body; let userId = response?.user_id || response?.userId || response?.id; let userKey = response?.user_key || response?.userKey || response?.remix_userkey; const setCookie = headers?.get?.('set-cookie') || ''; userId ||= cookieValue(setCookie, 'remix_userid'); userKey ||= cookieValue(setCookie, 'remix_userkey'); return userId && userKey ? { userId: String(userId), userKey: String(userKey) } : null; }
function cookieValue(value, key) { const match = String(value).match(new RegExp(`(?:^|[,;]\\s*)${key}=([^;,\\s]+)`)); return match?.[1]; }
function responseError(body, status, fallback) { const message = String(body?.error || body?.message || body?.errors?.join?.(' ') || ''); if (status === 400 || status === 401 || status === 403) return new ZLibraryError(/please login|login required|token/i.test(message) ? 'ZLIB_AUTH_EXPIRED' : 'ZLIB_AUTH_INVALID', { statusCode: status }); if (status === 429) return new ZLibraryError('ZLIB_RATE_LIMITED', { statusCode: status, retryable: false }); if ([502, 503, 504].includes(status)) return new ZLibraryError('ZLIB_UNAVAILABLE', { statusCode: status, retryable: true }); if (status >= 500) return new ZLibraryError('ZLIB_UNAVAILABLE', { statusCode: status, retryable: false }); return new ZLibraryError(fallback || 'ZLIB_PROTOCOL', { statusCode: status }); }
function normalizeError(error, fallback) { if (error instanceof ZLibraryError) return error; if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR' || /timed out/i.test(String(error?.message || ''))) return new ZLibraryError('ZLIB_TIMEOUT', { cause: error, retryable: true }); return new ZLibraryError(fallback || 'ZLIB_UNAVAILABLE', { cause: error, retryable: !fallback || fallback === 'ZLIB_UNAVAILABLE' }); }
function retryable(error) { return error?.retryable === true; }
function shortRetryAfterMs(response) { const seconds = Number(response.headers.get('retry-after')); return Number.isFinite(seconds) && seconds > 0 && seconds <= 2 ? seconds * 1000 : null; }
function looksHtml(response, text) { return /text\/html/i.test(response.headers.get('content-type') || '') || /^\s*<!doctype html|^\s*<html/i.test(text); }
function safeBaseUrl(value) { let url; try { url = new URL(value); } catch { throw new ZLibraryError('ZLIB_UNAVAILABLE'); } if (url.protocol !== 'https:' || url.username || url.password || url.port || isPrivateHost(url.hostname)) throw new ZLibraryError('ZLIB_UNAVAILABLE'); return url.origin; }
function safeDownloadUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new ZLibraryError('ZLIB_DOWNLOAD_INVALID'); }
  // Validate with the same SSRF policy as base URLs, but retain the signed
  // path/query that identifies the actual file.
  safeBaseUrl(url.href);
  return url.href;
}
function isPrivateHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (net.isIP(h) === 4) return isPrivateIpv4(h);
  if (net.isIP(h) !== 6) return false;
  if (h === '::' || h === '::1' || h.startsWith('::')) {
    const mapped = h.match(/^::ffff:([0-9a-f]+):([0-9a-f]+)$/i);
    if (mapped) {
      const high = Number.parseInt(mapped[1], 16);
      const low = Number.parseInt(mapped[2], 16);
      if (high <= 0xffff && low <= 0xffff) {
        return isPrivateIpv4(`${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`);
      }
    }
    return true;
  }
  const first = Number.parseInt(h.split(':', 1)[0], 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}
function isPrivateIpv4(host) {
  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return true;
  const [a, b] = octets;
  return a === 10 || a === 127 || a === 0 || a === 169 && b === 254 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31;
}
function normalizeBook(book) {
  const text = value => typeof value === 'string' ? value.trim() : '';
  return {
    title: book.title.trim(), author: text(book.author) || 'Unknown',
    format: (text(book.extension) || 'epub').toUpperCase(),
    size: text(book.filesizeString) || formatBytes(book.filesize),
    hash: book.hash, zlibId: String(book.id),
    publisher: text(book.publisher), language: text(book.language),
    url: text(book.href), coverUrl: text(book.cover),
    isbn: normalizeIdentifiers(book.identifier ?? book.isbn), source: 'zlibrary'
  };
}
function normalizeIdentifiers(value) { const values = Array.isArray(value) ? value : String(value || '').split(/[\s,;|]+/); return [...new Set(values.map(item => String(item || '').replace(/[^0-9X]/gi, '').toUpperCase()).filter(item => item.length === 10 || item.length === 13))]; }
function formatBytes(bytes) { const value = Number(bytes); if (!Number.isFinite(value) || value <= 0) return ''; return value >= 1048576 ? `${(value / 1048576).toFixed(1)} MB` : `${Math.round(value / 1024)} KB`; }
function disconnectedStatus() { return { configured: false, state: 'disconnected', reachable: false, authenticated: false, searchAvailable: true, downloadAvailable: false }; }
function statusFromProfile(profile, timestamp = isoNow) { return { configured: true, state: 'connected', reachable: true, authenticated: true, searchAvailable: true, downloadAvailable: true, downloadsToday: profile.downloadsToday, dailyLimit: profile.dailyLimit, downloadsRemaining: profile.dailyLimit - profile.downloadsToday, lastVerifiedAt: timestamp() }; }
function failedStatus(state, error, configured) { return { configured, state, reachable: false, authenticated: false, searchAvailable: true, downloadAvailable: false, errorCode: error.code, message: error.publicMessage }; }
function isNonFileResponse(response) { const type = response.headers.get('content-type') || ''; return /text\/html|application\/json|text\/json/i.test(type); }
function looksLikeHtmlBytes(value) { return /^\s*(?:<!doctype\s+html|<html|<head|<body)/i.test(value.toString('utf8')); }

const defaultClient = createZLibraryClient();
module.exports = { ...defaultClient, createZLibraryClient, ZLibraryError, BUILT_IN_BASE_URLS };
