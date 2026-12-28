import { API_BASE, getCurrentUserId, syncHeaders } from '../api.js';

// An unfinished recording has no library identity yet. Only the requesting
// tab gets an audio element, and only after a tap. Its short, verified parts
// stay in memory until the ordinary book player can take over.
let active;
let controls;
// Only the foreground player is attached. Paused imports keep their current
// part and time until that specific job finishes, fails or is cancelled.
const sessions = new Map();

export function initImportPlayer(options) {
  controls = options;
  window.addEventListener('xandrio:authscopechange', clearImportPlayers);
  window.addEventListener('xandrio:signedout', clearImportPlayers);
  document.addEventListener('play', event => {
    if (active && event.target !== active.audio && event.target instanceof HTMLMediaElement) pause(active);
  }, true);
}

export function importPlayLabel(job) {
  if (!job?.canPlay || job.status !== 'running' || job.cancellationRequested) return '';
  return active?.id === job.jobId && active.playing ? 'Pause' : 'Play';
}

export function importPlaybackStatus(job) {
  const session = sessions.get(job.jobId);
  if (!session) return 'Ready to play';
  if (!session.playing) return 'Paused';
  return session.loading ? 'Buffering…' : 'Playing';
}

function pause(session) {
  if (!session.playing) return;
  session.playing = false;
  session.audio.pause();
  controls.change(session.id);
}

export function pauseImportPlayer() {
  if (active) pause(active);
}

function clearImportPlayers() {
  for (const session of sessions.values()) stopImportPlayer(session);
}

function stopImportPlayer(session) {
  const { audio, url, abort, id } = session;
  sessions.delete(id);
  if (active === session) active = null;
  abort.abort();
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  audio.remove();
  if (url) URL.revokeObjectURL(url);
  controls.change(id);
}

export function syncImportPlayer(job) {
  const session = sessions.get(job.jobId);
  if (!session || importPlayLabel(job)) return;
  const { account, audio, offset } = session;
  const playing = active === session && session.playing;
  const elapsed = offset + audio.currentTime;
  stopImportPlayer(session);
  if (job.status === 'complete' && job.result?.book && account === getCurrentUserId()) {
    controls.finish(job.result.book, elapsed, playing);
  }
}

async function readPart(session, index) {
  const { id, abort: { signal } } = session;
  const route = API_BASE + '/api/audiobooks/import/' + encodeURIComponent(id) + '/play/' + index;
  let delay = 200;
  while (!signal.aborted) {
    const response = await fetch(route, { headers: syncHeaders(), cache: 'no-store', signal });
    if (response.status === 200) {
      return { blob: await response.blob(), offset: Number(response.headers.get('X-Audio-Offset')) };
    }
    if (response.status !== 202) throw new Error('Opening unavailable');
    await new Promise(resolve => setTimeout(resolve, delay));
    delay = Math.min(2000, delay * 2);
  }
}

function interrupted(session) {
  if (active !== session || !session.playing) return;
  pause(session);
  controls.interrupted(session.id);
}

async function play(session) {
  const { audio } = session;
  if (!session.playing || active !== session || session.loading) return;
  try {
    if (!session.url || audio.ended) {
      session.loading = true;
      controls.change(session.id);
      const part = await session.ahead || await readPart(session, session.index);
      if (!part || active !== session || session.account !== getCurrentUserId()) return;
      if (session.url) URL.revokeObjectURL(session.url);
      session.url = URL.createObjectURL(part.blob);
      session.offset = part.offset;
      session.index++;
      session.ahead = null;
      audio.src = session.url;
    }
    if (session.playing) await audio.play();
  } catch { interrupted(session); }
  finally {
    session.loading = false;
    if (active === session && session.playing) controls.change(session.id);
  }
}

export function toggleImportPlayer(job) {
  if (!importPlayLabel(job)) return;
  if (active?.id === job.jobId && active.playing) return pause(active);
  if (active && active.id !== job.jobId) {
    pause(active);
    active.audio.remove();
    active = null;
  }
  if (!active) active = sessions.get(job.jobId);
  if (!active) {
    const audio = document.createElement('audio');
    audio.hidden = true;
    const session = active = { audio, id: job.jobId, account: getCurrentUserId(),
      abort: new AbortController(), index: 0, offset: 0 };
    sessions.set(session.id, session);
    audio.addEventListener('ended', () => play(session));
    audio.addEventListener('pause', () => {
      if (active === session && audio.paused && !audio.ended && !session.loading) pause(session);
    });
    audio.addEventListener('error', () => interrupted(session));
    audio.addEventListener('timeupdate', () => {
      if (active === session && session.playing && !session.ahead && !session.loading &&
          audio.duration - audio.currentTime <= 4) {
        session.ahead = readPart(session, session.index).catch(() => null);
      }
    });
    audio.load();
  }
  if (!active.audio.isConnected) document.body.append(active.audio);
  controls.begin(active.audio);
  active.playing = true;
  if (active.url) controls.change(active.id);
  void play(active);
}
