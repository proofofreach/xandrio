// Gets the book this listener will probably resume ready before the tap: its
// details, and its stream at the saved position. Everything here is a guess
// that openBook may use or ignore, so nothing changes what the app shows.

const DETAILS_KEEP_MS = 2 * 60 * 1000;
const START_DELAY_MS = 600;

export function createWarmStart({
  getPlayer,
  isIdle,
  getLikelyBook,
  getLibraryBook,
  fetchDetails,
  events = document,
  isVisible = () => !document.hidden,
  now = () => Date.now(),
  delayMs = START_DELAY_MS
}) {
  let started = false;
  let guess = null;
  const fingerprint = bookId => JSON.stringify(getLibraryBook(bookId));

  function release() {
    if (!guess) return;
    guess.controller.abort();
    guess = null;
    getPlayer()?.releaseWarmStart?.();
  }

  async function begin() {
    if (!isVisible() || !isIdle()) return;
    const likely = getLikelyBook();
    if (!likely) return;
    const bookId = String(likely.bookId);
    const controller = new AbortController();
    guess = {
      bookId,
      controller,
      at: now(),
      library: fingerprint(bookId),
      details: fetchDetails(bookId, controller.signal).catch(() => null)
    };
    if (!likely.streams) return;
    await getPlayer()?.warmStart?.(bookId, likely.chapterIndex, likely.startOffsetSeconds, { signal: controller.signal });
  }

  // Once per launch: later the open book is already loaded.
  events.addEventListener('xandrio:libraryloaded', () => {
    if (started) return;
    started = true;
    setTimeout(() => void begin().catch(() => {}), delayMs);
  });
  // Settings and voices can change what the stream should contain.
  events.addEventListener('xandrio:viewchange', event => {
    if (!['library', 'player'].includes(event.detail?.view)) release();
  });
  events.addEventListener('visibilitychange', () => {
    if (!isVisible()) release();
  });

  return {
    release,
    /**
     * An open began. Returns the details fetched ahead for this book, or null.
     * The player keeps its warm stream for the load that follows; any other
     * book ends the guess here.
     */
    claim(bookId) {
      const current = guess;
      if (!current) return null;
      if (current.bookId !== String(bookId)) {
        release();
        return null;
      }
      guess = null;
      const fresh = now() - current.at < DETAILS_KEEP_MS && current.library === fingerprint(bookId);
      return fresh ? current.details : null;
    }
  };
}
