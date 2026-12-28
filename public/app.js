// api.js must be first: importing it installs the 401 token interceptor
// before anything else can fetch.
import { API_BASE, CLIENT_BUILD, apiGet, apiSend, canClaimLegacyOfflineStorage, fetchAuthStatus, getCurrentUserId, getCurrentDeviceId, getCurrentDeviceName, getOfflineStorageScopeId, serverNow } from './js/api.js';
import { clearPlaybackCheckpoints, readPlaybackCheckpoint, writePlaybackCheckpoint } from './js/playback-checkpoints.mjs';
import { initLogin, showLoginGate } from './js/views/login.js';
import { initRouter, navigateTo, syncPlayerHash, clearSheetStack } from './js/router.js';
import { formatDuration, escapeHTML, cleanDisplayText, isIOSLike, needsReliablePlayback, coverPlaceholderSrc, libraryCoverSrc } from './js/util/format.js';
import { showToast } from './js/ui/toast.js';
import { initCoverImages } from './js/ui/cover-images.js';
import { initKeys, onActivate } from './js/ui/keys.js';
import { registerSheet } from './js/ui/sheets.js';
import { initBookmarks, renderBookmarksSection, addBookmarkAtCurrentPosition } from './js/features/bookmarks.js';
import { initOffline, prepareOfflineStorage, renderOfflineState, queuePendingPosition, ensureRollingOfflineWindow, prepareNetworkChapterUrl, hasOfflineBookData, isBookDownloadedForOffline, getOfflineBookData, noteServerBookLayout, shouldUseOfflineBookFallback, offlinePlaybackUrl, localChapterSource, markLocalChapterSuspect, classifyLocalChapter, OFFLINE_WORKER_SCRIPT_URL, EXPECTED_OFFLINE_SW_VERSION, certifyOfflineWorkerController, offlineWorkerControllerState, offlineWorkInProgress } from './js/features/offline.js';
import { initPronunciationRepair } from './js/features/pronunciations.js';
import { initQueueStatus } from './js/features/queue-status.js';
import { loadClientSettings, getSkipInterval, isSmartRewindEnabled, isRollingOfflineEnabled, isPauseKeepAwakeEnabled } from './js/client-settings.js';
import { initSystemLanguage } from './js/system-language.js';
import { initLibrary, loadLibrary, focusLibrarySearch, libraryHoldings, saveToShelf, cacheBookMeta, getRecentInProgress, getLibraryBook, getLibraryRecordings, listeningPlaceFor, bookDownloadAction, runBookDownloadAction } from './js/views/library.js';
import { initShell, openUploadSection } from './js/ui/shell.js';
import { initSearch, searchOnline } from './js/views/search.js';
import { initImportActivity, dismissImportedBook, completedRecordingId } from './js/features/import-activity.js';
import { releaseImportPlayer } from './js/features/import-player.js';
import { createWarmStart } from './js/features/warm-start.js';
import { initSettings } from './js/views/settings.js';
import { initAudiobooks } from './js/features/audiobooks.js';
import { initStats } from './js/views/stats.js';
import { initBookGuide, openBookGuide, refreshGuideState } from './js/views/book-guide.js';
import { initSleepTimer, restoreSleepTimer, isSleepTimerChapterTarget, followSleepTimerChapter, expireSleepTimer, closeSleepTimerModal, checkAutomaticSleepTimer } from './js/views/sleep-timer.js';
import { loadVoices, refreshVoicePrepPanel, updatePlayerVoiceStatus, closeVoiceSheetDirect } from './js/views/voices.js';
import { initPlaybackSpeed, getCurrentPlaybackSpeed, closeSpeedSheet, loadPlaybackSpeed, applyPlaybackSpeed, applySkipIntervalLabels, stepPlaybackSpeed } from './js/views/playback-speed.js';
import { readJSON, writeJSON, readText } from './js/util/storage.js';
import { createPlaybackSession, restorePlaybackPosition } from './js/playback-session.js';
import { navigateChapterSelection, positionMatchesChapterStructure, shouldAllowBackwardReconciliation } from './js/chapter-navigation.mjs';
import { SingleFileChapterPlayer } from './js/single-file-chapter-player.js';
import { initPlayerUI, refreshPlaybackTimes, setPlaybackBuffering, paintChapterTimes, paintScrubPreview, toggleTimeDisplayMode, syncTimeDisplayModeFromClientSettings, getPlaybackProgressScope, getBookSeekTarget, syncPlaybackProgressScope, setPlaybackReliabilityState, setResumePromptVisible, handleChunkWaiting, handleChunkPreparing, setChunkOverlayState, displayChapterTitle, updateChapterTrigger, updateBookProgress, updatePlayerAmbient, renderChapterList, openChapterSheet, closeChapterSheet, dismissChapterSheet, showAudioLoading, hideAudioLoading, updateMiniPlayer, syncMiniPlayerInfo, syncPlaybackControls, confirmBookmarkSaved, setSleepRecovery, placeLabel } from './js/views/player-ui.js';
import { chapterListRows, chapterStartIndex, findPreferredStartChapterIndex, chapterResumeLabels, chapterTotal } from './js/util/chapter-labels.mjs';
import { isPlayableChapter, findPlayableChapterIndex, resolvePlayableChapterIndex } from './js/util/chapter-playability.mjs';
import { applyRewindForResume, createSmartRewindController } from './js/smart-rewind.mjs';
import { createTrackJumpMemory, createPauseKeepAwake } from './js/lock-screen.mjs';
import { listPlaces, recordPlace, removeBookPlaces, placeBefore, saveSleepStop, readSleepStop, clearSleepStop, saveLastView, lastPlayerBook, clearPlaces } from './js/places.mjs';
import { initPlaces, renderPlacesSection } from './js/features/places.js';
import { initListeningQueue, loadListeningQueue, getListeningQueueBooks, addToListeningQueue, advanceListeningQueue, getBookPlaybackSettings, saveBookPlaybackSettings } from './js/features/listening-queue.js';
import { initDeploymentGuard } from './js/deployment-origin.js';
import { createClientStalenessMonitor } from './js/client-staleness.mjs';
import { applyAppUpdate } from './js/sw-update.mjs';
import { createPlaybackHealth, platformClass, sendPlaybackHealthReport } from './js/playback-health.mjs';
import { startPageExitMonitor } from './js/page-exit-monitor.mjs';
import { createAdminTelemetry, installTelemetryCollectors, sendAdminTelemetry, setActiveTelemetry, telemetryMark, telemetryNow } from './js/admin-telemetry.mjs';
import { createPlayerStatus, describePlaybackFailure, isPlayerFailureState } from './js/player-status.mjs';

// SVG Icon constants
const ICON_PLAY = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon"><path fill-rule="evenodd" d="M4.5 5.653c0-1.426 1.529-2.33 2.779-1.643l11.54 6.348c1.295.712 1.295 2.572 0 3.285L7.28 19.991c-1.25.687-2.779-.217-2.779-1.643V5.653z" clip-rule="evenodd"/></svg>';
const ICON_PAUSE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon"><path fill-rule="evenodd" d="M6.75 5.25a.75.75 0 01.75-.75H9a.75.75 0 01.75.75v13.5a.75.75 0 01-.75.75H7.5a.75.75 0 01-.75-.75V5.25zm7.5 0A.75.75 0 0115 4.5h1.5a.75.75 0 01.75.75v13.5a.75.75 0 01-.75.75H15a.75.75 0 01-.75-.75V5.25z" clip-rule="evenodd"/></svg>';
// Light haptic tick for control taps. Silently no-ops where unsupported.
function haptic(ms = 10) {
  try { navigator.vibrate?.(ms); } catch {}
}

// State
let currentBook = null;
let currentChapter = 0;
let chapters = [];
let currentBookOfflineFallback = false;
let currentBookFinished = false;
let chunkPlayer = null; // Active adapter for the persistent #audio-player element
let chunkedPlayer = null; // Persistent adapter retained under the legacy variable name
let playbackBackend = 'audio-stream';
let currentBookPlaybackSettings = {};
const smartRewind = createSmartRewindController();
// One status model for the open book (idle, preparing, ready, failed,
// engine-starting). The player card, mini player and Audio Activity read it
// through the xandrio:playerstatus event; see js/player-status.mjs.
const playerStatus = createPlayerStatus({
  onChange: status => {
    const book = currentBook && String(currentBook.id) === String(status.bookId) ? currentBook : null;
    if (globalThis.document?.body?.dataset) document.body.dataset.playerStatus = status.state;
    if (typeof globalThis.CustomEvent !== 'function' || typeof globalThis.document?.dispatchEvent !== 'function') return;
    document.dispatchEvent(new CustomEvent('xandrio:playerstatus', {
      detail: {
        ...status,
        book: book ? { id: String(book.id), title: book.title || '', author: book.author || '', hasCover: book.hasCover, coverPath: book.coverPath } : null
      }
    }));
  }
});
let playerFailureRetry = null;

// Record a failure on the status model with the words the user sees and the
// action Retry runs. Returns the status.
function reportPlaybackFailure(error, { phase = 'chapter', retry = null, bookId = currentBook?.id } = {}) {
  const description = describePlaybackFailure(error, { phase, online: navigator.onLine !== false });
  playerFailureRetry = typeof retry === 'function' ? retry : null;
  return playerStatus.set({
    ...description,
    bookId: bookId ?? null,
    chapterIndex: phase === 'open' ? null : currentChapter
  });
}

function markPlayerPreparing() {
  if (!currentBook) return;
  playerFailureRetry = null;
  playerStatus.set({ state: 'preparing', bookId: currentBook.id, chapterIndex: currentChapter });
}

function retryPlayerFailure() {
  const retry = playerFailureRetry;
  playerFailureRetry = null;
  if (retry) return Promise.resolve(retry()).catch(error => console.error('Retry failed:', error));
  return loadChapter(currentChapter).catch(error => console.error('Retry failed:', error));
}
globalThis.document?.addEventListener?.('xandrio:playerretry', () => { void retryPlayerFailure(); });

// API_BASE and sync identity now live in js/api.js
const PLAYBACK_EVENT_LEDGER_KEY = 'xandrio_playback_event_ledger';
const PLAYBACK_EVENT_LEDGER_LIMIT = 80;
const CHECKPOINT_SAVE_MIN_INTERVAL_MS = 1000;
const FOREGROUND_PRIORITY_TTL_MS = 30_000;
let lastCheckpointSaveAt = 0;
let lastServerPositionSaveAt = 0;
let pendingServerPositionTimer = null;
const restoredPlaybackEventLedger = loadPlaybackEventLedger();
let playbackEventLedger = restoredPlaybackEventLedger.slice();
let persistedPlaybackEventLedger = restoredPlaybackEventLedger.slice();
let playbackAttemptSequence = 0;
let activePlaybackAttempt = null;
let automaticRecoveryAttempts = 0;
let automaticRecoveryTimer = null;
let waitingForOnline = false;
let waitingForServer = false;
let recoveryOnlineListener = null;
let playbackPausedByUser = false;
let rateLimitedUntil = 0;
// Recovery ownership. Every attempt captures the token that was current when it
// started; a newer attempt, a chapter change or a book change replaces it, and
// the older attempt then abandons instead of committing a stale source. Without
// this, overlapping attempts each created their own server-side HLS session.
let recoveryToken = { cancelled: false };
// Held for the whole attempt — scheduling *and* the awaited load — so a second
// error arriving mid-load cannot start a parallel recovery.
let automaticRecoveryInFlight = false;
let manualRecoveryInFlight = false;
let manualRecoveryToken = null;
// One canonical transport tuple for the entire interrupted-playback lineage.
// It survives the automatic-to-manual handoff and is cleared only by stable
// playback or real navigation.
let recoverySnapshot = null;
let stablePlaybackTimer = null;
let rollingOfflineTimer = null;
const playbackSession = createPlaybackSession({
  // Checkpoint stamps are compared with other devices' progress, so they use
  // the server's clock, not this device's (see serverNow in js/api.js).
  now: serverNow,
  onStateChange: (state) => {
    currentBook = state.book;
    currentChapter = state.chapterIndex;
    chunkPlayer = state.engine;
    playbackBackend = state.backend || playbackBackend;
    currentBookFinished = state.finished;
  }
});

// Formatting/escaping helpers now live in js/util/format.js

// DOM Elements (will be initialized after DOM is ready)
let libraryView, searchView, playerView;
let addBookBtn, backToLibraryBtn, backBtn;
let bookTitle, bookAuthorHeader, bookDetailsText, bookDescription;
let rebuildChaptersBtn;
let bookCover, audioPlayer;
let playPauseBtn, skipBackBtn, skipForwardBtn;
let prevChapterBtn, nextChapterBtn;
let progressSlider, chapterSelect, timerBtnInline, bookmarkBtn;
// True while the user is actively dragging the progress slider. Suppresses the
// engine's timeupdate writes to the slider so the thumb doesn't fight the drag.
let isScrubbing = false;
let languageFilter;
let startOverModal, startOverBtn, startOverConfirmBtn, startOverCancelBtn;
let shortcutOverlay, shortcutOverlayClose;
let playbackReliability;
let playbackResumePrompt, playbackResumeBtn;
let startOverModalController = null;
let shortcutOverlayController = null;
let serviceWorkerReadiness = null;
let serviceWorkerBootWindowOpen = true;
let blockedWorkerOnlineRetry = null;
let offlineUnavailableOnlineRetry = createOnlineRetryOwner(window);
const foregroundPrioritySignals = new Map();
const OFFLINE_WORKER_RELOAD_KEY = 'xandrio_offline_worker_reload';
const SERVICE_WORKER_BOOT_DEADLINE_MS = 6000;

// Initialize DOM elements after DOM is ready
function initializeDOMElements() {
  libraryView = document.getElementById('library-view');
  searchView = document.getElementById('search-view');
  playerView = document.getElementById('player-view');
  
  addBookBtn = document.getElementById('add-book-btn');
  backToLibraryBtn = document.getElementById('back-to-library-btn');
  backBtn = document.getElementById('back-btn');
  
  bookTitle = document.getElementById('book-title');
  bookAuthorHeader = document.getElementById('book-author-header');
  bookDetailsText = document.getElementById('book-details-text');
  bookDescription = document.getElementById('book-description');
  rebuildChaptersBtn = document.getElementById('rebuild-chapters-btn');
  bookCover = document.getElementById('book-cover');
  audioPlayer = document.getElementById('audio-player');
  playPauseBtn = document.getElementById('play-pause-btn');
  skipBackBtn = document.getElementById('skip-back-btn');
  skipForwardBtn = document.getElementById('skip-forward-btn');
  prevChapterBtn = document.getElementById('prev-chapter-btn');
  nextChapterBtn = document.getElementById('next-chapter-btn');
  progressSlider = document.getElementById('progress-slider');
  chapterSelect = document.getElementById('chapter-select');
  timerBtnInline = document.getElementById('timer-btn-inline');
  bookmarkBtn = document.getElementById('bookmark-btn');
  
  languageFilter = document.getElementById('language-filter');

  startOverModal = document.getElementById('start-over-modal');
  startOverBtn = document.getElementById('start-over-btn');
  startOverConfirmBtn = document.getElementById('confirm-start-over-btn');
  startOverCancelBtn = document.getElementById('cancel-start-over-btn');

  shortcutOverlay = document.getElementById('shortcut-overlay');
  shortcutOverlayClose = document.getElementById('shortcut-overlay-close');
  
  playbackReliability = document.getElementById('playback-reliability');
  playbackResumePrompt = document.getElementById('playback-resume-prompt');
  playbackResumeBtn = document.getElementById('playback-resume-btn');
}

// ChunkPlayer callback handlers
function handleChunkTimeUpdate(data) {
  // data: { currentTime, totalTime, progressPercent, chunk, totalChunks }
  checkpointPlayback({ throttle: true });
  updateMediaSessionPosition(data);
  observePlaybackAttemptProgress();

  // While the user is scrubbing, don't let the engine overwrite the slider
  // thumb or the time label — the drag owns them until release.
  if (!isScrubbing) {
    // The player UI owns the slider because it may represent either the
    // current chapter or the complete book timeline.
    // paintChapterTimes also refreshes the mini player's book progress.
    paintChapterTimes(data);
  }
}

function handleChunkChange(chunkIndex) {
  // chunkIndex: integer — the chunk that is now playing
  if (chunkPlayer) {
    console.log(`${playbackBackend} playback position ${chunkIndex + 1}/${chunkPlayer.totalChunks}`);
  }
  checkpointPlayback();
  updatePlaybackUI();
}

function handleChapterEnd(detail = {}) {
  handleAudioEnd(detail);
}

// Chapters the server reported as having nothing to speak, although their
// structure looked playable. Keyed by the chapter list it judged, so opening
// another book or rebuilding chapters starts clean.
const serverUnplayableChapters = new WeakMap();

function markChapterUnplayable(index) {
  let indexes = serverUnplayableChapters.get(chapters);
  if (!indexes) {
    indexes = new Set();
    serverUnplayableChapters.set(chapters, indexes);
  }
  indexes.add(index);
}

// The one playback rule for this client: the shared structural predicate plus
// the server's verdicts. Reading and the chapter list do not use it.
function chapterHasNarration(chapter, index) {
  return isPlayableChapter(chapter) && !serverUnplayableChapters.get(chapters)?.has(index);
}

function adjacentPlayableChapter(fromIndex, direction = 1) {
  return findPlayableChapterIndex(chapters, fromIndex, direction, chapterHasNarration);
}

function playableChapterAt(index, direction = 1) {
  return resolvePlayableChapterIndex(chapters, index, direction, chapterHasNarration);
}

function finitePlaybackNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : null;
}

function loadPlaybackEventLedger() {
  try {
    const parsed = JSON.parse(globalThis.window?.localStorage?.getItem(PLAYBACK_EVENT_LEDGER_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.slice(-PLAYBACK_EVENT_LEDGER_LIMIT) : [];
  } catch {
    return [];
  }
}

// Listener-side timings and counts only; see js/playback-health.mjs.
const playbackHealth = createPlaybackHealth({
  platform: platformClass(globalThis.navigator?.userAgent, globalThis.navigator?.maxTouchPoints),
  standalone: Boolean(
    globalThis.navigator?.standalone
    || globalThis.window?.matchMedia?.('(display-mode: standalone)')?.matches
  ),
  send: report => sendPlaybackHealthReport(report, { apiBase: API_BASE })
});

// Administrator-only deep telemetry; see js/admin-telemetry.mjs. It records
// from here, before the auth check, and persists only for a remembered admin.
const adminTelemetry = createAdminTelemetry({
  build: CLIENT_BUILD,
  platform: platformClass(globalThis.navigator?.userAgent, globalThis.navigator?.maxTouchPoints),
  standalone: Boolean(
    globalThis.navigator?.standalone
    || globalThis.window?.matchMedia?.('(display-mode: standalone)')?.matches
  ),
  send: body => sendAdminTelemetry(body, { apiBase: API_BASE })
});
setActiveTelemetry(adminTelemetry);
try { installTelemetryCollectors(adminTelemetry); } catch {}
function playbackAttemptNow() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function beginPlaybackAttempt(bookId, reason) {
  const attempt = {
    id: `play-${Date.now().toString(36)}-${++playbackAttemptSequence}`,
    bookId: String(bookId),
    startedAt: playbackAttemptNow(),
    openToken: openBookToken,
    mediaReady: false,
    playingAt: null
  };
  activePlaybackAttempt = attempt;
  recordPlaybackEvent({ type: 'play-intent', reason, bookId: attempt.bookId });
  return attempt;
}

function bindPlaybackAttemptToOpen(attempt, token) {
  activePlaybackAttempt = activePlaybackAttempt === attempt ? attempt : null;
  if (activePlaybackAttempt) {
    activePlaybackAttempt.openToken = token;
    activePlaybackAttempt.mediaReady = false;
  }
}

function observePlaybackAttemptProgress() {
  const attempt = activePlaybackAttempt;
  if (!attempt || attempt.playingAt === null || attempt.openToken !== openBookToken) return;
  if (String(chunkPlayer?.bookId || '') !== attempt.bookId || audioPlayer?.paused) return;
  const streamTime = Number(audioPlayer?.currentTime);
  if (!Number.isFinite(streamTime) || streamTime <= attempt.playingAt + 0.05) return;
  // This confirms native playhead movement, not audible speaker output. Keep
  // the hot-path milestone in memory just like periodic timeupdate samples.
  recordPlaybackEvent({ type: 'playhead-advanced', bookId: attempt.bookId, streamTime });
  if (activePlaybackAttempt === attempt) activePlaybackAttempt = null;
}

function recordPlaybackEvent(detail = {}) {
  const mediaDetail = { ...detail };
  try { playbackHealth.observe(mediaDetail); } catch {}
  if (audioPlayer) {
    mediaDetail.streamTime ??= audioPlayer.currentTime;
    mediaDetail.chapterTime ??= chunkPlayer?.getCurrentTime?.();
    mediaDetail.readyState ??= audioPlayer.readyState;
    mediaDetail.networkState ??= audioPlayer.networkState;
    mediaDetail.paused ??= audioPlayer.paused;
    mediaDetail.ended ??= audioPlayer.ended;
    if (mediaDetail.bufferRunway === undefined) {
      try {
        for (let index = 0; index < audioPlayer.buffered.length; index++) {
          if (audioPlayer.currentTime <= audioPlayer.buffered.end(index)) {
            mediaDetail.bufferRunway = Math.max(0, audioPlayer.buffered.end(index) - audioPlayer.currentTime);
            break;
          }
        }
      } catch {}
    }
  }
  const entry = {
    at: new Date().toISOString(),
    type: String(mediaDetail.type || 'unknown').slice(0, 40),
    chapterIndex: Number.isInteger(mediaDetail.chapterIndex) ? mediaDetail.chapterIndex : currentChapter,
    visibility: String(mediaDetail.visibility || document?.visibilityState || 'unknown').slice(0, 16)
  };
  const attempt = activePlaybackAttempt;
  if (
    attempt && attempt.openToken === openBookToken
    && String(mediaDetail.bookId ?? currentBook?.id ?? '') === attempt.bookId
  ) {
    // Engine diagnostics carry the engine's own book ID, so late events from
    // the outgoing source cannot be attributed to this new user intent.
    const isMediaEvent = ['source-load', 'playing', 'play', 'timeupdate', 'playhead-advanced'].includes(entry.type);
    if (!isMediaEvent || attempt.mediaReady || entry.type === 'source-load') {
      entry.attemptId = attempt.id;
      entry.elapsedMs = Math.max(0, Math.round(playbackAttemptNow() - attempt.startedAt));
      if (entry.type === 'source-load') attempt.mediaReady = true;
      if (entry.type === 'playing' && attempt.mediaReady) attempt.playingAt = Number(mediaDetail.streamTime) || 0;
    }
  }
  for (const key of ['reason', 'sourceKind']) {
    if (mediaDetail[key]) entry[key] = String(mediaDetail[key]).slice(0, 40);
  }
  for (const key of ['streamTime', 'chapterTime', 'bufferRunway']) {
    const value = finitePlaybackNumber(mediaDetail[key]);
    if (value !== null) entry[key] = value;
  }
  for (const key of ['readyState', 'networkState', 'errorCode', 'previousChapterIndex']) {
    if (Number.isInteger(Number(mediaDetail[key]))) entry[key] = Number(mediaDetail[key]);
  }
  for (const key of ['paused', 'ended', 'online']) {
    if (typeof mediaDetail[key] === 'boolean') entry[key] = mediaDetail[key];
  }
  playbackEventLedger = [...playbackEventLedger, entry].slice(-PLAYBACK_EVENT_LEDGER_LIMIT);
  // Media progress events fire several times a second; the trail skips them.
  if (!['timeupdate', 'playhead-advanced', 'progress'].includes(entry.type)) {
    telemetryMark(`play:${entry.type}`, {
      ch: entry.chapterIndex,
      reason: entry.reason,
      src: entry.sourceKind,
      rs: entry.readyState,
      err: entry.errorCode,
      runway: entry.bufferRunway
    });
  }
  // Timeupdate fires every few hundred milliseconds. Keep those diagnostic
  // samples in memory so playback never synchronously writes storage in the
  // media event hot path; significant lifecycle events still survive reloads.
  if (!['timeupdate', 'playhead-advanced'].includes(entry.type)) {
    persistedPlaybackEventLedger = [...persistedPlaybackEventLedger, entry].slice(-PLAYBACK_EVENT_LEDGER_LIMIT);
    try {
      globalThis.window?.localStorage?.setItem(
        PLAYBACK_EVENT_LEDGER_KEY,
        JSON.stringify(persistedPlaybackEventLedger)
      );
    } catch {}
  }
  return entry;
}

function estimateChapterPlaybackDuration(chapter, chapterIndex) {
  // Sections without narration add no audio to the book or the stream.
  if (!chapterHasNarration(chapter, chapterIndex)) return 0;
  const measuredDuration = Number(currentBook?.chapterDurations?.[chapterIndex]);
  if (Number.isFinite(measuredDuration) && measuredDuration > 0) return measuredDuration;
  const duration = Number(chapter?.estimatedDuration);
  if (Number.isFinite(duration) && duration > 0) return duration;
  const characterCount = Number.isFinite(chapter?.textLength)
    ? chapter.textLength
    : String(chapter?.text || '').trim().length;
  // Approximate 180 spoken words/minute and five characters/word. Empty
  // structural chapters remain zero so the continuous mapper skips them.
  return characterCount > 0 ? Math.max(1, characterCount / 15) : 0;
}

function handleContinuousChapterTransition(detail = {}) {
  const chapterIndex = Number(detail.chapterIndex);
  if (!currentBook || !Number.isInteger(chapterIndex) || chapterIndex < 0 || chapterIndex >= chapters.length) return;
  // The stream carries no audio for a section without narration. Never
  // publish or save it as the listening position.
  if (!chapterHasNarration(chapters[chapterIndex], chapterIndex)) return;
  const stopForSleepTimer = isSleepTimerChapterTarget(currentBook.id, detail.previousChapterIndex);
  if (stopForSleepTimer) {
    chunkPlayer?.pause?.('sleep-timer-chapter');
    recordPlaybackEvent({
      type: 'sleep-timer-stop',
      reason: 'chapter-transition',
      previousChapterIndex: detail.previousChapterIndex,
      chapterIndex,
      chapterTime: detail.chapterTime,
      streamTime: detail.streamTime
    });
  }
  playbackSession.setBook(currentBook, {
    chapterIndex,
    finished: false
  });
  if (chapterSelect) chapterSelect.value = String(chapterStartIndex(chapters, chapterIndex));
  syncPlaybackProgressScope();
  updateChapterTrigger();
  renderChapterList();
  syncMiniPlayerInfo();
  updateMediaSessionMetadata();
  updateMediaSessionPosition();
  updateBookProgress();
  checkpointPlayback({ force: true });
  scheduleServerPositionSave(0);
  if (stopForSleepTimer) expireSleepTimer('chapter', chapterEndPlace(detail.previousChapterIndex));
}

/**
 * A downloaded chapter handed straight to the element at the boundary.
 *
 * The engine has already swapped the source and called play(); nothing here
 * may touch the media element, because this runs while the phone may be
 * locked and any reload would strand playback exactly as the old
 * load-after-`ended` path did. Chapter bookkeeping is all that is left.
 */
function handleGaplessChapterAdvance(detail = {}) {
  const chapterIndex = Number(detail.chapterIndex);
  if (!currentBook || !Number.isInteger(chapterIndex) || chapterIndex >= chapters.length) return;
  recordPlaybackEvent({
    type: 'chapter-advance',
    reason: 'prewarmed',
    previousChapterIndex: detail.previousChapterIndex,
    chapterIndex
  });
  handleContinuousChapterTransition(detail);
  updatePlaybackUI(true);
}

async function handleSleepTimerChapterTargetChange(target, detail = {}) {
  // Finite sources keep the limit too: it is what holds back the gapless
  // pre-warm. setContinuousEndChapter() reloads only a continuous transport.
  if (typeof chunkPlayer?.setContinuousEndChapter !== 'function') return;
  // restoreSleepTimer() runs before the incoming book's engine is loaded. Do
  // not retarget an outgoing book; loadChapter() reads the restored target when
  // it constructs the new transport.
  if (chunkPlayer.bookId !== currentBook?.id || chunkPlayer.chapterIndex !== currentChapter) return;
  const endChapterIndex = target &&
    target.bookId === currentBook.id &&
    target.chapterIndex === currentChapter
    ? currentChapter
    : null;
  recordPlaybackEvent({
    type: 'sleep-timer-transport',
    reason: detail.reason || (endChapterIndex === null ? 'cleared' : 'armed'),
    chapterIndex: currentChapter
  });
  await chunkPlayer.setContinuousEndChapter(endChapterIndex);
}

function clearPlaybackRecoveryTimers() {
  // Invalidate the token first: an attempt that is already past its timer and
  // awaiting a load will not be stopped by clearing the handle, and must not
  // commit a source for playback the user has since moved on from.
  cancelPlaybackRecovery();
  if (stablePlaybackTimer !== null) {
    window.clearTimeout?.(stablePlaybackTimer);
    stablePlaybackTimer = null;
  }
}

function markPlaybackStableSoon() {
  if (!window.setTimeout) return;
  if (stablePlaybackTimer !== null) window.clearTimeout(stablePlaybackTimer);
  stablePlaybackTimer = window.setTimeout(() => {
    automaticRecoveryAttempts = 0;
    recoverySnapshot = null;
    stablePlaybackTimer = null;
  }, 30000);
}

function interruptStablePlaybackWindow() {
  if (stablePlaybackTimer === null) return;
  window.clearTimeout?.(stablePlaybackTimer);
  stablePlaybackTimer = null;
}

function automaticDownloadsAllowed() {
  return currentBookPlaybackSettings.rollingOfflineEnabled ?? isRollingOfflineEnabled();
}

function scheduleRollingOfflineAfterStablePlayback() {
  if (!window.setTimeout || currentBookOfflineFallback) return;
  const enabled = automaticDownloadsAllowed();
  if (!enabled || !navigator.onLine) return;
  if (rollingOfflineTimer !== null) window.clearTimeout(rollingOfflineTimer);
  rollingOfflineTimer = window.setTimeout(() => {
    rollingOfflineTimer = null;
    if (!chunkPlayer?.isPlaying || (chunkPlayer.getBufferRunway?.() || 0) < 20) {
      scheduleRollingOfflineAfterStablePlayback();
      return;
    }
    void ensureRollingOfflineWindow(currentBook, chapters, currentChapter, { enabled: true })
      .catch(error => console.warn('Automatic chapter cache unavailable:', error));
  }, 60000);
}

/**
 * Hand recovery to the user — but only offer "Resume" once it is truthful.
 *
 * iOS grants audio.play() only during the synchronous turn of the tap that
 * triggered it. A Resume button that first awaits a chapter load has already
 * lost that grant by the time it plays, so the tap does nothing and the user
 * taps again — which is how one interruption became a burst of sessions.
 *
 * So the source is prepared *before* Resume appears. The tap then does nothing
 * but play, synchronously. If preparation fails there is no one-tap resume to
 * offer and we say so: the action is labelled "Try again" and re-prepares.
 */
function offerManualPlaybackRecovery(error, snapshot, options) {
  const lineageSnapshot = retainRecoverySnapshot(snapshot);
  if (!lineageSnapshot) return;
  checkpointPlayback({ force: true });
  setPlaybackReliabilityState('preparing', 'Preparing to resume…');
  recordPlaybackEvent({
    type: 'recovery-offered',
    reason: error?.code || 'playback-error',
    chapterIndex: lineageSnapshot?.chapterIndex ?? currentChapter,
    chapterTime: lineageSnapshot?.startOffsetSeconds ?? 0
  });
  void prepareManualResume(lineageSnapshot, options);
}

async function prepareManualResume(snapshot, { playWhenReady = false } = {}) {
  if (manualRecoveryInFlight) {
    setPlaybackReliabilityState('preparing', 'Preparing to resume…');
    showToast('Still preparing playback…');
    return;
  }
  const lineageSnapshot = retainRecoverySnapshot(snapshot);
  if (!lineageSnapshot) return;
  // The user is taking over; invalidate pending automatic work, but preserve
  // this lineage's tuple and already-spent retry budget.
  stopPendingAutomaticRecovery();
  const token = recoveryToken;
  manualRecoveryInFlight = true;
  manualRecoveryToken = token;
  const chapterIndex = lineageSnapshot?.chapterIndex ?? currentChapter;
  try {
    const prepared = await loadChapter(chapterIndex, {
      reason: 'manual-recovery',
      sourceTuple: lineageSnapshot,
      seekToSeconds: lineageSnapshot?.startOffsetSeconds
    });
    if (prepared?.loaded === false) return;
    if (
      token.cancelled
      || recoverySnapshot !== lineageSnapshot
      || currentBook?.id !== lineageSnapshot.bookId
      || currentChapter !== lineageSnapshot.chapterIndex
    ) return;
  } catch (prepareError) {
    if (token.cancelled || recoverySnapshot !== lineageSnapshot) return;
    console.warn('Could not prepare a resume:', prepareError);
    setResumePromptVisible(false);
    setPlaybackReliabilityState('resume', 'Stream interrupted');
    showToast('Playback was interrupted', 'error', {
      key: 'playback-interrupted',
      actionLabel: 'Try again',
      onAction: () => { void prepareManualResume(lineageSnapshot); }
    });
    return;
  } finally {
    if (manualRecoveryToken === token) {
      manualRecoveryInFlight = false;
      manualRecoveryToken = null;
    }
  }
  // An explicit Play (often from the lock screen) asked for sound, not for a
  // second press. The tap's own grant is gone by now, but browsers usually keep
  // allowing an element that has already played; a refusal falls through to the
  // one-tap Resume below.
  if (playWhenReady && !playbackPausedByUser && playbackEngineOwnsReadySource()) {
    try {
      await chunkPlayer.play();
      if (token.cancelled || playbackPausedByUser) return;
      setResumePromptVisible(false);
      updatePlaybackUI(true);
      markPlaybackStableSoon();
      return;
    } catch (playError) {
      if (token.cancelled || playbackPausedByUser || playError?.cancelled) return;
      console.warn('Prepared audio needs another tap:', playError);
      updatePlaybackUI(false);
    }
  }
  // The source is loaded and positioned, so the next tap can play immediately.
  setResumePromptVisible(true);
  setPlaybackReliabilityState('resume', 'Ready to resume');
  showToast('Playback was interrupted', 'error', {
    key: 'playback-interrupted',
    actionLabel: 'Resume',
    onAction: () => resumeFromPreparedSource()
  });
}

// Narrow an immutable recovery snapshot down to the fields the engine opens a
// source with, and only when it is for the chapter actually being loaded.
function recoverySourceTuple(snapshot, chapterIndex) {
  if (!snapshot || snapshot.chapterIndex !== chapterIndex) return null;
  if (snapshot.bookId && snapshot.bookId !== currentBook?.id) return null;
  const tuple = {};
  if (Number(snapshot.startOffsetSeconds) > 0) {
    tuple.startOffsetSeconds = Number(snapshot.startOffsetSeconds);
  }
  if (snapshot.servedTier) tuple.servedTier = snapshot.servedTier;
  if (snapshot.voiceId) tuple.voiceId = snapshot.voiceId;
  if (Number.isInteger(snapshot.endChapterIndex)) tuple.endChapterIndex = snapshot.endChapterIndex;
  return Object.keys(tuple).length ? tuple : null;
}

// Runs inside the tap. Nothing may be awaited before play().
function resumeFromPreparedSource() {
  playbackPausedByUser = false;
  if (!chunkPlayer) return Promise.resolve();
  if (!playbackEngineOwnsReadySource()) {
    recoverIdleUnreadyPlayback();
    return Promise.resolve();
  }
  applySmartRewindForResume();
  const token = recoveryToken;
  const started = Promise.resolve(chunkPlayer.play());
  setResumePromptVisible(false);
  updatePlaybackUI(true);
  return started
    .then(() => { if (!token.cancelled && !playbackPausedByUser) markPlaybackStableSoon(); })
    .catch(playError => {
      if (token.cancelled || playbackPausedByUser) return;
      updatePlaybackUI(false);
      handleChunkError(playError);
    });
}

// Two attempts, not three. Each attempt loads a chapter, and each load asks the
// server for an HLS session; a third automatic try bought little and tripled the
// session churn a single failed resume could produce.
const MAX_AUTOMATIC_RECOVERY_ATTEMPTS = 2;

// A server restart (deploy, crash, host reboot) makes both attempts fail within
// a second, long before the server is back, and a locked phone never sees the
// manual Resume prompt. When the budget is spent and the server itself is
// unreachable, wait for it instead, then start a fresh budget. The deadline
// covers a slow restart without polling a dead server forever.
const SERVER_RECOVERY_DEADLINE_MS = 3 * 60 * 1000;
const SERVER_PROBE_INTERVALS_MS = [1000, 2000, 3000, 5000];
const SERVER_PROBE_TIMEOUT_MS = 4000;

async function serverReachable() {
  try {
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(SERVER_PROBE_TIMEOUT_MS) : undefined;
    const response = await fetch('/health', { cache: 'no-store', signal });
    return response.ok;
  } catch {
    return false;
  }
}

function waitForServerThenRecover(error, snapshot) {
  if (waitingForServer) return true;
  waitingForServer = true;
  const token = recoveryToken;
  const startedAt = Date.now();
  void (async () => {
    let probes = 0;
    let reachable = await serverReachable();
    if (token.cancelled) return;
    if (reachable) {
      // The server is up, so the failure is not a restart. Keep the existing
      // budget semantics and hand over to the user.
      waitingForServer = false;
      offerManualPlaybackRecovery(error, snapshot);
      return;
    }
    setPlaybackReliabilityState('preparing', 'Reconnecting to server…');
    recordPlaybackEvent({
      type: 'server-wait',
      reason: error?.code || 'playback-error',
      chapterIndex: snapshot?.chapterIndex ?? currentChapter,
      chapterTime: snapshot?.startOffsetSeconds ?? 0
    });
    while (!reachable && Date.now() - startedAt < SERVER_RECOVERY_DEADLINE_MS) {
      const delay = SERVER_PROBE_INTERVALS_MS[Math.min(probes, SERVER_PROBE_INTERVALS_MS.length - 1)];
      probes += 1;
      await new Promise(resolve => window.setTimeout(resolve, delay));
      if (token.cancelled) return;
      reachable = await serverReachable();
      if (token.cancelled) return;
    }
    waitingForServer = false;
    if (reachable) {
      automaticRecoveryAttempts = 0;
      if (scheduleAutomaticPlaybackRecovery(error, snapshot)) return;
    }
    offerManualPlaybackRecovery(error, snapshot);
  })();
  return true;
}

function stopPendingAutomaticRecovery({ preserveReadySource = false } = {}) {
  recoveryToken.cancelled = true;
  recoveryToken = { cancelled: false };
  if (recoveryOnlineListener) {
    window.removeEventListener?.('online', recoveryOnlineListener);
    recoveryOnlineListener = null;
  }
  waitingForOnline = false;
  waitingForServer = false;
  if (automaticRecoveryTimer !== null) {
    window.clearTimeout?.(automaticRecoveryTimer);
    automaticRecoveryTimer = null;
  }
  automaticRecoveryInFlight = false;
  if (!preserveReadySource || (!playbackEngineOwnsReadySource() && !chunkPlayer?.isRelocating)) {
    try { chunkPlayer?.cancelPendingLoad?.(); } catch {}
  }
}

// Abandon the current recovery lineage entirely. Real navigation and explicit
// cancellation reset both its immutable tuple and its bounded attempt budget;
// the automatic-to-manual handoff deliberately does neither.
function cancelPlaybackRecovery(options) {
  stopPendingAutomaticRecovery(options);
  waitingForOnline = false;
  manualRecoveryInFlight = false;
  manualRecoveryToken = null;
  automaticRecoveryAttempts = 0;
  recoverySnapshot = null;
}

// A user-selected position begins a new playback lineage. Keeping the failed
// stream's snapshot here would make a later error jump back to the position
// captured before the seek.
function invalidatePlaybackRecoveryForUserSeek() {
  if (
    recoverySnapshot
    || automaticRecoveryTimer !== null
    || automaticRecoveryInFlight
    || manualRecoveryInFlight
    || automaticRecoveryAttempts > 0
  ) {
    cancelPlaybackRecovery({ preserveReadySource: true });
  }
}

function retainRecoverySnapshot(snapshot) {
  if (
    snapshot
    && (
      snapshot.bookId !== currentBook?.id
      || snapshot.chapterIndex !== currentChapter
    )
  ) return null;
  if (
    recoverySnapshot
    && recoverySnapshot.bookId === currentBook?.id
    && recoverySnapshot.chapterIndex === currentChapter
  ) {
    return recoverySnapshot;
  }
  if (!snapshot) return null;
  recoverySnapshot = Object.freeze({
    bookId: snapshot.bookId,
    chapterIndex: snapshot.chapterIndex,
    startOffsetSeconds: Math.max(0, Number(snapshot.startOffsetSeconds) || 0),
    servedTier: snapshot.servedTier || null,
    voiceId: snapshot.voiceId || null,
    endChapterIndex: Number.isInteger(snapshot.endChapterIndex)
      ? snapshot.endChapterIndex
      : null
  });
  return recoverySnapshot;
}

// Returns whether the failure is *handled* — not whether a timer was created.
// A duplicate error arriving while an attempt is already in flight is handled
// by that attempt; reporting it as unhandled put a manual "Resume" prompt on
// screen on top of a retry that was already running.
function scheduleAutomaticPlaybackRecovery(error, snapshot) {
  const lineageSnapshot = retainRecoverySnapshot(snapshot);
  if (!lineageSnapshot || playbackPausedByUser) return true;
  const resumeAt = lineageSnapshot?.startOffsetSeconds || 0;
  if (!window.setTimeout) return false;

  // A server that is rate-limiting playback sessions will not be helped by
  // retrying sooner, and offering a Resume button just walks the user back into
  // the same limit. Tell them how long to wait. Checked before the in-flight
  // guards so it is reported even when an attempt is already running.
  const retryAfterSeconds = Number(error?.retryAfterSeconds);
  if (error?.status === 429 || error?.code === 429) {
    cancelPlaybackRecovery();
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
      rateLimitedUntil = Date.now() + retryAfterSeconds * 1000;
    }
    setPlaybackReliabilityState('hidden', '');
    hideAudioLoading();
    // Retry resumes where listening stopped, through the same lineage a
    // manual Resume uses; a bare loadChapter would restart the chapter.
    const limited = reportPlaybackFailure(error, { retry: () => prepareManualResume(lineageSnapshot) });
    showToast(`${limited.title}. ${limited.detail}`, 'error', { key: 'player-failure' });
    return true;
  }

  if (!navigator.onLine) {
    if (waitingForOnline) return true;
    waitingForOnline = true;
    setPlaybackReliabilityState('resume', 'Waiting for connection');
    const token = recoveryToken;
    const listener = () => {
      if (token.cancelled || recoveryOnlineListener !== listener) return;
      recoveryOnlineListener = null;
      waitingForOnline = false;
      if (!scheduleAutomaticPlaybackRecovery(error, lineageSnapshot)) {
        offerManualPlaybackRecovery(error, lineageSnapshot);
      }
    };
    recoveryOnlineListener = listener;
    window.addEventListener('online', listener, { once: true });
    return true;
  }

  if (automaticRecoveryTimer !== null || automaticRecoveryInFlight || manualRecoveryInFlight) return true;
  if (automaticRecoveryAttempts >= MAX_AUTOMATIC_RECOVERY_ATTEMPTS) {
    return waitForServerThenRecover(error, lineageSnapshot);
  }
  automaticRecoveryAttempts += 1;
  const attempt = automaticRecoveryAttempts;
  // The whole attempt runs under one token and one in-flight flag. Both are
  // taken here, not inside retry(), so nothing can slip in between.
  automaticRecoveryInFlight = true;
  const token = recoveryToken;
  const retry = async () => {
    // Re-scheduling happens strictly after this attempt has released its slot,
    // otherwise the release would wipe the successor's guard the moment it took
    // it — reopening the parallel-recovery hole this token is here to close.
    let followUpError = null;
    try {
      if (token.cancelled) return;
      recordPlaybackEvent({
        type: 'automatic-recovery',
        reason: error?.code || 'playback-error',
        attempt,
        chapterIndex: currentChapter,
        chapterTime: resumeAt
      });
      setPlaybackReliabilityState(
        'preparing',
        `Reconnecting… (${attempt}/${MAX_AUTOMATIC_RECOVERY_ATTEMPTS})`
      );
      try {
        // The snapshot is captured once, at the moment the failure was handled,
        // and replayed verbatim by every attempt. The transport therefore opens
        // *at* the resume position, so each retry requests the byte-identical
        // canonical tuple and joins the session already being prepared instead
        // of opening at zero and relocating into a second one.
        const prepared = await loadChapter(lineageSnapshot?.chapterIndex ?? currentChapter, {
          sourceTuple: lineageSnapshot,
          seekToSeconds: resumeAt,
          reason: 'automatic-recovery'
        });
        if (prepared?.loaded === false) return;
        if (token.cancelled) return;
        await chunkPlayer.play();
        if (token.cancelled) return;
        setResumePromptVisible(false);
        updatePlaybackUI(true);
        markPlaybackStableSoon();
      } catch (retryError) {
        if (!token.cancelled) followUpError = retryError;
      }
    } finally {
      if (recoveryToken === token) {
        automaticRecoveryTimer = null;
        automaticRecoveryInFlight = false;
      }
    }
    if (!followUpError || token.cancelled) return;
    if (!scheduleAutomaticPlaybackRecovery(followUpError, lineageSnapshot)) {
      offerManualPlaybackRecovery(followUpError, lineageSnapshot);
    }
  };
  automaticRecoveryTimer = window.setTimeout(retry, 250 * (2 ** (attempt - 1)));
  return true;
}


// Chapter time for the selected chapter. A time pairs only with the chapter
// it was measured in: after a chapter-limit stop, or while a chapter switch
// has not committed its source, the engine can still name another chapter
// than the one selected, and its time then says nothing about this one.
function selectedChapterTime(error = null) {
  if (Number.isInteger(error?.chapterIndex) && error.chapterIndex !== currentChapter) return 0;
  const errorTime = Number(error?.chapterTime);
  if (error?.chapterTime != null && Number.isFinite(errorTime)) return Math.max(0, errorTime);
  if (Number.isInteger(chunkPlayer?.chapterIndex) && chunkPlayer.chapterIndex !== currentChapter) return 0;
  return Math.max(0, Number(chunkPlayer?.getCurrentTime?.()) || 0);
}

function selectedPlaybackPosition(error = null) {
  return {
    bookId: currentBook?.id,
    chapterIndex: currentChapter,
    startOffsetSeconds: selectedChapterTime(error),
    servedTier: chunkPlayer?.servedTier || null,
    voiceId: chunkPlayer?.voiceId || null,
    endChapterIndex: Number.isInteger(chunkPlayer?.endChapterIndex) ? chunkPlayer.endChapterIndex : null
  };
}

function handleChunkError(error, { pausedSeek = false } = {}) {
  // A newer seek, chapter, or play intent owns cancellation. Recovering the
  // abandoned operation would reload its old position over that newer intent.
  if (error?.cancelled) return;
  // loadChapter() moves past a chapter without narration. It is not a
  // playback failure and must not start recovery or show an error.
  if (error?.unplayable) return;
  setPlaybackBuffering(false);
  // Seeking while idle or pausing during a seek never grants permission to
  // play. Show the failure and let Retry prepare this target for a later tap.
  if (pausedSeek) {
    const snapshot = retainRecoverySnapshot(selectedPlaybackPosition(error));
    reportPlaybackFailure(error, { retry: () => prepareManualResume(snapshot) });
    return;
  }
  if (playbackPausedByUser) return;
  console.error('Chunk playback error:', error);
  if (
    error && (error.name === 'NotAllowedError' || error.name === 'AbortError'
      // The next chapter is loaded; the browser only refused to start it
      // without a gesture. One tap plays it.
      || error.code === 'CHAPTER_ADVANCE_NOT_ALLOWED')
  ) {
    hideAudioLoading();
    setResumePromptVisible(true);
    return;
  }
  if (
    error?.code === 'CONTINUOUS_STREAM_EOF'
    || error?.code === 'MEDIA_PLAY_TIMEOUT'
    || error?.code === 'MEDIA_PROGRESS_TIMEOUT'
    // A stream that went dead mid-playback. Listed explicitly so a downloaded
    // chapter that stalls recovers the same way a continuous one does.
    || error?.code === 'MEDIA_STALLED'
    // The media element lost its place (currentTime reset without a seek).
    // The engine reports the real position; reload there.
    || error?.code === 'MEDIA_STREAM_RESET'
    || error?.code === 'MEDIA_RELOCATE_FAILED'
    // A rate limit is about the account, not the transport: it must be reported
    // even when the engine that failed had not reached continuous playback.
    || error?.status === 429
    || error?.code === 429
    || chunkPlayer?.isContinuous
  ) {
    interruptStablePlaybackWindow();
    checkpointPlayback({ force: true });
    // One immutable snapshot of the canonical request, captured once, here.
    // Every attempt — automatic or manual — replays it verbatim, so all of them
    // resolve to the same server session instead of each minting a new one.
    const snapshot = retainRecoverySnapshot(selectedPlaybackPosition(error));
    if (!scheduleAutomaticPlaybackRecovery(error, snapshot)) {
      offerManualPlaybackRecovery(error, snapshot);
    }
    return;
  }
  // Every platform gets the same inline failure card: the reason in plain
  // words, Retry, and the instant narrator where it applies. Retry clears a
  // quarantined chapter on the server and prepares it again; on iPhone the
  // play button then starts it inside its own tap.
  const failedBookId = currentBook?.id;
  const failedChapter = currentChapter;
  const retry = async () => {
    if (String(currentBook?.id) !== String(failedBookId)) return;
    // The POST below can outlive a chapter change or another open. Only the
    // load that is still current when it answers may reload this chapter.
    const ownerOpenToken = openBookToken;
    const ownerLoadToken = loadChapterToken;
    const stillOwned = () => String(currentBook?.id) === String(failedBookId)
      && openBookToken === ownerOpenToken
      && loadChapterToken === ownerLoadToken;
    const tier = chunkPlayer?.servedTier;
    const query = tier ? `?tier=${encodeURIComponent(tier)}` : '';
    markPlayerPreparing();
    showAudioLoading('Preparing narration…', { indeterminate: true });
    try {
      await apiSend('POST', `/api/chunks/${encodeURIComponent(failedBookId)}/${failedChapter}/retry${query}`, {
        targetChunk: chunkPlayer?.currentChunk || 0,
        tier
      });
    } catch (retryError) {
      // The retry endpoint may itself be limited or down; the load below
      // reports the reason through the same card.
      console.warn('Chapter retry request failed:', retryError);
    }
    if (!stillOwned()) return;
    await loadChapter(failedChapter);
  };
  setPlaybackReliabilityState('hidden', '');
  reportPlaybackFailure(error, { retry });
  // Suppressed while the player's inline card shows it; seen elsewhere (for
  // example from the library while the mini player plays).
  showToast("Couldn't play this chapter", 'error', { actionLabel: 'Retry', onAction: retry, key: 'player-failure' });
}

function handleChunkReady() {
  // The server can choose a fallback after the preferences have rendered.
  updatePlayerVoiceStatus();
  if (currentBook) playerStatus.set({ state: 'ready', bookId: currentBook.id, chapterIndex: currentChapter });
  hideAudioLoading();
  updatePlaybackUI();
  updateMediaSessionPosition();
  if (chunkPlayer?.supportsNativeMediaSession) {
    setPlaybackReliabilityState('active', playbackBackend === 'single-file'
      ? 'Playing from this device'
      : 'Streaming');
  }
}

// Engine messages are paint-only input here — we relabel specific known
// strings for honesty without touching where/why the engine sends them.
function makePlaybackCallbacks() {
  return {
    onTimeUpdate: handleChunkTimeUpdate,
    onChunkChange: handleChunkChange,
    onChapterEnd: handleChapterEnd,
    onError: handleChunkError,
    onReady: handleChunkReady,
    onWaiting: handleChunkWaiting,
    onBufferingChange: setPlaybackBuffering,
    onPreparing: handleChunkPreparing,
    onPlaybackChange: (isPlaying, detail = {}) => {
      updatePlaybackUI(isPlaying);
      if (isPlaying) {
        pauseKeepAwake.stop();
        checkAutomaticSleepTimer();
        if (detail.reason === 'external') playbackPausedByUser = false;
        setResumePromptVisible(false);
        markPlaybackStableSoon();
        scheduleRollingOfflineAfterStablePlayback();
        checkpointPlayback({ throttle: true });
        if (detail.reason === 'external') applySmartRewindForResume();
        else retryDeferredSmartRewind();
      } else {
        if (rollingOfflineTimer !== null) {
          window.clearTimeout?.(rollingOfflineTimer);
          rollingOfflineTimer = null;
        }
        if (detail.reason === 'external') {
          recordPlaybackEvent({ type: 'pause-intent', reason: 'external', chapterIndex: currentChapter });
          resumePauseRevision++;
          playbackPausedByUser = true;
          loadChapterToken++;
          cancelPlaybackRecovery({ preserveReadySource: true });
          recordSmartRewindPause();
        }
        checkpointPlayback();
        scheduleServerPositionSave();
      }
    }
  };
}

function createSingleFileChapterEngine(options = {}) {
  return new SingleFileChapterPlayer(audioPlayer, {
    ...makePlaybackCallbacks(),
    isIOSLike,
    getEstimatedDuration: (_bookId, chapterIndex) => estimateChapterPlaybackDuration(
      chapters[chapterIndex],
      chapterIndex
    ),
    getChapterCount: () => chapters.length,
    isChapterPlayable: (bookId, chapterIndex) => (
      bookId !== currentBook?.id || chapterHasNarration(chapters[chapterIndex], chapterIndex)
    ),
    getContinuousEndChapter: (bookId, chapterIndex) => (
      isSleepTimerChapterTarget(bookId, chapterIndex) ? chapterIndex : null
    ),
    onChapterTransition: handleContinuousChapterTransition,
    onChapterAdvance: handleGaplessChapterAdvance,
    onDiagnosticEvent: recordPlaybackEvent,
    // A chapter on this device is pulled into memory ahead of the boundary. A
    // streamed chapter has the continuous transport, which never changes
    // source at a chapter end in the first place.
    resolveNextChapterUrl: async (bookId, chapterIndex) => {
      if (!bookId || bookId !== currentBook?.id) return null;
      const local = await localChapterSource(bookId, chapterIndex);
      return local.available ? local.url : null;
    },
    // A partly downloaded book reaches a chapter that is not here. Starting a
    // stream at the boundary fails on a locked iPhone: the page is suspended
    // once audio stops, so that chapter is fetched while this one still plays.
    prepareNextChapterUrl: async (bookId, chapterIndex, signal) => {
      if (!bookId || bookId !== currentBook?.id || !navigator.onLine) return null;
      return prepareNetworkChapterUrl(bookId, chapterIndex, signal);
    },
    // Only iOS drops a paused stream's buffer. The copy is an automatic
    // download, so the listener's choice about those covers it too.
    shouldHoldPausedChapter: () => isIOSLike() && automaticDownloadsAllowed(),
    resolveServedTier: async (bookId, chapterIndex) => {
      const status = await apiGet(`/api/chunks/${encodeURIComponent(bookId)}/${chapterIndex}/status`);
      return status ? { servedTier: status.servedTier, voiceId: status.voiceId } : null;
    },
    resolveOfflineAudioUrl: offlinePlaybackUrl,
    ...options
  });
}

async function selectPlaybackEngineForChapter(bookId, chapterIndex, options = {}) {
  // Local availability alone decides this now — not connectivity.
  chunkedPlayer.preferStandardAudio = Boolean(options.offlineChapterAvailable);
  if (options.offlineChapterAvailable) {
    return {
      engine: chunkedPlayer,
      backend: 'single-file',
      reliability: ['active', 'Playing from this device'],
    };
  }
  return {
    engine: chunkedPlayer,
    backend: 'audio-stream',
    reliability: ['active', 'Continuous lock-screen playback']
  };
}

function applyPlaybackSelection(selection) {
  if (selection.reliability) setPlaybackReliabilityState(...selection.reliability);
}

// A stale shell is moved forward without interrupting audio: a refused build
// updates at once only while nothing plays, and a newer server build is
// offered when the app returns to the foreground.
function initClientStaleness() {
  const runUpdate = () => {
    checkpointPlayback();
    return applyAppUpdate();
  };
  const monitor = createClientStalenessMonitor({
    clientBuild: CLIENT_BUILD,
    fetchDeployment: () => apiGet('/api/deployment', { timeoutMs: 3000, cache: 'no-store' }),
    isPlaying: () => Boolean(chunkPlayer?.isPlaying),
    applyUpdate: runUpdate,
    promptUpdate: reason => showToast(
      reason === 'stale'
        ? 'Xandrio must update to keep working.'
        : 'A new version of Xandrio is available.',
      '',
      { key: 'client-update', actionLabel: 'Update', onAction: () => void runUpdate(), duration: 15000 }
    )
  });
  document.addEventListener('xandrio:clientstale', () => { void monitor.handleClientStale(); });
  document.addEventListener('visibilitychange', () => {
    void monitor.handleVisibilityChange(document.visibilityState);
  });
}

// Initialize when DOM is ready
document.addEventListener('DOMContentLoaded', async () => {
  telemetryMark('boot:dom');
  initSystemLanguage();
  initCoverImages();
  console.log('Xandrio initialized');
  const deploymentPromise = initDeploymentGuard({
    onChange: updated => {
      if (updated.serviceWorkerAllowed) void registerServiceWorker();
    }
  });

  initClientStaleness();

  // Sign-in gate. When a session later expires mid-playback (any 401), pause
  // so the local checkpoint survives, then the gate rises over the app.
  initLogin({
    onSessionExpired: () => {
      if (chunkPlayer?.isPlaying) {
        chunkPlayer.pause();
        updatePlaybackUI(false);
      }
      checkpointPlayback();
    }
  });
  let authStatus = null;
  const authStartedAt = telemetryNow();
  try {
    authStatus = await fetchAuthStatus({ timeoutMs: 3000 });
  } catch (err) {
    // Offline or server unreachable: continue booting so downloaded books
    // stay playable; API calls will surface their own errors.
    console.warn('Auth status unavailable:', err);
  }
  // Without accounts (token or trusted-LAN mode) the one authenticated user is
  // the administrator. The server enforces the role; a 403 turns recording off.
  const telemetryAdmin = authStatus?.user?.role === 'admin'
    || (authStatus?.authenticated && authStatus?.accountsConfigured === false);
  if (telemetryAdmin) adminTelemetry.enable();
  else if (authStatus?.authenticated && authStatus?.user) adminTelemetry.disable();
  telemetryMark('boot:auth', {
    ms: Math.round(telemetryNow() - authStartedAt),
    ok: Boolean(authStatus),
    previousExit: adminTelemetry.previousExit() || '',
    urgent: true
  });
  if (authStatus?.authenticationRequired && !authStatus.authenticated) {
    // Halt boot behind the gate; a successful sign-in reloads the app.
    serviceWorkerBootWindowOpen = false;
    showLoginGate({ tokenMode: !authStatus.accountsConfigured });
    return;
  }

  // Local preferences are already available synchronously. Refresh the
  // profile alongside worker readiness without delaying the first route.
  void loadClientSettings();
  const deployment = await deploymentPromise;
  telemetryMark('boot:deployment', { swAllowed: Boolean(deployment.serviceWorkerAllowed) });

  // Complete the bounded worker handoff before rendering library data or
  // installing any interactive handlers. This is the only interval in which a
  // controller-changing reload is permitted, so it must be genuinely idle.
  const workerStartedAt = telemetryNow();
  const workerReadiness = deployment.serviceWorkerAllowed
    ? await registerServiceWorker()
    : { ready: false, reason: 'deployment-disallowed' };
  serviceWorkerBootWindowOpen = false;
  telemetryMark('boot:worker', {
    ms: Math.round(telemetryNow() - workerStartedAt),
    ready: Boolean(workerReadiness.ready),
    reason: workerReadiness.reason || '',
    urgent: true
  });
  if (workerReadiness.reason === 'reloading') return;

  initializeDOMElements();  // Initialize DOM elements first
  initPlayerUI({
    // Docked pane Up Next list (player-ui.js renderPaneUpNext).
    openBook: bookId => openBook(bookId),
    resumeBook,
    getListeningQueueBooks,
    getDownloadAction: bookDownloadAction,
    runDownloadAction: runBookDownloadAction,
    getRecentBooks: limit => getRecentInProgress(limit),
    getCurrentBook: () => currentBook,
    getCurrentChapter: () => currentChapter,
    getChapters: () => chapters,
    getChunkPlayer: () => chunkPlayer,
    getCurrentPlaybackSpeed,
    getCurrentChapterTime: () => chunkPlayer?.getCurrentTime?.() || 0,
    getCurrentBookFinished: () => currentBookFinished,
    getPlaybackBackend: () => playbackBackend,
    getPlaybackControlState: () => ({
      isPlaying: playbackIntended(),
      preparing: !playbackEngineOwnsReadySource()
        && !isPlayerFailureState(playerStatus.get().state)
        && Boolean(openingBookId || chapterLoadIntent || isPlaybackSourcePreparing())
    }),
    getPlayerStatus: () => playerStatus.get(),
    retryPlayerFailure,
    // Dismiss on the failure card: the failure is acknowledged, so the mini
    // player and Audio Activity stop reporting it and later updates paint.
    dismissPlayerFailure: () => {
      const status = playerStatus.get();
      if (!isPlayerFailureState(status.state)) return;
      playerFailureRetry = null;
      playerStatus.set({ state: 'idle', bookId: status.bookId, chapterIndex: status.chapterIndex });
    },
    iconPlay: ICON_PLAY,
    iconPause: ICON_PAUSE,
    loadChapter,
    selectChapter: jumpToChapter,
    checkpointPlayback,
    renderBookmarksSection,
    renderPlacesSection,
    resumeAfterSleep,
    haptic,
    // ••• menu: per-book settings, Up Next and book-wide seeking.
    getCurrentBookPlaybackSettings: () => currentBookPlaybackSettings,
    saveBookPlaybackSettings: saveCurrentBookPlaybackSettings,
    addToListeningQueue,
    seekAcrossBook
  });
  initBookGuide({
    getCurrentBook: () => currentBook,
    onCategoryChanged: async (bookId, category) => {
      if (String(currentBook?.id || '') === String(bookId)) {
        currentBook = { ...currentBook, studyGuideCategory: category };
      }
      await loadLibrary();
    },
    selectChapter: jumpToChapter,
    pauseBookPlayback: () => {
      try { chunkPlayer?.pause?.(); } catch {}
      updatePlaybackUI(false);
    },
    navigateTo
  });
  syncTimeDisplayModeFromClientSettings();
  
  // The DOM media element is retained for the entire app lifetime. Online
  // playback keeps one source across the remaining book; explicit navigation
  // and downloaded/offline playback may replace that source.
  chunkedPlayer = createSingleFileChapterEngine();
  playbackSession.adoptEngine(chunkedPlayer, 'audio-stream');
  
  // Restore language preference (check both old and new keys for migration)
  const savedLanguage = readText('xandrio_default_language', 'en');
  if (languageFilter) {
    languageFilter.value = savedLanguage;
  }
  applySkipIntervalLabels();
  
  initLibrary({
    openBook,
    resumeBook,
    navigateTo,
    openUpload: () => openUploadSection(),
    searchOnline,
    // The open book's live resume point, so the library describes where
    // the listener is rather than the last server save.
    getCurrentPlayback: () => {
      if (!currentBook) return null;
      const time = chunkPlayer ? selectedChapterTime() : NaN;
      return {
        bookId: String(currentBook.id),
        chapterIndex: currentChapter,
        timestamp: Number.isFinite(time) ? time : null,
        isPlaying: Boolean(chunkPlayer?.isPlaying)
      };
    },
    openBookGuide: bookId => navigateTo('guide', bookId),
    addToListeningQueue,
    onBookDeleted: bookId => {
      removeBookPlaces(getOfflineStorageScopeId(), bookId);
      return clearDeletedBookFromPlayer(bookId);
    }
  });
  initListeningQueue({ openBook: resumeBook });
  const audiobooks = initAudiobooks({
    getCurrentBook: () => currentBook, getLibraryBook, getLibraryRecordings, hasOfflineBookData, openBook, updateNarration: updatePlayerVoiceStatus
  });
  initSearch({ openBook, navigateTo, libraryHoldings, saveToShelf, audiobooks });
  initSleepTimer({
    pausePlayback: () => pausePlaybackForUser({ keepAwake: false }),
    getCurrentBook: () => currentBook,
    getCurrentChapter: () => currentChapter,
    getChunkPlayer: () => chunkPlayer,
    updatePlaybackUI,
    savePosition,
    onExpire: noteSleepStop,
    onChapterTargetChange: handleSleepTimerChapterTargetChange
  });
  initPlaybackSpeed({
    getChunkPlayer: () => chunkPlayer,
    getCurrentBook: () => currentBook,
    // The speed sheet states the time left in the book at the chosen speed.
    getCurrentChapter: () => currentChapter,
    getCurrentChapterTime: () => chunkPlayer?.getCurrentTime?.() || 0,
    getCurrentBookFinished: () => currentBookFinished,
    getChapterCount: () => chapters.length,
    getCurrentBookPlaybackSettings: () => currentBookPlaybackSettings,
    isSmartRewindEnabled,
    isRollingOfflineEnabled,
    saveBookPlaybackSettings: saveCurrentBookPlaybackSettings,
    onSpeedChange: () => {
      updateMediaSessionPosition();
      refreshPlaybackTimes();
      refreshVoicePrepPanel();
    }
  });
  initSettings({
    audiobooks, openBook,
    getCurrentBook: () => currentBook,
    getCurrentChapter: () => currentChapter,
    isPlaybackSelectionPending: () => Boolean(chapterLoadIntent || openingBookId),
    getChapters: () => chapters,
    getChunkPlayer: () => chunkPlayer,
    // Which tier the current chapter is actually playing (instant vs premium)
    getServedTier: () => chunkPlayer?.servedTier || chunkedPlayer?.servedTier || null,
    getActualVoice: () => chunkPlayer?.bookId === currentBook?.id ? chunkPlayer?.voiceId || null : null,
    loadChapter,
    showAudioLoading,
    hideAudioLoading,
    updatePlaybackUI,
    checkpointPlayback,
    loadListeningQueue,
    syncTimeDisplayModeFromClientSettings,
    applySkipIntervalLabels
  });
  initStats({ openBook });
  initQueueStatus();
  const offlineStorageStartedAt = telemetryNow();
  await prepareOfflineStorage();
  telemetryMark('boot:offline-storage', { ms: Math.round(telemetryNow() - offlineStorageStartedAt) });
  initOffline({
    getCurrentBook: () => currentBook,
    getChapters: () => chapters,
    showAudioLoading,
    hideAudioLoading,
    getListeningPlace: listeningPlaceFor
  });
  warmStart = createWarmStart({
    getPlayer: () => chunkedPlayer,
    isIdle: () => !currentBook && !openingBookId && navigator.onLine && automaticDownloadsAllowed(),
    getLikelyBook: likelyResumePoint,
    getLibraryBook,
    fetchDetails: (bookId, signal) => apiGet(`/api/book/${encodeURIComponent(bookId)}?playback=1`, { signal, timeoutMs: 6000 })
  });
  const initialLibrary = loadLibrary();
  setupEventListeners();
  setupLifecycleHandlers();
  setupMediaSessionHandlers();
  setupPlaybackReportExport();

  // App shell (tab bar / sidebar, mini player hold, Recent sheet). Listens
  // for the first view change, so it is ready before the router renders.
  initShell({
    getRecentBooks: limit => getRecentInProgress(limit),
    getCurrentBookId: () => currentBook?.id ?? null,
    isPlaying: () => Boolean(chunkPlayer?.isPlaying),
    resumeBook
  });

  // Hash routing (back button, deep links, reload-into-player). Runs last so
  // every view and listener above is ready before the initial route renders.
  initRouter({
    showView,
    openBook(bookId) {
      if (!bookId.startsWith('import-player-')) return openBook(bookId);
      // Back and reload can revisit a temporary address after the source
      // has been replaced or the tab that owned it has gone away.
      const id = completedRecordingId(bookId.slice('import-player-'.length));
      navigateTo(id ? 'player' : 'search', id, { replace: true });
      return false;
    },
    openGuide: openBookGuide,
    isBookOpen: (bookId) => currentBook?.id === bookId,
    getRestoredBookId: () => {
      const bookId = lastPlayerBook(getOfflineStorageScopeId());
      return bookId && !getLocalPlaybackCheckpoint(bookId)?.finished ? bookId : null;
    },
    isBookFinished: () => currentBookFinished
  });

  // Search can start early, but a restored import's Open button needs the
  // player, shell and router ready to handle the first click together.
  initImportActivity({
    openBook,
    loadLibrary,
    audio: audioPlayer,
    prepareRecording,
    stopRecording,
    recordingProgress: handleChunkTimeUpdate,
    recordingPlayback(playing, loading) {
      playbackPausedByUser = !playing;
      setPlaybackBuffering(playing && loading);
      if (playing) {
        pauseKeepAwake.stop();
        checkAutomaticSleepTimer();
      }
      updatePlaybackUI(playing);
    },
    continueRecording,
    libraryHasBook: async bookId => {
      await initialLibrary?.catch(() => {});
      return Boolean(getLibraryBook(bookId));
    }
  });

  initBookmarks({
    containerId: 'chapter-sheet-bookmarks',
    getCurrentBook: () => currentBook,
    getCurrentChapter: () => currentChapter,
    getCurrentTime: () => {
      const pos = chunkPlayer?.getPosition?.();
      return pos ? (pos.totalEstimatedTime || pos.currentTime || 0) : 0;
    },
    getCharacterOffset: () => playbackCharacterOffset(),
    getChapterTitle: (index) => displayChapterTitle(chapters[index], index),
    selectChapter: jumpToChapter,
    seek: seconds => jumpFromHere(() => seekWithinChapter(seconds, { force: true })),
    dismissChapterSheet: () => dismissChapterSheet(),
    // "Saved · 12:04" on the Bookmark tool instead of a toast over the
    // player; true tells bookmarks.js not to toast.
    onBookmarkAdded: ({ timestamp } = {}) => confirmBookmarkSaved(timestamp),
  });
  initPlaces({
    getPlaces: () => listPlaces(getOfflineStorageScopeId(), currentBook),
    getChapterTitle: index => displayChapterTitle(chapters[index], index),
    goToPlace: place => jumpFromHere(() =>
      seekToBookPosition({ chapterIndex: place.chapterIndex, chapterTime: place.seconds })),
    dismissChapterSheet: () => dismissChapterSheet()
  });
  initPronunciationRepair({
    getCurrentBook: () => currentBook,
    getCurrentChapter: () => currentChapter,
    getChapters: () => chapters,
    getProgressPercent: () => chunkPlayer?.getProgressPercent?.() || chunkPlayer?.getPosition?.()?.progressPercent || 0,
    getNarrationPosition: () => {
      const position = chunkPlayer?.getPosition?.() || {};
      return {
        chunkIndex: position.chunkIndex,
        chunkTime: position.chunkTime,
        chunkDuration: position.chunkDuration,
        textLengths: chunkPlayer?.manifest?.chunks?.map(chunk => chunk.textLength) || []
      };
    },
    reloadCurrentChapter: () => loadChapter(currentChapter)
  });

  // Global keyboard shortcuts. Playback-related actions are guarded on
  // currentBook here (via closure) rather than inside keys.js, which stays
  // ignorant of app state.
  initKeys({
    togglePlay: () => { if (currentBook) togglePlayPause(); },
    getSkipInterval,
    skip: (seconds) => { if (currentBook) skip(seconds); },
    chapter: (direction) => { if (currentBook) changeTrack(direction); },
    speed: (direction) => { if (currentBook) stepPlaybackSpeed(direction); },
    chapters: () => { if (currentBook && !currentBook.importing) openChapterSheet(); },
    voices: () => { if (currentBook && !currentBook.importing) document.getElementById('voice-btn')?.click(); },
    bookmark: bookmarkCurrentPlayback,
    search: focusVisibleSearch,
    help: () => openShortcutOverlay(),
  });
  telemetryMark('boot:ready', { hash: String(location.hash || '').slice(0, 80), urgent: true });
});


function waitForWorkerState(worker, acceptedStates, timeoutMs = 8000) {
  if (!worker || acceptedStates.includes(worker.state)) return Promise.resolve(worker?.state || '');
  return new Promise(resolve => {
    const timer = window.setTimeout(() => finish(worker.state), timeoutMs);
    const finish = state => {
      window.clearTimeout?.(timer);
      worker.removeEventListener?.('statechange', onStateChange);
      resolve(state);
    };
    const onStateChange = () => {
      if (acceptedStates.includes(worker.state)) finish(worker.state);
    };
    worker.addEventListener?.('statechange', onStateChange);
  });
}

function workerScriptLabel(worker) {
  if (!worker?.scriptURL) return '';
  try {
    const url = new URL(worker.scriptURL, window.location.href);
    return `${url.pathname}${url.search}:${worker.state || ''}`;
  } catch {
    return '';
  }
}

function isExpectedOfflineWorker(worker) {
  if (!worker?.scriptURL) return false;
  try {
    return new URL(worker.scriptURL, window.location.href).href
      === new URL(OFFLINE_WORKER_SCRIPT_URL, window.location.href).href;
  } catch {
    return false;
  }
}

function requestWaitingWorkerActivation(worker, timeoutMs = 2000) {
  if (!worker?.postMessage || typeof MessageChannel === 'undefined') return Promise.resolve(false);
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolve(false), timeoutMs);
    channel.port1.onmessage = event => {
      window.clearTimeout?.(timer);
      telemetryMark('sw:activation-reply', {
        requested: event.data?.activationRequested === true,
        reason: String(event.data?.reason || '').slice(0, 40)
      });
      resolve(event.data?.activationRequested === true);
    };
    try {
      worker.postMessage({ type: 'XANDRIO_ACTIVATE_WAITING' }, [channel.port2]);
    } catch {
      window.clearTimeout?.(timer);
      resolve(false);
    }
  });
}

function settleBeforeDeadline(promise, deadlineAt, fallback = null) {
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) return Promise.resolve(fallback);
  return new Promise(resolve => {
    const timer = window.setTimeout(() => resolve(fallback), remainingMs);
    Promise.resolve(promise).then(
      value => {
        window.clearTimeout?.(timer);
        resolve(value);
      },
      () => {
        window.clearTimeout?.(timer);
        resolve(fallback);
      }
    );
  });
}

async function prepareServiceWorkerForRouting() {
  if (!('serviceWorker' in navigator)) return { ready: false, reason: 'unsupported' };
  const deadlineAt = Date.now() + SERVICE_WORKER_BOOT_DEADLINE_MS;
  const workerStep = (step, registration = null, extra = {}) => telemetryMark('sw:step', {
    step,
    left: Math.max(0, deadlineAt - Date.now()),
    controller: workerScriptLabel(navigator.serviceWorker?.controller),
    expected: OFFLINE_WORKER_SCRIPT_URL,
    active: workerScriptLabel(registration?.active),
    waiting: workerScriptLabel(registration?.waiting),
    installing: workerScriptLabel(registration?.installing),
    ...extra
  });
  const initial = offlineWorkerControllerState();
  workerStep('start', null, { compatible: Boolean(initial.compatible) });
  const current = initial.compatible
    ? initial
    : await certifyOfflineWorkerController({
      timeoutMs: Math.min(1500, Math.max(50, deadlineAt - Date.now()))
    }).catch(() => offlineWorkerControllerState());
  let registration = null;
  // An update replaces the worker's code but keeps the address it was first
  // registered under, so the address alone would call the build that is already
  // running out of date, install it a second time and restart again.
  const runsThisBuild = isExpectedOfflineWorker(navigator.serviceWorker.controller)
    || current.workerVersion === EXPECTED_OFFLINE_SW_VERSION;
  if (current.compatible && runsThisBuild) {
    // A complete cached shell may be older than a worker already waiting on
    // this device. Inspect that local registration before accepting the warm
    // route; otherwise cache-first navigation could pin this build forever.
    registration = await settleBeforeDeadline(
      navigator.serviceWorker.getRegistration?.(),
      Math.min(deadlineAt, Date.now() + 500)
    );
    workerStep('warm-check', registration);
    // A build that is still downloading waits for a later launch.
    if (!registration?.waiting) {
      window.sessionStorage?.removeItem?.(OFFLINE_WORKER_RELOAD_KEY);
      // A network update never extends an already certified warm launch.
      try { void Promise.resolve(registration?.update?.()).catch(() => {}); } catch {}
      return { ready: true, reason: '' };
    }
  }

  if (!registration) {
    registration = await settleBeforeDeadline(
      navigator.serviceWorker.register(OFFLINE_WORKER_SCRIPT_URL),
      deadlineAt
    );
  }
  workerStep('registered', registration);
  if (!registration) return { ready: false, reason: 'registration-timeout' };
  // A waiting build already has its complete shell; don't put a fresh network
  // update in front of its safe activation handoff.
  if (!registration.waiting && !registration.installing) {
    await settleBeforeDeadline(Promise.resolve(registration.update?.()), deadlineAt);
  }
  if (Date.now() >= deadlineAt) return { ready: false, reason: 'registration-timeout' };
  let candidate = registration.waiting || registration.installing;
  if (candidate?.state === 'installing') {
    const state = await waitForWorkerState(
      candidate,
      ['installed', 'redundant'],
      Math.max(50, deadlineAt - Date.now())
    );
    if (state === 'redundant') candidate = null;
  }
  candidate = registration.waiting || candidate;
  if (
    candidate?.state === 'installed'
    && Date.now() < deadlineAt
    && serviceWorkerBootWindowOpen
  ) {
    const activationRequested = await requestWaitingWorkerActivation(
      candidate,
      Math.min(2000, Math.max(50, deadlineAt - Date.now()))
    );
    workerStep('activation', registration, { requested: activationRequested });
    if (activationRequested) {
      await waitForWorkerState(
        candidate,
        ['activated', 'redundant'],
        Math.max(50, deadlineAt - Date.now())
      );
      // Even a contract-compatible controller needs a navigation after a new
      // build activates so HTML and modules come from that complete shell.
      // The worker's other-client refusal remains the activation authority.
      if (candidate.state === 'activated') {
        const reloadKey = candidate.scriptURL || OFFLINE_WORKER_SCRIPT_URL;
        const alreadyReloaded = window.sessionStorage?.getItem?.(OFFLINE_WORKER_RELOAD_KEY) === reloadKey;
        if (!alreadyReloaded && serviceWorkerBootWindowOpen) {
          window.sessionStorage?.setItem?.(OFFLINE_WORKER_RELOAD_KEY, reloadKey);
          workerStep('reload-activated', registration, { urgent: true });
          window.location.reload();
          return { ready: false, reason: 'reloading' };
        }
      }
    }
  }

  // The waiting worker refuses activation while another window client exists:
  // skipWaiting itself would switch that tab's controller. Once this is the
  // only still-idle page, it reloads once so navigation starts under the active
  // compatible worker before the hash router can select a media source.
  const afterActivation = Date.now() < deadlineAt
    ? await certifyOfflineWorkerController({
      timeoutMs: Math.min(1500, Math.max(50, deadlineAt - Date.now()))
    }).catch(() => offlineWorkerControllerState())
    : offlineWorkerControllerState();
  workerStep('after-activation', registration, { compatible: Boolean(afterActivation.compatible) });
  if (afterActivation.compatible) {
    window.sessionStorage?.removeItem?.(OFFLINE_WORKER_RELOAD_KEY);
    return { ready: true, reason: '' };
  }
  // A first install can finish activation before `registration.waiting` or
  // `registration.installing` is observed. It is still safe to reload this
  // idle boot page when the registration's active worker is the exact script
  // requested by this build.
  const expectedActiveWorker = candidate?.state === 'activated'
    ? candidate
    : registration.active;
  if (isExpectedOfflineWorker(expectedActiveWorker) && expectedActiveWorker.state === 'activated') {
    const alreadyReloaded = window.sessionStorage?.getItem?.(OFFLINE_WORKER_RELOAD_KEY)
      === OFFLINE_WORKER_SCRIPT_URL;
    if (!alreadyReloaded && serviceWorkerBootWindowOpen) {
      window.sessionStorage?.setItem?.(OFFLINE_WORKER_RELOAD_KEY, OFFLINE_WORKER_SCRIPT_URL);
      workerStep('reload-first-install', registration, { urgent: true });
      window.location.reload();
      return { ready: false, reason: 'reloading' };
    }
  }
  return { ready: false, reason: 'worker-update-required' };
}

function registerServiceWorker() {
  if (serviceWorkerReadiness) return serviceWorkerReadiness;
  if (!('serviceWorker' in navigator)) {
    return Promise.resolve({ ready: false, reason: 'unsupported' });
  }
  const attempt = prepareServiceWorkerForRouting().catch(err => {
    console.warn('Service worker registration failed:', err);
    return { ready: false, reason: 'registration-failed' };
  });
  serviceWorkerReadiness = attempt;
  void attempt.then(result => {
    if (
      serviceWorkerReadiness === attempt
      && result?.ready !== true
      && result?.reason !== 'reloading'
    ) {
      serviceWorkerReadiness = null;
    }
  });
  return attempt;
}

function playbackReport() {
  const checkpoint = currentBook ? getLocalPlaybackCheckpoint(currentBook.id) : null;
  return {
    timestamp: new Date().toISOString(),
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    isIOSLike: isIOSLike(),
    needsReliablePlayback: needsReliablePlayback(),
    standalone: window.navigator.standalone === true || window.matchMedia?.('(display-mode: standalone)')?.matches,
    backend: playbackBackend,
    currentBook: currentBook ? { id: currentBook.id, title: currentBook.title, author: currentBook.author } : null,
    currentChapter,
    isPlaying: Boolean(chunkPlayer?.isPlaying),
    position: chunkPlayer?.getPosition?.() || null,
    checkpoint,
    reliabilityState: playbackReliability?.dataset?.state || null,
    mediaSessionSupported: 'mediaSession' in navigator,
    serviceWorkerControlled: Boolean(navigator.serviceWorker?.controller),
    offlineWorker: offlineWorkerControllerState(),
    events: playbackEventLedger.slice()
  };
}

function setupPlaybackReportExport() {
  window.xandrioPlaybackReport = playbackReport;
  window.exportXandrioPlaybackReport = () => {
    const text = JSON.stringify(playbackReport(), null, 2);
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xandrio-playback-report-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  // A download is not a way to hand over a report on an iOS PWA, where there is
  // no console and no obvious file to attach. The clipboard is.
  document.getElementById('playback-report-copy')?.addEventListener('click', async () => {
    const text = JSON.stringify(playbackReport(), null, 2);
    try {
      await navigator.clipboard.writeText(text);
      showToast('Playback report copied');
    } catch {
      showToast('Could not copy the report — allow clipboard access', 'error');
    }
  });
}

// Event Listeners
function setupEventListeners() {
  addBookBtn.addEventListener('click', () => navigateTo('search'));
  backToLibraryBtn?.addEventListener('click', () => navigateTo('library'));
  backBtn.addEventListener('click', () => {
    savePosition();
    navigateTo('library');
  });

  playPauseBtn.addEventListener('click', () => { haptic(); togglePlayPause(); });
  playbackResumeBtn?.addEventListener('click', resumePlaybackFromPrompt);
  skipBackBtn.addEventListener('click', () => { haptic(); skip(-getSkipInterval()); });
  skipForwardBtn.addEventListener('click', () => { haptic(); skip(getSkipInterval()); });
  prevChapterBtn.addEventListener('click', () => { haptic(); changeTrack(-1); });
  nextChapterBtn.addEventListener('click', () => { haptic(); changeTrack(1); });

  // Mini player
  const miniPlayBtn = document.getElementById('mini-player-play');
  const miniBackBtn = document.getElementById('mini-player-back');
  const miniForwardBtn = document.getElementById('mini-player-forward');
  const miniTap = document.getElementById('mini-player-tap');
  const miniPlayerEl = document.getElementById('mini-player');
  if (miniPlayBtn) {
    miniPlayBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePlayPause();
    });
  }
  if (miniBackBtn) {
    miniBackBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      skip(-getSkipInterval());
    });
  }
  if (miniForwardBtn) {
    miniForwardBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      skip(getSkipInterval());
    });
  }
  if (miniTap) {
    miniTap.addEventListener('click', (e) => {
      // Don't navigate if they clicked a mini-player button
      if (e.target.closest('.mini-player-btn')) return;
      if (currentBook) navigateTo('player', currentBook.id);
    });
  }

  // Swipe up on the mini-player opens the full player
  if (miniPlayerEl) {
    const SWIPE_THRESHOLD = 40;
    const SWIPE_CAP = 24;
    let swipeStartY = null;
    let swipeDragging = false;

    miniPlayerEl.addEventListener('touchstart', (e) => {
      if (e.target.closest('.mini-player-btn')) return;
      if (e.touches.length !== 1) return;
      swipeStartY = e.touches[0].clientY;
      swipeDragging = true;
      miniPlayerEl.style.transition = 'none';
    }, { passive: true });

    miniPlayerEl.addEventListener('touchmove', (e) => {
      if (!swipeDragging || swipeStartY === null) return;
      const dy = swipeStartY - e.touches[0].clientY;
      if (dy > 0) {
        e.preventDefault();
        miniPlayerEl.style.transform = `translateY(-${Math.min(dy, SWIPE_CAP)}px)`;
      }
    }, { passive: false });

    const endSwipe = (dy) => {
      swipeDragging = false;
      swipeStartY = null;
      miniPlayerEl.style.transition = '';
      miniPlayerEl.style.transform = '';
      if (dy >= SWIPE_THRESHOLD && currentBook) navigateTo('player', currentBook.id);
    };

    miniPlayerEl.addEventListener('touchend', (e) => {
      if (!swipeDragging || swipeStartY === null) return;
      const endY = e.changedTouches[0]?.clientY ?? swipeStartY;
      endSwipe(swipeStartY - endY);
    });

    miniPlayerEl.addEventListener('touchcancel', () => {
      if (!swipeDragging) return;
      endSwipe(0);
    });
  }

  // Chapter time label — tap to toggle total/remaining display
  const chapterProgressTotalEl = document.getElementById('chapter-progress-total');
  if (chapterProgressTotalEl) {
    chapterProgressTotalEl.addEventListener('click', toggleTimeDisplayMode);
    onActivate(chapterProgressTotalEl, () => toggleTimeDisplayMode());
  }

  // Progress slider — commit the seek on release, not on every input.
  // 'input' (dragging): update the thumb + time label locally only. No seek,
  // no network. 'change' (release): perform the seek exactly as before.
  progressSlider.addEventListener('input', (e) => {
    isScrubbing = true;
    paintScrubPreview(parseFloat(e.target.value));
  });
  progressSlider.addEventListener('change', (e) => {
    isScrubbing = false;
    if (chunkPlayer && getPlaybackProgressScope() === 'book') {
      seekAcrossBook(parseFloat(e.target.value)).catch(err => {
        console.error('Book seek failed:', err);
        paintChapterTimes({
          currentTime: chunkPlayer?.getCurrentTime?.() || 0,
          totalTime: chunkPlayer?.getTotalTime?.() || 0,
          progressPercent: chunkPlayer?.getProgressPercent?.() || 0
        });
      });
    } else if (chunkPlayer) {
      void scrubWithinChapter((Number(e.target.value) / 100) * chunkPlayer.getTotalTime());
    }
  });

  // The persistent <audio id="audio-player"> element owns every playback
  // source, including online streams and downloaded chapters.

  chapterSelect.addEventListener('change', (e) => {
    const nextChapter = parseInt(e.target.value);
    jumpToChapter(nextChapter).catch(error => console.error('Chapter selection failed:', error));
  });
  // Bookmark button — bookmarks the current playback position.
  bookmarkBtn?.addEventListener('click', bookmarkCurrentPlayback);
  rebuildChaptersBtn?.addEventListener('click', async () => {
    if (!currentBook?.id || !currentBook.canRebuildChapters) return;
    const bookId = currentBook.id;
    rebuildChaptersBtn.disabled = true;
    rebuildChaptersBtn.textContent = 'Rebuilding…';
    try {
      const result = await apiSend('POST', `/api/book/${encodeURIComponent(bookId)}/rebuild-chapters`);
      showToast(result.changed === false ? 'Chapters are already up to date.' : 'Chapters rebuilt.', 'success');
      await openBook(bookId);
    } catch (error) {
      showToast(error.suggestion || error.message || 'Could not rebuild chapters.', 'error');
    } finally {
      rebuildChaptersBtn.disabled = false;
      rebuildChaptersBtn.textContent = 'Rebuild chapters';
    }
  });

  // The Speed tool is #speed-sheet-btn and the Sleep tool #timer-btn-inline;
  // their own modules bind them.
  document.getElementById('utility-bookmark-btn')?.addEventListener('click', bookmarkCurrentPlayback);

  startOverModalController = registerSheet(startOverModal, { bodyClass: '' });
  startOverBtn?.addEventListener('click', openStartOverModal);
  startOverConfirmBtn?.addEventListener('click', confirmStartOver);
  startOverCancelBtn?.addEventListener('click', closeStartOverModal);
  startOverModal?.addEventListener('click', (e) => {
    if (e.target === startOverModal) closeStartOverModal();
  });

  shortcutOverlayController = registerSheet(shortcutOverlay, { bodyClass: '' });
  shortcutOverlayClose?.addEventListener('click', closeShortcutOverlay);
  shortcutOverlay?.addEventListener('click', (e) => {
    if (e.target === shortcutOverlay) closeShortcutOverlay();
  });
}

// "/" goes to the search on screen. Views without one lead to the library's.
function focusVisibleSearch() {
  if (searchView.classList.contains('active')) {
    document.getElementById('search-input')?.focus();
    return;
  }
  // The docked desktop player keeps the library beside it.
  if (libraryView.offsetParent !== null) {
    focusLibrarySearch();
    return;
  }
  document.addEventListener('xandrio:viewchange', event => {
    if (event.detail.view === 'library') focusLibrarySearch();
  }, { once: true });
  navigateTo('library');
}

// View Management
function showView(viewName, route = null) {
  telemetryMark('view', { name: String(viewName || ''), id: route?.bookId ? String(route.bookId) : undefined });
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  if (viewName !== 'player') closeTransientSheets();

  switch(viewName) {
    case 'library':
      libraryView.classList.add('active');
      break;
    case 'search':
      searchView.classList.add('active');
      document.getElementById('search-input')?.focus();
      break;
    case 'player':
      playerView.classList.add('active');
      break;
    case 'settings':
      document.getElementById('settings-view')?.classList.add('active');
      break;
    case 'stats':
      document.getElementById('stats-view')?.classList.add('active');
      break;
    case 'guide':
      document.getElementById('guide-view')?.classList.add('active');
      break;
  }

  // A fresh launch returns to the player only when it was left open.
  saveLastView(getOfflineStorageScopeId(), viewName, currentBook?.importing ? null : currentBook?.id);

  // Mini player: show on non-player views when a book is loaded
  updateMiniPlayer(viewName);

  // Let feature modules react to navigation (settings loads its data on entry).
  document.dispatchEvent(new CustomEvent('xandrio:viewchange', {
    detail: { view: viewName, section: route?.section || null }
  }));
}

function closeTransientSheets() {
  closeChapterSheet();
  closeVoiceSheetDirect();
  if (shortcutOverlay) shortcutOverlay.classList.remove('active');
  if (startOverModal) startOverModal.classList.remove('active');
  closeSleepTimerModal();
  closeSpeedSheet();
  startOverModalController?.close();
  shortcutOverlayController?.close();
  document.body.classList.remove('sheet-open');
  // These sheets were closed outside the back-button path; drop their
  // history-backed closers so a later back press doesn't re-run them.
  clearSheetStack();
}

// Best-effort recovery after a failed open: put the previously playing book
// back in the player without touching browser history. Re-fetches its data so
// the player shows real state; playback stays paused (the user explicitly
// tried to switch books) but the session is intact and resumable.
async function restorePreviousSession(previous) {
  const data = await apiGet(`/api/book/${encodeURIComponent(previous.bookId)}?playback=1`, {
    timeoutMs: 6000,
    signal: openBookController?.signal
  });
  // A newer open may have started while this fetch was in flight. The
  // snapshot's token is the open that FAILED; if it no longer owns the
  // player, restoration must discard itself entirely.
  if (previous.token !== openBookToken) return false;
  if (!data?.book || !Array.isArray(data.chapters)) return false;
  currentBook = data.book;
  chapters = data.chapters;
  currentChapter = Math.max(0, Math.min(chapters.length - 1, previous.chapterIndex || 0));
  currentBookFinished = Boolean(previous.position?.finished);
  currentBookPlaybackSettings = previous.playbackSettings || {};
  loadPlaybackSpeed(currentBookPlaybackSettings.playbackSpeed || 1);
  // Replace the failed book's hash instead of pushing, so Back does not keep
  // the book that never opened.
  syncPlayerHash(currentBook.id, { replace: true });
  playbackSession.setBook(currentBook, { chapterIndex: currentChapter, finished: currentBookFinished });
  // The whole identity, not just the title: the failed book's author, cover,
  // chapter row and narrator must not stay behind the restored title.
  renderBookIdentity(currentBook);
  renderChapterOptions();
  renderChapterIdentity();
  loadVoices();
  void refreshGuideState(currentBook.id);
  updatePlaybackUI(false);
  await loadRestoredChapter(currentChapter, previous.position);
  return true;
}

const BLANK_COVER_SRC = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

// The one writer of the player's book identity: title, author, cover and
// ambient, About this book, and Rebuild chapters. Every path that changes
// currentBook (open, restore after a failed open, delete) calls it, so the
// player can never show one book's title over another book's cover.
function renderBookIdentity(book) {
  if (!bookTitle) return;
  const id = book?.id != null ? String(book.id) : '';
  // Until a book's chapters are loaded the player has no position to show,
  // so its chapter row, scrubber, transport and tools stay hidden (CSS).
  if (playerView) playerView.dataset.book = book && book === currentBook ? 'loaded' : 'none';
  playerView?.toggleAttribute('data-importing', Boolean(book?.importing));
  const title = book?.title || '';
  const author = book?.author || '';
  bookTitle.textContent = title;
  const recording = book?.sourceFormat === 'Audiobook';
  bookAuthorHeader.textContent = recording ? ['Audiobook', author].filter(Boolean).join(' · ') : author;
  const repair = document.getElementById('pronunciation-repair-btn');
  if (repair) repair.hidden = recording;
  // The whole title and author, where the header has room for one line each:
  // About this book, and the lettered cover of a book without an image.
  for (const id of ['book-about-title', 'book-cover-type-title']) {
    const element = document.getElementById(id);
    if (element) element.textContent = title;
  }
  for (const id of ['book-about-author', 'book-cover-type-author']) {
    const element = document.getElementById(id);
    if (element) element.textContent = author;
  }
  const about = document.getElementById('player-about-btn');
  if (about) {
    about.disabled = Boolean(book?.importing);
    const identity = `${title}${author ? ` by ${author}` : ''}`;
    about.setAttribute('aria-label', book?.importing ? identity : identity + '. About this book');
  }

  const cleanDescription = cleanDisplayText(book?.description);
  if (!book) bookDescription.textContent = '';
  else if (cleanDescription) bookDescription.textContent = cleanDescription;
  else if (book.subjects?.length > 0) bookDescription.textContent = book.subjects.slice(0, 5).join(' • ');
  else bookDescription.textContent = 'No description available from this source.';
  const detailsParts = [];
  if (recording && book.recordingNarrator) detailsParts.push('Read by ' + book.recordingNarrator);
  if (book?.publishedDate) detailsParts.push(`Published: ${book.publishedDate}`);
  if (book?.publisher) detailsParts.push(`Publisher: ${book.publisher}`);
  if (book?.language) detailsParts.push(`Language: ${String(book.language).toUpperCase()}`);
  if (recording) detailsParts.push(book.recordingSource === 'stremio' ? 'Stremio · TorBox' : 'TorBox');
  else if (book?.sourceFormat) detailsParts.push(`Source: ${book.sourceFormat}`);
  bookDetailsText.textContent = detailsParts.join(' • ');
  if (rebuildChaptersBtn) rebuildChaptersBtn.hidden = !book?.canRebuildChapters;

  if (!id) {
    bookCover.onerror = null;
    delete bookCover.dataset.bookId;
    bookCover.src = BLANK_COVER_SRC;
    bookCover.alt = '';
    updatePlayerAmbient(null);
    return;
  }
  bookCover.alt = book.title
    ? `Cover of ${book.title}${book.author ? ` by ${book.author}` : ''}`
    : 'Book cover';
  // Same book with a loaded cover: keep it (no flash). A different book, or a
  // cover that fell back to the placeholder, loads again.
  if (bookCover.dataset.bookId === id && bookCover.dataset.coverState === 'loaded') return;
  const coverUrl = libraryCoverSrc(book);
  bookCover.dataset.bookId = id;
  if (!coverUrl) {
    bookCover.onload = null;
    bookCover.onerror = null;
    bookCover.dataset.coverState = 'placeholder';
    bookCover.src = coverPlaceholderSrc(book.title);
    updatePlayerAmbient(null);
    return;
  }
  bookCover.dataset.coverState = 'loading';
  bookCover.onload = () => {
    if (bookCover.dataset.bookId !== id || bookCover.src !== coverUrl) return;
    const { naturalWidth: width, naturalHeight: height } = bookCover;
    // Some sources answer with a one-pixel image in place of a cover.
    bookCover.dataset.coverState = width < 40 || height < 40 ? 'placeholder' : 'loaded';
    // The cover fills its space at its own shape (player.css), but a small
    // file is not stretched until it blurs.
    bookCover.style.setProperty('--pl-cover-ratio', String(width / height || 2 / 3));
    bookCover.style.setProperty('--pl-cover-natural', `${Math.round(height * 1.5)}px`);
  };
  // A missing cover falls back to a lettered placeholder, not a blank.
  bookCover.onerror = () => {
    if (bookCover.dataset.bookId !== id) return;
    bookCover.onerror = null;
    bookCover.dataset.coverState = 'placeholder';
    bookCover.src = coverPlaceholderSrc(book.title);
  };
  bookCover.src = coverUrl;
  updatePlayerAmbient(coverUrl);
}

// A deep link whose book could not be loaded: name it from the library row
// when the library has it (title, author, cover), otherwise say plainly that
// the book is unavailable. A library that loads later fills it in.
function renderUnavailableBookIdentity(bookId) {
  const paint = () => {
    const row = getLibraryBook(bookId);
    renderBookIdentity(row
      ? { id: bookId, title: row.title || 'Book unavailable', author: row.author || '' }
      : { id: bookId, title: 'Book unavailable', author: '' });
    return Boolean(row);
  };
  if (paint()) return;
  document.addEventListener('xandrio:libraryloaded', () => {
    if (!currentBook && playerView?.dataset.book === 'none' && bookCover?.dataset.bookId === String(bookId)) paint();
  }, { once: true });
}

// The hidden chapter <select> mirrors the chapter list (keyboard and tests).
function renderChapterOptions() {
  if (!chapterSelect) return;
  chapterSelect.innerHTML = chapterListRows(chapters).map(({ chapter: ch, index: i, indices }) => {
    const prefix = ch.type === 'divider' ? '── ' : '';
    const dur = formatDuration(indices.reduce((sum, index) => sum + Number(chapters[index].estimatedDuration), 0));
    const durSuffix = dur ? ` (${dur})` : '';
    return `<option value="${i}">${escapeHTML(prefix + displayChapterTitle(ch, i) + durSuffix)}</option>`;
  }).join('');
}

// Everything that names the current chapter: chapter row and list, mini
// player, lock screen.
function renderChapterIdentity() {
  if (chapterSelect) chapterSelect.value = String(chapterStartIndex(chapters, currentChapter));
  updateChapterTrigger();
  renderChapterList();
  syncMiniPlayerInfo();
  updateMediaSessionMetadata();
  refreshSleepRecovery();
}

async function prioritizeForegroundBook(bookId = currentBook?.id) {
  if (!bookId || (currentBook?.importing && bookId === currentBook.id) || navigator.onLine === false) return false;
  const signaledAt = Date.now();
  const previousSignal = foregroundPrioritySignals.get(bookId) || 0;
  if (signaledAt - previousSignal < FOREGROUND_PRIORITY_TTL_MS) return true;
  for (const [id, timestamp] of foregroundPrioritySignals) {
    if (signaledAt - timestamp >= FOREGROUND_PRIORITY_TTL_MS) {
      foregroundPrioritySignals.delete(id);
    }
  }
  foregroundPrioritySignals.set(bookId, signaledAt);
  try {
    const result = await apiSend('POST', `/api/playback/foreground/${encodeURIComponent(bookId)}`);
    if (result?.foregroundPreferred === false) {
      console.warn('Server did not retain foreground audio preference:', bookId);
      return false;
    }
    return true;
  } catch (error) {
    if (foregroundPrioritySignals.get(bookId) === signaledAt) {
      foregroundPrioritySignals.delete(bookId);
    }
    console.warn('Could not prioritize foreground book:', error);
    return false;
  }
}

async function clearDeletedBookFromPlayer(bookId) {
  if (!currentBook || String(currentBook.id) !== String(bookId)) return;
  loadChapterToken++;
  clearTimeout(pendingServerPositionTimer);
  pendingServerPositionTimer = null;
  const retiredEngines = new Set([chunkPlayer, chunkedPlayer].filter(Boolean));
  for (const engine of retiredEngines) {
    try { engine.cancelPendingLoad?.(); } catch {}
    try { engine.pause?.(); } catch {}
    try { engine.dispose?.(); } catch {}
  }

  chunkedPlayer = createSingleFileChapterEngine();
  playbackSession.setBook(null);
  playbackSession.adoptEngine(chunkedPlayer, 'audio-stream');
  chapters = [];
  currentBookPlaybackSettings = {};
  currentBookOfflineFallback = false;
  currentBookFinished = false;
  renderBookIdentity(null);
  playerStatus.set({ state: 'idle' });
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.metadata = null; } catch {}
    try { navigator.mediaSession.playbackState = 'none'; } catch {}
  }
  updateMiniPlayer('library');
  updatePlaybackUI(false);
}

// Opens the book most likely to be resumed ahead of the tap (warm-start.js).
let warmStart = null;

/** The position openBook would restore for the book at the top of Continue. */
function likelyResumePoint() {
  const [recent] = getRecentInProgress(1);
  if (!recent) return null;
  const bookId = String(recent.book.id);
  const position = chooseFreshestPosition(getLocalPlaybackCheckpoint(bookId), normalizeServerPosition(recent.position));
  if (!Number.isInteger(position?.chapterIndex) || position.finished) return null;
  return {
    bookId,
    chapterIndex: position.chapterIndex,
    startOffsetSeconds: checkpointSeconds(position),
    // A downloaded chapter plays from this device.
    streams: !isBookDownloadedForOffline(bookId, position.chapterIndex)
  };
}

// Player Functions
let openBookToken = 0;
let openingBookId = null;
let openBookController = null;
function cancelPendingBookOpen() {
  if (openBookController) openingBookId = null;
  openBookController?.abort();
  openBookController = null;
}
// A signed-out account's checkpoints must not survive for the next account.
window.addEventListener('xandrio:signedout', event => {
  clearPlaybackCheckpoints(event.detail?.scope);
  clearPlaces(event.detail?.scope);
});
window.addEventListener('xandrio:authscopechange', () => {
  warmStart?.release();
  cancelPendingBookOpen();
  openBookToken++;
  loadChapterToken++;
  activePlaybackAttempt = null;
});
let chapterLoadIntent = null;
function beginChapterLoadIntent(book, chapterIndex, resumeRevision = null) {
  const intent = { book, chapterIndex, resumeRevision };
  chapterLoadIntent = intent;
  updatePlaybackUI();
  return intent;
}
function clearChapterLoadIntent(intent) {
  if (chapterLoadIntent !== intent) return;
  chapterLoadIntent = null;
  updatePlaybackUI();
}
// WebKit HTMLMediaElement::attributeChanged(autoplayAttr) grants the gesture
// without playing or reloading, so play() may follow later work. Call it in the
// tap's own task.
function grantPlaybackGesture(player = audioPlayer) {
  const autoplay = player.autoplay;
  const autoplayAttribute = player.getAttribute('autoplay');
  player.autoplay = !autoplay;
  player.autoplay = autoplay;
  if (autoplayAttribute !== null) player.setAttribute('autoplay', autoplayAttribute);
}
// Snapshot of the outgoing session, filled at commit time so the catch block
// can restore what the user was doing if a late open failure strands them.
let previousSession = null;
let resumePauseRevision = 0;

// A verified opening uses the same native player, transport, lock screen and
// mini player as a saved chapter. Leave the library unchanged until success.
function prepareRecording(player) {
  cancelPendingBookOpen();
  openBookToken++;
  if (player !== chunkPlayer) {
    if (currentBook && !currentBook.importing) void savePosition();
    pausePlaybackForUser({ keepAwake: false });
    chapterLoadIntent = previousSession = null;
    clearPlaybackRecoveryTimers();
    clearTimeout(pendingServerPositionTimer);
    warmStart?.release();
    chunkedPlayer.cancelPendingLoad({ releaseSource: true });
    playbackSession.setBook(player.book);
    playbackSession.adoptEngine(player, 'import');
    chapters = [{ title: 'Adding audiobook' }];
    currentBookPlaybackSettings = player.settings;
    currentBookOfflineFallback = false;
    playerFailureRetry = null;
    playerStatus.set({ state: 'ready', bookId: player.bookId, chapterIndex: 0 });
    renderBookIdentity(currentBook);
    syncMiniPlayerInfo();
    updateMediaSessionMetadata();
    loadPlaybackSpeed(player.settings.playbackSpeed);
    restoreSleepTimer();
    handleChunkTimeUpdate({ currentTime: player.position, totalTime: player.getTotalTime(), progressPercent: 0 });
  }
  grantPlaybackGesture();
  syncPlayerHash(player.bookId, { replaceSheet: true });
  showView('player');
}

function stopRecording(player) {
  if (chunkPlayer !== player) return;
  const inPlayer = playerView.classList.contains('active');
  setPlaybackBuffering(false);
  void clearDeletedBookFromPlayer(player.bookId);
  if (inPlayer && !openingBookId) navigateTo('search', null, { replace: true });
}

function bookmarkCurrentPlayback() {
  if (!currentBook) return;
  if (!currentBook.importing) return addBookmarkAtCurrentPosition();
  if (openingBookId) return;
  chunkPlayer.bookmarks.add(chunkPlayer.getCurrentTime());
  showToast('Bookmark queued until this book is added.');
}

// A new recording gets a library ID and chapter map only after validation.
function recordingPlace(book, seconds) {
  const durations = book.chapterDurations || [];
  let chapterIndex = 0;
  while (chapterIndex + 1 < durations.length && seconds >= durations[chapterIndex]) {
    seconds -= durations[chapterIndex++];
  }
  return { bookId: book.id, chapterIndex, timestamp: seconds, chapterStructureKey: book.chapterStructureKey };
}

function continueRecording(book, seconds, playing, player, selected) {
  const place = recordingPlace(book, seconds);
  const checkpoint = { ...place, chunkTime: place.timestamp,
    chunkIndex: 0, updatedAt: serverNow(), finished: false };
  writePlaybackCheckpoint(getOfflineStorageScopeId(), checkpoint);
  for (const time of player?.bookmarks || []) {
    void apiSend('POST', '/api/bookmarks', { ...recordingPlace(book, time), positionApproximate: true })
      .catch(() => showToast('Could not save bookmark', 'error'));
  }
  if (player && Object.keys(player.settings).length) {
    void saveBookPlaybackSettings(book.id, player.settings).catch(() => showToast('Could not save book settings', 'error'));
  }
  if ((!playing || openingBookId) && seconds > 0) {
    void apiSend('POST', '/api/position', checkpoint).catch(() => {});
  }
  // A later library selection owns navigation even while its metadata loads.
  if (!selected || chunkPlayer !== player) return;
  if (openingBookId) return stopRecording(player);
  // Keep Pause live even while the metadata for the saved edition is in
  // flight. Its chapter load will take over this intent on success.
  const intent = beginChapterLoadIntent(currentBook, 0, playing ? resumePauseRevision : null);
  setPlaybackBuffering(playing);
  const open = playing ? resumeBook : openBook;
  void open(book.id, { handoff: player }).then(ok => {
    if (ok) dismissImportedBook(book.id);
    else if (chunkPlayer === player) stopRecording(player);
  }).finally(() => clearChapterLoadIntent(intent));
}

// Continue, Recent and library switches explicitly resume. Route opens retain
// the paused loading behavior; only this intent may start the loaded source.
async function resumeBook(bookId, { navigationReady = null, handoff = null } = {}) {
  const targetId = String(bookId);
  const attempt = beginPlaybackAttempt(targetId, 'resume');
  const pauseRevision = resumePauseRevision;
  cancelPendingBookOpen();
  let token = ++openBookToken;
  attempt.openToken = token;
  if (!openingBookId && String(currentBook?.id || '') === targetId && playbackEngineOwnsReadySource()) {
    // Play a ready source during the tap's activation window. Route changes
    // wait for the caller's sheet history dismissal so Back cannot undo them.
    const playing = chunkPlayer.isPlaying ? Promise.resolve() : togglePlayPause(true, { attempt });
    if (chunkPlayer.isPlaying && !attempt.mediaReady) {
      recordPlaybackEvent({ type: 'play-already-active', bookId: targetId });
      if (activePlaybackAttempt === attempt) activePlaybackAttempt = null;
    }
    if (navigationReady) await navigationReady;
    if (token !== openBookToken || pauseRevision !== resumePauseRevision) return false;
    syncPlayerHash(bookId);
    showView('player');
    await playing;
    // This tap already attempted playback. A denied start needs another user
    // gesture, not a second attempt after the navigation await.
    return token === openBookToken && pauseRevision === resumePauseRevision
      && String(currentBook?.id || '') === targetId && Boolean(chunkPlayer?.isPlaying);
  } else {
    // WebKit grants later playback on this same element after load() runs in
    // the user gesture. Only prime an empty element: reloading an outgoing
    // source would disturb its position and ownership before the open commits.
    if (audioPlayer && !chunkPlayer?.isPreparingSource?.()) {
      if (!audioPlayer.getAttribute('src') && !audioPlayer.currentSrc) audioPlayer.load();
      else if (audioPlayer.paused) grantPlaybackGesture();
    }
    if (navigationReady) await navigationReady;
    if (token !== openBookToken || pauseRevision !== resumePauseRevision) return false;
    const opening = openBook(bookId, { attempt, handoff });
    token = openBookToken;
    const opened = await opening;
    if (token !== openBookToken || pauseRevision !== resumePauseRevision) return false;
    if (!opened || String(currentBook?.id || '') !== targetId || !playbackEngineOwnsReadySource()) {
      pausePlaybackForUser();
      return false;
    }
  }
  if (token !== openBookToken || pauseRevision !== resumePauseRevision || String(currentBook?.id || '') !== targetId) return false;
  if (!chunkPlayer.isPlaying) await togglePlayPause(true, { attempt });
  return token === openBookToken && String(currentBook?.id || '') === targetId && Boolean(chunkPlayer?.isPlaying);
}

async function openBook(bookId, { attempt = null, handoff = null } = {}) {
  cancelPendingBookOpen();
  const detailsAhead = warmStart?.claim(bookId);
  const token = ++openBookToken;
  const openStartedAt = telemetryNow();
  telemetryMark('book:open', { id: String(bookId), token, urgent: true });
  bindPlaybackAttemptToOpen(attempt, token);
  const controller = new AbortController();
  openBookController = controller;
  offlineUnavailableOnlineRetry.clear();
  openingBookId = String(bookId);
  // A new open intent replaces any earlier failure, so this open's own
  // outcome (the card, or a playable player) is always painted. The status
  // before it is kept for a failure that leaves the previous book in place.
  const statusBeforeOpen = playerStatus.get();
  const retryBeforeOpen = playerFailureRetry;
  playerFailureRetry = null;
  playerStatus.set({ state: 'preparing', bookId: String(bookId), chapterIndex: null });
  try {
    // Fire-and-forget hint: mutates no player state, so it is safe to send
    // before the open is known to succeed. The server drops the preference
    // if this book never becomes active.
    void prioritizeForegroundBook(bookId);
    // These independent reads share this open's cancellation owner. They
    // finish within a small foreground budget and never seek a playing book
    // when an old response arrives after a timeout or another selection.
    const settingsPromise = getBookPlaybackSettings(bookId, { signal: controller.signal, timeoutMs: 1500 });
    // Book metadata may fail before this independent read is awaited.
    void settingsPromise.catch(() => {});
    const positionPromise = apiGet(`/api/position/${encodeURIComponent(bookId)}`, {
      signal: controller.signal,
      timeoutMs: 1500
    }).catch(error => {
      if (!controller.signal.aborted) console.warn('Failed to load server position:', error);
      return {};
    });
    const offlineDataAvailable = hasOfflineBookData(bookId);
    // Usually this device was the last to play the book, so the server can
    // check that position's audio while the reads above are on their way.
    const likelyPosition = navigator.onLine ? getLocalPlaybackCheckpoint(bookId) : null;
    if (likelyPosition && !likelyPosition.finished && !isBookDownloadedForOffline(bookId, likelyPosition.chapterIndex)) {
      chunkedPlayer?.primeRunway?.(bookId, likelyPosition.chapterIndex, checkpointSeconds(likelyPosition), controller.signal);
    }
    let data;
    let usedOfflineFallback = false;
    try {
      data = (detailsAhead && await detailsAhead) || await apiGet(`/api/book/${encodeURIComponent(bookId)}?playback=1`, {
        signal: controller.signal,
        timeoutMs: offlineDataAvailable ? 1500 : 6000
      });
    } catch (error) {
      if (controller.signal.aborted) throw error;
      // A full offline download includes the title/chapter snapshot needed to
      // rebuild the player after a cold launch. Do not mask authoritative
      // server errors (404/401) while online with an obsolete local copy.
      const localData = shouldUseOfflineBookFallback(error, navigator.onLine)
        ? getOfflineBookData(bookId)
        : null;
      if (!localData) throw error;
      data = localData;
      usedOfflineFallback = true;
    }

    if (token !== openBookToken) return false;
    const nextBook = data?.book;
    const nextChapters = data?.chapters;
    if (!nextBook || typeof nextBook !== 'object' || nextBook.id == null || !Array.isArray(nextChapters)) {
      throw new Error('Invalid book data');
    }
    // Downloads and the online snapshot fallback compare against this.
    if (!usedOfflineFallback) noteServerBookLayout(nextBook);
    recordPlaybackEvent({
      type: 'book-metadata-ready',
      bookId: String(bookId),
      reason: usedOfflineFallback ? 'offline-snapshot' : 'network'
    });
    const nextPlaybackSettings = await settingsPromise;
    if (handoff) Object.assign(nextPlaybackSettings, handoff.settings);
    if (token !== openBookToken) return false;

    // Snapshot the outgoing session so any failure AFTER this point (chapter
    // load, engine selection, transition) can restore what the user was
    // doing instead of stranding them on a broken book. Stored on the module
    // slot ONLY so the catch block can reach it; each invocation overwrites
    const liveTime = chunkPlayer ? selectedChapterTime() : NaN;
    const checkpoint = currentBook ? getLocalPlaybackCheckpoint(String(currentBook.id)) : null;
    const offset = Number.isFinite(liveTime) && liveTime > 0
      ? liveTime
      : Number(checkpoint?.timestamp ?? checkpoint?.currentTime ?? checkpoint?.chunkTime) || 0;
    previousSession = currentBook && !currentBook.importing ? {
      token,
      bookId: String(currentBook.id),
      chapterIndex: currentChapter,
      position: {
        chapterIndex: currentChapter,
        currentTime: offset,
        chunkTime: offset,
        timestamp: offset,
        finished: Boolean(currentBookFinished)
      },
      wasPlaying: Boolean(chunkPlayer?.isPlaying),
      playbackSettings: currentBookPlaybackSettings
    } : null;
    // Do not disturb the active session until the target can be opened. From
    // here, this request owns the player, route, and chapter-selection work.
    releaseImportPlayer();
    loadChapterToken++;
    if (currentBook?.id && String(currentBook.id) !== String(bookId)) {
      try { chunkPlayer?.pause?.(); } catch {}
      updatePlaybackUI(false);
      checkpointPlayback();
      clearPlaybackRecoveryTimers();
      // Pausing leaves the old resource available to native resume controls
      // and does not stop an outgoing load from completing during the next
      // book's position fetch. Retire both before publishing the new title.
      try { chunkPlayer?.cancelPendingLoad?.({ releaseSource: true }); } catch {}
    }
    // Keep the address bar/history in sync no matter who called us (router,
    // library tap, post-download/upload flow).
    if (!handoff) syncPlayerHash(bookId);
    else if (window.location.hash === '#/player/' + encodeURIComponent(handoff.bookId)) {
      syncPlayerHash(bookId, { replace: true });
    }
    currentBook = nextBook;
    // Invalidate an outgoing session transition before awaiting position.
    // Its late commit must not put the previous book behind the new UI.
    playbackSession.setBook(currentBook, { chapterIndex: 0, finished: false });
    chapters = nextChapters;
    void refreshGuideState(bookId);
    currentBookOfflineFallback = usedOfflineFallback;
    if (usedOfflineFallback && !navigator.onLine) {
      const fallbackBookId = String(currentBook.id);
      window.addEventListener('online', () => {
        if (String(currentBook?.id || '') === fallbackBookId) currentBookOfflineFallback = false;
      }, { once: true });
    }
    currentBookFinished = false;
    currentBookPlaybackSettings = nextPlaybackSettings;
    showAudioLoading('Loading selected book...');

    // Cache chapter count for library progress bars (see bookProgressInfo)
    // and the resume-point labels the Continue strip and Recent sheet show,
    // so they name chapters by the mini player's rule without loading text.
    if (Array.isArray(chapters) && chapters.length > 0) {
      cacheBookMeta(bookId, {
        chapterCount: chapters.length,
        chapterStructureKey: nextBook.chapterStructureKey,
        chapterLabels: chapterResumeLabels(chapters),
        chapterTotal: chapterTotal(chapters),
        chapterStructure: chapters.map(({ title, type, empty }) => ({ title, type, empty: Boolean(empty) }))
      });
    }

    // Identity (title, author, cover, details, chapter options) is written
    // here, before the position await, through the one renderer every path
    // that changes currentBook uses.
    renderBookIdentity(currentBook);
    renderChapterOptions();

    const storedLocalCheckpoint = getLocalPlaybackCheckpoint(bookId);
    const localCheckpoint = positionMatchesChapterStructure(storedLocalCheckpoint, currentBook)
      ? storedLocalCheckpoint
      : null;
    // Name a chapter of this book (not the outgoing one) while the server
    // position is awaited; the freshest position below replaces it.
    playbackSession.setBook(currentBook, {
      chapterIndex: Math.max(0, Math.min(chapters.length - 1,
        Number(localCheckpoint?.chapterIndex ?? findPreferredStartChapterIndex(chapters)) || 0)),
      finished: false
    });
    renderChapterIdentity();
    const positionData = await positionPromise;
    if (token !== openBookToken || currentBook?.id !== nextBook.id) return false;

    const serverCheckpoint = positionMatchesChapterStructure(positionData.position, currentBook)
      ? normalizeServerPosition(positionData.position)
      : null;
    const restorePosition = chooseFreshestPosition(localCheckpoint, serverCheckpoint);
    const reconcileBackward = restorePosition === localCheckpoint &&
      shouldAllowBackwardReconciliation(localCheckpoint, serverCheckpoint);
    currentBookFinished = Boolean(restorePosition?.finished);
    noteEarlierStop(restorePosition);
    let chapterToLoad = 0;

    if (restorePosition) {
      chapterToLoad = restorePosition.chapterIndex;
    } else {
      const firstChapterIndex = findPreferredStartChapterIndex(chapters);
      console.log(`Starting at chapter ${firstChapterIndex}: "${chapters[firstChapterIndex].title}" (type: ${chapters[firstChapterIndex].type})`);
      chapterToLoad = firstChapterIndex;
    }

    chapterToLoad = Math.max(0, Math.min(chapters.length - 1, Number(chapterToLoad) || 0));

    currentChapter = chapterToLoad;
    playbackSession.setBook(currentBook, {
      chapterIndex: chapterToLoad,
      finished: currentBookFinished
    });
    renderChapterIdentity();
    renderOfflineState();

    if (!handoff || window.location.hash === '#/player/' + encodeURIComponent(bookId)) showView('player');
    loadVoices();
    
    // Load saved playback speed
    loadPlaybackSpeed(currentBookPlaybackSettings.playbackSpeed);
    
    restoreSleepTimer();

    const chapterLoad = await loadRestoredChapter(chapterToLoad, restorePosition);
    if (token !== openBookToken || currentBook?.id !== nextBook.id) return false;
    if (chapterLoad?.loaded !== true) {
      updatePlaybackUI(false);
      if (previousSession?.token === token) previousSession = null;
      return true;
    }
    checkpointPlayback();
    updatePlaybackUI();
    if (reconcileBackward) {
      // savePosition snapshots the owned book/position before its first await.
      // The sync acknowledgement must not hold up a user-requested resume.
      void savePosition({ allowBackward: true, force: true });
    }

    if (previousSession?.token === token) previousSession = null;
    return true;
  } catch (err) {
    if (token !== openBookToken) return false;
    console.error('Failed to open book:', err);
    const snapshot = previousSession?.token === token ? previousSession : null;
    previousSession = previousSession && previousSession.token !== token ? previousSession : null;
    const committed = String(currentBook?.id ?? '') === String(bookId);
    const failedTitle = committed ? currentBook?.title : '';
    if (snapshot && snapshot.token === token) {
      // Restore the interrupted session: reload the previous book's player
      // state without re-entering openBook (which would rewrite history).
      // Awaited and token-guarded so a slow restore can never overwrite a
      // newer open that starts while it runs. The restored book owns the
      // card, so the failed open is reported once, as a toast.
      let restored = false;
      try {
        restored = await restorePreviousSession(snapshot);
      } catch (restoreError) {
        console.error('Failed to restore previous playback session:', restoreError);
      }
      if (token !== openBookToken) return false;
      // A restored book whose own chapter then failed is still restored: its
      // identity is back and its card states that chapter's failure.
      restored = restored || String(currentBook?.id ?? '') === String(snapshot.bookId);
      if (restored) {
        showToast(failedTitle ? `Couldn't open ${failedTitle}` : "Couldn't open that book", 'error', { key: 'player-open-failed' });
        return false;
      }
    }
    if (committed || !currentBook) {
      // Deep link, or the opened book failed to load its chapter: this book
      // owns the player, so the inline card states the reason and offers
      // Retry. A chapter failure has already reported a more specific one.
      if (!currentBook) {
        renderUnavailableBookIdentity(bookId);
        // No chapters were loaded: the chapter row must not keep placeholder
        // text that looks like a position.
        for (const id of ['chapter-trigger-ordinal', 'chapter-trigger-title']) {
          const el = document.getElementById(id);
          if (el) el.textContent = '';
        }
        showView('player');
      }
      if (!playerStatus.isFailedFor(bookId, currentChapter)) {
        hideAudioLoading();
        reportPlaybackFailure(err, {
          phase: committed ? 'chapter' : 'open',
          bookId,
          retry: committed ? () => loadChapter(currentChapter) : () => {
            // openBook resets the status synchronously (the card steps
            // aside), then this card says the open is under way. Its outcome
            // repaints: the failure card again, or the loaded player.
            const opening = openBook(bookId);
            showAudioLoading('Opening book…', { indeterminate: true });
            return opening;
          }
        });
      }
      // Suppressed while the card is on screen.
      showToast("Couldn't open this book", 'error', { key: 'player-failure' });
    } else {
      // The fetch failed before this open took over: the previous book is
      // still loaded, so keep its identity and route and say so briefly.
      if (playerView?.classList.contains('active')) syncPlayerHash(currentBook.id, { replace: true });
      else if (/^#\/player\//.test(window.location?.hash || '')) navigateTo('library', null, { replace: true });
      renderBookIdentity(currentBook);
      // The previous book's own status (a failure card, or ready) returns.
      playerStatus.set(statusBeforeOpen);
      // With its own Retry: a quarantined chapter needs the retry POST, not a
      // plain reload, to clear the server's circuit breaker.
      playerFailureRetry = retryBeforeOpen;
      showToast("Couldn't open that book", 'error', { key: 'player-open-failed' });
    }
    return false;
  } finally {
    telemetryMark('book:opened', {
      id: String(bookId),
      token,
      current: token === openBookToken,
      ms: Math.round(telemetryNow() - openStartedAt)
    });
    controller.abort();
    if (openBookController === controller) openBookController = null;
    if (token === openBookToken) {
      openingBookId = null;
      updatePlaybackUI();
    }
  }
}

let loadChapterToken = 0;

function checkpointSeconds(position) {
  return Math.max(0, Number(position?.timestamp ?? position?.currentTime ?? position?.chunkTime) || 0);
}

async function loadRestoredChapter(savedIndex, savedPosition) {
  // A saved position or the start heuristic can name a section without
  // narration. Resume at the next chapter that has audio, from its start.
  const index = playableChapterAt(savedIndex, 1) ?? savedIndex;
  const position = index === savedIndex ? savedPosition : null;
  const book = currentBook;
  const openToken = openBookToken;
  const startOffsetSeconds = checkpointSeconds(position);
  const sourceTuple = startOffsetSeconds > 0
    ? {
        bookId: currentBook?.id,
        chapterIndex: index,
        startOffsetSeconds
      }
    : null;
  const loading = loadChapter(index, { sourceTuple });
  const chapterToken = loadChapterToken;
  const loaded = await loading;
  if (loaded?.loaded !== true) return loaded;
  const restoredLoadToken = loaded.loadToken ?? chapterToken;
  if (currentBook !== book || openToken !== openBookToken || restoredLoadToken !== loadChapterToken) {
    return { loaded: false, reason: 'stale' };
  }
  // Finite/local sources still need an ordinary seek. Continuous transports
  // opened at startOffsetSeconds map this saved chapter time to stream time 0.
  await restorePlaybackPosition(chunkPlayer, currentChapter === index ? position : null, book);
  return loaded;
}

function clearBlockedWorkerOnlineRetry() {
  if (!blockedWorkerOnlineRetry) return;
  window.removeEventListener('online', blockedWorkerOnlineRetry);
  blockedWorkerOnlineRetry = null;
}

function createOnlineRetryOwner(eventTarget) {
  let listener = null;
  let key = null;

  return {
    clear() {
      if (listener) eventTarget.removeEventListener('online', listener);
      listener = null;
      key = null;
    },
    register({ bookId, chapterIndex, onRetry }) {
      this.clear();
      key = { bookId, chapterIndex };
      listener = () => {
        const target = key;
        listener = null;
        key = null;
        onRetry(target);
      };
      eventTarget.addEventListener('online', listener, { once: true });
    }
  };
}

async function loadChapter(requestedIndex, options = {}) {
  if (!Number.isInteger(requestedIndex) || requestedIndex < 0 || requestedIndex >= chapters.length) {
    return { loaded: false, reason: 'invalid-chapter' };
  }
  // Backstop for every caller (recovery, book seek, reloads): audio is never
  // requested for a section without narration. A redirected load starts at
  // the beginning of the chapter that replaces it.
  const index = playableChapterAt(
    requestedIndex,
    options.direction ?? (requestedIndex < currentChapter ? -1 : 1)
  );
  if (index === null) return { loaded: false, reason: 'no-playable-chapter' };
  if (index !== requestedIndex) {
    recordPlaybackEvent({
      type: 'skip-unplayable-chapter',
      reason: options.reason || 'navigation',
      previousChapterIndex: requestedIndex,
      chapterIndex: index
    });
    options = { ...options, sourceTuple: null, seekToSeconds: undefined, commitImmediately: true, provisionalForward: false };
  }
  const loadIntent = beginChapterLoadIntent(currentBook, index, options.resumeRevision);
  try {
    return await loadChapterWithIntent(index, options);
  } finally {
    clearChapterLoadIntent(loadIntent);
  }
}

async function loadChapterWithIntent(index, options) {
  // A chapter selection can outlive both the position save and a prior
  // chapter load. A later Pause supersedes resume, not the selection itself.
  const wasPlaying = options.resumeRevision != null
    ? options.resumeRevision === resumePauseRevision
    : options.wasPlaying ?? playbackIntended();
  clearBlockedWorkerOnlineRetry();
  offlineUnavailableOnlineRetry.clear();
  if (!['automatic-recovery', 'manual-recovery'].includes(options.reason)) {
    clearPlaybackRecoveryTimers();
    automaticRecoveryAttempts = 0;
  }
  // Latest-wins: rapid chapter switches invoke this concurrently; only the
  // most recent call may keep mutating player state after its awaits.
  const token = ++loadChapterToken;
  const previousChapter = currentChapter;
  const navigationDirection = options.direction === -1 ? -1
    : options.direction === 1 ? 1 : index < previousChapter ? -1 : 1;

  recordPlaybackEvent({
    type: 'load-chapter',
    reason: options.reason || (index === currentChapter ? 'reload' : 'navigation'),
    chapterIndex: index,
    online: navigator.onLine
  });
  if (chunkPlayer) chunkPlayer.pause('source-change');
  updatePlaybackUI();
  checkpointPlayback();

  playbackSession.setBook(currentBook, {
    chapterIndex: index,
    finished: currentBookFinished
  });
  // An end-of-chapter timer moves to the chapter being loaded, before the
  // engine reads the limit for it (getContinuousEndChapter).
  followSleepTimerChapter(currentBook?.id, index);
  if (options.provisionalForward) playbackSession.markProvisionalForward(previousChapter, index);
  else if (options.commitImmediately) playbackSession.clearProvisionalForward();
  const chapter = chapters[index];
  refreshVoicePrepPanel();

  chapterSelect.value = String(chapterStartIndex(chapters, currentChapter));
  syncPlaybackProgressScope();
  updateChapterTrigger();
  // Chapter identity changes before the replacement media emits timeupdate.
  // Paint a chapter-local loading position now so the scrubber cannot keep
  // the previous chapter's label and times throughout narration preparation.
  const sourceTuple = recoverySourceTuple(options.sourceTuple, index) || {};
  const requestedStartTime = Math.max(0, Number(sourceTuple.startOffsetSeconds ?? options.seekToSeconds) || 0);
  if (requestedStartTime > 0) sourceTuple.startOffsetSeconds = requestedStartTime;
  const estimatedTotalTime = Math.max(
    requestedStartTime,
    estimateChapterPlaybackDuration(chapter, index)
  );
  paintChapterTimes({
    currentTime: requestedStartTime,
    totalTime: estimatedTotalTime,
    progressPercent: estimatedTotalTime > 0
      ? (requestedStartTime / estimatedTotalTime) * 100
      : 0
  });
  renderChapterList();
  syncMiniPlayerInfo();
  updateMediaSessionMetadata();

  // A new load intent replaces any failure for this book.
  markPlayerPreparing();
  // Show loading indicator immediately
  showAudioLoading(`Loading: ${displayChapterTitle(chapter, currentChapter)}...`);

  // Local-first: a chapter that is already on this device is played from this
  // device whether or not there is a network. Connectivity used to gate this
  // check, so a fully downloaded book streamed anyway whenever the phone had
  // signal — the download was verified, stored and then ignored.
  //
  // The check is presence-only and therefore cheap enough for the load path;
  // see localChapterSource in js/features/offline.js.
  const offlineMode = !navigator.onLine || currentBookOfflineFallback;
  const local = options.bypassLocalSource
    ? { available: false, reason: 'explicit-stream' }
    : await localChapterSource(currentBook.id, index);
  if (token !== loadChapterToken) return { loaded: false, reason: 'stale' };
  const offlineChapterAvailable = local.available;
  recordPlaybackEvent({
    type: 'local-source-decision',
    reason: offlineChapterAvailable ? 'cache-hit' : (local.reason || 'not-cached'),
    chapterIndex: index,
    online: navigator.onLine
  });
  if (local.reason === 'worker-update-required' && local.cached) {
    const workerState = offlineWorkerControllerState();
    const canStreamInstead = navigator.onLine === true;
    hideAudioLoading();
    setPlaybackReliabilityState('resume', 'Finishing offline playback update');
    setChunkOverlayState('error', {
      message: workerState.controlled
        ? 'Xandrio needs to finish updating'
        : 'Downloaded audio needs the offline player',
      detail: canStreamInstead
        ? 'Your download is still safe. Close other Xandrio tabs and reload, or stream this chapter now.'
        : 'Your download is still safe. Reconnect, close other Xandrio tabs, and reload Xandrio.',
      retryLabel: canStreamInstead ? 'Stream instead' : 'Reload',
      onRetry: canStreamInstead
        ? () => {
            clearBlockedWorkerOnlineRetry();
            void loadChapter(index, {
              ...options,
              reason: 'explicit-stream',
              bypassLocalSource: true
            });
          }
        : () => window.location.reload()
    });
    showToast(
      canStreamInstead
        ? 'Downloaded audio is safe — local playback is waiting for the update'
        : 'Downloaded audio is safe — reconnect to finish the update',
      'error'
    );
    recordPlaybackEvent({
      type: 'local-source-blocked',
      reason: local.reason,
      chapterIndex: index
    });
    clearBlockedWorkerOnlineRetry();
    if (!canStreamInstead) {
      const blockedBookId = currentBook?.id || '';
      blockedWorkerOnlineRetry = () => {
        blockedWorkerOnlineRetry = null;
        if (currentBook?.id === blockedBookId && currentChapter === index) {
          void loadChapter(index, options);
        }
      };
      window.addEventListener('online', blockedWorkerOnlineRetry, { once: true });
    }
    return { loaded: false, reason: local.reason };
  }
  clearBlockedWorkerOnlineRetry();
  // navigator.onLine can remain true through a transient metadata failure. If
  // that local snapshot points at an evicted chapter, let normal network
  // playback recover instead of pinning the player to an offline error.
  if (offlineMode && !offlineChapterAvailable && navigator.onLine) {
    currentBookOfflineFallback = false;
  }
  if (!navigator.onLine && !offlineChapterAvailable) {
    setChunkOverlayState('offline', {
      message: "You're offline",
      detail: 'This book isn’t downloaded. It will start when you’re back online.'
    });
    updatePlaybackUI(false);
    offlineUnavailableOnlineRetry.register({
      bookId: currentBook?.id || '',
      chapterIndex: index,
      onRetry: ({ bookId, chapterIndex }) => {
        currentBookOfflineFallback = false;
        if (currentBook?.id === bookId && currentChapter === chapterIndex) {
          void loadChapter(chapterIndex);
        }
      }
    });
    return { loaded: false, reason: 'offline-unavailable' };
  }

  const selection = await selectPlaybackEngineForChapter(currentBook.id, index, {
    offlineChapterAvailable,
    offlineMode
  });
  if (token !== loadChapterToken) return { loaded: false, reason: 'stale' };
  let transition;
  try {
    transition = await playbackSession.transitionTo({
      book: currentBook,
      chapterIndex: index,
      engine: selection.engine,
      backend: selection.backend,
      // Only a streamed source can be opened at an offset; a local chapter is a
      // finite, freely seekable file and needs no tuple.
      sourceTuple: {
        ...(offlineChapterAvailable ? {} : sourceTuple),
        autoplay: options.autoplay === true
      },
      play: false,
      preservePosition: false,
      disposePrevious: false,
      commitImmediately: options.commitImmediately
    });
  } catch (error) {
    // A pause, a sleep-timer expiry or a newer load superseded this one and
    // cancelled its source. That intent owns the player now; this load did
    // not fail, so callers (openBook in particular) must not treat it as one.
    if (token !== loadChapterToken || error?.cancelled) return { loaded: false, reason: 'stale' };
    if (error?.unplayable) {
      return await skipUnplayableChapter(index, error, { ...options, direction: navigationDirection, wasPlaying });
    }
    // Local playback failed. Hand off to the network exactly once, and say so:
    // silently streaming a book the user downloaded is how this stopped being
    // noticed in the first place. Nothing durable is written here — Safari
    // raises transient media errors often enough that acting on one would
    // destroy good downloads. classifyLocalChapter decides that, off this path.
    const recoverable = offlineChapterAvailable
      && !options.localFallbackUsed
      && navigator.onLine
      && !error?.cancelled;
    if (!recoverable) throw error;
    if (token !== loadChapterToken) return { loaded: false, reason: 'stale' };
    markLocalChapterSuspect(currentBook.id, index);
    const bookId = currentBook.id;
    void classifyLocalChapter(bookId, index)
      .then(verdict => {
        if (verdict !== 'transient') renderOfflineState({ audit: false });
      })
      .catch(() => {});
    setPlaybackReliabilityState('active', 'Streaming · checking your download');
    return await loadChapter(index, { ...options, localFallbackUsed: true });
  }
  if (transition.stale) return { loaded: false, reason: 'stale' };
  applyPlaybackSelection(selection);
  chunkPlayer?.setSpeed?.(getCurrentPlaybackSpeed());
  if (token !== loadChapterToken) return { loaded: false, reason: 'stale' };
  // Online streams open at the requested offset. Only finite sources
  // (local files or a chapter fallback) still need an ordinary seek.
  if (
    Number.isFinite(options.seekToSeconds)
    && !chunkPlayer.openedAtOffset?.(index, options.seekToSeconds)
  ) {
    try {
      await chunkPlayer.seek(Math.max(0, options.seekToSeconds));
    } catch (error) {
      if (token !== loadChapterToken || error?.cancelled) return { loaded: false, reason: 'stale' };
      throw error;
    }
    if (token !== loadChapterToken) return { loaded: false, reason: 'stale' };
  }
  // Never compete with first-play streaming for bandwidth or storage. Offline
  // downloads remain available only through the user's explicit action.
  checkpointPlayback();
  // The media adapter calls onReady/onWaiting callbacks.

  if (wasPlaying && (options.resumeRevision == null || options.resumeRevision === resumePauseRevision)) {
    try {
      await chunkPlayer.play();
      if (token !== loadChapterToken) return { loaded: false, reason: 'stale' };
      updatePlaybackUI(true);
    } catch (err) {
      if (token !== loadChapterToken) return { loaded: false, reason: 'stale' };
      try { chunkPlayer.pause?.(); } catch {}
      console.warn('Chapter playback could not resume:', err);
      updatePlaybackUI(false);
    }
  }
  return { loaded: true, reason: '', loadToken: token, chapterIndex: index };
}

// The server found nothing to speak in a chapter whose structure looked
// playable. Remember that for this book and continue at the next chapter
// with narration, keeping the listener's play/pause intent.
async function skipUnplayableChapter(index, error, options = {}) {
  markChapterUnplayable(index);
  const direction = options.direction === -1 ? -1 : 1;
  const next = adjacentPlayableChapter(index, direction);
  recordPlaybackEvent({
    type: 'skip-unplayable-chapter',
    reason: 'server',
    previousChapterIndex: index,
    chapterIndex: next ?? index
  });
  if (next === null) {
    hideAudioLoading();
    updatePlaybackUI(false);
    showToast('No narrated chapters remain in this book');
    return { loaded: false, reason: 'no-playable-chapter' };
  }
  return await loadChapter(next, {
    ...options,
    direction,
    reason: 'skip-unplayable',
    sourceTuple: null,
    seekToSeconds: undefined,
    commitImmediately: true,
    provisionalForward: false
  });
}

async function selectChapter(requestedChapter, options = {}) {
  // A selection can name a section without narration (for example a book
  // seek or an external caller). Play the nearest chapter with audio in the
  // direction of travel instead.
  const nextChapter = Number.isInteger(requestedChapter)
    ? (playableChapterAt(requestedChapter, requestedChapter < currentChapter ? -1 : 1) ?? requestedChapter)
    : requestedChapter;
  const selectedBook = currentBook;
  const selectedOpenToken = openBookToken;
  const selectionIntent = beginChapterLoadIntent(selectedBook, nextChapter,
    playbackIntended() ? resumePauseRevision : null);
  try {
    return await navigateChapterSelection({
      nextChapter,
      chapterCount: chapters.length,
      getCurrentChapter: () => currentChapter,
      checkpointPlayback,
      savePosition,
      ...options,
      loadChapter: (index, loadOptions) => {
        if (chapterLoadIntent !== selectionIntent || currentBook !== selectedBook
            || openBookToken !== selectedOpenToken) return { loaded: false, reason: 'stale' };
        return loadChapter(index, { ...loadOptions, resumeRevision: selectionIntent.resumeRevision });
      }
    });
  } finally {
    clearChapterLoadIntent(selectionIntent);
  }
}

async function seekAcrossBook(percent) {
  const target = getBookSeekTarget(percent);
  return scrubTo(target, () => seekToBookPosition(target));
}

async function seekToBookPosition(target) {
  if (!target || !chunkPlayer) return;
  if (target.chapterIndex === currentChapter) {
    return seekWithinChapter(target.chapterTime, { force: true });
  }

  invalidatePlaybackRecoveryForUserSeek();
  const fromChapter = currentChapter;
  savePosition({ allowBackward: target.chapterIndex < fromChapter, force: true });
  const loaded = await loadChapter(target.chapterIndex, {
    provisionalForward: target.chapterIndex > fromChapter,
    seekToSeconds: target.chapterTime,
    resumeRevision: playbackIntended() ? resumePauseRevision : null
  });
  if (loaded?.loaded !== true) return;
  checkpointPlayback();
  savePosition({ allowBackward: target.chapterIndex < fromChapter, force: true });
  updateMediaSessionPosition();
}

async function resumePlaybackFromPrompt() {
  setResumePromptVisible(false);
  await togglePlayPause(true);
}

function smartRewindIsEnabled() {
  return currentBookPlaybackSettings.smartRewindEnabled ?? isSmartRewindEnabled();
}

async function saveCurrentBookPlaybackSettings(bookId, settings) {
  const userId = getCurrentUserId();
  const book = currentBook;
  if (String(bookId).startsWith('import-player-')) {
    if (book?.id === bookId && book.importing) Object.assign(currentBookPlaybackSettings, settings);
    return currentBookPlaybackSettings;
  }
  const saved = await saveBookPlaybackSettings(bookId, settings);
  if (getCurrentUserId() === userId && currentBook === book && currentBook?.id === bookId) {
    currentBookPlaybackSettings = { ...saved };
  }
  return saved;
}

function recordSmartRewindPause() {
  if (!currentBook || !chunkPlayer || !smartRewindIsEnabled()) return;
  smartRewind.recordPause({
    bookId: currentBook.id,
    chapterIndex: currentChapter,
    positionSeconds: chunkPlayer.getCurrentTime?.() || 0
  });
}

// A rewind that could not be applied yet, kept so it can be retried once the
// stream has buffered the target. Never retried by reloading the source.
let deferredSmartRewind = null;

// Synchronous by contract: every caller runs inside an iOS user-activation
// window and must reach audio.play() without awaiting. See applyRewindForResume.
function applySmartRewindForResume() {
  deferredSmartRewind = null;
  if (!currentBook || !chunkPlayer) {
    smartRewind.clear();
    return;
  }
  const bookId = currentBook.id;
  const chapterIndex = currentChapter;
  const player = chunkPlayer;
  const outcome = applyRewindForResume({
    controller: smartRewind,
    player,
    bookId,
    chapterIndex,
    positionSeconds: player.getCurrentTime?.() || 0,
    enabled: smartRewindIsEnabled()
  });
  if (outcome.status === 'applied') {
    // Do not await: resume must still reach play() in the current activation.
    // The identity check prevents a synchronous player callback from saving a
    // rewind against a book or chapter that took ownership during the seek.
    if (currentBook?.id === bookId && currentChapter === chapterIndex && chunkPlayer === player) {
      void savePosition({ allowBackward: true });
    }
    showToast(`Smart rewind · ${outcome.rewindSeconds} seconds`);
  } else if (outcome.status === 'deferred') {
    // Only claim a rewind that actually happened.
    deferredSmartRewind = {
      bookId: currentBook.id,
      chapterIndex: currentChapter,
      ...outcome
    };
  }
}

// Retried after playback starts, when the target may have become buffered.
// Silently abandoned otherwise — resuming matters more than the rewind.
function retryDeferredSmartRewind() {
  const pending = deferredSmartRewind;
  if (!pending || !chunkPlayer || !currentBook) return;
  if (pending.bookId !== currentBook.id || pending.chapterIndex !== currentChapter) {
    deferredSmartRewind = null;
    return;
  }
  if (!chunkPlayer.trySeekSync?.(pending.targetSeconds)) return;
  // A synchronous seek can trigger playback callbacks that replace the
  // selected title. Only persist the rewind which this pending tuple owns.
  if (
    deferredSmartRewind !== pending ||
    pending.bookId !== currentBook?.id ||
    pending.chapterIndex !== currentChapter
  ) return;
  deferredSmartRewind = null;
  void savePosition({ allowBackward: true });
  showToast(`Smart rewind · ${pending.rewindSeconds} seconds`);
}

function playbackEngineOwnsSelectedBook() {
  const selectedBookId = openingBookId || currentBook?.id;
  return Boolean(
    selectedBookId &&
    chunkPlayer?.bookId &&
    String(chunkPlayer.bookId) === String(selectedBookId)
  );
}

function playbackEngineOwnsReadySource() {
  if (chapterLoadIntent) return false;
  if (!playbackEngineOwnsSelectedBook()) return false;
  if (typeof chunkPlayer.ownsReadySource !== 'function') return true;
  const selectedBookId = openingBookId || currentBook?.id;
  return chunkPlayer.ownsReadySource(selectedBookId, currentChapter);
}

function isPlaybackSourcePreparing() {
  return Boolean(
    chunkPlayer?.isPreparingSource?.()
    || automaticRecoveryInFlight
    || manualRecoveryInFlight
    || waitingForOnline
    || waitingForServer
  );
}

function recoverIdleUnreadyPlayback() {
  if (!currentBook || !chunkPlayer) return;
  if (isPlaybackSourcePreparing()) return;
  const position = selectedPlaybackPosition();
  if (Date.now() < rateLimitedUntil) {
    const wait = Math.ceil((rateLimitedUntil - Date.now()) / 1000);
    setPlaybackReliabilityState('hidden', '');
    const limited = reportPlaybackFailure({ status: 429, retryAfterSeconds: wait }, { retry: () => prepareManualResume(position) });
    showToast(`${limited.title}. ${limited.detail}`, 'error', { key: 'player-failure' });
    return;
  }
  const snapshot = retainRecoverySnapshot(position);
  if (!snapshot) return;
  offerManualPlaybackRecovery(
    Object.assign(new Error('Playback source is not ready'), { code: 'SOURCE_NOT_READY' }),
    snapshot,
    // Every caller is a Play the listener just asked for.
    { playWhenReady: true }
  );
}

async function togglePlayPause(forcePlay = false, { attempt = null } = {}) {
  forcePlay = forcePlay === true;
  if (!currentBook || !chunkPlayer) return;
  const token = recoveryToken;
  const selectedBook = currentBook;
  const selectedOpenToken = openBookToken;
  const selectedPlayer = chunkPlayer;
  const stillSelected = () => currentBook === selectedBook && openBookToken === selectedOpenToken && chunkPlayer === selectedPlayer;
  try {
    if (willResumeChapter() || chunkPlayer.willResumeAfterSeek || chunkPlayer.isAwaitingChapterAdvance) {
      if (!forcePlay) pausePlaybackForUser();
      return;
    }
    if (forcePlay || !chunkPlayer.isPlaying) {
      if (!attempt || activePlaybackAttempt !== attempt) attempt = beginPlaybackAttempt(currentBook.id, 'play');
      attempt.openToken = openBookToken;
      if (chapterLoadIntent) {
        try { chunkPlayer.pause?.(); } catch {}
        updatePlaybackUI(false);
        return;
      }
      playbackPausedByUser = false;
      recordPlaybackEvent({ type: 'play-intent', chapterIndex: currentChapter });
      // The player view can commit a newly selected title while metadata and
      // local-source checks are still pending. Until the media engine has been
      // retargeted, its persistent audio element still belongs to the outgoing
      // book. Never let a tap (or lock-screen command) resume that stale source.
      if (!playbackEngineOwnsReadySource()) {
        try { chunkPlayer.pause?.(); } catch {}
        const reason = playbackEngineOwnsSelectedBook() ? 'source-not-ready' : 'book-switch';
        recordPlaybackEvent({
          type: 'stale-play-blocked',
          reason,
          chapterIndex: currentChapter,
          sourceKind: chunkPlayer.backend || playbackBackend || 'unknown'
        });
        updatePlaybackUI(false);
        if (reason === 'book-switch') {
          setPlaybackReliabilityState('active', 'Loading selected book');
          return;
        }
        recoverIdleUnreadyPlayback();
        return;
      }
      // Nothing may be awaited between here and play(): iOS revokes the user
      // activation from the tap at the first await.
      attempt.mediaReady = true;
      applySmartRewindForResume();
      await chunkPlayer.play();
      if (!stillSelected() || token.cancelled || playbackPausedByUser || selectedBook.importing) return;
      setResumePromptVisible(false);
      updatePlaybackUI(true);
    } else {
      pausePlaybackForUser();
    }
    checkpointPlayback();
    scheduleServerPositionSave();
  } catch (err) {
    if (!stillSelected() || err?.cancelled || token.cancelled || playbackPausedByUser) return;
    updatePlaybackUI(false);
    if (err?.code === 'SOURCE_NOT_READY') {
      recoverIdleUnreadyPlayback();
      return;
    }
    if (needsReliablePlayback() && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
      console.error('Playback error:', err);
      setResumePromptVisible(true);
    } else {
      handleChunkError(err);
    }
  }
}


function willResumeChapter() {
  return chapterLoadIntent?.book === currentBook && chapterLoadIntent?.resumeRevision === resumePauseRevision;
}

function playbackIntended() {
  return Boolean(willResumeChapter() || chunkPlayer?.isPlaying ||
    chunkPlayer?.willResumeAfterSeek || chunkPlayer?.isAwaitingChapterAdvance);
}

function updatePlaybackUI(forcePlaying = null) {
  const isPlaying = forcePlaying ?? (playbackIntended() ||
    Boolean(chunkPlayer?.supportsNativeMediaSession && audioPlayer && !audioPlayer.paused));
  syncPlaybackControls(isPlaying);
  if (isPlaying && chunkPlayer?.isPlaying) dismissSleepRecovery();
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
}

function setCurrentBookFinished(finished) {
  playbackSession.setFinished(finished);
}



function checkpointUpdatedAtMs(position) {
  if (!position) return 0;
  if (typeof position.updatedAt === 'number') return position.updatedAt;
  if (typeof position.updatedAtMs === 'number') return position.updatedAtMs;
  const parsed = Date.parse(position.updatedAt || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeServerPosition(position) {
  if (!position) return null;
  return {
    ...position,
    updatedAt: checkpointUpdatedAtMs(position),
    chunkIndex: Number.isInteger(position.chunkIndex) ? position.chunkIndex : undefined,
    chunkTime: Number.isFinite(Number(position.chunkTime)) ? Number(position.chunkTime) : 0
  };
}

function chooseFreshestPosition(localPosition, serverPosition) {
  if (!localPosition) return serverPosition;
  if (!serverPosition) return localPosition;
  return checkpointUpdatedAtMs(localPosition) >= checkpointUpdatedAtMs(serverPosition) ? localPosition : serverPosition;
}

function buildPlaybackCheckpoint(options = {}) {
  if (currentBook?.importing) return null;
  const checkpoint = playbackSession.buildCheckpoint({
    ...options,
    playbackRate: getCurrentPlaybackSpeed()
  });
  if (!checkpoint || !currentBook?.chapterStructureKey) return checkpoint;
  // The remap id travels with every checkpoint and queued write, so the open
  // path and the position route can tell text that a remap has since moved.
  return {
    ...checkpoint,
    chapterStructureKey: currentBook.chapterStructureKey,
    ...(currentBook.textRemapId ? { textRemapId: currentBook.textRemapId } : {})
  };
}

function checkpointPlayback(options = {}) {
  const now = Date.now();
  if (options.throttle && now - lastCheckpointSaveAt < CHECKPOINT_SAVE_MIN_INTERVAL_MS) return;
  const checkpoint = buildPlaybackCheckpoint(options);
  if (!checkpoint) return;
  // Checkpoints are partitioned by account: another account's local progress
  // must never win chooseFreshestPosition and be force-saved as this one's.
  if (writePlaybackCheckpoint(getOfflineStorageScopeId(), checkpoint)) {
    lastCheckpointSaveAt = now;
  } else {
    console.warn('Failed to checkpoint playback');
  }
}

function getLocalPlaybackCheckpoint(bookId) {
  try {
    const parsed = readPlaybackCheckpoint(getOfflineStorageScopeId(), bookId, {
      claimLegacy: canClaimLegacyOfflineStorage()
    });
    if (!parsed) return null;
    if (!Number.isInteger(parsed.chapterIndex) || parsed.chapterIndex < 0) return null;
    if (Number.isInteger(parsed.chunk) && !Number.isInteger(parsed.chunkIndex)) parsed.chunkIndex = parsed.chunk;
    if (!Number.isFinite(parsed.chunkTime)) parsed.chunkTime = 0;
    if (typeof parsed.updatedAt === 'number' && Date.now() - parsed.updatedAt > 1000 * 60 * 60 * 24 * 30) return null;
    return parsed;
  } catch {
    return null;
  }
}

function scheduleServerPositionSave(delay = 800) {
  clearTimeout(pendingServerPositionTimer);
  pendingServerPositionTimer = setTimeout(() => savePosition(), delay);
}

function updateMediaSessionMetadata() {
  if (!('mediaSession' in navigator) || !('MediaMetadata' in window) || !currentBook) return;
  const chapter = chapters[currentChapter];
  // Lock screen order follows Apple Books and Audible: the book is the title,
  // the line under it is "chapter · author".
  const chapterName = chapter ? displayChapterTitle(chapter, currentChapter) : '';
  navigator.mediaSession.metadata = new MediaMetadata({
    title: currentBook.title || 'Xandrio',
    artist: [chapterName, currentBook.author].filter(Boolean).join(' · ') || 'Unknown Author',
    album: currentBook.author || currentBook.title || 'Xandrio',
    artwork: libraryCoverSrc(currentBook)
      ? [{ src: libraryCoverSrc(currentBook), sizes: '512x512', type: 'image/jpeg' }]
      : []
  });
}

function updateMediaSessionPosition(data = null) {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState || !chunkPlayer) return;
  const duration = data?.totalTime || chunkPlayer.getTotalTime?.() || 0;
  const position = data?.currentTime || chunkPlayer.getCurrentTime?.() || 0;
  if (duration > 0) {
    try {
      navigator.mediaSession.setPositionState({ duration, playbackRate: getCurrentPlaybackSpeed(), position: Math.min(position, duration) });
    } catch {}
  }
}

function isNativeSingleFileReady() {
  return Boolean(
    audioPlayer &&
    audioPlayer.src &&
    chunkPlayer?.supportsNativeMediaSession &&
    playbackEngineOwnsReadySource()
  );
}

async function resumeNativeSingleFileFromMediaSession() {
  if (!isNativeSingleFileReady()) return false;
  playbackPausedByUser = false;
  const token = recoveryToken;
  try {
    // Same activation contract as togglePlayPause: the lock screen and Control
    // Center grant activation for exactly one synchronous play() call.
    applySmartRewindForResume();
    await chunkPlayer.play();
    if (token.cancelled || playbackPausedByUser) return true;
    setResumePromptVisible(false);
    updatePlaybackUI(true);
    checkpointPlayback();
    scheduleServerPositionSave();
    return true;
  } catch (err) {
    if (token.cancelled || playbackPausedByUser) return true;
    chunkPlayer.pause();
    updatePlaybackUI(false);
    console.warn('Lock-screen native resume failed:', err);
    // A resume that never reached playing is exactly the failure the recovery
    // machinery exists for — most often a source the phone would not load
    // while it was locked. Reporting it beats leaving the lock screen dead
    // until the listener happens to open the app.
    handleChunkError(err);
    return true;
  }
}

const pauseKeepAwake = createPauseKeepAwake({
  onChange: reason => recordPlaybackEvent({ type: 'pause-keep-awake', reason })
});

function pausePlaybackForUser({ keepAwake = true } = {}) {
  recordPlaybackEvent({ type: 'pause-intent', chapterIndex: currentChapter });
  const wasPlaying = Boolean(chunkPlayer?.isPlaying);
  activePlaybackAttempt = null;
  const keepSelection = willResumeChapter();
  resumePauseRevision++;
  playbackPausedByUser = true;
  if (!keepSelection) {
    loadChapterToken++;
    cancelPlaybackRecovery({ preserveReadySource: true });
  }
  deferredSmartRewind = null;
  if (!currentBook?.importing) recordSmartRewindPause();
  chunkPlayer?.pause();
  setPlaybackBuffering(false);
  setResumePromptVisible(false);
  hideAudioLoading();
  setPlaybackReliabilityState('active', 'Paused');
  // Before updatePlaybackUI: that publishes "paused" over the silent audio.
  if (keepAwake && wasPlaying && isIOSLike() && isPauseKeepAwakeEnabled()) pauseKeepAwake.start();
  else if (!keepAwake) pauseKeepAwake.stop();
  updatePlaybackUI(false);
  checkpointPlayback();
  scheduleServerPositionSave();
}

const trackJumps = createTrackJumpMemory();
// Previous restarts a chapter that is further in than this, as media apps do.
const PREVIOUS_RESTARTS_AFTER_SECONDS = 5;
// A move shorter than this inside a chapter did not lose the listener's place.
const JUMP_MIN_SECONDS = 15;
// Dragging the scrubber less than this is fine adjustment, not a jump.
const LONG_SCRUB_SECONDS = 60;

// Every deliberate jump goes through here (Previous and Next, a chapter pick,
// a bookmark, a long scrub), so each one has the same way back: an offer to
// return now, and the Places list later. Skips, automatic chapter advance and
// Smart Rewind are ordinary listening and do not. `remote` is a press on the
// lock screen or headphones, which is easy to make by accident.
async function jumpFromHere(move, { direction = 0, remote = false } = {}) {
  if (!currentBook || !chunkPlayer) return move();
  const book = currentBook;
  const chapterIndex = currentChapter;
  const seconds = selectedChapterTime();
  // Before the move: Previous may undo this Next while its chapter loads.
  const jump = trackJumps.remember({ bookId: book.id, chapterIndex, seconds, direction, remote });
  let moved = false;
  try {
    const result = await move();
    moved = currentBook === book && (currentChapter !== chapterIndex ||
      Math.abs(selectedChapterTime() - seconds) >= JUMP_MIN_SECONDS);
    return result;
  } finally {
    if (moved) {
      // The start of a chapter is one tap away in the chapter list.
      if (jump.seconds >= JUMP_MIN_SECONDS) {
        recordPlace(getOfflineStorageScopeId(), book, { reason: 'jump', chapterIndex: jump.chapterIndex, seconds: jump.seconds });
      }
      if (document.visibilityState === 'visible') offerTrackJumpReturn();
    } else trackJumps.forget(jump);
  }
}

function jumpToChapter(index, options) {
  return jumpFromHere(() => selectChapter(index, options));
}

function scrubTo(target, move, options) {
  const long = target && (target.chapterIndex !== currentChapter ||
    Math.abs(target.chapterTime - selectedChapterTime()) >= LONG_SCRUB_SECONDS);
  return long ? jumpFromHere(move, options) : move();
}

function scrubWithinChapter(seconds, options) {
  if (currentBook?.importing) return seekWithinChapter(seconds);
  return scrubTo({ chapterIndex: currentChapter, chapterTime: seconds }, () => seekWithinChapter(seconds), options);
}

// Previous and Next, the same everywhere: Previous takes back one Next, else
// restarts a chapter that is under way, else goes to the chapter before.
async function changeTrack(direction, { remote = false } = {}) {
  if (!currentBook || !chunkPlayer) return;
  if (currentBook.importing) return;
  const undo = direction < 0 && !chapterLoadIntent ? trackJumps.undoNext(currentBook.id) : null;
  if (undo) {
    trackJumps.clear();
    await seekToBookPosition({ chapterIndex: undo.chapterIndex, chapterTime: undo.seconds });
    return;
  }
  const restart = direction < 0 && !chapterLoadIntent && selectedChapterTime() > PREVIOUS_RESTARTS_AFTER_SECONDS;
  const start = chapterStartIndex(chapters, currentChapter);
  if (direction < 0 && !chapterLoadIntent && start !== currentChapter && chapterHasNarration(chapters[start], start)) {
    return jumpFromHere(() => selectChapter(start), { direction, remote });
  }
  await jumpFromHere(() => (restart ? seekWithinChapter(0) : changeChapter(direction)), { direction, remote });
}

function offerTrackJumpReturn() {
  const jump = currentBook ? trackJumps.takeOffer(currentBook.id) : null;
  if (!jump) return;
  const book = currentBook;
  showToast(jump.remote
    ? 'Your place moved from the lock screen or headphones.'
    : `Moved from ${placeLabel(jump.chapterIndex, jump.seconds)}`, '', {
    key: 'track-jump-return',
    actionLabel: 'Go back',
    duration: 10000,
    onAction: () => {
      if (currentBook === book) void seekToBookPosition({ chapterIndex: jump.chapterIndex, chapterTime: jump.seconds });
    }
  });
}

// ---- After the sleep timer ----
// Where the timer stopped the open book, until it plays again.
let sleepStop = null;

function chapterEndPlace(chapterIndex) {
  return { chapterIndex, seconds: estimateChapterPlaybackDuration(chapters[chapterIndex], chapterIndex) };
}

// The timer is about to pause playback. `stop` is given when a chapter ended;
// a timer that runs out while nothing plays stopped nothing.
function noteSleepStop(stop = null) {
  if (!currentBook || !chunkPlayer || (!stop && !playbackIntended())) return;
  const place = stop || { chapterIndex: currentChapter, seconds: selectedChapterTime() };
  const scope = getOfflineStorageScopeId();
  recordPlace(scope, currentBook, { reason: 'sleep', ...place });
  saveSleepStop(scope, currentBook, place);
  refreshSleepRecovery();
}

function refreshSleepRecovery() {
  sleepStop = currentBook ? readSleepStop(getOfflineStorageScopeId(), currentBook) : null;
  setSleepRecovery(sleepStop);
}

function dismissSleepRecovery() {
  if (!sleepStop) return;
  sleepStop = null;
  clearSleepStop(getOfflineStorageScopeId());
  setSleepRecovery(null);
}

// Resume at the stop, or `back` seconds of listening before it.
async function resumeAfterSleep(back) {
  const stop = sleepStop;
  if (!stop || !currentBook || !chunkPlayer) return;
  if (back > 0) {
    const book = currentBook;
    const pauseRevision = resumePauseRevision;
    grantPlaybackGesture();
    // The listener chose the distance; Smart Rewind must not add to it.
    smartRewind.clear();
    await seekToBookPosition(placeBefore(chapters.map(estimateChapterPlaybackDuration), stop, back));
    if (currentBook !== book || pauseRevision !== resumePauseRevision) return;
  }
  await togglePlayPause(true);
}

// A book left some time ago is resumed at its saved position. That position is
// also kept as a place, for when it turns out to be wrong.
const EARLIER_SESSION_MS = 30 * 60 * 1000;
function noteEarlierStop(position) {
  const at = checkpointUpdatedAtMs(position);
  const seconds = checkpointSeconds(position);
  if (!at || position.finished || seconds < JUMP_MIN_SECONDS || Date.now() - at < EARLIER_SESSION_MS) return;
  recordPlace(getOfflineStorageScopeId(), currentBook, { reason: 'stopped', chapterIndex: position.chapterIndex, seconds, at });
}

// iOS states a fixed distance on its skip buttons and sends it along; the
// listener's own setting applies where the platform names none.
function remoteSkipSeconds(details) {
  const offset = Number(details?.seekOffset);
  return offset > 0 ? offset : getSkipInterval();
}

function setupMediaSessionHandlers() {
  // Narration is ordinary media playback: it ignores the silent switch and is
  // not mixed under another app.
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  if (!('mediaSession' in navigator)) return;
  const handlers = {
    play: async () => {
      if (await resumeNativeSingleFileFromMediaSession()) return;
      if (chunkPlayer) await togglePlayPause(true);
    },
    pause: async () => {
      if (!chunkPlayer) return;
      pausePlaybackForUser();
    },
    seekbackward: details => skip(-remoteSkipSeconds(details)),
    seekforward: details => skip(remoteSkipSeconds(details)),
    previoustrack: () => changeTrack(-1, { remote: true }),
    nexttrack: () => changeTrack(1, { remote: true }),
    seekto: async (details) => {
      if (!chunkPlayer || typeof details.seekTime !== 'number') return;
      await scrubWithinChapter(details.seekTime, { remote: true });
    }
  };
  Object.entries(handlers).forEach(([action, handler]) => {
    try {
      navigator.mediaSession.setActionHandler(action, details => {
        recordPlaybackEvent({ type: 'remote-action', reason: action });
        return handler(details);
      });
    } catch {}
  });
  updatePlaybackUI();
}

function setupLifecycleHandlers() {
  // Installed app only: it runs as one instance, so a live heartbeat from a
  // second browser tab cannot be mistaken for a crashed session.
  const standalone = navigator.standalone === true || Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches);
  if (standalone) {
    startPageExitMonitor({
      isPlaying: () => Boolean(chunkPlayer?.isPlaying),
      offlineWork: offlineWorkInProgress,
      report: exitType => sendPlaybackHealthReport({
        v: 1,
        platform: platformClass(navigator.userAgent, navigator.maxTouchPoints),
        standalone: true,
        backend: 'unknown',
        errors: { [exitType]: 1 }
      }, { apiBase: API_BASE })
    });
  }
  document.addEventListener('visibilitychange', () => {
    recordPlaybackEvent({
      type: 'visibilitychange',
      visibility: document.visibilityState,
      online: navigator.onLine
    });
    checkpointPlayback();
    if (document.visibilityState === 'hidden') playbackHealth.flush();
    if (document.visibilityState === 'hidden' && !beaconSavePosition()) savePosition();
    if (document.visibilityState === 'visible') {
      void prioritizeForegroundBook();
      offerTrackJumpReturn();
    }
    updatePlaybackUI();
  });
  window.addEventListener('pagehide', () => {
    recordPlaybackEvent({ type: 'pagehide', online: navigator.onLine });
    playbackHealth.flush();
    checkpointPlayback();
    if (!beaconSavePosition()) savePosition();
  });
  window.addEventListener('pageshow', () => {
    recordPlaybackEvent({ type: 'pageshow', online: navigator.onLine });
    void prioritizeForegroundBook();
    updatePlaybackUI();
    updateMediaSessionMetadata();
    updateMediaSessionPosition();
  });
}

// All transport controls commit only a successful seek. A cancelled drag
// or skip must never save the next request's provisional position.
async function seekWithinChapter(seconds, { force = false } = {}) {
  const player = chunkPlayer;
  if (!player || !Number.isFinite(seconds) || chapterLoadIntent ||
      !playbackEngineOwnsSelectedBook() || player.chapterIndex !== currentChapter) return false;
  const book = currentBook;
  const chapter = currentChapter;
  invalidatePlaybackRecoveryForUserSeek();
  const before = player.getCurrentTime();
  try {
    await player.seek(seconds);
  } catch (error) {
    // The continuous player already reported relocation failures via onError.
    if (!error?.cancelled && !error?.recoverable) handleChunkError(error);
    return false;
  }
  if (player !== chunkPlayer || book !== currentBook || chapter !== currentChapter ||
      !playbackEngineOwnsReadySource()) return false;
  checkpointPlayback({ force });
  savePosition({ allowBackward: seconds < before, force });
  updateMediaSessionPosition();
  return true;
}

function skip(seconds) {
  if (chunkPlayer) return seekWithinChapter(chunkPlayer.getCurrentTime() + seconds);
}

function changeChapter(direction) {
  // Next/previous (buttons, keys and lock-screen track controls) step over
  // sections without narration.
  // Rapid taps can arrive before the outgoing position save completes.
  const from = chapterLoadIntent && chapterLoadIntent.book === currentBook
    ? chapterLoadIntent.chapterIndex
    : currentChapter;
  const start = chapterStartIndex(chapters, from);
  let newChapter = adjacentPlayableChapter(direction < 0 ? start : from, direction < 0 ? -1 : 1);
  if (direction > 0) {
    while (newChapter !== null && chapterStartIndex(chapters, newChapter) === start) {
      newChapter = adjacentPlayableChapter(newChapter, 1);
    }
  } else if (newChapter !== null) {
    newChapter = playableChapterAt(chapterStartIndex(chapters, newChapter), 1);
  }
  if (newChapter === null) return Promise.resolve(null);
  return selectChapter(newChapter).catch(error => console.error('Chapter change failed:', error));
}

// A chapter sleep timer stopped playback at the end of the current chapter,
// whatever the source. The next chapter with narration is where Play resumes;
// replaying the finished chapter is not. The engine still holds the finished
// chapter, so Play loads the selected one instead of resuming that source.
async function settleSleepTimerChapterStop(owner, stillOwnsCompletion) {
  // Expiry deliberately invalidates pending playback work. Subsequent
  // completion work belongs to that paused session until the user acts.
  owner.loadToken = loadChapterToken;
  const nextChapter = adjacentPlayableChapter(currentChapter, 1);
  if (nextChapter !== null) {
    currentChapter = nextChapter;
    playbackSession.setBook(currentBook, {
      chapterIndex: nextChapter,
      finished: false
    });
    if (chapterSelect) chapterSelect.value = String(chapterStartIndex(chapters, nextChapter));
    syncPlaybackProgressScope();
    updateChapterTrigger();
    renderChapterList();
    syncMiniPlayerInfo();
    updateMediaSessionMetadata();
    updateMediaSessionPosition();
    updateBookProgress();
    checkpointPlayback({ force: true });
    scheduleServerPositionSave(0);
  } else {
    setCurrentBookFinished(true);
    checkpointPlayback({ force: true, finished: true });
    await savePosition({ force: true, finished: true });
    if (!stillOwnsCompletion()) return;
    updateBookProgress();
  }
  updatePlaybackUI(false);
}

let audioEndOwner = null;
async function handleAudioEnd(detail = {}) {
  if (!currentBook || !chunkPlayer) return;
  const owner = { book: currentBook, chapter: currentChapter, openToken: openBookToken, loadToken: loadChapterToken };
  if (audioEndOwner && audioEndOwner.book === owner.book
      && audioEndOwner.chapter === owner.chapter && audioEndOwner.openToken === owner.openToken
      && audioEndOwner.loadToken === owner.loadToken) return;
  audioEndOwner = owner;
  const stillOwnsCompletion = () => currentBook === owner.book && currentChapter === owner.chapter
    && openBookToken === owner.openToken && loadChapterToken === owner.loadToken;
  try {
    checkpointPlayback();
    if (detail.reason === 'continuous-limit') {
      recordPlaybackEvent({
        type: 'sleep-timer-stop',
        reason: 'server-end-chapter-limit',
        chapterIndex: currentChapter,
        streamTime: audioPlayer?.currentTime
      });
      expireSleepTimer('chapter', chapterEndPlace(currentChapter));
      await settleSleepTimerChapterStop(owner, stillOwnsCompletion);
      return;
    }
    // Auto-advance skips sections without narration; null means the book
    // has no audio left after this chapter.
    const nextPlayableChapter = adjacentPlayableChapter(owner.chapter, 1);
    if (isSleepTimerChapterTarget(currentBook?.id, currentChapter)) {
      expireSleepTimer('chapter', chapterEndPlace(currentChapter));
      await settleSleepTimerChapterStop(owner, stillOwnsCompletion);
      return;
    }
    // Continuous online playback advances chapters inside one native resource;
    // `ended` is the end of the remaining book, never a chapter handoff.
    if (chunkPlayer?.isContinuous && nextPlayableChapter !== null) return;
    // Auto-advance to next chapter
    if (nextPlayableChapter !== null) {
      if (chunkPlayer?.supportsNativeMediaSession && audioPlayer) {
        try {
          const loaded = await loadChapter(nextPlayableChapter, { commitImmediately: true, autoplay: true });
          if (loaded?.loaded !== true) return;
        } catch (err) {
          if (currentBook !== owner.book || openBookToken !== owner.openToken) return;
          console.error('Native auto-advance failed:', err);
          updatePlaybackUI(false);
        }
      } else {
        const loaded = await loadChapter(nextPlayableChapter, { commitImmediately: true });
        if (loaded?.loaded !== true) {
          updatePlaybackUI(false);
          return;
        }
        try {
          await chunkPlayer.play();
          updatePlaybackUI(true);
        } catch (err) {
          console.error('Auto-advance play failed:', err);
          updatePlaybackUI(false);
        }
      }
    } else {
      setCurrentBookFinished(true);
      updatePlaybackUI(false);
      checkpointPlayback({ force: true, finished: true });
      await savePosition({ force: true, finished: true });
      if (!stillOwnsCompletion()) return;
      updateBookProgress();
      try {
        const result = await advanceListeningQueue(owner.book.id);
        if (!stillOwnsCompletion()) return;
        if (result.nextBookId) {
          const opened = await openBook(result.nextBookId);
          if (opened && currentBook?.id === result.nextBookId) await togglePlayPause(true);
        } else {
          await loadListeningQueue();
        }
      } catch (error) {
        console.warn('Up Next could not continue:', error);
      }
      return;
    }
    if (currentBook !== owner.book || openBookToken !== owner.openToken) return;
    checkpointPlayback();
    savePosition({ force: currentBookFinished, finished: currentBookFinished });
    updateBookProgress();
  } finally {
    if (audioEndOwner === owner) audioEndOwner = null;
  }
}

// Position Saving
function positionPayload(options = {}) {
  const checkpoint = buildPlaybackCheckpoint(options);
  if (!checkpoint) return null;
  return {
    ...checkpoint,
    characterOffset: playbackCharacterOffset(checkpoint),
    positionApproximate: true,
    userId: getCurrentUserId(),
    deviceId: getCurrentDeviceId(),
    allowBackward: Boolean(options.allowBackward)
  };
}

function playbackCharacterOffset(checkpoint = buildPlaybackCheckpoint()) {
  const chapter = chapters[currentChapter];
  const chapterTextLength = Number.isFinite(chapter?.normalizedTextLength)
    ? chapter.normalizedTextLength
    : String(chapter?.text || '').normalize('NFKC').replace(/\s+/gu, ' ').trim().length;
  if (!chapterTextLength || !checkpoint) return undefined;
  const textLengths = chunkPlayer?.manifest?.chunks?.map(chunk => Number(chunk.textLength) || 0) || [];
  if (textLengths.length && Number.isInteger(checkpoint.chunkIndex)) {
    const index = Math.max(0, Math.min(textLengths.length - 1, checkpoint.chunkIndex));
    const before = textLengths.slice(0, index).reduce((sum, value) => sum + value, 0);
    const duration = Math.max(0, Number(checkpoint.chunkDuration) || 0);
    const chunkTime = Number(checkpoint.chunkTime);
    if (duration && textLengths[index] && Number.isFinite(chunkTime)) {
      const ratio = Math.max(0, Math.min(1, chunkTime / duration));
      return Math.min(chapterTextLength, Math.round(before + textLengths[index] * ratio));
    }
  }
  const duration = Math.max(0, Number(chunkPlayer?.getTotalTime?.()) || 0);
  const timestamp = Number(checkpoint.timestamp);
  if (!duration || !Number.isFinite(timestamp)) return undefined;
  const ratio = Math.max(0, Math.min(1, timestamp / duration));
  return Math.round(chapterTextLength * ratio);
}

async function savePosition(options = {}) {
  if (!currentBook || !chunkPlayer) return;
  checkpointPlayback();
  const payload = positionPayload(options);
  if (!payload) return;
  const positionScope = getOfflineStorageScopeId();
  lastServerPositionSaveAt = Date.now();

  try {
    await apiSend('POST', '/api/position', payload);
  } catch (err) {
    console.error('Failed to save position:', err);
    queuePendingPosition(payload, positionScope);
  }
}

function beaconSavePosition(options = {}) {
  if (!navigator.sendBeacon) return false;
  checkpointPlayback();
  const payload = positionPayload(options);
  if (!payload) return false;
  try {
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    return navigator.sendBeacon(`${API_BASE}/api/position`, blob);
  } catch {
    return false;
  }
}

// Aggressive local checkpointing; server sync remains throttled.
setInterval(() => {
  if (currentBook && chunkPlayer) checkpointPlayback();
  if (currentBook && document.visibilityState === 'visible') void prioritizeForegroundBook();
  if (currentBook && chunkPlayer && chunkPlayer.isPlaying && Date.now() - lastServerPositionSaveAt > 7000) {
    savePosition();
  }
}, 5000);

// Helper function for screen reader announcements
// Save position before page unload
window.addEventListener('beforeunload', () => {
  recordPlaybackEvent({ type: 'beforeunload', online: navigator.onLine });
  checkpointPlayback();
  if (!beaconSavePosition()) savePosition();
  clearPlaybackRecoveryTimers();
  if (rollingOfflineTimer !== null) window.clearTimeout?.(rollingOfflineTimer);
  playbackSession.dispose();
});



// Start-over modal
function openStartOverModal() {
  if (!startOverModal || !currentBook) return;
  startOverModalController?.open();
  setTimeout(() => startOverConfirmBtn?.focus(), 100);
}

function closeStartOverModal() {
  startOverModalController?.dismiss();
}

async function confirmStartOver() {
  if (!currentBook) return;
  closeStartOverModal();
  if (chunkPlayer?.isPlaying) {
    chunkPlayer.pause();
    updatePlaybackUI(false);
  }
  setCurrentBookFinished(false);
  const preferredStart = findPreferredStartChapterIndex(chapters);
  const startChapter = playableChapterAt(preferredStart, 1) ?? preferredStart;
  const loaded = await loadChapter(startChapter, { commitImmediately: true, direction: 1 });
  if (loaded?.loaded !== true) return;
  if (chunkPlayer) await chunkPlayer.seek(0);
  checkpointPlayback({ force: true, finished: false });
  await savePosition({ allowBackward: true, force: true, finished: false });
  updateBookProgress();
  updatePlaybackUI(false);
  showToast('Book reset to the beginning');
  loadLibrary();
}

// Shortcut help overlay (opened by '?' — see initKeys wiring below)
function openShortcutOverlay() {
  if (!shortcutOverlay) return;
  shortcutOverlayController?.open();
}

function closeShortcutOverlay() {
  shortcutOverlayController?.dismiss();
}
