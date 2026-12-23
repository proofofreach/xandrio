/**
 * Native-audio engine used for continuous online and downloaded playback.
 * It implements the same playback adapter contract used by ChunkPlayer.
 */

// A media element that neither fires `canplay`/`loadedmetadata` nor `error`
// (backgrounded iOS tab, silently stalled response) would otherwise leave
// loadChapter() pending forever with the loading overlay stuck up.
//
// This is the client-side media-load abandonment deadline. The server's HLS
// readiness timeout is derived from it (see lib/hls-audio-stream.js) so that a
// still-connected client never has its in-flight encoder killed underneath it.
export const CLIENT_LOAD_DEADLINE_MS = 30000;
const LOAD_TIMEOUT_MS = CLIENT_LOAD_DEADLINE_MS;

// How many canonical request tuples keep a remembered session id. Small: a
// listener only ever revisits the current chapter's handful of offsets.
const MAX_REMEMBERED_ATTEMPTS = 16;

// Mid-playback death is silent. A media element only raises `error` when the
// *load* fails; once playing, a transport that stops delivering data leaves
// iOS sitting in `waiting` with no further events, forever. That is how a
// listener whose HLS session had been idle-evicted spent 34 minutes in silence
// while the app kept polling as if nothing were wrong — the player never
// learned the stream was dead, so none of the recovery machinery ran.
//
// Liveness is "the playhead advanced, or the buffer grew". Either one means
// the transport is alive: a player parked at the live edge of a still-growing
// playlist buffers without advancing, and a player draining a full buffer
// advances without downloading. Only when *both* freeze has playback stopped.
const STALL_PROBE_INTERVAL_MS = 2000;
// A runway answer requested before the load that uses it (primeRunway). It is
// asked for at the fastest selectable speed, so "ready" holds at any speed.
const PRIMED_RUNWAY_MAX_AGE_MS = 10000;
const PRIMED_RUNWAY_PLAYBACK_RATE = 3;
const WARM_START_KEEP_MS = 2 * 60 * 1000;
// Comfortably longer than any legitimate rebuffer, because the recovery this
// arms is a reload. The server-side runway gate (lib/routes/playback-routes.js)
// means a stream is only opened once its audio exists, so a freeze this long is
// a broken transport rather than narration that has not been generated yet.
const STALL_TIMEOUT_MS = 20000;
// The most frozen time one probe may count. A suspended page (locked phone, an
// interruption) runs no timers but its clock moves on, so the first probe after
// waking would otherwise read the whole suspension as a stall and reload a
// source that has not had a moment to continue.
const STALL_PROBE_MAX_CREDIT_INTERVALS = 5;
// Below this, a difference is measurement noise rather than progress.
const PROGRESS_EPSILON_SECONDS = 0.05;
// A continuous stream's position is derived from the media element's
// currentTime. If that time jumps backwards by more than this without a seek
// or a new source — a media pipeline reset after a transport failure — the
// element has lost the listener's place. Measured against the high-water mark
// so the saved position and the recovery snapshot keep the real one.
const STREAM_TIME_REGRESSION_SECONDS = 2;

// Chapter-mapping timeline refresh, and how many ticks it skips while the
// document is hidden (2s visible, 10s backgrounded).
const TIMELINE_POLL_INTERVAL_MS = 2000;
const TIMELINE_HIDDEN_POLL_RATIO = 5;

// How long before the end of a finite chapter the next one is pulled into
// memory.
//
// A per-chapter source (a download, or the streamed chapter fallback) has to
// replace the media element's src at every chapter boundary. Doing that *after*
// `ended` is what broke lock-screen listening: once playback stops on a locked
// phone, iOS suspends the page and its service worker, so the new source never
// loads. The element then sits with a src and no data, autoplay never fires,
// and the lock-screen play button calls play() on an element that cannot fetch
// anything — silence until the app is foregrounded again.
//
// While the current chapter is still playing the page is alive and allowed to
// use the network, so the next chapter is fetched then and handed to the
// element as an object URL, which needs neither network nor service worker at
// the boundary. The lead has to cover a whole chapter download on a slow
// connection. If `ended` still beats the fetch, the in-flight next chapter is
// kept and swapped in when the blob is ready — aborting it left lock-screen
// listening with no source. An explicit load or dispose still cancels it.
const CHAPTER_PREWARM_LEAD_SECONDS = 45;
// The lead when a downloaded session's next chapter is not on this device. The
// server may still have to narrate it, and the whole file then crosses the
// network, so this one starts minutes ahead rather than seconds.
const NETWORK_PREWARM_LEAD_SECONDS = 300;
// After `ended`, wait this long for an in-flight next-chapter blob before
// giving up and taking the ordinary ended path.
const CHAPTER_BOUNDARY_PREWARM_TIMEOUT_MS = 30000;
// After a late swap whose play() was NotAllowedError, wait this long for
// native `playing` (autoplay) before reporting a recoverable failure.
const CHAPTER_ADVANCE_PLAY_WATCHDOG_MS = 10000;
// A pause this long is worth fetching the chapter for; a quick pause and play
// is not. iOS freezes the page about 30 seconds after audio stops, so the
// fetch cannot wait much longer.
const HOLD_PAUSED_CHAPTER_DELAY_MS = 1000;
// Less buffered audio than this counts as none: iOS dropped it.
const HELD_CHAPTER_MIN_RUNWAY_SECONDS = 1;
// Runway status polls: 250 ms for the first ~6 s of preparation, then the
// configured interval. Well inside the media rate limit (lib/routes/playback-routes.js).
const RUNWAY_FAST_POLL_INTERVAL_MS = 250;
const RUNWAY_FAST_POLLS = 24;
const { DisposableScope, LifecycleCancelledError, waitForMediaEvents } = globalThis.XandrioLifecycle || {};

// The server reports a chapter with nothing to speak as a typed, terminal
// result. It is not retried; the app moves on to the next narrated chapter.
function unplayableChapterError(chapterIndex, detail = {}) {
  const next = Number(detail?.nextPlayableChapterIndex);
  return Object.assign(new Error('This section has no narration'), {
    name: 'ChapterUnplayableError',
    code: 'CHAPTER_UNSPEAKABLE',
    unplayable: true,
    recoverable: false,
    chapterIndex,
    nextPlayableChapterIndex: detail?.nextPlayableChapterIndex !== null && Number.isInteger(next) ? next : null
  });
}

export class SingleFileChapterPlayer {
  constructor(audio, options = {}) {
    this.audio = audio;
    this.onTimeUpdate = options.onTimeUpdate || null;
    this.onChunkChange = options.onChunkChange || null;
    this.onChapterEnd = options.onChapterEnd || null;
    this.onError = options.onError || null;
    this.onReady = options.onReady || null;
    this.onWaiting = options.onWaiting || null;
    this.onBufferingChange = options.onBufferingChange || null;
    this._buffering = false;
    this._bufferingTime = 0;
    this.onPreparing = options.onPreparing || null;
    this.onPlaybackChange = options.onPlaybackChange || null;
    this.onChapterTransition = options.onChapterTransition || null;
    this.onDiagnosticEvent = options.onDiagnosticEvent || null;
    this.cryptoProvider = options.cryptoProvider || globalThis.crypto || null;
    this.isIOSLike = options.isIOSLike || (() => false);
    this.getEstimatedDuration = options.getEstimatedDuration || (() => 0);
    this.getChapterCount = options.getChapterCount || (() => 0);
    // The app's shared chapter playability rule. Sections without narration
    // are never pre-warmed, advanced into, or mapped as stream positions.
    this.isChapterPlayable = options.isChapterPlayable || (() => true);
    this.getContinuousEndChapter = options.getContinuousEndChapter || (() => null);
    this.resolveServedTier = options.resolveServedTier || null;
    this.resolveOfflineAudioUrl = options.resolveOfflineAudioUrl || null;
    // Resolves the media URL for a chapter that can be fetched ahead of time,
    // or null when the next chapter has no such source. Only sources that are
    // already on the device are worth pre-warming; see _prewarmChapter.
    this.resolveNextChapterUrl = options.resolveNextChapterUrl || null;
    // Prepares a chapter that is not on this device and resolves its network
    // URL, or null. Consulted only after resolveNextChapterUrl found nothing.
    this.prepareNextChapterUrl = options.prepareNextChapterUrl || null;
    this.onChapterAdvance = options.onChapterAdvance || null;
    // Whether a paused stream may download its chapter; see _holdPausedChapter.
    this.shouldHoldPausedChapter = options.shouldHoldPausedChapter || (() => false);
    this.holdPausedChapterDelayMs = Number(options.holdPausedChapterDelayMs) >= 0
      ? Number(options.holdPausedChapterDelayMs)
      : HOLD_PAUSED_CHAPTER_DELAY_MS;
    this.prewarmLeadSeconds = Number(options.prewarmLeadSeconds) > 0
      ? Number(options.prewarmLeadSeconds)
      : CHAPTER_PREWARM_LEAD_SECONDS;
    this.networkPrewarmLeadSeconds = Math.max(
      this.prewarmLeadSeconds,
      Number(options.networkPrewarmLeadSeconds) > 0
        ? Number(options.networkPrewarmLeadSeconds)
        : NETWORK_PREWARM_LEAD_SECONDS
    );
    this.boundaryPrewarmTimeoutMs = Number(options.boundaryPrewarmTimeoutMs) > 0
      ? Number(options.boundaryPrewarmTimeoutMs)
      : CHAPTER_BOUNDARY_PREWARM_TIMEOUT_MS;
    this.chapterAdvancePlayWatchdogMs = Number(options.chapterAdvancePlayWatchdogMs) > 0
      ? Number(options.chapterAdvancePlayWatchdogMs)
      : CHAPTER_ADVANCE_PLAY_WATCHDOG_MS;
    this.fetch = options.fetch || globalThis.fetch?.bind(globalThis) || null;
    this.preferStandardAudio = Boolean(options.preferStandardAudio);
    this.preparePlaybackRunway = options.preparePlaybackRunway !== false;
    this.runwayPollIntervalMs = Number(options.runwayPollIntervalMs) > 0
      ? Number(options.runwayPollIntervalMs)
      : 1000;
    this.loadTimeoutMs = Number(options.loadTimeoutMs) > 0 ? Number(options.loadTimeoutMs) : LOAD_TIMEOUT_MS;
    // Allow slow local synthesis, but bound both silent HTTP requests and a
    // preparation job that keeps answering without ever producing audio.
    this.preparationTimeoutMs = Number(options.preparationTimeoutMs) > 0
      ? Number(options.preparationTimeoutMs) : 120000;
    this.preparationRequestTimeoutMs = Number(options.preparationRequestTimeoutMs) > 0
      ? Number(options.preparationRequestTimeoutMs) : 10000;
    this.timelineRequestTimeoutMs = Number(options.timelineRequestTimeoutMs) > 0
      ? Number(options.timelineRequestTimeoutMs) : 5000;
    this.loadFailureProbeTimeoutMs = Number(options.loadFailureProbeTimeoutMs) > 0
      ? Number(options.loadFailureProbeTimeoutMs) : 2000;
    this.playTimeoutMs = Number(options.playTimeoutMs) > 0 ? Number(options.playTimeoutMs) : 10000;
    this.playProgressTimeoutMs = Number(options.playProgressTimeoutMs) > 0
      ? Number(options.playProgressTimeoutMs)
      : 3000;
    this.stallTimeoutMs = Number(options.stallTimeoutMs) >= 0
      ? Number(options.stallTimeoutMs)
      : STALL_TIMEOUT_MS;
    this.stallProbeIntervalMs = Number(options.stallProbeIntervalMs) > 0
      ? Number(options.stallProbeIntervalMs)
      : STALL_PROBE_INTERVAL_MS;
    this.clock = options.clock || globalThis;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.backend = 'single-file';
    this.activeSource = null;
    this.servedTier = null;
    this.voiceId = null;
    this.supportsChunkPositionRestore = false;
    this.supportsNativeMediaSession = true;
    this.bookId = null;
    this.chapterIndex = null;
    this.startChapterIndex = null;
    this.isContinuous = false;
    // 'progressive' (one MP3 byte stream) or 'hls' (native iOS playlist).
    this.continuousTransport = null;
    this.streamStartOffset = 0;
    this.requestedStartOffset = 0;
    // Chapter time the engine is opening at, until that source commits. While
    // set, the element still holds the previous source (or none), so its time
    // and duration do not describe `chapterIndex`.
    this._pendingChapterTime = null;
    this._relocation = null;
    this.playbackSessionId = null;
    this.playbackOwnerId = this._newPlaybackSessionId();
    this.endChapterIndex = null;
    // Canonical request tuple -> session id. The server keys an HLS session on
    // the tuple *including* this id, so minting a fresh one per attempt made
    // every retry spawn a new ffmpeg encoder. Remembering the id per tuple lets
    // an identical retry join the session already being prepared, while a
    // genuine relocation (different chapter/tier/offset/end) still gets its own.
    // The id stays a per-client random value, so sessions are never shared
    // across accounts.
    this._attemptSessions = new Map();
    this._timelineDurations = new Map();
    this.totalChunks = 1;
    this.currentChunk = 0;
    this._isPlaying = false;
    this._volume = 1;
    this.playbackRate = 1;
    // Incremented on every loadChapter()/dispose(). Async chains capture it
    // on entry and bail after each await if a newer chapter has taken over,
    // so an in-flight load can't fire onReady for a superseded chapter.
    // Mirrors the same guard in ChunkPlayer.
    this._generation = 0;
    // The book/chapter the media element can actually play. `bookId` and
    // `chapterIndex` update when a load starts, but `audio.src` still belongs
    // to the previous chapter until the new source is ready. Play must key
    // off this identity, not the in-flight request.
    this._readySource = null;
    // Tears down the in-flight loadChapter() wait, if any.
    this._loadWait = null;
    this._runwayController = null;
    this._timelineController = null;
    this._loadFailureProbeController = null;
    this._isLoading = false;
    this._eventScope = null;
    this._playWait = null;
    this._playProgressWait = null;
    this._playRevision = 0;
    this._pauseReason = null;
    this._playReason = null;
    // Disposer for the running stall probe, and the last observed liveness
    // sample it compares against.
    this._stallWatchdog = null;
    this._stallMark = null;
    // Furthest stream position reached on the current continuous source, and
    // whether the element has since fallen behind it without a seek. While a
    // regression is active the mark, not the element, is the listener's place.
    this._progressMark = null;
    this._streamTimeRegressed = false;
    this._lastDiagnosticTimeUpdateAt = 0;
    // The next chapter, already downloaded into an object URL, and the chapter
    // index whose fetch is in flight. Both are cleared by any chapter change.
    this._prewarm = null;
    this._prewarmInFlight = null;
    this._prewarmController = null;
    this._prewarmOp = null;
    this._awaitingBoundaryPrewarm = false;
    this._boundaryPrewarmTimeout = null;
    this._chapterAdvancePlayWatchdog = null;
    // A chapter that has no local source, or whose fetch failed. Remembered
    // because `timeupdate` fires several times a second: without it every one
    // of them would re-run the cache lookup for a chapter that is not there.
    this._prewarmDeclined = null;
    // The chapter whose early (network) attempt already ran. It gets one more
    // attempt at the ordinary lead, by when a download may have landed.
    this._prewarmEarlyAttempt = null;
    // The paused stream's chapter in memory, the fetch for it, and whether the
    // element has switched to such a copy; see _holdPausedChapter.
    this._heldChapter = null;
    this._heldChapterController = null;
    this._playsHeldChapter = false;
    // One early runway request, see primeRunway.
    this._primedRunway = null;
    // A stream opened before the listener chose its book, see warmStart.
    this._warm = null;
    // Object URL currently assigned to the media element, so it can be revoked
    // once the element has moved on from it.
    this._activeObjectUrl = null;
    this._boundTimeUpdate = this._handleTimeUpdate.bind(this);
    this._boundEnded = this._handleEnded.bind(this);
    this._boundError = this._handleError.bind(this);
    this._boundNativePlay = this._handleNativePlay.bind(this);
    this._boundNativePause = this._handleNativePause.bind(this);
    this._boundMediaState = this._handleMediaState.bind(this);
  }

  /**
   * @param {string} bookId
   * @param {number} chapterIndex
   * @param {{startOffsetSeconds?: number, servedTier?: string, endChapterIndex?: number}} [options]
   *   The exact canonical tuple to open. Recovery passes an immutable snapshot
   *   here so the transport starts *at* the resume position. Loading at zero and
   *   seeking afterwards relocated the stream, which minted a second server
   *   session for every retry — the churn behind the production incident.
   */
  _invalidateReadySource() {
    this._readySource = null;
    this._relocation = null;
  }

  _commitReadySource() {
    this._pendingChapterTime = null;
    if (!this.bookId || !Number.isInteger(this.chapterIndex)) {
      this._readySource = null;
      return;
    }
    this._readySource = {
      bookId: this.bookId,
      chapterIndex: this.chapterIndex,
      startChapterIndex: Number.isInteger(this.startChapterIndex)
        ? this.startChapterIndex
        : this.chapterIndex,
      endChapterIndex: Number.isInteger(this.endChapterIndex) ? this.endChapterIndex : null,
      continuous: Boolean(this.isContinuous)
    };
  }

  /**
   * True when the media element is ready to play this book/chapter.
   * Continuous sources cover every chapter from the stream start through the
   * optional end chapter; a finite file covers only the committed chapter.
   */
  isPreparingSource() {
    return Boolean(this._isLoading);
  }

  ownsReadySource(bookId, chapterIndex) {
    const ready = this._readySource;
    if (!ready || this._isLoading) return false;
    if (!bookId || String(ready.bookId) !== String(bookId)) return false;
    if (!Number.isInteger(chapterIndex) || chapterIndex < 0) return false;
    if (ready.continuous) {
      if (chapterIndex < ready.startChapterIndex) return false;
      if (Number.isInteger(ready.endChapterIndex) && chapterIndex > ready.endChapterIndex) {
        return false;
      }
      return true;
    }
    return chapterIndex === ready.chapterIndex;
  }

  async loadChapter(bookId, chapterIndex, options = {}) {
    const gen = ++this._generation;
    this._invalidateReadySource();
    this._cancelRunwayPreparation();
    // An explicit load supersedes whatever was pre-warmed for the chapter that
    // would have followed the one being left behind.
    this._releasePrewarm();
    this._releaseHeldChapter();
    this._playsHeldChapter = false;
    this.pause('source-change');
    // Only an explicit automatic chapter handoff may retain native autoplay.
    // Ordinary selections must not inherit it from an abandoned boundary.
    this.audio.autoplay = options.autoplay === true;
    const requestedOffset = Number(options.startOffsetSeconds);
    const startOffsetSeconds = Number.isFinite(requestedOffset) && requestedOffset > 0
      ? requestedOffset
      : 0;
    this.bookId = bookId;
    this.chapterIndex = chapterIndex;
    this.startChapterIndex = chapterIndex;
    this.isContinuous = false;
    // The transport begins at this offset, so chapter time maps back through it
    // and a seek to the same position resolves to the buffered start instead of
    // relocating. Overwritten below if a finite chapter source is used instead.
    this.streamStartOffset = startOffsetSeconds;
    this.requestedStartOffset = startOffsetSeconds;
    this._pendingChapterTime = startOffsetSeconds;
    this.playbackSessionId = null;
    this.endChapterIndex = Number.isInteger(options.endChapterIndex)
      ? this._normalizeEndChapter(options.endChapterIndex, chapterIndex)
      : this._normalizeEndChapter(
        this.getContinuousEndChapter(bookId, chapterIndex),
        chapterIndex
      );
    const warm = this._takeWarm({
      bookId, chapterIndex, startOffsetSeconds, endChapterIndex: this.endChapterIndex, pinned: Boolean(options.servedTier)
    });
    this._timelineDurations.clear();
    this.currentChunk = 0;
    this.totalChunks = 1;
    this._detach();
    this.audio.preload = 'auto';
    this.audio.volume = this._volume;
    this._applyPlaybackRate();
    this._isLoading = true;
    this.onWaiting?.('Loading audio…');
    const encodedBookId = encodeURIComponent(bookId);
    const standardUrl = this._standardChapterUrl(bookId, chapterIndex);
    let tierQuery = '';
    this.servedTier = null;
    this.voiceId = null;
    // A recovery snapshot pins the tier it captured, so a retry cannot drift on
    // to a different one and thereby request a different canonical tuple.
    const pinnedTier = options.servedTier === 'instant' || options.servedTier === 'premium'
      ? options.servedTier
      : null;
    if (pinnedTier) {
      this.servedTier = pinnedTier;
      this.voiceId = options.voiceId || null;
      tierQuery = this._narrationQuery();
    } else if (!this.preferStandardAudio && this.resolveServedTier &&
        (!this.preparePlaybackRunway || !this.fetch)) {
      try {
        const resolution = await this.resolveServedTier(bookId, chapterIndex);
        const tier = typeof resolution === 'string' ? resolution : resolution?.servedTier;
        if (gen !== this._generation) return;
        if (tier === 'instant' || tier === 'premium') {
          this.servedTier = tier;
          this.voiceId = resolution?.voiceId || null;
          tierQuery = this._narrationQuery();
        }
      } catch {
        // The stream can still resolve its own default tier.
      }
    }
    if (!this.preferStandardAudio && this.preparePlaybackRunway && this.fetch) {
      this.onWaiting?.('Preparing uninterrupted audio…');
      try {
        const runway = warm?.answer || await this._waitForPlaybackRunway({
          encodedBookId,
          chapterIndex,
          tierQuery,
          startOffsetSeconds,
          endChapterIndex: this.endChapterIndex,
          generation: gen
        });
        if (
          !pinnedTier
          && (runway?.servedTier === 'instant' || runway?.servedTier === 'premium')
        ) {
          this.servedTier = runway.servedTier;
          this.voiceId = runway.voiceId || this.voiceId;
          tierQuery = this._narrationQuery();
        }
        if (runway?.primedSessionId) {
          this._attemptSessions.set(
            this._attemptKey('hls', chapterIndex, tierQuery, this.endChapterIndex, startOffsetSeconds),
            runway.primedSessionId
          );
        }
      } catch (error) {
        if (gen === this._generation) {
          this._isLoading = false;
          if (!error?.cancelled) this.onError?.(this._stampPendingPosition(error));
        }
        throw error;
      }
      if (gen !== this._generation) {
        throw new LifecycleCancelledError('Chapter runway preparation cancelled');
      }
    }
    this._attach();
    const continuousCandidates = this._continuousCandidates(
      encodedBookId,
      chapterIndex,
      tierQuery,
      startOffsetSeconds
    );
    const sourceCandidates = this.preferStandardAudio
      ? [{ url: standardUrl, continuous: false }]
      : [
          // A warm stream that fails is opened again before giving up on it.
          ...continuousCandidates.flatMap(candidate => (
            warm?.url === candidate.url ? [{ ...candidate, warm: true }, candidate] : [candidate]
          )),
          { url: `${standardUrl}${tierQuery}`, continuous: false }
        ];
    let lastError = null;
    try {
      for (const candidate of sourceCandidates) {
        if (gen !== this._generation) return;
        // A warm stream may have announced itself before anyone listened.
        const alreadyLoaded = candidate.warm && this.audio.readyState >= 1;
        const wait = alreadyLoaded ? { promise: Promise.resolve(), cancel() {} } : waitForMediaEvents(this.audio, {
          resolveEvents: ['loadedmetadata', 'canplay'],
          rejectEvents: ['error'],
          timeoutMs: this.loadTimeoutMs,
          timeoutError: () => {
            const error = this._audioError();
            error.code = 'MEDIA_LOAD_TIMEOUT';
            return error;
          },
          eventError: () => this._audioError(),
          cancelledError: () => new LifecycleCancelledError('Chapter load cancelled')
        });
        this._loadWait = wait;
        if (!candidate.warm) this.audio.src = candidate.url;
        // The element has let go of the pre-warmed blob it may have been
        // playing; holding the object URL any longer only pins its memory.
        this._revokeObjectUrl(this._activeObjectUrl);
        this._emitDiagnostic('source-load', {
          sourceKind: candidate.continuous ? 'continuous' : 'chapter',
          ...(candidate.warm ? { reason: 'warm' } : {})
        });
        try {
          if (!candidate.warm) this.audio.load();
          this._applyPlaybackRate();
          await wait.promise;
          // WebKit and Chromium can reset the effective rate while committing
          // a new media resource, even when the player-level preference did
          // not change during the load.
          this._applyPlaybackRate();
          this.activeSource = candidate.url;
          this.isContinuous = candidate.continuous;
          this.continuousTransport = candidate.continuous ? candidate.transport || 'progressive' : null;
          this.streamStartOffset = candidate.startOffset || 0;
          this.playbackSessionId = candidate.sessionId || null;
          this.backend = candidate.continuous ? 'audio-stream' : 'single-file';
          if (candidate.continuous) this._startTimelinePolling();
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          if (error?.cancelled || gen !== this._generation) throw error;
        } finally {
          if (this._loadWait === wait) this._loadWait = null;
        }
      }
      if (lastError) throw lastError;
      this._commitReadySource();
    } catch (error) {
      if (gen === this._generation && !error?.cancelled) {
        await this._classifyLoadFailure(error, sourceCandidates);
        if (gen !== this._generation) throw error;
        this.onError?.(this._stampPendingPosition(error));
      }
      throw error;
    } finally {
      if (gen === this._generation) this._isLoading = false;
    }
    if (gen !== this._generation) return;
    this.onReady?.();
    this._handleTimeUpdate();
  }

  /**
   * Name the chapter and time a failed load was for. Recovery otherwise reads
   * getCurrentTime() alone and cannot tell which chapter that time belongs to.
   */
  _stampPendingPosition(error) {
    if (!error || typeof error !== 'object') return error;
    try {
      if (!Number.isInteger(error.chapterIndex)) error.chapterIndex = this.chapterIndex;
      if (!Number.isFinite(error.chapterTime)) error.chapterTime = this.getCurrentTime();
    } catch {}
    return error;
  }

  _attach() {
    this._detach();
    this._eventScope = new DisposableScope();
    this._eventScope.listen(this.audio, 'timeupdate', this._boundTimeUpdate);
    this._eventScope.listen(this.audio, 'ended', this._boundEnded);
    this._eventScope.listen(this.audio, 'error', this._boundError);
    this._eventScope.listen(this.audio, 'play', this._boundNativePlay);
    this._eventScope.listen(this.audio, 'playing', this._boundNativePlay);
    this._eventScope.listen(this.audio, 'pause', this._boundNativePause);
    for (const eventName of ['waiting', 'stalled', 'suspend', 'abort', 'emptied']) {
      this._eventScope.listen(this.audio, eventName, this._boundMediaState);
    }
    // A fresh source starts its own progress history, and any seek — ours or
    // the platform's (lock screen, native controls) — legitimately moves
    // backwards, so it starts a new one too.
    this._resetProgressMark();
    this._eventScope.listen(this.audio, 'seeking', () => this._resetProgressMark());
    // Re-attaching mid-playback (a relocation, for instance) tore down the
    // previous scope and with it the stall probe. A fresh `playing` event is
    // not guaranteed to follow, so restore the probe here rather than leaving
    // an already-playing element unwatched.
    if (this._isPlaying) this._startStallWatchdog();
  }

  _detach() {
    this._stopStallWatchdog();
    this._timelineController?.abort();
    this._timelineController = null;
    this._loadFailureProbeController?.abort();
    this._loadFailureProbeController = null;
    this._loadWait?.cancel();
    this._loadWait = null;
    this._playWait?.cancel();
    this._playWait = null;
    this._playProgressWait?.cancel();
    this._playProgressWait = null;
    this._eventScope?.dispose();
    this._eventScope = null;
  }

  _waitForPlaybackProgress(startTime) {
    let settled = false;
    let timer = null;
    let resolveWait;
    let rejectWait;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      this.audio.removeEventListener('timeupdate', onTimeUpdate);
      this.audio.removeEventListener('ended', onTimeUpdate);
      this.audio.removeEventListener('error', onError);
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const hasAdvanced = () => (
      this.audio.ended
      || (Number(this.audio.currentTime) || 0) - startTime >= 0.05
    );
    const onTimeUpdate = () => {
      if (hasAdvanced()) finish(resolveWait);
    };
    const onError = () => finish(rejectWait, this._audioError());
    const promise = new Promise((resolve, reject) => {
      resolveWait = resolve;
      rejectWait = reject;
      this.audio.addEventListener('timeupdate', onTimeUpdate);
      this.audio.addEventListener('ended', onTimeUpdate);
      this.audio.addEventListener('error', onError);
      let bufferingMs = 0;
      const arm = () => {
        const armedAt = this.now();
        timer = setTimeout(() => {
          // iOS drops a paused stream's buffer, reports `playing` on resume and
          // only then fetches audio. An element still waiting for data gets the
          // ordinary start budget: failing it here pauses and reloads a stream
          // that was about to play, which a locked phone may not survive.
          const waitingForData = this.audio.readyState > 0 && this.audio.readyState < 3
            && bufferingMs + this.playProgressTimeoutMs < this.playTimeoutMs;
          // A deadline that fires long after it was due was frozen with the
          // page, so the element has not had its time yet.
          const wasSuspended = this.now() - armedAt > this.playProgressTimeoutMs * 2 + 1000;
          if (!this.audio.paused && (waitingForData || wasSuspended)) {
            if (!wasSuspended) bufferingMs += this.playProgressTimeoutMs;
            arm();
            return;
          }
          const error = new Error('Audio claimed to be playing but did not advance');
          error.code = 'MEDIA_PROGRESS_TIMEOUT';
          error.chapterTime = this.getCurrentTime();
          finish(reject, error);
        }, this.playProgressTimeoutMs);
      };
      arm();
      onTimeUpdate();
    });
    return {
      promise,
      cancel: () => finish(
        rejectWait,
        new LifecycleCancelledError('Playback progress wait cancelled')
      )
    };
  }

  _audioError() {
    const detail = this.audio.error && (this.audio.error.message || this.audio.error.code);
    return new Error(detail || 'Chapter audio playback failed');
  }

  _newPlaybackSessionId() {
    if (typeof this.cryptoProvider?.randomUUID === 'function') {
      return this.cryptoProvider.randomUUID();
    }
    if (typeof this.cryptoProvider?.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      this.cryptoProvider.getRandomValues(bytes);
      // RFC 4122 version 4 / variant 1 bits. Keeping UUID shape also satisfies
      // the server's bounded playback-session identifier validation.
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0'));
      return [
        hex.slice(0, 4).join(''),
        hex.slice(4, 6).join(''),
        hex.slice(6, 8).join(''),
        hex.slice(8, 10).join(''),
        hex.slice(10).join('')
      ].join('-');
    }
    throw new Error('Secure playback session identity is unavailable');
  }

  _supportsNativeHls() {
    try {
      return this.isIOSLike()
        && Boolean(this.audio.canPlayType?.('application/vnd.apple.mpegurl'));
    } catch {
      return false;
    }
  }

  /**
   * Recover the reason a continuous source failed.
   *
   * A media element surfaces only a generic error — never the HTTP status — so
   * a server that is shedding load (429/503) is indistinguishable from a decode
   * failure. One small probe of the same URL recovers it, letting the app tell
   * the user to wait rather than retry straight back into the limit. Best
   * effort by design: any probe failure leaves the original error untouched.
   */
  async _classifyLoadFailure(error, sourceCandidates) {
    if (!this.fetch || !error || typeof error !== 'object') return;
    if (error.status !== undefined) return;
    const continuous = sourceCandidates.find(candidate => candidate.continuous);
    if (!continuous) return;
    const controller = new AbortController();
    this._loadFailureProbeController = controller;
    let timer;
    let abortListener;
    try {
      // This request is diagnostic only. Never let a silent stream response
      // extend the bounded media-load failure or keep an extra encoder open.
      const aborted = new Promise(resolve => {
        abortListener = () => resolve(null);
        controller.signal.addEventListener('abort', abortListener, { once: true });
      });
      timer = setTimeout(() => controller.abort(), this.loadFailureProbeTimeoutMs);
      const response = await Promise.race([
        this.fetch(continuous.url, { cache: 'no-store', signal: controller.signal }),
        aborted
      ]);
      if (!response || response.ok) return;
      error.status = response.status;
      const retryAfter = Number(response.headers?.get?.('Retry-After'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        error.retryAfterSeconds = retryAfter;
      }
    } catch {
      // The probe is diagnostic only; its failure must not mask the real error.
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', abortListener);
      controller.abort();
      if (this._loadFailureProbeController === controller) this._loadFailureProbeController = null;
    }
  }

  _attemptKey(transport, chapterIndex, tierQuery, endChapterIndex, startOffset, bookId = this.bookId) {
    return JSON.stringify([
      transport, String(bookId), chapterIndex, tierQuery, endChapterIndex ?? 'book', startOffset || 0
    ]);
  }

  // Stable session id for one canonical request tuple. Reusing the id makes the
  // server's own session key repeat, so a retry joins the encoder already
  // running instead of starting — and rate-limiting — another one.
  _sessionIdForAttempt(attemptKey) {
    const remembered = this._attemptSessions.get(attemptKey);
    if (remembered) {
      // Refresh recency so the tuple in active use is the last to be dropped.
      this._attemptSessions.delete(attemptKey);
      this._attemptSessions.set(attemptKey, remembered);
      return remembered;
    }
    const sessionId = this._newPlaybackSessionId();
    this._attemptSessions.set(attemptKey, sessionId);
    while (this._attemptSessions.size > MAX_REMEMBERED_ATTEMPTS) {
      this._attemptSessions.delete(this._attemptSessions.keys().next().value);
    }
    return sessionId;
  }

  // A native HLS stream that died mid-playback answers 410 to its playlist URL
  // from then on (lib/hls-audio-stream.js), so recovery must not reuse its
  // session id even when it reloads the same position. Load retries keep
  // theirs: they join a session that has not failed.
  _forgetFailedHlsSession() {
    if (this.continuousTransport !== 'hls' || !this.playbackSessionId) return;
    for (const [attemptKey, sessionId] of this._attemptSessions) {
      if (sessionId === this.playbackSessionId) this._attemptSessions.delete(attemptKey);
    }
  }

  _normalizeEndChapter(value, startChapterIndex = this.chapterIndex) {
    if (value === null || value === undefined || value === '') return null;
    const endChapterIndex = Number(value);
    const chapterCount = Number(this.getChapterCount(this.bookId));
    if (!Number.isInteger(endChapterIndex) || endChapterIndex < startChapterIndex) return null;
    return Number.isInteger(chapterCount) && chapterCount > 0
      ? Math.min(endChapterIndex, chapterCount - 1)
      : endChapterIndex;
  }

  /**
   * Ask the server to prepare a start position before the load that needs it,
   * so opening a book does not wait for its details and for this in turn. Only
   * a guess: loadChapter uses the answer when it is ready for exactly the
   * position it loads, and otherwise makes its own request as if this had never
   * run. Nothing here touches the media element or reports a failure.
   */
  primeRunway(bookId, chapterIndex, startOffsetSeconds, signal = undefined) {
    if (!this.fetch || !this.preparePlaybackRunway || this.preferStandardAudio) return;
    // The warm start already asked for exactly this position.
    const same = known => known && known.bookId === String(bookId) && known.chapterIndex === chapterIndex
      && known.startOffsetSeconds === startOffsetSeconds;
    if (same(this._warm)
      || (same(this._primedRunway) && this.now() - this._primedRunway.at < PRIMED_RUNWAY_MAX_AGE_MS / 2)) return;
    const url = `/api/chunks/${encodeURIComponent(bookId)}/${chapterIndex}/prepare-chapter-audio`
      + `?purpose=playback-runway&offsetSeconds=${startOffsetSeconds}&playbackRate=${PRIMED_RUNWAY_PLAYBACK_RATE}`;
    // Naming the stream lets the server start its encode with this answer.
    const sessionId = this._supportsNativeHls() ? this._newPlaybackSessionId() : null;
    const answer = (async () => {
      const response = await this.fetch(url, {
        method: 'POST',
        cache: 'no-store',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          purpose: 'playback-runway',
          playbackRate: PRIMED_RUNWAY_PLAYBACK_RATE,
          offsetSeconds: startOffsetSeconds,
          ...(sessionId ? { stream: { session: sessionId, owner: this.playbackOwnerId } } : {})
        })
      });
      return response.ok ? response.json() : null;
    })().catch(() => null);
    this._primedRunway = { bookId: String(bookId), chapterIndex, startOffsetSeconds, at: this.now(), sessionId, answer };
  }

  /**
   * Open the stream of the book this listener will probably resume, while the
   * player holds no book. The element buffers in silence, so the tap that
   * opens that book at that position plays from memory. Only a guess: any
   * other load replaces it, it changes no player state and reports nothing,
   * and it closes by itself so an ignored guess stops using the network.
   */
  async warmStart(bookId, chapterIndex, startOffsetSeconds, { signal, keepMs = WARM_START_KEEP_MS } = {}) {
    const idle = () => !signal?.aborted && !this.bookId && !this._isLoading && !this._warm
      && !this.preferStandardAudio && !this.audio.src;
    if (!idle()) return false;
    this.primeRunway(bookId, chapterIndex, startOffsetSeconds, signal);
    const primed = this._primedRunway;
    const answer = await primed?.answer;
    if (answer?.ready !== true || this._primedRunway !== primed || !idle()) return false;
    const tierQuery = answer.servedTier === 'instant' || answer.servedTier === 'premium'
      ? this._narrationQuery(answer.servedTier, answer.voiceId)
      : '';
    if (primed.sessionId) {
      this._attemptSessions.set(
        this._attemptKey('hls', chapterIndex, tierQuery, null, startOffsetSeconds, bookId),
        primed.sessionId
      );
    }
    const [candidate] = this._continuousCandidates(
      encodeURIComponent(bookId), chapterIndex, tierQuery, startOffsetSeconds, null, bookId
    );
    if (!candidate) return false;
    this._primedRunway = null;
    this._warm = {
      bookId: String(bookId),
      chapterIndex,
      startOffsetSeconds,
      url: candidate.url,
      attemptKey: this._attemptKey(candidate.transport, chapterIndex, tierQuery, null, startOffsetSeconds, bookId),
      answer,
      timer: this.clock.setTimeout(() => this.releaseWarmStart(), keepMs)
    };
    this.audio.autoplay = false;
    this.audio.preload = 'auto';
    this.audio.src = candidate.url;
    this.audio.load();
    return true;
  }

  /** Close a warm stream nobody opened. */
  releaseWarmStart() {
    if (!this._warm) return;
    this.clock.clearTimeout(this._warm.timer);
    // A later open names a new stream; the server may have dropped this one.
    this._attemptSessions.delete(this._warm.attemptKey);
    this._warm = null;
    this.audio.removeAttribute('src');
    this.audio.load();
  }

  /** The warm stream when it is exactly what this load needs and still sound. */
  _takeWarm({ bookId, chapterIndex, startOffsetSeconds, endChapterIndex, pinned }) {
    const warm = this._warm;
    if (!warm) return null;
    const usable = !pinned && !this.preferStandardAudio && !Number.isInteger(endChapterIndex)
      && warm.bookId === String(bookId) && warm.chapterIndex === chapterIndex
      && warm.startOffsetSeconds === startOffsetSeconds && !this.audio.error;
    if (!usable) {
      this.releaseWarmStart();
      return null;
    }
    this.clock.clearTimeout(warm.timer);
    this._warm = null;
    return warm;
  }

  /** The primed answer when it is ready for exactly this load, else null. */
  async _takePrimedRunway({ encodedBookId, chapterIndex, tierQuery, startOffsetSeconds, endChapterIndex, signal }) {
    const primed = this._primedRunway;
    this._primedRunway = null;
    if (!primed || tierQuery || Number.isInteger(endChapterIndex)) return null;
    if (encodeURIComponent(primed.bookId) !== encodedBookId
      || primed.chapterIndex !== chapterIndex
      || primed.startOffsetSeconds !== startOffsetSeconds) return null;
    const timeLeft = primed.at + PRIMED_RUNWAY_MAX_AGE_MS - this.now();
    if (timeLeft <= 0) return null;
    let timer = null;
    let onAbort = null;
    try {
      const answer = await Promise.race([
        primed.answer,
        new Promise(resolve => {
          onAbort = () => resolve(null);
          timer = setTimeout(onAbort, Math.min(timeLeft, this.preparationRequestTimeoutMs));
          signal.addEventListener('abort', onAbort, { once: true });
        })
      ]);
      return answer?.ready === true ? { ...answer, primedSessionId: primed.sessionId } : null;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  async _waitForPlaybackRunway({
    encodedBookId,
    chapterIndex,
    tierQuery,
    startOffsetSeconds,
    endChapterIndex,
    generation
  }) {
    const controller = new AbortController();
    this._runwayController = controller;
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.preparationTimeoutMs);
    let query = tierQuery || '';
    const runwayUrl = action => {
      const separator = query ? '&' : '?';
      const endChapter = Number.isInteger(endChapterIndex)
        ? `&endChapter=${endChapterIndex}`
        : '';
      // The listener's speed lets the server start on one chunk when the
      // next will be ready in time at that speed (lib/playback-runway.js).
      const rate = Number(this.playbackRate) > 0 ? `&playbackRate=${Number(this.playbackRate)}` : '';
      return `/api/chunks/${encodedBookId}/${chapterIndex}/${action}${query}${separator}purpose=playback-runway&offsetSeconds=${startOffsetSeconds}${endChapter}${rate}`;
    };
    const cancelled = () => controller.signal.aborted || generation !== this._generation;
    const cancellationError = () => timedOut
      ? Object.assign(new Error('Audio preparation timed out. Try again to resume.'), {
          code: 'PLAYBACK_PREPARATION_TIMEOUT', recoverable: true
        })
      : new LifecycleCancelledError('Chapter runway preparation cancelled');
    const readStatus = async (url, options = {}) => {
      for (let attempt = 0; ; attempt++) {
        if (cancelled()) throw cancellationError();
        const request = new AbortController();
        const abort = () => request.abort();
        controller.signal.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(abort, this.preparationRequestTimeoutMs);
        let retryDelay;
        try {
          const response = await this.fetch(url, { cache: 'no-store', signal: request.signal, ...options });
          const detail = response.ok
            ? await response.json()
            : await response.json().catch(() => ({}));
          if (cancelled()) throw cancellationError();
          if (detail?.status === 'unplayable' || detail?.code === 'CHAPTER_UNSPEAKABLE') {
            throw unplayableChapterError(chapterIndex, detail);
          }
          if (!response.ok) {
            const error = new Error(detail.error || `Playback runway preparation failed (${response.status})`);
            error.status = response.status;
            const retryAfter = Number(response.headers?.get?.('Retry-After'));
            if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterSeconds = retryAfter;
            throw error;
          }
          // Pin all subsequent polls to the tier selected by preparation. A
          // premium chapter finishing in the background must not move the gate.
          if (!query && ['instant', 'premium'].includes(detail?.servedTier)) {
            const params = new URLSearchParams({ tier: detail.servedTier });
            if (detail.voiceId) params.set('voiceId', detail.voiceId);
            query = `?${params}`;
          }
          return detail;
        } catch (error) {
          if (cancelled()) throw cancellationError();
          if (error?.unplayable) throw error;
          const transient = !error?.status || [408, 500, 502, 503, 504].includes(error.status);
          if (!transient || attempt >= 2) {
            if (request.signal.aborted) {
              throw Object.assign(new Error('Audio preparation request timed out. Try again to resume.'), {
                code: 'PLAYBACK_PREPARATION_TIMEOUT', recoverable: true
              });
            }
            throw error;
          }
          retryDelay = Math.max(
            this.runwayPollIntervalMs * (attempt + 1),
            (Number(error.retryAfterSeconds) || 0) * 1000
          );
        } finally {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', abort);
        }
        await this._waitForRunwayPoll(controller.signal, cancellationError, retryDelay);
      }
    };

    try {
      const primed = await this._takePrimedRunway({
        encodedBookId, chapterIndex, tierQuery, startOffsetSeconds, endChapterIndex, signal: controller.signal
      });
      if (cancelled()) throw cancellationError();
      let status = primed || await readStatus(runwayUrl('prepare-chapter-audio'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          purpose: 'playback-runway',
          playbackRate: this.playbackRate,
          offsetSeconds: startOffsetSeconds,
          endChapterIndex
        })
      });
      let polls = 0;
      while (!status?.ready) {
        if (status?.status === 'error') {
          throw new Error('Narration generation failed while preparing playback runway');
        }
        this.onPreparing?.({
          targetChunk: Math.max(0, Number(status?.targetChunk) || 0),
          targetStatus: 'generating',
          readyChunks: Math.max(0, Number(status?.readyChunks) || 0),
          totalChunks: Math.max(0, Number(status?.totalChunks) || 0),
          purpose: 'playback-runway'
        });
        // Fast engines open the gate within seconds; a coarse poll would add
        // most of an interval to every cold start. Poll briskly at first, then
        // settle to the normal interval for slow engines.
        const delayMs = polls < RUNWAY_FAST_POLLS
          ? Math.min(this.runwayPollIntervalMs, RUNWAY_FAST_POLL_INTERVAL_MS)
          : this.runwayPollIntervalMs;
        polls += 1;
        await this._waitForRunwayPoll(controller.signal, cancellationError, delayMs);
        status = await readStatus(runwayUrl('chapter-audio-status'));
      }
      this.onPreparing?.({
        targetChunk: Math.max(0, Number(status?.targetChunk) || 0),
        targetStatus: 'ready',
        readyChunks: Math.max(0, Number(status?.readyChunks) || 0),
        totalChunks: Math.max(0, Number(status?.totalChunks) || 0),
        purpose: 'playback-runway'
      });
      return status;
    } finally {
      clearTimeout(deadline);
      if (this._runwayController === controller) this._runwayController = null;
    }
  }

  _waitForRunwayPoll(signal, cancellationError, delayMs = this.runwayPollIntervalMs) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const onAbort = () => {
        if (timer !== null) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(cancellationError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) return onAbort();
      timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
    });
  }

  _cancelRunwayPreparation() {
    this._runwayController?.abort();
    this._runwayController = null;
  }

  _continuousCandidates(
    encodedBookId,
    chapterIndex,
    tierQuery,
    startOffset,
    endChapterIndex = this.endChapterIndex,
    bookId = this.bookId
  ) {
    const candidateFor = transport => {
      const sessionId = this._sessionIdForAttempt(
        this._attemptKey(transport, chapterIndex, tierQuery, endChapterIndex, startOffset, bookId)
      );
      const parameters = new URLSearchParams(tierQuery.replace(/^\?/, ''));
      parameters.set('session', sessionId);
      if (startOffset > 0) parameters.set('offsetSeconds', String(startOffset));
      if (Number.isInteger(endChapterIndex)) {
        parameters.set('endChapter', String(endChapterIndex));
      }
      if (transport === 'hls') parameters.set('owner', this.playbackOwnerId);
      const route = transport === 'hls'
        ? `/api/audio-hls/${encodedBookId}/${chapterIndex}/index.m3u8`
        : `/api/audio-continuous/${encodedBookId}/${chapterIndex}`;
      return {
        url: `${route}?${parameters.toString()}`,
        continuous: true,
        transport,
        sessionId,
        startOffset,
        endChapterIndex
      };
    };
    // Native HLS is the lock-screen transport on iOS. If it fails, fall back
    // directly to the finite chapter resource instead of probing a second
    // open-ended transport that iOS cannot reliably keep alive in background.
    if (this.isIOSLike()) {
      return this._supportsNativeHls()
        ? [candidateFor('hls')]
        : [];
    }
    return [candidateFor('progressive')];
  }

  _startTimelinePolling() {
    if (!this.fetch || !this.playbackSessionId || !this._eventScope) return;
    const sessionId = this.playbackSessionId;
    let complete = false;
    let stopInterval = null;
    const refresh = async () => {
      // Timeline data is best effort. A stalled read must not queue a fresh
      // request on every tick and exhaust the browser's per-origin connections.
      if (complete || sessionId !== this.playbackSessionId || this._timelineController) return;
      const controller = new AbortController();
      this._timelineController = controller;
      const timer = setTimeout(() => controller.abort(), this.timelineRequestTimeoutMs);
      try {
        const response = await this.fetch(`/api/audio-timeline/${encodeURIComponent(sessionId)}`, {
          cache: 'no-store', signal: controller.signal
        });
        if (!response.ok) return;
        const timeline = await response.json();
        if (controller.signal.aborted || sessionId !== this.playbackSessionId || !Array.isArray(timeline.durations)) return;
        const mappedStartOffset = Number(timeline.startOffsetSeconds);
        if (Number.isFinite(mappedStartOffset) && mappedStartOffset >= 0) {
          this.streamStartOffset = mappedStartOffset;
        }
        timeline.durations.forEach((duration, offset) => {
          const value = Number(duration);
          if (duration !== null && duration !== undefined && Number.isFinite(value) && value >= 0) {
            this._timelineDurations.set(Number(timeline.startChapterIndex) + offset, value);
          }
        });
        this._syncContinuousChapter();
        const start = Number(timeline.startChapterIndex);
        const expectedStart = this.startChapterIndex;
        const expectedEnd = this._chapterCount() - 1;
        if (timeline.complete === true && Number.isInteger(start) && start === expectedStart
          && expectedEnd >= start && timeline.durations.length === expectedEnd - start + 1
          && timeline.durations.every(value => value !== null && value !== undefined
            && Number.isFinite(Number(value)) && Number(value) >= 0)) {
          complete = true;
          stopInterval?.();
        }
      } catch {
        // Playback remains valid when diagnostics/timeline polling is offline.
      } finally {
        clearTimeout(timer);
        if (this._timelineController === controller) this._timelineController = null;
      }
    };
    void refresh();
    // The timeline is what maps stream time onto chapters, so it cannot simply
    // stop while the screen is locked — a chapter boundary crossed in the
    // background still has to land. It can go a lot slower, though. At the
    // foreground rate this single poll was a request every two seconds for the
    // entire length of a book, for a payload that changes only as narration is
    // generated.
    let ticks = 0;
    stopInterval = this._eventScope.interval(
      () => {
        ticks += 1;
        const hidden = globalThis.document?.hidden;
        if (this.audio.paused && ticks % 15 !== 0) return;
        if (hidden && ticks % TIMELINE_HIDDEN_POLL_RATIO !== 0) return;
        void refresh();
      },
      TIMELINE_POLL_INTERVAL_MS,
      this.clock
    );
    this._eventScope.listen(this.audio, 'play', () => {
      if (!this.audio.paused) void refresh();
    });
  }

  _chapterPlayable(chapterIndex) {
    try {
      return this.isChapterPlayable(this.bookId, chapterIndex) !== false;
    } catch {
      return true;
    }
  }

  /** Next chapter with narration after the current one, within the limit. */
  _nextPlayableChapterIndex() {
    const count = this._chapterCount();
    for (let index = this.chapterIndex + 1; index < count; index++) {
      if (this._chapterPlayable(index)) return index;
    }
    return null;
  }

  _lastPlayableChapterIndex(limit) {
    for (let index = limit; index > this.chapterIndex; index--) {
      if (this._chapterPlayable(index)) return index;
    }
    return this.chapterIndex;
  }

  _estimatedDuration(chapterIndex) {
    if (chapterIndex !== this.startChapterIndex && !this._chapterPlayable(chapterIndex)) return 0;
    const measured = Number(this._timelineDurations.get(chapterIndex));
    if (Number.isFinite(measured) && measured >= 0) return measured;
    const duration = Number(this.getEstimatedDuration(this.bookId, chapterIndex));
    return Number.isFinite(duration) && duration > 0 ? duration : 0;
  }

  _chapterCount() {
    const count = Number(this.getChapterCount(this.bookId));
    const fullCount = Number.isInteger(count) && count > 0
      ? count
      : Math.max(1, (Number(this.chapterIndex) || 0) + 1);
    return Number.isInteger(this.endChapterIndex)
      ? Math.min(fullCount, this.endChapterIndex + 1)
      : fullCount;
  }

  _streamOffsetForChapter(chapterIndex) {
    if (!this.isContinuous || !Number.isInteger(this.startChapterIndex)) return 0;
    let offset = 0;
    for (let index = this.startChapterIndex; index < chapterIndex; index++) {
      const duration = this._estimatedDuration(index);
      offset += index === this.startChapterIndex
        ? Math.max(0, duration - this.streamStartOffset)
        : duration;
    }
    return offset;
  }

  _chapterAtStreamTime(streamTime) {
    if (!this.isContinuous || !Number.isInteger(this.startChapterIndex)) {
      return { chapterIndex: this.chapterIndex, chapterTime: Math.max(0, streamTime) };
    }
    const count = this._chapterCount();
    let offset = 0;
    for (let index = this.startChapterIndex; index < count; index++) {
      const chapterStartOffset = index === this.startChapterIndex
        ? this.streamStartOffset
        : 0;
      // The server streams nothing for a section without narration.
      const measured = index !== this.startChapterIndex && !this._chapterPlayable(index)
        ? 0
        : this._timelineDurations.get(index);
      const hasMeasuredDuration = Number.isFinite(measured) && measured >= 0;
      const duration = hasMeasuredDuration ? Math.max(0, measured - chapterStartOffset) : 0;
      const isLast = index === count - 1;
      // An estimate cannot identify an audible boundary. Until the server
      // reports it, retain the chapter and its time rather than saving a
      // position in a chapter the listener has not reached.
      if (isLast || !hasMeasuredDuration || streamTime < offset + duration) {
        return {
          chapterIndex: index,
          chapterTime: Math.max(0, streamTime - offset + chapterStartOffset)
        };
      }
      if (duration > 0) offset += duration;
    }
    return {
      chapterIndex: count - 1,
      chapterTime: Math.max(0, streamTime - offset)
    };
  }

  _syncContinuousChapter(streamTime = this._effectiveStreamTime()) {
    if (!this.isContinuous) return this._chapterAtStreamTime(streamTime);
    const located = this._chapterAtStreamTime(streamTime);
    if (located.chapterIndex !== this.chapterIndex) {
      const previousChapterIndex = this.chapterIndex;
      this.chapterIndex = located.chapterIndex;
      this._releaseHeldChapter();
      this.onChapterTransition?.({
        previousChapterIndex,
        chapterIndex: located.chapterIndex,
        chapterTime: located.chapterTime,
        streamTime
      });
      this._emitDiagnostic('chapter-transition', {
        previousChapterIndex,
        chapterIndex: located.chapterIndex
      });
    }
    return located;
  }

  _bufferRunway() {
    try {
      const ranges = this.audio.buffered;
      const currentTime = Number(this.audio.currentTime) || 0;
      for (let index = 0; index < ranges.length; index++) {
        if (currentTime <= ranges.end(index)) {
          return Math.max(0, ranges.end(index) - currentTime);
        }
      }
    } catch {}
    return 0;
  }

  _emitDiagnostic(type, detail = {}) {
    this.onDiagnosticEvent?.({
      type,
      bookId: this.bookId,
      chapterIndex: this.chapterIndex,
      streamTime: Number(this.audio.currentTime) || 0,
      chapterTime: this.getCurrentTime(),
      readyState: Number(this.audio.readyState) || 0,
      networkState: Number(this.audio.networkState) || 0,
      paused: Boolean(this.audio.paused),
      ended: Boolean(this.audio.ended),
      bufferRunway: this._bufferRunway(),
      ...detail
    });
  }

  _handleMediaState(event) {
    this._emitDiagnostic(event?.type || 'media-state');
    if (event?.type === 'waiting' && this.isPlaying && !this._isLoading) {
      this._setBuffering(true);
    }
  }

  _setBuffering(buffering) {
    if (this._buffering === buffering) return;
    this._buffering = buffering;
    this._bufferingTime = Number(this.audio.currentTime) || 0;
    this.onBufferingChange?.(buffering);
  }

  /** End of the last buffered range, or 0 when nothing is buffered. */
  _bufferedEnd() {
    const buffered = this.audio.buffered;
    const length = Number(buffered?.length) || 0;
    if (length <= 0) return 0;
    try {
      return Number(buffered.end(length - 1)) || 0;
    } catch {
      return 0;
    }
  }

  _startStallWatchdog() {
    this._stopStallWatchdog();
    if (!this._eventScope || this.stallTimeoutMs <= 0) return;
    this._stallWatchdog = this._eventScope.interval(
      () => this._checkForStall(),
      this.stallProbeIntervalMs,
      this.clock
    );
  }

  _stopStallWatchdog() {
    this._stallWatchdog?.();
    this._stallWatchdog = null;
    this._stallMark = null;
  }

  /**
   * One liveness sample. Reports a recoverable stall only once both the
   * playhead and the buffer have been frozen for the whole timeout, so a
   * paused listener, a seek, or a slow-but-alive transport never trips it.
   */
  _checkForStall() {
    // A position reset is already being recovered; a second report from the
    // same dead element would race that reload.
    if (this._isLoading || !this._isPlaying || this.audio.paused || this.audio.ended || this._streamTimeRegressed) {
      this._stallMark = null;
      return;
    }
    const currentTime = Number(this.audio.currentTime) || 0;
    const bufferedEnd = this._bufferedEnd();
    const mark = this._stallMark;
    const advanced = !mark
      // A backward seek starts a new liveness window too. Comparing only
      // forward movement keeps the sample ahead of healthy playback and
      // reports a false stall until the listener reaches the old position.
      || Math.abs(currentTime - mark.currentTime) > PROGRESS_EPSILON_SECONDS
      || bufferedEnd - mark.bufferedEnd > PROGRESS_EPSILON_SECONDS;
    if (advanced) {
      this._stallMark = { currentTime, bufferedEnd, stalledForMs: 0, probedAt: this.now() };
      return;
    }
    const probedAt = this.now();
    mark.stalledForMs += Math.min(
      Math.max(0, probedAt - mark.probedAt),
      this.stallProbeIntervalMs * STALL_PROBE_MAX_CREDIT_INTERVALS
    );
    mark.probedAt = probedAt;
    const { stalledForMs } = mark;
    if (stalledForMs < this.stallTimeoutMs) return;

    // Stop probing before reporting: recovery reloads the chapter, and a second
    // report from the same dead stream would race that attempt.
    this._stopStallWatchdog();
    this._emitDiagnostic('stalled-timeout', { stalledForMs, currentTime, bufferedEnd });
    const error = new Error('Audio stopped advancing mid-playback');
    error.code = 'MEDIA_STALLED';
    error.recoverable = true;
    Object.assign(error, this._recoveryPosition());
    this._forgetFailedHlsSession();
    this.onError?.(error);
  }

  _resetProgressMark() {
    this._progressMark = null;
    this._streamTimeRegressed = false;
  }

  /**
   * Stream time the position mapping should trust. The element's own time,
   * unless it has regressed without a seek, in which case the furthest point
   * it had reached on this source.
   */
  _effectiveStreamTime() {
    const streamTime = Number(this.audio.currentTime) || 0;
    if (this._streamTimeRegressed && this._progressMark) return this._progressMark.streamTime;
    return streamTime;
  }

  /**
   * Track the high-water mark of a continuous stream and detect a media
   * pipeline reset: currentTime well below where it has been, with no seek
   * and no new source in between. Reported once as a recoverable error that
   * carries the real position; the app reloads the chapter there.
   * @returns {boolean} true when the element's time is not to be trusted.
   */
  _trackStreamProgress() {
    // Only the single MP3 byte stream derives its position from a splice of
    // byte ranges; native HLS keeps segment timing and has its own recovery.
    if (!this.isContinuous || this.continuousTransport === 'hls' || this._isLoading) return false;
    // A seek from the lock screen or native controls sets 'seeking'
    // synchronously, before its event; a time update queued ahead of that
    // event must not be read as a reset.
    if (this.audio.seeking) {
      this._resetProgressMark();
      return false;
    }
    const streamTime = Number(this.audio.currentTime) || 0;
    const mark = this._progressMark;
    if (mark && streamTime + STREAM_TIME_REGRESSION_SECONDS < mark.streamTime) {
      if (this._streamTimeRegressed) return true;
      this._streamTimeRegressed = true;
      this._stopStallWatchdog();
      this._emitDiagnostic('stream-time-regression', {
        streamTime,
        markStreamTime: mark.streamTime,
        markChapterIndex: mark.chapterIndex,
        markChapterTime: mark.chapterTime
      });
      const error = new Error('Audio position was lost mid-playback');
      error.code = 'MEDIA_STREAM_RESET';
      error.recoverable = true;
      error.chapterIndex = mark.chapterIndex;
      error.chapterTime = mark.chapterTime;
      this.onError?.(error);
      return true;
    }
    if (this._streamTimeRegressed) return true;
    if (!mark || streamTime > mark.streamTime) {
      const located = this._chapterAtStreamTime(streamTime);
      this._progressMark = {
        streamTime,
        chapterIndex: located.chapterIndex,
        chapterTime: located.chapterTime
      };
    }
    return false;
  }

  /** Chapter position recovery should resume from. */
  _recoveryPosition() {
    if (this._streamTimeRegressed && this._progressMark) {
      return { chapterIndex: this._progressMark.chapterIndex, chapterTime: this._progressMark.chapterTime };
    }
    return { chapterIndex: this.chapterIndex, chapterTime: this.getCurrentTime() };
  }

  _handleTimeUpdate() {
    if (this._buffering && Math.abs((Number(this.audio.currentTime) || 0) - this._bufferingTime) > PROGRESS_EPSILON_SECONDS) {
      this._setBuffering(false);
    }
    if (this._trackStreamProgress()) return;
    this._syncContinuousChapter();
    this._maybePrewarmNextChapter();
    const now = Date.now();
    if (now - this._lastDiagnosticTimeUpdateAt >= 5000) {
      this._lastDiagnosticTimeUpdateAt = now;
      this._emitDiagnostic('timeupdate');
    }
    if (!this.onTimeUpdate) return;
    const currentTime = this.getCurrentTime();
    const totalTime = this.getTotalTime();
    this.onTimeUpdate({
      chunk: 0,
      chunkIndex: 0,
      chunkTime: currentTime,
      chunkDuration: totalTime,
      currentTime,
      totalTime,
      totalEstimatedTime: currentTime,
      progressPercent: this.getProgressPercent(),
      totalChunks: 1,
      isPlaying: this.isPlaying,
      backend: this.backend,
      source: this.activeSource
    });
  }

  /** The finite, per-chapter resource for a chapter, in this engine's mode. */
  _standardChapterUrl(bookId, chapterIndex) {
    const encodedBookId = encodeURIComponent(bookId);
    if (this.preferStandardAudio && this.resolveOfflineAudioUrl) {
      return this.resolveOfflineAudioUrl(bookId, chapterIndex);
    }
    return this.isIOSLike() && !this.preferStandardAudio
      ? `/api/audio-ios/${encodedBookId}/${chapterIndex}`
      : `/api/audio/${encodedBookId}/${chapterIndex}`;
  }

  /**
   * The source a pre-warm should fetch when the app offers nothing local.
   *
   * Only for a streamed session that is already on the finite chapter fallback:
   * that is the one streamed shape which has to replace the media source at a
   * chapter boundary, and it downloads the whole chapter file either way — 45s
   * earlier is the only difference. A downloaded session goes through
   * prepareNextChapterUrl instead, because its chapter may need narrating first.
   */
  _narrationQuery(servedTier = this.servedTier, voiceId = this.voiceId) {
    const params = new URLSearchParams();
    if (servedTier) params.set('tier', servedTier);
    if (voiceId) params.set('voiceId', voiceId);
    return params.size ? `?${params}` : '';
  }

  _prewarmFallbackUrl(chapterIndex) {
    if (this.preferStandardAudio || this.isContinuous) return null;
    if (globalThis.navigator && globalThis.navigator.onLine === false) return null;
    const url = this._standardChapterUrl(this.bookId, chapterIndex);
    return `${url}${this._narrationQuery()}`;
  }

  /** Whether the next chapter must be prepared and downloaded before this one ends. */
  _advancesByFile() {
    return this.preferStandardAudio || this._playsHeldChapter;
  }

  /**
   * Download the chapter a paused stream is in.
   *
   * iOS discards a paused stream's buffer within minutes, so Play then needs
   * the network from a page it may have frozen. The copy only waits: the stream
   * stays on the element, and _switchToHeldChapter uses the copy if the stream
   * has lost its audio when Play is pressed.
   */
  _holdPausedChapter() {
    if (!this.isContinuous || this._isLoading || !this._readySource || !this._eventScope || !this.fetch) return;
    if (this.audio.ended) return;
    if (typeof globalThis.URL?.createObjectURL !== 'function') return;
    if (globalThis.navigator?.onLine === false || !this.shouldHoldPausedChapter()) return;
    const url = `${this._standardChapterUrl(this.bookId, this.chapterIndex)}${this._narrationQuery()}`;
    if (this._heldChapter?.url === url) return;
    this._releaseHeldChapter();
    const controller = new AbortController();
    const chapterIndex = this.chapterIndex;
    this._heldChapterController = controller;
    this._eventScope.timeout(async () => {
      if (controller.signal.aborted) return;
      try {
        const response = await this.fetch(url, { signal: controller.signal });
        if (!response?.ok) throw Object.assign(new Error('Paused chapter unavailable'), { code: `HTTP_${response?.status || 0}` });
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        this._heldChapter = { url, chapterIndex, objectUrl: globalThis.URL.createObjectURL(blob) };
        this._emitDiagnostic('chapter-held', { sourceKind: 'chapter' });
      } catch (error) {
        if (!controller.signal.aborted) {
          this._emitDiagnostic('chapter-hold-failed', { reason: error?.code || error?.name || 'hold-failed' });
        }
      } finally {
        if (this._heldChapterController === controller) this._heldChapterController = null;
      }
    }, this.holdPausedChapterDelayMs, this.clock);
  }

  _abortHeldChapterFetch() {
    this._heldChapterController?.abort();
    this._heldChapterController = null;
  }

  _releaseHeldChapter() {
    this._abortHeldChapterFetch();
    this._revokeObjectUrl(this._heldChapter?.objectUrl);
    this._heldChapter = null;
  }

  /**
   * Replace a paused stream with the downloaded copy of its chapter.
   *
   * Synchronous, like the chapter handoff: a lock-screen Play allows no wait
   * before audio.play(), and an object URL needs neither network nor worker.
   *
   * @returns {boolean} true when the copy took over the element.
   */
  _switchToHeldChapter(chapterTime) {
    const held = this._heldChapter;
    if (!held || !this.isContinuous || this._isLoading || !this._readySource || !this.audio.paused) return false;
    if (held.chapterIndex !== this.chapterIndex) return false;
    // Without the chapter's measured length, a stream position past its end
    // still reads as this chapter, and the copy has no audio there.
    const measured = Number(this._timelineDurations.get(this.chapterIndex));
    if (!(measured > 0) || chapterTime > measured) return false;

    this._heldChapter = null;
    const previousObjectUrl = this._activeObjectUrl;
    this.isContinuous = false;
    this.continuousTransport = null;
    this.playbackSessionId = null;
    this.startChapterIndex = this.chapterIndex;
    this.streamStartOffset = 0;
    this.requestedStartOffset = 0;
    this.backend = 'single-file';
    this.activeSource = held.objectUrl;
    this._activeObjectUrl = held.objectUrl;
    this._playsHeldChapter = true;
    // Also ends the stream's timeline polling and starts a new progress mark.
    this._attach();
    this._commitReadySource();
    this._pendingChapterTime = chapterTime;
    this._eventScope.listen(this.audio, 'loadedmetadata', () => {
      if (this.activeSource !== held.objectUrl || this._pendingChapterTime === null) return;
      this.audio.currentTime = this._pendingChapterTime;
      this._pendingChapterTime = null;
      this._applyPlaybackRate();
    });
    this.audio.src = held.objectUrl;
    this.audio.load();
    this._applyPlaybackRate();
    if (previousObjectUrl) this._revokeObjectUrl(previousObjectUrl);
    this._emitDiagnostic('chapter-held-used', { chapterTime });
    return true;
  }

  /** Whether iOS has discarded the audio a paused stream needs to continue. */
  _streamLostItsBuffer() {
    return Number(this.audio.readyState) < 3 || this._bufferRunway() < HELD_CHAPTER_MIN_RUNWAY_SECONDS;
  }

  /** Whether a sleep timer means playback must stop at the current chapter. */
  _stopsAtCurrentChapter() {
    const limit = Number.isInteger(this.endChapterIndex)
      ? this.endChapterIndex
      : this.getContinuousEndChapter(this.bookId, this.chapterIndex);
    return Number.isInteger(limit) && limit <= this.chapterIndex;
  }

  _releasePrewarm() {
    this._awaitingBoundaryPrewarm = false;
    this._clearBoundaryPrewarmTimeout();
    this._abortPrewarm();
    if (this._prewarm?.objectUrl) this._revokeObjectUrl(this._prewarm.objectUrl);
    this._prewarm = null;
    this._prewarmDeclined = null;
    this._prewarmEarlyAttempt = null;
  }

  /**
   * Stop a pre-warm that is still downloading.
   *
   * Abort only when the next chapter is no longer wanted: an explicit load, a
   * dispose, or a sleep timer that stops at this chapter. Reaching `ended`
   * while the next chapter is still downloading is not that — the lock screen
   * cannot start a replacement load, so the in-flight blob is the handoff.
   */
  _abortPrewarm() {
    this._prewarmController?.abort();
    this._prewarmOp = null;
    this._prewarmController = null;
    this._prewarmInFlight = null;
  }

  _clearBoundaryPrewarmTimeout() {
    this._boundaryPrewarmTimeout?.();
    this._boundaryPrewarmTimeout = null;
  }

  _clearChapterAdvancePlayWatchdog() {
    this._chapterAdvancePlayWatchdog?.();
    this._chapterAdvancePlayWatchdog = null;
  }

  _armBoundaryPrewarmTimeout() {
    this._clearBoundaryPrewarmTimeout();
    if (!this._eventScope || this.boundaryPrewarmTimeoutMs <= 0) return;
    const generation = this._generation;
    this._boundaryPrewarmTimeout = this._eventScope.timeout(
      () => {
        if (generation !== this._generation) return;
        if (!this._awaitingBoundaryPrewarm) return;
        this._abortPrewarm();
        this._finishEndedWithoutPrewarm();
      },
      this.boundaryPrewarmTimeoutMs,
      this.clock
    );
  }

  _armChapterAdvancePlayWatchdog(chapterIndex) {
    this._clearChapterAdvancePlayWatchdog();
    if (!this._eventScope || this.chapterAdvancePlayWatchdogMs <= 0) return;
    const generation = this._generation;
    this._chapterAdvancePlayWatchdog = this._eventScope.timeout(
      () => {
        if (generation !== this._generation) return;
        if (!this.audio.paused && !this.audio.ended) return;
        this.audio.autoplay = false;
        this._isPlaying = false;
        const error = new Error('Chapter did not start after the boundary');
        error.code = 'CHAPTER_ADVANCE_NOT_ALLOWED';
        error.recoverable = true;
        error.chapterIndex = chapterIndex;
        this._emitDiagnostic('chapter-advance-failed', {
          chapterIndex,
          reason: 'play-deferred-timeout'
        });
        this.onPlaybackChange?.(false, { reason: 'chapter-advance', error });
        this.onError?.(error);
      },
      this.chapterAdvancePlayWatchdogMs,
      this.clock
    );
  }

  /** True when `ended` should wait for the next-chapter fetch already in flight. */
  _shouldAwaitBoundaryPrewarm() {
    if (this.isContinuous || !this._isPlaying) return false;
    if (this._stopsAtCurrentChapter()) return false;
    const nextChapterIndex = this._nextPlayableChapterIndex();
    if (nextChapterIndex === null) return false;
    // While the server is still narrating the chapter there is no file to wait
    // for, and streaming can start from its first chunk instead.
    return this._prewarmInFlight === nextChapterIndex && !this._prewarmOp?.preparing;
  }

  /**
   * The next chapter finished downloading after `ended`. Swap it in if it is
   * still the chapter that should play; otherwise take the ordinary ended path.
   */
  _completeBoundaryPrewarm(generation) {
    if (generation !== this._generation) return;
    if (!this._awaitingBoundaryPrewarm) return;
    if (!this._isPlaying) return;
    this._awaitingBoundaryPrewarm = false;
    this._clearBoundaryPrewarmTimeout();
    if (this._advanceToPrewarmedChapter()) return;
    this._finishEndedWithoutPrewarm();
  }

  _revokeObjectUrl(objectUrl) {
    if (!objectUrl) return;
    try { globalThis.URL?.revokeObjectURL?.(objectUrl); } catch {}
    if (this._activeObjectUrl === objectUrl) this._activeObjectUrl = null;
  }

  /**
   * Fetch the next chapter while this one still has audio left to play.
   *
   * Deliberately driven from `timeupdate` rather than a timer: a backgrounded
   * page keeps receiving media events while audio is playing, but its timers
   * are throttled to the point where a boundary can pass unnoticed.
   */
  _maybePrewarmNextChapter() {
    if (this.isContinuous || this._isLoading || !this._isPlaying) return;
    if (!this.resolveNextChapterUrl || !this.fetch) return;
    if (typeof globalThis.URL?.createObjectURL !== 'function') return;
    if (this._stopsAtCurrentChapter()) return;
    const nextChapterIndex = this._nextPlayableChapterIndex();
    if (nextChapterIndex === null) return;
    if (this._prewarm?.chapterIndex === nextChapterIndex) return;
    if (this._prewarmDeclined === nextChapterIndex) return;
    if (this._prewarmInFlight !== null) return;
    const duration = Number(this.audio.duration);
    if (!Number.isFinite(duration) || duration <= 0) return;
    const remaining = duration - (Number(this.audio.currentTime) || 0);
    const rate = Number(this.audio.playbackRate);
    const effectiveRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
    const secondsLeft = remaining / effectiveRate;
    if (secondsLeft <= this.prewarmLeadSeconds) {
      void this._prewarmChapter(nextChapterIndex);
      return;
    }
    if (secondsLeft > this.networkPrewarmLeadSeconds) return;
    if (!this._advancesByFile() || !this.prepareNextChapterUrl) return;
    if (this._prewarmEarlyAttempt === nextChapterIndex) return;
    this._prewarmEarlyAttempt = nextChapterIndex;
    void this._prewarmChapter(nextChapterIndex, { early: true });
  }

  /**
   * @param {{early?: boolean}} [options] An early attempt exists only to give a
   *   chapter that is not on this device enough time. It leaves a local chapter
   *   to the ordinary lead, and its failure does not rule that attempt out.
   */
  async _prewarmChapter(chapterIndex, { early = false } = {}) {
    const bookId = this.bookId;
    const generation = this._generation;
    const superseded = () => generation !== this._generation || bookId !== this.bookId;
    const controller = typeof globalThis.AbortController === 'function'
      ? new globalThis.AbortController()
      : null;
    const operation = { generation, chapterIndex, controller, preparing: false };
    this._prewarmOp = operation;
    this._prewarmController = controller;
    this._prewarmInFlight = chapterIndex;
    try {
      const local = await this.resolveNextChapterUrl?.(bookId, chapterIndex);
      if (superseded()) return;
      if (early && local) return;
      let url = local || (this._playsHeldChapter ? null : this._prewarmFallbackUrl(chapterIndex));
      if (!url && this._advancesByFile() && this.prepareNextChapterUrl) {
        operation.preparing = true;
        url = await this.prepareNextChapterUrl(bookId, chapterIndex, controller?.signal);
        operation.preparing = false;
        if (superseded() || controller?.signal.aborted) return;
      }
      if (!url) {
        if (!early) this._prewarmDeclined = chapterIndex;
        return;
      }
      const response = await this.fetch(url, controller ? { signal: controller.signal } : undefined);
      if (!response?.ok) {
        throw Object.assign(
          new Error(`Next chapter could not be pre-warmed (${response?.status || 0})`),
          { status: response?.status || 0 }
        );
      }
      const blob = await response.blob();
      if (superseded() || controller?.signal.aborted) return;
      if (this._prewarm?.objectUrl) this._revokeObjectUrl(this._prewarm.objectUrl);
      this._prewarm = {
        chapterIndex,
        objectUrl: globalThis.URL.createObjectURL(blob)
      };
      this._prewarmDeclined = null;
      this._emitDiagnostic('chapter-prewarmed', {
        chapterIndex,
        sourceKind: 'chapter'
      });
    } catch (error) {
      // A chapter that cannot be pre-warmed still advances the ordinary way.
      // One attempt per chapter: a failure that repeats every timeupdate would
      // spend the rest of the chapter retrying a fetch that is not going to
      // work, against the bandwidth the audio itself needs.
      if (!early && !superseded() && !controller?.signal.aborted) this._prewarmDeclined = chapterIndex;
      this._emitDiagnostic('chapter-prewarm-failed', {
        chapterIndex,
        reason: error?.code || error?.name || 'prewarm-failed'
      });
    } finally {
      if (this._prewarmOp?.controller === controller) {
        this._prewarmOp = null;
        this._prewarmController = null;
        this._prewarmInFlight = null;
      }
      this._completeBoundaryPrewarm(generation);
    }
  }

  /**
   * Continue into the pre-warmed next chapter from inside the `ended` event.
   *
   * Nothing here awaits: the source is already in memory, so the swap and the
   * play() call both happen in the same task as the media event. That is what
   * keeps a locked phone playing — it needs no network, no service worker, and
   * no fresh activation.
   *
   * @returns {boolean} true when the next chapter took over the element.
   */
  _advanceToPrewarmedChapter() {
    if (this.isContinuous || !this._isPlaying) return false;
    const nextChapterIndex = this._nextPlayableChapterIndex();
    const prewarmed = this._prewarm;
    if (nextChapterIndex === null) return false;
    if (!prewarmed || prewarmed.chapterIndex !== nextChapterIndex) return false;
    if (this._stopsAtCurrentChapter()) return false;

    this._awaitingBoundaryPrewarm = false;
    this._clearBoundaryPrewarmTimeout();

    const previousChapterIndex = this.chapterIndex;
    const previousObjectUrl = this._activeObjectUrl;
    this._prewarm = null;
    this.chapterIndex = nextChapterIndex;
    this.startChapterIndex = nextChapterIndex;
    this.streamStartOffset = 0;
    this.requestedStartOffset = 0;
    this.playbackSessionId = null;
    this.backend = 'single-file';
    this.activeSource = prewarmed.objectUrl;
    this._activeObjectUrl = prewarmed.objectUrl;
    // The new resource starts at zero with an empty buffer; a liveness sample
    // taken against the finished chapter would read that as a frozen stream,
    // and a progress mark from it would read the new zero as a regression.
    this._stallMark = null;
    this._resetProgressMark();
    this._playReason = 'chapter-advance';
    // Belt and braces for mobile browsers that reject a programmatic play() on
    // a backgrounded page: the element is already authorized to play, so let it
    // start on its own the moment the blob is decodable. Cleared again as soon
    // as playback starts, so an ordinary load() never autostarts.
    this.audio.autoplay = true;
    this.audio.src = prewarmed.objectUrl;
    this.audio.load();
    this._applyPlaybackRate();
    const generation = this._generation;
    const playRevision = this._playRevision;
    const started = Promise.resolve(this.audio.play());
    started.catch(error => {
      // A pause, explicit load, or subsequent handoff owns the media element
      // now. A late rejection cannot change its state or arm recovery for it.
      if (generation !== this._generation || playRevision !== this._playRevision
          || this.activeSource !== prewarmed.objectUrl) return;
      // A backgrounded page often rejects play() after `ended`. That is why
      // autoplay is armed: the element may still start once the blob is
      // decodable. Disarming on NotAllowedError cancelled that handoff.
      // Native `playing` or pause()/loadChapter() clear the attribute later.
      if (error?.name === 'NotAllowedError') {
        this._emitDiagnostic('chapter-advance-play-deferred', {
          chapterIndex: nextChapterIndex,
          reason: error.name
        });
        this._armChapterAdvancePlayWatchdog(nextChapterIndex);
        return;
      }
      this.audio.autoplay = false;
      this._emitDiagnostic('chapter-advance-failed', {
        chapterIndex: nextChapterIndex,
        reason: error?.name || 'play-rejected'
      });
      this._isPlaying = false;
      this.onPlaybackChange?.(false, { reason: 'chapter-advance', error });
    });
    if (previousObjectUrl !== prewarmed.objectUrl) this._revokeObjectUrl(previousObjectUrl);
    this._emitDiagnostic('chapter-advance', {
      previousChapterIndex,
      chapterIndex: nextChapterIndex
    });
    this._commitReadySource();
    this.onChapterAdvance?.({
      previousChapterIndex,
      chapterIndex: nextChapterIndex,
      chapterTime: 0
    });
    return true;
  }

  _handleEnded() {
    this._setBuffering(false);
    // Gapless first: the swap has to happen before anything reports a pause,
    // or the media session state flickers on the lock screen.
    if (this._advanceToPrewarmedChapter()) return;
    if (this._shouldAwaitBoundaryPrewarm()) {
      // The blob is not ready yet, but aborting the fetch would leave a locked
      // phone with no source and no way to start a new load. Keep the media
      // session alive and autoplay armed inside this event so the swap can
      // start when the object URL lands.
      this._awaitingBoundaryPrewarm = true;
      this._playReason = 'chapter-advance';
      this.audio.autoplay = true;
      this._armBoundaryPrewarmTimeout();
      this._emitDiagnostic('chapter-advance-waiting', {
        chapterIndex: this._nextPlayableChapterIndex() ?? this.chapterIndex + 1
      });
      return;
    }
    this._finishEndedWithoutPrewarm();
  }

  _finishEndedWithoutPrewarm() {
    this._awaitingBoundaryPrewarm = false;
    this._clearBoundaryPrewarmTimeout();
    this._clearChapterAdvancePlayWatchdog();
    this._abortPrewarm();
    this._isPlaying = false;
    this._stopStallWatchdog();
    this.audio.autoplay = false;
    if (this.isContinuous) {
      this._syncContinuousChapter(Number(this.audio.currentTime) || 0);
      // Trailing sections without narration carry no audio, so the stream
      // legitimately ends at the last chapter that has some.
      const finalChapterIndex = this._lastPlayableChapterIndex(Number.isInteger(this.endChapterIndex)
        ? this.endChapterIndex : this._chapterCount() - 1);
      const measuredDuration = this._timelineDurations.get(this.chapterIndex);
      const chapterTime = this.getCurrentTime();
      // An end-chapter limit is a requested boundary, not proof that the
      // transport reached it. A truncated final chapter is also recoverable
      // when decoded duration confirms narration still remains.
      const endedEarly = this.chapterIndex < finalChapterIndex || (
        Number.isFinite(measuredDuration) && chapterTime + 0.25 < measuredDuration
      );
      if (endedEarly) {
        const error = new Error('Continuous playback ended before the end of the book');
        error.name = 'UnexpectedEndError';
        error.code = 'CONTINUOUS_STREAM_EOF';
        error.recoverable = true;
        error.chapterIndex = this.chapterIndex;
        error.chapterTime = chapterTime;
        this._emitDiagnostic('unexpected-ended', {
          reason: 'premature-eof'
        });
        this.onPlaybackChange?.(false, { reason: 'unexpected-ended', error });
        this.onError?.(error);
        return;
      }
      if (Number.isInteger(this.endChapterIndex)) {
        this._invalidateReadySource();
        this._emitDiagnostic('continuous-limit-ended', {
          reason: 'end-chapter-limit',
          endChapterIndex: this.endChapterIndex
        });
        this.onChapterEnd?.({
          reason: 'continuous-limit',
          endChapterIndex: this.endChapterIndex
        });
        return;
      }
    }
    this._emitDiagnostic('ended');
    this.onChapterEnd?.();
  }

  _handleError() {
    this._setBuffering(false);
    this._emitDiagnostic('error', {
      errorCode: Number(this.audio.error?.code) || 0
    });
    if (this._isLoading) return;
    this._forgetFailedHlsSession();
    // A mid-playback media error is recovered by reloading at the listener's
    // position; carry it so recovery does not read a reset element.
    this.onError?.(Object.assign(this._audioError(), this._recoveryPosition()));
  }

  _handleNativePlay(event) {
    if (this.audio.paused) return;
    if (event?.type === 'playing') this._setBuffering(false);
    this._clearChapterAdvancePlayWatchdog();
    this.audio.autoplay = false;
    const wasPlaying = this._isPlaying;
    const reason = this._playReason || 'external';
    this._playReason = null;
    this._pauseReason = null;
    this._isPlaying = true;
    this._abortHeldChapterFetch();
    // Watch for silent death only while audio is actually meant to be running.
    if (!this._stallWatchdog) this._startStallWatchdog();
    this._emitDiagnostic(event?.type || 'playing', { reason });
    if (wasPlaying && reason === 'external') return;
    this.onPlaybackChange?.(true, { reason });
  }

  _handleNativePause() {
    if (!this.audio.paused) return;
    this._setBuffering(false);
    if (this.audio.ended) return;
    this._cancelPlaybackStart();
    this._isPlaying = false;
    this._stopStallWatchdog();
    const reason = this._pauseReason || 'external';
    this._pauseReason = null;
    this._emitDiagnostic('pause', { reason });
    if (reason !== 'source-change') this._holdPausedChapter();
    this.onPlaybackChange?.(false, { reason });
  }

  async play() {
    if (this._awaitingBoundaryPrewarm) {
      this._isPlaying = true;
      if (this._advanceToPrewarmedChapter()) return;
      // The same target the boundary wait chose: sections without narration
      // are skipped, so the in-flight chapter need not be the adjacent one.
      if (this._prewarmInFlight !== this._nextPlayableChapterIndex()) {
        this._finishEndedWithoutPrewarm();
        return;
      }
      this.audio.autoplay = true;
      this._armBoundaryPrewarmTimeout();
      return;
    }
    if (this._isLoading || !this._readySource) {
      const error = new Error('Playback source is not ready');
      error.code = 'SOURCE_NOT_READY';
      throw error;
    }
    this._cancelPlaybackStart();
    this._abortHeldChapterFetch();
    if (!this.audio.ended && this._streamLostItsBuffer()) this._switchToHeldChapter(this.getCurrentTime());
    const playRevision = this._playRevision;
    const generation = this._generation;
    this._pauseReason = null;
    this._playReason = 'app';
    this._isPlaying = true;
    // play() on an ended element restarts it from the beginning, so the end
    // time is not where progress is measured from.
    // A copy that has just taken over still has to seek to its position.
    const startTime = this._pendingChapterTime
      ?? (this.audio.ended ? 0 : Number(this.audio.currentTime) || 0);
    const alreadyPlaying = !this.audio.paused && this.audio.readyState >= 3;
    const wait = waitForMediaEvents(this.audio, {
      resolveEvents: ['playing'],
      rejectEvents: ['error'],
      timeoutMs: this.playTimeoutMs,
      timeoutError: () => Object.assign(
        new Error(`Audio did not start within ${Math.ceil(this.playTimeoutMs / 1000)} seconds`),
        { code: 'MEDIA_PLAY_TIMEOUT' }
      ),
      eventError: () => this._audioError(),
      cancelledError: () => new LifecycleCancelledError('Playback start cancelled')
    });
    this._playWait = wait;
    let progressWait = null;
    // Observe the event wait immediately. audio.play() can reject before the
    // next await, and teardown must not turn cancellation of this sibling
    // promise into an unhandled rejection.
    wait.promise.catch(() => {});
    try {
      const nativePlay = Promise.resolve(this.audio.play());
      nativePlay.catch(() => {});
      await Promise.race([nativePlay, wait.promise]);
      // Native play() also resolves when audio is already running, in which
      // case no new `playing` event is required. Progress below still confirms
      // that the successful start actually produces advancing audio.
      if (!alreadyPlaying) await wait.promise;
      if (playRevision !== this._playRevision) throw new LifecycleCancelledError('Playback start cancelled');
      // Any other restart or seek the platform applied while starting moves
      // the baseline back with it.
      progressWait = this._waitForPlaybackProgress(
        Math.min(startTime, Number(this.audio.currentTime) || 0)
      );
      this._playProgressWait = progressWait;
      progressWait.promise.catch(() => {});
      await progressWait.promise;
    } catch (error) {
      if (playRevision === this._playRevision && generation === this._generation) {
        // A deadline only settles our promise; the native play request can
        // still start when delayed media arrives. Cancel that request before
        // reporting failure so it cannot revive audio behind recovery or Pause.
        this.pause();
        this._playReason = null;
        this.onPlaybackChange?.(false, { reason: 'app', error });
      }
      throw error;
    } finally {
      wait.cancel();
      if (this._playWait === wait) this._playWait = null;
      progressWait?.cancel();
      if (this._playProgressWait === progressWait) this._playProgressWait = null;
      if (playRevision === this._playRevision) this._playReason = null;
    }
  }

  _cancelPlaybackStart() {
    this._playRevision++;
    this._playWait?.cancel();
    this._playProgressWait?.cancel();
  }

  pause(reason = 'app') {
    this._cancelPlaybackStart();
    this._clearBoundaryPrewarmTimeout();
    this._clearChapterAdvancePlayWatchdog();
    this._setBuffering(false);
    this._isPlaying = false;
    this._pauseReason = reason;
    if (reason !== 'source-change') this.audio.autoplay = false;
    this.audio.pause();
  }
  get isPlaying() { return this._isPlaying && !this.audio.paused; }
  get isRelocating() { return this._relocation !== null; }
  get willResumeAfterSeek() { return this._relocation?.resumeRevision === this._playRevision; }
  get isAwaitingChapterAdvance() { return this._awaitingBoundaryPrewarm && this._isPlaying; }
  _streamTimeForChapterTime(seconds) {
    // Estimates describe the UI timeline; they cannot bound an actual seek.
    // Only measured chapter duration or finite media metadata can do that.
    const duration = this.isContinuous
      ? Number(this._timelineDurations.get(this.chapterIndex))
      : this.getTotalTime();
    const requested = Math.max(0, Number(seconds) || 0);
    const chapterTime = Number.isFinite(duration) && duration > 0
      ? Math.min(requested, duration) : requested;
    const streamTime = this._streamOffsetForChapter(this.chapterIndex)
      + chapterTime
      - (this.chapterIndex === this.startChapterIndex ? this.streamStartOffset : 0);
    return { chapterTime, streamTime };
  }

  /**
   * Relocate without awaiting anything, or report that it is not possible.
   *
   * Callers running inside a user-activation window (a tap, a lock-screen
   * control) must not await before audio.play(), so they use this and degrade
   * when it returns false rather than reloading the source.
   *
   * @returns {boolean} true when the position was applied.
   */
  trySeekSync(seconds) {
    if (this._isLoading) return false;
    const { streamTime } = this._streamTimeForChapterTime(seconds);
    if (this.isContinuous && !this._canSeekTo(streamTime)) {
      return this._switchToHeldChapter(Math.max(0, Number(seconds) || 0));
    }
    if (this._pendingChapterTime !== null) {
      this._pendingChapterTime = Math.max(0, streamTime);
      return true;
    }
    // Browsers fire 'seeking' as a later task; clear the high-water mark now so
    // the synchronous time update below cannot read the jump as a reset.
    this._resetProgressMark();
    this.audio.currentTime = Math.max(0, streamTime);
    this._handleTimeUpdate();
    return true;
  }

  /**
   * Did this continuous source already open at exactly this chapter position?
   *
   * If so skip the follow-up seek. Reassigning media time zero can stall a
   * native HLS stream that already starts at the correct position.
   *
   * Only ever true for a continuous transport; a finite chapter file is freely
   * seekable and its seek is both cheap and necessary.
   */
  openedAtOffset(chapterIndex, seconds) {
    if (!this.isContinuous) return false;
    if (this.chapterIndex !== chapterIndex || this.startChapterIndex !== chapterIndex) return false;
    const target = Number(seconds);
    if (!Number.isFinite(target)) return false;
    return Math.abs(this.requestedStartOffset - target) < 0.01;
  }

  /**
   * @param {number} seconds Target position within the current chapter.
   * @param {{allowReload?: boolean}} [options] `allowReload: false` forbids
   *   replacing the media source, which would both close an iOS activation
   *   window and mint a new server session. Used by Smart Rewind.
   * @returns {Promise<boolean>} whether the position was applied.
   */
  async seek(seconds, options = {}) {
    const allowReload = options.allowReload !== false;
    const { chapterTime, streamTime } = this._streamTimeForChapterTime(seconds);
    if (this.isRelocating) {
      if (!allowReload) return false;
      // Before src changes the original buffer is still usable. Cancel the
      // outstanding request before seeking into it, or its response wins.
      const original = this._relocation.original;
      if (original && original.endChapterIndex === this.endChapterIndex
          && !this.audio.error && this._canSeekTo(streamTime)) {
        const resume = this.willResumeAfterSeek;
        this._generation++;
        this._cancelRunwayPreparation();
        this._relocation = null;
        this._isLoading = false;
        this._attach();
        this._commitReadySource();
        this._startTimelinePolling();
        this.audio.currentTime = streamTime;
        this._handleTimeUpdate();
        this.onReady?.();
        if (resume) await this.play();
        return true;
      }
    }
    if (this.isContinuous && !this.isRelocating && !this._canSeekTo(streamTime)
        && this._switchToHeldChapter(chapterTime)) return true;
    if (this.isContinuous && (this.isRelocating || !this._canSeekTo(streamTime))) {
      if (!allowReload) return false;
      await this._reloadContinuousAtOffset(chapterTime);
      return true;
    }
    if (this._pendingChapterTime !== null && !this._isLoading) {
      // A copy that has just taken over applies its position with its metadata.
      this._pendingChapterTime = Math.max(0, streamTime);
      return true;
    }
    this._resetProgressMark();
    this.audio.currentTime = Math.max(0, streamTime);
    this._handleTimeUpdate();
    return true;
  }
  async seekToChunk(_chunkIndex, chunkTime = 0) { await this.seek(chunkTime); }
  async skip(seconds) {
    await this.seek(this.getCurrentTime() + Number(seconds || 0));
  }

  async setContinuousEndChapter(endChapterIndex = null) {
    const normalized = endChapterIndex === null || endChapterIndex === undefined
      ? null
      : this._normalizeEndChapter(endChapterIndex, this.chapterIndex);
    if (normalized === this.endChapterIndex) return;
    this.endChapterIndex = normalized;
    if (!this.isContinuous || !this.activeSource || this.audio.ended) return;
    await this._reloadContinuousAtOffset(this.getCurrentTime());
  }

  _canSeekTo(streamTime) {
    if (!Number.isFinite(streamTime) || streamTime < 0) return false;
    const tolerance = 0.05;
    try {
      for (let index = 0; index < this.audio.buffered.length; index++) {
        if (
          streamTime >= this.audio.buffered.start(index) - tolerance
          && streamTime <= this.audio.buffered.end(index) + tolerance
        ) {
          return true;
        }
      }
    } catch {}
    return Math.abs(streamTime - Number(this.audio.currentTime)) <= tolerance;
  }

  async _reloadContinuousAtOffset(chapterTime) {
    // The element is deliberately paused while preparing a replacement.
    // Repeated skips inherit listening intent until an explicit pause.
    const wasPlaying = this.isRelocating ? this.willResumeAfterSeek : !this.audio.paused;
    const resumeRevision = this._playRevision;
    const original = this._readySource || this._relocation?.original;
    const generation = ++this._generation;
    this._invalidateReadySource();
    this._relocation = { original, resumeRevision: wasPlaying ? resumeRevision : null };
    this._cancelRunwayPreparation();
    const encodedBookId = encodeURIComponent(this.bookId);
    let tierQuery = this._narrationQuery();
    let wait = null;
    let relocated = false;
    this._detach();
    this.audio.pause();
    this._isLoading = true;
    this._pendingChapterTime = Math.max(0, Number(chapterTime) || 0);
    try {
      this.onTimeUpdate?.(this.getPosition());
      // A seek outside the native buffer opens a new server-side transport.
      // Prepare the exact offset first; otherwise a cold target correctly
      // returns 425 and the app has to recover from a failure it could avoid.
      if (this.preparePlaybackRunway && this.fetch) {
        const runway = await this._waitForPlaybackRunway({
          encodedBookId,
          chapterIndex: this.chapterIndex,
          tierQuery,
          startOffsetSeconds: chapterTime,
          endChapterIndex: this.endChapterIndex,
          generation
        });
        if (generation !== this._generation) {
          throw new LifecycleCancelledError('Seek preparation cancelled');
        }
        if (runway?.servedTier === 'instant' || runway?.servedTier === 'premium') {
          this.servedTier = runway.servedTier;
          this.voiceId = runway.voiceId || this.voiceId;
          tierQuery = this._narrationQuery();
        }
      }

      const candidate = this._continuousCandidates(
        encodedBookId,
        this.chapterIndex,
        tierQuery,
        chapterTime,
        this.endChapterIndex
      )[0];
      this.startChapterIndex = this.chapterIndex;
      this.streamStartOffset = chapterTime;
      this.requestedStartOffset = chapterTime;
      this.playbackSessionId = candidate.sessionId;
      this.continuousTransport = candidate.transport || 'progressive';
      this._timelineDurations.clear();
      this._attach();
      wait = waitForMediaEvents(this.audio, {
        resolveEvents: ['loadedmetadata', 'canplay'],
        rejectEvents: ['error'],
        timeoutMs: this.loadTimeoutMs,
        timeoutError: () => Object.assign(new Error('Seek transport timed out'), {
          code: 'MEDIA_LOAD_TIMEOUT'
        }),
        eventError: () => this._audioError(),
        cancelledError: () => new LifecycleCancelledError('Seek cancelled')
      });
      this._loadWait = wait;
      this._relocation.original = null;
      this.audio.src = candidate.url;
      this.activeSource = candidate.url;
      this._emitDiagnostic('source-reload', {
        sourceKind: candidate.transport,
        reason: 'nonseekable-offset',
        chapterTime
      });
      this.audio.load();
      this._applyPlaybackRate();

      // Re-read the captured intent after preparation. A user pause owns a
      // newer revision and must prevent this replacement from auto-resuming.
      const resumeAfterLoad = wasPlaying && resumeRevision === this._playRevision;
      const nativePlay = resumeAfterLoad ? Promise.resolve(this.audio.play()) : null;
      nativePlay?.catch(() => {});
      await wait.promise;
      if (generation !== this._generation) {
        throw new LifecycleCancelledError('Seek cancelled');
      }
      this._applyPlaybackRate();
      // A user can pause while the replacement resource is still loading.
      // The play() issued above belongs to the old intent. Do not await or
      // revive it after pause; keep the newly loaded source ready and paused.
      if (nativePlay && resumeRevision === this._playRevision) {
        const playWait = waitForMediaEvents(this.audio, {
          timeoutMs: this.playTimeoutMs,
          timeoutError: () => Object.assign(new Error('Seek playback did not start in time'), {
            code: 'MEDIA_PLAY_TIMEOUT'
          }),
          cancelledError: () => new LifecycleCancelledError('Seek playback cancelled')
        });
        this._playWait = playWait;
        playWait.promise.catch(() => {});
        try {
          await Promise.race([nativePlay, playWait.promise]);
        } catch (error) {
          // pause() owns a newer playback intent. A rejected pending play()
          // from that pause must not turn a loaded seek into a source error.
          if (generation === this._generation && resumeRevision === this._playRevision) {
            // A timed-out native play() may still settle later. Stop its media
            // element now so it cannot start after recovery reports failure.
            this.audio.autoplay = false;
            this.pause('source-change');
            throw error;
          }
        } finally {
          playWait.cancel();
          if (this._playWait === playWait) this._playWait = null;
        }
      }
      // A replacement chapter may have started while play() was pending.
      // Do not pause its media element or publish the old seek as ready.
      if (generation !== this._generation) {
        throw new LifecycleCancelledError('Seek cancelled');
      }
      if (resumeRevision !== this._playRevision) {
        this.audio.pause();
        this._isPlaying = false;
      }
      this._commitReadySource();
      this._startTimelinePolling();
      this._handleTimeUpdate();
      relocated = true;
    } catch (error) {
      if (generation === this._generation && !error?.cancelled) {
        const failure = this._relocationFailure(error, chapterTime);
        this._emitDiagnostic('source-reload-failed', {
          chapterTime,
          reason: failure.code
        });
        this.onError?.(failure, { pausedSeek: !wasPlaying || resumeRevision !== this._playRevision });
        throw failure;
      }
      throw error;
    } finally {
      if (wait && this._loadWait === wait) this._loadWait = null;
      if (generation === this._generation) {
        this._isLoading = false;
        this._relocation = null;
      }
    }
    if (relocated && generation === this._generation) this.onReady?.();
  }
  async seekToPercent(percent) { await this.seek((Math.max(0, Math.min(100, percent)) / 100) * this.getTotalTime()); }
  _relocationFailure(error, chapterTime) {
    const nativeCode = error?.code;
    const wrap = () => {
      const failure = new Error(error?.message || 'Audio seek failed', { cause: error });
      // Preserve AbortError and other native identities for callers that use
      // the name, while retaining the stable recovery code used by the app.
      failure.name = error?.name || 'Error';
      failure.code = typeof nativeCode === 'string' && nativeCode
        ? nativeCode
        : 'MEDIA_RELOCATE_FAILED';
      if (nativeCode !== undefined && nativeCode !== failure.code) {
        failure.nativeCode = nativeCode;
      }
      if (error?.cancelled) failure.cancelled = true;
      failure.recoverable = true;
      failure.chapterIndex = this.chapterIndex;
      failure.chapterTime = chapterTime;
      return failure;
    };

    // DOMException.code is a read-only numeric legacy value. Assigning the
    // app's recovery code to it throws and hides the original media failure.
    if (!error || typeof error !== 'object' || typeof nativeCode === 'number') {
      return wrap();
    }
    try {
      error.code = nativeCode || 'MEDIA_RELOCATE_FAILED';
      error.recoverable = true;
      error.chapterIndex = this.chapterIndex;
      error.chapterTime = chapterTime;
      return error;
    } catch {
      return wrap();
    }
  }
  _applyPlaybackRate() {
    const rate = Number(this.playbackRate);
    if (!Number.isFinite(rate) || rate <= 0) return;
    // defaultPlaybackRate is what a newly committed resource inherits.
    this.audio.defaultPlaybackRate = rate;
    this.audio.playbackRate = rate;
  }
  setSpeed(rate) { this.playbackRate = rate; this._applyPlaybackRate(); }
  setVolume(volume) { this._volume = Math.max(0, Math.min(1, volume)); this.audio.volume = this._volume; }
  getVolume() { return this._volume; }
  getBufferRunway() { return this._bufferRunway(); }
  getCurrentTime() {
    if (this._pendingChapterTime !== null) return this._pendingChapterTime;
    return this._chapterAtStreamTime(this._effectiveStreamTime()).chapterTime;
  }
  getTotalTime() {
    if (this.isContinuous) return this._estimatedDuration(this.chapterIndex);
    if (this._pendingChapterTime !== null) return this._estimatedDuration(this.chapterIndex);
    if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) return this.audio.duration;
    return this._estimatedDuration(this.chapterIndex);
  }
  getProgressPercent() {
    const total = this.getTotalTime();
    return total > 0 ? Math.min(100, (this.getCurrentTime() / total) * 100) : 0;
  }
  getPosition() {
    const currentTime = this.getCurrentTime();
    const totalTime = this.getTotalTime();
    return {
      chunk: 0,
      chunkIndex: 0,
      chunkTime: currentTime,
      chunkDuration: totalTime,
      currentTime,
      totalTime,
      totalEstimatedTime: currentTime,
      progressPercent: this.getProgressPercent(),
      totalChunks: 1,
      isPlaying: this.isPlaying,
      backend: this.backend,
      source: this.activeSource,
      servedTier: this.servedTier,
      voiceId: this.voiceId,
      chapterIndex: this.chapterIndex,
      streamTime: Number(this.audio.currentTime) || 0,
      continuous: this.isContinuous
    };
  }
  cancelPendingLoad({ releaseSource = false } = {}) {
    if (releaseSource) this.releaseWarmStart();
    this._generation++;
    this._isLoading = false;
    this._invalidateReadySource();
    this._cancelRunwayPreparation();
    this._releasePrewarm();
    this._releaseHeldChapter();
    this.pause();
    this._detach();
    if (releaseSource) {
      this.audio.removeAttribute('src');
      this.audio.load();
      this.activeSource = null;
      this._revokeObjectUrl(this._activeObjectUrl);
    }
  }
  dispose() {
    this.releaseWarmStart();
    this.cancelPendingLoad();
    this.audio.removeAttribute('src');
    this.audio.load();
    this._releasePrewarm();
    this._revokeObjectUrl(this._activeObjectUrl);
  }
  destroy() { this.dispose(); }
}
