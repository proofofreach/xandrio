/**
 * Lock-screen and headphone behaviour that is not media transport.
 */

// Jumps closer together than this are one gesture: a triple press must return
// to where the listener was, not to an intermediate chapter start.
const SAME_GESTURE_MS = 10_000;
// How long Previous undoes the Next before it.
const PREVIOUS_UNDOES_NEXT_MS = 60_000;
// How long the app offers the way back once it is opened.
const OFFER_RETURN_MS = 30 * 60_000;
// Losing less than this is not worth a message.
const MIN_LOST_SECONDS = 15;

/** Remembers the listening position a headphone or lock-screen track press left. */
export function createTrackJumpMemory({ now = Date.now } = {}) {
  let jump = null;
  return {
    /** @param {{bookId: string, chapterIndex: number, seconds: number, direction: number}} from */
    remember({ bookId, chapterIndex, seconds, direction }) {
      const at = now();
      if (jump && jump.bookId === bookId && at - jump.at < SAME_GESTURE_MS) {
        jump = { ...jump, at, presses: jump.presses + 1, offered: false };
        return;
      }
      jump = { bookId, chapterIndex, seconds, direction, at, presses: 1 };
    },
    /** The place a Previous press should return to when it answers one Next. */
    undoNext(bookId) {
      if (!jump || jump.bookId !== bookId || jump.direction !== 1 || jump.presses !== 1) return null;
      return now() - jump.at < PREVIOUS_UNDOES_NEXT_MS ? jump : null;
    },
    /** The place to offer once the app is on screen; offered one time. */
    takeOffer(bookId) {
      if (!jump || jump.offered || jump.bookId !== bookId || jump.seconds < MIN_LOST_SECONDS) return null;
      if (now() - jump.at >= OFFER_RETURN_MS) return null;
      jump.offered = true;
      return jump;
    },
    clear() { jump = null; }
  };
}

const KEEP_AWAKE_MS = 10 * 60_000;

/** Ten seconds of 8 kHz mono silence as a WAV file. */
function silentWav() {
  const samples = 80_000;
  const bytes = new Uint8Array(44 + samples).fill(128, 44);
  const view = new DataView(bytes.buffer);
  const ascii = (offset, text) => [...text].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples, true);
  ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  ascii(36, 'data');
  view.setUint32(40, samples, true);
  return new Blob([bytes], { type: 'audio/wav' });
}

/**
 * Experiment (off by default): iOS freezes an installed web app about 30
 * seconds after its audio stops, and a lock-screen Play pressed after that
 * waits until the app is opened. A page with audio playing is not frozen, so
 * silence plays for a limited time after a pause. start() must run inside the
 * pause handler; any refusal leaves the ordinary behaviour.
 */
export function createPauseKeepAwake({
  createAudio = () => new Audio(),
  createUrl = () => URL.createObjectURL(silentWav()),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = id => clearTimeout(id),
  durationMs = KEEP_AWAKE_MS,
  onChange = () => {}
} = {}) {
  let audio = null;
  let timer = null;
  const stop = (reason = 'stopped') => {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
    audio.pause();
    onChange(reason);
  };
  return {
    start() {
      if (timer !== null) return;
      if (!audio) {
        audio = createAudio();
        audio.loop = true;
        audio.src = createUrl();
      }
      timer = setTimer(() => stop('expired'), durationMs);
      onChange('started');
      Promise.resolve(audio.play()).catch(() => stop('refused'));
    },
    stop,
    get active() { return timer !== null; }
  };
}
