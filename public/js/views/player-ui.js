import { apiGet } from '../api.js';
import { formatDuration, formatTime, escapeHTML, coverImageHTML, coverPlaceholderSrc, libraryCoverSrc, isIOSLike, needsReliablePlayback } from '../util/format.js';
import { getProgressDisplayMode, setClientSetting } from '../client-settings.js';
import { bookProgressInfo, normalizedChapterDurations } from './library.js';
import { registerSheet } from '../ui/sheets.js';
import { markInlineStatus, registerInlineStatus, showInlineConfirmation, showToast } from '../ui/toast.js';
// Namespace import: the per-book setting helpers are optional (the sheets
// work adds them); the ••• menu falls back to deps.saveBookPlaybackSettings.
import * as playbackSpeed from './playback-speed.js';
import { readText, writeText } from '../util/storage.js';
import { coverGround } from '../util/cover-ground.mjs';
import { getNarrationSummary, getPremiumChapterReadiness, isPremiumVoiceSelected } from './voices.js';
import { bookTimelinePosition, bookTimelineSeekTarget } from '../util/book-timeline.mjs';
import { timeLeftLabel } from '../util/time-left.mjs';
import { isPlayerFailureState, playerStatusShortLabel } from '../player-status.mjs';
import { friendlyChapterType, chapterListRows, chapterListOrdinal, chapterNumbering, chapterPositionLabel, chapterProgressContext, sharedTitlePrefixes, titleRepeatsChapterNumber, titleLeadingNumber, isNarrativeChapter, expandNumericChapterTitle, findPreferredStartChapterIndex, inferredChapterTitle, chapterMarker, hasAuthoredTitle } from '../util/chapter-labels.mjs';

const ICON_PREPARING = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="icon" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M7 3h10M7 21h10M8 3v4l4 5-4 5v4M16 3v4l-4 5 4 5v4"/></svg>';
const TIME_DISPLAY_KEY = 'xandrio_time_display';
const ICON_NOW_PLAYING = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" class="now-playing-mark" aria-hidden="true"><rect x="1.5" y="7" width="3" height="7" rx="1"/><rect x="6.5" y="3" width="3" height="11" rx="1"/><rect x="11.5" y="9" width="3" height="5" rx="1"/></svg>';

let deps = {};
let chapterTriggerTitle = null;
let chapterSheet = null;
let chapterSheetBtn = null;
let chapterSheetBackdrop = null;
let chapterSheetClose = null;
let chapterList = null;
let startOverBtn = null;
let playbackReliability = null;
let playbackReliabilityText = null;
let playbackResumePrompt = null;
let audioLoading = null;
let loadingText = null;
let loadingDetail = null;
let audioLoadingFill = null;
let audioLoadingActions = null;
let playPauseBtn = null;
let chapterSheetController = null;
let narrationPreparingStartedAt = 0;
let playbackProgressScope = 'chapter';
let ambientRequestId = 0;

export function initPlayerUI(options = {}) {
  deps = options;
  chapterTriggerTitle = document.getElementById('chapter-trigger-title');
  chapterSheet = document.getElementById('chapter-sheet');
  chapterSheetBtn = document.getElementById('chapter-sheet-btn');
  chapterSheetBackdrop = document.getElementById('chapter-sheet-backdrop');
  chapterSheetClose = document.getElementById('chapter-sheet-close');
  chapterList = document.getElementById('chapter-list');
  startOverBtn = document.getElementById('start-over-btn');
  playbackReliability = document.getElementById('playback-reliability');
  playbackReliabilityText = document.getElementById('playback-reliability-text');
  playbackResumePrompt = document.getElementById('playback-resume-prompt');
  audioLoading = document.getElementById('audio-loading');
  loadingText = document.getElementById('loading-text');
  loadingDetail = document.getElementById('loading-detail');
  audioLoadingFill = document.getElementById('audio-loading-fill');
  audioLoadingActions = document.getElementById('audio-loading-actions');
  // Inline status areas: a toast repeating what they show is suppressed.
  registerInlineStatus(audioLoading);
  registerInlineStatus(playbackReliability);
  registerInlineStatus(playbackResumePrompt);
  registerInlineStatus(document.getElementById('hq-voice-prep'));
  initSleepRecovery();
  playPauseBtn = document.getElementById('play-pause-btn');
  initNarration();
  document.addEventListener('xandrio:playerstatus', event => renderPlayerStatus(event.detail));
  initMoreMenu();
  initBookSeekSheet();
  initPaneUpNext();
  document.getElementById('progress-slider')?.addEventListener('keydown', handleProgressKey);
  document.querySelectorAll('[data-progress-scope]').forEach(button => {
    button.addEventListener('click', () => setPlaybackProgressScope(button.dataset.progressScope));
  });
  chapterSheetController = registerSheet(chapterSheet, {
    backdrop: chapterSheetBackdrop,
    closeBtn: chapterSheetClose,
    focusTarget: () => chapterSheet?.querySelector('.chapter-sheet-panel') || chapterSheet,
    initialFocus: () => document.getElementById('chapter-sheet-title')
  });
  chapterSheetBtn?.addEventListener('click', openChapterSheet);
  chapterList?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-chapter-index]');
    if (!btn) return;
    deps.haptic?.();
    const nextChapter = Number(btn.dataset.chapterIndex);
    deps.selectChapter?.(nextChapter)?.catch?.(error => {
      console.error('Chapter selection failed:', error);
    });
    dismissChapterSheet();
  });
}

let lastChunkTimeData = null;
let lastNarrationTick = 0;

function completeBookTimeline() {
  return normalizedChapterDurations(deps.getCurrentBook?.(), deps.getChapters?.().length || 0);
}

function paintProgressLabels({ current, total, remaining, percent, context }) {
  const rate = Number(deps.getCurrentPlaybackSpeed?.()) || 1;
  const listeningRemaining = Math.max(0, remaining) / rate;
  const currentEl = document.getElementById('chapter-progress-current');
  const totalEl = document.getElementById('chapter-progress-total');
  const contextEl = document.getElementById('player-progress-context');
  if (currentEl) currentEl.textContent = formatTime(current);
  if (totalEl) {
    // "−31:22": listening time left in the chapter at the current speed.
    totalEl.textContent = getTimeDisplayMode() === 'remaining'
      ? `−${formatTime(listeningRemaining)}`
      : formatTime(total);
    totalEl.setAttribute('aria-label', getTimeDisplayMode() === 'remaining'
      ? `${formatTime(listeningRemaining)} listening time left at ${rate}x. Show total audio time`
      : `${formatTime(total)} total audio time. Show listening time left`);
  }
  if (contextEl) contextEl.textContent = context;
  const slider = document.getElementById('progress-slider');
  if (slider && Number.isFinite(percent)) {
    slider.value = Math.max(0, Math.min(100, percent));
    slider.style.setProperty('--seek-percent', `${slider.value}%`);
    // The place in the book is known from here on (offersNarrator).
    if (!(Number(slider.dataset.duration) > 0)) scheduleNarrationSync();
    slider.dataset.duration = String(total);
    slider.setAttribute('aria-valuetext', `${formatTime(current)} of ${formatTime(total)}, ${context}. ${formatTime(listeningRemaining)} listening time left at ${rate}x`);
  }
}

function handleProgressKey(event) {
  const seconds = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5, PageDown: -30, PageUp: 30 };
  if (!(event.key in seconds) && event.key !== 'Home' && event.key !== 'End') return;
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  const slider = event.currentTarget;
  const duration = Number(slider.dataset.duration);
  if (!(duration > 0)) return;
  const percent = event.key === 'Home' ? 0 : event.key === 'End' ? 100
    : Number(slider.value) + seconds[event.key] / duration * 100;
  slider.value = Math.max(0, Math.min(100, percent));
  slider.dispatchEvent(new Event('input', { bubbles: true }));
  slider.dispatchEvent(new Event('change', { bubbles: true }));
}

export function refreshPlaybackTimes() {
  paintChapterTimes(lastChunkTimeData);
  updateBookProgress();
}

export function setPlaybackBuffering(buffering) {
  const status = document.getElementById('playback-buffering');
  if (status) status.hidden = !buffering;
}

export function getPlaybackProgressScope() {
  return playbackProgressScope;
}

export function getBookSeekTarget(percent) {
  return bookTimelineSeekTarget(completeBookTimeline(), percent);
}

export function syncPlaybackProgressScope() {
  const scopeControl = document.getElementById('player-progress-scope');
  const durations = completeBookTimeline();
  const bookButton = document.querySelector('[data-progress-scope="book"]');
  const hasBookTimeline = Boolean(durations);

  if (!hasBookTimeline && playbackProgressScope === 'book') playbackProgressScope = 'chapter';
  if (scopeControl) scopeControl.hidden = !hasBookTimeline;
  if (bookButton) {
    bookButton.disabled = !hasBookTimeline;
    bookButton.title = hasBookTimeline ? '' : 'Book seeking needs a duration for every chapter';
  }
  document.querySelectorAll('[data-progress-scope]').forEach(button => {
    const active = button.dataset.progressScope === playbackProgressScope;
    button.setAttribute('aria-pressed', String(active));
    button.classList.toggle('active', active);
  });
  const slider = document.getElementById('progress-slider');
  slider?.setAttribute('aria-label', deps.getCurrentBook?.()?.importing ? 'Available audio' :
    playbackProgressScope === 'book' ? 'Book progress' : 'Chapter progress');
  document.getElementById('chapter-progress-total')?.setAttribute(
    'aria-label',
    `Toggle ${playbackProgressScope === 'book' ? 'book' : 'chapter'} time display`
  );
}

export function setPlaybackProgressScope(scope) {
  const next = scope === 'book' && completeBookTimeline() ? 'book' : 'chapter';
  if (next === playbackProgressScope) return;
  playbackProgressScope = next;
  syncPlaybackProgressScope();
  paintChapterTimes(lastChunkTimeData);
  updateBookProgress();
}

function getTimeDisplayMode() {
  const localMode = readText(TIME_DISPLAY_KEY, '');
  if (localMode) return localMode === 'remaining' ? 'remaining' : 'total';
  return getProgressDisplayMode() === 'remaining' ? 'remaining' : 'total';
}

// Paints the split chapter time labels. Called from the engine's time-update
// callback and from the label's own tap handler (using the last known
// times), so toggling feels instant without waiting for the next tick.
export function paintChapterTimes(data) {
  if (data) lastChunkTimeData = data;
  if (!data) return;
  syncPlaybackProgressScope();
  syncMiniPlayerTimeLeft();
  // "ready ahead" shrinks as playback moves; refresh it now and then.
  const now = Date.now();
  if (now - lastNarrationTick > 5000) {
    lastNarrationTick = now;
    syncNarration();
  }
  const durations = completeBookTimeline();
  if (playbackProgressScope === 'book' && durations) {
    const position = bookTimelinePosition(durations, deps.getCurrentChapter(), data.currentTime);
    if (position) {
      paintProgressLabels({
        current: position.elapsed,
        total: position.total,
        remaining: position.remaining,
        percent: position.percent,
        context: `${Math.round(position.percent)}% of book`
      });
      return;
    }
  }

  const total = data.totalTime || 0;
  const current = data.currentTime || 0;
  paintProgressLabels({
    current,
    total,
    remaining: total - current,
    percent: data.progressPercent,
    context: deps.getCurrentBook?.()?.importing ? 'Available audio' : chapterProgressContext(deps.getChapters(), deps.getCurrentChapter())
  });
}

// Scrub preview — while the user drags the progress slider we paint the time
// label locally from the slider percent and the last known chapter duration.
// No engine seek and no network; the real seek runs on release ('change').
export function paintScrubPreview(percent) {
  if (!lastChunkTimeData) return;
  const clamped = Math.max(0, Math.min(100, percent));
  if (playbackProgressScope === 'book') {
    const target = getBookSeekTarget(clamped);
    if (target) {
      paintProgressLabels({
        current: target.elapsed,
        total: target.total,
        remaining: target.total - target.elapsed,
        percent: clamped,
        context: `${Math.round(clamped)}% of book`
      });
      return;
    }
  }
  const totalTime = lastChunkTimeData.totalTime || 0;
  paintChapterTimes({ ...lastChunkTimeData, progressPercent: clamped, currentTime: (clamped / 100) * totalTime });
}

export function toggleTimeDisplayMode() {
  const next = getTimeDisplayMode() === 'total' ? 'remaining' : 'total';
  writeText(TIME_DISPLAY_KEY, next);
  setClientSetting('progressDisplayMode', next === 'remaining' ? 'remaining' : 'elapsed');
  paintChapterTimes(lastChunkTimeData);
}

export function syncTimeDisplayModeFromClientSettings() {
  const mode = getProgressDisplayMode() === 'remaining' ? 'remaining' : 'total';
  writeText(TIME_DISPLAY_KEY, mode);
  paintChapterTimes(lastChunkTimeData);
}


export function isPlaybackActionRequired(state) {
  return state === 'resume';
}

export function playbackNoticeStateForResumePrompt(visible) {
  return visible ? 'resume' : 'hidden';
}

export function setPlaybackReliabilityState(state, text) {
  if (!playbackReliability || !playbackReliabilityText) return;
  const normalizedState = state || 'hidden';
  const shouldShow = needsReliablePlayback() && isPlaybackActionRequired(normalizedState);
  playbackReliability.dataset.state = normalizedState;
  playbackReliability.hidden = !shouldShow;
  markInlineStatus(playbackReliability, shouldShow && normalizedState === 'resume' ? 'playback-interrupted' : null);
  if (shouldShow) playbackReliabilityText.textContent = text;
  syncMiniPlayerInfo();
}

export function setResumePromptVisible(visible) {
  if (!playbackResumePrompt) return;
  const noticeState = playbackNoticeStateForResumePrompt(visible);
  playbackResumePrompt.hidden = !(visible && needsReliablePlayback());
  setPlaybackReliabilityState(
    noticeState,
    noticeState === 'resume' ? 'Tap to resume' : ''
  );
}


function humanizeWaitingMessage(message) {
  if (message === 'Generating audio…') return 'Jumping ahead — generating this part first';
  return message;
}

export function handleChunkWaiting(message) {
  setPlaybackBuffering(false);
  if (!narrationPreparingStartedAt) narrationPreparingStartedAt = Date.now();
  showAudioLoading(humanizeWaitingMessage(message) || 'Preparing narration…', {
    detail: narrationPreparationDetail(),
    percent: 0,
    indeterminate: true,
    status: 'preparing'
  });
}

export function handleChunkPreparing(info) {
  const target = (info.targetChunk ?? 0) + 1;
  const isOpeningAudio = target === 1;
  if (info.targetStatus === 'ready' || info.targetStatus === 'error') {
    narrationPreparingStartedAt = 0;
  } else if (!narrationPreparingStartedAt) {
    narrationPreparingStartedAt = Date.now();
  }

  let title = isOpeningAudio ? 'Preparing narration…' : 'Preparing next audio…';
  let detail = narrationPreparationDetail();

  if (info.targetStatus === 'ready') {
    // The server has the audio; the player may not hold it yet. Say so until
    // Play works, instead of "ready" beside a Play button that is not.
    title = 'Loading audio…';
    detail = '';
  } else if (info.targetStatus === 'generating') {
    detail = isOpeningAudio ? narrationPreparationDetail() : 'Finishing the next audio.';
  } else if (info.targetStatus === 'queued') {
    detail = isOpeningAudio ? narrationPreparationDetail() : 'Preparing the next audio.';
  } else if (info.targetStatus === 'error') {
    // Route failures through the overlay error state so the spinner is replaced
    // by Retry/Dismiss controls instead of spinning next to failure copy.
    setChunkOverlayState('error', {
      message: 'Narration needs attention',
      detail: isOpeningAudio
        ? 'Narration failed before playback could start.'
        : 'Narration failed for this part of the chapter.'
    });
    return;
  }

  showAudioLoading(title, {
    detail,
    percent: 0,
    indeterminate: true,
    status: info.targetStatus === 'ready' ? 'ready' : (info.targetStatus === 'generating' ? 'generating' : 'preparing')
  });
  if (info.targetStatus === 'ready') dismissLoadingWhenPlayable();
}

let loadingDismissTimer = null;
function dismissLoadingWhenPlayable() {
  clearTimeout(loadingDismissTimer);
  loadingDismissTimer = setTimeout(() => {
    if (audioLoading?.dataset.status !== 'ready') return;
    if (deps.getPlaybackControlState?.()?.preparing) dismissLoadingWhenPlayable();
    else hideAudioLoading();
  }, 300);
}

function narrationPreparationDetail() {
  if (!narrationPreparingStartedAt) return 'Play is available when audio is ready.';
  const elapsedSeconds = Math.floor((Date.now() - narrationPreparingStartedAt) / 1000);
  if (elapsedSeconds < 8) return 'Play is available when audio is ready.';
  return `Still preparing. ${formatElapsed(elapsedSeconds)} elapsed.`;
}

function formatElapsed(seconds) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes <= 0) return `${remainder}s`;
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
}

export function displayChapterTitle(chapter, fallbackIndex = 0) {
  const raw = String(chapter?.title || `Chapter ${fallbackIndex + 1}`)
    .replace(/\s+/g, ' ')
    .trim();
  const expandedNumericTitle = expandNumericChapterTitle(raw);
  if (hasAuthoredTitle(chapter) || expandedNumericTitle !== raw) return expandedNumericTitle;

  return inferredChapterTitle(raw);
}

export function updateChapterTrigger() {
  updateBookProgress();
  syncNarration();
  const chapters = deps.getChapters?.() || [];
  const index = deps.getCurrentChapter?.() || 0;
  if (!chapterTriggerTitle || !chapters[index]) return;
  const { ordinal, name } = chapterRowLabels(chapters, index);
  const ordinalEl = document.getElementById('chapter-trigger-ordinal');
  if (ordinalEl) ordinalEl.textContent = ordinal;
  chapterTriggerTitle.textContent = name;
  chapterTriggerTitle.hidden = !name;
  chapterSheetBtn?.setAttribute('aria-label', `${[ordinal, name].filter(Boolean).join(', ')}. Open chapter list`);
}

// The chapter row: "Chapter 12 of 50" over the chapter's own name. A name
// that would only repeat the number keeps its full title.
export function chapterRowLabels(chapters, index) {
  const chapter = chapters?.[index];
  if (!chapter) return { ordinal: '', name: '' };
  const title = displayChapterTitle(chapter, index);
  // One numbering rule (chapterNumbering): an unnumbered section (Prologue,
  // Copyright, a part divider) is shown by its own name alone.
  const numbering = chapterNumbering(chapters);
  if (!numbering.numbers[index]) return { ordinal: title, name: '' };
  const ordinal = chapterPositionLabel(chapters, index);
  const part = numbering.parts?.[index];
  if (part) return { ordinal, name: part.name };
  let name = title;
  if (/^Chapter \d+ of \d+$/.test(ordinal)) {
    const marker = chapterMarker(title);
    if (marker?.explicit) {
      const rest = title.slice(marker.label.length).replace(/^\s*[:.),;…?\p{Pd}−]?\s*/u, '');
      if (rest) name = rest;
    }
  }
  return { ordinal, name };
}

// The open book's progress at the live player speed. One computation feeds
// the player's book sentence and the mini player.
function currentBookProgress() {
  const book = deps.getCurrentBook?.();
  if (!book || !deps.getChapters?.().length) return null;
  return bookProgressInfo(book, {
    chapterIndex: deps.getCurrentChapter(),
    timestamp: deps.getCurrentChapterTime?.() || 0,
    finished: deps.getCurrentBookFinished()
  }, deps.getCurrentPlaybackSpeed());
}

// "9h 12m left in book", from the shared time-left helper. It is listening
// time at the current speed, which the Speed tool below it states.
export function bookLineText(progress) {
  if (!progress || progress.timeLeft == null) return '';
  if (progress.timeLeft === 0) return 'Finished';
  return `${timeLeftLabel(progress.timeLeft, progress.speed, { withSpeed: false })} in book`;
}

// Book position sits between the chapter times under the scrubber; book-wide
// seeking lives in the ••• menu (Go to position in book).
let lastBookLine = null;
export function updateBookProgress() {
  syncMiniPlayerTimeLeft();
  const lineEl = document.getElementById('player-book-line');
  const progress = deps.getCurrentBook?.() && deps.getChapters?.().length ? currentBookProgress() : null;
  const text = bookLineText(progress);
  if (lineEl && text !== lastBookLine) {
    lineEl.textContent = text;
    lineEl.hidden = !text;
    lastBookLine = text;
  }
  updateStartOverButton();
}

// Start over sits in the ••• menu behind its confirmation, so it is offered
// for any open book rather than only near the end.
function updateStartOverButton() {
  if (!startOverBtn) return;
  startOverBtn.hidden = !deps.getCurrentBook?.();
}

// ---- Page colour --------------------------------------------------------------
// The player's ground is a strong colour from the open book's cover
// (util/cover-ground.mjs keeps the text contrast). player.css reads the two
// colours; a cover that gives none keeps the neutral ground.
export function updatePlayerAmbient(coverUrl) {
  const playerView = document.getElementById('player-view');
  if (!playerView) return;
  const requestId = ++ambientRequestId;
  const paint = ground => {
    playerView.toggleAttribute('data-tinted', Boolean(ground));
    for (const scheme of ['dark', 'light']) {
      if (ground) playerView.style.setProperty(`--player-ground-${scheme}`, `rgb(${ground[scheme].join(' ')})`);
      else playerView.style.removeProperty(`--player-ground-${scheme}`);
    }
  };
  if (!coverUrl) {
    paint(null);
    return;
  }
  const img = new Image();
  img.onload = () => {
    if (requestId !== ambientRequestId) return;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 32;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      paint(coverGround(ctx.getImageData(0, 0, canvas.width, canvas.height).data));
    } catch {
      paint(null);
    }
  };
  img.onerror = () => {
    if (requestId === ambientRequestId) paint(null);
  };
  img.src = coverUrl;
}

let renderedChapters = null;
let renderedCurrent = null;

export function renderChapterList() {
  if (!chapterList) return;
  const durations = normalizedChapterDurations(deps.getCurrentBook(), deps.getChapters().length);
  // Premium mode: chapters whose premium audio is fully rendered get a
  // leading dot (text alternative via aria-label; color is never the sole
  // indicator — the dot itself is supplementary to the readiness copy in
  // the prep panel).
  const premiumMode = isPremiumVoiceSelected();
  const premiumReadiness = premiumMode ? getPremiumChapterReadiness() : [];
  // A collection prints its source-work headings above the pieces they cover.
  // Each heading opens an ARIA group so the listbox keeps announcing which work
  // a piece came from, and closes when the next heading starts.
  let openGroup = false;
  const openGroupFor = (heading) => {
    const prefix = openGroup ? '</div>' : '';
    openGroup = true;
    return `${prefix}<div class="chapter-list-group" role="group" aria-label="${escapeHTML(heading)}">`
      + `<p class="chapter-list-heading">${escapeHTML(heading)}</p>`;
  };
  const closeGroup = () => {
    if (!openGroup) return '';
    openGroup = false;
    return '</div>';
  };
  const chapters = deps.getChapters();
  // Without authored headings, rows that all start with the same part name
  // ("Part I: Sick Kids — Chapter 1", "… — Chapter 2") print that name once
  // as a group heading and keep only what differs.
  const current = deps.getCurrentChapter();
  const expanded = new Set();
  if (renderedChapters === chapters) {
    for (const item of chapterList.querySelectorAll('details[open]')) expanded.add(Number(item.dataset.start));
  }
  const revealCurrent = renderedChapters !== chapters || renderedCurrent !== current;
  renderedChapters = chapters;
  renderedCurrent = current;
  const rows = chapterListRows(chapters);
  const hasParts = rows.some(row => row.indices.length > 1);
  // Native disclosures and buttons cannot be nested inside a listbox.
  chapterList.setAttribute('role', hasParts ? 'group' : 'listbox');
  const premiumMark = '<span class="chapter-premium-dot" role="img" aria-label="Premium audio ready"></span>';
  const derived = chapters.some(chapter => chapter?.groupHeading) ? [] : sharedTitlePrefixes(rows.map(row => row.chapter));
  let derivedHeading = null;
  const rowTitle = ({ chapter, index, shared }) => displayChapterTitle(shared ? { ...chapter, title: shared.rest } : chapter, index);
  rows.forEach((row, position) => { row.shared = derived[position]; });
  const numbering = chapterNumbering(chapters);
  // "06 | 6. That he has…": when every numbered title already carries its own
  // number, the column only repeats it (or, in a book whose parts restart at
  // 1, shows a second, different number). The list drops the column; the
  // player's chapter row keeps "Chapter 30 of 278".
  const numberedRows = rows.filter(row => numbering.numbers[row.index]);
  const hideOrdinals = numberedRows.length > 0
    && numberedRows.every(row => numbering.parts?.[row.index] || titleLeadingNumber(rowTitle(row)) !== null);
  chapterList.classList.toggle('chapter-list--no-ordinal', hideOrdinals);
  const FRONT_MATTER_TITLE = /^(front matter|back matter|dedication|epigraph|contents|table of contents|title page|copyright|acknowledg|also by|about the author|praise for|divider)\b/i;
  chapterList.innerHTML = rows.map(row => {
    const { chapter, index, indices, shared } = row;
    let groupHeading = '';
    if (chapter.groupHeading) {
      groupHeading = openGroupFor(chapter.groupHeading);
    } else if (shared && shared.heading !== derivedHeading) {
      groupHeading = openGroupFor(shared.heading);
    } else if (!shared && derivedHeading) {
      groupHeading = closeGroup();
    }
    if (!chapter.groupHeading) derivedHeading = shared?.heading || null;
    const isActive = indices.includes(current);
    const multipart = indices.length > 1;
    const title = rowTitle(row);
    // Front and back matter stay listed and selectable, but read as
    // secondary next to the numbered chapters.
    const auxiliary = !isNarrativeChapter(chapter)
      || (numberedRows.length > 0 && !numbering.numbers[index] && FRONT_MATTER_TITLE.test(title));
    const times = indices.map(i => Number(durations?.[i] || chapters[i].estimatedDuration));
    const dur = times.every(time => time > 0) ? formatDuration(times.reduce((a, b) => a + b, 0)) : '';
    const friendlyType = chapter.type && chapter.type !== 'content' && chapter.type !== 'chapter'
      ? friendlyChapterType(chapter.type)
      : '';
    // "Copyright / Copyright" says nothing twice.
    const typeLabel = friendlyType.toLowerCase() === title.toLowerCase() ? '' : friendlyType;
    const metaLabel = [multipart ? indices.length + ' parts' : '', isActive ? 'Now playing' : '', typeLabel].filter(Boolean).join(' \u00b7 ');
    const classes = ['chapter-list-item'];
    if (isActive && !multipart) classes.push('active');
    if (multipart) classes.push('is-multipart');
    if (auxiliary) classes.push('is-auxiliary');
    const premiumDot = premiumMode && indices.every(i => premiumReadiness[i])
      ? premiumMark
      : '';
    // A row whose title already starts with its own number leaves the
    // column blank (the column stays, so titles still align).
    const repeats = !hideOrdinals && titleRepeatsChapterNumber(title, numbering.numbers[index]);
    const ordinal = hideOrdinals ? '' : chapterListOrdinal(chapters, index);
    if (repeats) classes.push('repeats-ordinal');
    const content = `
        <span class="chapter-list-index">${hideOrdinals ? '' : `${premiumDot}${repeats ? '<span aria-hidden="true"></span>' : ordinal}`}</span>
        <span class="chapter-list-copy">
          <span class="chapter-list-title">${hideOrdinals ? premiumDot : ''}${escapeHTML(title)}</span>
          <span class="chapter-list-meta">${escapeHTML(metaLabel)}</span>
        </span>
        <span class="chapter-list-duration">${dur ? escapeHTML(dur) : ''}</span>
        <span class="chapter-list-current" aria-hidden="true">${multipart ? '<span class="chapter-chevron"></span>' : isActive ? ICON_NOW_PLAYING : ''}</span>`;
    if (!multipart) {
      const state = hasParts ? `aria-current="${isActive}"` : `role="option" aria-selected="${isActive}"`;
      return `${groupHeading}<button class="${classes.join(' ')}" type="button" ${state} data-chapter-index="${index}">${content}</button>`;
    }
    const open = expanded.has(index) || (revealCurrent && isActive);
    const parts = indices.map((i, position) => {
      const active = current === i;
      const label = numbering.parts[i].rest;
      return `<button type="button" class="chapter-list-item chapter-part${active ? ' active' : ''}" data-chapter-index="${i}" aria-current="${active}">
        <span class="chapter-list-index"></span>
        <span class="chapter-list-copy">
          <span class="chapter-list-title">${premiumMode && premiumReadiness[i] ? premiumMark : ''}${escapeHTML(label)}</span>
          <span class="chapter-list-meta">${active ? 'Now playing' : ''}</span>
        </span>
        <span class="chapter-list-duration">${escapeHTML(formatDuration(times[position]))}</span>
        <span class="chapter-list-current" aria-hidden="true">${active ? ICON_NOW_PLAYING : ''}</span>
      </button>`;
    }).join('');
    return `${groupHeading}<details class="chapter-parts" data-start="${index}"${open ? ' open' : ''}>
      <summary class="${classes.join(' ')}">${content}</summary>
      <div role="group" aria-label="${escapeHTML(title)}">${parts}</div>
    </details>`;
  }).join('') + (openGroup ? '</div>' : '');
}

export function openChapterSheet() {
  if (!chapterSheet) return;
  renderedChapters = null;
  renderChapterList();
  deps.renderBookmarksSection?.();
  deps.renderPlacesSection?.();
  // Auto-scroll to the current chapter, but only after the sheet's own
  // slide-up transition finishes — scrolling mid-transition looks janky.
  const panel = chapterSheet.querySelector('.chapter-sheet-panel');
  let scrolled = false;
  const scrollToActive = () => {
    if (scrolled) return;
    scrolled = true;
    const activeItem = chapterList?.querySelector('.chapter-list-item.active');
    activeItem?.scrollIntoView({ block: 'center' });
  };
  panel?.addEventListener('transitionend', scrollToActive, { once: true });
  setTimeout(scrollToActive, 250);
  chapterSheetController?.open();
}

export function closeChapterSheet() {
  chapterSheetController?.close();
}

// UI-driven close (backdrop, ✕, chapter selection): consume the history entry
// pushed by openChapterSheet; fall back to a direct close if none exists.
export function dismissChapterSheet() {
  chapterSheetController?.dismiss();
}



// Audio loading UI helpers
// Segment-count polling for the loading overlay — owned entirely by this
// overlay (started on show, cleared on hide), independent of any engine
// timer. Paints "Preparing audio · N of M segments" with a determinate fill
// when the manifest is available; silently no-ops on fetch failure so the
// existing generic copy stays put.
let audioLoadingPollTimer = null;
let audioLoadingPollKey = null;
let unplayableLoadingKey = null;

function stopAudioLoadingPoll() {
  if (audioLoadingPollTimer) {
    clearInterval(audioLoadingPollTimer);
    audioLoadingPollTimer = null;
  }
  audioLoadingPollKey = null;
}

function startAudioLoadingPoll() {
  if (!deps.getCurrentBook()) return;
  const bookId = deps.getCurrentBook().id;
  const chapterIndex = deps.getCurrentChapter();
  const key = `${bookId}:${chapterIndex}`;
  if (audioLoadingPollTimer && audioLoadingPollKey === key) return; // already polling this chapter
  stopAudioLoadingPoll();
  audioLoadingPollKey = key;

  const poll = async () => {
    const stillRelevant = deps.getCurrentBook() && deps.getCurrentBook().id === bookId && deps.getCurrentChapter() === chapterIndex &&
      audioLoading && audioLoading.style.display !== 'none';
    if (!stillRelevant) {
      stopAudioLoadingPoll();
      return;
    }
    try {
      const data = await apiGet(`/api/chunks/${encodeURIComponent(bookId)}/${chapterIndex}/status`);
      if (audioLoadingPollKey !== key) return;
      if (data.status === 'unplayable' || data.retryable === false) {
        unplayableLoadingKey = key;
        showAudioLoading('This section has no playable text', {
          status: 'error', detail: 'Select the next section from Contents.'
        });
        return;
      }
      if (!Number.isFinite(data.totalChunks) || data.totalChunks <= 0) return;
      if (loadingDetail) {
        loadingDetail.textContent = `Preparing audio · ${data.readyChunks} of ${data.totalChunks} segments`;
      }
      if (audioLoadingFill) {
        const percent = Math.min(100, Math.max(0, Math.round(100 * data.readyChunks / data.totalChunks)));
        audioLoadingFill.style.width = `${percent}%`;
      }
    } catch {
      // Fall back to whatever generic text is already painted.
    }
  };
  poll();
  audioLoadingPollTimer = setInterval(poll, 1500);
}

// A failure card is replaced only by a new load intent (app.js resets the
// status first), never by a late "still preparing" engine callback.
// Ownership needs both: a failure status and its card on screen. Once the
// card is dismissed (status idle) or replaced, ordinary updates paint again.
function statusOwnsCard() {
  return Boolean(audioLoading && audioLoading.dataset.owner === 'status' && isShownEl(audioLoading));
}

function failureOwnsCard() {
  return isPlayerFailureState(deps.getPlayerStatus?.()?.state) && statusOwnsCard();
}

export function showAudioLoading(text, options = {}) {
  if (failureOwnsCard() && (options.status || 'preparing') !== 'error') return;
  const key = `${deps.getCurrentBook?.()?.id}:${deps.getCurrentChapter?.()}`;
  if (unplayableLoadingKey === key) {
    text = 'This section has no playable text';
    options = { status: 'error', detail: 'Select the next section from Contents.' };
  } else {
    unplayableLoadingKey = null;
  }
  if (audioLoading && loadingText) {
    loadingText.textContent = text;
    const status = options.status || 'preparing';
    markInlineStatus(audioLoading, status === 'error' ? (options.toastKey || 'audio-error') : null);
    audioLoading.dataset.status = status;
    audioLoading.classList.toggle('is-indeterminate', Boolean(options.indeterminate));
    if (loadingDetail) {
      loadingDetail.textContent = options.detail || '';
    }
    if (audioLoadingFill) {
      const percent = Number.isFinite(options.percent)
        ? Math.min(100, Math.max(0, options.percent))
        : 0;
      audioLoadingFill.style.width = `${percent}%`;
    }
    audioLoading.style.display = 'flex';
    syncPlaybackControls();

    if (status === 'preparing' || status === 'generating') {
      startAudioLoadingPoll();
    } else {
      stopAudioLoadingPoll();
    }
  }
}

export function hideAudioLoading() {
  unplayableLoadingKey = null;
  if (audioLoading) {
    audioLoading.style.display = 'none';
    audioLoading.dataset.status = '';
    audioLoading.dataset.owner = '';
    markInlineStatus(audioLoading, null);
    audioLoading.classList.remove('is-indeterminate');
    narrationPreparingStartedAt = 0;
    stopAudioLoadingPoll();
    renderOverlayActions(null);
    if (loadingDetail) loadingDetail.textContent = '';
    if (audioLoadingFill) audioLoadingFill.style.width = '0%';
    syncPlaybackControls();
  }
}

// Single source of truth for the chunk-prep overlay.
//   'preparing' — spinner + progress, no action buttons
//   'error'     — spinner hidden, message + Retry/Dismiss buttons
//   'hidden'    — overlay dismissed
// options: { message, detail, onRetry }. When onRetry is omitted, Retry
// re-invokes chapter preparation for the current chapter via deps.loadChapter.
export function setChunkOverlayState(state, options = {}) {
  if (!audioLoading) return;
  if (state === 'hidden') {
    hideAudioLoading();
    return;
  }
  // 'offline' is a situation, not a failure: neutral surface, no retry button
  // (a retry is guaranteed to fail with no connection — the caller auto-resumes
  // on the 'online' event instead).
  // 'engine' is the narrator engine starting: a waiting state with Retry.
  if (state === 'error' || state === 'offline' || state === 'engine') {
    stopAudioLoadingPoll();
    audioLoading.dataset.status = state;
    audioLoading.dataset.owner = options.toastKey === 'player-failure' ? 'status' : '';
    audioLoading.classList.remove('is-indeterminate');
    markInlineStatus(audioLoading, options.toastKey || (state !== 'offline' ? 'audio-error' : null));
    if (loadingText) loadingText.textContent = options.message || 'Narration needs attention';
    if (loadingDetail) loadingDetail.textContent = options.detail || '';
    if (audioLoadingFill) audioLoadingFill.style.width = '0%';
    audioLoading.style.display = 'flex';
    syncPlaybackControls();
    renderOverlayActions(state === 'offline' ? { dismissOnly: true } : options);
    return;
  }
  // 'preparing' (default)
  if (failureOwnsCard()) return;
  showAudioLoading(options.message || 'Preparing narration…', {
    detail: options.detail || '',
    indeterminate: options.indeterminate !== false,
    status: 'preparing'
  });
  renderOverlayActions(null);
}

function renderOverlayActions(options) {
  if (!audioLoadingActions) return;
  audioLoadingActions.innerHTML = '';
  if (!options) {
    audioLoadingActions.hidden = true;
    return;
  }
  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'pl-btn pl-btn-secondary';
  dismissBtn.textContent = options.dismissOnly ? 'OK' : 'Dismiss';
  const ownedByStatus = options.toastKey === 'player-failure';
  dismissBtn.addEventListener('click', () => {
    hideAudioLoading();
    if (ownedByStatus) deps.dismissPlayerFailure?.();
  });
  if (options.dismissOnly) {
    audioLoadingActions.append(dismissBtn);
    audioLoadingActions.hidden = false;
    return;
  }
  const retry = () => {
    // A status-owned card stays until the status model repaints it (the
    // retry's new intent replaces it with progress, then the card or a
    // playable player). Hiding it first left a blank player on a failed
    // deep-link retry.
    if (!ownedByStatus) hideAudioLoading();
    if (typeof options.onRetry === 'function') options.onRetry();
    else deps.loadChapter?.(deps.getCurrentChapter?.());
  };
  const buttons = [];
  if (options.retry !== false) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'pl-btn pl-btn-primary';
    retryBtn.textContent = options.retryLabel || 'Retry';
    retryBtn.addEventListener('click', retry);
    buttons.push(retryBtn);
  }
  // The second recovery path: switch this book to the instant narrator when
  // one is offered (then retry once the choice is saved), otherwise open the
  // narrator picker. A failure that a narrator cannot fix (offline, too many
  // requests, missing book) offers neither.
  if (options.instant !== false) {
    const fallback = document.getElementById('narration-fallback');
    const canUseInstant = fallback && !fallback.hidden && fallback.value !== 'instant';
    const altBtn = document.createElement('button');
    altBtn.type = 'button';
    altBtn.className = 'pl-btn pl-btn-secondary';
    altBtn.textContent = canUseInstant ? 'Use instant narrator' : 'Change narrator';
    altBtn.addEventListener('click', () => {
      if (canUseInstant) chooseNarrationFallback('instant').then(retry);
      else document.getElementById('player-voice-status')?.click();
    });
    buttons.push(altBtn);
  }
  dismissBtn.className = 'pl-textbtn pl-card-dismiss';
  if (options.dismiss !== false) buttons.push(dismissBtn);
  audioLoadingActions.append(...buttons);
  audioLoadingActions.hidden = false;
}


// The failure card, painted from the player status model (js/player-status.mjs).
// One tinted card: the reason in plain words, Retry, and Use instant narrator
// where that applies. The preparing card and the iPhone notice step aside.
let paintedFailureRevision = -1;
export function renderPlayerStatus(status = deps.getPlayerStatus?.()) {
  const book = deps.getCurrentBook?.();
  // No book yet (a deep link whose open failed): the status names the route's book.
  const ownBook = status && (book ? String(status.bookId) === String(book.id) : status.bookId != null);
  if (status && isPlayerFailureState(status.state) && ownBook) {
    if (paintedFailureRevision !== status.revision) {
      paintedFailureRevision = status.revision;
      if (playbackReliability) {
        playbackReliability.hidden = true;
        markInlineStatus(playbackReliability, null);
      }
      if (playbackResumePrompt) playbackResumePrompt.hidden = true;
      setChunkOverlayState(status.state === 'engine-starting' ? 'engine' : 'error', {
        message: status.title,
        detail: status.detail,
        toastKey: 'player-failure',
        retry: status.retry,
        instant: status.instant,
        // A book that never opened has nothing behind the card, so the card
        // stays (close the player to leave); a chapter failure can be dismissed.
        dismiss: status.chapterIndex !== null,
        onRetry: () => deps.retryPlayerFailure?.()
      });
    }
  } else if (paintedFailureRevision !== -1) {
    paintedFailureRevision = -1;
    if (audioLoading && ['error', 'engine'].includes(audioLoading.dataset.status) && audioLoading.dataset.owner === 'status') {
      hideAudioLoading();
    }
  }
  syncPlaybackControls();
  syncMiniPlayerTimeLeft({ force: true });
}

// --- Narration line and cards ---
// One row, "Ryan" over "2h 10m ready ahead", that opens the narrator picker. A
// narrator is chosen at the start of a book and rarely after it, so the line
// shows at the start, or when another narrator stands in or none is chosen;
// later the picker is in •••. It expands into a card while the book prepares, while a chapter loads, after
// a failure, or when playback needs a tap. voices.js keeps painting the
// narrator name, the preparation panel (#hq-voice-prep*) and the fallback
// choice; this module only composes them, so every preparation, recovery
// and reliability behaviour stays where it was.
let narrationEl = null;
let narrationLine = null;
let narrationReady = null;
let narrationCache = null;
let hqPrep = null;
let hqPrepBtn = null;
let hqPrepHeading = null;
let hqPrepStretch = null;
let hqPrepDetail = null;
let hqPrepChoice = null;
let hqPrepActions = null;
let hqPrepHeadAction = null;
let narrationSyncQueued = false;

const BOOK_START_SECONDS = 300;
let narratorOffer = null;

// Whether this visit to the player began at the start of the book. Settled
// once, when the first chapter is ready, so the page does not move while the
// listener looks at it.
function offersNarrator() {
  const bookId = deps.getCurrentBook?.()?.id ?? null;
  if (bookId === null || document.body.dataset.view !== 'player') narratorOffer = null;
  else if (narratorOffer?.bookId !== bookId) {
    const loaded = Number(document.getElementById('progress-slider')?.dataset.duration) > 0 && !isShownEl(audioLoading);
    if (!loaded) return false;
    // Front matter counts as the start; so does the first numbered chapter.
    const first = chapterNumbering(deps.getChapters?.()).numbers.findIndex(Boolean);
    narratorOffer = {
      bookId,
      open: deps.getCurrentChapter?.() <= Math.max(0, first) && (deps.getCurrentChapterTime?.() || 0) < BOOK_START_SECONDS
    };
  }
  return Boolean(narratorOffer?.open);
}

// How much room preparation gets on the page. A book prepares for hours; the
// listener has something to decide only when the ready audio is about to end.
//   none  half an hour or the rest of the book is ready (••• has the controls)
//   row   there is audio to play, but little of it; ••• has the controls
//   card  it needs the listener: failed, or nothing ready to play
const PREP_QUIET_SECONDS = 30 * 60;
const PREP_RETURN_SECONDS = 25 * 60;
let prepQuiet = false;
const PREP_WORDS = { generating: 'Preparing', paused: 'Preparing', userPaused: 'Paused', engineOffline: 'Narrator offline' };

function prepRoom(state, ahead) {
  if (['ready', 'loading'].includes(state)) return 'none';
  if (state === 'error') return 'card';
  const restReady = Boolean(ahead) && ahead.firstUnready === null && ahead.ready > 0;
  prepQuiet = restReady || (ahead?.seconds || 0) >= (prepQuiet ? PREP_RETURN_SECONDS : PREP_QUIET_SECONDS);
  if (prepQuiet) return 'none';
  const playable = Boolean(ahead) && ahead.seconds > 0 && ahead.firstUnready !== deps.getCurrentChapter?.();
  return playable ? 'row' : 'card';
}

function initNarration() {
  narrationEl = document.getElementById('player-narration');
  narrationLine = document.getElementById('player-voice-status');
  narrationReady = document.getElementById('player-narration-ready');
  narrationCache = document.getElementById('player-voice-cache');
  hqPrep = document.getElementById('hq-voice-prep');
  hqPrepBtn = document.getElementById('hq-voice-prep-btn');
  hqPrepHeading = document.getElementById('hq-prep-heading');
  hqPrepStretch = document.getElementById('hq-prep-stretch');
  hqPrepDetail = document.getElementById('hq-voice-prep-detail');
  hqPrepChoice = document.getElementById('hq-prep-choice');
  hqPrepActions = document.getElementById('hq-prep-actions');
  hqPrepHeadAction = hqPrep?.querySelector('.pl-card-head-action') || null;
  if (!narrationEl) return;

  for (const surface of [narrationEl, document.getElementById('player-more-sheet')]) {
    surface?.addEventListener('click', event => {
      const choice = event.target.closest('[data-fallback-choice]');
      if (!choice || choice.disabled) return;
      void chooseNarrationFallback(choice.dataset.fallbackChoice);
    });
  }
  document.getElementById('player-prep-row')?.addEventListener('click', () => moreSheetController?.open());
  document.getElementById('player-more-prep-btn')?.addEventListener('click', () => hqPrepBtn?.click());

  if (typeof MutationObserver !== 'function') return;
  const observer = new MutationObserver(scheduleNarrationSync);
  const watch = (el, options) => { if (el) observer.observe(el, options); };
  watch(hqPrep, { attributes: true, attributeFilter: ['hidden', 'data-state'] });
  watch(document.body, { attributes: true, attributeFilter: ['data-view'] });
  for (const id of ['hq-voice-prep-title', 'hq-voice-prep-detail', 'hq-voice-prep-count', 'player-voice-name', 'player-voice-cache']) {
    watch(document.getElementById(id), { childList: true, characterData: true, subtree: true });
  }
  watch(hqPrepBtn, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
  watch(document.getElementById('narration-fallback'), {
    attributes: true, attributeFilter: ['hidden', 'disabled'], childList: true, characterData: true, subtree: true
  });
  watch(audioLoading, { attributes: true, attributeFilter: ['style', 'data-status'] });
  watch(playbackReliability, { attributes: true, attributeFilter: ['hidden'] });
  watch(playbackResumePrompt, { attributes: true, attributeFilter: ['hidden'] });
  watch(document.getElementById('sleep-recovery'), { attributes: true, attributeFilter: ['hidden'] });
  syncNarration();
}

function scheduleNarrationSync() {
  if (narrationSyncQueued) return;
  narrationSyncQueued = true;
  queueMicrotask(() => {
    narrationSyncQueued = false;
    syncNarration();
  });
}

// Saves the "if a chapter isn't ready" choice through the existing control
// (voices.js persists it on change). Resolves once the save settles.
export function chooseNarrationFallback(value) {
  const select = document.getElementById('narration-fallback');
  if (!select || select.hidden || select.disabled) return Promise.resolve(false);
  if (select.value === value) return Promise.resolve(true);
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  scheduleNarrationSync();
  return new Promise(resolve => {
    const started = Date.now();
    const check = () => {
      if (!select.disabled || Date.now() - started > 8000) resolve(true);
      else setTimeout(check, 100);
    };
    setTimeout(check, 50);
  });
}

// Listening time already prepared from the current position at the current
// speed, from the narration summary voices.js keeps for the player.
function readyAhead(summary) {
  if (summary.readyAheadSeconds === null) return null;
  return {
    seconds: summary.readyAheadSeconds,
    firstUnready: summary.firstUnreadyChapter,
    ready: summary.readyChapters,
    total: summary.totalChapters
  };
}

function readyAheadText(ahead, state) {
  if (state === 'ready' || (ahead && ahead.firstUnready === null && ahead.ready > 0)) return 'All ready';
  if (!ahead) return '';
  if (ahead.seconds > 0) return `${formatDuration(ahead.seconds)} ready ahead`;
  return state === 'generating' ? 'Preparing' : 'Not ready yet';
}

function isShownEl(el) {
  return Boolean(el && !el.hidden && el.style.display !== 'none');
}

export function syncNarration() {
  if (!narrationEl) return;
  const summary = getNarrationSummary({
    speed: deps.getCurrentPlaybackSpeed?.(),
    chapterTime: deps.getCurrentChapterTime?.() || 0
  });
  const name = summary.name;
  const preparingName = summary.selectedName;
  const hqVisible = Boolean(hqPrep && !hqPrep.hidden);
  const hqState = hqPrep?.dataset.state || 'idle';
  const hqError = hqVisible && hqState === 'error';
  const loadingShown = isShownEl(audioLoading);
  const loadingStatus = audioLoading?.dataset.status || '';
  const audioError = loadingShown && ['error', 'engine'].includes(loadingStatus);
  // One card at a time: while a playback failure shows, the preparation card
  // steps aside (its own failure still shows when nothing else does).
  const ahead = hqVisible ? readyAhead(summary) : null;
  const room = hqVisible && !(audioError && !hqError) ? prepRoom(hqState, ahead) : 'none';
  const hqCard = room === 'card';
  const fallback = document.getElementById('narration-fallback');
  const fallbackOffered = Boolean(fallback && !fallback.hidden);

  // The actual narrator, with useful readiness under the name. The engine
  // remains in the accessible label and narrator-selection sheet.
  const ready = hqVisible && !summary.differsFromSelected ? readyAheadText(ahead, hqState)
    : summary.recommendedRecording && !summary.differsFromSelected ? 'Audiobook recommended' : '';
  if (narrationReady) {
    narrationReady.textContent = ready;
    narrationReady.hidden = !ready || room === 'row';
  }
  if (narrationCache) narrationCache.hidden = !summary.differsFromSelected;
  const spoken = [name, summary.engineLabel, ready, summary.differsFromSelected ? narrationCache?.textContent : ''].filter(Boolean);
  narrationLine?.setAttribute('aria-label', `Narration: ${spoken.join(', ')}. ${summary.recording ? 'Recording details' : 'Change narrator'}`);
  const moreNarrator = document.getElementById('player-more-narrator');
  if (moreNarrator) moreNarrator.textContent = [name, summary.differsFromSelected ? narrationCache?.textContent : ready].filter(Boolean).join(' · ');

  // The preparation row, and the same controls in •••.
  const preparing = hqVisible && !['ready', 'loading'].includes(hqState);
  const prepRow = document.getElementById('player-prep-row');
  if (prepRow) {
    prepRow.hidden = room !== 'row';
    const instant = fallbackOffered && fallback.value === 'instant';
    document.getElementById('player-prep-ready').textContent = `${PREP_WORDS[hqState] || 'Not preparing'} · ${readyAheadText(ahead, hqState)}`;
    document.getElementById('player-prep-then').textContent = instant
      ? `Then ${summary.instantVoiceName || 'the instant narrator'} takes over` : `Then waits for ${preparingName}`;
  }
  const morePrep = document.getElementById('player-more-prep');
  if (morePrep) morePrep.hidden = !preparing;
  const moreFallback = document.getElementById('player-more-fallback');
  if (moreFallback) {
    moreFallback.hidden = !preparing || !fallbackOffered;
    moreFallback.querySelectorAll('[data-fallback-choice]').forEach(button => {
      button.setAttribute('aria-pressed', String(fallback?.value === button.dataset.fallbackChoice));
      button.disabled = Boolean(fallback?.disabled);
    });
  }

  // The preparation card.
  if (hqPrep) {
    hqPrep.classList.toggle('is-collapsed', !hqCard);
    hqPrep.classList.toggle('is-error', hqError);
    markInlineStatus(hqPrep, hqError ? 'narration-prep-error' : null);
    const chapterNumbers = chapterNumbering(deps.getChapters?.());
    const readiness = getPremiumChapterReadiness();
    // A multipart chapter is ready only when every part is ready.
    const countedChapters = new Set(chapterNumbers.numbers.filter(Boolean)).size;
    const pending = new Set(chapterNumbers.numbers.filter((number, index) => number && !readiness[index]));
    const readyChapters = countedChapters - pending.size;
    const counts = ahead && countedChapters ? `${readyChapters} of ${countedChapters} chapters` : '';
    const moreCount = document.getElementById('player-more-prep-count');
    if (moreCount) moreCount.textContent = counts ? `${counts} ready` : '';
    let heading;
    if (hqError) {
      const at = ahead?.firstUnready != null ? ` at ${chapterPositionLabel(deps.getChapters?.(), ahead.firstUnready, { withTotal: false })}` : '';
      heading = `<strong>Narration failed</strong>${escapeHTML(at)} · ${escapeHTML(preparingName)}`;
    } else if (counts) {
      const lead = hqState === 'generating' ? `Preparing with ${preparingName}` : preparingName;
      heading = `<strong>${escapeHTML(lead)}</strong> · ${escapeHTML(counts)}`;
    } else {
      heading = `<strong>${escapeHTML(document.getElementById('hq-voice-prep-title')?.textContent || name)}</strong>`;
    }
    if (hqPrepHeading && hqPrepHeading.innerHTML !== heading) hqPrepHeading.innerHTML = heading;

    const stretchParts = [];
    if (ahead && !hqError) {
      if (ahead.seconds > 0) stretchParts.push(`${formatDuration(ahead.seconds)} ready ahead`);
      if (ahead.firstUnready !== null) stretchParts.push(`${chapterPositionLabel(deps.getChapters?.(), ahead.firstUnready, { withTotal: false })} not ready yet`);
    }
    const stretch = stretchParts.join(' · ');
    if (hqPrepStretch) {
      if (hqPrepStretch.textContent !== stretch) hqPrepStretch.textContent = stretch;
      hqPrepStretch.hidden = !stretch;
    }
    // voices.js words every state; while preparing runs normally the stretch
    // above already says it, unless the status is stale.
    const detailText = hqPrepDetail?.textContent || '';
    if (hqPrepDetail) hqPrepDetail.hidden = hqState === 'generating' && Boolean(stretch) && !/^Reconnecting/.test(detailText);

    // Pause / Resume / Prepare sit in the head; Retry becomes a full button.
    if (hqPrepBtn) {
      const home = hqError ? hqPrepActions : hqPrepHeadAction;
      if (home && hqPrepBtn.parentElement !== home) home.prepend(hqPrepBtn);
      hqPrepBtn.className = hqError ? 'pl-btn pl-btn-primary' : 'pl-textbtn';
      const label = hqPrepBtn.textContent.trim();
      const spokenLabel = label === 'Pause' ? 'Pause preparation'
        : label === 'Resume' ? 'Resume preparation' : label === 'Retry' ? 'Retry preparation' : label;
      hqPrepBtn.setAttribute('aria-label', spokenLabel);
      const moreButton = document.getElementById('player-more-prep-btn');
      if (moreButton) {
        moreButton.textContent = label;
        moreButton.setAttribute('aria-label', spokenLabel);
        moreButton.disabled = hqPrepBtn.disabled;
      }
    }
    if (hqPrepActions) {
      hqPrepActions.hidden = !hqError;
      const instant = hqPrepActions.querySelector('[data-fallback-choice="instant"]');
      if (instant) instant.hidden = !fallbackOffered || fallback.value === 'instant';
    }
    if (hqPrepChoice) {
      hqPrepChoice.hidden = !fallbackOffered || hqError;
      if (fallbackOffered) {
        hqPrepChoice.querySelectorAll('[data-fallback-choice]').forEach(chip => {
          const value = chip.dataset.fallbackChoice;
          const option = [...fallback.options].find(item => item.value === value);
          const label = value === 'wait' ? (option?.textContent || 'Wait') : 'Instant narrator';
          if (chip.textContent !== label) chip.textContent = label;
          if (value === 'instant' && option) chip.title = option.textContent;
          chip.setAttribute('aria-pressed', String(fallback.value === value));
          chip.disabled = fallback.disabled;
        });
      }
    }
  }

  // The chapter-loading card sets its own glyph from its status (CSS).
  const failed = hqError || audioError;
  // A card names the narrator itself, so the line steps aside for it.
  const lineShown = summary.differsFromSelected ||
    (!hqCard && !audioError && (offersNarrator() || summary.missing || summary.recording || summary.recommendedRecording));
  if (narrationLine) narrationLine.hidden = !lineShown;
  const card = hqCard || loadingShown || isShownEl(document.getElementById('sleep-recovery'));
  const notice = room === 'row' || isShownEl(playbackReliability) || isShownEl(playbackResumePrompt);
  narrationEl.dataset.mode = failed ? 'failed' : card ? 'card' : lineShown || notice ? 'line' : 'quiet';
}

// --- ••• menu ---
let moreSheetController = null;
let moreMenuReplaying = false;

function waitForSheetClose() {
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.removeEventListener('popstate', finish);
      setTimeout(resolve, 0);
    };
    window.addEventListener('popstate', finish);
    setTimeout(finish, 350);
  });
}

const DOWNLOAD_ROW_GLYPH = { start: 'M12 7.5v8.5m0 0-3.6-3.6M12 16l3.6-3.6', cancel: 'M9 9l6 6m0-6-6 6', remove: 'M8 12h8' };

let chosenDownload = null;

/** What a download row offers as it is shown. */
function downloadChoice(row) {
  return { bookId: row.dataset.downloadFor, action: row.dataset.downloadAction };
}

// The download row says and does what the library's book menu does.
function syncDownloadRow() {
  const row = document.getElementById('player-download-btn');
  const id = deps.getCurrentBook?.()?.id;
  const download = id && deps.getDownloadAction?.(id);
  if (!row || !download) return;
  document.getElementById('player-download-label').textContent = download.label;
  document.getElementById('player-download-note').textContent = download.lines.join('. ').replace(/\.\. /g, '. ');
  row.disabled = download.action === 'none';
  row.dataset.downloadAction = download.action;
  row.dataset.downloadFor = id;
  const remove = document.getElementById('player-download-remove-btn');
  remove.hidden = !download.removable;
  remove.dataset.downloadFor = id;
  row.querySelector('path').setAttribute('d', DOWNLOAD_ROW_GLYPH[download.action] || DOWNLOAD_ROW_GLYPH.start);
}

function initMoreMenu() {
  const sheet = document.getElementById('player-more-sheet');
  if (!sheet) return;
  moreSheetController = registerSheet(sheet, {
    backdrop: document.getElementById('player-more-backdrop'),
    closeBtn: document.getElementById('player-more-close'),
    focusTarget: () => sheet.querySelector('.player-more-panel'),
    initialFocus: () => document.getElementById('player-more-title'),
    onOpen: syncMoreMenu
  });
  document.getElementById('player-more-btn')?.addEventListener('click', () => moreSheetController.open());
  // The header shows one line each of title and author; this shows them whole.
  document.getElementById('player-about-btn')?.addEventListener('click', () => {
    const about = document.getElementById('player-about');
    moreSheetController.open();
    if (!about) return;
    about.open = true;
    requestAnimationFrame(() => about.scrollIntoView({ block: 'start' }));
  });

  // A row closes the menu first, then runs its existing action (which may
  // open its own sheet), so the history-backed sheets never interleave.
  // Programmatic clicks while the menu is closed (keyboard shortcuts) pass
  // straight through.
  sheet.addEventListener('click', event => {
    const row = event.target.closest('[data-more-row]');
    if (!row || moreMenuReplaying || !sheet.classList.contains('active')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (row.disabled) return;
    chosenDownload = row.dataset.downloadAction ? downloadChoice(row) : null;
    moreSheetController.dismiss();
    waitForSheetClose().then(() => {
      moreMenuReplaying = true;
      try { row.click(); } finally { moreMenuReplaying = false; }
    });
  }, true);

  for (const row of sheet.querySelectorAll('#player-download-btn, #player-download-remove-btn')) {
    row.addEventListener('click', () => {
      const { bookId, action } = chosenDownload || downloadChoice(row);
      chosenDownload = null;
      // The download went on while the menu closed. What was chosen may no
      // longer be on offer, and nothing else was chosen.
      const now = deps.getDownloadAction?.(bookId);
      if (now?.action === action || (action === 'remove' && now?.removable)) void deps.runDownloadAction?.(bookId, action);
    });
  }
  document.addEventListener('xandrio:offlinechange', syncDownloadRow);
  document.getElementById('player-queue-btn')?.addEventListener('click', () => {
    const book = deps.getCurrentBook?.();
    if (book?.id) deps.addToListeningQueue?.(book.id);
  });
  document.getElementById('player-book-seek-btn')?.addEventListener('click', openBookSeekSheet);

  sheet.querySelectorAll('[data-player-book-setting]').forEach(button => {
    button.addEventListener('click', () => {
      const key = button.dataset.playerBookSetting;
      const choice = button.dataset.choice;
      void saveBookSettingFromMenu(key, choice);
    });
  });
}

function syncMoreMenu() {
  const hasTimeline = Boolean(completeBookTimeline());
  const seekBtn = document.getElementById('player-book-seek-btn');
  if (seekBtn) seekBtn.disabled = !hasTimeline;
  const note = document.getElementById('player-book-seek-note');
  if (note) note.hidden = hasTimeline;
  syncDownloadRow();
  syncBookSettingControls();
  syncNarration();
}

function bookSettingChoice(key) {
  if (typeof playbackSpeed.getBookPlaybackSettingChoice === 'function') {
    return playbackSpeed.getBookPlaybackSettingChoice(key);
  }
  const settings = deps.getCurrentBookPlaybackSettings?.() || {};
  return Object.hasOwn(settings, key) ? (settings[key] ? 'on' : 'off') : 'default';
}

function paintBookSettingChoice(key, choice) {
  document.querySelectorAll(`[data-player-book-setting="${key}"]`).forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.choice === choice));
  });
}

function syncBookSettingControls() {
  for (const key of ['smartRewindEnabled', 'rollingOfflineEnabled']) paintBookSettingChoice(key, bookSettingChoice(key));
}

// Per-book Smart rewind and Automatic cache. Uses the speed module's
// serialized per-book save when it is available, otherwise the same
// saveBookPlaybackSettings path in order.
let menuSettingChain = Promise.resolve();
async function saveBookSettingFromMenu(key, choice) {
  const book = deps.getCurrentBook?.();
  if (!book) return;
  const value = choice === 'default' ? null : choice === 'on';
  paintBookSettingChoice(key, choice);
  let request;
  if (typeof playbackSpeed.setBookPlaybackSetting === 'function') {
    request = Promise.resolve(playbackSpeed.setBookPlaybackSetting(key, value));
  } else {
    if (!deps.saveBookPlaybackSettings) return;
    request = menuSettingChain.then(() => deps.saveBookPlaybackSettings(book.id, { [key]: value }));
    menuSettingChain = request.catch(() => undefined);
    request = request.catch(error => {
      showToast('Could not save book settings', 'error');
      throw error;
    });
  }
  try { await request; } catch {}
  if (deps.getCurrentBook?.() === book) syncBookSettingControls();
}

// --- Go to position in book ---
let bookSeekController = null;
let bookSeekSlider = null;

function initBookSeekSheet() {
  const sheet = document.getElementById('book-seek-sheet');
  if (!sheet) return;
  bookSeekSlider = document.getElementById('book-seek-slider');
  bookSeekController = registerSheet(sheet, {
    backdrop: document.getElementById('book-seek-backdrop'),
    closeBtn: document.getElementById('book-seek-close'),
    focusTarget: () => sheet.querySelector('.book-seek-panel'),
    initialFocus: () => document.getElementById('book-seek-title'),
    onOpen: syncBookSeekSheet
  });
  bookSeekSlider?.addEventListener('input', paintBookSeekPreview);
  bookSeekSlider?.addEventListener('keydown', event => {
    // Arrow keys move one minute; Page keys ten.
    const total = completeBookTimeline()?.reduce((sum, value) => sum + Number(value), 0) || 0;
    const step = { ArrowLeft: -60, ArrowDown: -60, ArrowRight: 60, ArrowUp: 60, PageDown: -600, PageUp: 600 }[event.key];
    if (!step || !(total > 0) || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    bookSeekSlider.value = Math.max(0, Math.min(100, Number(bookSeekSlider.value) + step / total * 100));
    paintBookSeekPreview();
  });
  document.getElementById('book-seek-cancel')?.addEventListener('click', () => bookSeekController.dismiss());
  document.getElementById('book-seek-go')?.addEventListener('click', () => {
    const percent = Number(bookSeekSlider?.value) || 0;
    bookSeekController.dismiss();
    waitForSheetClose().then(() => {
      Promise.resolve(deps.seekAcrossBook?.(percent)).catch(error => console.error('Book seek failed:', error));
    });
  });
}

export function openBookSeekSheet() {
  if (!completeBookTimeline()) return;
  bookSeekController?.open();
}

function syncBookSeekSheet() {
  const position = bookTimelinePosition(completeBookTimeline(), deps.getCurrentChapter?.(), deps.getCurrentChapterTime?.() || 0);
  if (bookSeekSlider) bookSeekSlider.value = position ? position.percent : 0;
  paintBookSeekPreview();
}

function paintBookSeekPreview() {
  const percent = Number(bookSeekSlider?.value) || 0;
  const target = getBookSeekTarget(percent);
  const preview = document.getElementById('book-seek-preview');
  bookSeekSlider?.style.setProperty('--seek-percent', `${percent}%`);
  if (!target) {
    if (preview) preview.textContent = 'Book seeking needs a duration for every chapter';
    return;
  }
  const chapters = deps.getChapters?.() || [];
  const { ordinal, name } = chapterRowLabels(chapters, target.chapterIndex);
  const where = [ordinal, name].filter(Boolean).join(' · ');
  const text = `${where} · ${formatTime(target.chapterTime)} into the chapter`;
  if (preview) preview.textContent = text;
  const elapsed = document.getElementById('book-seek-elapsed');
  const total = document.getElementById('book-seek-total');
  if (elapsed) elapsed.textContent = formatTime(target.elapsed);
  if (total) total.textContent = `−${formatTime(Math.max(0, target.total - target.elapsed))}`;
  bookSeekSlider?.setAttribute('aria-valuetext', `${formatTime(target.elapsed)} of ${formatTime(target.total)}. ${where}`);
}

// --- After the sleep timer ---
// `place` is where the timer stopped this book, or null once the listener has
// played again (app.js owns both).
function initSleepRecovery() {
  document.getElementById('sleep-recovery')?.addEventListener('click', event => {
    const button = event.target.closest('[data-sleep-back]');
    if (button) void deps.resumeAfterSleep?.(Number(button.dataset.sleepBack) * 60);
  });
}

export function setSleepRecovery(place) {
  const card = document.getElementById('sleep-recovery');
  if (!card) return;
  const text = place ? placeLabel(place.chapterIndex, place.seconds) : '';
  const textEl = document.getElementById('sleep-recovery-place');
  if (textEl && textEl.textContent !== text) textEl.textContent = text;
  if (card.hidden !== !place) card.hidden = !place;
}

// "Chapter 4 · 12:31": a spot in the open book.
export function placeLabel(chapterIndex, seconds) {
  const chapters = deps.getChapters?.() || [];
  const chapter = chapterPositionLabel(chapters, chapterIndex, { withTotal: false })
    || displayChapterTitle(chapters[chapterIndex], chapterIndex);
  return `${chapter} · ${formatTime(seconds)}`;
}

// --- Bookmark confirmation ---
// Confirms on the Bookmark tool ("Saved · 12:04") instead of a toast when
// the tool is on screen. Returns false otherwise so the caller can toast.
export function confirmBookmarkSaved(timestamp) {
  const tool = document.getElementById('utility-bookmark-btn');
  if (!tool || !tool.isConnected || tool.getClientRects().length === 0) return false;
  showInlineConfirmation(tool, `Saved · ${formatTime(timestamp)}`);
  return true;
}

// --- Mini Player ---
export function updateMiniPlayer(viewName) {
  const mini = document.getElementById('mini-player');
  if (!mini) return;
  const shouldShow = deps.getCurrentBook() && viewName !== 'player';
  if (shouldShow) {
    mini.style.display = 'block';
    document.body.classList.add('has-mini-player');
    syncMiniPlayerInfo();
    syncMiniPlayerIcon();
  } else {
    mini.style.display = 'none';
    document.body.classList.remove('has-mini-player');
  }
}

export function syncMiniPlayerInfo() {
  if (!deps.getCurrentBook()) return;
  const titleEl = document.getElementById('mini-player-title');
  const coverEl = document.getElementById('mini-player-cover');
  if (titleEl) titleEl.textContent = deps.getCurrentBook().title + (!deps.getCurrentBook().importing && deps.getCurrentBook().sourceFormat === 'Audiobook' ? ' · Audiobook' : '');
  syncMiniPlayerTimeLeft();
  if (coverEl) {
    coverEl.src = libraryCoverSrc(deps.getCurrentBook()) || coverPlaceholderSrc(deps.getCurrentBook().title);
    coverEl.alt = deps.getCurrentBook().title;
    coverEl.onerror = () => { coverEl.style.display = 'none'; };
    coverEl.onload = () => { coverEl.style.display = 'block'; };
  }
}

// Mini player status line: "Ch 12 of 50 · 9h 12m left at 1.25×", and the
// book-progress hairline. Runs on every time update, so it writes only when
// the visible text or width changes.
let lastMiniLine = '';
let lastMiniPercent = '';
export function syncMiniPlayerTimeLeft({ force = false } = {}) {
  if (force) lastMiniLine = '';
  const chapterEl = document.getElementById('mini-player-chapter');
  const progressEl = document.getElementById('mini-player-progress');
  const book = deps.getCurrentBook?.();
  const chapters = deps.getChapters?.() || [];
  if (!book || !chapters[deps.getCurrentChapter()]) return;
  const context = chapterPositionLabel(chapters, deps.getCurrentChapter(), { short: true })
    || displayChapterTitle(chapters[deps.getCurrentChapter()], deps.getCurrentChapter());
  const progress = currentBookProgress();
  // The speed is stated only when it differs from the one the library's
  // sort line already states.
  const timeLeft = progress?.timeLeft != null
    ? timeLeftLabel(progress.timeLeft, progress.speed, { referenceSpeed: playbackSpeed.getReferencePlaybackSpeed?.() ?? null })
    : '';
  // A failure is stated in words here too, with the chapter it is about.
  const status = deps.getPlayerStatus?.();
  const failure = status && isPlayerFailureState(status.state) && String(status.bookId) === String(book.id)
    ? playerStatusShortLabel(status)
    : '';
  const line = book.importing ? 'Adding audiobook' :
    failure ? [failure, context].filter(Boolean).join(' · ') : [context, timeLeft].filter(Boolean).join(' · ');
  if (chapterEl && line !== lastMiniLine) {
    chapterEl.textContent = line;
    chapterEl.classList.toggle('is-failed', Boolean(failure));
    lastMiniLine = line;
  }
  const percent = progress?.percent != null ? `${progress.percent}%` : '0%';
  if (progressEl && percent !== lastMiniPercent) {
    progressEl.style.width = percent;
    lastMiniPercent = percent;
  }
  document.getElementById('mini-player-open')
    ?.setAttribute('aria-label', `Now playing: ${book.title || 'Untitled'}. ${line}. Open the player`);
}

export function syncPlaybackControls(forcePlaying = null) {
  const state = deps.getPlaybackControlState?.() || {};
  const isPlaying = forcePlaying ?? state.isPlaying ?? Boolean(deps.getChunkPlayer?.()?.isPlaying);
  const preparing = !isPlaying && Boolean(state.preparing);
  for (const button of [playPauseBtn, document.getElementById('mini-player-play')]) {
    if (!button) continue;
    button.disabled = preparing;
    button.setAttribute('aria-busy', String(preparing));
    button.setAttribute('aria-label', preparing ? 'Preparing audio' : isPlaying ? 'Pause' : 'Play');
    button.title = preparing ? 'Preparing audio' : isPlaying ? 'Pause' : 'Play';
    button.style.removeProperty('opacity');
    button.classList.toggle('is-preparing', preparing);
    button.innerHTML = preparing ? ICON_PREPARING : isPlaying ? deps.iconPause : deps.iconPlay;
  }
}

export function syncMiniPlayerIcon() {
  syncPlaybackControls();
}

// --- Docked pane: Up Next ---
// At >= 1200px the player is a pane beside the library (player.css). Below
// its tools it lists the listening queue (Up Next) so the next book is one
// click away. Read-only: the library's Up Next rail keeps reordering and
// removal. Hidden on narrower layouts by CSS.
let paneUpNext = null;

function initPaneUpNext() {
  const main = document.querySelector('#player-view .pl-main');
  if (!main || paneUpNext) return;
  paneUpNext = document.createElement('section');
  paneUpNext.id = 'player-up-next';
  paneUpNext.className = 'pl-up-next';
  paneUpNext.setAttribute('aria-labelledby', 'player-up-next-title');
  paneUpNext.hidden = true;
  main.after(paneUpNext);
  paneUpNext.addEventListener('click', event => {
    const row = event.target.closest('[data-up-next-book]');
    if (row) void deps.resumeBook?.(row.dataset.upNextBook);
  });
  document.addEventListener('xandrio:listeningqueue', renderPaneUpNext);
  document.addEventListener('xandrio:libraryloaded', renderPaneUpNext);
  document.addEventListener('xandrio:viewchange', renderPaneUpNext);
}

export function renderPaneUpNext() {
  if (!paneUpNext) return;
  const currentId = String(deps.getCurrentBook?.()?.id ?? '');
  const queued = (deps.getListeningQueueBooks?.() || []).filter(book => String(book.id) !== currentId);
  if (!queued.length) {
    paneUpNext.hidden = true;
    paneUpNext.innerHTML = '';
    return;
  }
  const inProgress = new Map((deps.getRecentBooks?.(50) || []).map(entry => [String(entry.book.id), entry.progress]));
  const reference = playbackSpeed.getReferencePlaybackSpeed?.() ?? null;
  paneUpNext.hidden = false;
  paneUpNext.innerHTML = `
    <h2 id="player-up-next-title" class="pl-up-next-title">Up Next</h2>
    <ul class="pl-up-next-list">${queued.slice(0, 5).map(book => {
      const progress = inProgress.get(String(book.id)) || bookProgressInfo(book, { chapterIndex: 0, timestamp: 0 });
      const left = progress?.timeLeft != null ? timeLeftLabel(progress.timeLeft, progress.speed, { referenceSpeed: reference }) : '';
      const sub = [book.sourceFormat === 'Audiobook' ? 'Audiobook' : '', book.author, left].filter(Boolean).join(' · ');
      return `<li>
        <button type="button" class="pl-up-next-row" data-up-next-book="${escapeHTML(String(book.id))}" aria-label="${escapeHTML(`Play ${book.title || 'Untitled'}${sub ? `, ${sub}` : ''}`)}">
          ${coverImageHTML(book, 'pl-up-next-cover')}
          <span class="pl-up-next-text">
            <span class="pl-up-next-name">${escapeHTML(book.title || 'Untitled')}</span>
            <span class="pl-up-next-sub num">${escapeHTML(sub)}</span>
          </span>
        </button>
      </li>`;
    }).join('')}</ul>`;
}
