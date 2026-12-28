import { API_BASE, getCurrentUserId, syncHeaders } from '../api.js';

// Opening audio is a temporary source for the normal player. The app owns
// the one media element, navigation and controls. Only a completed book can
// receive library writes. Keep paused places in this tab until that happens.
let controls;
let active;
const sessions = new Map();

export function initImportPlayer(options) {
  controls = options;
  window.addEventListener('xandrio:authscopechange', clearImportPlayers);
  window.addEventListener('xandrio:signedout', clearImportPlayers);
  document.addEventListener('play', event => {
    if (active && event.target !== controls.audio && event.target instanceof HTMLMediaElement) active.pause();
  }, true);
}

export function importPlayLabel(job) {
  if (!job?.canPlay || job.status !== 'running' || job.cancellationRequested) return '';
  return active?.id === job.jobId && active.isPlaying ? 'Pause' : 'Play';
}

export function importPlaybackStatus(job) {
  const session = sessions.get(job.jobId);
  if (!session) return 'Ready to play';
  if (!session.isPlaying) return 'Paused';
  return session.loading ? 'Buffering…' : 'Playing';
}

async function readPart(id, index, signal) {
  const route = API_BASE + '/api/audiobooks/import/' + encodeURIComponent(id) + '/play/' + index;
  let delay = 200;
  while (!signal.aborted) {
    const response = await fetch(route, { headers: syncHeaders(), cache: 'no-store', signal });
    if (response.status === 200) {
      const offset = Number(response.headers.get('X-Audio-Offset'));
      const duration = Number(response.headers.get('X-Audio-Duration')) || (index ? 30 : 8);
      return { blob: await response.blob(), offset, duration, index };
    }
    if (response.status !== 202) throw new Error('Opening unavailable');
    await new Promise(resolve => setTimeout(resolve, delay));
    delay = Math.min(2000, delay * 2);
  }
}

// Time is always relative to the start of the recording, including when the
// native element switches between the short independently validated files.
class OpeningPlayer {
  constructor(job) {
    this.id = job.jobId;
    this.account = getCurrentUserId();
    this.bookId = 'import-player-' + job.jobId;
    this.chapterIndex = 0;
    this.book = { title: job.title.replace(/ · TorBox audiobook$/, ''), ...job.recording,
      id: this.bookId, sourceFormat: 'Audiobook', importing: true };
    this.settings = {};
    this.bookmarks = new Set();
    this.audio = controls.audio;
    this.isPlaying = false;
    this.position = 0;
    this.index = 0;
    this.speed = 1;
    this.parts = [];
  }

  getCurrentTime() {
    return this.url && this.audio.readyState ? this.part.offset + this.audio.currentTime : this.position;
  }

  getTotalTime() {
    const last = this.parts.at(-1);
    return last ? last.offset + last.duration : 0;
  }

  getPosition() {
    return { currentTime: this.getCurrentTime(), chapterIndex: 0 };
  }

  getVolume() { return this.audio.volume; }
  setVolume(value) { this.audio.volume = Math.min(1, Math.max(0, value)); }

  ownsReadySource(bookId, chapter) {
    // The server has validated this source before offering Play. A listener
    // can pause and resume while the first blob is still being fetched.
    return this === active && this.bookId === bookId && chapter === 0;
  }

  setSpeed(rate) {
    this.speed = rate;
    if (this.url) this.audio.playbackRate = rate;
  }

  tick() {
    if (active !== this) return;
    const currentTime = this.getCurrentTime(), totalTime = this.getTotalTime();
    controls.progress({ currentTime, totalTime, progressPercent: totalTime ? currentTime / totalTime * 100 : 0 });
  }

  changed() {
    if (active !== this) return;
    controls.playback(this.isPlaying, this.loading);
    controls.change(this.id);
  }

  attach() {
    const audio = this.audio;
    this.controller = new AbortController();
    const on = (type, fn) => audio.addEventListener(type, fn, { signal: this.controller.signal });
    on('timeupdate', () => this.tick());
    on('loadedmetadata', () => {
      if (!this.url || audio.currentSrc !== this.url) return;
      audio.currentTime = Math.max(0, this.position - this.part.offset);
      audio.playbackRate = this.speed;
      this.tick();
    });
    on('playing', () => {
      if (audio.paused || !this.url || audio.currentSrc !== this.url) return;
      this.isPlaying = true;
      this.loading = false;
      this.changed();
    });
    on('pause', () => {
      if (audio.paused && !audio.ended && !this.loading) this.pause();
    });
    on('error', () => { if (audio.error && this.url) this.interrupt(); });
    on('ended', () => {
      if (audio.ended && this.isPlaying) void this.start(this.index + 1);
    });
  }

  detach() {
    if (active !== this) return;
    this.position = this.getCurrentTime();
    this.controller.abort();
    this.ahead = null;
    this.isPlaying = this.loading = false;
    active = null;
    this.audio.pause();
    if (this.url) {
      this.audio.removeAttribute('src');
      this.audio.load();
      URL.revokeObjectURL(this.url);
      this.url = null;
    }
    controls.change(this.id);
  }

  pause() {
    if (active !== this || !this.isPlaying) return;
    this.isPlaying = false;
    this.audio.pause();
    this.changed();
  }

  play() {
    if (active !== this || this.isPlaying) return;
    this.isPlaying = true;
    this.changed();
    return this.start(this.audio.ended && this.url ? this.index + 1 : this.index);
  }

  interrupt() {
    if (active !== this || !this.isPlaying) return;
    this.loading = false;
    this.pause();
    controls.interrupted(this.id);
  }

  // Only one read ahead, even during repeated scrubs. Retain a short rewind
  // window because the server retires earlier segments as playback advances.
  partAt(index) {
    const available = this.parts.find(p => p.index === index);
    if (available) return available;
    if (this.ahead?.index === index) return this.ahead.promise;
    const { signal } = this.controller;
    const promise = readPart(this.id, index, signal).then(part => {
      if (!part || signal.aborted) return;
      this.parts.push(part);
      while (this.parts.length > 6) this.parts.shift();
      this.tick();
      return part;
    }).catch(() => null).finally(() => {
      if (this.ahead?.promise === promise) this.ahead = null;
    });
    this.ahead = { index, promise };
    return promise;
  }

  load(part, time) {
    if (this.url) URL.revokeObjectURL(this.url);
    this.index = part.index;
    this.part = part;
    this.position = time;
    this.url = URL.createObjectURL(part.blob);
    this.audio.src = this.url;
    this.audio.playbackRate = this.speed;
    this.tick();
    void this.partAt(this.index + 1);
  }

  async start(index) {
    const { signal } = this.controller;
    const turn = this.turn = {};
    const current = () => !signal.aborted && this.turn === turn && this.account === getCurrentUserId();
    try {
      if (!this.url || this.index !== index) {
        this.loading = true;
        this.changed();
        const part = await this.partAt(index);
        if (!current()) return;
        if (!part) {
          // Publication removes the temporary endpoint immediately, sometimes
          // before the job feed delivers "complete". Preserve the tap while
          // checking the same job. A real Pause still takes precedence.
          await controls.recheck(this.id, signal);
          if (current()) this.interrupt();
          return;
        }
        this.load(part, index === this.index ? this.position : part.offset);
      }
      if (this.isPlaying) await this.audio.play();
    } catch {
      if (current()) this.interrupt();
    } finally {
      if (current() && this.loading) {
        this.loading = false;
        this.changed();
      }
    }
  }

  async seek(seconds) {
    if (active !== this || !this.parts.length) return;
    const target = Math.max(this.parts[0].offset, Math.min(seconds, this.getTotalTime() - 0.05));
    const part = this.parts.findLast(p => p.offset <= target);
    this.turn = null;
    this.loading = false;
    this.position = target;
    if (this.index === part.index && this.url) {
      if (this.audio.readyState) this.audio.currentTime = target - part.offset;
      this.tick();
    } else {
      this.loading = this.isPlaying;
      this.load(part, target);
      if (this.isPlaying) await this.start(part.index);
    }
  }
}

export function releaseImportPlayer() {
  active?.detach();
}

function clearImportPlayers() {
  const player = active;
  sessions.clear();
  if (!player) return;
  player.detach();
  controls.stop(player);
}

export function syncImportPlayer(job) {
  const session = sessions.get(job.jobId);
  if (!session || importPlayLabel(job)) return;
  const selected = session === active;
  const playing = selected && session.isPlaying;
  sessions.delete(session.id);
  if (selected) session.detach();
  if (job.status === 'complete' && job.result?.book && session.account === getCurrentUserId()) {
    controls.finish(job.result.book, session.position, playing, session, selected);
  } else if (selected) controls.stop(session);
}

export function toggleImportPlayer(job) {
  if (!importPlayLabel(job)) return;
  if (active?.id === job.jobId && active.isPlaying) return active.pause();
  if (active && active.id !== job.jobId) releaseImportPlayer();
  const session = active || sessions.get(job.jobId) || new OpeningPlayer(job);
  sessions.set(session.id, session);
  controls.begin(session);
  if (!active) {
    active = session;
    session.attach();
  }
  void session.play();
}
