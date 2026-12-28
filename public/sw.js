importScripts('/js/offline-range.js');
importScripts('/js/offline-store.js');

const CACHE_VERSION = 'xandrio-v323';
const OFFLINE_ROUTE_CONTRACT_VERSION = 2;
const OFFLINE_AUDIO_CACHE = 'xandrio-offline-audio';
const OFFLINE_TITLE_CACHE = 'xandrio-offline-titles';
const OFFLINE_SCOPE_PARAM = 'xandrio-offline-scope';
const OFFLINE_BLOCK_STORE = self.XandrioOfflineStore?.createStore?.() || null;
// Versioned shell assets are kept in lockstep with index.html by
// scripts/bump-version.mjs. Bump CACHE_VERSION whenever any APP_SHELL entry
// changes, including the un-versioned js/ modules below, which only
// invalidate via CACHE_VERSION. The script records the shell's content
// fingerprint, and test/test-app-shell-versions.js fails until it is rerun.
const ASSET_VERSIONS = {
  '/style-v3.css': 182,
  '/composition.css': 58,
  '/library-composition.css': 58,
  '/shell.css': 55,
  '/sheets.css': 53,
  '/settings.css': 52,
  '/player.css': 53,
  '/find.css': 59,
  '/js/ios-focus-zoom.js': 50,
  '/js/lifecycle.js': 50,
  '/favicon.ico': 1,
  '/apple-touch-icon.png': 3,
  '/app.js': 259
};
const versionedAsset = (path) => `${path}?v=${ASSET_VERSIONS[path]}`;
const APP_SHELL = [
  '/',
  '/index.html',
  versionedAsset('/style-v3.css'),
  versionedAsset('/composition.css'),
  versionedAsset('/library-composition.css'),
  versionedAsset('/shell.css'),
  versionedAsset('/sheets.css'),
  versionedAsset('/settings.css'),
  versionedAsset('/player.css'),
  versionedAsset('/find.css'),
  versionedAsset('/js/ios-focus-zoom.js'),
  versionedAsset('/js/lifecycle.js'),
  versionedAsset('/app.js'),
  '/js/offline-range.js',
  '/js/offline-store.js',
  '/js/deployment-origin.js',
  '/js/router.js',
  '/js/api.js',
  '/js/client-settings.js',
  '/js/system-language.js',
  '/js/zh-CN.js',
  '/js/playback-session.js',
  '/js/playback-checkpoints.mjs',
  '/js/account-preferences.mjs',
  '/js/smart-rewind.mjs',
  '/js/lock-screen.mjs',
  '/js/places.mjs',
  '/js/playback-health.mjs',
  '/js/page-exit-monitor.mjs',
  '/js/admin-telemetry.mjs',
  '/js/player-status.mjs',
  '/js/auto-sleep-schedule.mjs',
  '/js/single-file-chapter-player.js',
  '/js/sw-update.mjs',
  '/js/client-staleness.mjs',
  '/js/util/format.js',
  '/js/util/sha256-stream.mjs',
  '/js/util/time-left.mjs',
  '/js/util/library-status.mjs',
  '/js/util/library-search.mjs',
  '/js/ui/toast.js',
  '/js/ui/cover-images.js',
  '/js/ui/keys.js',
  '/js/ui/confirm.js',
  '/js/ui/segmented.js',
  '/js/ui/focus-trap.js',
  '/js/ui/sheets.js',
  '/js/ui/shell.js',
  '/js/util/storage.js',
  '/js/util/chapter-labels.mjs',
  '/js/util/cover-ground.mjs',
  '/js/util/chapter-playability.mjs',
  '/js/chapter-navigation.mjs',
  '/js/util/book-timeline.mjs',
  '/js/views/library.js',
  '/js/views/search.js',
  '/js/views/settings.js',
  '/js/views/login.js',
  '/js/views/stats.js',
  '/js/views/voices.js',
  '/js/views/player-ui.js',
  '/js/views/book-guide.js',
  '/js/views/playback-speed.js',
  '/js/views/sleep-timer.js',
  '/js/features/bookmarks.js',
  '/js/features/places.js',
  '/js/features/offline.js',
  '/js/features/offline-deadline.mjs',
  '/js/features/offline-media.mjs',
  '/js/features/offline-session.mjs',
  '/js/features/offline-store.mjs',
  '/js/features/offline-chapter-audio.mjs',
  '/js/features/offline-titles.mjs',
  '/js/features/offline-worker.mjs',
  '/js/features/offline-playback.mjs',
  '/js/features/offline-wake-lock.mjs',
  '/js/features/offline-preparation.mjs',
  '/js/features/offline-download.mjs',
  '/js/features/offline-upkeep.mjs',
  '/js/features/pending-positions.mjs',
  '/js/features/offline-device.mjs',
  '/js/features/offline-transfer.mjs',
  '/js/features/rolling-offline.mjs',
  '/js/features/listening-queue.js',
  '/js/features/pronunciations.js',
  '/js/features/queue-status.js',
  '/js/features/import-activity.js',
  '/js/features/import-player.js',
  '/js/features/audiobooks.js',
  '/js/features/warm-start.js',
  '/js/features/sharing.js',
  '/manifest.webmanifest',
  versionedAsset('/favicon.ico'),
  versionedAsset('/apple-touch-icon.png'),
  '/icon-xandrio-ankh.svg',
  // Manifest icons: kept with the manifest so install and shortcut menus
  // still have them offline.
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-192.png',
  '/icon-maskable-512.png',
  '/icon-xandrio-ankh.png'
];

async function cacheContainsCompleteShell(cacheName) {
  const cache = await caches.open(cacheName);
  const entries = await Promise.all(APP_SHELL.map(asset => cache.match(asset)));
  return entries.every(Boolean);
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const targetAlreadyExisted = await caches.has(CACHE_VERSION);
    try {
      const cache = await caches.open(CACHE_VERSION);
      await cache.addAll(APP_SHELL);
      if (!await cacheContainsCompleteShell(CACHE_VERSION)) {
        throw new Error(`App shell ${CACHE_VERSION} is incomplete`);
      }
    } catch (err) {
      // A newly-created, partial cache is never eligible for activation. If
      // the name already existed, retain it: it may be the complete cache
      // currently serving the previous worker after a missed version bump.
      if (!targetAlreadyExisted) await caches.delete(CACHE_VERSION);
      throw err;
    }
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    // Never remove the prior complete shell unless this worker's entire shell
    // has been proven present. A failed install therefore leaves the active
    // worker and its cache intact instead of stranding clients between builds.
    if (!await cacheContainsCompleteShell(CACHE_VERSION)) {
      throw new Error(`Refusing to activate incomplete app shell ${CACHE_VERSION}`);
    }
    const keys = await caches.keys();
    const previousShellCache = keys
      .filter(key => key !== CACHE_VERSION && /^xandrio-v\d+$/.test(key))
      .sort((left, right) => Number(right.slice('xandrio-v'.length)) - Number(left.slice('xandrio-v'.length)))[0];
    await Promise.all(keys
      .filter(key =>
        key !== CACHE_VERSION &&
        // Retain the immediately previous complete shell for the narrow race
        // between the other-client check and activation. Long-lived old tabs
        // block activation entirely, so older generations are not in use.
        key !== previousShellCache &&
        key !== OFFLINE_AUDIO_CACHE &&
        key !== OFFLINE_TITLE_CACHE &&
        !key.startsWith(`${OFFLINE_AUDIO_CACHE}:`) &&
        !key.startsWith(`${OFFLINE_TITLE_CACHE}:`)
      )
      .map(key => caches.delete(key)));
  })());
});

self.addEventListener('message', event => {
  if (event.data?.type === 'XANDRIO_ACTIVATE_WAITING') {
    event.waitUntil((async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const otherWindows = windows.filter(client => client.id !== event.source?.id);
      if (otherWindows.length > 0) {
        event.ports?.[0]?.postMessage?.({ activationRequested: false, reason: 'other-clients' });
        return;
      }
      event.ports?.[0]?.postMessage?.({ activationRequested: true, reason: '' });
      await self.skipWaiting();
    })());
    return;
  }
  if (event.data?.type === 'XANDRIO_OFFLINE_CONTRACT_QUERY') {
    event.ports?.[0]?.postMessage?.({
      contractVersion: OFFLINE_ROUTE_CONTRACT_VERSION,
      workerVersion: CACHE_VERSION
    });
  }
});

self.addEventListener('push', event => {
  let payload = {};
  try {
    payload = event.data?.json?.() || {};
  } catch {}
  if (payload.type !== 'offline-audio-ready') return;
  const title = String(payload.title || 'Your audiobook').slice(0, 180);
  const bookId = String(payload.bookId || '').slice(0, 128);
  event.waitUntil(Promise.all([
    self.registration.showNotification(`${title} is ready`, {
      body: 'The audio is ready. Open Xandrio to save it on this device.',
      icon: '/icon-xandrio-ankh.png',
      badge: '/icon-xandrio-ankh.png',
      tag: `offline-audio-ready:${bookId}`,
      data: { url: payload.url || '/' }
    }),
    // An open page finishes its download now instead of at its next poll.
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then(windows => windows.forEach(client => client.postMessage({ type: 'XANDRIO_OFFLINE_AUDIO_READY', bookId })))
      .catch(() => {})
  ]));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) {
      await existing.navigate?.(target);
      return existing.focus();
    }
    return self.clients.openWindow?.(target);
  })());
});

// Only the explicit shell assets are cached — matching by extension would pull
// arbitrary same-origin files (stray PNGs, one-off pages) into the shell cache.
const APP_SHELL_PATHS = new Set(APP_SHELL.map(entry => entry.split('?')[0]));

function isAppShell(request) {
  if (request.method !== 'GET') return false;
  const url = new URL(request.url);
  return url.origin === self.location.origin && APP_SHELL_PATHS.has(url.pathname);
}

async function appShellResponse(request) {
  // An installed build is a complete snapshot. Serve that snapshot immediately
  // rather than waiting for a slow connection, and never replace individual
  // modules with files from a different build. Installation fills the next
  // version's cache; the idle-page worker handoff activates it as a unit.
  let cached;
  try {
    const cache = await caches.open(CACHE_VERSION);
    cached = await cache.match(request);
    const url = new URL(request.url);
    if (!cached && (url.pathname === '/' || url.pathname === '/index.html')) {
      // Navigation queries do not select a different application build.
      cached = await cache.match(url.pathname);
    }
  } catch {
    // A browser storage failure must not prevent an otherwise online launch.
  }
  return cached || fetch(request);
}

function isOfflineAudioRequest(request) {
  if (request.method !== 'GET') return false;
  const url = new URL(request.url);
  const scope = url.searchParams.get(OFFLINE_SCOPE_PARAM);
  // Do not proxy ordinary online media through the service worker. Mobile
  // Safari can report `playing` while a service-worker-proxied Range response
  // remains stalled at currentTime 0. Downloaded playback is explicitly
  // account-scoped, so only those requests need the cache fallback.
  return url.origin === self.location.origin
    && /^[A-Za-z0-9_-]{1,64}$/.test(scope || '')
    && /^\/api\/audio(?:-ios)?\/[^/]+\/\d+$/.test(url.pathname);
}

function isBlockOfflineAudioRequest(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const url = new URL(request.url);
  return url.origin === self.location.origin &&
    /^\/__xandrio_offline__\/audio\/[^/]+\/sha256-[a-f0-9]{64}$/.test(url.pathname);
}

function isOfflineTitleRequest(request) {
  if (request.method !== 'GET') return false;
  const url = new URL(request.url);
  return url.origin === self.location.origin && /^\/api\/cover\/[^/]+$/.test(url.pathname);
}

function scopedOfflineCacheName(baseName, request) {
  const scope = new URL(request.url).searchParams.get(OFFLINE_SCOPE_PARAM);
  return scope && /^[A-Za-z0-9_-]{1,64}$/.test(scope)
    ? `${baseName}:${scope}`
    : baseName;
}

async function titleCoverResponse(request) {
  const name = scopedOfflineCacheName(OFFLINE_TITLE_CACHE, request);
  const saved = () => caches.open(name).then(cache => cache.match(request.url)).catch(() => null);
  // Offline snapshots name their account's exact jacket. An image can use
  // it immediately. Explicit download/refresh requests still revalidate.
  const localImage = request.destination === 'image' && name !== OFFLINE_TITLE_CACHE;
  if (localImage) {
    const cover = await saved();
    if (cover) return cover;
  }
  try { return await fetch(request); }
  catch {
    if (!localImage) {
      const cover = await saved();
      if (cover) return cover;
    }
    // An unscoped request may still be in flight when the device goes
    // offline. WebKit reports Response.error() here as a page error.
    return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}

// Markers on every scoped offline audio response. `hit`/`miss` lets the page
// tell a deterministic cache miss (invalidate the manifest entry) from a
// transient media error (never invalidate — Safari emits those routinely). The
// worker version stops a stale-but-controlling worker from satisfying a
// post-download verification probe under semantics it does not implement.
const OFFLINE_CACHE_MARKER = 'X-Xandrio-Offline-Cache';
const OFFLINE_SW_VERSION_MARKER = 'X-Xandrio-SW';
const OFFLINE_CONTRACT_MARKER = 'X-Xandrio-Offline-Contract';

function markOfflineResponse(response, state) {
  const headers = new Headers(response.headers);
  headers.set(OFFLINE_CACHE_MARKER, state);
  headers.set(OFFLINE_SW_VERSION_MARKER, CACHE_VERSION);
  headers.set(OFFLINE_CONTRACT_MARKER, String(OFFLINE_ROUTE_CONTRACT_VERSION));
  return new Response(
    response.status === 204 || response.status === 304 ? null : response.body,
    { status: response.status, statusText: response.statusText, headers }
  );
}

function offlineCacheMiss() {
  return markOfflineResponse(new Response(null, { status: 504 }), 'miss');
}

async function cachedAudioResponse(request) {
  const response = await lookupCachedAudio(request);
  return response ? markOfflineResponse(response, 'hit') : offlineCacheMiss();
}

async function lookupCachedAudio(request) {
  const cache = await caches.open(scopedOfflineCacheName(OFFLINE_AUDIO_CACHE, request));
  // Offline downloads are stored under /api/audio/ (see offline.js). The iOS
  // single-file player requests /api/audio-ios/ — same chapter audio, different
  // encode — so fall back to the stored playback audio when the AAC path isn't cached.
  let cacheKey = request.url;
  let cached = await cache.match(cacheKey);
  if (!cached) {
    cacheKey = request.url.replace('/api/audio-ios/', '/api/audio/');
    cached = await cache.match(cacheKey);
  }
  if (!cached) return null;
  const range = request.headers.get('Range');
  if (!range) return cached;

  // No clone: a clone tees the body, and the branch nobody reads would buffer
  // every byte the range read skips through, up to the whole chapter. The
  // range helper returns null before touching the body when it cannot serve
  // the entry, so the legacy path below still has an unread body.
  const streamed = await self.XandrioOfflineRange.createRangeResponse(cached, range);
  if (streamed) return streamed;

  // Legacy entries can lack Content-Length. Keep them playable until a
  // manifest repair rewrites the cache entry with streaming metadata.
  const match = range.match(/^bytes=(\d*)-(\d*)$/);
  const buffer = await cached.arrayBuffer();
  const size = buffer.byteLength;
  const legacyHeaders = new Headers(cached.headers);
  legacyHeaders.set('Content-Length', String(size));
  await cache.put(cacheKey, new Response(buffer, {
    status: cached.status,
    statusText: cached.statusText,
    headers: legacyHeaders
  })).catch(() => {});
  const rangeError = () => new Response(null, {
    status: 416,
    headers: { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' }
  });
  if (!match || (match[1] === '' && match[2] === '')) return rangeError();
  let start;
  let end;
  if (match[1] === '') {
    const suffixLength = Number(match[2]);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) return rangeError();
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= size || end < start) return rangeError();
  const clampedEnd = Math.min(end, size - 1);
  return new Response(buffer.slice(start, clampedEnd + 1), {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': cached.headers.get('Content-Type') || 'audio/mpeg',
      'Content-Length': String(clampedEnd - start + 1),
      'Content-Range': `bytes ${start}-${clampedEnd}/${size}`,
      'Accept-Ranges': 'bytes'
    }
  });
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (isBlockOfflineAudioRequest(request)) {
    // Immutable block URLs are cache-only. A miss never reaches the server.
    event.respondWith(self.XandrioOfflineStore?.createAudioResponse
      ? self.XandrioOfflineStore.createAudioResponse(request, {
          store: OFFLINE_BLOCK_STORE,
          workerVersion: CACHE_VERSION,
          contractVersion: OFFLINE_ROUTE_CONTRACT_VERSION
        }).catch(() => markOfflineResponse(new Response(null, { status: 503 }), 'indeterminate'))
      : Promise.resolve(markOfflineResponse(new Response(null, { status: 503 }), 'indeterminate')));
  } else if (isOfflineAudioRequest(request)) {
    // Cache-only, permanently. This URL is emitted only for a chapter the app
    // has already established is on this device, and the server route behind it
    // serves a different encode from the downloaded offline package — so a
    // network fall-through would quietly stream the wrong artifact (and re-run
    // TTS) instead of playing the download. The one-time fallback to streaming
    // belongs to the app, which owns the visible status that goes with it.
    event.respondWith(cachedAudioResponse(request));
  } else if (isOfflineTitleRequest(request)) {
    // The server marks covers `no-cache` with an ETag, so the HTTP cache
    // revalidates (a 304, no body) instead of downloading every cover again.
    event.respondWith(titleCoverResponse(request));
  } else if (isAppShell(request)) {
    event.respondWith(appShellResponse(request));
  }
});
