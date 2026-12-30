const { rateLimit: hostRateLimit } = require('express-rate-limit');
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs').promises;
const fsSync = require('fs');
const { execFile, execFileSync, spawn } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const multer = require('multer');
const crypto = require('crypto');
const webPush = require('web-push');
const { resolveRuntimeRevision } = require('./lib/runtime-revision');
const TTSQueue = require('./lib/tts-queue');
const ChunkedTTS = require('./lib/chunked-tts');
const zlibrary = require('./lib/zlibrary');
const gutenberg = require('./lib/gutenberg');
const { isSafeBookId: requestGuardIsSafeBookId, parseNonNegativeInteger } = require('./lib/request-guards');
const { serveAudioFile } = require('./lib/audio-response');
const { createChapterAudioStreamer } = require('./lib/chapter-audio-stream');
const { createHlsAudioStreamer, formatFirstSegmentLog } = require('./lib/hls-audio-stream');
const {
  registerPlaybackRoutes,
  replayOfflinePreparations
} = require('./lib/routes/playback-routes');
const { getTtsOutputFormatForVoice } = require('./lib/tts-output-format');
const { createNarrationEngineRegistry } = require('./lib/narration-engine-registry');
const { createNarrationRuntime } = require('./lib/narration-runtime');
const { createPlaybackOrchestrator } = require('./lib/playback-orchestrator');
const { isPlayableChapter } = require('./lib/chapter-playability');
const { createPlaybackPrefetchCoordinator } = require('./lib/playback-prefetch');
const { createOfflinePreparationCoordinator } = require('./lib/offline-preparation-coordinator');
const { createOfflinePlaybackStitcher } = require('./lib/offline-playback-stitch');
const { createOfflineTransferManifest } = require('./lib/offline-transfer-manifest');
const { createOfflineWindowPreparation } = require('./lib/offline-window-preparation');
const {
  OFFLINE_AUDIO_BITRATE_KBPS,
  createOfflineAudioPackage
} = require('./lib/offline-audio-package');
const {
  createOfflineReadinessNotifications
} = require('./lib/offline-readiness-notifications');
const {
  chapterGenerationScope,
  GENERATION_ORIGIN,
  GENERATION_PRIORITY
} = require('./lib/audio-generation-intent');
const { playbackChunkPriority } = require('./lib/playback-runway');
const GenerationScheduler = require('./lib/generation-scheduler');
const GenerationJournal = require('./lib/generation-journal');
const { createPronunciationService, createCacheInvalidator, effectiveRules, referencedRuleBooks, removeBookRules } = require('./lib/pronunciation-repair');
const { createAudioCacheBudget, createAudioUseRecorder } = require('./lib/audio-cache-budget');
const { createOfflineReadyPackages, sourceTextRevision } = require('./lib/offline-ready-packages');
const { registerOfflineRecoveryRoutes } = require('./lib/routes/offline-recovery-routes');
const { registerPronunciationRoutes } = require('./lib/routes/pronunciation-routes');
const { createXBookStore } = require('./lib/xbook-store');
const { createBookDocument } = require('./lib/book-document');
const { proveArtifactRecovery } = require('./lib/extraction-recovery');
const { createBookMutationLocks } = require('./lib/book-mutation-lock');
const { createChapterRebuildService } = require('./lib/chapter-rebuild');
const { createChapterAudioReconciler } = require('./lib/chapter-audio-reconcile');
const { mapStateWriteToCurrent } = require('./lib/chapter-transition-state');
const { chapterLayoutKey } = require('./lib/chapter-reprocess');
const { removeLegacyImportReviewState } = require('./lib/import-state-migration');
const {
  DELETE_BOOK_RESULT,
  createBookArtifactCleaner,
  createBookDeletionService,
  loadCatalogStrict
} = require('./lib/book-deletion');
const { createBookDeletionLog } = require('./lib/book-deletion-log');
const {
  REFRESH_BOOK_RESULT,
  createBookAudioInvalidator,
  createBookMetadataRefreshService
} = require('./lib/book-metadata-refresh');
const { chapterStructureKey, positionMatchesChapterStructure } = require('./lib/chapter-structure');
const { parseEpub } = require('./lib/epub-parser');
const { BookImportError, createBookImporter } = require('./lib/book-importer');
const { createImportClaims, sweepAbandonedImportClaims } = require('./lib/import-claims');
const { createImportAudioWarmup } = require('./lib/import-audio-warmup');
const { createUserLibraryState } = require('./lib/user-library-state');
const { createSearchProviderRegistry } = require('./lib/search-providers');
const { createSearchCoverService } = require('./lib/search-cover-service');
const { buildCatalogSearchResponse, catalogSearchInputError } = require('./lib/catalog-search');
const { searchCatalogQuery } = require('./lib/search-query');
const { fallbackCompatibility } = require('./lib/search-work-resolution');
const internetArchive = require('./lib/search-providers/internet-archive');
const { createStandardEbooksProvider } = require('./lib/search-providers/standard-ebooks');
const { createOpdsProvider } = require('./lib/search-providers/opds');
const { registerPreferencesRoutes } = require('./lib/routes/preferences-routes');
const { registerDiagnosticsRoutes } = require('./lib/routes/diagnostics-routes');
const { createOperatorDiagnostics } = require('./lib/operator-diagnostics');
const { createPlaybackHealthStore, registerPlaybackHealthRoutes } = require('./lib/playback-health');
const { createClientTelemetryStore, createServerTrail, registerClientTelemetryRoutes } = require('./lib/client-telemetry');
const { createCoverDisplay } = require('./lib/cover-display');
const { startEventLoopMonitor } = require('./lib/event-loop-monitor');
const { registerBookmarksRoutes, removeBookBookmarks } = require('./lib/routes/bookmarks-routes');
const { registerListeningQueueRoutes } = require('./lib/routes/listening-queue-routes');
const { registerOperatorPolicyRoutes } = require('./lib/routes/operator-policy-routes');
const { registerBookGuideRoutes } = require('./lib/routes/book-guide-routes');
const { registerLibraryBookRoutes } = require('./lib/routes/library-book-routes');
const { registerAudiobookRoutes } = require('./lib/routes/audiobook-routes');
const { isRecordingId, isRecordingDirectory, recordedChapters, recordedNarrationContext, RECORDING_VARIANT } = require('./lib/recorded-audio');
const { registerAudioPrepRoutes } = require('./lib/routes/audio-prep-routes');
const { registerSyncPositionRoutes } = require('./lib/routes/sync-position-routes');
const { createBookGuideJournal } = require('./lib/book-guide-journal');
const { createJevGuideVerifier } = require('./lib/jev-guide-verifier');
const { createConfiguredBookGuideProvider } = require('./lib/book-guide-provider-config');
const { createBookGuideService } = require('./lib/book-guide-service');
const { createBookGuideStore } = require('./lib/book-guide-store');
const { buildBookGuideNarration, narrationArtifactId, narrationBookPrefix } = require('./lib/book-guide-narration');
const jsonStore = require('./lib/json-store');
const {
  canonicalStorageDirectory,
  reconcileBookArtifactPaths
} = require('./lib/book-artifact-paths');
const { createBooksStore, decodeUploadName } = require('./lib/books-store');
const { registerUserDataStores } = require('./lib/user-data-stores');
const { computeListeningStats } = require('./lib/listening-stats');
const { removeBookFromAllQueues } = require('./lib/listening-queue');
const { createAuthMiddleware, createAuthRoutes, createSessionStore, requireAdmin, DEFAULT_SESSION_TTL_MS } = require('./lib/auth');
const { createAccountsStore } = require('./lib/accounts');
const { createCalibreAccessStore, accountCredentialsFrom } = require('./lib/calibre-integration');
const { registerCalibreRoutes } = require('./lib/routes/calibre-routes');
const shelves = require('./lib/shelves');
const { writeFileAtomic } = require('./lib/write-file-atomic');
const { parseVoiceProviders, filterVoicesByProvider } = require('./lib/voice-catalog');
const { speaksFor } = require('./lib/narrator-check');
const { registerAccountRoutes } = require('./lib/routes/accounts-routes');
const { createResponseCompression } = require('./lib/response-compression');
const { createRateLimitMiddleware, positiveInteger, proxyTrustWarning } = require('./lib/rate-limit');
const { createCsrfMiddleware } = require('./lib/csrf');
const { createHostGuard } = require('./lib/host-guard');
const { createGracefulShutdown } = require('./lib/graceful-shutdown');
const {
  normalizeCanonicalOrigin,
  registerDeploymentRoute,
  createClientBuildGate
} = require('./lib/deployment-origin');
const { createReadinessProbe } = require('./lib/readiness');
const { acquireInstanceLock } = require('./lib/instance-lock');
const { ensureDataFormatVersion } = require('./lib/data-format-version');
const { createRuntimeDependencyCheck } = require('./lib/runtime-dependencies');
const { removeAbandonedJsonStoreTemps } = require('./lib/abandoned-temp-files');
const {
  ConcurrencyGate,
  createConcurrencyLimitMiddleware,
  defaultConcurrencyGroups
} = require('./lib/concurrency-limit');
const {
  blockedSourceIds,
  decorateSourceDescriptors,
  filterEnabledAlternatives,
  operatorPolicyStatus
} = require('./lib/operator-policy');
const { sourceProvenanceFromSelection } = require('./lib/source-provenance');
const {
  shouldFilterChapter,
  stripHTML,
  splitOversizedChapters,
  buildChapterQuality,
  findPreferredAudioStartChapterIndex,
  normalizeChapterTitleForDisplay
} = require('./lib/chapter-utils');
const {
  extractPdfChapters,
  __test: pdfExtractionTestHooks
} = require('./lib/pdf-extraction');
const { createJevPdfRepair } = require('./lib/jev-pdf-repair');
const {
  isGarbageTitle,
  isGarbageAuthor,
  normalizeAuthorForDisplay,
  resolveMetadataSeed,
  trustedEnrichedTitle,
  enrichBookMetadata,
  normalizeLanguageCode,
  resolveOpenLibraryIdentity,
  resolveSearchQueryCorrection,
  titleTokenOverlap
} = require('./lib/metadata-service');
const {
  canonicalWorkKey,
  findDuplicateBook,
  assessExtractedContent,
  assessMetadataConfidence,
  buildImportValidationReport
} = require('./lib/import-validation');
const {
  isKokoroVoice,
  getKokoroChunkSize,
  normalizeKokoroProfile
} = require('./lib/kokoro-tuning');
const {
  isChatterboxVoice,
  getChatterboxChunkSize,
  normalizeChatterboxProfile
} = require('./lib/chatterbox-tuning');
const {
  getJpegDimensions,
  fetchCoverFromGoogleBooks,
  fetchCoverByISBN,
  fetchCoverFromOpenLibrary,
  fetchCoverByOpenLibraryWorkKey,
  fetchCoverFromGutenbergId,
  extractCover
} = require('./lib/cover-service');
const { inspectCoverVisualQuality } = require('./lib/cover-visual-quality');

const app = express();
const PORT = process.env.PORT || 8181;
const HOST = process.env.HOST || '127.0.0.1';
const SERVER_STARTED_AT = new Date().toISOString();
// Resolved once at startup so /health stays a cheap, disk-free endpoint.
const RUNTIME_REVISION = resolveRuntimeRevision({ root: __dirname });
const PREGENERATE_ON_IMPORT = process.env.XANDRIO_PREGENERATE_ON_IMPORT !== 'false';
process.title = `xandrio-server:${PORT}`;
const DATA_DIR = canonicalStorageDirectory(process.env.DATA_DIR || path.join(__dirname, 'data'));
const CACHE_DIR = canonicalStorageDirectory(process.env.CACHE_DIR || path.join(__dirname, 'cache'));
const CHATTERBOX_VOICE_DIR = path.resolve(process.env.CHATTERBOX_VOICE_DIR || path.join(DATA_DIR, 'voice-references'));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_CHUNK = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function configuredCorsOrigins(value) {
  const origins = new Set();
  for (const candidate of String(value || '').split(',')) {
    const raw = candidate.trim();
    if (!raw) continue;
    try {
      const origin = new URL(raw).origin;
      if (origin === raw.replace(/\/$/, '')) origins.add(origin);
      else console.warn(`Ignoring invalid CORS_ORIGIN entry: ${raw}`);
    } catch {
      console.warn(`Ignoring invalid CORS_ORIGIN entry: ${raw}`);
    }
  }
  return origins;
}

function configuredTrustProxy(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw === 'false' || raw === '0') return false;
  if (/^[1-9]\d*$/.test(raw)) return Number(raw);
  if (raw === 'true') return true;
  if (['loopback', 'linklocal', 'uniquelocal'].includes(raw)) return raw;
  // Express delegates to proxy-addr, which accepts IP addresses, CIDR
  // subnets, and comma-separated lists of any of the above. Rejecting those
  // sent operators who had configured a perfectly valid value down the
  // silent-downgrade path instead. Shape-check here and let proxy-addr do the
  // real validation.
  if (raw.split(',').every(entry => isTrustProxyAddress(entry.trim()))) {
    return raw.split(',').map(entry => entry.trim());
  }
  console.warn('Ignoring invalid XANDRIO_TRUST_PROXY; use a positive hop count, true, an IP/CIDR list, or loopback/linklocal/uniquelocal.');
  return false;
}

// Accepts an IPv4/IPv6 literal with an optional CIDR suffix. Deliberately a
// shape check only -- proxy-addr rejects anything genuinely malformed, and
// duplicating its parser here would just be a second thing to keep correct.
function isTrustProxyAddress(entry) {
  if (!entry) return false;
  const [address, prefix] = entry.split('/');
  if (prefix !== undefined && !/^\d{1,3}$/.test(prefix)) return false;
  return net.isIP(address) !== 0;
}

function securityHeaders(req, res, next) {
  // The app has inline presentation attributes, so style-src retains
  // unsafe-inline. Scripts remain restricted to this instance.
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob: data:",
    "connect-src 'self'",
    "worker-src 'self' blob:"
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
}

const trustProxy = configuredTrustProxy(process.env.XANDRIO_TRUST_PROXY);
if (trustProxy) app.set('trust proxy', trustProxy);
// Express matches routes case-insensitively by default, while the auth gate
// and the rate limiter test the request path against lowercase literals.
// Without this, GET /API/library was classified public, skipped both, and
// still matched the handler registered for /api/library. This pairs with the
// canonical path in lib/auth.js: the router now agrees with the gates.
app.set('case sensitive routing', true);
const allowedCorsOrigins = configuredCorsOrigins(process.env.CORS_ORIGIN);
const corsOptions = {
  credentials: true,
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  origin(origin, callback) {
    // Same-origin browser requests do not require CORS headers.  Cross-origin
    // access is opt-in and must match an operator-configured origin exactly.
    callback(null, Boolean(origin && allowedCorsOrigins.has(origin)));
  },
  optionsSuccessStatus: 204
};

// Validate authority before body parsing, authentication or any route.
const canonicalOrigin = normalizeCanonicalOrigin(process.env.XANDRIO_CANONICAL_ORIGIN);
{
  const warning = proxyTrustWarning({ canonicalOrigin, host: HOST, trustProxy });
  if (warning) console.warn(warning);
}
// Middleware
app.use(securityHeaders);
app.use(hostRateLimit({ windowMs: 60_000, limit: 6000, standardHeaders: 'draft-7', legacyHeaders: false }), createHostGuard({ canonicalOrigin, bindHost: HOST }));
app.use(cors(corsOptions));
app.use(createResponseCompression());
app.use(bodyParser.json());
// Slow responses and event-loop stalls for the administrator telemetry view.
const serverTrail = createServerTrail();
app.use(serverTrail.middleware);
registerDeploymentRoute(app, {
  canonicalOrigin,
  appVersion: require('./package.json').version,
  appBuild: require('node:fs').readFileSync(require('node:path').join(__dirname, 'public/js/features/offline-worker.mjs'), 'utf8')
    .match(/export const EXPECTED_OFFLINE_SW_VERSION = '([^']+)'/)[1]
});
// After /api/deployment, so a stale client can always learn the current build.
app.use(createClientBuildGate());

// Set XANDRIO_TOKEN for private-instance mode. Without it, this is the
// documented trusted-LAN mode: all API routes are reachable by anyone who can
// reach the server.
//
// A production deployment (NODE_ENV=production, or an HTTPS canonical origin)
// never gets trusted-LAN mode by default: with no accounts and no token every
// caller would be an admin, and that is exactly what a wrong or empty DATA_DIR
// looks like after a bad deploy. XANDRIO_ALLOW_TRUSTED_LAN=1 opts back in.
const XANDRIO_TOKEN = process.env.XANDRIO_TOKEN || '';
const PRODUCTION_DEPLOYMENT = process.env.NODE_ENV === 'production' || canonicalOrigin.startsWith('https://');
const TRUSTED_LAN_ALLOWED = process.env.XANDRIO_ALLOW_TRUSTED_LAN === '1' || !PRODUCTION_DEPLOYMENT;
if (!XANDRIO_TOKEN && TRUSTED_LAN_ALLOWED) {
  console.warn('XANDRIO_TOKEN is not set — trusted-LAN mode is active. Anyone who can reach this server can access the library, audio, and settings.');
} else if (!XANDRIO_TOKEN) {
  console.warn('XANDRIO_TOKEN is not set and trusted-LAN mode is disabled for production deployments; the server requires accounts (set XANDRIO_ALLOW_TRUSTED_LAN=1 to opt in).');
}
const RATE_LIMIT_WINDOW = positiveInteger(process.env.RATE_LIMIT_WINDOW, 60_000);
const RATE_LIMIT_MAX = positiveInteger(process.env.RATE_LIMIT_MAX, 60);
const CONCURRENCY_LIMITS = Object.freeze({
  auth: positiveInteger(process.env.XANDRIO_CONCURRENCY_AUTH, 8),
  search: positiveInteger(process.env.XANDRIO_CONCURRENCY_SEARCH, 4),
  upload: positiveInteger(process.env.XANDRIO_CONCURRENCY_UPLOAD, 2),
  metadata: positiveInteger(process.env.XANDRIO_CONCURRENCY_METADATA, 2),
  cover: positiveInteger(process.env.XANDRIO_CONCURRENCY_COVER, 2),
  tts: positiveInteger(process.env.XANDRIO_CONCURRENCY_TTS, 8),
  voice: positiveInteger(process.env.XANDRIO_CONCURRENCY_VOICE, 1),
  download: positiveInteger(process.env.XANDRIO_CONCURRENCY_DOWNLOAD, 2)
});
const SESSION_TTL_HOURS = positiveInteger(process.env.XANDRIO_SESSION_TTL_HOURS, 30 * 24);
const SESSION_TTL_MS = Math.min(SESSION_TTL_HOURS * 60 * 60 * 1000, 90 * 24 * 60 * 60 * 1000, DEFAULT_SESSION_TTL_MS * 3);
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const accountsStore = createAccountsStore({ filePath: ACCOUNTS_FILE, jsonStore });
const accountSessionStore = createSessionStore({ filePath: SESSIONS_FILE, jsonStore, ttlMs: SESSION_TTL_MS });
const calibreAccessStore = createCalibreAccessStore({
  filePath: path.join(DATA_DIR, 'calibre-connections.json'),
  jsonStore,
  // Fails closed for a deleted account, and refuses a token issued before the
  // account's last password change (see accountCredentialsFrom).
  accountCredentials: accountCredentialsFrom(accountsStore)
});
const authRoutes = createAuthRoutes({
  token: XANDRIO_TOKEN,
  sessionTtlMs: SESSION_TTL_MS,
  accounts: accountsStore,
  sessionStore: accountSessionStore,
  calibreAccess: calibreAccessStore,
  allowTrustedLan: TRUSTED_LAN_ALLOWED
});
// Runs ahead of the rate limiter and the auth gate so a forged cross-site
// request is refused before it can consume a rate-limit slot or a session.
app.use(createCsrfMiddleware());
app.use(createRateLimitMiddleware({ windowMs: RATE_LIMIT_WINDOW, max: RATE_LIMIT_MAX }));
const requestConcurrencyLimiter = createConcurrencyLimitMiddleware({
  groups: defaultConcurrencyGroups(CONCURRENCY_LIMITS)
});
app.use(requestConcurrencyLimiter);
app.post('/api/auth/login', authRoutes.login);
app.post('/api/auth/logout', authRoutes.logout);
app.get('/api/auth/status', authRoutes.status);
app.use(createAuthMiddleware({
  token: XANDRIO_TOKEN,
  accounts: accountsStore,
  sessionStore: accountSessionStore,
  sessionTtlMs: SESSION_TTL_MS,
  allowTrustedLan: TRUSTED_LAN_ALLOWED
}));
app.post('/api/auth/change-password', authRoutes.changePassword);
app.get('/api/auth/sessions', authRoutes.listSessions);
app.post('/api/auth/sessions/revoke', authRoutes.revokeSession);
app.post('/api/auth/sessions/revoke-others', authRoutes.revokeOtherSessions);
registerAccountRoutes(app, { accounts: accountsStore, sessionStore: accountSessionStore, calibreAccess: calibreAccessStore, requireAdmin });

app.get('/sw.js', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Service-Worker-Allowed', '/');
  next();
});
app.get('/manifest.webmanifest', (req, res, next) => {
  res.type('application/manifest+json');
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.get('/.well-known/assetlinks.json', (req, res) => {
  const packageName = process.env.TWA_PACKAGE_NAME;
  const fingerprints = (process.env.TWA_SHA256_CERT_FINGERPRINTS || '')
    .split(',')
    .map(fingerprint => fingerprint.trim())
    .filter(Boolean);

  if (!packageName || fingerprints.length === 0) {
    return res.status(404).json({ error: 'Trusted Web Activity asset links are not configured.' });
  }

  res.type('application/json');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.json([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: packageName,
      sha256_cert_fingerprints: fingerprints
    }
  }]);
});
app.use(express.static('public', {
  setHeaders: (res, filePath) => {
    if (/\.(html|js)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-store');
    }
  }
}));

// Data directories
const RUNTIME_DIR = path.join(DATA_DIR, 'runtime');
const IMPORT_CLAIMS_DIR = path.join(DATA_DIR, 'import-claims');
const BOOKS_FILE = path.join(DATA_DIR, 'books.json');
const booksStore = createBooksStore({ filePath: BOOKS_FILE, jsonStore, maxBackups: 5 });
const POSITIONS_FILE = path.join(DATA_DIR, 'positions.json');
const PLAYBACK_HEALTH_FILE = path.join(DATA_DIR, 'playback-health.json');
const CLIENT_TELEMETRY_FILE = path.join(DATA_DIR, 'client-telemetry.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const ANNAS_AUTH_FILE = path.join(DATA_DIR, 'annas-auth.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const BOOKMARKS_FILE = path.join(DATA_DIR, 'bookmarks.json');
const CHAPTER_TRANSITIONS_FILE = path.join(DATA_DIR, 'chapter-transitions.json');
const SHELVES_FILE = path.join(DATA_DIR, 'shelves.json');
const CLIENT_SETTINGS_FILE = path.join(DATA_DIR, 'client-settings.json');
const LISTENING_QUEUE_FILE = path.join(DATA_DIR, 'listening-queues.json');
const BOOK_DELETIONS_FILE = path.join(DATA_DIR, 'book-deletions.json');
const CUSTOM_VOICES_FILE = path.join(DATA_DIR, 'custom-voices.json');
const NARRATOR_CHECK_FILE = path.join(DATA_DIR, 'narrator-check.json');
const PRONUNCIATIONS_FILE = path.join(DATA_DIR, 'pronunciations.json');
const BOOK_GUIDE_JOBS_FILE = path.join(DATA_DIR, 'book-guide-jobs.json');
const BOOK_GUIDE_CONFIG_FILE = path.join(DATA_DIR, 'book-guide-config.json');
const BOOK_GUIDE_CERTIFICATION_FILE = path.join(DATA_DIR, 'book-guide-certification.json');
const BOOK_GUIDE_CREDENTIALS_FILE = path.join(DATA_DIR, 'book-guide-provider.json');
const BOOK_GUIDE_ARTIFACT_DIR = path.join(CACHE_DIR, 'book-guides');
// Irreplaceable stores fail closed: every jsonStore.load/save/update of these
// paths — from this file or any module handed jsonStore — throws on a corrupt,
// misshapen, or missing-after-init file instead of resetting it to defaults.
const userDataStores = registerUserDataStores({
  jsonStore,
  files: {
    positions: POSITIONS_FILE,
    shelves: SHELVES_FILE,
    bookmarks: BOOKMARKS_FILE,
    listeningQueues: LISTENING_QUEUE_FILE,
    users: USERS_FILE,
    clientSettings: CLIENT_SETTINGS_FILE,
    settings: SETTINGS_FILE,
    pronunciations: PRONUNCIATIONS_FILE,
    bookDeletions: BOOK_DELETIONS_FILE,
    customVoices: CUSTOM_VOICES_FILE
  }
});
// Existing installs predate the .initialized markers. A clean read backfills
// one, so prime every store now: a file deleted later then fails closed even
// if no request touched it first. Failures surface through /ready.
Promise.all(userDataStores.map(store => store.load().catch(error => {
  console.error(`User data store ${store.filePath} is unavailable: ${error.message}`);
}))).catch(() => {});
const searchCoverService = createSearchCoverService({
  cacheDir: path.join(CACHE_DIR, 'search-covers'),
  audibleCoverProxy: process.env.AUDIBLE_COVER_PROXY_URL,
  getDimensions: getJpegDimensions,
  fetchCoverByISBN,
  fetchCoverByOpenLibraryWorkKey,
  fetchCoverFromGutenbergId,
  fetchCoverFromGoogleBooks,
  inspectVisualQuality: inspectCoverVisualQuality,
  resolveOpenLibraryIdentity
});
// bookId -> token of the deletion that owns the guard.
const deletedBookIds = new Map();
const bookMutationLocks = createBookMutationLocks();

// A deletion guard is retired when the same id is deliberately imported again,
// or when the deletion that set it finishes its deferred sweeps. Count-based
// eviction lets a burst of unrelated deletes resurrect old generation intents
// while they are still capable of writing artifacts.
function rememberDeletedBookId(bookId) {
  const token = { bookId };
  deletedBookIds.set(bookId, token);
  return token;
}

// Each deletion retires only its own guard. A re-import and a second delete
// inside the first delete's sweep window replace the token, so the first
// delete's last sweep must not clear the guard the second delete relies on.
function retireDeletedBookId(bookId, token) {
  if (token && deletedBookIds.get(bookId) === token) deletedBookIds.delete(bookId);
}

const bookArtifactCleaner = createBookArtifactCleaner({
  cacheDir: CACHE_DIR,
  fs,
  invalidateChapterCache,
  isBookDeleted: bookId => deletedBookIds.has(bookId),
  // Re-check the authoritative catalog under the same per-book lock used by
  // imports, then retire the in-memory guard only after the final sweep has
  // settled.
  bookStillExists: async bookId => {
    try {
      const books = await loadJSON(BOOKS_FILE, {});
      return Boolean(books?.[bookId]);
    } catch (err) {
      // On a read failure, treat the book as present: skipping a sweep leaves
      // recoverable orphans, while sweeping wrongly destroys a live book.
      console.warn(`book sweep existence check failed for ${bookId}:`, err.message);
      return true;
    }
  },
  withSweepLock: (bookId, task) => bookMutationLocks.withBookMutationLock(bookId, task),
  onSweepsComplete: retireDeletedBookId
});

// Unified 500 response lives in lib/http-error.js so route modules without
// dependency injection share the exact same semantics (dead-response guards,
// server-side logging, no err.message leak). Kept under the same local name
// so the DI wiring and __test exports below are untouched.
const { sendServerError } = require('./lib/http-error');

// Legacy settings are read only to report whether there is a local key to remove.
function getAnnasConfig() {
  let localKey = false;
  try {
    const saved = JSON.parse(fsSync.readFileSync(ANNAS_AUTH_FILE, 'utf8'));
    localKey = typeof saved?.secretKey === 'string' && Boolean(saved.secretKey);
  } catch { /* No readable local key. */ }
  return { keySource: localKey ? 'settings' : (process.env.ANNAS_SECRET_KEY ? 'environment' : null) };
}

function bookRecordOpenLibraryFields(identity) {
  const confidenceLevel = String(identity?.confidence?.level || '').toLowerCase();
  if (!identity?.openLibraryWorkKey || !['high', 'medium'].includes(confidenceLevel)) return {};
  return {
    openLibraryWorkKey: identity.openLibraryWorkKey,
    openLibraryEditionKey: identity.openLibraryEditionKey,
    isbn: identity.isbn?.length ? identity.isbn : undefined,
    metadataConfidence: identity.confidence
      ? {
          source: 'openlibrary',
          score: identity.confidence.score,
          level: identity.confidence.level
        }
      : undefined
  };
}

function trustedOpenLibraryWorkKey(book) {
  const workKey = String(book?.openLibraryWorkKey || '').trim();
  if (!workKey) return '';

  const confidence = book?.metadataConfidence;
  if (!confidence) return workKey;
  if (String(confidence.source || '').toLowerCase() !== 'openlibrary') return '';
  return ['high', 'medium'].includes(String(confidence.level || '').toLowerCase())
    ? workKey
    : '';
}

function openLibraryValidationPayload(identity) {
  if (!identity) return undefined;
  return {
    workKey: identity.openLibraryWorkKey,
    editionKey: identity.openLibraryEditionKey,
    confidence: identity.confidence?.score || 0,
    level: identity.confidence?.level || 'low',
    matchedFrom: identity.matchedFrom,
    warnings: identity.warnings || []
  };
}

function cleanBookDescription(value) {
  const cleaned = stripHTML(String(value || ''))
    .replace(/[*_`]+/g, '')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s*([•—–])\s*/g, ' $1 ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned || /^undefined|null$/i.test(cleaned)) return undefined;
  return cleaned;
}

function publishedYearFromMetadata(metadataDate, fallbackYear) {
  if (!metadataDate) return fallbackYear;
  const year = new Date(metadataDate).getFullYear();
  return Number.isInteger(year) && year >= 1000 && year <= 2999 ? year : fallbackYear;
}

function isAcceptableFallbackMatch(candidate, expected, expectedOpenLibrary) {
  return fallbackCompatibility({
    ...expected,
    openLibraryWorkKey: expectedOpenLibrary?.openLibraryWorkKey || expected?.openLibraryWorkKey,
    metadataConfidence: expectedOpenLibrary?.confidence || expected?.metadataConfidence
  }, candidate).safe;
}

function hasQueryTerm(query, pattern) {
  return pattern.test(String(query || '').toLowerCase());
}

function withTimeout(promise, timeoutMs, fallbackValue, label) {
  let timeoutId;
  const timeout = new Promise(resolve => {
    timeoutId = setTimeout(() => {
      console.warn(`${label} timed out after ${timeoutMs}ms`);
      resolve(fallbackValue);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

const mossNano = require('./lib/moss-nano-tuning');
const AVAILABLE_VOICES = [
  ...mossNano.voices,
  // Natural (Multilingual) — highest quality
  { id: 'en-US-AndrewMultilingualNeural', name: 'Andrew', gender: 'Male', language: 'English', accent: 'US', depth: 'Warm', provider: 'Edge', tags: ['Warm', 'Confident'], tier: 'natural', top: true },
  { id: 'en-US-AvaMultilingualNeural', name: 'Ava', gender: 'Female', language: 'English', accent: 'US', depth: 'Expressive', provider: 'Edge', tags: ['Expressive', 'Caring'], tier: 'natural' },
  { id: 'en-US-BrianMultilingualNeural', name: 'Brian', gender: 'Male', language: 'English', accent: 'US', depth: 'Lively', provider: 'Edge', tags: ['Approachable', 'Casual'], tier: 'natural' },
  { id: 'en-US-EmmaMultilingualNeural', name: 'Emma', gender: 'Female', language: 'English', accent: 'US', depth: 'Clear', provider: 'Edge', tags: ['Cheerful', 'Clear'], tier: 'natural' },
  { id: 'en-AU-WilliamMultilingualNeural', name: 'William', gender: 'Male', language: 'English', accent: 'AU', depth: 'Warm', provider: 'Edge', tags: ['Warm', 'Australian'], tier: 'natural' },
  // The older single-language Neural pipeline (Aria, Christopher, Guy, Jenny,
  // Michelle, Roger, and the en-GB/en-AU Neural voices) is deliberately not
  // exposed: the Multilingual voices above are the same personas on Edge's
  // newest generation, and everything else audibly trails them.
  // Local Chatterbox Turbo voices. Requires m4-server/chatterbox-server.py and a local voice reference.
  { id: 'chatterbox:brick-scott', name: 'Brick Scott', gender: 'Male', language: 'English', accent: 'US', depth: 'Deep', provider: 'Chatterbox', tags: ['Local', 'US', 'Audiobook', 'Premium'], tier: 'chatterbox', top: true, pairedInstantVoice: 'kokoro:am_onyx' },
  // Local Kokoro voices. Requires m4-server/kokoro-server.py to be running.
  { id: 'kokoro:af_alloy', name: 'Kokoro Alloy', gender: 'Female', language: 'English', accent: 'US', depth: 'Clear', provider: 'Kokoro', tags: ['Local', 'US', 'Clear'], tier: 'kokoro' },
  { id: 'kokoro:af_aoede', name: 'Kokoro Aoede', gender: 'Female', language: 'English', accent: 'US', depth: 'Expressive', provider: 'Kokoro', tags: ['Local', 'US', 'Melodic'], tier: 'kokoro' },
  { id: 'kokoro:af_heart', name: 'Kokoro Heart', gender: 'Female', language: 'English', accent: 'US', depth: 'Warm', provider: 'Kokoro', tags: ['Local', 'Warm'], tier: 'kokoro', top: true },
  { id: 'kokoro:af_bella', name: 'Kokoro Bella', gender: 'Female', language: 'English', accent: 'US', depth: 'Expressive', provider: 'Kokoro', tags: ['Local', 'Expressive'], tier: 'kokoro', top: true },
  { id: 'kokoro:af_jessica', name: 'Kokoro Jessica', gender: 'Female', language: 'English', accent: 'US', depth: 'Expressive', provider: 'Kokoro', tags: ['Local', 'US', 'Engaging'], tier: 'kokoro' },
  { id: 'kokoro:af_kore', name: 'Kokoro Kore', gender: 'Female', language: 'English', accent: 'US', depth: 'Lively', provider: 'Kokoro', tags: ['Local', 'US', 'Bright'], tier: 'kokoro' },
  { id: 'kokoro:af_nicole', name: 'Kokoro Nicole', gender: 'Female', language: 'English', accent: 'US', depth: 'Warm', provider: 'Kokoro', tags: ['Local', 'US', 'Soft'], tier: 'kokoro' },
  { id: 'kokoro:af_nova', name: 'Kokoro Nova', gender: 'Female', language: 'English', accent: 'US', depth: 'Lively', provider: 'Kokoro', tags: ['Local', 'US', 'Modern'], tier: 'kokoro' },
  { id: 'kokoro:af_river', name: 'Kokoro River', gender: 'Female', language: 'English', accent: 'US', depth: 'Warm', provider: 'Kokoro', tags: ['Local', 'US', 'Smooth'], tier: 'kokoro' },
  { id: 'kokoro:af_sarah', name: 'Kokoro Sarah', gender: 'Female', language: 'English', accent: 'US', depth: 'Clear', provider: 'Kokoro', tags: ['Local', 'US', 'Professional'], tier: 'kokoro' },
  { id: 'kokoro:af_sky', name: 'Kokoro Sky', gender: 'Female', language: 'English', accent: 'US', depth: 'Lively', provider: 'Kokoro', tags: ['Local', 'US', 'Bright'], tier: 'kokoro' },
  { id: 'kokoro:am_adam', name: 'Kokoro Adam', gender: 'Male', language: 'English', accent: 'US', depth: 'Deep', provider: 'Kokoro', tags: ['Local', 'US', 'Deep'], tier: 'kokoro', top: true },
  { id: 'kokoro:am_echo', name: 'Kokoro Echo', gender: 'Male', language: 'English', accent: 'US', depth: 'Clear', provider: 'Kokoro', tags: ['Local', 'US', 'Clear'], tier: 'kokoro' },
  { id: 'kokoro:am_eric', name: 'Kokoro Eric', gender: 'Male', language: 'English', accent: 'US', depth: 'Deep', provider: 'Kokoro', tags: ['Local', 'US', 'Authoritative'], tier: 'kokoro' },
  { id: 'kokoro:am_fenrir', name: 'Kokoro Fenrir', gender: 'Male', language: 'English', accent: 'US', depth: 'Deep', provider: 'Kokoro', tags: ['Local', 'US', 'Powerful'], tier: 'kokoro' },
  { id: 'kokoro:am_liam', name: 'Kokoro Liam', gender: 'Male', language: 'English', accent: 'US', depth: 'Warm', provider: 'Kokoro', tags: ['Local', 'US', 'Friendly'], tier: 'kokoro' },
  { id: 'kokoro:am_michael', name: 'Kokoro Michael', gender: 'Male', language: 'English', accent: 'US', depth: 'Clear', provider: 'Kokoro', tags: ['Local', 'US', 'Clear'], tier: 'kokoro', top: true },
  { id: 'kokoro:am_onyx', name: 'Kokoro Onyx', gender: 'Male', language: 'English', accent: 'US', depth: 'Deep', provider: 'Kokoro', tags: ['Local', 'US', 'Deep'], tier: 'kokoro' },
  { id: 'kokoro:am_puck', name: 'Kokoro Puck', gender: 'Male', language: 'English', accent: 'US', depth: 'Lively', provider: 'Kokoro', tags: ['Local', 'US', 'Playful'], tier: 'kokoro' },
  { id: 'kokoro:am_santa', name: 'Kokoro Santa', gender: 'Male', language: 'English', accent: 'US', depth: 'Classic', provider: 'Kokoro', tags: ['Local', 'US', 'Character'], tier: 'kokoro' },
  { id: 'kokoro:bf_alice', name: 'Kokoro Alice', gender: 'Female', language: 'English', accent: 'UK', depth: 'Classic', provider: 'Kokoro', tags: ['Local', 'UK', 'Refined'], tier: 'kokoro' },
  { id: 'kokoro:bf_emma', name: 'Kokoro Emma', gender: 'Female', language: 'English', accent: 'UK', depth: 'Classic', provider: 'Kokoro', tags: ['Local', 'UK', 'Proper'], tier: 'kokoro' },
  { id: 'kokoro:bf_isabella', name: 'Kokoro Isabella', gender: 'Female', language: 'English', accent: 'UK', depth: 'Warm', provider: 'Kokoro', tags: ['Local', 'UK', 'Elegant'], tier: 'kokoro' },
  { id: 'kokoro:bf_lily', name: 'Kokoro Lily', gender: 'Female', language: 'English', accent: 'UK', depth: 'Clear', provider: 'Kokoro', tags: ['Local', 'UK', 'Clear'], tier: 'kokoro' },
  { id: 'kokoro:bm_lewis', name: 'Kokoro Lewis', gender: 'Male', language: 'English', accent: 'UK', depth: 'Deep', provider: 'Kokoro', tags: ['Local', 'UK', 'Deep'], tier: 'kokoro' },
  { id: 'kokoro:bm_fable', name: 'Kokoro Fable', gender: 'Male', language: 'English', accent: 'UK', depth: 'Expressive', provider: 'Kokoro', tags: ['Local', 'UK', 'Story'], tier: 'kokoro' },
  { id: 'kokoro:bm_george', name: 'Kokoro George', gender: 'Male', language: 'English', accent: 'UK', depth: 'Classic', provider: 'Kokoro', tags: ['Local', 'UK', 'Classic'], tier: 'kokoro', top: true },
  { id: 'kokoro:bm_daniel', name: 'Kokoro Daniel', gender: 'Male', language: 'English', accent: 'UK', depth: 'Clear', provider: 'Kokoro', tags: ['Local', 'UK', 'Clear'], tier: 'kokoro' },
  ...[
    ['zf_xiaoxiao', 'Xiaoxiao'], ['zf_xiaobei', 'Xiaobei'],
    ['zm_yunjian', 'Yunjian'], ['zm_yunxi', 'Yunxi']
  ].map(([id, name]) => ({
    id: `kokoro:${id}`, name: `Kokoro ${name}`, gender: id.startsWith('zm_') ? 'Male' : 'Female',
    language: 'Chinese', languageCode: 'zh', accent: 'Mandarin', provider: 'Kokoro',
    tags: ['Local', 'Mandarin'], tier: 'kokoro'
  })),
].map(voice => {
  if (isKokoroVoice(voice.id)) {
    return {
      ...voice,
      kokoroProfile: normalizeKokoroProfile(),
      preferredChunkSize: getKokoroChunkSize(voice.id)
    };
  }
  if (isChatterboxVoice(voice.id)) {
    return {
      ...voice,
      chatterboxProfile: normalizeChatterboxProfile(),
      preferredChunkSize: getChatterboxChunkSize(voice.id)
    };
  }
  return voice;
});

const DEFAULT_EDGE_VOICE = 'en-US-AndrewMultilingualNeural';
const DEFAULT_VOICE = process.env.XANDRIO_DEFAULT_VOICE || DEFAULT_EDGE_VOICE;
const DEFAULT_CHUNK_SIZE = 4000;
const SAMPLE_TEXT = 'The morning sun cast golden light through the library windows, illuminating rows of leather-bound books that lined the walls from floor to ceiling.';
const VOICE_SAMPLES_DIR = path.join(CACHE_DIR, 'voice-samples');
// Number('250MB') is NaN, and every `size > NaN` test is false — so a typo in
// a byte-limit env var silently removed the limit instead of failing loudly.
// Any value that is not a positive finite number falls back to the default.
function byteLimitFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  console.warn(`Ignoring invalid ${name}="${raw}"; using default ${fallback} bytes`);
  return fallback;
}

const MAX_BOOK_UPLOAD_SIZE = byteLimitFromEnv('MAX_BOOK_UPLOAD_SIZE_BYTES', 250 * 1024 * 1024);
const LARGE_BOOK_WARNING_SIZE = byteLimitFromEnv('LARGE_BOOK_WARNING_SIZE_BYTES', 50 * 1024 * 1024);
const XBOOK_DELETE_SOURCE_AFTER_EXTRACT = process.env.XBOOK_DELETE_SOURCE_AFTER_EXTRACT !== 'false';
const XBOOK_VERSION = 2;
const SUPPORTED_BOOK_FORMATS = new Set([
  'epub',
  'mobi',
  'prc',
  'azw',
  'azw3',
  'pdf'
]);
const EBOOK_SEARCH_FORMATS = ['epub', 'mobi', 'azw3'];
const SEARCH_FORMATS = [...EBOOK_SEARCH_FORMATS, 'pdf'];
const standardEbooks = createStandardEbooksProvider();
const opds = createOpdsProvider({
  id: 'opds',
  label: process.env.OPDS_LABEL || 'OPDS',
  feedUrl: process.env.OPDS_FEED_URL,
  username: process.env.OPDS_USER,
  password: process.env.OPDS_PASSWORD,
  requiresAuth: process.env.OPDS_REQUIRE_AUTH === 'true',
  timeoutMs: process.env.OPDS_TIMEOUT_MS,
  downloadTimeoutMs: process.env.OPDS_DOWNLOAD_TIMEOUT_MS
});
const searchProviders = createSearchProviderRegistry({
  downloadDir: CACHE_DIR,
  zlibrary,
  gutenberg,
  internetArchive,
  webCatalogs: require('./lib/search-providers/web-catalogs'),
  opds,
  standardEbooks,
  searchFormats: SEARCH_FORMATS,
  sourceTimeoutMs: positiveInteger(process.env.SEARCH_SOURCE_TIMEOUT_MS, 12000),
  withTimeout
});
const BOOK_MIME_TYPES = new Map([
  ['application/epub+zip', 'epub'],
  ['application/x-epub', 'epub'],
  ['application/x-epub+zip', 'epub'],
  ['application/x-mobipocket-ebook', 'mobi'],
  ['application/vnd.amazon.ebook', 'azw'],
  ['application/pdf', 'pdf']
]);

function readJsonSnapshotSync(filePath, defaultValue) {
  try {
    return JSON.parse(fsSync.readFileSync(filePath, 'utf8'));
  } catch {
    return defaultValue;
  }
}

function normalizeCustomVoiceRegistry(registry) {
  return {
    voices: Array.isArray(registry?.voices) ? registry.voices.filter(voice =>
      voice && typeof voice.id === 'string' && typeof voice.name === 'string'
    ) : []
  };
}

function snapshotFileIdentitySync(filePath) {
  try {
    const { mtimeMs, size } = fsSync.statSync(filePath);
    return { mtimeMs, size };
  } catch {
    return null;
  }
}

let settingsSnapshot = readJsonSnapshotSync(SETTINGS_FILE, {});
let customVoiceRegistrySnapshot = normalizeCustomVoiceRegistry(
  readJsonSnapshotSync(CUSTOM_VOICES_FILE, { voices: [] })
);
let narratorCheckSnapshot = readJsonSnapshotSync(NARRATOR_CHECK_FILE, {});
const snapshotFileIdentities = new Map([
  [SETTINGS_FILE, snapshotFileIdentitySync(SETTINGS_FILE)],
  [CUSTOM_VOICES_FILE, snapshotFileIdentitySync(CUSTOM_VOICES_FILE)],
  [NARRATOR_CHECK_FILE, snapshotFileIdentitySync(NARRATOR_CHECK_FILE)]
]);
const snapshotRefreshErrorFiles = new Set();
const FILE_IDENTITY_CACHE_TTL_MS = 250;
const fileIdentityCache = new Map();

function sameSnapshotFileIdentity(left, right) {
  return left?.mtimeMs === right?.mtimeMs && left?.size === right?.size;
}

function logSnapshotRefreshErrorOnce(filePath, err) {
  if (snapshotRefreshErrorFiles.has(filePath)) return;
  snapshotRefreshErrorFiles.add(filePath);
  console.error(`Failed to refresh JSON snapshot ${filePath}:`, err.message);
}

async function refreshSettingsSnapshots({
  settingsFile = SETTINGS_FILE,
  customVoicesFile = CUSTOM_VOICES_FILE
} = {}) {
  const snapshots = [
    [settingsFile, {}, value => { settingsSnapshot = value || {}; }],
    [customVoicesFile, { voices: [] }, value => {
      customVoiceRegistrySnapshot = normalizeCustomVoiceRegistry(value);
    }],
    [NARRATOR_CHECK_FILE, {}, value => { narratorCheckSnapshot = value; }]
  ];

  await Promise.all(snapshots.map(async ([filePath, defaultValue, updateSnapshot]) => {
    try {
      const { mtimeMs, size } = await fs.stat(filePath);
      const identity = { mtimeMs, size };
      if (sameSnapshotFileIdentity(snapshotFileIdentities.get(filePath), identity)) return;

      const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
      updateSnapshot(parsed);
      snapshotFileIdentities.set(filePath, identity);
      snapshotRefreshErrorFiles.delete(filePath);
    } catch (err) {
      if (err.code === 'ENOENT') {
        // A critical store that once held data and is now missing is damage,
        // not an operator reset: keep serving the last good snapshot (writes
        // and /ready fail closed through json-store) rather than defaults.
        if (jsonStore.criticalStoreFor(filePath) && await jsonStore.hasMarker(filePath)) {
          logSnapshotRefreshErrorOnce(filePath, err);
          return;
        }
        // An external delete is an operator action: reset to defaults instead
        // of serving a stale snapshot indefinitely. Identity cleared so a
        // recreated file is picked up on the next tick.
        updateSnapshot(structuredClone(defaultValue));
        snapshotFileIdentities.delete(filePath);
        snapshotRefreshErrorFiles.delete(filePath);
        return;
      }
      logSnapshotRefreshErrorOnce(filePath, err);
    }
  }));
}

const settingsSnapshotRefreshInterval = setInterval(() => {
  refreshSettingsSnapshots();
}, 15_000);
settingsSnapshotRefreshInterval.unref();

function readSettingsSync() {
  return settingsSnapshot;
}

function updateSettingsCache(settings) {
  settingsSnapshot = settings || {};
}

function updateCustomVoiceRegistry(registry) {
  customVoiceRegistrySnapshot = normalizeCustomVoiceRegistry(registry);
}

async function loadCustomVoiceRegistry() {
  return customVoiceRegistrySnapshot;
}

function customVoiceEntries(registry) {
  return (registry?.voices || []).map(voice => ({
    id: `chatterbox:${voice.id}`,
    name: voice.name,
    gender: 'Custom',
    language: 'English',
    accent: 'Custom',
    depth: 'Custom',
    provider: 'Chatterbox',
    tags: ['Cloned'],
    tier: 'chatterbox',
    custom: true,
    pairedInstantVoice: voice.pairedInstantVoice || DEFAULT_INSTANT_VOICE,
    createdAt: voice.createdAt
  }));
}

// Progressive premium audio: every premium (Chatterbox) voice pairs with an
// instant Kokoro voice matched for gender/character continuity. Playback
// starts on the instant voice; chapters upgrade to premium in the background.
const DEFAULT_INSTANT_VOICE = process.env.PREMIUM_INSTANT_VOICE || 'kokoro:am_onyx';

function getInstantVoiceFor(voiceId) {
  const catalog = availableVoiceEntries();
  const entry = registeredVoiceEntries().find(v => v.id === voiceId);
  if (!isPreparedVoice(entry)) return null;
  const language = v => v.languageCode || ({ English: 'en', Chinese: 'zh', Japanese: 'ja' }[v.language]) || v.language;
  const candidates = catalog.filter(v => !isPreparedVoice(v) && language(v) === language(entry) && speaksFor(v.id, narratorCheckSnapshot));
  const paired = entry.pairedInstantVoice || (isChatterboxVoice(voiceId) ? DEFAULT_INSTANT_VOICE : null);
  return candidates.find(v => v.id === paired)?.id ||
    candidates.find(v => v.gender === entry.gender && isKokoroVoice(v.id))?.id ||
    candidates.find(v => v.gender === entry.gender)?.id || candidates[0]?.id || null;
}

function isPremiumVoiceActive(bookId) {
  if (isRecordingId(bookId)) return false;
  return isPreparedVoice(registeredVoiceEntries().find(v => v.id === getActiveVoice(bookId)));
}

function isPreparedVoice(voice) { return voice?.tier === 'premium' || voice?.tier === 'chatterbox'; }

function getActiveInstantVoice(bookId) {
  return getInstantVoiceFor(getActiveVoice(bookId));
}

function isPremiumPrepEnabled() {
  return readSettingsSync().premiumPrepEnabled !== false;
}

const ALLOWED_VOICE_PROVIDERS = parseVoiceProviders(process.env.XANDRIO_VOICE_PROVIDERS);

function availableVoiceEntries() {
  return filterVoicesByProvider(
    registeredVoiceEntries()
      .filter(v => !mossNano.isMossNanoVoice(v.id) || mossNano.enabled()),
    ALLOWED_VOICE_PROVIDERS
  );
}

function registeredVoiceEntries() { return [...AVAILABLE_VOICES, ...customVoiceEntries(customVoiceRegistrySnapshot)]; }

async function getAvailableVoices() {
  return availableVoiceEntries().map(voice => ({ ...voice,
    ...(isPreparedVoice(voice) ? { pairedInstantVoice: getInstantVoiceFor(voice.id) } : {}),
    variantKey: getTTSVariantKeyForVoice(voice.id)
  }));
}

// What a reader may newly choose. A narrator whose language failed the last
// check stays available to the books that already use it: their finished audio
// plays, and the language may only need a repair.
async function getOfferedVoices() {
  return (await getAvailableVoices()).filter(voice => speaksFor(voice.id, narratorCheckSnapshot));
}

function getChatterboxRefVersionSync(voiceId) {
  if (!isChatterboxVoice(voiceId)) return null;
  const localId = String(voiceId).slice('chatterbox:'.length);
  return customVoiceRegistrySnapshot.voices.find(voice => voice.id === localId)?.refVersion || null;
}

const narrationRuntime = createNarrationRuntime({
  rootDir: __dirname,
  dataDir: DATA_DIR,
  chatterboxVoiceDir: CHATTERBOX_VOICE_DIR,
  process: {
    rawSpawn: spawn,
    kill: process.kill.bind(process),
    execFileSync
  },
  timers: { setTimeout, clearTimeout },
  healthClient: { fetch, AbortController },
  output: { stdout: process.stdout, stderr: process.stderr }
});

const narrationEngines = createNarrationEngineRegistry({
  defaultChunkSize: DEFAULT_CHUNK_SIZE,
  defaultConcurrency: 2,
  chatterboxRefVersion: getChatterboxRefVersionSync,
  lifecycleBindings: narrationRuntime.lifecycleBindings()
});

async function getFileIdentity(filePath) {
  const now = Date.now();
  const cached = fileIdentityCache.get(filePath);
  if (cached && cached.expiresAt > now) {
    return cached.identity;
  }

  const stat = await fs.stat(filePath);
  const identity = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ino: stat.ino,
    ctimeMs: stat.ctimeMs
  };
  fileIdentityCache.set(filePath, {
    identity,
    expiresAt: now + FILE_IDENTITY_CACHE_TTL_MS
  });
  return identity;
}

function invalidateFileIdentity(filePath) {
  if (filePath) fileIdentityCache.delete(filePath);
}

function getTTSVariantKey(bookId) {
  return narrationEngines.forVoice(getActiveVoice(bookId)).variantKey;
}

function getTTSVariantKeyForVoice(voice) {
  return narrationEngines.forVoice(voice || DEFAULT_VOICE).variantKey;
}

function getChunkSizeForVoice(voiceId) {
  return narrationEngines.forVoice(voiceId || DEFAULT_VOICE).chunkSize;
}

function getSplitPolicyForVoice(voiceId) {
  return narrationEngines.forVoice(voiceId || DEFAULT_VOICE).splitPolicy;
}

function getActiveChunkSize() {
  return getChunkSizeForVoice(getActiveVoice());
}

let mossNanoModelsUnavailable = false;
function mossNanoKnownUninstalled() {
  return mossNanoModelsUnavailable || narrationRuntime.mossNanoStatusHint() === 'models-uninstalled';
}
// Whether the operator's provider allowlist (XANDRIO_VOICE_PROVIDERS) admits
// a registered voice. The allowlist outranks every saved choice: no book pin
// or global selection may send text to an excluded provider.
function voiceProviderAllowed(voiceId) {
  return filterVoicesByProvider(registeredVoiceEntries().filter(entry => entry.id === voiceId),
    ALLOWED_VOICE_PROVIDERS).length > 0;
}

// A book's narrator pin, or null when it names a voice that is no longer
// registered (a deleted clone) or whose provider the allowlist excludes; the
// book then inherits the global narrator. A transiently disabled Nano worker
// does not void the pin, but a voice that does not exist cannot narrate, and a
// later clone that reuses its id is not the voice the reader chose.
function bookNarrationPin(settings, bookId) {
  const saved = bookId ? settings.bookNarration?.[bookId] : null;
  if (!saved?.voiceId) return null;
  return voiceProviderAllowed(saved.voiceId) ? saved : null;
}

// Startup sweep: delete every book pin whose provider the allowlist excludes,
// so the stored settings match what playback serves.
async function dropExcludedBookPins() {
  if (!ALLOWED_VOICE_PROVIDERS) return 0;
  let dropped = 0;
  const settings = await updateJSON(SETTINGS_FILE, current => {
    for (const [bookId, narration] of Object.entries(current.bookNarration || {})) {
      const known = registeredVoiceEntries().some(entry => entry.id === narration?.voiceId);
      if (!known || voiceProviderAllowed(narration.voiceId)) continue;
      delete current.bookNarration[bookId];
      dropped += 1;
    }
    return dropped ? current : jsonStore.SKIP_SAVE;
  });
  if (dropped) updateSettingsCache(settings);
  return dropped;
}

function getBookNarration(bookId) {
  if (isRecordingId(bookId)) return { bookId, voiceId: 'recorded', voiceName: 'Recorded audiobook',
    premiumActive: false, fallbackPolicy: 'wait', inherited: false };
  const settings = readSettingsSync();
  const saved = bookNarrationPin(settings, bookId);
  const voiceId = saved?.voiceId || getActiveVoice();
  const voice = registeredVoiceEntries().find(entry => entry.id === voiceId);
  return {
    bookId,
    voiceId, voiceName: voice?.name || voiceId, premiumActive: isPreparedVoice(voice),
    fallbackPolicy: saved?.fallbackPolicy || 'wait',
    inherited: !saved?.voiceId
  };
}

function getActiveVoice(bookId) {
  const settings = readSettingsSync();
  const pin = bookNarrationPin(settings, bookId);
  if (pin) return pin.voiceId;
  const selected = settings.voice || DEFAULT_VOICE;
  if (!mossNano.isMossNanoVoice(selected) && voiceProviderAllowed(selected)) return selected;
  const uninstalled = mossNanoKnownUninstalled();
  const available = availableVoiceEntries().filter(v => !uninstalled || !mossNano.isMossNanoVoice(v.id));
  if (available.some(v => v.id === selected)) return selected;
  // Keep the saved preference for re-enable; expose the temporary fallback
  // through /api/voices so the UI never silently presents it as Nano.
  const speaking = available.filter(v => speaksFor(v.id, narratorCheckSnapshot));
  return speaking.find(v => v.id === DEFAULT_VOICE)?.id || speaking.find(v => !isPreparedVoice(v))?.id ||
    speaking[0]?.id || available[0]?.id || selected;
}

function getTTSConcurrency() {
  try {
    return narrationEngines.forVoice(getActiveVoice()).concurrency;
  } catch {
    return narrationEngines.forVoice(DEFAULT_VOICE).concurrency;
  }
}

// Playback priority: target immediate, its playback buffer ahead of any
// chapter look-ahead, the rest background (lib/playback-runway.js).
const getChapterGenerationPriority = playbackChunkPriority;

function startProviderServersForVoice(voice) {
  return narrationEngines.start(voice);
}

let xbookStore;
let chapterRebuildService;
const repairPdfPages = createJevPdfRepair({
  enabled: process.env.XANDRIO_JEV_REPAIRS_ENABLED === 'true',
  acknowledged: process.env.XANDRIO_JEV_EXTERNAL_TEXT_ACKNOWLEDGED === 'true',
  apiKey: process.env.AI_GATEWAY_API_KEY || ''
});
const bookDocument = createBookDocument({
  supportedFormats: SUPPORTED_BOOK_FORMATS,
  largeBookWarningSize: LARGE_BOOK_WARNING_SIZE,
  getFileIdentity,
  invalidateFileIdentity,
  getXBookStore: () => xbookStore
});
// Only import transactions may send repair excerpts externally. Playback,
// cache misses and artifact rebuilding use the ordinary local document service.
const importBookDocument = createBookDocument({
  supportedFormats: SUPPORTED_BOOK_FORMATS,
  largeBookWarningSize: LARGE_BOOK_WARNING_SIZE,
  getFileIdentity,
  invalidateFileIdentity,
  getXBookStore: () => xbookStore,
  extractPdfChapters: source => extractPdfChapters(source, { repairPages: repairPdfPages })
});

function getBookFormatFromName(fileName) {
  return bookDocument.getFormatFromName(fileName);
}

function getBookFormat(file) {
  if (!file) return false;
  const fileName = (file.originalname || '').trim().toLowerCase();
  const mimeType = (file.mimetype || '').trim().toLowerCase();
  return getBookFormatFromName(fileName) || BOOK_MIME_TYPES.get(mimeType) || '';
}

function isSupportedBookUpload(file) {
  return !!getBookFormat(file);
}

// The document module routes through this store only when it receives an XBook
// path. The late binding avoids a construction cycle: the store itself uses
// the module to create artifacts from source documents.
xbookStore = createXBookStore({
  cacheDir: CACHE_DIR,
  xbookVersion: XBOOK_VERSION,
  deleteSourceAfterExtract: XBOOK_DELETE_SOURCE_AFTER_EXTRACT,
  getFileIdentity,
  invalidateFileIdentity,
  extractBookMetadata: bookDocument.extractMetadata,
  extractBookChapters: bookDocument.extractChapters,
  extractMobiCover: (sourcePath, _format, outputPath) => bookDocument.extractCover(sourcePath, outputPath),
  getBookFormatFromName
});

const {
  isXBookPath,
  getXBookPath,
  invalidateXBookArtifactCache,
  writeXBookArtifact,
  shouldDiscardSourceAfterExtract
} = xbookStore;

async function removeFileIfExists(filePath) {
  if (!filePath) return;
  try {
    await fs.unlink(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

async function removeUploadedFile(filePath) {
  if (typeof filePath !== 'string') return false;
  const filename = path.basename(filePath);
  if (!/^upload_[a-f0-9-]{36}\.(?:epub|mobi|prc|azw|azw3|pdf)$/i.test(filename)) return false;
  const uploadPath = path.join(CACHE_DIR, filename);
  if (path.resolve(filePath) !== path.resolve(uploadPath)) return false;
  await removeFileIfExists(uploadPath);
  return true;
}

async function getFileSize(filePath) {
  const stats = await fs.stat(filePath);
  return stats.size;
}

async function normalizeBookFile(inputPath, originalName, bookId) {
  const inputFormat = getBookFormatFromName(originalName) || getBookFormatFromName(inputPath);
  if (!inputFormat) {
    throw new Error(`Unsupported book format: ${path.extname(originalName || inputPath) || 'unknown'}`);
  }

  const sourceSize = await getFileSize(inputPath);
  const finalPath = path.join(CACHE_DIR, `${bookId}.${inputFormat}`);

  if (path.resolve(inputPath) !== path.resolve(finalPath)) {
    await removeFileIfExists(finalPath);
    await fs.rename(inputPath, finalPath);
  }

  return {
    finalPath,
    filename: path.basename(finalPath),
    originalFormat: inputFormat.toUpperCase(),
    convertedToEpub: false,
    resized: false,
    largeSource: sourceSize > LARGE_BOOK_WARNING_SIZE,
    originalSize: sourceSize,
    finalSize: await getFileSize(finalPath)
  };
}

async function inferGutenbergIdFromBook(bookPath, context = {}) {
  const direct = String(context.gutenbergId || context.hash || '').match(/(?:^pg-|gutenberg\.org\/ebooks\/)(\d+)/i)?.[1];
  if (direct) return direct;

  const metadataText = JSON.stringify(context.metadata || {});
  const metadataMatch = metadataText.match(/(?:gutenberg\.org\/ebooks\/|ebooks\/|pg)(\d{2,})/i);
  if (metadataMatch) return metadataMatch[1];

  if (getBookFormatFromName(bookPath) !== 'epub') return undefined;

  try {
    const { stdout } = await execFileAsync('unzip', ['-Z', '-1', bookPath], { timeout: 5000 });
    const entries = stdout.split(/\r?\n/).filter(Boolean);
    for (const entry of entries) {
      const match = entry.match(/(?:^|\/)(\d{2,})\/(?:content\.opf|toc\.ncx|0\.html|1\.html)$/i);
      if (match) return match[1];
    }
  } catch {}

  try {
    const { stdout } = await execFileAsync('unzip', ['-p', bookPath], { timeout: 5000, maxBuffer: 1024 * 1024 });
    const contentMatch = stdout.match(/gutenberg\.org\/ebooks\/(\d{2,})|Project Gutenberg EBook #?(\d{2,})/i);
    if (contentMatch) return contentMatch[1] || contentMatch[2];
  } catch {}

  return undefined;
}

function isOnlyMissingTocValidation(validation) {
  return validation && !validation.valid &&
    Array.isArray(validation.errors) &&
    validation.errors.length > 0 &&
    validation.errors.every(error => /No table of contents/i.test(error));
}

async function maybeRelaxMissingTocValidation(bookPath, validation, context = {}) {
  if (!isOnlyMissingTocValidation(validation)) return validation;
  const gutenbergId = context.gutenbergId || await inferGutenbergIdFromBook(bookPath, context);
  const publisher = String(context.metadata?.publisher || '').toLowerCase();
  if (!gutenbergId && !publisher.includes('project gutenberg')) return validation;

  try {
    const chapters = await (context.extractChapters || extractBookChapters)(bookPath);
    const contentValidation = assessExtractedContent(chapters, {
      format: getBookFormatFromName(bookPath) || 'epub'
    });
    if (!contentValidation.valid) return validation;
    return {
      ...validation,
      valid: true,
      errors: [],
      warnings: [
        ...(validation.warnings || []),
        'Missing EPUB table of contents, but Project Gutenberg content passed chapter validation.'
      ],
      content: contentValidation
    };
  } catch {
    return validation;
  }
}

function validatedLibraryCoverInfo(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  let contentType = null;
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 &&
      buffer[buffer.length - 2] === 0xff && buffer[buffer.length - 1] === 0xd9) {
    contentType = 'image/jpeg';
  } else if (buffer.length >= 33 && buffer.subarray(0, 8).equals(PNG_SIGNATURE) &&
      buffer.subarray(12, 16).equals(Buffer.from('IHDR')) &&
      buffer.subarray(-PNG_IEND_CHUNK.length).equals(PNG_IEND_CHUNK)) {
    contentType = 'image/png';
  }
  if (!contentType) return null;

  try {
    const dimensions = getJpegDimensions(buffer);
    const ratio = dimensions ? dimensions.width / dimensions.height : 0;
    if (!dimensions || dimensions.width < 96 || dimensions.height < 128 || ratio < 0.42 || ratio > 1.12) return null;
    return { contentType, dimensions };
  } catch {
    return null;
  }
}

const DISPLAY_COVER_MIN_WIDTH = 300;
const DISPLAY_COVER_MIN_HEIGHT = 400;

function isDisplayQualityCover(cover) {
  const dimensions = cover?.dimensions;
  return Boolean(dimensions &&
    dimensions.width >= DISPLAY_COVER_MIN_WIDTH &&
    dimensions.height >= DISPLAY_COVER_MIN_HEIGHT);
}

async function readValidatedLibraryCover(coverPath) {
  try {
    const buffer = await fs.readFile(coverPath);
    const info = validatedLibraryCoverInfo(buffer);
    return info ? { ...info, buffer } : null;
  } catch {
    return null;
  }
}

async function ensureBookCover(book, options = {}) {
  const coverPath = options.coverPath || path.join(CACHE_DIR, `${book.id}_cover.jpg`);
  const force = Boolean(options.force);
  if (!force) {
    const existing = await readValidatedLibraryCover(coverPath);
    if (existing) {
      const hasAlternative = Boolean(
        book?.gutenbergId || trustedOpenLibraryWorkKey(book) ||
        ((book?.sourceFormat || getBookFormatFromName(book?.path || book?.filename) || '').toLowerCase() === 'epub' && book?.path)
      );
      if (isDisplayQualityCover(existing) || !hasAlternative) return coverPath;
    }
    await removeFileIfExists(coverPath);
  }

  const bookFormat = (book.sourceFormat || getBookFormatFromName(book.path || book.filename) || '').toLowerCase();
  // A previous resolver may have cached a different edition. For that
  // one-time check, the existing cover is the fallback. Do not replace it
  // with a thumbnail, a blank binding scan or another catalog guess.
  const checkEditionOnly = options.cachedCover && !force && needsEmbeddedCoverCheck(book);
  const steps = Array.isArray(options.steps)
    ? options.steps
    : coverSourceSteps(book, bookFormat, force);
  let fallback = null;

  for (const step of steps) {
    if (checkEditionOnly && step.id !== 'embedded') continue;
    await removeFileIfExists(coverPath);
    const coverExtracted = await step.fetch(coverPath);
    if (step.id === 'embedded') book.embeddedCoverChecked = true;
    if (!coverExtracted) continue;
    const candidate = await readValidatedLibraryCover(coverPath);
    if (!candidate) {
      console.warn(`[cover] ${step.label} produced an invalid cover; trying the next source`);
      await removeFileIfExists(coverPath);
      continue;
    }
    const pixels = candidate.dimensions.width * candidate.dimensions.height;
    if (isDisplayQualityCover(candidate)) {
      const visualQuality = await inspectCoverVisualQuality(coverPath);
      if (visualQuality.lowInformation) {
        if (!fallback || fallback.qualityRank < 1 ||
            (fallback.qualityRank === 1 && pixels > fallback.pixels)) {
          fallback = { buffer: candidate.buffer, source: step.id, pixels, qualityRank: 1 };
        }
        console.log(`[cover] ${step.label} is visually low-information; looking for a meaningful source`);
        continue;
      }
    }
    if (!isDisplayQualityCover(candidate)) {
      if (!fallback || fallback.qualityRank < 2 ||
          (fallback.qualityRank === 2 && pixels > fallback.pixels)) {
        fallback = { buffer: candidate.buffer, source: step.id, pixels, qualityRank: 2 };
      }
      console.log(`[cover] ${step.label} is only ${candidate.dimensions.width}x${candidate.dimensions.height}; looking for a sharper source`);
      continue;
    }
    book.coverPath = coverPath;
    book.coverSource = step.id;
    console.log(`[cover] Selected ${step.label} cover for "${book.title}"`);
    return coverPath;
  }

  if (fallback && !checkEditionOnly) {
    await fs.writeFile(coverPath, fallback.buffer);
    book.coverPath = coverPath;
    book.coverSource = fallback.source;
    console.log(`[cover] No meaningful display-quality cover found; retained best available fallback for "${book.title}"`);
    return coverPath;
  }
  return undefined;
}

function selectedSearchCoverDescriptor(book) {
  const source = book?.downloadSource || book?.sourceProvenance?.provider;
  if (!book?.id || !source || source === 'upload') return null;
  return {
    source,
    hash: book.id,
    title: book.searchedTitle || book.title,
    author: book.searchedAuthor || book.author,
    language: book.language,
    sourcePageUrl: book.sourceProvenance?.sourceUrl,
    gutenbergId: book.gutenbergId,
    iaIdentifier: source === 'internetarchive' ? book.sourceProvenance?.itemId : undefined,
    openLibraryWorkKey: trustedOpenLibraryWorkKey(book) || undefined,
    openLibraryEditionKey: trustedOpenLibraryWorkKey(book) ? book.openLibraryEditionKey : undefined,
    isbn: book.isbn
  };
}

async function copySelectedSearchCover(book, outputPath) {
  const descriptor = selectedSearchCoverDescriptor(book);
  if (!descriptor) return false;
  const registered = searchCoverService.register(descriptor);
  return Boolean(registered && await searchCoverService.copyTo(registered.key, outputPath));
}

function coverSourceSteps(book, bookFormat, force = false) {
  const steps = [];
  const openLibraryWorkKey = trustedOpenLibraryWorkKey(book);
  const hasCatalogIdentity = Boolean(book.gutenbergId || openLibraryWorkKey);
  const embedded = bookFormat === 'epub' && book.path
    ? { id: 'embedded', label: 'embedded EPUB', fetch: outputPath => extractCover(book.path, outputPath) }
    : null;
  const selectedSearchCover = !force && !hasCatalogIdentity && selectedSearchCoverDescriptor(book)
    ? { id: 'selected-search-result', label: 'selected search result', fetch: outputPath => copySelectedSearchCover(book, outputPath) }
    : null;
  const trustedCatalog = [
    book.gutenbergId
      ? { id: 'gutenberg', label: 'Project Gutenberg', fetch: outputPath => fetchCoverFromGutenbergId(book.gutenbergId, outputPath) }
      : null,
    openLibraryWorkKey
      ? { id: 'openlibrary-work', label: 'Open Library work', fetch: outputPath => fetchCoverByOpenLibraryWorkKey(openLibraryWorkKey, outputPath) }
      : null
  ].filter(Boolean);
  const genericCatalog = [
    { id: 'openlibrary-search', label: 'Open Library search', fetch: outputPath => fetchCoverFromOpenLibrary(book.title, book.author, outputPath) },
    { id: 'google-books', label: 'Google Books', fetch: outputPath => fetchCoverFromGoogleBooks(book.title, book.author, outputPath) }
  ].filter(Boolean);

  // A work can group many translations. The EPUB identifies the edition
  // the reader actually imported, regardless of how it arrived.
  if (embedded) steps.push(embedded);
  if (selectedSearchCover) steps.push(selectedSearchCover);
  steps.push(...trustedCatalog);
  steps.push(...genericCatalog);
  return steps;
}

// An automatic refresh that cannot find a better cover finds the same one on
// the next library view. Without a recheck interval, books with only a small
// or embedded cover re-ran the network search on every view forever, and the
// shared refresh gate turned the overflow into 503/429 cover failures.
const COVER_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;

function coverRecentlyChecked(book, now = Date.now()) {
  const checkedAt = Date.parse(book?.coverCheckedAt || '');
  return Number.isFinite(checkedAt) && now - checkedAt < COVER_RECHECK_MS;
}

const AUTOMATIC_COVER_SOURCES = new Set([
  '', 'openlibrary-work', 'openlibrary-search', 'google-books', 'gutenberg', 'selected-search-result'
]);

function needsEmbeddedCoverCheck(book) {
  return !book.embeddedCoverChecked && AUTOMATIC_COVER_SOURCES.has(book.coverSource || '') &&
    book.path && getBookFormatFromName(book.path) === 'epub';
}

function shouldRefreshCachedCover(book, force = false, cachedCover = null) {
  if (!book) return false;
  const source = String(book.coverSource || '');
  if (cachedCover && (source === 'manual' || source === 'calibre')) return false;
  // A downloaded EPUB can have a full-size blank binding as its fallback.
  // Recheck the embedded image first when due so real artwork still wins.
  const uploaded = book.downloadSource === 'upload' || book.sourceProvenance?.provider === 'upload';
  if (source === 'embedded' && uploaded && isDisplayQualityCover(cachedCover)) return false;
  if (force) return true;
  if (cachedCover && needsEmbeddedCoverCheck(book)) return true;
  if (cachedCover && coverRecentlyChecked(book)) return false;
  const openLibraryWorkKey = trustedOpenLibraryWorkKey(book);
  if (book.openLibraryWorkKey && !openLibraryWorkKey && source === 'openlibrary-work') return true;
  const hasCatalogIdentity = Boolean(book.gutenbergId || openLibraryWorkKey);
  if (!hasCatalogIdentity) return false;
  if ((!source && !book.embeddedCoverChecked) || source === 'embedded') return true;
  return Boolean(cachedCover && !isDisplayQualityCover(cachedCover));
}

// Every cache/ path one import candidate may create: the download (or the
// upload temp), the canonical source normalizeBookFile renames it to, the
// extracted artifact and the cover.
function importCandidatePaths({ id, originalName, sourcePath, acquirePath }) {
  const paths = [];
  for (const input of [sourcePath, acquirePath]) {
    if (input && path.dirname(path.resolve(input)) === CACHE_DIR) paths.push(path.resolve(input));
  }
  if (!requestGuardIsSafeBookId(id)) return paths;
  for (const name of [originalName, sourcePath, acquirePath]) {
    const format = name && getBookFormatFromName(name);
    if (format) paths.push(path.join(CACHE_DIR, `${id}.${format}`));
  }
  paths.push(getXBookPath(id), canonicalBookCoverPath(id));
  return paths;
}

// Limit optional catalog traffic independently from active imports. Do not
// retain the book lock during a remote lookup or overwrite a newer record.
const importDetailsGate = new ConcurrencyGate(CONCURRENCY_LIMITS.metadata, { name: 'import-details' });
async function enrichAfterImport(record, seed) {
  const release = importDetailsGate.tryAcquire();
  if (!release) return;
  try {
    const details = await enrichBookMetadata(seed.title, seed.author);
    await updateJSON(BOOKS_FILE, books => {
      const book = books[record.id];
      if (!book || book.addedAt !== record.addedAt || book.title !== record.title ||
          book.author !== record.author || book.metadataRefreshed || book.calibre) return jsonStore.SKIP_SAVE;
      const patch = {};
      if (!book.description && details.description) patch.description = cleanBookDescription(details.description);
      if (!book.publisher && details.publisher) patch.publisher = details.publisher;
      if (!book.publishedDate && details.publishedDate) patch.publishedDate = details.publishedDate;
      if (!book.subjects?.length && details.subjects?.length) patch.subjects = details.subjects;
      if (!Object.keys(patch).length) return jsonStore.SKIP_SAVE;
      Object.assign(book, patch);
    });
  } finally {
    release();
  }
}

const bookImporter = createBookImporter({
  normalizeBook: ({ sourcePath, originalName, id }) => normalizeBookFile(sourcePath, originalName, id),
  // An alternative download candidate is probed by writing it to its own
  // canonical cache path. Without this check, probing an alternative whose id
  // happens to belong to an already-imported book destroyed that book's source
  // file. assertImportTargetAvailable throws on a collision; the importer wants
  // a predicate.
  // The importer also asks this for the primary id, so no caller can make it
  // normalize over, take ownership of, or delete a live book's files.
  isImportTargetAvailable: (id, addedBy) =>
    assertImportTargetAvailable(id, addedBy).then(() => true).catch(() => false),
  importClaims: createImportClaims({ directory: IMPORT_CLAIMS_DIR }),
  importPaths: importCandidatePaths,
  // Validation, the quality check and persistence use the import document
  // service, so one import extracts each candidate once.
  document: {
    validateBook: importBookDocument.validateBook,
    validateExtractedChapters: importBookDocument.validateExtractedChapters,
    extractMetadata: importBookDocument.extractMetadata,
    extractChapters: importBookDocument.extractChapters,
    getChaptersCached: bookDocument.getChaptersCached
  },
  checkChapterQuality,
  relaxValidation: (bookPath, validation, context) =>
    maybeRelaxMissingTocValidation(bookPath, validation, { ...context, extractChapters: importBookDocument.extractChapters }),
  shouldDiscardSourceAfterExtract,
  createArtifact: writeXBookArtifact,
  writeArtifactData: (artifactPath, artifact) =>
    writeFileAtomic(artifactPath, JSON.stringify(artifact)),
  assessExtractedContent,
  proveArtifactRecovery,
  metadata: {
    resolveSeed: resolveMetadataSeed,
    enrich: enrichBookMetadata,
    enrichAfterImport,
    trustedTitle: trustedEnrichedTitle,
    isGarbageTitle,
    isGarbageAuthor,
    resolveIdentity: identity => resolveOpenLibraryIdentity(identity, { timeoutMs: 5000 }),
    assessConfidence: input => assessMetadataConfidence({
      ...input,
      openLibrary: openLibraryValidationPayload(input.openLibrary)
    }),
    buildValidation: buildImportValidationReport,
    canonicalWorkKey,
    openLibraryFields: bookRecordOpenLibraryFields,
    cleanDescription: cleanBookDescription,
    normalizeAuthor: normalizeAuthorForDisplay,
    publishedYear: publishedYearFromMetadata
  },
  inferGutenbergId: inferGutenbergIdFromBook,
  // Preserve an uploaded EPUB's own cover. Other artwork is already loaded
  // by the shared cover endpoint when the shelf or player requests it.
  ensureBookCover: async book => {
    if (book.downloadSource !== 'upload' || getBookFormatFromName(book.path) !== 'epub') return;
    const steps = coverSourceSteps(book, 'epub', false).filter(step => step.id === 'embedded');
    return ensureBookCover(book, { steps });
  },
  persistBook: async record => {
    let existingBook = null;
    await updateJSON(BOOKS_FILE, books => {
      existingBook = findDuplicateBook(books, record);
      if (existingBook) return jsonStore.SKIP_SAVE;
      books[record.id] = record;
    });
    return { existingBook };
  },
  removeFile: removeFileIfExists,
  afterPersist: async (record, bookPath, { chapters } = {}) => {
    // The import and playback document services differ only in optional PDF
    // page repair. For every other source format the import's chapters are
    // exactly what playback would extract, so the first open and the audio
    // warmup reuse them instead of extracting the book again.
    if (chapters && getBookFormatFromName(bookPath) !== 'pdf') {
      await bookDocument.primeExtractedChapters(bookPath, chapters).catch(() => false);
    }
    if (!PREGENERATE_ON_IMPORT) return;
    console.log(`Warming starting chapter for ${record.id}`);
    warmImportedBookAudio(record.id, bookPath).catch(error => {
      console.error(`Failed to warm starting chapter:`, error);
    });
  }
});

async function probeAudioDurationSeconds(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'quiet',
      '-show_entries', 'format=duration',
      '-of', 'csv=p=0',
      filePath
    ], { timeout: 10000 });
    const seconds = Number(String(stdout || '').trim());
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null;
  }
}

async function recordMeasuredChapterDuration({ bookId, chapterIndex, outputPath }) {
  const seconds = await probeAudioDurationSeconds(outputPath);
  if (!Number.isFinite(seconds) || seconds <= 0) return;

  await updateJSON(BOOKS_FILE, (books) => {
    const book = books[bookId];
    if (!book) return jsonStore.SKIP_SAVE;
    const durations = Array.isArray(book.chapterDurations) ? book.chapterDurations.slice() : [];
    if (Math.abs((Number(durations[chapterIndex]) || 0) - seconds) < 0.25) return jsonStore.SKIP_SAVE;
    durations[chapterIndex] = seconds;
    book.chapterDurations = durations;
    if (Number.isInteger(book.chapterCount) && book.chapterCount > 0) {
      const measured = durations.slice(0, book.chapterCount);
      if (measured.length === book.chapterCount && measured.every(value => Number.isFinite(value) && value > 0)) {
        book.totalDuration = measured.reduce((sum, value) => sum + value, 0);
      }
    }
  });
}

// Initialize TTS queue and chunked TTS system
const bookGuideModelConcurrency = positiveInteger(process.env.XANDRIO_BOOK_GUIDE_MODEL_CONCURRENCY, 4);
const generationScheduler = new GenerationScheduler({
  capacities: { gpu: 1, 'book-guide-network': bookGuideModelConcurrency }
});
const generationJournal = new GenerationJournal(path.join(DATA_DIR, 'generation-state.json'));
const premiumVariantTtsWorkers = new Map();
let pronunciationService = null;
const transformNarrationText = async ({ text, bookId, ...context }) => pronunciationService
  ? pronunciationService.apply(text, bookId, context)
  : text;
async function splitTransformedNarration({ text, bookId, chapterIndex, language, chunkSize, textTransform = transformNarrationText, splitter } = {}) {
  const transformed = await textTransform({ text, bookId, chapterIndex, language });
  return splitter ? splitter(transformed, chunkSize) : chunkedTTS.planChunks(transformed, chunkSize, null, { language });
}
async function validateRecordedNarrationVariant({ variantKey, voice }) {
  if (typeof voice !== 'string' || !voice) {
    return { compatible: false, error: 'Recovery record has no voice identity' };
  }
  const voices = mossNano.isMossNanoVoice(voice) ? registeredVoiceEntries() : await getAvailableVoices();
  const validation = narrationEngines.validateRecordedVariant({
    voice,
    variantKey,
    availableVoiceIds: voices.map(candidate => candidate.id)
  });
  return { ...validation, paused: validation.compatible && mossNano.isMossNanoVoice(voice) &&
    (mossNanoKnownUninstalled() || !availableVoiceEntries().some(v => v.id === voice)) };
}
const ttsQueue = new TTSQueue({
  maxConcurrent: 2,
  maxConcurrentProvider: getTTSConcurrency,
  cacheDir: CACHE_DIR,
  defaultVoice: DEFAULT_VOICE,
  generationScheduler
});
const chunkedTTS = new ChunkedTTS(CACHE_DIR, ttsQueue, {
  variantKeyProvider: getTTSVariantKey,
  voiceProvider: getActiveVoice,
  outputFormatProvider: () => getTtsOutputFormatForVoice(getActiveVoice()),
  chunkSizeProvider: getActiveChunkSize,
  splitPolicyProvider: () => getSplitPolicyForVoice(getActiveVoice()),
  textTransform: transformNarrationText,
  onChapterConcatenated: recordMeasuredChapterDuration,
  generationJournal,
  validateRecoveryEntry: validateRecordedNarrationVariant
});

// Second instance scoped to the paired instant voice. Shares the queue and
// cache dir; its variant key (and therefore all file names) follow the
// instant voice, so instant and premium audio never collide.
const instantChunkedTTS = new ChunkedTTS(CACHE_DIR, ttsQueue, {
  variantKeyProvider: () => getTTSVariantKeyForVoice(getActiveInstantVoice() || getActiveVoice()),
  voiceProvider: () => getActiveInstantVoice() || getActiveVoice(),
  outputFormatProvider: () => getTtsOutputFormatForVoice(getActiveInstantVoice() || getActiveVoice()),
  chunkSizeProvider: () => getChunkSizeForVoice(getActiveInstantVoice() || getActiveVoice()),
  splitPolicyProvider: () => getSplitPolicyForVoice(getActiveInstantVoice() || getActiveVoice()),
  textTransform: transformNarrationText,
  onChapterConcatenated: recordMeasuredChapterDuration,
  generationJournal,
  validateRecoveryEntry: validateRecordedNarrationVariant
});

// Study guides are structured artifacts, but their audio representation uses
// the same active voice, provider capacity, mastering, and cache format as book
// narration. A separate worker prevents virtual guide sections from entering
// the durable chapter-recovery journal or mutating book duration metadata.
const bookGuideNarrationTTS = new ChunkedTTS(CACHE_DIR, ttsQueue, {
  variantKeyProvider: getTTSVariantKey,
  voiceProvider: getActiveVoice,
  outputFormatProvider: () => getTtsOutputFormatForVoice(getActiveVoice()),
  chunkSizeProvider: getActiveChunkSize,
  splitPolicyProvider: () => getSplitPolicyForVoice(getActiveVoice())
});

// Generated audio is bounded by disk headroom, not by a fixed size: least
// recently used chapters are evicted when free space drops below the floor.
const audioCacheBudget = createAudioCacheBudget({
  cacheDir: CACHE_DIR,
  usageFile: path.join(DATA_DIR, 'audio-cache-usage.json'),
  jsonStore,
  workers: () => [chunkedTTS, instantChunkedTTS, bookGuideNarrationTTS, ...premiumVariantTtsWorkers.values()],
  // Every registered voice, including ones the operator currently excludes.
  currentVariantSegments: () => registeredVoiceEntries()
    .map(voice => chunkedTTS.variantSegment(getTTSVariantKeyForVoice(voice.id)))
});
// Every route that serves or prepares one chapter's audio records its use.
app.use(createAudioUseRecorder(audioCacheBudget, { isSafeBookId: requestGuardIsSafeBookId }));

// Imports write sources, artifacts and covers. Reclaim audio cache space first
// and refuse a new import only when the disk stays below the hard floor.
async function rejectWhenStorageFull(res) {
  try {
    await audioCacheBudget.ensureWritableSpace();
    return false;
  } catch (error) {
    if (error.code !== 'INSUFFICIENT_STORAGE') {
      console.warn(`Storage admission check failed: ${error.message}`);
      return false;
    }
    res.status(507).json({ error: error.message, code: error.code });
    return true;
  }
}

// Every import path writes through the importer, so storage admission is
// enforced here rather than per route.
async function importWithStorageAdmission(command, progress) {
  try {
    await audioCacheBudget.ensureWritableSpace();
  } catch (error) {
    // An unavailable disk probe must not become an import outage. Refuse
    // only when the hard-floor condition is known.
    if (error.code !== 'INSUFFICIENT_STORAGE') {
      console.warn(`Storage admission check failed: ${error.message}`);
    } else {
      throw new BookImportError(error.message, {
        statusCode: error.status,
        response: { error: error.message, code: error.code }
      });
    }
  }
  return bookImporter.import(command, progress);
}

function pronunciationChunkVariants() {
  const variants = [chunkedTTS, instantChunkedTTS].map(tts => {
    // Capture size and policy with the segment so every plan for this
    // variant uses the voice that was active when the sweep read it.
    const chunkSize = tts.getActiveChunkSize();
    const splitPolicy = tts.getActiveSplitPolicy();
    return {
      variantSegment: tts.currentVariantSegment(),
      // chunkedTTS is the service's primary splitter; the repair reuses its plans.
      primary: tts === chunkedTTS,
      splitIntoChunks: (text, language) => tts.planChunks(text, chunkSize, splitPolicy, { retain: false, language })
    };
  });
  return variants.filter((variant, index) => variants.findIndex(candidate => candidate.variantSegment === variant.variantSegment) === index);
}

function quiescePronunciationWorkers(item, workers) {
  return Promise.all([
    ...[...new Set(workers)].map(tts => tts.quiesceChapterAllVariants(
      item.bookId,
      item.chapterIndex,
      item.fromChunkIndexByVariant,
      0
    )),
    // A background stitch can otherwise publish the old chapter audio after
    // the repair invalidates it.
    offlinePlaybackStitcher.cancelChapter(item.bookId, item.chapterIndex)
  ]);
}

const invalidateChapterAudioCache = createCacheInvalidator(CACHE_DIR, {
  invalidateArtifact: request => ttsQueue.invalidateRenderedOutput(request)
});
pronunciationService = createPronunciationService({
  storeFile: PRONUNCIATIONS_FILE,
  jsonStore,
  loadBooks: () => loadJSON(BOOKS_FILE, {}),
  getChapters: (_bookId, book) => getChaptersCached(book.path),
  // Repair sweeps plan every affected chapter twice; keep those plans out of
  // the shared cache so listeners' resident plans survive the sweep.
  splitIntoChunks: (text, language) => chunkedTTS.planChunks(text, chunkedTTS.getActiveChunkSize(), null, { retain: false, language }),
  chunkVariants: pronunciationChunkVariants,
  beforeInvalidate: affected => Promise.all(affected.map(item => quiescePronunciationWorkers(item, [
    chunkedTTS,
    instantChunkedTTS,
    ...premiumVariantTtsWorkers.values()
  ]))),
  invalidateCache: invalidateChapterAudioCache
});

function fixedNarrationWorker(voice) {
  const variantKey = getTTSVariantKeyForVoice(voice);
  const worker = chunkedTTS.workerForVariant(variantKey, { voice, chunkSize: getChunkSizeForVoice(voice) });
  premiumVariantTtsWorkers.set(variantKey, worker);
  return worker;
}

// Cancel generation claims in every manifest plan, the journal and the queue.
// Cancelling only the queue leaves the plans owning the work, so reconcile
// would restart it.
function releaseGenerationClaimsWhere(matcher) {
  return chunkedTTS.releaseClaimsWhere(matcher, { peers: [instantChunkedTTS, bookGuideNarrationTTS] });
}

function ttsForTier(tier, bookId) {
  return bookId ? fixedNarrationWorker(voiceForTier(tier, bookId)) : (tier === 'instant' ? instantChunkedTTS : chunkedTTS);
}

function voiceForTier(tier, bookId) {
  return tier === 'instant' ? (getActiveInstantVoice(bookId) || getActiveVoice(bookId)) : getActiveVoice(bookId);
}

// The voices a playback request may pin with `voiceId`: the operator's
// provider allowlist, as for every other voice selection, plus the book's own
// narration and its instant pair. The book's voice already passed the
// allowlist; it is added so routes may pin the voice they serve while the Nano
// worker is disabled. Checking against the full registry let `?voiceId=`
// generate audio with a disabled provider.
function pinnableVoiceIds(bookVoiceId) {
  const ids = new Set(availableVoiceEntries().map(voice => voice.id).filter(id => speaksFor(id, narratorCheckSnapshot)));
  if (bookVoiceId) {
    ids.add(bookVoiceId);
    const instant = getInstantVoiceFor(bookVoiceId);
    if (instant) ids.add(instant);
  }
  return ids;
}

async function resolveNarrationContext(bookId, chapterIndex, request = null) {
  if (isRecordingId(bookId)) {
    const context = recordedNarrationContext((await booksStore.load())[bookId]);
    await requireRecordingChapter(context.tts, bookId, chapterIndex);
    return context;
  }
  const preference = getBookNarration(bookId);
  const pinnedVoice = typeof request === 'object' ? request?.voiceId : null;
  const requestedTier = typeof request === 'object' ? request?.tier : request;
  if (pinnedVoice && !pinnableVoiceIds(preference.voiceId).has(pinnedVoice)) {
    throw Object.assign(new Error('Invalid narrator'), { statusCode: 400 });
  }
  const requestedVoiceId = preference.voiceId;
  const voice = pinnedVoice || requestedVoiceId;
  const premiumActive = isPreparedVoice(registeredVoiceEntries().find(v => v.id === voice));
  const instantVoice = getInstantVoiceFor(voice);
  const premiumTts = fixedNarrationWorker(voice);
  // Capture both possible identities before the readiness await.
  const instantTts = instantVoice ? fixedNarrationWorker(instantVoice) : null;
  const ready = premiumActive && await premiumChapterReady(bookId, chapterIndex, premiumTts);
  let tier = 'active';
  if (premiumActive && !pinnedVoice && instantVoice && (requestedTier === 'instant' ||
      (!['premium', 'active'].includes(requestedTier) && preference.fallbackPolicy === 'instant' && !ready))) tier = 'instant';
  const actualVoiceId = tier === 'instant' ? instantVoice : voice;
  const tts = tier === 'instant' ? instantTts : premiumTts;
  if (premiumActive && !ready && !pinnedVoice && !['premium', 'active', 'instant'].includes(requestedTier)) kickPremiumPrep(bookId, chapterIndex);
  return Object.freeze({ bookId, requestedVoiceId, actualVoiceId, voiceId: actualVoiceId, voice: actualVoiceId,
    variantKey: String(tts.variantKeyProvider()), fallbackPolicy: preference.fallbackPolicy,
    requestedTier: requestedTier || null, tier, servedTier: premiumActive ? (tier === 'instant' ? 'instant' : 'premium') : 'instant',
    premiumActive, premiumReady: ready, instantVoice, tts });
}

// A cached manifest with error chunks can only recover through generateChapter
// (it rebuilds from disk and re-enqueues missing chunks); prioritizeChunk
// no-ops on errored chunks, so the hot paths must regenerate in that case.
function manifestNeedsResume(manifest) {
  return Boolean(manifest && chunkedTTS.manifestNeedsResume(manifest));
}


const chapterAudioPrepareJobs = new Map();
const cleanChapterAudioPrepareJobs = new Map();
const importJobs = new Map();
const IMPORT_JOB_SUBSCRIBER_LIMIT = 10;
const IMPORT_JOB_TTL_MS = 30 * 60 * 1000;
const IMPORT_JOB_TERMINAL_GRACE_MS = Number(process.env.IMPORT_JOB_TERMINAL_GRACE_MS) || 30 * 1000;
const IMPORT_JOB_TERMINAL_STATUSES = new Set(['complete', 'completed', 'failed', 'error', 'cancelled']);

function chapterPreparationAbortError(signal) {
  if (signal?.reason?.name === 'AbortError') return signal.reason;
  const error = new Error('Generation intent was retired', {
    cause: signal?.reason instanceof Error ? signal.reason : undefined
  });
  error.name = 'AbortError';
  return error;
}

function consumeChapterPreparation(record, signal, setup = async () => {}, claim = null) {
  if (signal?.aborted) return Promise.reject(chapterPreparationAbortError(signal));
  const token = { claim, signal, retire: null };
  record.consumers.add(token);
  let removeAbort = () => {};
  const aborted = new Promise((_, reject) => {
    token.retire = () => reject(chapterPreparationAbortError());
    if (!signal) return;
    const onAbort = () => reject(chapterPreparationAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    removeAbort = () => signal.removeEventListener('abort', onAbort);
  });
  const result = Promise.resolve().then(setup).then(() => record.promise);
  return Promise.race([result, aborted]).finally(() => {
    removeAbort();
    record.consumers.delete(token);
    if (!record.settled && record.consumers.size === 0 && !record.controller.signal.aborted) {
      record.controller.abort(chapterPreparationAbortError(signal));
    }
  });
}

function isLookaheadConsumer({ claim }) {
  return claim?.origin === GENERATION_ORIGIN.PLAYBACK_LOOKAHEAD
    && claim.priority === GENERATION_PRIORITY.LOOKAHEAD;
}

/**
 * Give up look-ahead on one chapter unless a listener still wants it.
 *
 * Every look-ahead request for a chapter carries the same claim, so releasing
 * the claim takes the work from all of them. Requests with a signal are
 * managed: their owner aborts them when it loses interest, so a live one means
 * the claim must stay. Requests without a signal cannot be withdrawn by their
 * caller; they end here together with the claim. Leaving one behind kept a job
 * open that nothing owned, which failed later as a stalled chapter.
 *
 * Returns whether the claim may be released.
 */
function retireChapterLookahead(bookId, chapterIndex, variantKey) {
  const key = `${bookId}:${chapterIndex}:${variantKey}`;
  const lookahead = [chapterAudioPrepareJobs, cleanChapterAudioPrepareJobs]
    .flatMap(jobs => [...(jobs.get(key)?.consumers || [])])
    .filter(isLookaheadConsumer);
  if (lookahead.some(({ signal }) => signal && !signal.aborted)) return false;
  for (const consumer of lookahead) consumer.retire?.();
  return true;
}

function closeImportJobSubscribers(job) {
  for (const subscriber of job.subscribers) {
    clearInterval(subscriber.heartbeat);
    job.listeners.delete(subscriber.listener);
    subscriber.res.end();
  }
  job.subscribers.clear();
}

function expireImportJob(job) {
  if (importJobs.get(job.id) !== job) return;
  clearTimeout(job.terminalGraceTimer);
  job.terminalGraceTimer = null;
  closeImportJobSubscribers(job);
  importJobs.delete(job.id);
}

function armImportJobExpiry(job) {
  if (job.expiryTimer || !IMPORT_JOB_TERMINAL_STATUSES.has(job.status)) return;
  job.expiryTimer = setTimeout(() => expireImportJob(job), IMPORT_JOB_TTL_MS);
  job.expiryTimer.unref?.();
}

function armImportJobTerminalGrace(job) {
  if (job.terminalGraceTimer || !job.subscribers.size || !IMPORT_JOB_TERMINAL_STATUSES.has(job.status)) return;
  job.terminalGraceTimer = setTimeout(() => {
    job.terminalGraceTimer = null;
    if (importJobs.get(job.id) === job && IMPORT_JOB_TERMINAL_STATUSES.has(job.status)) {
      closeImportJobSubscribers(job);
    }
  }, IMPORT_JOB_TERMINAL_GRACE_MS);
  job.terminalGraceTimer.unref?.();
}

const IMPORT_STEPS = [
  'Preparing source',
  'Downloading file',
  'Checking file format',
  'Reading book metadata',
  'Validating chapters',
  'Finding cover',
  'Adding to library'
];

function createImportJob({ ownerId = 'default', title = '', source = '', requestHash = null,
  jobId = crypto.randomBytes(12).toString('hex') } = {}) {
  const job = {
    id: jobId,
    ownerId: String(ownerId || 'default'),
    title: String(title || ''),
    source: String(source || ''),
    requestHash,
    cancellationRequested: false,
    status: 'running',
    step: 1,
    totalSteps: IMPORT_STEPS.length,
    label: IMPORT_STEPS[0],
    detail: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    events: [],
    listeners: new Set(),
    subscribers: new Set(),
    result: null,
    error: null,
    expiryTimer: null,
    terminalGraceTimer: null
  };
  importJobs.set(jobId, job);
  return job;
}

function importJobSnapshot(job) {
  return {
    jobId: job.id,
    title: job.title,
    source: job.source,
    requestHash: job.requestHash,
    cancellationRequested: job.cancellationRequested,
    ...(job.source === 'torbox' ? { canPlay: Boolean(job.opening && job.status === 'running' && !job.cancellationRequested) } : {}),
    ...(job.opening && job.status === 'running' ? { recording: job.recording } : {}),
    canCancel: Boolean(job.requestHash && job.status === 'running' && job.step < 7 && !job.cancellationRequested),
    status: job.status,
    step: job.step,
    totalSteps: job.totalSteps,
    label: job.label,
    detail: job.detail,
    ...(job.status === 'running' && job.step === 1 && job.transferPercent ? { transferPercent: job.transferPercent } : {}),
    ...(job.requested ? { sourceUnavailable: Boolean(job.sourceUnavailable) } : {}),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    result: job.result,
    error: job.error
  };
}

function emitImportJob(job, event, payload = {}) {
  job.updatedAt = new Date().toISOString();
  if (payload.step) {
    // A fallback is a new import attempt. Report its actual stage so a reload
    // or reconnect does not show a stale later stage with a retry label.
    job.step = payload.step;
  }
  if (payload.label) job.label = payload.label;
  if (payload.detail !== undefined) job.detail = payload.detail;
  const message = { event, data: { ...importJobSnapshot(job), ...payload } };
  job.events.push(message);
  if (job.events.length > 200) job.events.shift();
  for (const listener of job.listeners) listener(message);
  armImportJobExpiry(job);
  armImportJobTerminalGrace(job);
}

function progressForImportJob(job) {
  return (step, detail = '') => {
    if (job.cancellationRequested) throw Object.assign(new Error('Import cancelled'), { code: 'IMPORT_CANCELLED' });
    const label = IMPORT_STEPS[step - 1] || IMPORT_STEPS[0];
    // Importers often report the step name itself; showing it twice adds noise.
    emitImportJob(job, 'progress', { step, label, detail: detail === label ? '' : detail });
  };
}

function writeSseEvent(res, message) {
  res.write(`event: ${message.event}\n`);
  res.write(`data: ${JSON.stringify(message.data)}\n\n`);
}

async function requireRecordingChapter(source, bookId, chapterIndex) {
  const audioPath = source.chapterPath(bookId, chapterIndex);
  const stat = await fs.stat(audioPath).catch(() => null);
  if (!stat?.isFile() || !stat.size) throw Object.assign(new Error('Chapter not found'), { statusCode: 404 });
  return audioPath;
}

async function ensureChapterAudioPrepared(bookId, chapterIndex, options = {}) {
  const throwIfAborted = () => {
    if (!options.signal?.aborted) return;
    const error = new Error('Generation intent was retired');
    error.name = 'AbortError';
    throw error;
  };
  throwIfAborted();
  if (isRecordingId(bookId)) {
    const source = recordedNarrationContext((await booksStore.load())[bookId]);
    return requireRecordingChapter(source.tts, bookId, chapterIndex);
  }
  const clean = Boolean(options.clean);
  const priority = options.priority || 'background';
  const tier = options.tier === 'instant' ? 'instant' : 'active';
  const tts = options.tts || ttsForTier(tier, bookId);
  const voice = options.voice || voiceForTier(tier, bookId);
  const generationOrigin = options.origin || (
    priority === GENERATION_PRIORITY.DOWNLOAD
      ? GENERATION_ORIGIN.OFFLINE_DOWNLOAD
      : GENERATION_ORIGIN.PLAYBACK_CURRENT
  );
  const completeChapter = Boolean(options.completeChapter);
  const {
    chunkIndexes: playbackChunkIndexes,
    uniformPriority
  } = chapterGenerationScope({
    origin: generationOrigin,
    priority,
    completeChapter
  });
  const consumerClaim = { priority, origin: generationOrigin, requestId: options.requestId || null,
    sessionId: options.sessionId || null, chunkIndexes: playbackChunkIndexes,
    priorityForChunk: uniformPriority ? (() => priority) : getChapterGenerationPriority(0) };
  const jobs = clean ? cleanChapterAudioPrepareJobs : chapterAudioPrepareJobs;
  const key = `${bookId}:${chapterIndex}:${tts.variantKeyProvider()}`;
  // Offline packaging encodes straight from verified chunks. It may skip the
  // stitched playback file; any consumer that needs that file restores it.
  const assemble = clean || options.assemble !== false;
  // An aborted record is only unwinding; joining it would hand this caller
  // its retirement. Start a fresh record instead. The old record's cleanup
  // deletes the key only while it still owns it.
  if (jobs.has(key) && !jobs.get(key).controller.signal.aborted) {
    throwIfAborted();
    const record = jobs.get(key);
    if (assemble) record.assemble = true;
    // The same variant can be reached through two worker families (the tier
    // pools and the per-voice workers). Only the record's own worker holds the
    // manifest plan, so a joiner claims there; a claim on its own worker found
    // no manifest and was dropped, and the shared job stalled with no owner
    // once the creator's claim was released.
    const owner = record.tts || tts;
    return consumeChapterPreparation(record, options.signal, async () => {
      await owner.claimChapter?.(bookId, chapterIndex, {
        origin: generationOrigin,
        requestId: options.requestId || null,
        sessionId: options.sessionId || null
      }, priority, {
        signal: options.signal,
        chunkIndexes: playbackChunkIndexes
      });
      if (completeChapter || priority === 'download' || priority === 'lookahead') {
        const existingManifest = owner.getChapterManifest(bookId, chapterIndex);
        existingManifest?.chunks?.forEach((chunk, index) => {
          if (chunk.status !== 'ready') {
            owner.prioritizeChunk(bookId, chapterIndex, index, priority);
          }
        });
      }
    }, consumerClaim).then(outputPath => (
      // The shared job had already passed assembly when this consumer joined.
      // Its chunks are ready, so a fresh job only concatenates them.
      outputPath === null && assemble
        ? ensureChapterAudioPrepared(bookId, chapterIndex, options)
        : outputPath
    ));
  }

  const controller = new AbortController();
  const record = { controller, consumers: new Set(), settled: false, promise: null, assemble, tts };
  jobs.set(key, record);
  const jobSignal = controller.signal;
  const claimsProvider = () => [...record.consumers]
    .filter(owner => !owner.signal?.aborted)
    .map(owner => owner.claim)
    .filter(Boolean);
  const throwIfJobAborted = () => {
    if (jobSignal.aborted) throw chapterPreparationAbortError(jobSignal);
  };
  record.promise = (async () => {
    const books = await loadJSON(BOOKS_FILE, {});
    throwIfJobAborted();
    const book = books[bookId];
    if (!book) throw new Error('Book not found');

    const chapters = await getChaptersCached(book.path);
    throwIfJobAborted();
    const chapter = chapters[chapterIndex];
    if (!chapter) throw new Error('Chapter not found');

    const outputPath = clean ? tts.cleanChapterPath(bookId, chapterIndex) : tts.chapterPath(bookId, chapterIndex);
    // A stitched file is trusted as-is: chunk invalidation and text-hash
    // changes remove it (ChunkedTTS._deleteStitchedChapterAudio), so its
    // presence means its chunks are still current. Only a nonempty regular
    // file counts; an interrupted writer cannot leave one here because the
    // stitcher publishes by rename, but a zero-byte leftover must not be served.
    const existing = await fs.stat(outputPath).catch(() => null);
    if (existing?.isFile() && existing.size > 0) {
      recordMeasuredChapterDuration({ bookId, chapterIndex, outputPath })
        .catch(err => console.warn(`Existing chapter duration probe failed for ${bookId}:${chapterIndex}: ${err.message}`));
      return outputPath;
    }

    const bookLanguage = book.language || 'en';
    const firstChunkPriority = uniformPriority ? priority : 'immediate';
    let manifest = tts.getChapterManifest(bookId, chapterIndex);
    if (!manifest || manifestNeedsResume(manifest)) {
      manifest = await tts.generateChapter(bookId, chapterIndex, chapter.text, bookLanguage, priority, {
        priorityForChunk: uniformPriority
          ? (() => priority)
          : getChapterGenerationPriority(0),
        voice,
        origin: generationOrigin,
        requestId: options.requestId || null,
        sessionId: options.sessionId || null,
        chunkIndexes: playbackChunkIndexes,
        signal: jobSignal,
        claimsProvider
      });
    } else {
      throwIfJobAborted();
      await tts.claimChapter?.(bookId, chapterIndex, {
        origin: generationOrigin,
        requestId: options.requestId || null,
        sessionId: options.sessionId || null
      }, priority, {
        signal: jobSignal,
        chunkIndexes: playbackChunkIndexes
      });
      manifest.chunks.forEach((chunk, index) => {
        if (chunk.status !== 'ready') {
          const chunkPriority = uniformPriority
            ? priority
            : index === 0
              ? firstChunkPriority
              : 'background';
          tts.prioritizeChunk(bookId, chapterIndex, index, chunkPriority);
        }
      });
    }

    await tts.waitForChapter(bookId, chapterIndex, { signal: jobSignal, claimsProvider });
    throwIfJobAborted();

    const refreshed = tts.getChapterManifest(bookId, chapterIndex) || manifest;
    if (!refreshed.chunks.every(chunk => chunk.status === 'ready')) {
      throw new Error('Not all chunks are ready');
    }
    if (!record.assemble) return null;

    return clean
      ? tts.concatenateChunksClean(bookId, chapterIndex)
      : tts.concatenateChunks(bookId, chapterIndex, { signal: jobSignal });
  })().finally(() => {
    record.settled = true;
    if (jobs.get(key) === record) jobs.delete(key);
  });
  return consumeChapterPreparation(record, options.signal, undefined, consumerClaim);
}

/** The completed chapter file is the playback/preparation readiness contract. */
async function premiumChapterReady(bookId, chapterIndex, tts = ttsForTier('active', bookId)) {
  try {
    const stat = await fs.stat(tts.chapterPath(bookId, chapterIndex));
    return stat.size > 0;
  } catch {
    // Recovered chunks still need assembly. Returning false makes preparation
    // concatenate them without synthesizing their already cached audio again.
    return false;
  }
}

const PremiumAudioPrep = require('./lib/premium-audio');

async function getPremiumBookInfo(bookId) {
  const books = await loadJSON(BOOKS_FILE, {});
  const book = books[bookId];
  if (!book) throw new Error('Book not found');
  const chapters = await getChaptersCached(book.path);
  return { chapterCount: chapters.length };
}

function premiumVoiceFromVariantKey(variantKey) {
  const voice = String(variantKey || '').split(':').slice(0, 2).join(':');
  // Parse independently of current availability. The recovery validator then
  // checks the registered voice and exact revision, or pauses a disabled engine.
  const engine = narrationEngines.forVoice(voice);
  if (!['chatterbox', 'moss-nano'].includes(engine.id) || !voice.split(':')[1]) {
    throw new Error('Premium recovery record has an unsupported variant identity');
  }
  return voice;
}

function premiumChunkSizeFromVariantKey(variantKey) {
  const match = String(variantKey || '').match(/:chunk(\d+):/);
  const value = Number(match?.[1]);
  return Number.isFinite(value) && value > 0 ? value : getChunkSizeForVoice(premiumVoiceFromVariantKey(variantKey));
}

function createPremiumVariantWorker(variantKey) {
  const voice = premiumVoiceFromVariantKey(variantKey);
  const fixedTts = chunkedTTS.workerForVariant(variantKey, {
    voice,
    chunkSize: premiumChunkSizeFromVariantKey(variantKey)
  });
  premiumVariantTtsWorkers.set(variantKey, fixedTts);
  return {
    voiceId: voice,
    getBookInfo: getPremiumBookInfo,
    releaseClaims: state => fixedTts.releaseRequestClaims(state.bookId, state.jobId),
    prepareChapter: (bookId, chapterIndex, options = {}) => {
      narrationEngines.start(voice);
      return ensureChapterAudioPrepared(bookId, chapterIndex, {
        ...options,
        priority: 'background',
        tts: fixedTts,
        voice,
        origin: GENERATION_ORIGIN.PREMIUM_PREP
      });
    },
    chapterReady: async (bookId, chapterIndex) => {
      try {
        const stat = await fs.stat(fixedTts.chapterPath(bookId, chapterIndex));
        return stat.size > 0;
      } catch {
        return false;
      }
    },
    isEngineUp: () => narrationEngines.health(voice),
    startEngine: () => narrationEngines.start(voice)
  };
}

const premiumPrep = new PremiumAudioPrep({
  resolveBookVariant: bookId => isPremiumVoiceActive(bookId)
    ? { voiceId: getActiveVoice(bookId), variantKey: getTTSVariantKey(bookId) } : null,
  isEnabled: isPremiumPrepEnabled,
  isPremiumActive: isPremiumVoiceActive,
  variantKey: getTTSVariantKey,
  getBookInfo: getPremiumBookInfo,
  prepareChapter: (bookId, chapterIndex) => {
    narrationEngines.start(getActiveVoice());
    return ensureChapterAudioPrepared(bookId, chapterIndex, {
      priority: 'background',
      tier: 'active',
      origin: GENERATION_ORIGIN.PREMIUM_PREP
    });
  },
  chapterReady: premiumChapterReady,
  generationScheduler,
  stateStore: generationJournal,
  isEngineUp: () => narrationEngines.health(getActiveVoice()),
  startEngine: () => narrationEngines.start(getActiveVoice()),
  createVariantWorker: createPremiumVariantWorker,
  validateRecoveryRecord: async record => {
    const voice = premiumVoiceFromVariantKey(record.variantKey);
    return validateRecordedNarrationVariant({ variantKey: record.variantKey, voice });
  }
});

// Auto-resume: when Chatterbox comes back after an outage, re-drive
// generateChapter for every chapter whose cached manifest holds error
// chunks. The hot paths already self-heal when a client is polling
// (manifestNeedsResume); this watcher covers the no-client case — the
// desktop player stops polling after the first error, or the tab closed
// mid-generation. Idle cost is a Map walk; the health probe only runs
// while error work exists, and resume fires only on a down→up transition
// so a non-connectivity failure (e.g. truncated audio) isn't re-swept
// every tick.
const ENGINE_RESUME_POLL_MS = 15000;
// Start pessimistic: the first tick that finds error work while the engine
// is up counts as a recovery, so an outage that ends between ticks (or a
// pre-existing error at startup) still gets one resume sweep.
const lastEngineUp = new Map();

async function resumeChapterErrors(tts, voice, bookId, chapterIndex) {
  const books = await loadJSON(BOOKS_FILE, {});
  const book = books[bookId];
  if (!book || deletedBookIds.has(bookId)) return;
  const chapters = await getChaptersCached(book.path);
  const chapter = chapters[chapterIndex];
  if (!chapter) return;
  // Preserve the manifest's remaining owners; user-paused jobs own no claims.
  // Downloads retry on their own schedule, at the time the provider asked for.
  const claims = (tts.getChapterManifest(bookId, chapterIndex)?._generation?.claims || [])
    .filter(claim => claim.origin !== GENERATION_ORIGIN.OFFLINE_DOWNLOAD);
  if (claims.length === 0) return;
  // On behalf of an owner: work in no one's name would outlive them all.
  const owner = ChunkedTTS.mostUrgentClaim(claims);
  await tts.generateChapter(bookId, chapterIndex, chapter.text, book.language || 'en', owner.priority || 'background', {
    ...owner, priorityForChunk: () => 'background', voice, claims
  });
}

async function engineResumeTick() {
  const workers = new Set([chunkedTTS, instantChunkedTTS, ...premiumVariantTtsWorkers.values(),
    ...chunkedTTS.variantWorkers()]);
  const errorWork = [...workers].flatMap(tts => tts.listChaptersWithErrors().map(entry => ({
    ...entry, tts, voice: tts.getChapterManifest(entry.bookId, entry.chapterIndex)?._generation?.voice || tts.voiceProvider()
  })));
  if (errorWork.length === 0) return;
  const recovered = new Set();
  const checked = new Set();
  for (const { voice } of errorWork) {
    const engine = narrationEngines.forVoice(voice);
    if (checked.has(engine.id)) continue;
    checked.add(engine.id);
    engine.start();
    const up = await engine.health();
    if (up && !lastEngineUp.get(engine.id)) recovered.add(engine.id);
    lastEngineUp.set(engine.id, up);
  }
  for (const { tts, voice, bookId, chapterIndex } of errorWork) {
    if (!recovered.has(narrationEngines.forVoice(voice).id)) continue;
    try { await resumeChapterErrors(tts, voice, bookId, chapterIndex); }
    catch (err) { console.warn(`Auto-resume failed for ${bookId}:${chapterIndex}: ${err.message}`); }
  }
}

setInterval(() => {
  engineResumeTick().catch(err => console.warn(`Engine resume tick failed: ${err.message}`));
}, ENGINE_RESUME_POLL_MS).unref();

/**
 * Kick (or reposition) background premium prep for a book from the current
 * listening position. No-op unless a premium voice is active and the
 * "Prepare premium audio in background" setting is on.
 */
const narrationChanges = new Map();
function withNarrationLock(bookId, operation) {
  const previous = narrationChanges.get(bookId) || Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  narrationChanges.set(bookId, next);
  return next.finally(() => { if (narrationChanges.get(bookId) === next) narrationChanges.delete(bookId); });
}

async function setBookNarration(bookId, patch) {
  return withNarrationLock(bookId, async () => {
    const before = getBookNarration(bookId);
    const voiceId = patch.voiceId ?? before.voiceId;
    if (patch.voiceId !== undefined && voiceId !== before.voiceId && !(await getOfferedVoices()).some(voice => voice.id === voiceId)) {
      throw Object.assign(new Error('This narrator is not available'), { statusCode: 400 });
    }
    if (patch.voiceId !== undefined && voiceId !== before.voiceId && mossNano.isMossNanoVoice(voiceId) && mossNanoKnownUninstalled()) {
      throw Object.assign(new Error('Install the Nano voice models before selecting this narrator'), { statusCode: 503 });
    }
    const fallbackPolicy = patch.fallbackPolicy ?? (voiceId === before.voiceId ? before.fallbackPolicy : 'wait');
    if (!['wait', 'instant'].includes(fallbackPolicy)) throw Object.assign(new Error('Invalid fallback policy'), { statusCode: 400 });
    const paused = premiumPrep.getState(bookId)?.desiredState === 'paused';
    const settings = await updateJSON(SETTINGS_FILE, current => {
      current.bookNarration ||= {};
      current.bookNarration[bookId] = { voiceId, fallbackPolicy };
      return current;
    });
    updateSettingsCache(settings);
    if (before.voiceId !== voiceId) {
      await premiumPrep.stopBook(bookId, { preserveJournal: isPremiumVoiceActive(bookId) });
      // Old foreground requests keep their captured worker and are not cancelled.
      const state = premiumPrep.ensureBookPrep(bookId, 0, { desiredState: paused ? 'paused' : 'running' });
      await state?.persisted;
    }
    return getBookNarration(bookId);
  });
}

const narrationDurations = new Map();
const narrationProbeLanes = [Promise.resolve(), Promise.resolve()];
let narrationProbeLane = 0;
function probeNarrationDuration(audioPath) {
  const lane = narrationProbeLane++ % narrationProbeLanes.length;
  const pending = narrationProbeLanes[lane].catch(() => {}).then(() => probeAudioDurationSeconds(audioPath));
  narrationProbeLanes[lane] = pending;
  return pending;
}
async function getPreparationStatus(bookId, book, query = {}, options = {}) {
  const preference = getBookNarration(bookId);
  const voiceId = preference.voiceId;
  const recorded = isRecordingId(bookId);
  const tts = recorded ? recordedNarrationContext(book).tts : fixedNarrationWorker(voiceId);
  const variantKey = String(tts.variantKeyProvider());
  const chapters = await getChaptersCached(book.path);
  const playable = chapters.map(isPlayableChapter);
  const durations = await Promise.all(chapters.map(async (chapter, index) => {
    if (!playable[index]) return { ready: true, seconds: 0, estimated: false };
    const audioPath = tts.chapterPath(bookId, index);
    try {
      const stat = await fs.stat(audioPath);
      if (!stat.size) throw new Error('Empty audio');
      if (recorded) return { ready: true, seconds: chapter.estimatedDuration, estimated: false };
      const key = `${audioPath}:${stat.size}:${stat.mtimeMs}`;
      let duration = narrationDurations.get(key);
      if (!duration) {
        duration = { settled: false, value: null, error: null, promise: null };
        duration.promise = probeNarrationDuration(audioPath).then(value => {
          duration.settled = true;
          duration.value = value;
          return value;
        }, error => {
          duration.settled = true;
          duration.error = error;
          throw error;
        });
        // Background queue-status reads may not await this promise.
        void duration.promise.catch(() => {});
        narrationDurations.set(key, duration);
        if (narrationDurations.size > 10000) narrationDurations.delete(narrationDurations.keys().next().value);
      }
      if (duration.error) throw duration.error;
      const measured = options.cachedDurationsOnly
        ? (duration.settled ? duration.value : null)
        : await duration.promise;
      return { ready: true, seconds: measured ?? Math.max(0, Number(chapter.estimatedDuration) || 0), estimated: measured === null };
    } catch { return { ready: false, seconds: 0, estimated: false }; }
  }));
  const chapterIndex = Math.min(chapters.length - 1, Math.max(0, parseInt(query.chapterIndex, 10) || 0));
  const offset = Math.max(0, Number(query.offsetSeconds) || 0);
  const speed = Math.min(4, Math.max(0.5, Number(query.speed) || 1));
  let readyAudioSeconds = 0, firstUnreadyChapter = null, durationEstimated = false;
  for (let index = chapterIndex; index < chapters.length; index++) {
    if (!playable[index]) continue;
    if (!durations[index].ready) { firstUnreadyChapter = index; break; }
    readyAudioSeconds += Math.max(0, durations[index].seconds - (index === chapterIndex ? offset : 0));
    durationEstimated ||= durations[index].estimated;
  }
  const state = premiumPrep.getState(bookId);
  const selectedState = state?.variantKey === variantKey ? state : null;
  const readyChapters = durations.filter((item, index) => playable[index] && item.ready).length;
  const totalChapters = playable.filter(Boolean).length;
  const premiumActive = isPreparedVoice(registeredVoiceEntries().find(voice => voice.id === voiceId));
  return { ...preference, voiceId, voiceName: book.recordingNarrator || preference.voiceName, requestedVoiceId: voiceId, variantKey,
    enabled: !recorded && isPremiumPrepEnabled(), premiumActive, instantVoice: recorded ? null : getInstantVoiceFor(voiceId),
    status: selectedState?.desiredState === 'paused' ? 'userPaused' :
      (totalChapters > 0 && readyChapters === totalChapters ? 'ready' : selectedState?.status === 'ready' ? 'idle' : selectedState?.status || 'idle'),
    jobId: selectedState?.jobId || null, readyChapters, totalChapters,
    currentChapter: selectedState?.currentChapter ?? null, error: selectedState?.error || null,
    chapters: durations.map(item => item.ready), chapterDurations: durations,
    readyAudioSeconds, readyListeningSeconds: readyAudioSeconds / speed, firstUnreadyChapter,
    durationEstimated, chapterIndex, offsetSeconds: offset, speed };
}

function kickPremiumPrep(bookId, fromChapter) {
  try {
    if (deletedBookIds.has(bookId) || narrationChanges.has(bookId)) return;
    premiumPrep.ensureBookPrep(bookId, fromChapter);
  } catch (err) {
    console.warn(`Premium prep kick failed for ${bookId}:`, err.message);
  }
}

const playbackOrchestrator = createPlaybackOrchestrator({
  resolveNarrationContext,
  isPremiumVoiceActive,
  premiumChapterReady,
  kickPremiumPrep,
  startProviderForVoice: startProviderServersForVoice,
  activeInstantVoice: getActiveInstantVoice,
  ttsForTier,
  voiceForTier,
  manifestNeedsResume,
  generationPriority: getChapterGenerationPriority,
  waitForJob: jobId => ttsQueue.waitFor(jobId),
  ensureChapterAudio: ensureChapterAudioPrepared,
  inspectChapterAudio,
  // Continuous and HLS streams cross chapters the request path does not name.
  holdChapterAudio: (bookId, chapterIndex) => audioCacheBudget.holdForPlayback(bookId, chapterIndex),
  getChapterContext: async (bookId, chapterIndex) => {
    const books = await loadJSON(BOOKS_FILE, {});
    const book = books[bookId];
    if (!book) {
      const error = new Error('Book not found');
      error.statusCode = 404;
      throw error;
    }
    const chapters = await getChaptersCached(book.path);
    const chapter = chapters[chapterIndex];
    if (!chapter) {
      const error = new Error('Chapter not found');
      error.statusCode = 404;
      throw error;
    }
    return { book, chapter, chapters };
  },
  onBackgroundError: (error, context) => {
    // The listener moved on; nothing failed.
    if (error?.name === 'AbortError') return;
    console.error(`Look-ahead generation failed for chapter ${context.chapterIndex}:`, error);
  }
});

const playbackPrefetch = createPlaybackPrefetchCoordinator({
  getChapters: async bookId => {
    const books = await loadJSON(BOOKS_FILE, {});
    const book = books[bookId];
    if (!book || deletedBookIds.has(bookId)) return [];
    return getChaptersCached(book.path);
  },
  prepareChapter: request => ensureChapterAudioPrepared(request.bookId, request.chapterIndex, {
    priority: request.priority,
    origin: request.origin,
    sessionId: request.sessionId,
    tier: request.tier,
    // The worker playback uses for this voice, so look-ahead and playback
    // share one manifest plan for the chapter.
    tts: fixedNarrationWorker(request.voice),
    voice: request.voice,
    signal: request.signal
  }),
  cancelChapters: async request => {
    const chapterIndexes = new Set(request.chapterIndexes.filter(chapterIndex =>
      retireChapterLookahead(request.bookId, chapterIndex, request.variantKey)));
    if (chapterIndexes.size === 0) return 0;
    const cancelled = await releaseGenerationClaimsWhere(claim =>
      claim.origin === GENERATION_ORIGIN.PLAYBACK_LOOKAHEAD &&
      claim.priority === GENERATION_PRIORITY.LOOKAHEAD &&
      claim.bookId === request.bookId &&
      claim.variantKey === request.variantKey &&
      chapterIndexes.has(claim.chapterIndex)
    );
    await generationJournal.removeChaptersByIntent({
      bookId: request.bookId,
      variantKey: request.variantKey,
      origin: GENERATION_ORIGIN.PLAYBACK_LOOKAHEAD,
      priority: GENERATION_PRIORITY.LOOKAHEAD,
      chapterIndexes: [...chapterIndexes]
    });
    return cancelled;
  },
  isDeleted: bookId => deletedBookIds.has(bookId),
  onError: (error, request) => {
    console.warn(`Playback look-ahead failed for ${request.bookId}:${request.chapterIndex}: ${error.message}`);
  }
});

function observePlaybackHorizon({ bookId, chapterIndex, sessionId, voiceId, tier: requestedTier = 'active' }) {
  if (isRecordingId(bookId)) return playbackPrefetch.removeSession(sessionId);
  const tier = requestedTier === 'instant' ? 'instant' : 'active';
  const voice = voiceId || voiceForTier(tier, bookId);
  const tts = fixedNarrationWorker(voice);
  return playbackPrefetch.observe({
    bookId,
    chapterIndex,
    sessionId,
    tier,
    variantKey: String(tts.variantKeyProvider() || 'default'),
    voice,
    chunkSize: getChunkSizeForVoice(voice)
  });
}
const chapterAudioStreamer = createChapterAudioStreamer({ serveAudioFile });
const hlsAudioStreamer = createHlsAudioStreamer({
  serveAudioFile,
  // Instrumentation only. TTS scheduling is deliberately unchanged: immediate
  // work already preempts the background queue, so the exposure is one in-flight
  // chunk. This records how long a listener actually waits for first audio, and
  // whether background generation was running when they asked, so any future
  // preemption work starts from measurement rather than inference.
  backgroundWorkProbe: () => ttsQueue.hasActiveBackgroundWork(),
  onFirstSegment: details => {
    console.log(formatFirstSegmentLog(details));
  }
});

async function inspectChapterAudio(bookId, chapterIndex, options = {}) {
  const clean = Boolean(options.clean);
  const tier = isRecordingId(bookId) ? 'recorded' : options.tier === 'instant' ? 'instant' : 'active';
  const tts = options.tts || (tier === 'recorded' ? recordedNarrationContext((await booksStore.load())[bookId]).tts : ttsForTier(tier, bookId));
  const outputPath = clean ? tts.cleanChapterPath(bookId, chapterIndex) : tts.chapterPath(bookId, chapterIndex);
  let ready = false;
  let size = 0;
  try {
    const stat = await fs.stat(outputPath);
    ready = stat.size > 0;
    size = stat.size;
  } catch {}

  if (!ready && tier === 'recorded') throw Object.assign(new Error('Chapter not found'), { statusCode: 404 });
  const manifest = tts.getChapterManifest(bookId, chapterIndex);
  const totalChunks = manifest ? manifest.totalChunks : 0;
  const readyChunks = manifest ? manifest.chunks.filter(chunk => chunk.status === 'ready').length : 0;
  const errorChunks = manifest ? manifest.chunks.filter(chunk => chunk.status === 'error').length : 0;
  const preparing = (clean ? cleanChapterAudioPrepareJobs : chapterAudioPrepareJobs).has(`${bookId}:${chapterIndex}:${tts.variantKeyProvider()}`);

  const status = {
    ready,
    preparing,
    status: errorChunks > 0
      ? 'error'
      : ready
        ? 'ready'
        : preparing || readyChunks > 0
          ? 'generating'
          : 'pending',
    bookId,
    chapterIndex,
    totalChunks,
    readyChunks,
    errorChunks,
    size,
    clean,
    tier,
    variantKey: tts.variantKeyProvider(),
    url: ready ? (clean ? `/api/audio-ios/${encodeURIComponent(bookId)}/${chapterIndex}` : `/api/audio/${encodeURIComponent(bookId)}/${chapterIndex}`) : null
  };

  return status;
}

// Book Document owns chapter-cache versioning, in-flight deduplication, and
// XBook text repairs. These thin names preserve existing server callers.
async function getChaptersCached(bookPath) {
  if (isRecordingDirectory(bookPath)) return recordedChapters(bookPath);
  return bookDocument.getChaptersCached(bookPath);
}

function invalidateChapterCache(bookPath) {
  bookDocument.invalidateChapterCache(bookPath);
}

const bookGuideNarrationPrepareJobs = new Map();

async function getBookGuideNarrationStatus(bookId) {
  const artifact = await bookGuideStore.read(bookId);
  if (!artifact) {
    const error = new Error('Book guide not found');
    error.code = 'BOOK_GUIDE_NOT_FOUND';
    error.statusCode = 404;
    throw error;
  }
  const sections = buildBookGuideNarration(artifact);
  const narrationId = narrationArtifactId(bookId, artifact);
  const variantKey = String(bookGuideNarrationTTS.variantKeyProvider() || 'default');
  const progress = await Promise.all(sections.map(async (section, sectionIndex) => {
    const outputPath = bookGuideNarrationTTS.chapterPath(narrationId, sectionIndex);
    const outputReady = await fs.access(outputPath).then(() => true, () => false);
    const manifest = bookGuideNarrationTTS.getChapterManifest(narrationId, sectionIndex);
    const chunks = Array.isArray(manifest?.chunks) ? manifest.chunks : [];
    const readyParts = chunks.filter(chunk => chunk.status === 'ready').length;
    const failedParts = chunks.filter(chunk => chunk.status === 'error').length;
    const active = bookGuideNarrationPrepareJobs.has(`${narrationId}:${sectionIndex}:${variantKey}`);
    let status = 'not-started';
    if (outputReady) status = 'ready';
    else if (active && chunks.length > 0 && readyParts === chunks.length) status = 'finalizing';
    else if (active) status = 'preparing';
    else if (failedParts > 0) status = 'error';
    return {
      id: section.id,
      title: section.title,
      status,
      readyParts,
      totalParts: chunks.length
    };
  }));
  return {
    readySections: progress.filter(section => section.status === 'ready').length,
    totalSections: progress.length,
    sections: progress
  };
}

async function pruneBookGuideNarrationAudio(bookId, currentArtifact = null) {
  const prefix = narrationBookPrefix(bookId);
  const keepId = currentArtifact ? narrationArtifactId(bookId, currentArtifact) : null;
  const entries = await fs.readdir(CACHE_DIR).catch(() => []);
  const staleEntries = entries.filter(name => name.startsWith(prefix) && (!keepId || !name.startsWith(keepId)));
  const staleIds = [...new Set(staleEntries.map(name =>
    name.match(/^(guide_[a-f0-9]{12}_[a-f0-9]{12})/)?.[1]
  ).filter(Boolean))];
  for (const key of bookGuideNarrationPrepareJobs.keys()) {
    const narrationId = key.match(/^(guide_[a-f0-9]{12}_[a-f0-9]{12}):/)?.[1];
    if (narrationId?.startsWith(prefix) && narrationId !== keepId && !staleIds.includes(narrationId)) {
      staleIds.push(narrationId);
    }
  }
  staleIds.forEach(id => bookGuideNarrationTTS.cancelBook(id));
  const inFlight = [...bookGuideNarrationPrepareJobs.entries()]
    .filter(([key]) => staleIds.some(id => key.startsWith(`${id}:`)))
    .map(([, promise]) => promise);
  await Promise.allSettled(inFlight);
  const finalEntries = await fs.readdir(CACHE_DIR).catch(() => []);
  await Promise.all(finalEntries
    .filter(name => name.startsWith(prefix) && (!keepId || !name.startsWith(keepId)))
    .map(name => fs.unlink(path.join(CACHE_DIR, name)).catch(() => {})));
}

const bookGuideStore = createBookGuideStore({
  artifactDir: BOOK_GUIDE_ARTIFACT_DIR,
  configFile: BOOK_GUIDE_CONFIG_FILE,
  certificationFile: BOOK_GUIDE_CERTIFICATION_FILE,
  credentialsFile: BOOK_GUIDE_CREDENTIALS_FILE,
  jsonStore
});
const bookGuideJournal = createBookGuideJournal({
  filePath: BOOK_GUIDE_JOBS_FILE,
  jsonStore
});
const bookGuideProvider = createConfiguredBookGuideProvider({
  store: bookGuideStore,
  timeoutMs: positiveInteger(process.env.XANDRIO_BOOK_GUIDE_MODEL_TIMEOUT_MS, 180_000)
});
const bookGuideService = createBookGuideService({
  loadBook: async bookId => (await loadJSON(BOOKS_FILE, {}))[bookId] || null,
  getChapters: bookPath => getChaptersCached(bookPath),
  getSourceVersion: book => getFileIdentity(book.path),
  store: bookGuideStore,
  journal: bookGuideJournal,
  provider: bookGuideProvider,
  semanticVerifier: createJevGuideVerifier({
    enabled: process.env.XANDRIO_JEV_GUIDE_VERIFIER_ENABLED === 'true',
    acknowledged: process.env.XANDRIO_JEV_EXTERNAL_TEXT_ACKNOWLEDGED === 'true'
  }),
  scheduler: generationScheduler,
  withBookStateLock: bookMutationLocks.withBookStateLock,
  onArtifactPublished: pruneBookGuideNarrationAudio,
  onArtifactRemoved: bookId => pruneBookGuideNarrationAudio(bookId),
  maxConcurrent: 1,
  modelConcurrency: bookGuideModelConcurrency
});

async function prepareBookGuideNarrationAudio(bookId, sectionId) {
  const artifact = await bookGuideStore.read(bookId);
  if (!artifact) {
    const error = new Error('Book guide not found');
    error.code = 'BOOK_GUIDE_NOT_FOUND';
    error.statusCode = 404;
    throw error;
  }
  const sections = buildBookGuideNarration(artifact);
  const sectionIndex = sections.findIndex(section => section.id === sectionId);
  if (sectionIndex < 0) {
    const error = new Error('Study-guide narration section not found');
    error.code = 'BOOK_GUIDE_NARRATION_SECTION_NOT_FOUND';
    error.statusCode = 404;
    throw error;
  }
  const section = sections[sectionIndex];
  const narrationId = narrationArtifactId(bookId, artifact);
  const variantKey = String(bookGuideNarrationTTS.variantKeyProvider() || 'default');
  const jobKey = `${narrationId}:${sectionIndex}:${variantKey}`;
  if (!bookGuideNarrationPrepareJobs.has(jobKey)) {
    const job = (async () => {
      const outputPath = bookGuideNarrationTTS.chapterPath(narrationId, sectionIndex);
      try {
        await fs.access(outputPath);
        return outputPath;
      } catch {}
      const voice = getActiveVoice();
      const manifest = await bookGuideNarrationTTS.generateChapter(
        narrationId,
        sectionIndex,
        section.text,
        'en',
        'immediate',
        {
          voice,
          origin: GENERATION_ORIGIN.PLAYBACK_CURRENT,
          priorityForChunk: index => index === 0 ? 'immediate' : 'next'
        }
      );
      await bookGuideNarrationTTS.waitForChapter(narrationId, sectionIndex);
      const current = bookGuideNarrationTTS.getChapterManifest(narrationId, sectionIndex) || manifest;
      if (!current.chunks.every(chunk => chunk.status === 'ready')) {
        throw new Error('Study-guide narration did not finish');
      }
      return bookGuideNarrationTTS.concatenateChunks(narrationId, sectionIndex);
    })().finally(() => bookGuideNarrationPrepareJobs.delete(jobKey));
    bookGuideNarrationPrepareJobs.set(jobKey, job);
  }
  return {
    path: await bookGuideNarrationPrepareJobs.get(jobKey),
    sectionId: section.id,
    title: section.title
  };
}

// Multer configuration for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdir(CACHE_DIR, { recursive: true }).then(() => cb(null, CACHE_DIR), cb);
  },
  filename: (req, file, cb) => {
    // Cryptographically random nonce: concurrent same-name uploads must never share a path.
    // The client-controlled originalname extension can disagree with the real
    // (MIME-filtered) format; a mismatched name would be stored as e.g. .bin
    // and then fail import as unsupported. Derive the extension exclusively
    // from the validated book format.
    const ext = `.${getBookFormat(file)}`;
    cb(null, `upload_${crypto.randomUUID()}${ext}`);
  }
});

const upload = multer({
  storage: storage,
  fileFilter: (req, file, cb) => {
    if (isSupportedBookUpload(file)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported book format'), false);
    }
  },
  limits: {
    fileSize: MAX_BOOK_UPLOAD_SIZE
  }
});

const calibreUpload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'book' && isSupportedBookUpload(file)) return cb(null, true);
    if (file.fieldname === 'cover' && /^(image\/jpeg|image\/png)$/i.test(file.mimetype || '')) return cb(null, true);
    cb(new Error(file.fieldname === 'book' ? 'Unsupported book format' : 'Unsupported cover format'), false);
  },
  limits: {
    fileSize: MAX_BOOK_UPLOAD_SIZE,
    files: 2,
    fields: 2
  }
});

function bookUploadErrorResponse(err) {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return {
      error: 'File too large',
      details: `Maximum upload size is ${Math.floor(MAX_BOOK_UPLOAD_SIZE / 1024 / 1024)}MB`
    };
  }
  return {
    error: err?.message === 'Unsupported book format' ? 'Unsupported book format' : 'Upload failed',
    details: `Supported formats: ${Array.from(SUPPORTED_BOOK_FORMATS).map(f => f.toUpperCase()).join(', ')}.`
  };
}

function uploadRouteErrorResponse(err) {
  if (err?.existingBookId) {
    return {
      error: 'Book already exists in library',
      existingBookId: String(err.existingBookId),
      suggestion: 'Open book'
    };
  }
  if (err?.code === 'LIMIT_FILE_SIZE') return bookUploadErrorResponse(err);
  if (err?.code === 'PDF_OCR_REQUIRED') {
    return { error: 'PDF requires OCR', details: 'Enable PDF OCR and retry this scanned or image-only document.' };
  }
  if (err?.code === 'PDF_TEXT_LOW_QUALITY') {
    return { error: 'PDF text quality is too low', details: 'Try a text-based PDF or an EPUB edition.' };
  }
  if (err?.code === 'KINDLE_DRM_PROTECTED') {
    return { error: 'Kindle file is DRM-protected', details: 'Import a DRM-free EPUB, MOBI, AZW, or AZW3 file.' };
  }
  if (err?.code === 'KINDLE_EXTRACTION_FAILED') {
    return { error: 'Kindle file could not be read', details: 'Try another DRM-free edition or EPUB format.' };
  }
  return { error: 'Upload could not be processed' };
}

function uploadSingleEpub(req, res, next) {
  upload.single('epub')(req, res, (err) => {
    if (!err) {
      next();
      return;
    }

    if (err.code === 'LIMIT_FILE_SIZE') {
      res.status(400).json(bookUploadErrorResponse(err));
      return;
    }

    const unsupported = err.message === 'Unsupported book format';
    if (!unsupported) console.error('Book upload middleware failed:', err);
    res.status(400).json(bookUploadErrorResponse(err));
  });
}

function uploadSingleCalibreBook(req, res, next) {
  calibreUpload.fields([{ name: 'book', maxCount: 1 }, { name: 'cover', maxCount: 1 }])(req, res, (err) => {
    req.file = req.files?.book?.[0];
    req.calibreCover = req.files?.cover?.[0];
    if (!err) return next();
    const unsupported = err.message === 'Unsupported book format';
    if (!unsupported && err.code !== 'LIMIT_FILE_SIZE') {
      console.error('Calibre upload middleware failed:', err);
    }
    Promise.all(Object.values(req.files || {}).flat().map(file => removeFileIfExists(file.path)))
      .catch(() => undefined)
      .then(() => res.status(400).json(bookUploadErrorResponse(err)));
  });
}

// Ensure directories exist
async function ensureDirectories() {
  await fs.mkdir(CACHE_DIR, { recursive: true });
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(RUNTIME_DIR, { recursive: true });
}

// Load/save JSON files — atomic writes, serialized per file (lib/json-store).
// Mutations should go through updateJSON so the read-modify-write cycle
// holds the file's lock; loadJSON/saveJSON remain for reads and
// whole-value replacement.
// books.json and the user data stores are registered critical stores, so
// json-store itself routes them through validation, backups, and fail-closed
// reads. Use the catalog adapter for legacy language and filename repairs.
async function loadJSON(filePath, defaultValue = {}) {
  if (filePath === BOOKS_FILE) return booksStore.load(defaultValue);
  return jsonStore.load(filePath, defaultValue);
}

async function saveJSON(filePath, data) {
  await jsonStore.save(filePath, data);
}

function updateJSON(filePath, mutator, defaultValue = {}) {
  if (filePath === BOOKS_FILE) return booksStore.update(mutator);
  return jsonStore.update(filePath, mutator, defaultValue);
}
const downloadImportGate = new ConcurrencyGate(CONCURRENCY_LIMITS.download, { name: 'download' });
const coverRefreshGate = new ConcurrencyGate(CONCURRENCY_LIMITS.cover, { name: 'cover-refresh' });
const coverRefreshRateLimit = createRateLimitMiddleware({
  windowMs: 60_000,
  max: 12,
  groups: [{ name: 'cover-refresh', max: 12, match: () => true }]
});
const coverRefreshJobs = new Map();

// Single book-id validator lives in lib/request-guards.js and is imported
// as requestGuardIsSafeBookId (line 27); the local delegating wrapper was
// removed so there is exactly one definition.

function sanitizeFileStem(value, fallback = 'book') {
  // Bound the input before the regexes and split the anchored trims so no
  // step backtracks polynomially on adversarial strings.
  const stem = String(value || fallback)
    .slice(0, 300)
    .replace(/\.[^.]+$/i, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '')
    .slice(0, 120);
  return stem || fallback;
}

// `bookId` namespaces the result. path.basename() blocks traversal but not
// collision: a client naming its download after another book's stored file
// simply overwrote it, since CACHE_DIR is one flat directory. Prefixing with
// the validated book id makes the destination unique per book and matches the
// `<bookId>_` artifact convention lib/book-artifact-paths.js already expects.
function sanitizeDownloadFilename(filename, fallbackStem = 'book', bookId = '') {
  const base = path.basename(String(filename || ''));
  const ext = getBookFormatFromName(base);
  if (!ext) {
    throw new Error(`Unsupported book format: ${path.extname(base) || 'unknown'}`);
  }
  const stem = sanitizeFileStem(base, sanitizeFileStem(fallbackStem));
  const prefix = requestGuardIsSafeBookId(bookId) ? `${bookId}_` : '';
  return `${prefix}${stem}.${ext}`;
}


// API: Search enabled catalog providers.
app.get('/api/search/sources', (req, res) => {
  const operatorPolicy = operatorPolicyStatus(readSettingsSync());
  res.json({
    sources: decorateSourceDescriptors(searchProviders.describe(), operatorPolicy),
    operatorPolicy
  });
});

app.get('/api/search-cover/:key', async (req, res) => {
  try {
    const cover = await searchCoverService.resolve(req.params.key, { retry: req.query.retry === '1', thumbnail: true });
    if (!cover) {
      res.set({
        'Cache-Control': 'private, no-store',
        'Retry-After': '3'
      });
      return res.status(404).end();
    }
    res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    res.type(cover.contentType);
    res.send(cover.buffer);
  } catch (err) {
    console.warn('[search-cover] Failed to resolve cover:', err.message);
    res.set({
      'Cache-Control': 'private, no-store',
      'Retry-After': '3'
    });
    res.status(503).end();
  }
});

function resultWithSearchCover(result) {
  if (!result) return result;
  const registered = searchCoverService.register(result);
  return {
    ...result,
    coverUrl: registered?.url,
    otherEditions: Array.isArray(result.otherEditions)
      ? result.otherEditions.map(resultWithSearchCover)
      : result.otherEditions
  };
}

// A provider cache hit should not repeat every optional Open Library request.
// Keep only completed matches. The resolver inputs include language, author,
// and the query identity, all of which can change the confidence score.
const searchIdentities = new Map();
async function resolveSearchIdentity(input, options) {
  const key = JSON.stringify(input);
  const cached = searchIdentities.get(key);
  if (cached?.until > Date.now()) return cached.identity;
  const identity = await resolveOpenLibraryIdentity(input, options);
  if (!options.signal.aborted && identity.openLibraryWorkKey &&
      key.length <= 4096 && JSON.stringify(identity).length <= 8192) {
    searchIdentities.delete(key);
    searchIdentities.set(key, { identity, until: Date.now() + 120_000 });
    if (searchIdentities.size > 256) searchIdentities.delete(searchIdentities.keys().next().value);
  }
  return identity;
}

app.post('/api/search', async (req, res) => {
  try {
    const { query, language, sources } = req.body || {};
    const inputError = catalogSearchInputError({ query, language });
    if (inputError) {
      return res.status(400).json({ error: inputError });
    }
    if (sources !== undefined && !Array.isArray(sources)) {
      return res.status(400).json({ error: 'sources must be an array' });
    }
    const availableSourceIds = new Set(searchProviders.providers().map(provider => provider.id));
    const requestedSources = sources === undefined
      ? [...availableSourceIds].filter(id => !searchProviders.get(id).explicitSelection)
      : [...new Set(sources.filter(source => typeof source === 'string' && availableSourceIds.has(source)))];
    if (requestedSources.length === 0) {
      return res.status(400).json({ error: 'Choose at least one search source' });
    }
    const operatorPolicy = operatorPolicyStatus(readSettingsSync());
    const blockedSources = blockedSourceIds(requestedSources, operatorPolicy);
    if (sources !== undefined && blockedSources.length > 0) {
      return res.status(409).json({
        error: 'Acknowledge and enable unverified sources for this instance before using them.',
        code: 'SOURCE_ACKNOWLEDGEMENT_REQUIRED',
        blockedSources,
        operatorPolicy
      });
    }
    const selectedSources = requestedSources.filter(source => !blockedSources.includes(source));
    if (selectedSources.length === 0) {
      return res.status(409).json({
        error: 'No enabled search sources are available on this instance.',
        code: 'NO_ENABLED_SOURCES',
        operatorPolicy
      });
    }

    const searchStartedAt = Date.now();
    // Ensure cache dir exists before search
    await fs.access(CACHE_DIR).catch(() => fs.mkdir(CACHE_DIR, { recursive: true }));

    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const searchContext = { language: normalizeLanguageCode(language), sources: selectedSources,
      signal: controller.signal, resolveQueryIdentity: resolveSearchIdentity };
    const stream = req.get('accept')?.split(',').some(type => type.trim() === 'application/x-ndjson');
    const sendWorks = (data, partial = false) => {
      if (!res.headersSent) res.set({
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'private, no-store, no-transform',
        'X-Accel-Buffering': 'no'
      });
      res.write(JSON.stringify({
        works: data.works, sourceStatus: data.sourceStatus, partial,
        searchIntent: data.searchIntent, searchCorrection: data.searchCorrection
      }) + '\n');
    };
    // Older streaming clients only understand metadata patches. Clients that
    // can reconcile editions get one early set, then the normal ranked union.
    if (stream && selectedSources.length > 1 && req.get('X-Search-Progress') === 'sources') {
      searchContext.onSource = async (term, { results, sourceStatus }) => {
        if (res.headersSent) return;
        const first = await buildCatalogSearchResponse({
          query: term, requestedQuery: query, language: searchContext.language, results, sourceStatus,
          projectEdition: edition => ({ ...edition, coverUrl: undefined })
        });
        if (first.works.length && !res.headersSent && !controller.signal.aborted) sendWorks(first, true);
      };
    }
    const providerSearch = await searchCatalogQuery({
      query,
      context: searchContext,
      search: (searchQuery, context) => searchProviders.searchAll(searchQuery, context),
      resolveCorrection: input => resolveSearchQueryCorrection(input, { timeoutMs: 4000, signal: controller.signal })
    });
    if (controller.signal.aborted) return;
    console.log(`Search results — ${Object.values(providerSearch.sourceStatus)
      .map(status => `${status.label}: ${status.count}`)
      .join(', ')}`);

    const input = {
      query: providerSearch.effectiveQuery,
      requestedQuery: query,
      searchCorrection: providerSearch.searchCorrection,
      results: providerSearch.results,
      language: searchContext.language,
      sourceStatus: providerSearch.sourceStatus,
      projectEdition: resultWithSearchCover,
      signal: controller.signal,
      // Grouping gets the time the catalogs left over, so a slow search does
      // not also wait for the full lookup.
      identityTimeoutMs: selectedSources.length === 1 && selectedSources[0] === 'zlibrary'
        ? 600
        : Math.min(4000, Math.max(1200, 6000 - (Date.now() - searchStartedAt))),
      resolveOpenLibraryIdentity: resolveSearchIdentity
    };
    // When several providers have matches, resolve cross-catalog identities
    // before ranking. With one contributing source, stream usable rows first.
    if (res.headersSent) {
      const complete = await buildCatalogSearchResponse(input);
      if (controller.signal.aborted) return;
      sendWorks(complete);
      return res.end();
    }
    if (stream && new Set(input.results.map(result => result.source)).size === 1) {
      const initial = await buildCatalogSearchResponse({
        ...input, resolveOpenLibraryIdentity: undefined,
        projectEdition: edition => ({ ...edition, coverUrl: undefined })
      });
      if (controller.signal.aborted) return;
      if (!initial.works.length) return res.json(initial);
      sendWorks(initial);
      const enriched = await buildCatalogSearchResponse(input);
      if (controller.signal.aborted) return;
      const updates = enriched.results.map(({ source, hash, coverUrl, isbn, openLibraryWorkKey,
        openLibraryEditionKey, metadataConfidence }) => ({
        source, hash, coverUrl, isbn, openLibraryWorkKey, openLibraryEditionKey, metadataConfidence
      }));
      return res.end(JSON.stringify({ updates }) + '\n');
    }
    return res.json(await buildCatalogSearchResponse(input));
  } catch (err) {
    console.error('Search error:', err);
    if (res.headersSent) return res.end();
    sendServerError(res, err, "Search failed");
  }
});

const ZLIBRARY_DOWNLOAD_ERROR_RESPONSES = Object.freeze({
  ZLIB_NOT_CONFIGURED: [409, 'Connect Z-Library before downloading.', 'Open Settings and connect Z-Library, then try again.'],
  ZLIB_AUTH_INVALID: [401, 'The Z-Library credentials were rejected.', 'Reconnect Z-Library in Settings.'],
  ZLIB_AUTH_EXPIRED: [401, 'Your Z-Library session expired. Reconnect to continue.', 'Reconnect Z-Library in Settings.'],
  ZLIB_TIMEOUT: [504, 'Z-Library did not respond in time.', 'Try again shortly.'],
  ZLIB_UNAVAILABLE: [503, 'Z-Library is temporarily unavailable.', 'Try again shortly.'],
  ZLIB_RATE_LIMITED: [429, 'Z-Library is rate limited. Try again shortly.', 'Try again shortly.'],
  ZLIB_DAILY_LIMIT: [429, 'Z-Library daily download limit reached.', "Try another source, or wait until Z-Library's daily limit resets."],
  ZLIB_PROTOCOL: [502, 'Z-Library returned an unexpected response.', 'Try another version.'],
  ZLIB_DOWNLOAD_INVALID: [502, 'Z-Library returned an invalid download.', 'Try another version.']
});

function zlibraryDownloadErrorResponse(error) {
  const response = ZLIBRARY_DOWNLOAD_ERROR_RESPONSES[error?.code];
  if (!response) return null;
  const [statusCode, message, suggestion] = response;
  const body = { error: message, code: error.code, suggestion };
  if (error.code === 'ZLIB_DAILY_LIMIT' && error.details) {
    if (Number.isFinite(error.details.downloadsToday)) body.downloadsToday = error.details.downloadsToday;
    if (Number.isFinite(error.details.dailyLimit)) body.dailyLimit = error.details.dailyLimit;
  }
  return { statusCode, body };
}

function zlibraryDownloadPreflightResponse(status) {
  if (status?.state === 'connected') {
    if (Number.isFinite(status.downloadsRemaining) && status.downloadsRemaining <= 0) {
      return zlibraryDownloadErrorResponse({
        code: 'ZLIB_DAILY_LIMIT',
        details: { downloadsToday: status.downloadsToday, dailyLimit: status.dailyLimit }
      });
    }
    return null;
  }
  const code = status?.state === 'disconnected'
    ? 'ZLIB_NOT_CONFIGURED'
    : status?.state === 'auth-expired'
      ? 'ZLIB_AUTH_EXPIRED'
      : ZLIBRARY_DOWNLOAD_ERROR_RESPONSES[status?.errorCode]
        ? status.errorCode
        : 'ZLIB_UNAVAILABLE';
  return zlibraryDownloadErrorResponse({ code });
}

const DOWNLOAD_SOURCE_LABELS = Object.freeze({
  zlibrary: 'Z-Library',
  gutenberg: 'Project Gutenberg',
  internetarchive: 'Internet Archive',
  oceanofpdf: 'Ocean of PDF',
  welib: 'WeLib',
  manyarchives: 'Many Archives',
  standardebooks: 'Standard Ebooks'
});

// The one place a download request's `source` is read. It returns the
// registered provider id that will fetch the file, so the policy gate, the
// fetch and the recorded provenance all name the same provider.
function resolveDownloadSelectionSource(selection, {
  resolve = searchProviders.resolveDownloadSource.bind(searchProviders)
} = {}) {
  try {
    return resolve(selection || {});
  } catch (error) {
    if (error?.code !== 'INVALID_DOWNLOAD_SOURCE') throw error;
    throw new BookImportError(error.message, {
      statusCode: 400,
      response: { error: error.message, code: error.code }
    });
  }
}

async function acquireDownloadSource(input, destination, progress, {
  download = searchProviders.download.bind(searchProviders),
  resolve
} = {}) {
  const source = resolveDownloadSelectionSource(input, resolve ? { resolve } : {});
  const { hash, zlibId, gutenbergId, iaIdentifier, iaFile, downloadUrl } = input;
  progress(1, `Source: ${source}`);
  progress(2, `Downloading from ${DOWNLOAD_SOURCE_LABELS[source] || source}`);
  if (source === 'oceanofpdf' || source === 'welib' || source === 'manyarchives') {
    try {
      await download({ source, hash, url: input.url, format: input.format }, destination);
      return destination;
    } catch (error) {
      if (error.code !== 'CATALOG_DOWNLOAD_UNAVAILABLE') throw error;
      throw new BookImportError(error.message, {
        statusCode: 502,
        response: { code: error.code, error: error.message, suggestion: 'Open the book on the site, then add the saved file.' }
      });
    }
  }
  if (source === 'zlibrary') {
    try {
      await download({ source, zlibId, hash }, destination);
      return destination;
    } catch (error) {
      const response = zlibraryDownloadErrorResponse(error);
      if (response) {
        throw new BookImportError(response.body.error, {
          statusCode: response.statusCode,
          response: response.body
        });
      }
      throw error;
    }
  }
  await download({ source, gutenbergId, iaIdentifier, iaFile, downloadUrl, hash }, destination);
  return destination;
}

function downloadImportCommand(body, { download = searchProviders.download.bind(searchProviders) } = {}) {
  const { hash, filename, title, author, language, alternatives, gutenbergId, description, filePath } = body || {};
  if (!hash || !filename) {
    throw new BookImportError('Hash and filename required', {
      response: { error: 'Hash and filename required' }
    });
  }
  if (!requestGuardIsSafeBookId(hash)) {
    throw new BookImportError('Invalid book identifier', { response: { error: 'Invalid book identifier' } });
  }
  const resolvedSource = resolveDownloadSelectionSource(body);
  const safeFilename = sanitizeDownloadFilename(filename, title || hash, hash);
  const selected = { title, author, language };
  const expected = {
    title,
    author,
    language,
    publisher: body?.publisher,
    isbn: body?.isbn,
    openLibraryWorkKey: body?.openLibraryWorkKey,
    metadataConfidence: body?.metadataConfidence
  };
  const confidence = body?.metadataConfidence;
  const confidenceLevel = String(confidence?.level || '').toLowerCase();
  const openLibraryWorkKey = String(body?.openLibraryWorkKey || '').trim();
  const selectedIdentity = (
    String(confidence?.source || '').toLowerCase() === 'openlibrary' &&
    (confidenceLevel === 'medium' || confidenceLevel === 'high') &&
    /^\/?works\/[a-z0-9_-]{3,80}$/i.test(openLibraryWorkKey)
  )
    ? {
        openLibraryWorkKey,
        isbn: Array.isArray(body?.isbn) ? body.isbn.slice(0, 10) : undefined,
        confidence: {
          score: Number.isFinite(Number(confidence.score)) ? Number(confidence.score) : 0,
          level: confidenceLevel
        },
        matchedFrom: 'search'
      }
    : undefined;
  // An alternative whose source is not a registered provider with its
  // download fields is dropped rather than fetched from another provider.
  const alternativeCandidates = (Array.isArray(alternatives) ? alternatives : []).flatMap(candidate => {
    if (!candidate || typeof candidate !== 'object') return [];
    try {
      return [{ ...candidate, source: searchProviders.resolveDownloadSource(candidate) }];
    } catch {
      return [];
    }
  }).map((alternative, index) => {
    const format = SUPPORTED_BOOK_FORMATS.has(String(alternative.format || '').toLowerCase())
      ? String(alternative.format).toLowerCase()
      : 'epub';
    const alternativeFilename = sanitizeDownloadFilename(
      `${sanitizeFileStem(alternative.title || title || 'book')}_alt${index}.${format}`,
      alternative.hash || 'book',
      hash
    );
    return {
      id: alternative.hash,
      originalName: alternativeFilename,
      selected: {
        title: alternative.title || title,
        author: alternative.author || author,
        language: alternative.language || language
      },
      source: alternative.source,
      sourceFilePath: alternative.filePath,
      sourceProvenance: sourceProvenanceFromSelection(alternative),
      gutenbergId: alternative.gutenbergId,
      shouldTry: selectedIdentity => Boolean(
        alternative.hash && alternative.format && requestGuardIsSafeBookId(alternative.hash) &&
        SUPPORTED_BOOK_FORMATS.has(String(alternative.format).toLowerCase()) &&
        isAcceptableFallbackMatch(alternative, expected, selectedIdentity)
      ),
      acquirePath: path.join(CACHE_DIR, alternativeFilename),
      acquire: async progress => {
        const alternativePath = path.join(CACHE_DIR, alternativeFilename);
        try {
          await download(alternative, alternativePath);
          return alternativePath;
        } catch (error) {
          await removeFileIfExists(alternativePath).catch(cleanupError => {
            console.error(`Failed to clean up alternative download ${alternativePath}: ${cleanupError.message}`);
          });
          throw error;
        }
      }
    };
  });
  return {
    kind: 'download',
    id: hash,
    originalName: safeFilename,
    selected,
    description,
    downloadSource: resolvedSource,
    sourceFilePath: filePath,
    sourceProvenance: sourceProvenanceFromSelection({ ...body, source: resolvedSource }),
    gutenbergId,
    selectedIdentity,
    alternatives: alternativeCandidates,
    acquirePath: path.join(CACHE_DIR, safeFilename),
    acquire: progress => acquireDownloadSource(body, path.join(CACHE_DIR, safeFilename), progress)
  };
}

// The book id for a download is the client-supplied `hash`, validated only for
// character shape. findDuplicateBook cannot catch a collision because it skips
// records whose id equals the incoming id, so naming an existing book's id
// walked straight into that book's record and cache artifacts. Ownership is
// checked here, before anything is written.
//
// Every occupied id is refused, the requester's own included. A same-owner
// "refresh" used to pass, but normalization then replaced the live
// cache/<id>.<ext> and the importer took ownership of it, so a cancel, a failed
// validation or a losing alternative deleted the live book's files and left
// its record pointing at nothing; a successful refresh rewrote the record
// wholesale. A re-import of an owned book now reports that book
// (existingBookId), which the client shows as already in the library.
async function assertImportTargetAvailable(bookId, addedBy) {
  const books = await loadJSON(BOOKS_FILE, {});
  const existing = books?.[bookId];
  if (!existing) return;
  if (addedBy && existing.addedBy && existing.addedBy === addedBy) {
    throw Object.assign(new BookImportError('Book already exists in library', {
      statusCode: 409,
      response: { error: 'Book already exists in library' },
      existingBookId: bookId
    }), { ownedByRequester: true });
  }
  throw new BookImportError('A different book already uses this identifier', {
    statusCode: 409,
    response: { error: 'A different book already uses this identifier' },
    existingBookId: bookId
  });
}

async function importDownloadedBook(body, progress, { addedBy = null } = {}) {
  const command = downloadImportCommand(body);
  if (addedBy) command.addedBy = addedBy;
  // Lock the primary id AND every alternative candidate id up front, in sorted
  // order (deadlock-free). Availability is checked inside; without covering
  // alternative ids, two imports contending on the same fallback id could both
  // pass the check and each delete/replace the other's canonical artifact.
  const candidateIds = [command.id, ...(command.alternatives || []).map(a => a?.id)]
    .filter(Boolean)
    .map(String);
  return bookMutationLocks.withBookMutationLocks(candidateIds, async () => {
    try {
      await assertImportTargetAvailable(command.id, addedBy);
    } catch (error) {
      // The reader already owns this book. Put it back on their shelf, as a
      // completed import would, and report it instead of importing again.
      if (error?.ownedByRequester) await addBookToShelf(addedBy, command.id);
      throw error;
    }
    deletedBookIds.delete(command.id);
    const result = await importWithStorageAdmission(command, progress);
    // A fallback candidate can persist under an id other than command.id, so
    // clearing only command.id left the real book tombstoned and exposed to a
    // later artifact sweep.
    if (result?.bookId) deletedBookIds.delete(result.bookId);
    if (addedBy && result?.bookId) await addBookToShelf(addedBy, result.bookId);
    return result;
  });
}

// Imports land on the importer's personal shelf automatically.
// Like every per-book write, this runs under the book lock and only for a
// book the catalog holds, so it cannot race a deletion and leave a shelf entry
// for a book that is gone. Callers inside an import already hold the lock.
async function addBookToShelf(userId, bookId) {
  try {
    return await bookMutationLocks.withBookMutationLock(bookId, async () => {
      const books = await loadJSON(BOOKS_FILE, {});
      if (!books?.[bookId]) return false;
      await updateJSON(SHELVES_FILE, (data) => {
        shelves.addToShelf(data, userId, bookId);
      });
      return true;
    });
  } catch (err) {
    console.warn(`Failed to add ${bookId} to ${userId}'s shelf:`, err);
    return false;
  }
}

function downloadImportFailureResponse(error, body) {
  if (error?.existingBookId) {
    return {
      ...(error.response || {}),
      error: error.response?.error || 'Book already exists in library',
      existingBookId: String(error.existingBookId),
      suggestion: 'Open book'
    };
  }
  if (error instanceof BookImportError && error.response) {
    if (error.response.retryAlternatives) {
      return {
        ...error.response,
        retryAlternatives: (Array.isArray(body?.alternatives) ? body.alternatives : []).slice(0, 6)
      };
    }
    return error.response;
  }
  const raw = String(error?.message || '');
  const safeExpected = /^(?:Book already exists|Duplicate book|Unsupported book format|Book validation failed|No acceptable|Download service unavailable|Source requires configuration)/i.test(raw)
    ? raw.slice(0, 240)
    : 'Import failed while preparing this version';
  return {
    error: safeExpected,
    suggestion: 'Try a different version from the search results.',
    retryAlternatives: (Array.isArray(body?.alternatives) ? body.alternatives : []).slice(0, 6)
  };
}

// API: Download book
async function handleDownloadRequest(req, res) {
  const progress = req.importProgress || (() => {});
  try {
    const result = await importDownloadedBook(req.body, progress, { addedBy: positionUserId(req) });
    return res.json({
      success: true,
      bookId: result.bookId,
      book: publicBookRecord(result.book),
      validation: result.validation,
      usedAlternative: result.usedAlternative
    });
  } catch (error) {
    const response = downloadImportFailureResponse(error, req.body);
    const statusCode = error instanceof BookImportError && error.response ? error.statusCode : 500;
    return res.status(statusCode).json(response);
  }
}
app.post('/api/download', async (req, res) => {
  let downloadSource;
  try {
    downloadSource = resolveDownloadSelectionSource(req.body);
  } catch (error) {
    if (!(error instanceof BookImportError)) throw error;
    return res.status(error.statusCode).json(error.response);
  }
  const operatorPolicy = operatorPolicyStatus(readSettingsSync());
  const blockedSources = blockedSourceIds([downloadSource], operatorPolicy);
  if (blockedSources.length > 0) {
    return res.status(409).json({
      error: 'Acknowledge and enable unverified sources for this instance before using them.',
      code: 'SOURCE_ACKNOWLEDGEMENT_REQUIRED',
      blockedSources,
      operatorPolicy
    });
  }
  req.body = {
    ...(req.body || {}),
    source: downloadSource,
    alternatives: filterEnabledAlternatives(req.body?.alternatives, operatorPolicy)
  };
  if (downloadSource === 'zlibrary') {
    try {
      const preflightError = zlibraryDownloadPreflightResponse(await zlibrary.getStatus());
      if (preflightError) return res.status(preflightError.statusCode).json(preflightError.body);
    } catch (error) {
      const publicError = zlibraryDownloadErrorResponse(error) || zlibraryDownloadErrorResponse({ code: 'ZLIB_UNAVAILABLE' });
      return res.status(publicError.statusCode).json(publicError.body);
    }
  }
  const importUserId = positionUserId(req);
  if (await rejectWhenStorageFull(res)) return;
  // No await may separate this running-job lookup from createImportJob below;
  // otherwise two identical requests both miss the lookup while the first
  // waits on the storage check, and both start an import.
  const existing = [...importJobs.values()].find(job =>
    job.ownerId === importUserId && job.status === 'running' &&
    job.requestHash && job.requestHash === req.body?.hash);
  if (existing) return res.status(202).json({ jobId: existing.id });
  const releaseImportPermit = downloadImportGate.tryAcquire();
  if (!releaseImportPermit) {
    res.setHeader('Retry-After', '1');
    return res.status(503).json({
      error: 'Book imports are busy. Try again shortly.',
      code: 'CONCURRENCY_LIMIT'
    });
  }
  const job = createImportJob({
    ownerId: importUserId,
    requestHash: req.body?.hash || null,
    title: req.body?.title || req.body?.filename,
    source: downloadSource
  });
  const progress = progressForImportJob(job);
  progress(1, 'Queued import');

  setImmediate(async () => {
    try {
      const result = await importDownloadedBook(req.body, progress, { addedBy: importUserId });
      const payload = {
        success: true,
        bookId: result.bookId,
        book: publicBookRecord(result.book),
        validation: result.validation,
        usedAlternative: result.usedAlternative
      };
      job.status = 'complete';
      job.result = payload;
      emitImportJob(job, 'complete', { result: payload });
    } catch (error) {
      if (job.cancellationRequested) {
        job.status = 'cancelled';
        emitImportJob(job, 'cancelled', { label: 'Import cancelled', detail: '' });
        return;
      }
      console.error(`Background import job ${job.id} failed:`, error);
      job.status = 'failed';
      job.error = downloadImportFailureResponse(error, req.body);
      emitImportJob(job, 'failed', { error: job.error });
    } finally {
      releaseImportPermit();
    }
  });

  res.status(202).json({ jobId: job.id });
});

app.post('/api/download/:jobId/cancel', (req, res) => {
  const job = importJobs.get(req.params.jobId);
  if (!job || job.ownerId !== positionUserId(req)) return res.status(404).json({ error: 'Import job not found' });
  if (job.status === 'cancelled' || job.cancellationRequested) return res.json(importJobSnapshot(job));
  if (!job.requestHash || job.status !== 'running' || job.step >= 7) {
    return res.status(409).json({ error: 'This import can no longer be cancelled.' });
  }
  job.cancellationRequested = true;
  job.controller?.abort();
  emitImportJob(job, 'progress', { label: 'Cancelling…', detail: 'Waiting for the current processing step to stop.' });
  res.json(importJobSnapshot(job));
});

app.get('/api/download/:jobId/status', (req, res) => {
  const job = importJobs.get(req.params.jobId);
  if (!job || job.ownerId !== positionUserId(req)) {
    return res.status(404).json({ error: 'Import job not found' });
  }
  res.json(importJobSnapshot(job));
});

app.get('/api/download/:jobId/events', (req, res) => {
  const job = importJobs.get(req.params.jobId);
  if (!job || job.ownerId !== positionUserId(req)) {
    return res.status(404).json({ error: 'Job not found' });
  }
  if (job.subscribers.size >= IMPORT_JOB_SUBSCRIBER_LIMIT) {
    return res.status(429).json({ error: 'Too many event subscribers' });
  }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  // nginx buffers proxied responses by default; events must arrive as sent.
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  for (const event of job.events) writeSseEvent(res, event);
  writeSseEvent(res, { event: 'snapshot', data: importJobSnapshot(job) });

  const listener = message => writeSseEvent(res, message);
  const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 15000);
  const subscriber = { listener, heartbeat, res };
  job.listeners.add(listener);
  job.subscribers.add(subscriber);
  armImportJobTerminalGrace(job);
  req.on('close', () => {
    clearInterval(heartbeat);
    job.listeners.delete(listener);
    job.subscribers.delete(subscriber);
    if (!job.subscribers.size && job.terminalGraceTimer) {
      clearTimeout(job.terminalGraceTimer);
      job.terminalGraceTimer = null;
    }
  });
});

app.get('/api/imports', (req, res) => {
  const ownerId = positionUserId(req);
  const jobs = [...importJobs.values()]
    .filter(job => job.ownerId === ownerId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(importJobSnapshot);
  res.json({ jobs });
});

async function handleUploadImport(req, res) {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const originalName = decodeUploadName(req.file.originalname);
  const bookId = crypto.randomUUID();
  const uploadUserId = positionUserId(req);
  const importUpload = async (progress = () => {}) => {
    const imported = await bookMutationLocks.withBookMutationLock(bookId, async () => {
      const result = await importWithStorageAdmission({
        kind: 'upload',
        id: bookId,
        originalName,
        sourcePath: req.file.path,
        downloadSource: 'upload',
        addedBy: uploadUserId
      }, progress);
      if (result?.bookId) await addBookToShelf(uploadUserId, result.bookId);
      return result;
    });
    return {
      success: true,
      bookId: imported.bookId,
      book: publicBookRecord(imported.book),
      validation: imported.validation
    };
  };
  const respondsAsync = /(?:^|,)\s*respond-async\s*(?:,|$)/i.test(req.get('Prefer') || '');
  if (await rejectWhenStorageFull(res)) {
    await removeUploadedFile(req.file.path).catch(() => {});
    return;
  }
  const releaseImportPermit = downloadImportGate.tryAcquire();
  if (!releaseImportPermit) {
    await removeUploadedFile(req.file.path).catch(() => {});
    res.setHeader('Retry-After', '1');
    return res.status(503).json({
      error: 'Book imports are busy. Try again shortly.',
      code: 'CONCURRENCY_LIMIT'
    });
  }
  if (respondsAsync) {
    const job = createImportJob({ ownerId: uploadUserId, title: originalName, source: 'upload' });
    const progress = progressForImportJob(job);
    progress(1, 'Queued import');
    setImmediate(async () => {
      try {
        const payload = await importUpload(progress);
        job.status = 'complete';
        job.result = payload;
        emitImportJob(job, 'complete', { result: payload });
      } catch (error) {
        console.error(`Background upload import job ${job.id} failed:`, error);
        await removeUploadedFile(req.file.path).catch(() => {});
        job.status = 'failed';
        job.error = error?.existingBookId
          ? uploadRouteErrorResponse(error)
          : (error instanceof BookImportError && error.response ? error.response : uploadRouteErrorResponse(error));
        emitImportJob(job, 'failed', { error: job.error });
      } finally {
        releaseImportPermit();
      }
    });
    return res.status(202).json({ jobId: job.id });
  }
  try {
    return res.json(await importUpload());
  } catch (error) {
    console.error('Upload error:', error);
    await removeUploadedFile(req.file.path).catch(() => {});
    if (error instanceof BookImportError && error.response) {
      return res.status(error.statusCode).json(error.existingBookId ? uploadRouteErrorResponse(error) : error.response);
    }
    if (error.statusCode === 400 || error.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json(uploadRouteErrorResponse(error));
    }
    return sendServerError(res, error, 'Upload failed');
  } finally {
    releaseImportPermit();
  }
}

// API: Upload book file
app.post('/api/upload', uploadSingleEpub, handleUploadImport);
registerCalibreRoutes(app, {
  access: calibreAccessStore,
  uploadBook: uploadSingleCalibreBook,
  userIdFromRequest: req => {
    if (req.user?.id) return req.user.id;
    const candidate = String(req.headers['x-xandrio-user-id'] || 'default').trim();
    return /^[A-Za-z0-9_-]{1,64}$/.test(candidate) ? candidate : 'default';
  },
  loadBooks: () => loadJSON(BOOKS_FILE, {}),
  updateBooks: mutator => updateJSON(BOOKS_FILE, mutator),
  importBook: command => importWithStorageAdmission(command),
  withBookMutationLock: (bookId, task) => bookMutationLocks.withBookMutationLock(bookId, async () => {
    // Calibre ids are deterministic, so a legitimate re-import is the
    // lifecycle event that retires the prior deletion guard.
    deletedBookIds.delete(bookId);
    return task();
  }),
  normalizeDescription: cleanBookDescription,
  normalizePublishedDate: value => publishedYearFromMetadata(value),
  persistCover: async (bookId, uploadedPath) => {
    if (!uploadedPath) return false;
    const uploaded = await readValidatedLibraryCover(uploadedPath);
    if (!uploaded || uploaded.buffer.length > 5 * 1024 * 1024) {
      await removeFileIfExists(uploadedPath);
      return false;
    }
    const coverPath = canonicalBookCoverPath(bookId);
    await fs.writeFile(coverPath, uploaded.buffer);
    await removeFileIfExists(uploadedPath);
    await persistCanonicalCoverPath(bookId, coverPath, 'calibre');
    return true;
  },
  addBookToShelf,
  removeFile: removeFileIfExists,
  publicBookRecord,
  supportedFormats: [...SUPPORTED_BOOK_FORMATS]
});
// API: Get library (all downloaded books)
// The library record also contains paths, ownership, and import diagnostics.
// Keep the public response explicit so new stored fields stay private.
const PUBLIC_BOOK_FIELDS = Object.freeze([
  'recordingNarrator', 'recordingSource',
  'id', 'title', 'author', 'publisher', 'publishedDate', 'description',
  'subjects', 'language', 'isbn', 'series', 'seriesIndex',
  'searchedTitle', 'searchedAuthor', 'sourceFormat', 'sourceDeletedAfterExtract',
  'sourceRetainedAfterExtract', 'wasResized', 'addedAt', 'downloadSource',
  'coverSource', 'gutenbergId', 'chapterCount', 'chapterStructureKey',
  'openLibraryWorkKey', 'openLibraryEditionKey', 'metadataConfidence',
  'workKey', 'metadataRefreshed', 'reprocessedAt', 'studyGuideCategory',
  'studyGuideCategorySetAt', 'audioGenerationState', 'audioGeneratedChapters',
  'audioGenerationTotal', 'audioGenerationError', 'audioGenerationUpdatedAt',
  'chapter1Ready', 'preloadedThrough', 'chapterDurations', 'totalDuration'
]);

function publicBookRecord(book) {
  if (!book || typeof book !== 'object') return book;
  const pub = {};
  for (const field of PUBLIC_BOOK_FIELDS) {
    if (Object.hasOwn(book, field)) pub[field] = book[field];
  }
  pub.canRebuildChapters = Boolean(book.canRebuildChapters) || undefined;
  pub.hasCover = Boolean(book.coverPath);
  // A recent search found nothing, so a cover request can only fail. The flag
  // ends with the recheck interval and the next view searches again.
  if (!pub.hasCover && coverRecentlyChecked(book)) pub.coverUnavailable = true;
  // Device-held state (downloads, checkpoints, queued positions) records these
  // and is refused once they no longer name the book's current chapters.
  const layoutKey = chapterLayoutKey(book.chapterStructureKey, book.chapterTextIdentity);
  if (layoutKey) pub.chapterLayoutKey = layoutKey;
  if (book.textRemapId) pub.textRemapId = String(book.textRemapId);
  // Publish only attribution and rights metadata. The stored provenance also
  // contains the original upload filename and provider item id; neither is
  // needed by clients, and the item id can identify a Calibre book.
  if (book.sourceProvenance && typeof book.sourceProvenance === 'object') {
    const { provider, rightsStatus, acquiredAt, sourceUrl, reportedLicense, reportedRights } = book.sourceProvenance;
    pub.sourceProvenance = { provider, rightsStatus, acquiredAt, sourceUrl, reportedLicense, reportedRights };
  }
  return pub;
}

function canonicalBookCoverPath(bookId) {
  return path.join(CACHE_DIR, `${bookId}_cover.jpg`);
}

async function publicBookRecordWithCoverArtifact(book, access = fs.access) {
  const pub = publicBookRecord(book);
  if (!pub || pub.hasCover || !requestGuardIsSafeBookId(book?.id)) return pub;
  try {
    await access(canonicalBookCoverPath(book.id));
    pub.hasCover = true;
    delete pub.coverUnavailable;
  } catch {}
  return pub;
}

async function persistCanonicalCoverPath(bookId, coverPath, coverSource = null) {
  await updateJSON(BOOKS_FILE, (books) => {
    const current = books[bookId];
    if (!current) return jsonStore.SKIP_SAVE;
    if (current.coverPath === coverPath && (!coverSource || current.coverSource === coverSource)) return jsonStore.SKIP_SAVE;
    books[bookId] = { ...current, coverPath, ...(coverSource ? { coverSource } : {}) };
  });
}

// Liveness endpoint for uptime monitors (UptimeRobot etc.). Deliberately
// cheap: no disk reads, no engine probes. GETs are auth-exempt.
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.round(process.uptime()),
    startedAt: SERVER_STARTED_AT,
    runtimeRevision: RUNTIME_REVISION
  });
});

// Node version against package.json engines, plus ffmpeg/ffprobe. Probed once
// at startup; /ready reports the cached verdict.
const runtimeDependencies = createRuntimeDependencyCheck({
  engines: require('./package.json').engines
});

const readinessProbe = createReadinessProbe({
  dataDir: DATA_DIR,
  cacheDir: CACHE_DIR,
  criticalJsonFiles: [
    { filePath: BOOKS_FILE, validate: booksStore.validate },
    ACCOUNTS_FILE,
    SESSIONS_FILE,
    ...userDataStores.map(store => ({ filePath: store.filePath, validate: store.validate }))
  ],
  // In production a DATA_DIR in which no critical store was ever initialized
  // is a wrong or empty directory, not a library.
  requireInitialized: PRODUCTION_DEPLOYMENT,
  dependencies: () => runtimeDependencies.check()
});

// Readiness is stricter than liveness: deployment succeeds only when the
// process can use persistent storage and parse its critical JSON stores.
app.get('/ready', async (req, res) => {
  const result = await readinessProbe.check();
  res.setHeader('Cache-Control', 'no-store');
  if (!result.ready) {
    console.error(`[readiness] ${result.reason}`);
    return res.status(503).json({ status: 'not-ready' });
  }
  res.json({ status: 'ready' });
});


const bookDeletionLog = createBookDeletionLog({
  filePath: BOOK_DELETIONS_FILE,
  loadJSON,
  updateJSON
});

const bookDeletionService = createBookDeletionService({
  booksFile: BOOKS_FILE,
  positionsFile: POSITIONS_FILE,
  bookmarksFile: BOOKMARKS_FILE,
  shelvesFile: SHELVES_FILE,
  listeningQueueFile: LISTENING_QUEUE_FILE,
  updateJSON,
  skipSave: jsonStore.SKIP_SAVE,
  beginBookDeletion: bookDeletionLog.begin,
  commitBookDeletion: bookDeletionLog.commit,
  abortBookDeletion: bookDeletionLog.abort,
  isDeletionCommitted: async bookId => {
    // Settle a deletion whose commit write failed before asking, so its
    // retry is recognised too.
    await bookDeletionLog.reconcile(await loadJSON(BOOKS_FILE, {}));
    const { deletions } = await bookDeletionLog.listSince(0);
    return deletions.some(item => item.bookId === bookId);
  },
  rememberDeletedBookId,
  // Every cancel runs even when another throws (a failing guide or offline
  // cancel used to skip the TTS drain and every later cleanup step). The
  // failures are rethrown together once all of them have settled.
  cancelBookJobs: async bookId => {
    const failures = [];
    const settle = async tasks => {
      for (const result of await Promise.allSettled(tasks.map(task => Promise.resolve().then(task)))) {
        if (result.status === 'rejected') failures.push(result.reason);
      }
    };
    let cancelledJobs = 0;
    await settle([() => { cancelledJobs += chunkedTTS.cancelBook(bookId); }]);
    await settle([() => { cancelledJobs += instantChunkedTTS.cancelBook(bookId); }]);
    await settle([
      () => playbackPrefetch.removeBook(bookId),
      () => offlinePreparationCoordinator.cancel(bookId, { remove: true }),
      () => bookGuideService.removeBook(bookId)
    ]);
    await settle([() => offlineWindowPreparation.cancelBook(bookId)]);
    await settle([() => offlineAudioPackage.cancelBook(bookId)]);
    await settle([() => offlinePlaybackStitcher.cancelBook(bookId)]);
    await settle([
      () => chunkedTTS.waitForIdle(bookId),
      () => instantChunkedTTS.waitForIdle(bookId),
      () => offlinePreparationCoordinator.waitForIdle(bookId),
      () => offlineAudioPackage.waitForIdle(bookId)
    ]);
    if (failures.length) throw new AggregateError(failures, `Could not cancel every job for ${bookId}: ${failures.map(error => error?.message).join('; ')}`);
    return cancelledJobs;
  },
  stopPremiumPrep: bookId => premiumPrep.stopBook(bookId),
  cleanupBookArtifacts: bookArtifactCleaner.cleanup,
  scheduleArtifactSweeps: bookArtifactCleaner.scheduleSweeps,
  removeBookPositions: (positions, bookId) => removeBookPositions(positions, bookId),
  removeBookBookmarks,
  removeBookFromAllShelves: (shelvesStore, bookId) => shelves.removeBookFromAllShelves(shelvesStore, bookId),
  removeBookFromAllQueues,
  // Per-book state outside the listening stores. A re-import under the same
  // deterministic id (Anna's md5, Calibre id) must not inherit any of it.
  bookStateStores: [
    {
      store: 'bookNarration',
      file: SETTINGS_FILE,
      referenced: settings => new Set(Object.keys(settings?.bookNarration || {})),
      remove: (settings, bookId) => { if (settings.bookNarration) delete settings.bookNarration[bookId]; },
      onSaved: updateSettingsCache
    },
    {
      store: 'pronunciations',
      file: PRONUNCIATIONS_FILE,
      referenced: referencedRuleBooks,
      remove: removeBookRules
    },
    {
      store: 'chapterTransitions',
      file: CHAPTER_TRANSITIONS_FILE,
      referenced: transitions => new Set(Object.keys(transitions || {})),
      remove: (transitions, bookId) => { delete transitions[bookId]; }
    }
  ]
});

function loadReadableCatalog() {
  return loadCatalogStrict({ access: fs.access, load: () => booksStore.load(), filePath: BOOKS_FILE });
}

// Removes files of committed deletions the catalog no longer holds: the
// durable completion of a deletion a crash or failing step interrupted.
async function sweepDeletedBookArtifacts() {
  let books;
  try {
    books = await loadReadableCatalog();
  } catch (error) {
    console.warn(`Deleted-book artifact sweep skipped: catalog unavailable (${error.code || error.message})`);
    return { skipped: 'catalog-unavailable', removed: 0, failed: [] };
  }
  await bookDeletionLog.reconcile(books);
  const { deletions } = await bookDeletionLog.listSince(0);
  return bookArtifactCleaner.sweepDeletedBooks({
    loadBooks: loadReadableCatalog,
    deletedBookIds: deletions.map(item => item.bookId)
  });
}

// Device-local offline copies reconcile against this monotonic feed. Pending
// transactions are resolved from the authoritative catalog before a cursor is
// returned, so an interrupted server process cannot hide a completed delete.
app.get('/api/offline/deletions', async (req, res) => {
  try {
    const rawSince = req.query.since ?? '0';
    if (!/^\d+$/.test(String(rawSince))) {
      return res.status(400).json({ error: 'Invalid deletion cursor' });
    }
    const since = Number(rawSince);
    if (!Number.isSafeInteger(since)) {
      return res.status(400).json({ error: 'Invalid deletion cursor' });
    }
    const books = await loadJSON(BOOKS_FILE, {});
    await bookDeletionLog.reconcile(books);
    res.json(await bookDeletionLog.listSince(since, { books }));
  } catch (err) {
    sendServerError(res, err, 'Failed to reconcile deleted books');
  }
});

const bookMetadataRefreshService = createBookMetadataRefreshService({
  booksFile: BOOKS_FILE,
  positionsFile: POSITIONS_FILE,
  transitionsFile: CHAPTER_TRANSITIONS_FILE,
  bookmarksFile: BOOKMARKS_FILE,
  cacheDir: CACHE_DIR,
  path,
  loadJSON,
  updateJSON,
  skipSave: jsonStore.SKIP_SAVE,
  isXBookPath,
  invalidateXBookArtifactCache,
  extractBookMetadata,
  getChaptersCached,
  resolveMetadataSeed,
  enrichBookMetadata,
  trustedEnrichedTitle,
  resolveOpenLibraryIdentity,
  isGarbageTitle,
  isGarbageAuthor,
  normalizeAuthorForDisplay,
  publishedYearFromMetadata,
  cleanBookDescription,
  chapterStructureKey,
  bookRecordOpenLibraryFields,
  canonicalWorkKey,
  removeFileIfExists,
  invalidateBookAudio: createBookAudioInvalidator({
    stopPremiumPrep: bookId => premiumPrep.stopBook(bookId),
    waitForPremiumIdle: bookId => premiumPrep.waitForIdle(bookId),
    removePlaybackPrefetch: bookId => playbackPrefetch.removeBook(bookId),
    cancelOfflinePreparation: bookId =>
      offlinePreparationCoordinator.cancel(bookId, { remove: true }),
    // Preparation schedules playback stitches, so drain those after it.
    waitForOfflineIdle: async bookId => {
      await offlinePreparationCoordinator.waitForIdle(bookId);
      await offlinePlaybackStitcher.cancelBook(bookId);
    },
    workers: () => [
      chunkedTTS,
      instantChunkedTTS,
      ...premiumVariantTtsWorkers.values()
    ],
    removeGenerationJournalEntries: bookId => generationJournal.removeChaptersForBook(bookId),
    invalidateCache: invalidateChapterAudioCache
  }),
  removeBookPositions: (positions, bookId) => removeBookPositions(positions, bookId),
  setBookPositionsStructureKey: (positions, bookId, structureKey, previousStructureKey) =>
    setBookPositionsStructureKey(positions, bookId, structureKey, previousStructureKey),
  withBookStateLock: (bookId, operation) =>
    bookMutationLocks.withBookStateLock(bookId, operation)
});



// Playback, chapter audio, and chunk delivery — see lib/routes/playback-routes.js.
// Registered here so the chunk routes keep their position relative to the
// voice-cache and premium-prep routes below.
async function getOfflineBookChapters(bookId) {
  const books = await loadJSON(BOOKS_FILE, {});
  const book = books[bookId];
  if (!book) {
    const error = new Error('Book not found');
    error.statusCode = 404;
    throw error;
  }
  const chapters = await getChaptersCached(book.path);
  return { book, chapters: isRecordingId(bookId) ? chapters : await markUnspeakableChapters(bookId, book, chapters) };
}

// Only skip planning for long prose when note removal cannot silence it.
const SPEAKABLE_WITHOUT_CHECK_CHARS = 2000;
const TWENTY_WORDS = /(?:\p{L}{2,}\P{L}+){20}/u;
const unspeakableChapterIndexes = new WeakMap();

/**
 * Chapters whose text has nothing to speak (a page number, a row of symbols)
 * are `empty` to every offline reader, as playback already skips them. Without
 * this one such chapter failed the whole book's preparation on every attempt.
 * The cached chapter objects are shared, so marked chapters are copies.
 */
async function markUnspeakableChapters(bookId, book, chapters) {
  const candidates = chapters.flatMap((chapter, index) => {
    const text = String(chapter?.text || '');
    if (chapter?.empty) return [];
    const hasNotes = chapter?.narrationNotes || /\( *return *\)/i.test(text);
    if (!hasNotes && text.length >= SPEAKABLE_WITHOUT_CHECK_CHARS && TWENTY_WORDS.test(text)) return [];
    return [index];
  });
  if (candidates.length === 0) return chapters;
  const voice = voiceForTier('active', bookId);
  const rules = effectiveRules(await loadJSON(PRONUNCIATIONS_FILE, {}), bookId);
  const key = JSON.stringify([bookId, voice, book.language || 'en', rules]);
  let known = unspeakableChapterIndexes.get(chapters);
  if (known?.key !== key) {
    const worker = fixedNarrationWorker(voice);
    known = { key, indexes: (async () => {
      const silent = new Set();
      for (const index of candidates) {
        if (!await worker.hasSpeakableText(bookId, index, chapters[index].text || '', book.language || 'en')) silent.add(index);
      }
      return silent;
    })() };
    unspeakableChapterIndexes.set(chapters, known);
    // A failed check must not answer later requests.
    known.indexes.catch(() => {
      if (unspeakableChapterIndexes.get(chapters) === known) unspeakableChapterIndexes.delete(chapters);
    });
  }
  const silent = await known.indexes;
  return silent.size === 0
    ? chapters
    : chapters.map((chapter, index) => silent.has(index) ? { ...chapter, empty: true } : chapter);
}

const offlineAudioPackage = createOfflineAudioPackage({ cacheDir: CACHE_DIR });
const offlineReadyPackages = createOfflineReadyPackages({ cacheDir: CACHE_DIR, audioPackage: offlineAudioPackage });
const offlineReadinessNotifications = createOfflineReadinessNotifications({
  filePath: path.join(DATA_DIR, 'push-subscriptions.json'),
  webPush,
  vapidPublicKey: process.env.WEB_PUSH_VAPID_PUBLIC_KEY,
  vapidPrivateKey: process.env.WEB_PUSH_VAPID_PRIVATE_KEY,
  vapidSubject: process.env.WEB_PUSH_SUBJECT
});

function offlinePreparationIdentity(bookId) {
  const recorded = isRecordingId(bookId);
  const sourceVoice = recorded ? 'recorded' : voiceForTier('active', bookId);
  const sourceVariantKey = recorded ? RECORDING_VARIANT : String(getTTSVariantKeyForVoice(sourceVoice) || 'default');
  return {
    sourceVoice,
    sourceVariantKey,
    sourceChunkSize: recorded ? 1 : getChunkSizeForVoice(sourceVoice),
    packageVariantKey: offlineAudioPackage.packageVariantKey(sourceVariantKey),
    bitrateKbps: OFFLINE_AUDIO_BITRATE_KBPS
  };
}

async function offlinePackageInput(bookId, identity = offlinePreparationIdentity(bookId)) {
  const target = await getOfflineBookChapters(bookId);
  const rules = isRecordingId(bookId) ? [] : effectiveRules(await loadJSON(PRONUNCIATIONS_FILE, {}), bookId);
  return { bookId, ...target, rules, identity };
}

async function resolveOfflinePreparationIdentity({ bookId }) {
  return offlineReadyPackages.select(await offlinePackageInput(bookId));
}

async function rememberReadyOfflinePackage({ record, signal, beforePublish }) {
  if (record.retainedPackageRevision) return;
  // This hook belongs to the tracked preparation worker. Book deletion aborts
  // and awaits that worker before removing its managed files.
  const current = await generationJournal.getOfflinePreparation(record.bookId);
  if (current?.requestId !== record.requestId) return;
  const input = await offlinePackageInput(record.bookId, pinnedOfflinePreparationIdentity(record));
  if (sourceTextRevision(input, input.rules) !== record.sourceTextRevision) {
    throw new Error('Offline narration input changed before retention');
  }
  return offlineReadyPackages.remember({ ...input, signal, beforePublish: async () => {
    await beforePublish();
    const latest = await offlinePackageInput(record.bookId, input.identity);
    if (sourceTextRevision(latest, latest.rules) !== record.sourceTextRevision) {
      throw new Error('Offline narration input changed before retention');
    }
  } });
}

function pinnedOfflinePreparationIdentity(request = {}) {
  if (!request.sourceVariantKey || !request.sourceVoice) return offlinePreparationIdentity(request.bookId);
  return {
    sourceVoice: request.sourceVoice,
    sourceVariantKey: request.sourceVariantKey,
    sourceTextRevision: request.sourceTextRevision || '',
    retainedPackageRevision: request.retainedPackageRevision || '',
    retainedArtifacts: request.retainedArtifacts || null,
    retained: Boolean(request.retainedPackageRevision),
    sourceChunkSize: Math.max(
      1,
      Number(request.sourceChunkSize) || getChunkSizeForVoice(request.sourceVoice)
    ),
    packageVariantKey: request.packageVariantKey ||
      offlineAudioPackage.packageVariantKey(request.sourceVariantKey),
    bitrateKbps: OFFLINE_AUDIO_BITRATE_KBPS
  };
}

function offlineSourceWorker(identity) {
  if (identity.sourceVoice === 'recorded') return null;
  return ttsForTier('active').workerForVariant(identity.sourceVariantKey, {
    voice: identity.sourceVoice,
    chunkSize: identity.sourceChunkSize
  });
}

function throwIfOfflinePreparationAborted(signal) {
  if (!signal?.aborted) return;
  const error = signal.reason instanceof Error
    ? signal.reason
    : new Error('Offline preparation cancelled');
  error.name = 'AbortError';
  throw error;
}

async function offlineSourceRecipe(bookId, chapterIndex, identity, signal = null, snapshot = null) {
  throwIfOfflinePreparationAborted(signal);
  if (isRecordingId(bookId)) return null;
  const { book, chapters } = snapshot || await getOfflineBookChapters(bookId);
  throwIfOfflinePreparationAborted(signal);
  const chapter = chapters[chapterIndex];
  if (!chapter || chapter.empty) return null;
  const worker = offlineSourceWorker(identity);
  const plan = await worker.chapterArtifactReusePlan?.(
    bookId,
    chapterIndex,
    chapter.text,
    book.language || 'en',
    { voice: identity.sourceVoice }
  );
  throwIfOfflinePreparationAborted(signal);
  const artifactFingerprints = (plan?.artifacts || []).map(item => item.fingerprint);
  const digest = crypto.createHash('sha256').update(JSON.stringify([
    2,
    bookId,
    chapterIndex,
    identity.sourceVariantKey,
    identity.sourceVoice,
    identity.sourceChunkSize,
    artifactFingerprints
  ])).digest('hex');
  return {
    worker,
    book,
    chapter,
    chapterIndex,
    plan,
    fingerprint: digest,
    sourceFingerprint: `sha256-${digest}`
  };
}

async function hashOfflineSourceFile(sourcePath, signal = null) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const stream = fsSync.createReadStream(sourcePath);
  const abort = () => stream.destroy(signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('Offline preparation cancelled'), { name: 'AbortError' }));
  signal?.addEventListener?.('abort', abort, { once: true });
  try {
    throwIfOfflinePreparationAborted(signal);
    for await (const chunk of stream) {
      throwIfOfflinePreparationAborted(signal);
      hash.update(chunk);
      bytes += chunk.length;
    }
    throwIfOfflinePreparationAborted(signal);
  } finally {
    signal?.removeEventListener?.('abort', abort);
  }
  return { bytes, contentHash: `sha256-${hash.digest('hex')}` };
}

async function inspectOfflineSourceMarker(sourcePath, expectedFingerprint, signal = null) {
  throwIfOfflinePreparationAborted(signal);
  let stat;
  try { stat = await fs.stat(sourcePath); } catch (error) {
    if (error.code === 'ENOENT') return { provenance: 'missing' };
    throw error;
  }
  throwIfOfflinePreparationAborted(signal);
  if (stat.isFile?.() === false || stat.size <= 0) return { provenance: 'invalid' };
  let marker;
  try {
    marker = JSON.parse(await fs.readFile(
      `${sourcePath}.narration-artifact.json`,
      signal ? { encoding: 'utf8', signal } : { encoding: 'utf8' }
    ));
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { provenance: 'legacy-unverified', bytes: stat.size, contentHash: '' };
    }
    if (error instanceof SyntaxError) return { provenance: 'invalid' };
    throw error;
  }
  throwIfOfflinePreparationAborted(signal);
  if (marker?.version === 1) {
    return { provenance: 'legacy-unverified', bytes: stat.size, contentHash: '' };
  }
  if (marker?.version !== 2) return { provenance: 'invalid' };
  if (
    marker.fingerprint !== expectedFingerprint || marker.bytes !== stat.size ||
    marker.provenance !== 'verified' ||
    !/^sha256-[a-f0-9]{64}$/.test(String(marker.contentHash || ''))
  ) return { provenance: 'invalid' };
  const actual = await hashOfflineSourceFile(sourcePath, signal);
  if (actual.bytes !== stat.size || actual.contentHash !== marker.contentHash) {
    return { provenance: 'invalid' };
  }
  return { ...actual, provenance: 'verified' };
}

async function inspectOfflineSourceChunks(recipe, signal = null) {
  if (!recipe?.plan?.artifacts?.length) return 'legacy-unverified';
  let provenance = 'verified';
  for (const artifact of recipe.plan.artifacts) {
    const identity = await inspectOfflineSourceMarker(artifact.outputPath, artifact.fingerprint, signal);
    if (identity.provenance === 'invalid') return 'invalid';
    if (identity.provenance !== 'verified') provenance = 'legacy-unverified';
  }
  return provenance;
}

async function inspectStitchedOfflineSource(sourcePath, recipe, signal = null) {
  const identity = await inspectOfflineSourceMarker(sourcePath, recipe.fingerprint, signal);
  return { ...identity, fingerprint: recipe.sourceFingerprint };
}

async function publishStitchedOfflineSourceMarker(sourcePath, recipe, signal = null) {
  const { bytes, contentHash } = await hashOfflineSourceFile(sourcePath, signal);
  if (bytes <= 0) throw new Error('Offline narration source is empty');
  const marker = {
    version: 2,
    fingerprint: recipe.fingerprint,
    bytes,
    contentHash,
    provenance: 'verified'
  };
  throwIfOfflinePreparationAborted(signal);
  const markerPath = `${sourcePath}.narration-artifact.json`;
  const tmpPath = `${markerPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(marker), signal ? { mode: 0o600, signal } : { mode: 0o600 });
    throwIfOfflinePreparationAborted(signal);
    // No await separates the last cancellation check from publication.
    fsSync.renameSync(tmpPath, markerPath);
  } finally {
    await fs.unlink(tmpPath).catch(() => {});
  }
  return {
    fingerprint: recipe.sourceFingerprint,
    bytes,
    contentHash: marker.contentHash,
    provenance: 'verified'
  };
}

async function resolveStitchedOfflineSource(sourcePath, recipe, signal = null) {
  let sourceIdentity = await inspectStitchedOfflineSource(sourcePath, recipe, signal);
  // A verified stitched file is independent proof. Its source chunks can be
  // reclaimed after concatenation without invalidating the preserved audio.
  if (sourceIdentity.provenance === 'verified') return sourceIdentity;

  const chunkProvenance = await inspectOfflineSourceChunks(recipe, signal);
  if (chunkProvenance === 'verified') {
    // Re-concatenation is local and bounded. It proves the stitched file was
    // built from verified current chunks without re-running narration.
    await recipe.worker.reconstructChapterManifest(
      recipe.book.id,
      recipe.chapterIndex,
      recipe.chapter.text,
      recipe.book.language || 'en'
    );
    throwIfOfflinePreparationAborted(signal);
    await recipe.worker.concatenateChunks(recipe.book.id, recipe.chapterIndex, { signal });
    throwIfOfflinePreparationAborted(signal);
    return publishStitchedOfflineSourceMarker(sourcePath, recipe, signal);
  }
  if (sourceIdentity.provenance === 'invalid' || chunkProvenance === 'invalid') {
    throw new Error('Offline narration source failed provenance verification');
  }
  // A preserved legacy stitched file stays packageable when its old chunk
  // files no longer exist. Its provenance remains explicitly unverified.
  return sourceIdentity;
}

async function inspectOfflineChapterAudio(bookId, chapterIndex, request = {}, snapshot = null) {
  const activeIdentity = pinnedOfflinePreparationIdentity({ ...request, bookId });
  const identity = request.packageVariantKey && !request.sourceVoice
    ? activeIdentity.packageVariantKey === request.packageVariantKey
      ? activeIdentity
      : {
          sourceVariantKey: offlineAudioPackage.sourceVariantKey(request.packageVariantKey),
          packageVariantKey: request.packageVariantKey,
          bitrateKbps: OFFLINE_AUDIO_BITRATE_KBPS
        }
    : activeIdentity;
  const recipe = identity.sourceVoice && !identity.retained
    ? await offlineSourceRecipe(bookId, chapterIndex, identity, null, snapshot)
    : null;
  const packaged = await offlineAudioPackage.inspectChapter({
    bookId,
    chapterIndex,
    sourceVariantKey: identity.sourceVariantKey,
    sourceFingerprint: recipe?.sourceFingerprint
  });
  const expectedRecipeFingerprint = recipe?.sourceFingerprint || packaged.associatedRecipeFingerprint || '';
  if (identity.retained && packaged.artifactId !== identity.retainedArtifacts?.[chapterIndex]) {
    return { ...packaged, ready: false, size: 0, url: null, expectedRecipeFingerprint };
  }
  if (packaged.ready && packaged.artifactId) {
    return { ...packaged, expectedRecipeFingerprint };
  }
  if (!identity.sourceVoice || identity.retained) return { ...packaged, expectedRecipeFingerprint };
  const source = await inspectChapterAudio(bookId, chapterIndex, {
    tier: 'active',
    tts: offlineSourceWorker(identity)
  });
  return {
    ...source,
    ready: false,
    size: 0,
    url: null,
    variantKey: identity.packageVariantKey,
    bitrateKbps: identity.bitrateKbps,
    expectedRecipeFingerprint
  };
}

/**
 * Chunk sources for a single-pass offline encode, or null when the stitched
 * playback file must stand in. Every planned chunk must be present in order
 * and carry verified provenance for the current recipe.
 */
async function verifiedOfflineChunkSources(recipe, signal = null) {
  const artifacts = recipe?.plan?.artifacts || [];
  if (artifacts.length === 0) return null;
  const { worker, book, chapterIndex } = recipe;
  // Reconstruct only when no live manifest exists, so an in-flight generation
  // for another consumer keeps its own chunk state.
  const manifest = worker.getChapterManifest?.(book.id, chapterIndex) ||
    await worker.reconstructChapterManifest(book.id, chapterIndex, recipe.chapter.text, book.language || 'en');
  throwIfOfflinePreparationAborted(signal);
  const chunks = manifest?.chunks || [];
  if (
    chunks.length !== artifacts.length ||
    !chunks.every((chunk, index) => chunk.status === 'ready' && chunk.path === artifacts[index].outputPath)
  ) return null;
  if (await inspectOfflineSourceChunks(recipe, signal) !== 'verified') return null;
  return artifacts.map(artifact => artifact.outputPath);
}

/**
 * Narration phase of offline preparation: make every chunk of the chapter
 * durable at the request's generation priority. It never encodes the offline
 * package, so the caller can narrate the next chapter while this one encodes.
 */
async function prepareOfflineChapterSource(request) {
  const identity = pinnedOfflinePreparationIdentity(request);
  const existing = await offlineAudioPackage.inspectChapter({ bookId: request.bookId,
    chapterIndex: request.chapterIndex, sourceVariantKey: identity.sourceVariantKey });
  if (identity.retained) {
    if (!existing.ready || existing.artifactId !== identity.retainedArtifacts?.[request.chapterIndex]) {
      throw new Error('Retained offline audio is no longer available');
    }
    return { identity, existing, recipe: null, hasLegacyPackage: false, sourcePath: null };
  }
  const recipe = await offlineSourceRecipe(request.bookId, request.chapterIndex, identity, request.signal);
  // Legacy compact audio can outlive its stitched source. Validate and retain
  // those exact bytes before asking the TTS pipeline to create anything.
  const hasLegacyPackage = !existing.ready && existing.legacySize > 0;
  const sourcePath = hasLegacyPackage ? null : await ensureChapterAudioPrepared(request.bookId, request.chapterIndex, {
    priority: request.priority,
    origin: request.origin,
    requestId: request.requestId,
    signal: request.signal,
    tier: 'active',
    tts: offlineSourceWorker(identity),
    voice: identity.sourceVoice,
    // Chunk provenance lets the package skip the stitched playback file.
    assemble: !recipe?.plan?.artifacts?.length
  });
  return { identity, existing, recipe, hasLegacyPackage, sourcePath };
}

/**
 * Encode phase of offline preparation: one ffmpeg pass from the verified
 * chunks to the compact package, then hash, fsync, and atomic publication.
 * Falls back to the stitched playback file only when chunk proof is missing.
 */
async function finalizeOfflineChapterAudio(request, source) {
  const { identity, existing, recipe, hasLegacyPackage } = source;
  if (identity.retained) return existing;
  let sourcePath = source.sourcePath;
  let sourcePaths = null;
  let provenance = 'legacy-unverified';
  if (recipe && !hasLegacyPackage) {
    sourcePaths = await verifiedOfflineChunkSources(recipe, request.signal);
    if (sourcePaths) {
      provenance = 'verified';
    } else {
      // Reclaimed or pre-provenance chunks: the stitched file is the source.
      if (!sourcePath) {
        sourcePath = await ensureChapterAudioPrepared(request.bookId, request.chapterIndex, {
          priority: request.priority,
          origin: request.origin,
          requestId: request.requestId,
          signal: request.signal,
          tier: 'active',
          tts: offlineSourceWorker(identity),
          voice: identity.sourceVoice
        });
      }
      const sourceIdentity = await resolveStitchedOfflineSource(sourcePath, recipe, request.signal);
      provenance = sourceIdentity?.provenance === 'verified' ? 'verified' : 'legacy-unverified';
    }
  }
  const packaged = await offlineAudioPackage.ensureChapter({
    bookId: request.bookId,
    chapterIndex: request.chapterIndex,
    sourcePath: sourcePaths ? null : sourcePath,
    sourcePaths,
    sourceVariantKey: identity.sourceVariantKey,
    sourceFingerprint: recipe?.sourceFingerprint,
    provenance,
    signal: request.signal,
    beforePublish: async () => {
      if (request.signal?.aborted) throw Object.assign(new Error('Offline preparation cancelled'), { name: 'AbortError' });
      const books = await loadJSON(BOOKS_FILE, {});
      if (!books[request.bookId]) throw new Error('Book was deleted during offline preparation');
      const currentRecipe = await offlineSourceRecipe(
        request.bookId,
        request.chapterIndex,
        identity,
        request.signal
      );
      if (recipe?.sourceFingerprint !== currentRecipe?.sourceFingerprint) {
        throw Object.assign(new Error('Offline chapter source changed during preparation'), { name: 'AbortError' });
      }
      if (request.requestId && !request.requestId.startsWith('window-')) {
        const current = await generationJournal.getOfflinePreparation(request.bookId);
        if (current?.requestId !== request.requestId) {
          throw Object.assign(new Error('Offline preparation was replaced'), { name: 'AbortError' });
        }
      }
    }
  });
  // Playback readiness, voice fallback and narration status still read the
  // stitched file. Rebuild it after publication, off the narration pipeline.
  if (sourcePaths && packaged?.ready) {
    offlinePlaybackStitcher.schedule({
      key: `${request.bookId}:${request.chapterIndex}:${identity.sourceVariantKey}`,
      bookId: request.bookId,
      chapterIndex: request.chapterIndex,
      identity
    });
  }
  return packaged;
}

/**
 * Rebuild the stitched playback chapter from verified chunks and publish its
 * provenance marker. Returns null when the file exists or the chunks cannot
 * prove it; this optional work never narrates.
 */
async function stitchOfflinePlaybackChapter(recipe, signal = null) {
  const outputPath = recipe.worker.chapterPath(recipe.book.id, recipe.chapterIndex);
  const exists = await fs.stat(outputPath).then(stat => stat.size > 0, () => false);
  if (exists) return null;
  if (!await verifiedOfflineChunkSources(recipe, signal)) return null;
  const stitchedPath = await recipe.worker.concatenateChunks(
    recipe.book.id,
    recipe.chapterIndex,
    signal ? { signal } : undefined
  );
  throwIfOfflinePreparationAborted(signal);
  await publishStitchedOfflineSourceMarker(stitchedPath, recipe, signal);
  return stitchedPath;
}

// One single-threaded stitch at a time, beside the one package encode, keeps
// most host CPU for narration.
const offlinePlaybackStitcher = createOfflinePlaybackStitcher({
  shouldDefer: () => ttsQueue.hasForegroundWork(),
  stitch: async ({ bookId, chapterIndex, identity, signal }) => {
    const recipe = await offlineSourceRecipe(bookId, chapterIndex, identity, signal);
    if (recipe) await stitchOfflinePlaybackChapter(recipe, signal);
  },
  retain: (bookId, chapterIndex) => audioCacheBudget.retain(bookId, chapterIndex),
  onError: (error, job) => {
    console.warn(`Offline playback stitch failed for ${job.bookId}:${job.chapterIndex}: ${error.message}`);
  }
});

async function prepareOfflineChapterAudio(request) {
  const release = audioCacheBudget.retain(request.bookId, request.chapterIndex);
  try {
    return await finalizeOfflineChapterAudio(request, await prepareOfflineChapterSource(request));
  } finally {
    release();
  }
}

const offlinePreparationCoordinator = createOfflinePreparationCoordinator({
  stateStore: generationJournal,
  getBookChapters: getOfflineBookChapters,
  preparationIdentity: resolveOfflinePreparationIdentity,
  // Offline preparation owns a bounded active-variant pipeline. Inspect it
  // directly so progress checks cannot trigger the separate full-book premium
  // preparation feature.
  chapterStatus: request => inspectOfflineChapterAudio(
    request.bookId,
    request.chapterIndex,
    request
  ),
  shouldPrepareChapter: ({ chapter }) => !chapter?.empty,
  // Narration for later chapters keeps the TTS engine busy while one bounded
  // encode worker packages earlier chapters.
  prepareChapter: prepareOfflineChapterSource,
  finalizeChapter: finalizeOfflineChapterAudio,
  // Narrated chunks may wait behind other encodes. Recency alone does not
  // protect old chunks reused from an earlier session.
  retainChapter: ({ bookId, chapterIndex }) => audioCacheBudget.retain(bookId, chapterIndex),
  cancelRequest: requestId => {
    if (typeof requestId !== 'string' || !requestId) return;
    // Plans and queue are released synchronously; only journal cleanup is awaited.
    releaseGenerationClaimsWhere(claim => claim.requestId === requestId).catch(error =>
      console.warn(`Offline request release failed for ${requestId}: ${error.message}`));
  },
  discardRequest: requestId => generationJournal.removeChaptersForRequest(requestId),
  forgetFailures: ({ bookId, sourceVariantKey }) => generationJournal.clearBookQuarantine(bookId, sourceVariantKey),
  retryDelaysMs: [60 * 1000, 5 * 60 * 1000],
  beforeReadyCommit: rememberReadyOfflinePackage,
  onReady: async event => {
    await offlineReadinessNotifications.notifyOwners(event.record.owners, {
      bookId: event.record.bookId,
      title: event.book?.title || 'Your audiobook',
      bytesTotal: event.status.bytesTotal
    });
  },
  onError: (error, request) => {
    const chapter = Number.isInteger(request.chapterIndex) ? ` chapter ${request.chapterIndex + 1}` : '';
    console.warn(`Offline preparation failed for ${request.bookId}${chapter}: ${error.message}`);
  }
});

const getOfflineTransferManifest = createOfflineTransferManifest({
  getBookChapters: getOfflineBookChapters,
  chapterStatus: inspectOfflineChapterAudio,
  preparationStatus: (bookId, identity) => offlinePreparationCoordinator.status(bookId, identity),
  preparationIdentity: resolveOfflinePreparationIdentity
});
const offlineWindowPreparation = createOfflineWindowPreparation({
  getBookChapters: getOfflineBookChapters,
  prepareChapter: prepareOfflineChapterAudio,
  identity: resolveOfflinePreparationIdentity,
  onError: (error, { bookId }) => console.warn(`Offline window failed for ${bookId}: ${error.message}`)
});

const offlineRecovery = registerOfflineRecoveryRoutes(app, {
  requireAdmin, bookMutationLocks, loadInput: offlinePackageInput,
  audioPackage: offlineAudioPackage, readyPackages: offlineReadyPackages,
  afterRecovery: async bookId => {
    await offlinePreparationCoordinator.request(bookId);
    await offlinePreparationCoordinator.waitForIdle(bookId);
    return offlinePreparationCoordinator.status(bookId);
  }
});

const chapterAudioReconciler = createChapterAudioReconciler({
  cacheDir: CACHE_DIR,
  workers: () => [
    chunkedTTS,
    instantChunkedTTS,
    ...premiumVariantTtsWorkers.values()
  ],
  invalidateCache: invalidateChapterAudioCache,
  removeGenerationClaims: (bookId, chapterIndexes) =>
    generationJournal.removeChapterIndexes(bookId, chapterIndexes)
});

chapterRebuildService = createChapterRebuildService({
  files: {
    books: BOOKS_FILE,
    positions: POSITIONS_FILE,
    bookmarks: BOOKMARKS_FILE,
    transitions: CHAPTER_TRANSITIONS_FILE
  },
  cacheDir: CACHE_DIR,
  xbookStore,
  bookDocument,
  locks: bookMutationLocks,
  loadJSON,
  saveJSON,
  // Routes books.json writes through the critical store (validation, bounded
  // backups, fail-closed on a missing initialized file) instead of the
  // module's raw jsonStore.update default.
  updateJSON,
  afterCommit: async ({ bookId, plan }) => {
    chunkedTTS.cancelBook(bookId);
    instantChunkedTTS.cancelBook(bookId);
    // Live streams and their timelines were prepared under the old chapter
    // numbering; their listeners reload at their own position (410).
    playbackOrchestrator.evictBookTimelines(bookId);
    await Promise.all([
      hlsAudioStreamer.evictBook(bookId),
      premiumPrep.stopBook(bookId),
      playbackPrefetch.removeBook(bookId),
      offlinePreparationCoordinator.cancel(bookId, { remove: true }),
      offlineWindowPreparation.cancelBook(bookId),
      offlineAudioPackage.cancelBook(bookId)
    ]);
    await Promise.all([
      premiumPrep.waitForIdle(bookId),
      chunkedTTS.waitForIdle(bookId),
      instantChunkedTTS.waitForIdle(bookId),
      offlinePreparationCoordinator.waitForIdle(bookId),
      offlineAudioPackage.waitForIdle(bookId)
    ]);
    // Last: a package that published while the others drained may have
    // scheduled a stitch, and its rename must land before reconciliation.
    await offlinePlaybackStitcher.cancelBook(bookId);
    const books = await loadJSON(BOOKS_FILE, {});
    await chapterAudioReconciler.reconcile({
      bookId,
      transition: plan.transition,
      nextChapters: plan.candidate.chapters,
      language: books[bookId]?.language || 'en'
    });
  },
  onPostCommitError: ({ bookId, error }) => {
    console.error(`Chapter rebuild committed for ${bookId}, but audio reconciliation failed: ${error.message}`);
  }
});
registerLibraryBookRoutes(app, {
  coverDisplay: createCoverDisplay({ cacheDir: CACHE_DIR }),
  onLibraryOpened: () => narrationEngines.warm(getActiveVoice()),
  booksFile: BOOKS_FILE,
  shelvesFile: SHELVES_FILE,
  loadJSON,
  updateJSON,
  jsonStore,
  shelves,
  userIdFromRequest: req => positionUserId(req),
  publicBookRecord,
  publicBookRecordWithCoverArtifact,
  bookMutationLocks,
  bookDeletionService,
  DELETE_BOOK_RESULT,
  bookMetadataRefreshService,
  REFRESH_BOOK_RESULT,
  chapterRebuildService,
  getChaptersCached,
  getCachedChapterStructure: bookDocument.getCachedChapterStructure,
  normalizeChapterTitleForDisplay,
  isXBookPath,
  xbookStore,
  canonicalBookCoverPath,
  readValidatedLibraryCover,
  shouldRefreshCachedCover,
  coverRecentlyChecked,
  removeFileIfExists,
  ensureBookCover,
  persistCanonicalCoverPath,
  coverRefreshGate,
  coverRefreshRateLimit,
  coverRefreshJobs,
  sendServerError
});

function prioritizeForegroundBook(bookId) {
  const queuedJobs = ttsQueue.prioritizeBook(bookId);
  return {
    queuedJobs,
    queuedPreparation: offlinePreparationCoordinator.prioritize(bookId),
    foregroundPreferred: ttsQueue.foregroundBookId() === bookId
  };
}

registerPlaybackRoutes(app, {
  playbackOrchestrator,
  ttsForTier,
  generationJournal,
  offlinePreparationCoordinator,
  chapterAudioStreamer,
  hlsAudioStreamer,
  serveAudioFile,
  sendServerError,
  fs,
  getBookChapters: getOfflineBookChapters,
  getOfflineChapterAudio: async ({ bookId, chapterIndex, packageVariantKey }) => {
    const { chapters } = await getOfflineBookChapters(bookId);
    if (!chapters[chapterIndex] || chapters[chapterIndex].empty) {
      const error = new Error('Chapter not found');
      error.statusCode = 404;
      throw error;
    }
    return inspectOfflineChapterAudio(bookId, chapterIndex, { packageVariantKey });
  },
  getOfflineTransferManifest,
  offlineWindowPreparation,
  offlineReadinessNotifications,
  prioritizeForegroundBook,
  canPrioritizeForegroundBook: async (req, bookId) => {
    const books = await loadJSON(BOOKS_FILE, {});
    if (!books[bookId]) return false;
    // Positive admin test; any other (or missing) role must hold the book.
    if (req.user?.role === 'admin') return true;
    const userId = positionUserId(req);
    const [shelvesStore, positionsStore] = await Promise.all([
      loadJSON(SHELVES_FILE, {}),
      loadJSON(POSITIONS_FILE, {})
    ]);
    return shelves.shelfForUser(shelvesStore, userId).includes(bookId) ||
      Object.hasOwn(positionsForUser(positionsStore, userId), bookId);
  },
  retryImportWarmup: ({ bookId }) => retryImportedBookAudio(bookId),
  // The session id must match the one the position-save route builds, or the
  // look-ahead session this creates can never be retired: that route keys on
  // positionUserId(req) (which falls back to 'default'), so the 'legacy'
  // fallback here produced "legacy:<device>" against its "default:<device>"
  // and removeSession never matched. Deliberately NOT changed in
  // offlinePreparationOwner below -- that key is persisted in push
  // subscriptions, and rewriting it would orphan existing registrations.
  onCurrentChapterPrepared: ({ req, bookId, chapterIndex, prepared }) => observePlaybackHorizon({
    bookId,
    chapterIndex,
    sessionId: `${positionUserId(req)}:${syncDeviceId(req)}`,
    voiceId: prepared?.voiceId,
    tier: prepared?.servedTier === 'instant' ? 'instant' : 'active'
  }),
  offlinePreparationOwner: req =>
    `${req.user?.id || 'legacy'}:${syncDeviceId(req)}`,
  rateLimitWindowMs: RATE_LIMIT_WINDOW,
  rateLimitMax: RATE_LIMIT_MAX
});

// =========================================================================
// Chunk API endpoints that still reach into server-local state
// =========================================================================


// =========================================================================

// API: Save/load playback position
const userLibraryState = createUserLibraryState({ crypto });
const {
  DEFAULT_USER_ID,
  PAIRING_CODE_TTL_MS,
  sanitizeSyncId,
  userIdFromRequest: positionUserId,
  deviceIdFromRequest: syncDeviceId,
  syncDisplayName,
  newUserId,
  normalizeUsersStore,
  upsertDevice,
  publicProfile: publicSyncProfile,
  normalizePositionsStore,
  removeBookPositions,
  setBookPositionsStructureKey,
  migrateUserScopedStore,
  migrateUserData,
  migratePositions,
  positionForBook,
  positionsForUser,
  positionsForBooks,
  normalizePairingCode,
  hashPairingCode,
  createPairingCode,
  recordPosition
} = userLibraryState;
registerAudioPrepRoutes(app, {
  getBookNarration, setBookNarration, getPreparationStatus, withNarrationLock,
  requireAdmin,
  booksFile: BOOKS_FILE,
  shelvesFile: SHELVES_FILE,
  positionsFile: POSITIONS_FILE,
  settingsFile: SETTINGS_FILE,
  loadJSON,
  updateJSON,
  fs,
  shelves,
  positionsForUser,
  ttsQueue,
  premiumPrep,
  offlinePreparationCoordinator,
  getChaptersCached,
  chunkedTTS,
  getTTSVariantKey,
  getActiveInstantVoice,
  isPremiumPrepEnabled,
  isPremiumVoiceActive,
  updateSettingsCache,
  userIdFromRequest: positionUserId,
  getAvailableVoices,
  transformNarrationText,
  getChunkSizeForVoice,
  getSplitPolicyForVoice,
  getTTSVariantKeyForVoice,
  getTtsOutputFormatForVoice,
  sendServerError,
  findPreferredAudioStartChapterIndex
});
registerSyncPositionRoutes(app, {
  booksFile: BOOKS_FILE,
  usersFile: USERS_FILE,
  positionsFile: POSITIONS_FILE,
  listeningQueueFile: LISTENING_QUEUE_FILE,
  transitionsFile: CHAPTER_TRANSITIONS_FILE,
  loadJSON,
  updateJSON,
  jsonStore,
  bookMutationLocks,
  userIdFromRequest: positionUserId,
  syncDeviceId,
  sanitizeSyncId,
  DEFAULT_USER_ID,
  newUserId,
  syncDisplayName,
  normalizeUsersStore,
  upsertDevice,
  publicSyncProfile,
  migrateUserData,
  userDataFiles: {
    positions: POSITIONS_FILE,
    bookmarks: BOOKMARKS_FILE,
    shelves: SHELVES_FILE,
    listeningQueues: LISTENING_QUEUE_FILE,
    clientSettings: CLIENT_SETTINGS_FILE
  },
  recordPosition,
  positionForBook,
  positionsForUser,
  positionsForBooks,
  positionMatchesChapterStructure,
  mapStateWriteToCurrent,
  observePlaybackHorizon,
  playbackPrefetch,
  computeListeningStats,
  sendServerError
});


async function extractBookChapters(bookPath) {
  return bookDocument.extractChapters(bookPath);
}

async function extractBookMetadata(bookPath) {
  return bookDocument.extractMetadata(bookPath);
}

// Warm one preferred content chapter after ingestion. Library membership alone
// must never create full-title generation work.
async function warmImportedBookAudio(bookId, bookPath) {
  const books = await loadJSON(BOOKS_FILE, {});
  const book = books[bookId];
  if (!book || deletedBookIds.has(bookId)) return;

  const preloader = createImportAudioWarmup({
    getChapters: getChaptersCached,
    preferredStartIndex: findPreferredAudioStartChapterIndex,
    generateChapter: async ({ chapterIndex, chapter, language, priority, voice }) => {
      if (deletedBookIds.has(bookId)) throw new Error('Book was deleted during audio generation');
      console.log(`[book-audio] Generating chapter ${chapterIndex}: "${chapter.title}"`);
      await ensureChapterAudioPrepared(bookId, chapterIndex, {
        priority,
        voice,
        tts: fixedNarrationWorker(voice),
        origin: GENERATION_ORIGIN.IMPORT_WARMUP,
        tier: 'active'
      });
    },
    onProgress: async progress => {
      if (deletedBookIds.has(bookId)) return;
      await updateJSON(BOOKS_FILE, current => {
        const record = current[bookId];
        if (!record || deletedBookIds.has(bookId)) return jsonStore.SKIP_SAVE;
        record.audioGenerationState = progress.state;
        record.audioGeneratedChapters = progress.generatedChapters;
        record.audioGenerationTotal = progress.totalChapters;
        record.audioGenerationUpdatedAt = new Date().toISOString();
        if (progress.error) record.audioGenerationError = progress.error;
        else delete record.audioGenerationError;
        if (progress.state === 'partial') {
          record.chapter1Ready = progress.warmedChapterIndex === 0;
          record.preloadedThrough = progress.warmedChapterIndex;
        }
      });
    }
  });

  return preloader.generate({
    bookId,
    bookPath,
    language: book.language || 'en',
    voice: getActiveVoice(bookId)
  });
}

async function retryImportedBookAudio(bookId) {
  if (isRecordingId(bookId)) throw Object.assign(new Error('Recorded audio cannot be regenerated.'), { statusCode: 409 });
  const books = await loadJSON(BOOKS_FILE, {});
  const book = books[bookId];
  if (!book || deletedBookIds.has(bookId)) {
    const error = new Error('Book not found');
    error.statusCode = 404;
    throw error;
  }
  await updateJSON(BOOKS_FILE, current => {
    const record = current[bookId];
    if (!record || deletedBookIds.has(bookId)) return jsonStore.SKIP_SAVE;
    record.audioGenerationState = 'generating';
    record.audioGeneratedChapters = 0;
    delete record.audioGenerationTotal;
    delete record.audioGenerationError;
    record.audioGenerationUpdatedAt = new Date().toISOString();
  });
  setImmediate(() => {
    warmImportedBookAudio(bookId, book.path).catch(error => {
      console.error(`Import audio retry failed for ${bookId}:`, error);
    });
  });
}

// Backfill totalDuration/chapterCount for books missing them (runs once on startup, non-blocking)
async function backfillDurations() {
  try {
    // Compute durations outside the lock (chapter parsing is slow),
    // then apply them under it.
    const books = await loadJSON(BOOKS_FILE, {});
    const metadata = {};
    for (const bookId of Object.keys(books)) {
      const book = books[bookId];
      if (book.totalDuration !== undefined && book.chapterCount !== undefined) continue;
      try {
        const chapters = await getChaptersCached(book.path);
        metadata[bookId] = {
          chapterCount: chapters.length,
          totalDuration: chapters.reduce((sum, ch) => sum + (ch.estimatedDuration || 0), 0)
        };
      } catch (err) {
        // Skip books that fail to parse
      }
    }
    if (Object.keys(metadata).length > 0) {
      await updateJSON(BOOKS_FILE, (current) => {
        let updated = false;
        for (const [bookId, fields] of Object.entries(metadata)) {
          const record = current[bookId];
          if (!record) continue;
          if (record.totalDuration === undefined) {
            record.totalDuration = fields.totalDuration;
            updated = true;
          }
          if (record.chapterCount === undefined) {
            record.chapterCount = fields.chapterCount;
            updated = true;
          }
        }
        if (!updated) return jsonStore.SKIP_SAVE;
      });
    }
  } catch (err) {
    console.error('Duration backfill error:', err.message);
  }
}

// Feature: measure per-chapter durations that were never recorded. A duration
// is only captured when a chapter is concatenated live (recordMeasuredChapter-
// Duration via onChapterConcatenated), so most books have few. Here we probe
// any COMPLETE chapter audio file already sitting in cache/ whose duration is
// still missing, and persist it — so progress %/time-left stop running on
// estimates. Reuses chunkedTTS.chapterPath (variant-scoped naming) and
// probeAudioDurationSeconds; writes go through a single batched updateJSON.
// Runs after listen, non-blocking, tiny concurrency; skips cleanly when
// ffprobe is unavailable (every probe returns null → nothing measured).
async function backfillChapterDurations() {
  try {
    const books = await loadJSON(BOOKS_FILE, {});

    // Build the work list first (only chapters missing a duration whose
    // concatenated audio file actually exists on disk).
    const targets = [];
    for (const [bookId, book] of Object.entries(books)) {
      const count = Number(book.chapterCount);
      if (!Number.isInteger(count) || count <= 0) continue;
      const durations = Array.isArray(book.chapterDurations) ? book.chapterDurations : [];
      for (let i = 0; i < count; i++) {
        const have = Number(durations[i]);
        if (Number.isFinite(have) && have > 0) continue; // already measured
        let filePath;
        try { filePath = ttsForTier('active', bookId).chapterPath(bookId, i); } catch { continue; }
        try { await fs.access(filePath); } catch { continue; } // no complete audio on disk
        targets.push({ bookId, chapterIndex: i, filePath });
      }
    }
    if (targets.length === 0) return;

    // Probe with tiny concurrency (2). probeAudioDurationSeconds swallows all
    // errors and returns null, so a missing ffprobe simply yields no results.
    const results = [];
    let cursor = 0;
    async function worker() {
      while (cursor < targets.length) {
        const t = targets[cursor++];
        const seconds = await probeAudioDurationSeconds(t.filePath);
        if (seconds !== null) results.push({ bookId: t.bookId, chapterIndex: t.chapterIndex, seconds });
      }
    }
    await Promise.all([worker(), worker()]);
    if (results.length === 0) return; // ffprobe unavailable, or files unreadable

    // Persist every measurement in one locked write. Mirrors the dedup/total-
    // Duration recompute in recordMeasuredChapterDuration.
    let measured = 0;
    const booksTouched = new Set();
    await updateJSON(BOOKS_FILE, (current) => {
      let updated = false;
      for (const { bookId, chapterIndex, seconds } of results) {
        const book = current[bookId];
        if (!book) continue;
        const durations = Array.isArray(book.chapterDurations) ? book.chapterDurations.slice() : [];
        if (Math.abs((Number(durations[chapterIndex]) || 0) - seconds) < 0.25) continue;
        durations[chapterIndex] = seconds;
        book.chapterDurations = durations;
        if (Number.isInteger(book.chapterCount) && book.chapterCount > 0) {
          const full = durations.slice(0, book.chapterCount);
          if (full.length === book.chapterCount && full.every(v => Number.isFinite(v) && v > 0)) {
            book.totalDuration = full.reduce((sum, v) => sum + v, 0);
          }
        }
        measured++;
        booksTouched.add(bookId);
        updated = true;
      }
      if (!updated) return jsonStore.SKIP_SAVE;
    });

    if (measured > 0) {
      console.log(`[backfill] measured ${measured} chapter duration${measured === 1 ? '' : 's'} across ${booksTouched.size} book${booksTouched.size === 1 ? '' : 's'}`);
    }
  } catch (err) {
    console.error('Chapter-duration backfill error:', err.message);
  }
}

async function backfillNarrationArtifacts() {
  try {
    const books = await loadJSON(BOOKS_FILE, {});
    let indexed = 0;
    for (const [bookId, book] of Object.entries(books)) {
      if (!book?.path || deletedBookIds.has(bookId)) continue;
      const variants = [getActiveVoice(bookId), getActiveInstantVoice(bookId)]
        .filter((voice, index, all) => voice && all.indexOf(voice) === index)
        .map(voice => ({ voice, tts: fixedNarrationWorker(voice) }));
      let chapters;
      try {
        chapters = await getChaptersCached(book.path);
      } catch {
        continue;
      }
      for (let chapterIndex = 0; chapterIndex < chapters.length; chapterIndex++) {
        const chapter = chapters[chapterIndex];
        if (!chapter?.text) continue;
        for (const variant of variants) {
          indexed += await variant.tts.indexChapterArtifacts(
            bookId,
            chapterIndex,
            chapter.text,
            book.language || 'en',
            { voice: variant.voice }
          );
          // Plans run off the main thread; still yield between chapters so
          // request handlers interleave with the sweep's hashing and stats.
          await new Promise(resolve => setImmediate(resolve));
        }
      }
    }
    if (indexed > 0) {
      console.log(`[backfill] indexed ${indexed} existing narration chunk${indexed === 1 ? '' : 's'} for selective reuse`);
    }
  } catch (error) {
    console.error('Narration artifact backfill error:', error.message);
  }
}

const preferencesRoutes = registerPreferencesRoutes(app, {
  requireAdmin,
  annasAuthFile: ANNAS_AUTH_FILE,
  chatterboxVoicesEnabled: !ALLOWED_VOICE_PROVIDERS || ALLOWED_VOICE_PROVIDERS.has('chatterbox'),
  availableVoices: AVAILABLE_VOICES,
  cacheDir: CACHE_DIR,
  customVoicesFile: CUSTOM_VOICES_FILE,
  customVoiceDir: CHATTERBOX_VOICE_DIR,
  dataDir: DATA_DIR,
  defaultVoice: DEFAULT_VOICE,
  getAvailableVoices: getOfferedVoices,
  getAnnasConfig,
  getCurrentVoice: getActiveVoice,
  getEngineProcessHints: () => ({
    kokoro: narrationEngines.processHint('kokoro:am_onyx'),
    chatterbox: narrationEngines.processHint('chatterbox:brick-scott'),
    'moss-nano': narrationEngines.processHint('moss-nano:Nathan')
  }),
  getMossNanoStatusHint: narrationRuntime.mossNanoStatusHint,
  onMossNanoStatus: status => { mossNanoModelsUnavailable = status === 'models-uninstalled'; },
  getNarrationVariants: () => registeredVoiceEntries().map(v => ({ id: v.id, variantKey: getTTSVariantKeyForVoice(v.id) })),
  voiceSampleVariantKey: getTTSVariantKeyForVoice,
  voiceSampleGenerator: async ({ voiceId, outputPath, signal }) => {
    const entry = availableVoiceEntries().find(v => v.id === voiceId);
    const sample = entry?.languageCode === 'zh' ? '清晨的阳光照进图书馆。她打开一本书，开始安静地阅读。'
      : entry?.languageCode === 'ja' ? '朝の光が図書館の窓から差し込みました。彼女は静かに本を開きました。' : SAMPLE_TEXT;
    const id = await ttsQueue.enqueue({ text: sample, outputPath, voice: voiceId,
      language: entry?.languageCode || 'en', priority: 'immediate', signal });
    const cancel = () => ttsQueue.cancel(id);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    try { await ttsQueue.waitFor(id); }
    finally { signal?.removeEventListener('abort', cancel); }
  },
  gutenberg,
  loadJSON,
  onVoiceSelected: startProviderServersForVoice,
  prepareVoiceProvider: startProviderServersForVoice,
  sampleText: SAMPLE_TEXT,
  settingsFile: SETTINGS_FILE,
  TTSQueue,
  updateSettingsCache,
  voiceSamplesDir: VOICE_SAMPLES_DIR,
  updateCustomVoiceRegistry,
  zlibrary
});

const playbackHealthStore = createPlaybackHealthStore({ file: PLAYBACK_HEALTH_FILE, jsonStore });
registerPlaybackHealthRoutes(app, { store: playbackHealthStore });
registerClientTelemetryRoutes(app, {
  store: createClientTelemetryStore({ file: CLIENT_TELEMETRY_FILE, jsonStore }),
  trail: serverTrail,
  requireAdmin
});

registerDiagnosticsRoutes(app, {
  requireAdmin,
  collectDiagnostics: createOperatorDiagnostics({
    dataDir: DATA_DIR,
    cacheDir: CACHE_DIR,
    getQueueStatus: () => ttsQueue.getQueueStatus(),
    getEngineStatus: preferencesRoutes.getEngineStatus,
    getPlaybackHealth: () => playbackHealthStore.summarize({ days: 7 })
  })
});

registerBookmarksRoutes(app, {
  bookmarksFile: BOOKMARKS_FILE,
  booksFile: BOOKS_FILE,
  clientSettingsFile: CLIENT_SETTINGS_FILE,
  jsonStore,
  loadJSON,
  transitionsFile: CHAPTER_TRANSITIONS_FILE,
  updateJSON,
  withBookStateLock: bookMutationLocks.withBookStateLock
});

registerListeningQueueRoutes(app, {
  listeningQueueFile: LISTENING_QUEUE_FILE,
  booksFile: BOOKS_FILE,
  positionsFile: POSITIONS_FILE,
  loadJSON,
  updateJSON,
  withBookStateLock: bookMutationLocks.withBookStateLock
});

const audiobookRoutes = registerAudiobookRoutes(app, {
  configFile: path.join(DATA_DIR, 'audiobooks.json'), cacheDir: CACHE_DIR, searchCoverService,
  readSettingsSync, requireAdmin, booksStore, userIdFor: positionUserId, publicBookRecord,
  async canContinueRequest(accountId) {
    if (accountId === null) return Boolean(XANDRIO_TOKEN || TRUSTED_LAN_ALLOWED);
    const user = await accountsStore.findById(accountId);
    return user?.role === 'admin' && !user.disabled;
  },
  importClaims: createImportClaims({ directory: IMPORT_CLAIMS_DIR }), bookMutationLocks, addBookToShelf,
  downloadImportGate, rejectWhenStorageFull,
  // Admission already reclaimed space. Recheck the hard floor for each
  // input/output file without scanning the entire TTS cache per track.
  ensureSpace: bytes => audioCacheBudget.ensureWritableSpace(bytes, { reclaim: false }),
  createImportJob, progressForImportJob, emitImportJob
});

registerOperatorPolicyRoutes(app, {
  requireAdmin,
  settingsFile: SETTINGS_FILE,
  jsonStore,
  updateSettingsCache(settings) {
    updateSettingsCache(settings);
    if (!operatorPolicyStatus(settings).unverifiedSourcesEnabled) audiobookRoutes.invalidate();
  }
});

registerBookGuideRoutes(app, {
  service: bookGuideService,
  requireAdmin,
  prepareNarrationAudio: prepareBookGuideNarrationAudio,
  narrationStatus: getBookGuideNarrationStatus,
  narrationVariant: () => bookGuideNarrationTTS.currentVariantSegment() || 'default',
  serveAudioFile,
  setBookCategory: async (bookId, category) => {
    if (!['nonfiction', 'unknown'].includes(category)) {
      const error = new Error('Invalid study-guide category');
      error.code = 'BOOK_GUIDE_CATEGORY_INVALID';
      error.statusCode = 400;
      throw error;
    }
    let result = null;
    await bookMutationLocks.withBookStateLock(bookId, () => updateJSON(BOOKS_FILE, books => {
      const book = books[bookId];
      if (!book) {
        const error = new Error('Book not found');
        error.code = 'BOOK_GUIDE_BOOK_NOT_FOUND';
        error.statusCode = 404;
        throw error;
      }
      if (category === 'nonfiction') {
        book.studyGuideCategory = 'nonfiction';
        book.studyGuideCategorySetAt = new Date().toISOString();
      } else {
        delete book.studyGuideCategory;
        delete book.studyGuideCategorySetAt;
      }
      result = {
        bookId,
        category: book.studyGuideCategory || 'unknown',
        setAt: book.studyGuideCategorySetAt || null
      };
    }));
    return result;
  }
});

registerPronunciationRoutes(app, { pronunciationService, loadBooks: () => loadJSON(BOOKS_FILE, {}) });

function createConfiguredServer() {
  const keyPath = process.env.HTTPS_KEY_FILE || process.env.SSL_KEY_FILE;
  const certPath = process.env.HTTPS_CERT_FILE || process.env.SSL_CERT_FILE;

  if (!keyPath && !certPath) {
    return { server: http.createServer(app), protocol: 'http' };
  }

  if (!keyPath || !certPath) {
    throw new Error('Both HTTPS_KEY_FILE and HTTPS_CERT_FILE are required to enable HTTPS.');
  }

  return {
    server: https.createServer({
      key: fsSync.readFileSync(keyPath),
      cert: fsSync.readFileSync(certPath)
    }, app),
    protocol: 'https'
  };
}

let runningServer = null;
let instanceLock = null;

if (require.main === module) {
  // Start server
  ensureDirectories().then(async () => {
    // Restart downtime is listener-visible, so record where startup goes.
    const startupPhases = [];
    let startupMark = Date.now();
    const startupPhase = name => {
      const now = Date.now();
      startupPhases.push(`${name} ${now - startupMark}ms`);
      startupMark = now;
    };
    // Before anything that reads or sweeps DATA_DIR: one server per data
    // directory. A restart waits briefly for the previous process to exit.
    instanceLock = await acquireInstanceLock({
      dataDir: DATA_DIR,
      waitMs: positiveInteger(process.env.XANDRIO_INSTANCE_LOCK_WAIT_MS, 20_000)
    });
    const formatVersion = await ensureDataFormatVersion({ dataDir: DATA_DIR });
    if (formatVersion.created) console.log(`Initialized ${DATA_DIR}/format-version at ${formatVersion.version}`);
    if (formatVersion.upgradedFrom) console.log(`Raised data format version ${formatVersion.upgradedFrom} -> ${formatVersion.version}`);
    const sweptDataTemps = await removeAbandonedJsonStoreTemps(DATA_DIR).catch(error => {
      console.warn(`Data temp-file sweep failed: ${error.message}`);
      return 0;
    });
    if (sweptDataTemps) console.log(`Removed ${sweptDataTemps} temp file(s) left by dead writers in ${DATA_DIR}`);
    const runtime = await runtimeDependencies.check();
    if (runtime.node.tooOld) {
      throw new Error(`${runtime.node.detail}; install a supported Node.js release`);
    }
    if (!runtime.ok) console.error(`Runtime dependencies missing (/ready will report not-ready): ${runtime.failures.join('; ')}`);
    if (!XANDRIO_TOKEN && !TRUSTED_LAN_ALLOWED && (await accountsStore.count()) === 0) {
      throw new Error(
        `No accounts in ${ACCOUNTS_FILE} and XANDRIO_TOKEN is unset, but trusted-LAN mode is disabled for production deployments. ` +
        'Check DATA_DIR, create an admin with scripts/manage-accounts.js, set XANDRIO_TOKEN, or set XANDRIO_ALLOW_TRUSTED_LAN=1.'
      );
    }
    startupPhase('instance lock');
    await updateJSON(BOOKS_FILE, books => (
      removeLegacyImportReviewState(books) ? undefined : jsonStore.SKIP_SAVE
    ));
    startupPhase('library migration');
    const artifactRepair = await reconcileBookArtifactPaths({
      cacheDir: CACHE_DIR,
      loadBooks: () => booksStore.load(),
      saveBooks: books => booksStore.save(books)
    });
    if (artifactRepair.repairedBooks) {
      console.log(
        `Recovered ${artifactRepair.repairedPaths} stored artifact path(s) ` +
        `for ${artifactRepair.repairedBooks} book(s)`
      );
    }
    startupPhase('artifact paths');
    // A missing books.json reads as an empty library; sweep nothing then.
    const importClaimSweep = await sweepAbandonedImportClaims({
      directory: IMPORT_CLAIMS_DIR,
      cacheDir: CACHE_DIR,
      removeFile: file => isRecordingDirectory(file) ? fs.rm(file, { recursive: true, force: true }) : fs.unlink(file),
      loadBooks: async () => {
        await fs.access(BOOKS_FILE);
        return booksStore.load();
      }
    }).catch(error => {
      console.error(`Interrupted import cleanup failed: ${error.message}`);
      return { removed: 0 };
    });
    if (importClaimSweep.removed) {
      console.log(`Removed ${importClaimSweep.removed} file(s) left by interrupted imports`);
    }
    startupPhase('interrupted imports');
    const recoveredRebuilds = await chapterRebuildService.recoverAll();
    if (recoveredRebuilds.length) {
      console.log(`Recovered ${recoveredRebuilds.length} interrupted chapter rebuild(s)`);
    }
    const orphanedRebuilds = await chapterRebuildService.sweepOrphanedRebuildArtifacts().catch(error => {
      console.warn(`Orphaned rebuild file sweep failed: ${error.message}`);
      return { removed: 0 };
    });
    if (orphanedRebuilds.removed) {
      console.log(`Removed ${orphanedRebuilds.removed} rebuild file(s) of deleted books`);
    }
    startupPhase('chapter rebuilds');
    const libraryStateRepair = await bookDeletionService.reconcileLibraryState({
      loadBooks: loadReadableCatalog
    });
    const repairedEntries = Object.values(libraryStateRepair.removed).reduce((sum, count) => sum + count, 0);
    if (repairedEntries) {
      console.log(`Dropped ${repairedEntries} library-state entr${repairedEntries === 1 ? 'y' : 'ies'} for deleted books`);
    }
    startupPhase('library state');
    const deletedArtifactSweep = await sweepDeletedBookArtifacts().catch(error => {
      console.error(`Deleted-book artifact sweep failed: ${error.message}`);
      return { removed: 0, failed: [] };
    });
    if (deletedArtifactSweep.removed) {
      console.log(`Removed ${deletedArtifactSweep.removed} file(s) left by interrupted book deletions`);
    }
    if (deletedArtifactSweep.failed?.length) {
      console.warn(`Could not remove ${deletedArtifactSweep.failed.length} file(s) of deleted books:`, deletedArtifactSweep.failed);
    }
    startupPhase('deleted-book artifacts');
    const recoveredGuides = await bookGuideService.restore();
    if (recoveredGuides.resumed) {
      console.log(`Recovered ${recoveredGuides.resumed} interrupted book guide job(s)`);
    }
    narrationEngines.start('kokoro:af_heart');
    narrationEngines.start('chatterbox:brick-scott');
    startProviderServersForVoice(getActiveVoice());
    startupPhase('guide jobs');
    const generationCleanup = await generationJournal.discardLegacySpeculativeChapters();
    if (generationCleanup.discarded) {
      console.log(`Discarded ${generationCleanup.discarded} transient chapter generation intent(s)`);
    }
    if (generationCleanup.discardedBookIds?.length) {
      const affectedBooks = new Set(generationCleanup.discardedBookIds);
      await updateJSON(BOOKS_FILE, books => {
        let changed = false;
        for (const bookId of affectedBooks) {
          const book = books[bookId];
          if (!book) continue;
          book.audioGenerationState = 'partial';
          book.chapter1Ready = false;
          delete book.preloadedThrough;
          delete book.audioGenerationError;
          changed = true;
        }
        return changed ? undefined : jsonStore.SKIP_SAVE;
      });
      await generationJournal.acknowledgeBookMetadataResets([...affectedBooks]);
    }
    // Before premium prep resumes, so no restored job keeps an excluded voice.
    const droppedPins = await dropExcludedBookPins();
    if (droppedPins) console.log(`Voice allowlist: dropped ${droppedPins} book narrator pin(s) to excluded providers`);
    if (mossNano.enabled()) {
      // External supervisors can expose an uninstalled worker too. Discover
      // that state before restoring durable work into the shared TTS lane.
      try {
        const response = await fetch(`${mossNano.baseUrl()}/health`, { signal: AbortSignal.timeout(2500) });
        mossNanoModelsUnavailable = (await response.json()).status === 'models-uninstalled';
      } catch { /* An offline worker may still be starting; existing retry applies. */ }
    }
    startupPhase('generation journal');
    await premiumPrep.restore().catch(err => console.warn(`Premium prep recovery failed: ${err.message}`));
    startupPhase('premium prep');
    // Journal entries can outlive their book (deleted while generation was
    // pending) or their chapter (re-segmented import). Replaying one would
    // clear the deletion tombstone and render audio for a title the library
    // no longer has, so recovery checks the catalog first and purges strays.
    const recoveryBooks = await loadJSON(BOOKS_FILE, {});
    const recoveryChapterCounts = new Map();
    const isRecoveredChapterCurrent = async (bookId, chapterIndex) => {
      const book = recoveryBooks[bookId];
      if (!book?.path) return false;
      if (!recoveryChapterCounts.has(bookId)) {
        recoveryChapterCounts.set(bookId, getChaptersCached(book.path)
          .then(chapters => chapters.length)
          .catch(() => (Number.isInteger(book.chapterCount) && book.chapterCount > 0 ? book.chapterCount : 0)));
      }
      return chapterIndex < await recoveryChapterCounts.get(bookId);
    };
    // Download retries wait for their own time; the coordinator starts them.
    const heldRequests = await offlinePreparationCoordinator.heldRequests();
    const ordinaryRecovery = await Promise.all([
      chunkedTTS.resumePendingChapters({
        heldRequests,
        recoverAllVariants: true,
        fixedWorkers: true,
        isChapterCurrent: isRecoveredChapterCurrent
      })
    ]).catch(err => {
      console.warn(`Chapter generation recovery failed: ${err.message}`);
      return [];
    });
    const resumedChapters = ordinaryRecovery.reduce((count, report) => count + (report.resumed?.length || 0), 0);
    const failedChapters = ordinaryRecovery.reduce((count, report) => count + (report.failed?.length || 0), 0);
    const purgedChapters = ordinaryRecovery.reduce((count, report) => count + (report.purged?.length || 0), 0);
    if (resumedChapters || failedChapters || purgedChapters) {
      console.log(`Chapter generation recovery: ${resumedChapters} resumed, ${failedChapters} failed, ${purgedChapters} purged`);
    }
    startupPhase('generation recovery');
    const offlineRecovery = await replayOfflinePreparations({
      offlinePreparationCoordinator
    }).catch(err => {
      console.warn(`Offline preparation recovery failed: ${err.message}`);
      return { resumedBooks: 0, resumedChapters: 0, failedBooks: [] };
    });
    if (offlineRecovery.resumedBooks || offlineRecovery.failedBooks.length) {
      console.log(
        `Offline preparation recovery: ${offlineRecovery.resumedBooks} title(s), ` +
        `${offlineRecovery.resumedChapters} chapter(s), ${offlineRecovery.failedBooks.length} failed`
      );
    }
    startupPhase('offline recovery');
    await audiobookRoutes.recover().catch(() => console.warn('Could not recover pending TorBox requests.'));
    const { server, protocol } = createConfiguredServer();
    runningServer = server;
    server.listen(PORT, HOST, () => {
      startupPhase('listen');
      console.log(`Xandrio running at ${protocol}://${HOST}:${PORT}`);
      console.log(`[startup] ${Math.round(process.uptime() * 1000)}ms since process start: ${startupPhases.join(', ')}`);
      audioCacheBudget.start();
      startEventLoopMonitor({ onStall: stall => serverTrail.noteStall(stall) });
      serverTrail.sampleMemory();
      setInterval(() => serverTrail.sampleMemory(), 60 * 1000).unref();
      // Non-blocking backfill
      backfillDurations()
        .catch(err => console.error('Backfill failed:', err.message))
        .then(() => backfillChapterDurations())
        .catch(err => console.error('Chapter-duration backfill failed:', err.message))
        .then(() => backfillNarrationArtifacts())
        .catch(err => console.error('Narration artifact backfill failed:', err.message));
    });
  }).catch(err => {
    console.error('Failed to start Xandrio:', err.message);
    shutdown(1);
  });
}

const shutdownController = createGracefulShutdown({
  getServer: () => runningServer,
  onStart: () => { ttsQueue.suspend(); audiobookRoutes.suspend(); },
  // Finite work only. Queued narration resumes from durable chapter intents,
  // and open-ended audio streams reconnect after restart.
  isIdle: () => {
    const queue = ttsQueue.getQueueStatus();
    return requestConcurrencyLimiter.isIdle({ ignoreOpenEndedStreams: true }) &&
      downloadImportGate.active === 0 && importDetailsGate.active === 0 && audiobookRoutes.isIdle() &&
      coverRefreshGate.active === 0 && queue.active === 0 && bookGuideService.isIdle();
  },
  cleanup: async ({ drained }) => {
    await offlineRecovery.close();
    if (!drained) console.warn('Shutdown drain deadline reached; durable generation state will recover on restart.');
    try {
      await searchCoverService.flush();
    } catch (err) {
      console.warn(`Search-cover descriptor flush failed: ${err.message}`);
    }
    narrationEngines.stopAll();
    // Background repair has nothing to repair once we are shutting down, and
    // durable generation state resumes on restart either way.
    chunkedTTS.stopReconcileLoop?.();
    instantChunkedTTS.stopReconcileLoop?.();
    bookGuideNarrationTTS.stopReconcileLoop?.();
    await audioCacheBudget.stop().catch(err => console.warn(`Audio cache usage flush failed: ${err.message}`));
    await hlsAudioStreamer.dispose();
    // Last: a successor waiting on the instance lock may now start.
    await instanceLock?.release().catch(() => {});
  }
});
process.on('exit', () => instanceLock?.releaseSync());

function shutdown(code) {
  return shutdownController.shutdown(code);
}

process.on('SIGINT', () => { shutdown(0); });
process.on('SIGTERM', () => { shutdown(0); });

// Last-resort handlers: log instead of crashing on stray rejections, and
// make sure the child processes don't outlive us on a fatal error.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception, shutting down:', err);
  shutdown(1);
});

// Check if a book has good chapter structure for audiobook playback.
// Imports pass the chapters they already extracted; the EPUB TOC and spine
// checks below still read the source document.
async function checkChapterQuality(epubPath, options = {}) {
  try {
    const chapters = options.chapters || await extractBookChapters(epubPath);
    let tocCount = 0;
    let conversionSource = false;
    let spineLinearityVerified = true;
    let nonLinearSpineIndexes = new Set();
    if (getBookFormatFromName(epubPath) === 'epub') {
      const epub = await parseEpub(epubPath);
      spineLinearityVerified = epub.spineLinearityVerified === true;
      const toc = epub.toc ? epub.toc.length : 0;
      // Conversion fingerprint: spine files named like Calibre format
      // conversions ("…(RTF)_split_003.htm") combined with a TOC too
      // small to navigate by. Content is usually intact but structure,
      // titles and drop caps are degraded — prefer another edition.
      const spineHrefs = (epub.flow || []).map(item => String(item.href || '').toLowerCase());
      nonLinearSpineIndexes = new Set(
        (epub.flow || [])
          .map((item, index) => item.linear === false ? index : -1)
          .filter(index => index >= 0)
      );
      const conversionMarkers = spineHrefs.filter(href =>
        /_split_\d+|\((rtf|doc|docx|txt|html?)\)/.test(href)
      ).length;
      tocCount = toc;
      conversionSource = spineHrefs.length >= 5 &&
        conversionMarkers >= spineHrefs.length * 0.5 &&
        toc <= 2;
    }

    const quality = buildChapterQuality(chapters, tocCount, { nonLinearSpineIndexes });
    quality.structureKey = chapterStructureKey(chapters);
    if (!spineLinearityVerified) {
      quality.isGoodStructure = false;
      quality.structureVerified = false;
      quality.reasons.push('EPUB spine reading order could not be verified');
    }
    if (conversionSource) {
      quality.isGoodStructure = false;
      quality.conversionSource = true;
      quality.reasons = [...(quality.reasons || []), 'Format-conversion source (RTF/DOC/HTML re-save) with unusable TOC'];
    }
    return quality;
  } catch (err) {
    console.error('Chapter quality check failed:', err);
    return {
      isGoodStructure: false,
      structureVerified: false,
      reasons: ['Chapter quality check failed; edition was not structure-verified']
    };
  }
}

async function validateBook(bookPath) {
  return bookDocument.validateBook(bookPath);
}

async function validateEPUB(epubPath) {
  return bookDocument.validateEpub(epubPath);
}

// API: Validate existing book (diagnostic)
app.post('/api/validate/:bookId', async (req, res) => {
  try {
    const { bookId } = req.params;
    if (!requestGuardIsSafeBookId(bookId)) {
      return res.status(400).json({ error: 'Invalid book identifier' });
    }
    const books = await loadJSON(BOOKS_FILE, {});
    const book = books[bookId];
    
    if (!book) {
      return res.status(404).json({ error: 'Book not found' });
    }
    
    console.log(`Validating existing book: ${book.title}`);
    const validation = await validateBook(book.path);
    
    res.json({
      bookId,
      title: book.title,
      validation
    });
  } catch (err) {
    console.error('Validation error:', err);
    sendServerError(res, err, "Failed to validate book");
  }
});

module.exports.app = app;
module.exports.__test = {
  offlinePreparationCoordinator,
  offlinePlaybackStitcher,
  getOfflineTransferManifest,
  ttsQueue,
  chapterAudioPrepareJobs,
  retireChapterLookahead,
  markUnspeakableChapters,
  buildPdfPageGroups: pdfExtractionTestHooks.buildPdfPageGroups,
  resolveNarrationContext,
  dropExcludedBookPins,
  getActiveVoice,
  createPairingCode,
  hashPairingCode,
  normalizePairingCode,
  normalizePositionsStore,
  normalizeUsersStore,
  positionUserId,
  publicSyncProfile,
  removeBookPositions,
  sanitizeSyncId,
  cleanBookDescription,
  normalizeSearchLanguage: normalizeLanguageCode,
  publishedYearFromMetadata,
  bookRecordOpenLibraryFields,
  inferGutenbergIdFromBook,
  maybeRelaxMissingTocValidation,
  validateBook,
  validateEPUB,
  coverSourceSteps,
  shouldRefreshCachedCover,
  importJobs,
  ensureBookCover,
  validatedLibraryCoverInfo,
  createImportJob,
  downloadImportCommand,
  progressForImportJob,
  importJobSnapshot,
  emitImportJob,
  validatePdfChapterGuess: pdfExtractionTestHooks.validatePdfChapterGuess,
  scorePdfExtractionCandidate: pdfExtractionTestHooks.scorePdfExtractionCandidate,
  selectPdfExtractionCandidate: pdfExtractionTestHooks.selectPdfExtractionCandidate,
  sendServerError,
  premiumVoiceFromVariantKey,
  premiumChunkSizeFromVariantKey,
  quiescePronunciationWorkers,
  bookUploadErrorResponse,
  uploadRouteErrorResponse,
  zlibraryDownloadErrorResponse,
  zlibraryDownloadPreflightResponse,
  publicBookRecordWithCoverArtifact,
  splitTransformedNarration,
  bookDocument,
  xbookStore,
  rememberDeletedBookId,
  retireDeletedBookId,
  deletedBookIds,
  addBookToShelf,
  getActiveVoice,
  getBookNarration,
  sweepDeletedBookArtifacts,
  concurrencyLimits: CONCURRENCY_LIMITS,
  getAnnasConfig,
  configuredTrustProxy,
  acquireDownloadSource,
  readSettingsSync,
  updateSettingsCache,
  getChatterboxRefVersionSync,
  updateCustomVoiceRegistry,
  loadCustomVoiceRegistry,
  refreshSettingsSnapshots,
  getAvailableVoices,
  getOfferedVoices,
  getInstantVoiceFor,
  consumeChapterPreparation,
  resolveStitchedOfflineSource,
  verifiedOfflineChunkSources,
  stitchOfflinePlaybackChapter,
  inspectOfflineSourceMarker
};
