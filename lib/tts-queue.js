/**
 * TTS Generation Queue with Concurrency Control
 * 
 * Manages Edge TTS generation requests with priority scheduling,
 * concurrency limiting, and status tracking.
 */

const { createKokoroAccelerator } = require('./kokoro-accelerator');
const { EventEmitter } = require('events');
const { EdgeTTS } = require('node-edge-tts');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const { spawn, execFile } = require('child_process');
const path = require('path');
const { buildMasteringArgs, measureStaticNoiseProfile } = require('./audio-quality');
const { isRecoverableNanoFailure, recoverNanoSynthesis, removeAbandonedNanoRecovery } = require('./nano-synthesis-recovery');
const { removeAbandonedPartFiles } = require('./abandoned-temp-files');
const TtsEngineAdapterRegistry = require('./tts-engine-adapters');
const {
  adaptNarrationForEngine,
  createEngineAdapterRegistry,
  ENGINE_DEFINITIONS,
  edgeVoiceForLanguage,
  engineTextLimits,
  kokoroLanguage,
  getKokoroAudioFormat,
  getChatterboxAudioFormat
} = TtsEngineAdapterRegistry;
const {
  isKokoroVoice,
  getKokoroVoiceName
} = require('./kokoro-tuning');
const {
  isChatterboxVoice,
  getChatterboxVoiceName
} = require('./chatterbox-tuning');
const { prepareTtsText, isSpeakableText } = require('./tts-text');
const { synthesizeEdgeTts } = require('./abortable-edge-tts');
const { outputFormatFromPath } = require('./tts-output-format');
const { GENERATION_PRIORITY } = require('./audio-generation-intent');
const { NarrationArtifactCache } = require('./narration-artifact-cache');
const { narrationRenderRecipe } = require('./narration-render-recipe');

// Unique temp path per writer so concurrent generations for the same
// outputPath never truncate each other's temp file (Sol agree #2).
let partCounter = 0;
function uniquePartPath(outputPath, suffix = '.part') {
  const rand = crypto.randomBytes(4).toString('hex');
  return `${outputPath}.${process.pid}.${rand}.${++partCounter}${suffix}`;
}

// Priority weights — lower number = higher priority
const PRIORITY_ORDER = {
  [GENERATION_PRIORITY.IMMEDIATE]: 0,
  [GENERATION_PRIORITY.NEXT]: 1,
  [GENERATION_PRIORITY.LOOKAHEAD]: 2,
  [GENERATION_PRIORITY.DOWNLOAD]: 3,
  [GENERATION_PRIORITY.BACKGROUND]: 4
};

// Kept for callers of the old helpers; the engine adapters own the rules.
function getVoiceForLanguage(language, overrideVoice) {
  const selected = edgeVoiceForLanguage(language, overrideVoice);
  return { voice: selected.voice, lang: selected.language };
}

function getSettings() {
  try {
    const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
    const settingsPath = path.join(dataDir, 'settings.json');
    return JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
  } catch {
    return {};
  }
}

function getKokoroVoice(voiceId) {
  return isKokoroVoice(voiceId) ? getKokoroVoiceName(voiceId) : 'af_heart';
}

function getKokoroLanguage(language, voice) {
  return kokoroLanguage(language, voice);
}

// Bounded memory for generation-time noise validation records; an evicted
// record only costs one repeat analysis when that chunk is opened for playback.
const MAX_NOISE_VALIDATED_OUTPUTS = 4096;
// Marker publication is two small renames; a short bounded retry absorbs a
// transient filesystem hiccup without holding the GPU lane for long.
const VERIFIED_PUBLISH_ATTEMPTS = 3;
const VERIFIED_PUBLISH_RETRY_MS = 50;
// Rendered chunks that may be mastering while another holds the engine. More
// would only mean mastering is the slower stage; the engine then waits for it.
const MAX_MASTERING_JOBS = 2;

/**
 * Conservative floor for how short a chunk's audio can plausibly be. Real
 * narration runs ~12–18 chars/second; 45 chars/second is ~3x faster than
 * fast speech, so anything under it means the model collapsed mid-generation
 * (observed Chatterbox failure: a few seconds of speech, then silence).
 * Clamped low for tiny heading chunks where rate estimates are meaningless.
 */
function minExpectedChunkSeconds(text) {
  return Math.max(0.4, String(text || '').length / 45);
}

/**
 * Conservative ceiling for how long a chunk's speech can plausibly run — the
 * mirror image of the floor above. Nominal narration is ~15 chars/second
 * (scripts/benchmark-first-audio.js CHARS_PER_SECOND); slow audiobook pacing
 * is ~10. 5 chars/second is 3x slower than nominal and 2x slower than slow,
 * so anything above it means the model looped or babbled instead of
 * stopping. CJK scripts carry a word per character and are read at ~4
 * chars/second, so each such character counts as four Latin ones. The 8 s
 * floor keeps tiny heading chunks, where rate estimates are meaningless, from
 * tripping on the breath and trailing silence the mastering trim leaves.
 */
const CJK_CHARACTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function maxExpectedChunkSeconds(text) {
  let units = 0;
  for (const character of String(text || '')) units += CJK_CHARACTER.test(character) ? 4 : 1;
  return Math.max(8, units / 5);
}

/**
 * Judge one rendered take. Trailing padding is silence that mastering appends
 * after the speech (a final chunk carries CHAPTER_PAUSE_MS, 5 s), so it is
 * subtracted before either bound is applied — otherwise a take with no speech
 * at all passes the floor for anything up to 225 characters. A take whose
 * duration could not be measured is not evidence of good audio either; it
 * spends a validation attempt like any other rejected take.
 */
function judgeRenderedTake({ text, measuredDuration, noiseProfile, padEndMs = 0 }) {
  if (measuredDuration === null) {
    return { accepted: false, unverifiable: true, measuredDuration: null, speechSeconds: null, noiseProfile };
  }
  const speechSeconds = Math.max(0, measuredDuration - Math.max(0, Number(padEndMs) || 0) / 1000);
  const truncated = speechSeconds < minExpectedChunkSeconds(text);
  const overlong = speechSeconds > maxExpectedChunkSeconds(text);
  const staticNoise = Boolean(noiseProfile?.staticNoise);
  return {
    accepted: !truncated && !overlong && !staticNoise,
    unverifiable: false,
    measuredDuration,
    speechSeconds,
    noiseProfile,
    truncated,
    overlong,
    staticNoise
  };
}

function describeRejectedTake(verdict, text) {
  if (verdict.unverifiable) return 'duration could not be verified';
  if (verdict.staticNoise) return `noise-only spectral profile ${verdict.noiseProfile.meanSpectralFlatness.toFixed(3)}`;
  if (verdict.truncated) {
    return `${verdict.speechSeconds.toFixed(1)}s for ${text.length} chars, expected >= ${minExpectedChunkSeconds(text).toFixed(1)}s`;
  }
  return `${verdict.speechSeconds.toFixed(1)}s for ${text.length} chars, expected <= ${maxExpectedChunkSeconds(text).toFixed(1)}s`;
}

/** Error for a take that failed every validation attempt. Codes drive Nano recovery. */
function rejectedTakeError(label, verdict, text) {
  if (verdict.unverifiable) {
    return Object.assign(new Error(`${label} duration could not be verified`), { code: 'AUDIO_UNVERIFIED' });
  }
  if (verdict.staticNoise) {
    return Object.assign(new Error(
      `${label} produced static audio (spectral flatness ${verdict.noiseProfile.meanSpectralFlatness.toFixed(3)})`
    ), { code: 'NANO_AUDIO_STATIC' });
  }
  if (verdict.truncated) {
    return Object.assign(new Error(
      `${label} produced truncated audio (${verdict.speechSeconds.toFixed(1)}s for ${text.length} chars)`
    ), { code: 'NANO_AUDIO_SHORT' });
  }
  return Object.assign(new Error(
    `${label} produced overlong audio (${verdict.speechSeconds.toFixed(1)}s for ${text.length} chars)`
  ), { code: 'AUDIO_OVERLONG' });
}

/**
 * ffmpeg args for the single WAV->playback-audio processing pass every HTTP-engine
 * chunk goes through (pure function so tests can assert the chain):
 *   1. Trim leading/trailing silence only — the areverse pair trims the tail
 *      with the same start-side filter; start_silence keeps a short natural
 *      breath and internal pauses are untouched.
 *   2. Apply a stable engine calibration gain plus true-peak limiting so
 *      short chunks do not make independent loudness decisions.
 *   3. Optional deterministic paragraph pause (after trimming, so the pause
 *      length doesn't depend on whatever trailing silence the model emitted).
 *   4. Resample to the engines' native 24kHz and encode the configured mono
 *      playback format. Changing anything here needs an AUDIO_PIPELINE_VERSION
 *      bump in lib/tts-engine-profile.js.
 */
function buildChunkEncodeArgs({ partPath, padEndMs = 0, outputFormat = null } = {}) {
  return buildMasteringArgs({ inputFormat: 'wav', outputPath: partPath, outputFormat, padEndMs });
}

function isWavBuffer(buffer) {
  return buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WAVE';
}

function isLikelyMp3Buffer(buffer) {
  return buffer.length >= 3 && (
    buffer.subarray(0, 3).toString('ascii') === 'ID3' ||
    (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
  );
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function abortError(message = 'TTS generation cancelled') {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/**
 * Whether a job's output has already been rendered. Zero-length counts as
 * absent: a truncated file from an interrupted write is not reusable audio.
 */
async function outputAlreadyRendered(outputPath) {
  if (!outputPath) return false;
  try {
    const stat = await fsp.stat(outputPath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Reject only artifacts that are far too small to contain the requested
 * narration. The floor assumes 12 kbit/s, below every supported playback
 * format, so it catches interrupted nonempty writes without making cache
 * reuse depend on an ffprobe process for every chunk after restart.
 */
async function artifactOutputHasPlausibleSize(artifact) {
  const outputPath = artifact?.outputPath;
  if (!outputPath) return false;
  try {
    const stat = await fsp.stat(outputPath);
    if (!stat.isFile() || stat.size <= 0) return false;
    const minimumSeconds = minExpectedChunkSeconds(artifact.render?.text);
    const minimumBytes = Math.ceil(minimumSeconds * 12_000 / 8);
    return stat.size >= minimumBytes;
  } catch {
    return false;
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function abortableSleep(ms, signal) {
  if (!signal) return sleep(ms);
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(done, ms);
    const onAbort = () => done(abortError());
    function done(error) {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isTransientHttpTtsStatus(status) {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}

const SHORT_RETRY_MS = 5000;

class TTSQueue extends EventEmitter {
  /**
   * @param {Object} options
   * @param {number} [options.maxConcurrent=2] - Max simultaneous TTS generations
   * @param {string} [options.cacheDir] - Cache directory (informational; outputPath is per-job)
   * @param {number} [options.timeout=120000] - Per-job timeout in ms
   * @param {string} [options.defaultVoice='kokoro:am_michael'] - Voice used when settings are empty
   * @param {() => number} [options.maxConcurrentProvider] - Dynamic concurrency limit
   * @param {{run: Function}} [options.generationScheduler] - Shared admission
   *   scheduler for GPU-backed engines across queue instances
   */
  constructor(options = {}) {
    super();
    this.maxConcurrent = options.maxConcurrent || 2;
    this.cacheDir = options.cacheDir || null;
    this._nanoRecoveryCleanup = this.cacheDir
      ? removeAbandonedNanoRecovery(this.cacheDir).catch(error => {
          console.warn(`[tts-queue] Nano scratch cleanup failed: ${error.message}`);
          return 0;
        })
      : Promise.resolve(0);
    // Unique per-writer temps (uniquePartPath here, concat temps in
    // ChunkedTTS) left by a crash or shutdown deadline; live owners are kept.
    this._partFileCleanup = this.cacheDir
      ? removeAbandonedPartFiles(this.cacheDir).catch(error => {
          console.warn(`[tts-queue] Abandoned temp cleanup failed: ${error.message}`);
          return 0;
        })
      : Promise.resolve(0);
    this.timeout = options.timeout || 120000;
    this.defaultVoice = options.defaultVoice || 'kokoro:am_michael';
    this.maxConcurrentProvider = options.maxConcurrentProvider || null;
    this.generationScheduler = options.generationScheduler || null;
    this.lookaheadBurst = Math.max(1, Number(options.lookaheadBurst) || 4);
    this.downloadMaxWaitMs = Math.max(1, Number(options.downloadMaxWaitMs) || 30000);
    this.foregroundBookTtlMs = Math.max(1000, Number(options.foregroundBookTtlMs) || 45000);
    this.now = options.now || Date.now;
    this.accelerator = createKokoroAccelerator({ now: this.now, timeout: Math.min(this.timeout, 12000) });
    this.edgeTtsRunner = options.edgeTtsRunner || synthesizeEdgeTts;
    // outputPath -> { size, mtimeMs } of outputs that passed noise validation.
    this._noiseValidatedOutputs = new Map();
    this.engineAdapters = options.engineAdapters || createEngineAdapterRegistry({ queue: this });
    this.artifactCache = options.artifactCache || (
      this.cacheDir ? new NarrationArtifactCache(this.cacheDir) : null
    );

    // Queue state
    // Abort signal of a synthesizing job -> frees its engine slot early.
    this._engineReleases = new WeakMap();
    this._queue = [];         // pending jobs, kept sorted by priority
    this._active = new Map(); // jobId -> job (currently generating)
    this._jobs = new Map();   // jobId -> job (all known jobs for lookup)
    this._jobsByOutputPath = new Map();
    this._completedCount = 0;
    this._consecutiveLookahead = 0;
    this._foregroundBookId = '';
    this._foregroundBookExpiresAt = 0;
    // Book ids in the order the reader asked for, most wanted first. Empty by
    // default, and consulted only to break ties *within* one priority band —
    // see _takeNextQueuedJob(). It never promotes speculative work above
    // interactive work, so a reordered backlog cannot delay live playback.
    this._bookOrder = [];

    // Finished jobs are retained (text dropped) so late waitFor()/getStatus()
    // calls still resolve, but only up to this cap — beyond it the oldest
    // finished jobs are evicted so _jobs can't grow without bound.
    this._finishedJobIds = [];
    this._maxFinishedJobs = options.maxFinishedJobs || 500;
  }

  /**
   * Retire a finished (complete/error) job: drop its text payload and evict
   * the oldest finished jobs beyond the retention cap.
   * @private
   */
  _retireJob(job) {
    job.text = null;
    job.narration = null;
    job.activity = null;
    job.artifact = null;
    this._finishedJobIds.push(job.id);
    while (this._finishedJobIds.length > this._maxFinishedJobs) {
      this._jobs.delete(this._finishedJobIds.shift());
    }
  }

  /**
   * Enqueue a TTS generation job.
   * Returns the job id immediately (the promise resolves right away with the id).
   * Listen for 'complete' / 'error' events, or use waitFor(jobId) to await completion.
   * 
   * @param {Object} params
   * @param {string} params.text - Text to convert
   * @param {string} params.outputPath - Destination audio file path
   * @param {string} [params.language='en'] - Language code
   * @param {string} [params.priority='background'] - 'immediate' | 'next' | 'lookahead' | 'download' | 'background'
   * @param {string} [params.voice] - Voice snapshot for this job
   * @param {number} [params.padEndMs=0] - Trailing silence (ms) appended to the
   *   encoded chunk (paragraph pause for paragraph-final chunks)
   * @param {{bookId: string, chapterIndex: number, chunkIndex?: number}} [params.activity]
   *   User-facing identity for live queue activity. Narration text and engine
   *   details are deliberately excluded from this metadata.
   * @param {AbortSignal} [params.signal] - Cancels cache resolution before a job exists
   * @returns {Promise<string>} Resolves immediately with jobId
   */
  async enqueue({
    text,
    outputPath,
    language = 'en',
    priority = 'background',
    voice = null,
    padEndMs = 0,
    narration = null,
    activity = null,
    materializationLimit = null,
    // Chunk output paths are variant-scoped, so an existing artifact is
    // already the right audio for this job. The canonical artifact cache adds
    // the finer per-render fingerprint used across compatible variants.
    // Callers that mean "render this again" leave this off.
    reuseExistingOutput = false,
    signal = null
  }) {
    throwIfAborted(signal);
    if (String(voice || getSettings().voice || this.defaultVoice).startsWith('moss-nano:')) {
      // Validate before cache reuse or cancellation can touch this job's path.
      // Keep the caller's equivalent path spelling for existing queue lookups.
      await this._resolveNanoOutputPath(outputPath);
      throwIfAborted(signal);
    }
    let existing = this._liveJobForOutput(outputPath);
    while (existing?._cancelRequested) {
      await existing._completionPromise?.catch(() => {});
      throwIfAborted(signal);
      existing = this._liveJobForOutput(outputPath);
    }
    if (existing) {
      this._addActivityClaim(existing, activity, priority);
      if (this._isHigherPriority(priority, existing.priority)) {
        this.prioritize(existing.id, priority);
      }
      return existing.id;
    }
    let artifact = null;
    if (reuseExistingOutput) {
      try {
        artifact = this._artifactDescriptor({
          text,
          outputPath,
          language,
          voice,
          padEndMs,
          narration,
          activity
        });
      } catch (error) {
        const selected = voice || getSettings().voice || this.defaultVoice;
        if (this.engineAdapters.resolve(selected).id === 'moss-nano') throw error;
        console.warn(`[tts-queue] Selective narration cache recipe failed: ${error.message}`);
      }
    }
    const artifactReady = artifact
      ? await this._resolveArtifact(artifact, signal)
      : false;
    throwIfAborted(signal);
    let raced = this._liveJobForOutput(outputPath);
    while (raced?._cancelRequested) {
      await raced._completionPromise?.catch(() => {});
      throwIfAborted(signal);
      raced = this._liveJobForOutput(outputPath);
    }
    if (raced) {
      this._addActivityClaim(raced, activity, priority);
      if (this._isHigherPriority(priority, raced.priority)) {
        this.prioritize(raced.id, priority);
      }
      return raced.id;
    }
    throwIfAborted(signal);
    if (!artifactReady && Number.isInteger(materializationLimit) && materializationLimit > 0 && activity) {
      const liveForChapter = [...this._active.values(), ...this._queue].filter(job =>
        this._activityClaims(job).some(claim =>
          claim.bookId === activity.bookId &&
          claim.chapterIndex === activity.chapterIndex &&
          claim.variantKey === activity.variantKey
        )
      ).length;
      if (liveForChapter >= materializationLimit) {
        const error = new Error('Chapter materialization window is full');
        error.code = 'TTS_MATERIALIZATION_LIMIT';
        throw error;
      }
    }

    const id = crypto.randomBytes(8).toString('hex');

    const completionPromise = new Promise((resolve, reject) => {
      const job = {
        id,
        text,
        outputPath,
        language,
        priority,
        voice,
        padEndMs,
        narration,
        activity,
        artifact,
        reuseExistingOutput,
        activityClaims: activity ? [{ ...activity, priority }] : [],
        status: 'queued',
        createdAt: this.now(),
        resolve,
        reject
      };

      this._jobs.set(id, job);
      if (outputPath) this._jobsByOutputPath.set(outputPath, id);
      this._insertByPriority(job);

      // Kick the processing loop on the next tick so enqueue() returns first
      process.nextTick(() => this._drain());
    });

    // Stash the completion promise on the job so waitFor() can access it
    // Add a no-op catch to prevent unhandled promise rejections when nobody awaits
    completionPromise.catch(() => {});
    this._jobs.get(id)._completionPromise = completionPromise;

    return id;
  }

  /**
   * The live job for `outputPath`, or null.
   *
   * A job whose cancellation was requested is still 'generating' until its
   * engine call unwinds, and then deletes its output and rejects. Joining it
   * would hand the new caller that rejection, so wait for it to settle and
   * look again. Callers loop on this synchronous lookup so the last check
   * runs in the same tick as their own job creation, which keeps one live
   * job per output path.
   * @private
   */
  _liveJobForOutput(outputPath) {
    const id = outputPath ? this._jobsByOutputPath.get(outputPath) : null;
    const job = id ? this._jobs.get(id) : null;
    if (job && (job.status === 'queued' || job.status === 'generating')) return job;
    if (id) this._jobsByOutputPath.delete(outputPath);
    return null;
  }

  /**
   * Wait for a job to complete.
   * @param {string} jobId
   * @returns {Promise<string>} Resolves with outputPath when done, rejects on error
   */
  waitFor(jobId) {
    const job = this._jobs.get(jobId);
    if (!job) {
      return Promise.reject(new Error(`Unknown job: ${jobId}`));
    }
    if (job.status === 'complete') {
      return Promise.resolve(job.outputPath);
    }
    if (job.status === 'error') {
      return Promise.reject(job._error || new Error('Job failed'));
    }
    return job._completionPromise;
  }

  /**
   * Get the status of a specific job.
   * @param {string} jobId
   * @returns {{ status: string, position: number|undefined } | null}
   */
  getStatus(jobId) {
    const job = this._jobs.get(jobId);
    if (!job) return null;

    let position;
    if (job.status === 'queued') {
      position = this._queue.findIndex(j => j.id === jobId);
      if (position === -1) position = undefined;
    } else if (job.status === 'generating') {
      position = 0;
    }

    return {
      status: job.status,
      position
    };
  }

  /**
   * Get global queue status.
   * @returns {{ active: number, queued: number, completed: number }}
   */
  getQueueStatus() {
    const live = [...this._active.values(), ...this._queue];
    const byPriority = {};
    const byOrigin = {};
    for (const job of live) {
      const priority = PRIORITY_ORDER[job.priority] === undefined ? 'background' : job.priority;
      byPriority[priority] = (byPriority[priority] || 0) + 1;
      const origins = new Set(this._activityClaims(job)
        .map(claim => claim.origin)
        .filter(origin => typeof origin === 'string' && /^[a-z0-9-]{1,40}$/.test(origin)));
      for (const origin of origins) byOrigin[origin] = (byOrigin[origin] || 0) + 1;
    }
    const oldestQueuedAt = this._queue.reduce(
      (oldest, job) => Math.min(oldest, Number(job.createdAt) || this.now()),
      Infinity
    );
    const status = {
      active: this._active.size,
      queued: this._queue.length,
      completed: this._completedCount,
      byPriority,
      byOrigin,
      oldestQueuedAgeMs: Number.isFinite(oldestQueuedAt)
        ? Math.max(0, this.now() - oldestQueuedAt)
        : 0
    };
    if (this.accelerator) status.acceleration = this.accelerator.snapshot();
    if (this.artifactCache?.snapshot) status.artifacts = this.artifactCache.snapshot();
    return status;
  }

  _artifactDescriptor({ text, outputPath, language, voice, padEndMs, narration, activity }) {
    if (!this.artifactCache || !outputPath || !activity || typeof activity.bookId !== 'string' ||
      !Number.isInteger(activity.chapterIndex) || activity.chapterIndex < 0) {
      return null;
    }
    const userVoice = voice || getSettings().voice || this.defaultVoice;
    const adapter = this.engineAdapters.resolve(userVoice);
    const prepared = narrationRenderRecipe({
      adapter,
      text,
      outputPath,
      language,
      voice: userVoice,
      variantKey: activity.variantKey || null,
      padEndMs,
      narration
    });
    return {
      ...prepared,
      bookId: activity.bookId,
      chapterIndex: activity.chapterIndex,
      outputPath
    };
  }

  async _resolveArtifact(artifact, signal) {
    try {
      if (await outputAlreadyRendered(artifact.outputPath) &&
          !(await artifactOutputHasPlausibleSize(artifact))) {
        // A crash from an older non-atomic writer can leave a nonempty file at
        // the final path. Size>0 used to make it permanently reusable even
        // when it was only an MP3 header or a small prefix of the narration.
        await this._cleanupOutputArtifacts(artifact.outputPath);
      }
      throwIfAborted(signal);
      if (await this.artifactCache.reuseExisting(artifact, { signal })) return true;
      return await this.artifactCache.resolve(artifact, { signal });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      console.warn(`[tts-queue] Selective narration cache lookup failed: ${error.message}`);
      return false;
    }
  }

  async reuseRenderedOutput(params) {
    try {
      const artifact = this._artifactDescriptor(params);
      if (!artifact) return outputAlreadyRendered(params?.outputPath);
      return this._resolveArtifact(artifact);
    } catch (error) {
      console.warn(`[tts-queue] Selective narration cache recipe failed: ${error.message}`);
      return outputAlreadyRendered(params?.outputPath);
    }
  }

  async indexRenderedOutput(params) {
    if (!(await outputAlreadyRendered(params?.outputPath))) return false;
    try {
      const artifact = this._artifactDescriptor(params);
      if (!artifact) return false;
      if (await this.artifactCache.isIndexed?.(artifact)) return false;
      return this.artifactCache.publishLegacy(artifact);
    } catch (error) {
      console.warn(`[tts-queue] Selective narration cache indexing failed: ${error.message}`);
      return false;
    }
  }

  renderedOutputFingerprint(params) {
    return this._artifactDescriptor(params)?.fingerprint || null;
  }

  /** What a verified marker must carry to prove this output: fingerprint plus optional tuning identity. */
  renderedOutputMarkerRequest(params) {
    const artifact = this._artifactDescriptor(params);
    return artifact ? { fingerprint: artifact.fingerprint, tuning: artifact.tuning ?? null } : null;
  }

  async renderedOutputIdentity(params) {
    const artifact = this._artifactDescriptor(params);
    if (!artifact) return null;
    return this.artifactCache.inspect(artifact);
  }

  invalidateRenderedOutput({ bookId, chapterIndex, outputPath }) {
    if (!this.artifactCache || !outputPath) return Promise.resolve(false);
    return this.artifactCache.invalidate({ bookId, chapterIndex, outputPath }).catch(error => {
      console.warn(`[tts-queue] Selective narration cache invalidation failed: ${error.message}`);
      return false;
    });
  }

  /**
   * Group live queue work into user-meaningful books and chapters.
   * Jobs without activity metadata remain visible to operator diagnostics
   * through getQueueStatus(), but never leak into the reader-facing view.
   *
   * @param {{bookIds?: Iterable<string>}} [options]
   * @returns {{active: number, queued: number, books: Array<object>}}
   */
  getQueueActivity({ bookIds = null } = {}) {
    const allowed = bookIds == null ? null : new Set(bookIds);
    const books = new Map();
    let active = 0;
    let queued = 0;

    const include = (job, state) => {
      const metadata = job?.activity;
      const bookId = typeof metadata?.bookId === 'string' ? metadata.bookId : '';
      const chapterIndex = Number(metadata?.chapterIndex);
      if (!bookId || !Number.isInteger(chapterIndex) || chapterIndex < 0) return;
      if (allowed && !allowed.has(bookId)) return;

      if (state === 'active') active++;
      else queued++;

      let book = books.get(bookId);
      if (!book) {
        book = {
          bookId,
          active: 0,
          queued: 0,
          origins: new Map(),
          chapters: new Map()
        };
        books.set(bookId, book);
      }
      book[state]++;
      const origin = typeof metadata.origin === 'string' &&
        /^[a-z0-9-]{1,40}$/.test(metadata.origin)
        ? metadata.origin
        : null;
      if (origin) book.origins.set(origin, (book.origins.get(origin) || 0) + 1);

      let chapter = book.chapters.get(chapterIndex);
      if (!chapter) {
        chapter = { chapterIndex, active: 0, queued: 0 };
        book.chapters.set(chapterIndex, chapter);
      }
      chapter[state]++;
    };

    for (const job of this._active.values()) include(job, 'active');
    for (const job of this._queue) include(job, 'queued');

    return {
      active,
      queued,
      books: [...books.values()]
        .map(book => ({
          bookId: book.bookId,
          active: book.active,
          queued: book.queued,
          ...(book.origins.size > 0
            ? { origins: Object.fromEntries(book.origins) }
            : {}),
          chapters: [...book.chapters.values()]
            .sort((a, b) => (b.active - a.active) || (a.chapterIndex - b.chapterIndex))
        }))
        // Explicit order first, so a book the reader moved visibly moves. Books
        // they have not placed keep the previous "busiest first" arrangement,
        // behind the ones they have.
        .sort((a, b) => (
          (this._bookOrderRank(a.bookId) - this._bookOrderRank(b.bookId))
          || (b.active - a.active)
          || (b.queued - a.queued)
          || a.bookId.localeCompare(b.bookId)
        ))
    };
  }

  /**
   * Whether a job with background priority is *actively generating* right now.
   *
   * Diagnostics only — nothing schedules on this. Playback instrumentation uses
   * it to attribute a slow first segment: waiting behind background generation
   * is a priority inversion worth measuring, whereas waiting behind foreground
   * work (often the very chapter being requested) is not. Queued background work
   * is excluded because it holds no engine and blocks nobody.
   * @returns {boolean}
   */
  hasActiveBackgroundWork() {
    for (const job of this._active.values()) {
      if (job.priority === GENERATION_PRIORITY.BACKGROUND) return true;
    }
    return false;
  }

  /**
   * Whether the queue holds interactive or explicit download work,
   * either active or pending. Background schedulers (premium prep) yield
   * while this is true — both engines share the GPU.
   * @returns {boolean}
   */
  hasForegroundWork() {
    for (const job of this._active.values()) {
      if (job.priority !== 'background') return true;
    }
    return this._queue.some(job => job.priority !== 'background');
  }

  /**
   * Cancel a queued job. Only works for jobs still in 'queued' status.
   * @param {string} jobId
   * @returns {boolean} true if cancelled, false if not found or already processing
   */
  cancel(jobId) {
    const job = this._jobs.get(jobId);
    if (!job) return false;
    if (job.status === 'generating') {
      job._cancelRequested = true;
      job._controller?.abort();
      job._admission?.cancel?.();
      return true;
    }
    if (job.status !== 'queued') return false;

    // Remove from queue
    const idx = this._queue.findIndex(j => j.id === jobId);
    if (idx !== -1) {
      this._queue.splice(idx, 1);
    }

    job.status = 'cancelled';
    if (job.outputPath && this._jobsByOutputPath.get(job.outputPath) === job.id) {
      this._jobsByOutputPath.delete(job.outputPath);
    }
    const cancelErr = new Error('Job cancelled');
    job.reject(cancelErr);

    // Prevent unhandled rejection on the stashed completion promise
    if (job._completionPromise) {
      job._completionPromise.catch(() => {});
    }

    this._jobs.delete(jobId);
    this.emit('settled', { jobId, status: 'cancelled' });

    return true;
  }

  cancelWhere(criteria = {}) {
    const matcher = typeof criteria === 'function'
      ? criteria
      : (() => {
          const filters = Object.entries(criteria).filter(([, value]) =>
            (typeof value === 'string' && value.length > 0) || Number.isFinite(value)
          );
          return filters.length > 0
            ? claim => filters.every(([field, value]) => claim?.[field] === value)
            : null;
        })();
    if (!matcher) return 0;

    let cancelled = 0;
    for (const job of [...this._active.values(), ...this._queue]) {
      const claims = this._activityClaims(job);
      const retained = claims.filter(claim => !matcher(claim, job));
      if (retained.length === claims.length) continue;
      job.activityClaims = retained;
      this._refreshPrimaryActivity(job);
      this._refreshPriorityFromClaims(job);
      if (retained.length === 0 && this.cancel(job.id)) cancelled += 1;
    }
    return cancelled;
  }

  claim(jobId, activity, priority = 'background') {
    const job = this._jobs.get(jobId);
    if (!job || job._cancelRequested || (job.status !== 'queued' && job.status !== 'generating')) return false;
    this._addActivityClaim(job, activity, priority);
    if (this._isHigherPriority(priority, job.priority)) this.prioritize(job.id, priority);
    return true;
  }

  _activityClaims(job) {
    if (Array.isArray(job?.activityClaims)) return job.activityClaims;
    return job?.activity ? [{ ...job.activity, priority: job.priority }] : [];
  }

  _activityClaimKey(claim) {
    return [
      claim.bookId,
      claim.chapterIndex,
      claim.chunkIndex,
      claim.variantKey,
      claim.origin,
      claim.requestId,
      claim.sessionId,
      claim.schedulerId
    ].map(value => value ?? '').join('\u0000');
  }

  getActivityClaims(jobId) {
    const job = this._jobs.get(jobId);
    if (!job || (job.status !== 'queued' && job.status !== 'generating')) return [];
    return this._activityClaims(job).map(claim => ({ ...claim }));
  }

  _addActivityClaim(job, activity, priority) {
    if (!job || !activity || typeof activity !== 'object') return;
    const claim = { ...activity, priority };
    const claims = this._activityClaims(job);
    const key = this._activityClaimKey(claim);
    const existing = claims.find(candidate => this._activityClaimKey(candidate) === key);
    if (existing) {
      if (this._isHigherPriority(priority, existing.priority)) existing.priority = priority;
    } else {
      claims.push(claim);
    }
    job.activityClaims = claims;
    this._refreshPrimaryActivity(job);
  }

  _refreshPrimaryActivity(job) {
    const claims = this._activityClaims(job);
    if (claims.length === 0) {
      job.activity = null;
      return;
    }
    const primary = claims.slice().sort((left, right) =>
      (PRIORITY_ORDER[left.priority] ?? PRIORITY_ORDER.background) -
      (PRIORITY_ORDER[right.priority] ?? PRIORITY_ORDER.background)
    )[0];
    job.activity = { ...primary };
    delete job.activity.priority;
  }

  _refreshPriorityFromClaims(job) {
    const claims = this._activityClaims(job);
    if (claims.length === 0) return;
    const priority = claims.slice().sort((left, right) =>
      (PRIORITY_ORDER[left.priority] ?? PRIORITY_ORDER.background) -
      (PRIORITY_ORDER[right.priority] ?? PRIORITY_ORDER.background)
    )[0].priority;
    if (job.priority === priority) return;
    job.priority = priority;
    if (job.status === 'generating') {
      job._admission?.reprioritize?.(priority);
      return;
    }
    if (job.status !== 'queued') return;
    const index = this._queue.indexOf(job);
    if (index >= 0) this._queue.splice(index, 1);
    this._insertByPriority(job);
  }

  prioritize(jobId, priority = 'immediate') {
    const job = this._jobs.get(jobId);
    if (!job) return false;
    if (job.status === 'generating') {
      if (!this._isHigherPriority(priority, job.priority)) return false;
      const promoted = Boolean(job._admission?.promote?.(priority));
      if (promoted) job.priority = priority;
      return promoted;
    }
    if (job.status !== 'queued') return false;
    if (this._isHigherPriority(job.priority, priority)) return false;

    const idx = this._queue.findIndex(j => j.id === jobId);
    if (idx === -1) return false;

    this._queue.splice(idx, 1);
    job.priority = priority;
    this._insertByPriority(job, { frontOfPriority: true });
    process.nextTick(() => this._drain());
    return true;
  }

  /**
   * Move every queued job claimed by a book to the front of its existing
   * scheduling band. This preserves interactive/download/background fairness
   * while making the foreground title win over peers with the same intent.
   *
   * @param {string} bookId
   * @returns {number} number of queued jobs moved
   */
  prioritizeBook(bookId) {
    if (typeof bookId !== 'string' || !bookId) return 0;
    this._foregroundBookId = bookId;
    this._foregroundBookExpiresAt = this.now() + this.foregroundBookTtlMs;
    const matches = this._queue.filter(job =>
      this._activityClaims(job).some(claim => claim.bookId === bookId)
    );
    let moved = 0;
    for (let index = matches.length - 1; index >= 0; index -= 1) {
      if (this.prioritize(matches[index].id, matches[index].priority)) moved += 1;
    }
    return moved;
  }

  foregroundBookId() {
    if (!this._foregroundBookId) return '';
    if (this.now() < this._foregroundBookExpiresAt) return this._foregroundBookId;
    this._foregroundBookId = '';
    this._foregroundBookExpiresAt = 0;
    return '';
  }

  /**
   * Replace the reader's explicit book order. Unknown or duplicate ids are
   * dropped; books absent from the list keep their arrival order behind every
   * book that is in it.
   *
   * @param {Iterable<string>} bookIds
   * @returns {string[]} the order as stored
   */
  setBookOrder(bookIds) {
    const seen = new Set();
    const order = [];
    for (const bookId of bookIds || []) {
      if (typeof bookId !== 'string' || !bookId || seen.has(bookId)) continue;
      seen.add(bookId);
      order.push(bookId);
    }
    this._bookOrder = order;
    // Selection reads the order at pick time, so nothing needs re-sorting —
    // but a worker idling on an empty slot should reconsider immediately.
    process.nextTick(() => this._drain());
    return [...this._bookOrder];
  }

  bookOrder() {
    return [...this._bookOrder];
  }

  /**
   * Move one book one place towards the front ('up') or the back ('down') of
   * the explicit order.
   *
   * @param {string} bookId
   * @param {'up'|'down'} direction
   * @param {Iterable<string>} [seedOrder] order to establish first, so the move
   *   is relative to what the reader is actually looking at rather than to a
   *   list this queue has never been told about.
   * @returns {string[]|null} the new order, or null when the move is not possible
   */
  moveBook(bookId, direction, seedOrder = null) {
    if (typeof bookId !== 'string' || !bookId) return null;
    if (direction !== 'up' && direction !== 'down') return null;
    if (seedOrder) this.setBookOrder(seedOrder);
    const index = this._bookOrder.indexOf(bookId);
    if (index < 0) return null;
    const target = direction === 'up' ? index - 1 : index + 1;
    // Already at the end it is being moved towards.
    if (target < 0 || target >= this._bookOrder.length) return null;
    const order = [...this._bookOrder];
    [order[index], order[target]] = [order[target], order[index]];
    return this.setBookOrder(order);
  }

  /** Position of a book in the explicit order; unordered books sort last. */
  _bookOrderRank(bookId) {
    if (this._bookOrder.length === 0) return Number.MAX_SAFE_INTEGER;
    const index = this._bookOrder.indexOf(bookId);
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  }

  /** Best (lowest) explicit-order rank across every book a job serves. */
  _jobBookOrderRank(job) {
    if (this._bookOrder.length === 0) return Number.MAX_SAFE_INTEGER;
    let rank = Number.MAX_SAFE_INTEGER;
    for (const claim of this._activityClaims(job)) {
      const claimRank = this._bookOrderRank(claim.bookId);
      if (claimRank < rank) rank = claimRank;
    }
    return rank;
  }

  /**
   * Insert a job into the queue maintaining priority order.
   * Immediate jobs go before next, downloads, and speculative background work.
   * Within the same priority, FIFO order is preserved.
   */
  _insertByPriority(job, { frontOfPriority = false } = {}) {
    const jobWeight = PRIORITY_ORDER[job.priority] ?? PRIORITY_ORDER.background;

    // Find the first job in the queue with a strictly lower priority (higher weight)
    let insertIdx = this._queue.length;
    for (let i = 0; i < this._queue.length; i++) {
      const existingWeight = PRIORITY_ORDER[this._queue[i].priority] ?? PRIORITY_ORDER.background;
      if (existingWeight > jobWeight || (frontOfPriority && existingWeight === jobWeight)) {
        insertIdx = i;
        break;
      }
    }

    this._queue.splice(insertIdx, 0, job);
  }

  _isHigherPriority(candidate, current) {
    const candidateWeight = PRIORITY_ORDER[candidate] ?? PRIORITY_ORDER.background;
    const currentWeight = PRIORITY_ORDER[current] ?? PRIORITY_ORDER.background;
    return candidateWeight < currentWeight;
  }

  /** When the active job's engine synthesis began (epoch ms), or null. */
  synthesisStartedAt(jobId) {
    const startedAt = this._active.get(jobId)?.synthesisStartedAt;
    return Number.isFinite(startedAt) ? startedAt : null;
  }

  _isForeground(job) {
    return job && (job.priority === 'immediate' || job.priority === 'next');
  }

  _takeNextQueuedJob(candidates = this._queue) {
    const foregroundBookId = this.foregroundBookId();
    const firstOf = priority => {
      if (priority === GENERATION_PRIORITY.DOWNLOAD && foregroundBookId) {
        const preferred = candidates.find(job =>
          job.priority === priority &&
          this._activityClaims(job).some(claim => claim.bookId === foregroundBookId)
        );
        if (preferred) return preferred;
      }
      // The reader's explicit order breaks ties inside this band only. With no
      // order set every rank is equal and this is the original FIFO find().
      if (this._bookOrder.length > 0) {
        let best = null;
        let bestRank = Number.MAX_SAFE_INTEGER;
        for (const job of candidates) {
          if (job.priority !== priority) continue;
          const rank = this._jobBookOrderRank(job);
          // Strictly less than: equal ranks keep the earlier arrival, so FIFO
          // still decides between two chapters of the same book.
          if (best === null || rank < bestRank) {
            best = job;
            bestRank = rank;
            if (rank === 0) break;
          }
        }
        return best;
      }
      return candidates.find(job => job.priority === priority) || null;
    };
    let selected = firstOf('immediate') || firstOf('next');
    if (!selected) {
      const lookahead = firstOf('lookahead');
      const download = firstOf('download');
      if (lookahead && download) {
        // Age the guard off the oldest waiting download, not off whichever one
        // preference happened to select. They were the same job back when this
        // band was strictly FIFO; a reordered — or front-of-band promoted —
        // queue can otherwise hide a genuinely starving download behind a
        // newer, more-wanted one.
        const oldestDownloadAt = candidates.reduce(
          (oldest, job) => (job.priority === GENERATION_PRIORITY.DOWNLOAD
            ? Math.min(oldest, Number(job.createdAt) || this.now())
            : oldest),
          Infinity
        );
        selected = this._consecutiveLookahead >= this.lookaheadBurst ||
          this.now() - oldestDownloadAt >= this.downloadMaxWaitMs
          ? download
          : lookahead;
      } else {
        selected = lookahead || download;
      }
    }
    // Everything left — background, and any priority not named above. The queue
    // is kept in priority order, so its head names the top remaining band;
    // running firstOf() over that band applies the reader's order there too.
    // With no order set firstOf() returns that same head, unchanged.
    if (!selected && candidates.length > 0) selected = firstOf(candidates[0].priority);
    if (!selected) return null;
    this._queue.splice(this._queue.indexOf(selected), 1);
    if (selected.priority === 'lookahead') this._consecutiveLookahead += 1;
    else if (selected.priority === 'download') this._consecutiveLookahead = 0;
    return selected;
  }

  /** Jobs that still count against engine concurrency. */
  _engineJobs() {
    return [...this._active.values()].filter(job => !job.engineReleased);
  }

  /** Called once an engine has returned its audio; mastering still follows. */
  _releaseEngine(signal) {
    const release = signal && this._engineReleases.get(signal);
    if (!release) return;
    if (this._active.size - this._engineJobs().length >= MAX_MASTERING_JOBS) return;
    this._engineReleases.delete(signal);
    release();
  }

  _takeNextRunnableJob(maxConcurrent) {
    const engineJobs = this._engineJobs();
    if (this.accelerator?.available() && getKokoroAudioFormat() === 'wav') {
      // Match the engine before admission. A waiting CUDA request must not
      // block local playback, or skip the existing book and priority order.
      const remote = engineJobs.filter(job => job.accelerated).length;
      const local = engineJobs.length - remote;
      const foregroundFree = !engineJobs.some(job => !job.accelerated && this._isForeground(job));
      const canAccelerate = job => job.priority === GENERATION_PRIORITY.DOWNLOAD &&
        isKokoroVoice(job.voice || job.artifact?.render?.voice);
      const candidates = this._queue.filter(job => canAccelerate(job)
        ? remote < 2
        : local < maxConcurrent || (foregroundFree && this._isForeground(job)));
      const selected = this._takeNextQueuedJob(candidates);
      if (selected && canAccelerate(selected)) selected.accelerated = true;
      return selected;
    }
    if (engineJobs.length < maxConcurrent) {
      return this._takeNextQueuedJob();
    }

    // A long background render, especially premium Chatterbox prep, must not
    // pin live playback or a just-selected voice at queued forever. Let one
    // foreground job bypass a background-only active set.
    if (engineJobs.some(job => this._isForeground(job))) {
      return null;
    }

    const foregroundIndex = this._queue.findIndex(job => this._isForeground(job));
    if (foregroundIndex === -1) return null;
    return this._queue.splice(foregroundIndex, 1)[0];
  }

  /**
   * Process queued jobs up to the concurrency limit.
   */
  _drain() {
    if (this._suspended) return;
    const maxConcurrent = this._getMaxConcurrent();
    while (this._queue.length > 0) {
      const job = this._takeNextRunnableJob(maxConcurrent);
      if (!job) break;
      this._processJob(job);
    }
  }

  /**
   * Stop starting queued jobs. Shutdown uses this so in-flight renders can
   * finish while queued work, which durable chapter intents recover on
   * restart, no longer keeps the process busy.
   */
  suspend() {
    this._suspended = true;
  }

  _getMaxConcurrent() {
    if (!this.maxConcurrentProvider) return this.maxConcurrent;
    const provided = Number(this.maxConcurrentProvider());
    if (!Number.isFinite(provided) || provided <= 0) return this.maxConcurrent;
    return Math.max(1, Math.floor(provided));
  }

  /**
   * Process a single TTS job.
   */
  /**
   * Settle a job as complete. Shared by the generated and the reused-artifact
   * paths so a reused output is indistinguishable to every listener — the
   * manifest still learns its chunk is ready, waiters still resolve.
   * @private
   */
  _completeJob(job, { reused = false } = {}) {
    job.status = 'complete';
    this._completedCount++;
    this._active.delete(job.id);
    if (job.outputPath && this._jobsByOutputPath.get(job.outputPath) === job.id) {
      this._jobsByOutputPath.delete(job.outputPath);
    }

    this._retireJob(job);

    this.emit('complete', {
      jobId: job.id,
      outputPath: job.outputPath,
      reused,
      // Engine time from synthesis start through validation; null for reuse.
      synthesisMs: !reused && Number.isFinite(job.synthesisStartedAt)
        ? Math.max(0, Date.now() - job.synthesisStartedAt)
        : null,
      // Decoded duration probed during validation; null for reuse or when the
      // engine did not report one.
      durationSeconds: !reused && Number.isFinite(job.renderedDurationSeconds)
        ? job.renderedDurationSeconds
        : null,
      active: this._active.size,
      queued: this._queue.length
    });
    this.emit('settled', { jobId: job.id, status: 'complete' });

    job.resolve(job.outputPath);
  }

  /**
   * Publish a freshly generated output with its verified marker. A chunk that
   * ends up on disk without a marker is grandfathered as legacy audio for ever
   * (see NarrationArtifactCache.inspect), so a new chunk must never be left
   * unmarked: transient failures get a short bounded retry, and a persistent
   * one fails the job and removes the output so the chunk regenerates later.
   * @private
   */
  async _publishVerifiedArtifact(job) {
    const signal = job._controller.signal;
    let lastError = null;
    for (let attempt = 1; attempt <= VERIFIED_PUBLISH_ATTEMPTS; attempt++) {
      throwIfAborted(signal);
      try {
        if (await this.artifactCache.publishVerified(job.artifact, null, { signal })) return;
        lastError = new Error('output is missing or changed before its marker could be written');
      } catch (error) {
        if (error?.name === 'AbortError') {
          await this._cleanupOutputArtifacts(job.outputPath);
          throw error;
        }
        lastError = error;
      }
      if (attempt < VERIFIED_PUBLISH_ATTEMPTS) {
        console.warn(`[tts-queue] Selective narration cache publish failed (${lastError.message}), retrying`);
        await abortableSleep(VERIFIED_PUBLISH_RETRY_MS * attempt, signal);
      }
    }
    await this._cleanupOutputArtifacts(job.outputPath);
    throw new Error(`Selective narration cache publish failed: ${lastError.message}`);
  }

  async _processJob(job) {
    job.status = 'generating';
    job._controller = new AbortController();
    if (job.accelerated) job._admission = this.accelerator.admit();
    this._active.set(job.id, job);

    this.emit('progress', {
      jobId: job.id,
      status: 'generating',
      active: this._active.size,
      queued: this._queue.length
    });

    try {
      // Last line of defence against duplicate synthesis. The manifest layer
      // adopts rendered chunks before it enqueues, but a job can also be
      // enqueued while another one for the same path is finishing, or be
      // waiting in the queue when something else renders its output. TTS is by
      // far the most expensive thing this server does; one stat is not.
      const reusableOutput = job.reuseExistingOutput && (job.artifact
        ? await this.artifactCache.reuseExisting(job.artifact, {
            signal: job._controller.signal
          })
        : await outputAlreadyRendered(job.outputPath));
      throwIfAborted(job._controller.signal);
      if (reusableOutput) {
        this._completeJob(job, { reused: true });
        return;
      }
      const generate = async (admission = {}) => {
        const onAdmissionAbort = () => job._controller.abort();
        admission.signal?.addEventListener('abort', onAdmissionAbort, { once: true });
        if (admission.signal?.aborted) job._controller.abort();
        // 'generating' is emitted before scheduler admission. Synthesis start
        // times the engine itself rather than its wait (see synthesisStartedAt).
        job.synthesisStartedAt = Date.now();
        this._engineReleases.set(job._controller.signal, () => {
          job.engineReleased = true;
          admission.release?.();
          this._drain();
        });
        try {
          return await this._generateTTS(
            job.text,
            job.outputPath,
            job.language,
            job.voice,
            job.padEndMs,
            job._controller.signal,
            job.narration,
            job.artifact?.render || null,
            job.accelerated ? job._admission : null
          );
        } finally {
          admission.signal?.removeEventListener('abort', onAdmissionAbort);
          this._engineReleases.delete(job._controller.signal);
        }
      };
      const resource = this.engineAdapters.resolve(job.voice || getSettings().voice || this.defaultVoice).schedulingResource;
      let rendered;
      if (job.accelerated) {
        try {
          rendered = await generate();
        } catch (error) {
          throwIfAborted(job._controller.signal);
          if (error.code !== 'KOKORO_PLAYBACK') {
            if (!['KOKORO_WORKER', 'AUDIO_UNVERIFIED', 'NANO_AUDIO_STATIC', 'NANO_AUDIO_SHORT', 'AUDIO_OVERLONG'].includes(error.code)) throw error;
            this.accelerator.fallback();
          }
          job._admission.dispose();
          job._admission = null;
          job.accelerated = false;
          job.engineReleased = false;
        }
      }
      if (!job.accelerated && this.generationScheduler && resource) {
        job._admission = this.generationScheduler.run({ resource, priority: job.priority }, generate);
        rendered = await job._admission;
      } else if (!job.accelerated) {
        rendered = await generate();
      }
      // Validation already probed the decoded duration; hand it to the manifest
      // so seeks stop estimating it from file size.
      job.renderedDurationSeconds = Number.isFinite(rendered?.durationSeconds) && rendered.durationSeconds > 0
        ? rendered.durationSeconds
        : null;
      throwIfAborted(job._controller.signal);
      if (job.artifact) await this._publishVerifiedArtifact(job);
      throwIfAborted(job._controller.signal);
      this._completeJob(job);
    } catch (err) {
      if (job._cancelRequested) {
        job.status = 'cancelled';
        this._active.delete(job.id);
        if (job.outputPath && this._jobsByOutputPath.get(job.outputPath) === job.id) {
          this._jobsByOutputPath.delete(job.outputPath);
        }
        if (job.outputPath) await this._cleanupOutputArtifacts(job.outputPath);
        job.reject(new Error('Job cancelled'));
        this._jobs.delete(job.id);
        this.emit('settled', { jobId: job.id, status: 'cancelled' });
        return;
      }
      job.status = 'error';
      job._error = err;
      this._active.delete(job.id);
      if (job.outputPath && this._jobsByOutputPath.get(job.outputPath) === job.id) {
        this._jobsByOutputPath.delete(job.outputPath);
      }

      this._retireJob(job);

      // NOTE: must NOT use the special 'error' event name — Node throws if
      // an 'error' event has no listener. 'job-error' is a plain event.
      this.emit('job-error', {
        jobId: job.id,
        error: err,
        active: this._active.size,
        queued: this._queue.length
      });
      this.emit('settled', { jobId: job.id, status: 'error' });

      job.reject(err);
    } finally {
      job._admission?.dispose?.();
      // Continue draining the queue
      this._drain();
    }
  }

  _usesGpu(voice) {
    const selected = voice || getSettings().voice || this.defaultVoice;
    return Boolean(this.engineAdapters.resolve(selected).usesGpu);
  }

  /**
   * Perform the actual Edge TTS generation.
   * Override this method in tests to provide a mock.
   */
  async _generateTTS(
    text,
    outputPath,
    language = 'en',
    voice = null,
    padEndMs = 0,
    signal = null,
    narration = null,
    preparedRender = null,
    accelerator = null
  ) {
    const userVoice = voice || getSettings().voice || this.defaultVoice;
    let render = preparedRender;
    if (!render) {
      const basePrepared = narration?.prepared ? text : prepareTtsText(text, { documentStart: false, language });
      const adapter = this.engineAdapters.resolve(userVoice);
      if (!isSpeakableText(basePrepared, { minimumLength: engineTextLimits(adapter, userVoice).minChars, prepared: true })) {
        throw new Error('TTS input has no speakable text');
      }
      const adapted = adaptNarrationForEngine(adapter.id, basePrepared, narration, padEndMs, language);
      render = {
        adapter,
        text: adapted.text,
        language,
        voice: userVoice,
        padEndMs: adapted.padEndMs,
        narration
      };
    }
    return render.adapter.generate({
      text: render.text,
      outputPath,
      language: render.language,
      voice: render.voice,
      padEndMs: render.padEndMs,
      signal,
      narration: render.narration,
      accelerator
    });
  }

  async _generateEdgeTTS({ text, outputPath, language, voice, padEndMs = 0, gainDb = 0, signal = null }) {
    let verdict = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      throwIfAborted(signal);
      await this._generateEdgeTTSOnce({ text, outputPath, language, voice, padEndMs, gainDb, signal });
      throwIfAborted(signal);
      // Independent reads of the same file: run them together.
      const [measuredDuration, noiseProfile] = await Promise.all([
        this._probeChunkDurationSeconds(outputPath),
        this._probeStaticNoiseProfile(outputPath)
      ]);
      throwIfAborted(signal);
      verdict = judgeRenderedTake({ text, measuredDuration, noiseProfile, padEndMs });
      if (verdict.accepted) {
        if (noiseProfile) await this._recordNoiseValidatedOutput(outputPath);
        return { durationSeconds: verdict.measuredDuration };
      }
      // Markers belong to the rejected take; never leave it for adoption.
      await this._cleanupOutputArtifacts(outputPath);
      console.warn(
        `[tts-queue] Edge TTS output failed audio validation (${describeRejectedTake(verdict, text)}), ` +
        (attempt === 1 ? 'retrying' : 'giving up')
      );
    }
    throw rejectedTakeError('Edge TTS', verdict, text);
  }

  async _generateEdgeTTSOnce({ text, outputPath, language, voice, padEndMs = 0, gainDb = 0, signal = null }) {
    const voiceConfig = getVoiceForLanguage(language, voice);

    const tts = new EdgeTTS({
      voice: voiceConfig.voice,
      lang: voiceConfig.lang,
      outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
      timeout: this.timeout
    });

    // Generate to a unique temp path and rename so an interrupted run can
    // never leave a truncated file at outputPath (a size>0 file there is
    // trusted as a ready chunk by ChunkedTTS), and concurrent writers for
    // the same outputPath cannot truncate each other.
    const partPath = uniquePartPath(outputPath);
    try {
      await this.edgeTtsRunner(tts, text, partPath, signal);
    } catch (error) {
      await fsp.unlink(partPath).catch(() => {});
      await this._cleanupOutputArtifacts(outputPath);
      throw error;
    }
    if (signal?.aborted) {
      await fsp.unlink(partPath).catch(() => {});
      const error = new Error('TTS generation cancelled');
      error.name = 'AbortError';
      throw error;
    }

    // Verify the output file is not empty (TTS can silently produce 0-byte files)
    try {
      const stat = await fsp.stat(partPath);
      if (stat.size === 0) {
        await fsp.unlink(partPath).catch(() => {});
        throw new Error('TTS produced empty file');
      }
    } catch (err) {
      if (err.message === 'TTS produced empty file') throw err;
      throw new Error(`TTS output file missing: ${err.message}`);
    }
    await this._masterAudioFileToOutput(partPath, 'mp3', outputPath, padEndMs, gainDb, signal);
  }

  /** Write an audio buffer to outputPath atomically (unique temp + rename). */
  async _writeAudioAtomic(outputPath, buffer) {
    const partPath = uniquePartPath(outputPath);
    await fsp.writeFile(partPath, buffer);
    await fsp.rename(partPath, outputPath);
  }

  async _resolveNanoOutputPath(outputPath) {
    if (!this.cacheDir) throw new Error('MOSS Nano output cache directory is required');
    const configuredRoot = path.resolve(this.cacheDir);
    const candidate = path.resolve(outputPath);
    // Check the lexical boundary before resolving any user-influenced path.
    if (!candidate.startsWith(`${configuredRoot}${path.sep}`)) {
      throw new Error('MOSS Nano output path is outside the cache directory');
    }
    const cacheRoot = await fsp.realpath(configuredRoot);
    const outputParent = await fsp.realpath(path.dirname(candidate));
    const resolved = path.join(outputParent, path.basename(candidate));
    if (!resolved.startsWith(`${cacheRoot}${path.sep}`)) {
      throw new Error('MOSS Nano output path is outside the cache directory');
    }
    const existing = await fsp.lstat(resolved).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing?.isSymbolicLink()) throw new Error('MOSS Nano output cannot be a symbolic link');
    return resolved;
  }

  async _generateHttpTTS(engine, text, outputPath, payloadExtras = {}, padEndMs = 0, gainDb = 0, signal = null) {
    if (!engine.adaptiveRecovery) {
      return this._generateHttpTTSValidated(engine, text, outputPath, payloadExtras, padEndMs, gainDb, signal);
    }
    // Output names can originate in voice-sample URLs. Resolve the parent too,
    // so a symlink cannot redirect staging or publication outside this cache.
    await this._nanoRecoveryCleanup;
    throwIfAborted(signal);
    outputPath = await this._resolveNanoOutputPath(outputPath);
    // Every Nano take remains private until its closed file passes validation.
    // Atomic rename then exposes complete audio, including across process death.
    const directory = await fsp.mkdtemp(path.join(this.cacheDir, `.nano-recovery-${process.pid}-`));
    const staged = path.join(directory, `complete.${outputFormatFromPath(outputPath)}`);
    try {
      let rendered;
      try {
        rendered = await this._generateHttpTTSValidated(engine, text, staged, payloadExtras, padEndMs, gainDb, signal);
      } catch (error) {
        throwIfAborted(signal);
        if (!isRecoverableNanoFailure(error)) throw error;
        const recovered = await recoverNanoSynthesis({
          text, directory, outputPath: staged, padEndMs, signal,
          // New fragment requests start with an alternate take; normal renders
          // retain their original seed sequence and byte-identical cache recipe.
          generate: (fragment, file, childSignal, beforeAttempt) => this._generateHttpTTSValidated(
            { ...engine, validationSeeds: [1235, 1236, 1234] }, fragment, file, payloadExtras, 0, gainDb, childSignal, beforeAttempt
          ),
          validate: async (file, childSignal) => {
            const verdict = await this._inspectHttpAudio(engine, text, file, padEndMs, childSignal);
            if (!verdict.accepted) throw new Error(`${engine.label} assembled audio failed validation`);
            rendered = { durationSeconds: verdict.measuredDuration };
          }
        });
        console.info(`[tts-queue] ${engine.label} recovered using ${recovered.fragments} fragments and ${recovered.attempts} takes (${engine.recoveryPolicy})`);
      }
      throwIfAborted(signal);
      await fsp.rename(staged, outputPath);
      throwIfAborted(signal);
      return rendered;
    } catch (error) {
      await this._cleanupOutputArtifacts(outputPath);
      throw error;
    } finally {
      await fsp.rm(directory, { recursive: true, force: true });
    }
  }

  async _inspectHttpAudio(engine, text, outputPath, padEndMs, signal) {
    // Independent reads of the same file: run them together.
    const [measuredDuration, noiseProfile] = await Promise.all([
      this._probeChunkDurationSeconds(outputPath, signal),
      this._probeStaticNoiseProfile(outputPath, signal)
    ]);
    throwIfAborted(signal);
    if (engine.requireAudioValidation && measuredDuration !== null && !noiseProfile?.frameCount) {
      throw Object.assign(new Error(`${engine.label} noise profile could not be verified`), { code: 'AUDIO_UNVERIFIED' });
    }
    return judgeRenderedTake({ text, measuredDuration, noiseProfile, padEndMs });
  }

  async _generateHttpTTSValidated(engine, text, outputPath, payloadExtras = {}, padEndMs = 0, gainDb = 0, signal = null, beforeAttempt = null) {
    // Nano's first take is deterministic. Repeating its seed repeats a collapsed
    // result, so its bounded recovery policy supplies a different seed per try.
    // Other HTTP engines retain their existing two-attempt policy.
    const attempts = engine.accelerator ? 1 : engine.validationSeeds?.length || 2;
    let verdict = null;
    try {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        throwIfAborted(signal);
        beforeAttempt?.();
        const seed = engine.validationSeeds?.[attempt - 1];
        const payload = seed === undefined ? payloadExtras : { ...payloadExtras, seed };
        try {
          await this._generateHttpTTSOnce(engine, text, outputPath, payload, padEndMs, gainDb, signal);
        } catch (error) {
          throwIfAborted(signal);
          // Only a typed, unpublished sampled-take failure can advance the
          // seed. It shares the validation budget; arbitrary HTTP errors do not.
          if (seed === undefined || error?.name === 'AbortError' || attempt === attempts
              || error.httpStatus !== 422 || !engine.seedRetryCodes?.includes(error.synthesisFailureCode)) throw error;
          await this._cleanupOutputArtifacts(outputPath);
          console.warn(`[tts-queue] ${engine.label} seed ${seed} failed (${error.synthesisFailureCode}), retrying`);
          continue;
        }
        throwIfAborted(signal);
        verdict = await this._inspectHttpAudio(engine, text, outputPath, padEndMs, signal);
        if (verdict.accepted) {
          if (verdict.noiseProfile) await this._recordNoiseValidatedOutput(outputPath);
          if (seed !== undefined && attempt > 1) {
            console.info(`[tts-queue] ${engine.label} recovered with seed ${seed} (${engine.recoveryPolicy})`);
          }
          return { durationSeconds: verdict.measuredDuration };
        }
        // Do not let a later HTTP/conversion error leave this rejected file for
        // restart to adopt as legacy audio. Markers belong to the rejected take.
        await this._cleanupOutputArtifacts(outputPath);
        console.warn(
          `[tts-queue] ${engine.label} output failed audio validation (${describeRejectedTake(verdict, text)}), ` +
          (attempt < attempts ? 'retrying' : 'giving up')
        );
      }
      throw rejectedTakeError(engine.label, verdict, text);
    } catch (error) {
      await this._cleanupOutputArtifacts(outputPath);
      if (signal?.aborted || error?.name === 'AbortError') throw abortError();
      throw error;
    }
  }

  _probeStaticNoiseProfile(filePath, signal = null) {
    return measureStaticNoiseProfile(filePath, { signal });
  }

  async _generateHttpTTSOnce(engine, text, outputPath, payloadExtras = {}, padEndMs = 0, gainDb = 0, signal = null) {
    throwIfAborted(signal);
    if (engine.accelerator) {
      const { bytes, type } = await engine.accelerator.render({ text, format: engine.format(), ...payloadExtras }, signal);
      throwIfAborted(signal);
      this._releaseEngine(signal);
      return this._masterHttpAudio(engine, bytes, type, outputPath, padEndMs, gainDb, signal);
    }
    const response = await this._fetchHttpTTSWithRetry(engine, {
      text,
      format: engine.format(),
      ...payloadExtras
    }, signal);

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const error = new Error(`${engine.label} failed (${response.status}): ${body || response.statusText}`);
      error.httpStatus = response.status;
      try { error.synthesisFailureCode = JSON.parse(body)?.code; } catch {}
      throw error;
    }

    const audio = Buffer.from(await response.arrayBuffer());
    throwIfAborted(signal);
    if (audio.length === 0) {
      throw new Error(`${engine.label} produced empty audio`);
    }
    if (engine.releasesEngineBeforeMastering) this._releaseEngine(signal);

    return this._masterHttpAudio(engine, audio, response.headers?.get?.('content-type') || '', outputPath, padEndMs, gainDb, signal);
  }

  async _masterHttpAudio(engine, audio, contentType, outputPath, padEndMs, gainDb, signal) {
    if (contentType.includes('audio/wav') || isWavBuffer(audio)) {
      if (engine.downmixBeforeLimiting) {
        await this._convertAudioBufferToOutput(audio, 'wav', outputPath, padEndMs, gainDb, signal, null, { downmixBeforeLimiting: true });
      } else {
        await this._convertWavBufferToOutput(audio, outputPath, padEndMs, gainDb, signal);
      }
    } else if (contentType.includes('audio/mpeg') || isLikelyMp3Buffer(audio)) {
      // MP3 overrides cost another lossy encode, but must still honor the same
      // trim, loudness, peak, sample-rate, and paragraph-pause policy as WAV.
      await this._convertAudioBufferToOutput(audio, 'mp3', outputPath, padEndMs, gainDb, signal);
    } else {
      throw new Error(`${engine.label} returned unsupported audio type: ${contentType || 'unknown'}`);
    }

    const stat = await fsp.stat(outputPath);
    if (stat.size === 0) {
      await fsp.unlink(outputPath).catch(() => {});
      throw new Error(`${engine.label} produced empty audio file`);
    }
  }

  /** Decoded duration of a written chunk, or null when unprobeable. */
  _probeChunkDurationSeconds(filePath, signal = null) {
    return new Promise((resolve) => {
      execFile('ffprobe', [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'csv=p=0',
        filePath
      ], { ...(signal ? { signal, killSignal: 'SIGKILL' } : {}), timeout: 30000 }, (err, stdout) => {
        if (err) return resolve(null);
        const value = parseFloat(String(stdout).trim());
        resolve(Number.isFinite(value) ? value : null);
      });
    });
  }

  // Engine dispatch points — kept as named methods so tests and the
  // preferences sample route can stub or call one engine directly; both
  // delegate to the shared HTTP pipeline.
  async _generateKokoroTTS(text, outputPath, language, voice, padEndMs = 0, gainDb = 0, signal = null) {
    const engine = ENGINE_DEFINITIONS.find(definition => definition.id === 'kokoro');
    return this._generateHttpTTS(engine.http, text, outputPath, { language, voice }, padEndMs, gainDb, signal);
  }

  async _generateChatterboxTTS(text, outputPath, voice, padEndMs = 0, gainDb = 0, signal = null) {
    const engine = ENGINE_DEFINITIONS.find(definition => definition.id === 'chatterbox');
    return this._generateHttpTTS(engine.http, text, outputPath, { voice }, padEndMs, gainDb, signal);
  }

  async _fetchHttpTTSWithRetry(engine, payload, externalSignal = null) {
    const startedAt = Date.now();
    const deadline = startedAt + engine.timeout(this);
    const url = `${engine.baseUrl()}/tts`;
    let attempt = 0;
    let lastError = null;

    while (Date.now() < deadline) {
      throwIfAborted(externalSignal);
      attempt++;
      const controller = new AbortController();
      const abort = () => controller.abort();
      externalSignal?.addEventListener('abort', abort, { once: true });
      if (externalSignal?.aborted) controller.abort();
      const timeout = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal
        });

        if (response.ok || !isTransientHttpTtsStatus(response.status)) {
          return response;
        }

        lastError = new Error(`${engine.label} temporarily unavailable (${response.status})`);
        const retry = response.headers?.get?.('retry-after')?.trim();
        // A download does not occupy a rendering slot through a provider outage:
        // its coordinator keeps the deadline. A listener waits here, as long as
        // this request may take.
        const retryAt = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
        await response.body?.cancel?.().catch(() => {});
        if (Number.isSafeInteger(retryAt) && retryAt > Date.now()) {
          lastError.retryAt = retryAt;
          const wait = retryAt - Date.now();
          const job = [...this._active.values()].find(item => item._controller?.signal === externalSignal);
          if (retryAt >= deadline || (wait > SHORT_RETRY_MS && job?.priority === GENERATION_PRIORITY.DOWNLOAD)) break;
          clearTimeout(timeout);
          await abortableSleep(wait, externalSignal);
          continue;
        }
      } catch (err) {
        lastError = err;
        if (externalSignal?.aborted) throw abortError();
        if (err.name === 'AbortError') break;
      } finally {
        clearTimeout(timeout);
        externalSignal?.removeEventListener('abort', abort);
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const delay = Math.min(engine.backoffBaseMs * (2 ** Math.min(attempt - 1, 4)), engine.backoffMaxMs, remaining);
      await abortableSleep(delay, externalSignal);
    }

    const message = lastError?.message || `${engine.label} request failed`;
    const failure = new Error(`${engine.label} unavailable after ${Math.round((Date.now() - startedAt) / 1000)}s: ${message}`);
    if (lastError?.retryAt) failure.retryAt = lastError.retryAt;
    throw failure;
  }

  // Process a WAV chunk in one mastering pass: trim edge silence, normalize
  // loudness, optionally pad a paragraph pause, then encode the requested
  // playback format.
  async _convertWavBufferToOutput(wavBuffer, outputPath, padEndMs = 0, gainDb = 0, signal = null) {
    return this._convertAudioBufferToOutput(wavBuffer, 'wav', outputPath, padEndMs, gainDb, signal);
  }

  async _convertWavBufferToMp3(wavBuffer, outputPath, padEndMs = 0, gainDb = 0, signal = null) {
    return this._convertAudioBufferToMp3(wavBuffer, 'wav', outputPath, padEndMs, gainDb, signal);
  }

  async _convertAudioBufferToMp3(audioBuffer, inputFormat, outputPath, padEndMs = 0, gainDb = 0, signal = null) {
    return this._convertAudioBufferToOutput(audioBuffer, inputFormat, outputPath, padEndMs, gainDb, signal, 'mp3');
  }

  async _convertAudioBufferToOutput(audioBuffer, inputFormat, outputPath, padEndMs = 0, gainDb = 0, signal = null, outputFormat = null, masteringOptions = {}) {
    const finalFormat = outputFormat || outputFormatFromPath(outputPath);
    const partPath = uniquePartPath(outputPath, `.part.${finalFormat}`);
    throwIfAborted(signal);
    try {
      await new Promise((resolve, reject) => {
        const ffmpeg = spawn('ffmpeg', buildMasteringArgs({ ...masteringOptions, inputFormat, outputPath: partPath, outputFormat: finalFormat, padEndMs, gainDb }));

        const onAbort = () => ffmpeg.kill('SIGKILL');
        signal?.addEventListener('abort', onAbort, { once: true });

        let stderr = '';
        ffmpeg.stderr.on('data', chunk => {
          stderr += chunk.toString();
        });
        ffmpeg.on('error', error => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        });
        // If ffmpeg fails to spawn or dies early, writing to its stdin emits
        // EPIPE on the stream — swallow it so it can't become an uncaught error
        // (the 'error'/'close' handlers above already reject the promise).
        ffmpeg.stdin.on('error', () => {});
        ffmpeg.on('close', code => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) {
            reject(abortError());
            return;
          }
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(`ffmpeg audio conversion failed (${code}): ${stderr}`));
          }
        });
        ffmpeg.stdin.end(audioBuffer);
      });
      throwIfAborted(signal);
      await fsp.rename(partPath, outputPath);
    } finally {
      await fsp.unlink(partPath).catch(() => {});
      if (signal?.aborted) await fsp.unlink(outputPath).catch(() => {});
    }
  }

  /**
   * Remember that the file now at outputPath passed the static-noise check at
   * generation, so playback need not decode it again. The record is bound to
   * the file's size and mtime: any replacement invalidates it.
   */
  async _recordNoiseValidatedOutput(outputPath) {
    try {
      const stat = await fsp.stat(outputPath);
      this._noiseValidatedOutputs.delete(outputPath);
      this._noiseValidatedOutputs.set(outputPath, { size: stat.size, mtimeMs: stat.mtimeMs });
      if (this._noiseValidatedOutputs.size > MAX_NOISE_VALIDATED_OUTPUTS) {
        this._noiseValidatedOutputs.delete(this._noiseValidatedOutputs.keys().next().value);
      }
    } catch {}
  }

  async isNoiseValidatedOutput(outputPath) {
    const record = this._noiseValidatedOutputs.get(outputPath);
    if (!record) return false;
    try {
      const stat = await fsp.stat(outputPath);
      if (stat.size === record.size && stat.mtimeMs === record.mtimeMs) return true;
    } catch {}
    this._noiseValidatedOutputs.delete(outputPath);
    return false;
  }

  async _cleanupOutputArtifacts(outputPath) {
    this._noiseValidatedOutputs.delete(outputPath);
    // Best-effort sweep of legacy deterministic temps plus common variants.
    // Per-write unique temps are unlinked by their own writer; this remains
    // for crash leftovers and older files.
    await Promise.all([
      outputPath,
      `${outputPath}.narration-artifact.json`,
      `${outputPath}.part`,
      `${outputPath}.part.mp3`,
      `${outputPath}.part.wav`
    ].map(filePath => fsp.unlink(filePath).catch(() => {})));
  }

  async _masterAudioFileToMp3(inputPath, inputFormat, outputPath, padEndMs = 0, gainDb = 0, signal = null) {
    return this._masterAudioFileToOutput(inputPath, inputFormat, outputPath, padEndMs, gainDb, signal, 'mp3');
  }

  async _masterAudioFileToOutput(inputPath, inputFormat, outputPath, padEndMs = 0, gainDb = 0, signal = null, outputFormat = null) {
    const finalFormat = outputFormat || outputFormatFromPath(outputPath);
    const partPath = uniquePartPath(outputPath, `.part.${finalFormat}`);
    throwIfAborted(signal);
    try {
      await new Promise((resolve, reject) => {
        const ffmpeg = spawn('ffmpeg', buildMasteringArgs({ inputFormat, inputPath, outputPath: partPath, outputFormat: finalFormat, padEndMs, gainDb }));
        let stderr = '';
        const onAbort = () => ffmpeg.kill('SIGKILL');
        signal?.addEventListener('abort', onAbort, { once: true });
        ffmpeg.stderr.on('data', chunk => { stderr += chunk.toString(); });
        ffmpeg.on('error', error => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        });
        ffmpeg.on('close', code => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) return reject(abortError());
          code === 0
            ? resolve()
            : reject(new Error(`ffmpeg audio mastering failed (${code}): ${stderr}`));
        });
      });
      throwIfAborted(signal);
      await fsp.rename(partPath, outputPath);
    } finally {
      await fsp.unlink(inputPath).catch(() => {});
      await fsp.unlink(partPath).catch(() => {});
      if (signal?.aborted) await fsp.unlink(outputPath).catch(() => {});
    }
  }
}

module.exports = TTSQueue;
module.exports.getVoiceForLanguage = getVoiceForLanguage;
module.exports.isKokoroVoice = isKokoroVoice;
module.exports.getKokoroVoice = getKokoroVoice;
module.exports.getKokoroLanguage = getKokoroLanguage;
module.exports.getKokoroAudioFormat = getKokoroAudioFormat;
module.exports.isChatterboxVoice = isChatterboxVoice;
module.exports.getChatterboxVoiceName = getChatterboxVoiceName;
module.exports.getChatterboxAudioFormat = getChatterboxAudioFormat;
module.exports.buildChunkEncodeArgs = buildChunkEncodeArgs;
module.exports.minExpectedChunkSeconds = minExpectedChunkSeconds;
module.exports.maxExpectedChunkSeconds = maxExpectedChunkSeconds;
module.exports.__test = { getSettings };
