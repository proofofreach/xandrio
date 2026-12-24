// API access + sync identity.
//
// Importing this module installs the 401 access-token interceptor as a side
// effect, so it must be imported before any fetch happens (app.js imports it
// at the top; module evaluation order guarantees this runs first).

export const API_BASE = window.location.origin;
// The shell build this code shipped in. scripts/bump-version.mjs keeps it in
// lockstep with sw.js CACHE_VERSION. The server compares it with its minimum
// supported build (lib/deployment-origin.js) and answers 409 CLIENT_STALE when
// this copy is too old to talk to it.
export const CLIENT_BUILD = 'xandrio-v279';

// ---- Access token (XANDRIO_TOKEN) ----
// The token is exchanged once for a server-signed, HttpOnly session cookie.
// It is intentionally not kept in localStorage or a script-readable cookie:
// the browser will still send the session for fetches, <audio> Range requests,
// and service-worker playback.
localStorage.removeItem('xandrioToken'); // Remove the legacy script-readable token.
document.cookie = 'xandrio_token=; path=/; max-age=0; SameSite=Lax';

// ---- Authenticated account ----
// Populated from /api/auth/status during boot and after login. When an
// account session exists the server derives identity from the session
// cookie; the legacy X-Xandrio-User-Id sync header is then omitted.
const OFFLINE_ACCOUNT_SCOPE_KEY = 'xandrio_offline_account_scope';
const LOCAL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
let currentUser = null;
let authenticationRequired = null;
let offlineScopeTransition = Promise.resolve();

export function waitForOfflineScopeTransition() {
  return offlineScopeTransition;
}

export function getCurrentUser() {
  return currentUser;
}

export function setCurrentUser(user, { clearRememberedOfflineScope = false } = {}) {
  const previousScope = getOfflineStorageScopeId();
  const nextUser = user && user.id ? user : null;
  const remembered = clearRememberedOfflineScope
    ? ''
    : localStorage.getItem(OFFLINE_ACCOUNT_SCOPE_KEY);
  const nextScope = nextUser && LOCAL_ID_PATTERN.test(String(nextUser.id))
    ? String(nextUser.id)
    : remembered && LOCAL_ID_PATTERN.test(remembered)
      ? remembered
      : getCurrentUserId();
  // Listeners synchronously abort in-flight writers before this module makes
  // the new account active. Their durable old/new scope fences then run in
  // IndexedDB without exposing the incoming account to the old writer.
  const waits = [];
  if (previousScope !== nextScope && typeof globalThis.dispatchEvent === 'function') {
    globalThis.dispatchEvent(new CustomEvent('xandrio:authscopechange', {
      detail: {
        fromScope: previousScope,
        toScope: nextScope,
        waitUntil(promise) { waits.push(Promise.resolve(promise)); }
      }
    }));
  }
  const applyIdentity = () => {
    currentUser = nextUser;
    if (clearRememberedOfflineScope) localStorage.removeItem(OFFLINE_ACCOUNT_SCOPE_KEY);
    if (currentUser && LOCAL_ID_PATTERN.test(String(currentUser.id))) {
      // Retain the last authenticated account so an installed PWA can find
      // that account's downloads when /api/auth/status is unreachable offline.
      localStorage.setItem(OFFLINE_ACCOUNT_SCOPE_KEY, String(currentUser.id));
    }
  };
  if (waits.length === 0) {
    applyIdentity();
    offlineScopeTransition = Promise.resolve();
    return offlineScopeTransition;
  }
  // Keep the old identity active until every storage listener has fenced its
  // old scope. Callers await this before they hydrate or issue account work.
  offlineScopeTransition = offlineScopeTransition
    .catch(() => undefined)
    .then(() => Promise.all(waits))
    .then(applyIdentity);
  return offlineScopeTransition;
}

// Deadlines are opt-in: generation, uploads, and writes can legitimately take
// much longer than a foreground metadata read. The race also fences fetch
// implementations that do not promptly reject when their signal is aborted.
export async function withRequestDeadline({ timeoutMs = 0, signal } = {}, request) {
  if (!timeoutMs && !signal) return request(undefined);
  const controller = new AbortController();
  let timer = null;
  let rejectAborted;
  const aborted = new Promise((_, reject) => { rejectAborted = reject; });
  const cancel = reason => {
    const error = reason || Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
    controller.abort(error);
    rejectAborted(error);
  };
  const onAbort = () => cancel(signal.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => cancel(Object.assign(new Error('Request timed out'), { name: 'TimeoutError' })), timeoutMs);
  }
  try {
    return await Promise.race([
      aborted,
      Promise.resolve().then(() => {
        if (controller.signal.aborted) throw controller.signal.reason;
        return request(controller.signal);
      })
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function fetchAuthStatus(options = {}) {
  const status = await withRequestDeadline(options, async signal => {
    const response = await window.fetch(`${API_BASE}/api/auth/status`, { credentials: 'same-origin', signal });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return response.json();
  });
  authenticationRequired = Boolean(status.authenticationRequired);
  setCurrentUser(status.user, {
    clearRememberedOfflineScope: status.authenticationRequired && !status.authenticated
  });
  await waitForOfflineScopeTransition();
  if (status.authenticationRequired && !status.authenticated) {
    localStorage.removeItem(OFFLINE_ACCOUNT_SCOPE_KEY);
  } else if (!status.authenticationRequired && !status.user) {
    localStorage.setItem(OFFLINE_ACCOUNT_SCOPE_KEY, getCurrentUserId());
  }
  return status;
}

// A 401 anywhere means the session expired or was revoked. The login view
// listens for this event and raises the sign-in gate; the flag keeps a burst
// of failing requests from dispatching a storm of events.
let unauthorizedSignaled = false;
function handleUnauthorized() {
  if (unauthorizedSignaled) return;
  unauthorizedSignaled = true;
  document.dispatchEvent(new CustomEvent('xandrio:unauthorized'));
}

export function resetUnauthorizedSignal() {
  unauthorizedSignaled = false;
}

// The server refused this build. One event per page: the handler updates the
// worker and reloads, or asks first while audio plays.
let clientStaleSignaled = false;
function handleClientStale() {
  if (clientStaleSignaled) return;
  clientStaleSignaled = true;
  document.dispatchEvent(new CustomEvent('xandrio:clientstale'));
}

const __originalFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const response = await __originalFetch(input, init);
  if (response.status === 401) handleUnauthorized();
  if (response.status === 409 && response.headers?.get?.('X-Xandrio-Client-Stale') === '1') handleClientStale();
  return response;
};

export async function login(username, password) {
  const response = await __originalFetch(`${API_BASE}/api/auth/login`, {
    method: 'POST',
    credentials: 'same-origin',
    // Device identity lets the Account page name this session among others.
    headers: {
      'Content-Type': 'application/json',
      'X-Xandrio-Device-Id': getCurrentDeviceId(),
      'X-Xandrio-Device-Name': getCurrentDeviceName()
    },
    body: JSON.stringify({ username, password })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Sign-in failed');
  authenticationRequired = true;
  setCurrentUser(data.user);
  await waitForOfflineScopeTransition();
  resetUnauthorizedSignal();
  return data.user || null;
}

// Bootstrap-mode login (no accounts yet, XANDRIO_TOKEN still the credential).
export async function loginWithToken(token) {
  const response = await __originalFetch(`${API_BASE}/api/auth/login`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token })
  });
  if (!response.ok) throw new Error('The access token was not accepted.');
  authenticationRequired = false;
  localStorage.setItem(OFFLINE_ACCOUNT_SCOPE_KEY, getCurrentUserId());
  resetUnauthorizedSignal();
}

export async function logout() {
  const signedOutScope = getOfflineStorageScopeId();
  try {
    await __originalFetch(`${API_BASE}/api/auth/logout`, { method: 'POST', credentials: 'same-origin' });
  } finally {
    setCurrentUser(null, { clearRememberedOfflineScope: true });
    await waitForOfflineScopeTransition();
    // After the scope fence, so no writer of the old account can recreate
    // its device-local state. Listeners clear what that account left here.
    globalThis.dispatchEvent?.(new CustomEvent('xandrio:signedout', {
      detail: { scope: signedOutScope }
    }));
  }
}

// ---- Sync identity (user/device headers on every position/sync call) ----

const SYNC_USER_KEY = 'xandrio_sync_user_id';
const SYNC_DEVICE_KEY = 'xandrio_sync_device_id';
const SYNC_DEVICE_NAME_KEY = 'xandrio_sync_device_name';
const DEFAULT_SYNC_USER_ID = 'default';

function createLocalSyncId(prefix) {
  const bytes = new Uint8Array(8);
  if (window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    bytes.forEach((_, i) => { bytes[i] = Math.floor(Math.random() * 256); });
  }
  return `${prefix}_${Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')}`;
}

export function getCurrentUserId() {
  if (currentUser?.id) return currentUser.id;
  const stored = localStorage.getItem(SYNC_USER_KEY);
  if (stored && LOCAL_ID_PATTERN.test(stored)) return stored;
  localStorage.setItem(SYNC_USER_KEY, DEFAULT_SYNC_USER_ID);
  return DEFAULT_SYNC_USER_ID;
}

export function setCurrentUserId(userId) {
  if (!LOCAL_ID_PATTERN.test(String(userId || ''))) return false;
  localStorage.setItem(SYNC_USER_KEY, userId);
  return true;
}

export function getOfflineStorageScopeId() {
  if (currentUser?.id && LOCAL_ID_PATTERN.test(String(currentUser.id))) {
    return String(currentUser.id);
  }
  const rememberedAccount = localStorage.getItem(OFFLINE_ACCOUNT_SCOPE_KEY);
  if (rememberedAccount && LOCAL_ID_PATTERN.test(rememberedAccount)) {
    return rememberedAccount;
  }
  return getCurrentUserId();
}

export function canClaimLegacyOfflineStorage() {
  return Boolean(
    currentUser?.id ||
    localStorage.getItem(OFFLINE_ACCOUNT_SCOPE_KEY) ||
    authenticationRequired === false
  );
}

// "Forget this device" — drop back to the default (unsynced) profile.
export function resetSyncUser() {
  localStorage.setItem(SYNC_USER_KEY, DEFAULT_SYNC_USER_ID);
}

export function isDefaultSyncUser(profileId) {
  return !profileId || profileId === DEFAULT_SYNC_USER_ID;
}

export function getCurrentDeviceId() {
  const stored = localStorage.getItem(SYNC_DEVICE_KEY);
  if (stored && LOCAL_ID_PATTERN.test(stored)) return stored;
  const deviceId = createLocalSyncId('dev');
  localStorage.setItem(SYNC_DEVICE_KEY, deviceId);
  return deviceId;
}

export function getCurrentDeviceName() {
  const stored = localStorage.getItem(SYNC_DEVICE_NAME_KEY);
  if (stored) return stored;
  const name = /iPhone|iPad|Android/i.test(navigator.userAgent)
    ? 'Mobile'
    : 'Browser';
  localStorage.setItem(SYNC_DEVICE_NAME_KEY, name);
  return name;
}

export function syncHeaders(extra = {}) {
  const headers = {
    'X-Xandrio-Build': CLIENT_BUILD,
    'X-Xandrio-Device-Id': getCurrentDeviceId(),
    'X-Xandrio-Device-Name': getCurrentDeviceName(),
    ...extra
  };
  // Account sessions carry identity in the cookie; the self-asserted user
  // header remains only for trusted-LAN instances without accounts.
  if (!currentUser) headers['X-Xandrio-User-Id'] = getCurrentUserId();
  return headers;
}

// ---- Server clock ----
// Playback positions are ordered by their stamps across devices, and the
// server caps every stamp at its own now. A device whose clock is off by
// minutes must therefore stamp on the server's clock, or a fast device
// prefers its own older checkpoint over newer progress from other devices
// and a slow one loses its own newer offline progress. The offset is learned
// from the Date header of API responses and kept for offline launches.
const SERVER_CLOCK_OFFSET_KEY = 'xandrio_server_clock_offset_ms';
// The Date header has one-second resolution; smaller skew is not an offset.
const SERVER_CLOCK_NOISE_MS = 2000;
// A slow round trip cannot place the server's time precisely enough.
const SERVER_CLOCK_MAX_ROUND_TRIP_MS = 5000;

function storedServerClockOffset() {
  try {
    const stored = Number(localStorage.getItem(SERVER_CLOCK_OFFSET_KEY));
    return Number.isFinite(stored) ? stored : 0;
  } catch {
    return 0;
  }
}

let serverClockOffsetMs = storedServerClockOffset();

/** Learn the device-minus-server clock offset from one response. */
export function observeServerClock(dateHeader, sentAtMs, receivedAtMs) {
  const serverMs = Date.parse(dateHeader || '');
  const roundTripMs = receivedAtMs - sentAtMs;
  if (!Number.isFinite(serverMs) || !(roundTripMs >= 0 && roundTripMs <= SERVER_CLOCK_MAX_ROUND_TRIP_MS)) return;
  // Date truncates to the second, so the server read its clock somewhere in
  // [serverMs, serverMs + 1000); compare with the middle of the round trip.
  const measured = (sentAtMs + receivedAtMs) / 2 - (serverMs + 500);
  const offset = Math.abs(measured) < SERVER_CLOCK_NOISE_MS ? 0 : Math.round(measured);
  if (Math.abs(offset - serverClockOffsetMs) < SERVER_CLOCK_NOISE_MS) return;
  serverClockOffsetMs = offset;
  try {
    localStorage.setItem(SERVER_CLOCK_OFFSET_KEY, String(offset));
  } catch {
    // Storage is best effort; the offset still applies for this launch.
  }
}

/** The server's current time in epoch milliseconds, by this device's estimate. */
export function serverNow() {
  return Date.now() - serverClockOffsetMs;
}

// A network chunk can split a UTF-8 character or contain several records.
async function readJsonLines(response, onRecord) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split('\n');
      pending = done ? '' : lines.pop();
      for (const line of lines) if (line.trim()) onRecord(JSON.parse(line));
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function apiSend(method, path, body = null, options = {}) {
  const { headers: optionHeaders = {}, timeoutMs, signal, onRecord, ...fetchOptions } = options;
  const headers = syncHeaders(optionHeaders);
  if (onRecord) headers.Accept = 'application/x-ndjson, application/json';
  const init = { ...fetchOptions, method, headers };
  if (body !== null && body !== undefined) {
    if (body instanceof FormData) {
      delete headers['Content-Type'];
      init.body = body;
    } else {
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      init.body = headers['Content-Type'] === 'application/json' ? JSON.stringify(body) : body;
    }
  }
  return withRequestDeadline({ timeoutMs, signal }, async requestSignal => {
    const sentAt = Date.now();
    const response = await fetch(`${API_BASE}${path}`, { ...init, signal: requestSignal });
    observeServerClock(response.headers?.get?.('Date'), sentAt, Date.now());
    // An authoritative access/deletion response wins even if its error body
    // never arrives. A read deadline must not turn it into an offline fallback.
    // POST responses can carry actionable source or account instructions.
    if (method === 'GET' && timeoutMs && [401, 403, 404].includes(response.status)) {
      throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    }
    if (response.ok && onRecord && response.headers.get('content-type')?.startsWith('application/x-ndjson')) {
      return readJsonLines(response, onRecord);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || `HTTP ${response.status}`);
      Object.assign(error, data, { status: response.status });
      throw error;
    }
    return data;
  });
}

export function apiGet(path, options = {}) {
  return apiSend('GET', path, null, options);
}
