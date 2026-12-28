/** Shared SSRF-safe, bounded remote HTTP primitives. */
const dns = require('dns').promises;
const net = require('net');
const { Readable, Transform } = require('stream');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { Agent: UndiciAgent, ProxyAgent: UndiciProxyAgent, fetch: undiciFetch } = require('undici');

// Proxy agents are keyed by URL so a single agent (and its socket pool) is
// reused across requests to the same egress proxy.
const proxyAgentCache = new Map();
function proxyAgentFor(proxyUrl) {
  let agent = proxyAgentCache.get(proxyUrl);
  if (!agent) {
    agent = new HttpsProxyAgent(proxyUrl);
    proxyAgentCache.set(proxyUrl, agent);
  }
  return agent;
}

function isRestrictedIpv4(address) {
  const parts = String(address).split('.').map(Number);
  if (parts.length !== 4 || parts.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113);
}

function ipv6Bytes(address) {
  const normalized = String(address).toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const [left, right = ''] = normalized.split('::');
  if (normalized.split('::').length > 2) return null;
  const expandIpv4 = parts => {
    const last = parts.at(-1);
    if (!last || !last.includes('.')) return parts;
    if (net.isIP(last) !== 4) return null;
    const octets = last.split('.').map(Number);
    return [...parts.slice(0, -1), ((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16)];
  };
  const leftParts = expandIpv4(left ? left.split(':') : []);
  const rightParts = expandIpv4(right ? right.split(':') : []);
  if (!leftParts || !rightParts) return null;
  const parts = normalized.includes('::') ? [...leftParts, ...Array(8 - leftParts.length - rightParts.length).fill('0'), ...rightParts] : leftParts;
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
  const ipv4Mapped = bytes.subarray(0, 12).every(byte => byte === 0) ||
    (bytes.subarray(0, 10).every(byte => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff);
  if (isZero || isLoopback) return true;
  if (ipv4Mapped) return isRestrictedIpv4([...bytes.subarray(12)].join('.'));
  if ((bytes[0] & 0xfe) === 0xfc || (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) || bytes[0] === 0xff) return true;
  return (bytes[0] & 0xe0) !== 0x20 || (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8);
}

function isPublicAddress(address) {
  const value = String(address || '').replace(/^\[|\]$/g, '');
  const family = net.isIP(value);
  return family === 4 ? !isRestrictedIpv4(value) : family === 6 ? !isRestrictedIpv6(value) : false;
}

function isSafeRemoteUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    return Boolean(hostname) && hostname !== 'localhost' && !hostname.endsWith('.localhost') && !hostname.endsWith('.local') &&
      (!net.isIP(hostname) || isPublicAddress(hostname));
  } catch { return false; }
}

async function boundedLookup(hostname, lookupImpl, timeoutMs, signal) {
  let timer, cancel;
  try {
    return await Promise.race([
      Promise.resolve().then(() => lookupImpl(hostname, { all: true, verbatim: true })),
      ...(signal ? [new Promise((_, reject) => {
        cancel = () => reject(signal.reason);
        if (signal.aborted) cancel();
        else signal.addEventListener('abort', cancel, { once: true });
      })] : []),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Remote DNS lookup timed out')), timeoutMs); })
    ]);
  } finally {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener('abort', cancel);
  }
}

async function assertPublicTarget(url, lookupImpl, timeoutMs, signal) {
  if (!isSafeRemoteUrl(url)) throw new Error('Remote URL is not a safe public HTTPS URL');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const records = net.isIP(hostname) ? [{ address: hostname }] : await boundedLookup(hostname, lookupImpl, timeoutMs, signal);
  if (!Array.isArray(records) || !records.length || records.some(record => !isPublicAddress(record?.address))) {
    throw new Error('Remote hostname does not resolve exclusively to public addresses');
  }
  return { address: records[0].address, family: records[0].family || net.isIP(records[0].address) };
}

// A raw `http.IncomingMessage` can carry a status line the WHATWG `Response`
// constructor rejects (a code outside 200-599, a null-body status paired with
// a body, or a reason phrase with bytes outside HTAB/SP/VCHAR/obs-text) —
// Node's HTTP parser is far more permissive than `Response`. Building the
// `Response` inside the `http.request` 'response' listener without this
// normalization lets a hostile server throw an uncaught exception there,
// which the process-level handler treats as fatal. Clamp first so a strange
// status line degrades to a rejected request instead of a process exit.
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
function toSafeResponse(response, headers) {
  const status = Number.isInteger(response.statusCode) && response.statusCode >= 200 && response.statusCode <= 599
    ? response.statusCode
    : 502;
  const statusText = /^[\t \x21-\x7e\x80-\xff]*$/.test(response.statusMessage || '') ? response.statusMessage : '';
  const nullBody = NULL_BODY_STATUSES.has(status);
  if (nullBody) response.resume();
  return new Response(nullBody ? null : Readable.toWeb(response), { status, statusText, headers });
}

function tlsServername(url) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

// Route a request through an egress HTTP CONNECT proxy instead of connecting
// directly. Used for the book-acquisition providers when BOOK_PROXY_URL
// points at a proxy that lives in a separate egress network namespace (VPN).
// The CONNECT authority is the hostname, not a pre-resolved literal address:
// the egress proxy is trusted infrastructure that resolves DNS inside its own
// network namespace, and every far-side CDN we reach through it rejects or
// bot-walls connections made to a literal edge IP (production evidence:
// gutendex.com returns 403 for literal-authority tunnels but 301/200 when the
// proxy resolves the name). assertPublicTarget has already vetted that the
// hostname resolves exclusively to public addresses; SNI and Host stay the
// original hostname so certificate validation and virtual hosting are
// unaffected.
function proxiedHttpsFetch(url, options, proxyUrl, requestImpl) {
  return new Promise((resolve, reject) => {
    const headers = new Headers();
    const request = requestImpl(url, {
      method: options.method || 'GET',
      headers: options.headers,
      signal: options.signal,
      servername: tlsServername(url),
      agent: proxyAgentFor(proxyUrl)
    }, response => {
      try {
        for (const [name, value] of Object.entries(response.headers || {})) {
          for (const item of Array.isArray(value) ? value : [value]) if (item !== undefined) headers.append(name, String(item));
        }
        resolve(toSafeResponse(response, headers));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    request.once('error', reject);
    request.end(options.body);
  });
}

function pinnedHttpsFetch(url, options, target, requestImpl) {
  return new Promise((resolve, reject) => {
    const headers = new Headers();
    const request = requestImpl(url, {
      method: options.method || 'GET',
      headers: options.headers,
      signal: options.signal,
      // Preserve the URL hostname for TLS SNI and Host while preventing a
      // second DNS resolution from selecting a rebinding address.
      lookup: (_hostname, lookupOptions, callback) => {
        if (lookupOptions?.all) callback(null, [{ address: target.address, family: target.family }]);
        else callback(null, target.address, target.family);
      }
    }, response => {
      try {
        for (const [name, value] of Object.entries(response.headers || {})) {
          for (const item of Array.isArray(value) ? value : [value]) if (item !== undefined) headers.append(name, String(item));
        }
        resolve(toSafeResponse(response, headers));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    request.once('error', reject);
    request.end(options.body);
  });
}

// Explicitly shared by a caller for repeated reads from fixed services.
// DNS approval still happens on every request. Never reuse a connection
// across origins, address families or changes to the approved address.
function createPinnedPool(limit = 12) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid connection pool size');
  const entries = new Map();
  function retire(key) {
    const entry = entries.get(key);
    clearTimeout(entry.timer);
    entries.delete(key);
    Promise.resolve(entry.dispatcher.close?.()).catch(() => {});
  }
  return {
    get(url, target, create) {
      const key = [url.origin, target.family, target.address].join('|');
      const entry = entries.get(key);
      if (entry) {
        clearTimeout(entry.timer);
        entries.delete(key);
      } else if (entries.size >= limit) retire(entries.keys().next().value);
      const dispatcher = entry?.dispatcher || create();
      const timer = setTimeout(() => retire(key), 30000).unref();
      entries.set(key, { dispatcher, timer });
      return dispatcher;
    },
    close() {
      for (const key of entries.keys()) retire(key);
    }
  };
}

// Node's core https client is blocked or deliberately stalled by some
// Cloudflare-fronted catalog services even when curl and Undici can reach the
// same address immediately. Keep the DNS-rebinding protection, but use the
// production fetch transport with a per-target dispatcher whose connector can
// resolve only to the address that assertPublicTarget already approved.
function pinnedUndiciFetch(url, options, target, {
  fetchImpl = undiciFetch,
  dispatcherFactory = dispatcherOptions => new UndiciAgent(dispatcherOptions),
  proxyDispatcherFactory = dispatcherOptions => new UndiciProxyAgent(dispatcherOptions),
  proxyUrl,
  pool,
  dispatchers
} = {}) {
  const lookup = (_hostname, lookupOptions, callback) => {
    if (lookupOptions?.all) callback(null, [{ address: target.address, family: target.family }]);
    else callback(null, target.address, target.family);
  };
  // The proxied path sends the hostname authority (see proxiedHttpsFetch):
  // the trusted egress proxy resolves DNS in its own namespace, and
  // literal-IP authorities are bot-walled by the far-side CDNs.
  let dispatcher;
  if (proxyUrl) {
    dispatcher = proxyDispatcherFactory({
      uri: proxyUrl,
      connections: 1,
      maxOrigins: 1,
      requestTls: { servername: tlsServername(url) }
    });
  } else {
    const create = () => dispatcherFactory({
      allowH2: true,
      connections: pool ? 8 : 1,
      maxOrigins: 1,
      connect: { lookup }
    });
    dispatcher = pool ? pool.get(url, target, create) : create();
  }
  if (!pool || proxyUrl) dispatchers?.add(dispatcher);
  const init = {
    method: options.method || 'GET',
    headers: options.headers,
    signal: options.signal,
    body: options.body,
    redirect: 'manual',
    dispatcher
  };
  // Undici rejects stream bodies unless the request is explicitly half-duplex.
  if (options.body && typeof options.body.pipe === 'function') init.duplex = 'half';
  return fetchImpl(url, init);
}

// Legacy adapters require an explicitly supplied client. Never fall back to
// a second HTTP stack for a URL that should use the pinned Undici dispatcher.
function transportFor(options, dispatchers) {
  if (options.fetchImpl) return (url, requestOptions) => options.fetchImpl(url, requestOptions);
  const { requestImpl } = options;
  if (requestImpl && !options.directFetchImpl) {
    return (url, requestOptions, target) => options.proxyUrl
      ? proxiedHttpsFetch(url, requestOptions, options.proxyUrl, requestImpl)
      : pinnedHttpsFetch(url, requestOptions, target, requestImpl);
  }
  return (url, requestOptions, target) => pinnedUndiciFetch(url, requestOptions, target, {
    fetchImpl: options.directFetchImpl,
    dispatcherFactory: options.dispatcherFactory,
    proxyDispatcherFactory: options.proxyDispatcherFactory,
    proxyUrl: options.proxyUrl,
    pool: options.pool,
    dispatchers
  });
}

async function requestRemote(initialUrl, options = {}) {
  const lookupImpl = options.lookupImpl || dns.lookup;
  const timeoutMs = Number(options.timeoutMs || 12000);
  const maxRedirects = Number(options.maxRedirects ?? 3);
  const headersForUrl = options.headersForUrl || (() => ({}));
  const initial = new URL(initialUrl);
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const dispatchers = new Set();
  // Each redirect hop gets its own pinned dispatcher pool (the approved
  // address can change per hop). Once a hop's body has been cancelled, its
  // dispatcher is dead weight — release it so pools never outlive their hop.
  const closeDispatchers = () => {
    for (const dispatcher of dispatchers) {
      Promise.resolve(dispatcher?.close?.()).catch(() => {});
    }
    dispatchers.clear();
  };
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    controller.abort();
    closeDispatchers();
  };
  let current = initial;
  let currentMethod = String(options.method || 'GET').toUpperCase();
  let currentBody = options.body;
  const sendRequest = transportFor(options, dispatchers);
  try {
    for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
      signal.throwIfAborted();
      const target = await assertPublicTarget(current, lookupImpl, timeoutMs, signal);
      signal.throwIfAborted();
      const requestOptions = {
        redirect: 'manual',
        signal,
        method: currentMethod,
        body: currentBody,
        headers: headersForUrl(current, initial)
      };
      const response = await sendRequest(current, requestOptions, target);
      if (![301, 302, 303, 307, 308].includes(response.status)) return { response, close };
      // Opt-in: hand the redirect back instead of throwing, for callers that must
      // read its headers (an edge that gates on a Set-Cookie handshake) and decide
      // for themselves whether to replay. Nothing is followed on this path, so the
      // caller re-enters through requestRemote and is re-validated from scratch.
      if (redirects === maxRedirects) {
        if (options.redirectAsResponse) return { response, close };
        throw new Error('Remote request exceeded redirect limit');
      }
      const location = response.headers?.get?.('location');
      if (!location) throw new Error('Remote redirect had no location');
      await response.body?.cancel?.().catch(() => {});
      closeDispatchers();
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      current = new URL(location, current);
    }
  } catch (error) {
    close();
    throw error;
  }
}

function declaredLength(response) {
  const raw = response.headers?.get?.('content-length');
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

async function readBoundedBuffer(response, maxBytes) {
  // A size limiter must never be constructible in a state where it cannot
  // limit: a malformed caller-supplied bound (e.g. a non-numeric env var
  // parsed with bare `Number()`) becomes NaN, and every `> maxBytes`
  // comparison against NaN is false, silently removing the bound instead of
  // falling back to it. Fail closed instead.
  if (!Number.isFinite(maxBytes)) throw new Error('Remote response size limit is not configured correctly');
  const length = declaredLength(response);
  if (length !== null && length > maxBytes) throw new Error('Remote response exceeds the allowed size');
  if (!response.body) {
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > maxBytes) throw new Error('Remote response exceeds the allowed size');
    return data;
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of Readable.fromWeb(response.body)) {
    const data = Buffer.from(chunk);
    bytes += data.length;
    if (bytes > maxBytes) throw new Error('Remote response exceeds the allowed size');
    chunks.push(data);
  }
  return Buffer.concat(chunks, bytes);
}

function byteLimit(maxBytes) {
  if (!Number.isFinite(maxBytes)) {
    return new Transform({ transform(_chunk, _encoding, callback) {
      callback(new Error('Remote response size limit is not configured correctly'));
    }});
  }
  let bytes = 0;
  return new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    callback(bytes > maxBytes ? new Error('Remote response exceeds the allowed size') : null, chunk);
  }});
}

// Exported for integration tests of the real Undici transport; not part of
// the supported surface.
module.exports = { isPublicAddress, isSafeRemoteUrl, assertPublicTarget, requestRemote, pinnedUndiciFetch, createPinnedPool,
  declaredLength, readBoundedBuffer, byteLimit };
