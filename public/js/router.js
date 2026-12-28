// Hash router for Xandrio.
//
// Wraps the existing showView()/openBook() rendering path — the router decides
// *when* they run, never *how* they render. Routes:
//   #/library (default) · #/search · #/settings · #/player/:bookId · #/guide/:bookId
//
// Transient sheets/modals get history-backed close: opening one pushes a
// history entry so the back button dismisses the sheet instead of leaving the
// screen (Libby/BookPlayer behavior on Android; harmless on iOS standalone,
// which has no back button).

let config = null;
let lastRenderedKey = null;
let sheetStack = [];
let ignorePops = 0;

// A hand-edited or truncated link can hold an invalid escape such as %E0%A4%A.
// decodeURIComponent throws on it; that would reject every route attempt.
function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function parseHash() {
  const hash = window.location.hash || '';
  const bookMatch = hash.match(/^#\/(player|guide)\/([^/?#]+)/);
  if (bookMatch) {
    const bookId = decodeSegment(bookMatch[2]);
    // A malformed book segment falls back to the library.
    if (bookId === null) return { view: 'library', bookId: null, section: null, malformed: true };
    return { view: bookMatch[1], bookId };
  }
  // Settings is a hub with one page per section: #/settings/voice, etc.
  const settingsMatch = hash.match(/^#\/settings(?:\/([a-z-]+))?(?:[?#]|$)/);
  if (settingsMatch) {
    return { view: 'settings', bookId: null, section: settingsMatch[1] || null };
  }
  const viewMatch = hash.match(/^#\/(library|search|stats)\b/);
  return { view: viewMatch ? viewMatch[1] : 'library', bookId: null, section: null };
}

function routeKey(route) {
  if (route.view === 'player' || route.view === 'guide') return `${route.view}:${route.bookId}`;
  if (route.view === 'settings') return `settings:${route.section || ''}`;
  return route.view;
}

function keyToView(key) {
  if (!key) return null;
  if (key.startsWith('player:')) return 'player';
  if (key.startsWith('guide:')) return 'guide';
  if (key.startsWith('settings:')) return 'settings';
  return key;
}

function prefersReducedMotion() {
  return typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Runs `apply` (a synchronous showView call) inside a View Transition when the
// browser supports it, tagging <html data-vt> so CSS can pick slide vs. fade.
// Falls back to a plain call under reduced-motion or unsupported browsers.
function runViewTransition(fromView, toView, apply) {
  if (!fromView || !document.startViewTransition || prefersReducedMotion()) {
    apply();
    return;
  }
  const html = document.documentElement;
  if (fromView === 'library' && toView === 'player') html.dataset.vt = 'up';
  else if (fromView === 'player' && toView === 'library') html.dataset.vt = 'down';
  else html.dataset.vt = 'fade';

  // A direct openBook can finish while the outgoing snapshot is still being
  // captured. Do not let that older transition overwrite the new player.
  const expectedKey = lastRenderedKey;
  const transition = document.startViewTransition(() => {
    if (lastRenderedKey === expectedKey) apply();
  });
  // A route change that interrupts an in-flight transition rejects `ready`.
  // Both promises need a handler: an unhandled rejection surfaces as a page
  // error, and the navigation itself is still correct.
  transition.ready.catch(() => {});
  transition.finished.catch(() => {}).finally(() => { delete html.dataset.vt; });
}

async function route({ force = false } = {}) {
  const target = parseHash();
  if (target.malformed) {
    // Replace the unreadable address so reload and back do not repeat it.
    window.history.replaceState(null, '', window.location.pathname + window.location.search + '#/library');
    force = true;
  }
  const key = routeKey(target);
  if (!force && key === lastRenderedKey) return;
  const previousView = keyToView(lastRenderedKey);
  lastRenderedKey = key;

  if (target.view === 'player') {
    if (config.isBookOpen(target.bookId)) {
      runViewTransition(previousView, 'player', () => config.showView('player'));
    } else {
      try {
        // openBook renders the player view itself once the book is loaded.
        // Not wrapped in a view transition: it awaits async loading work, and
        // the transition API expects the DOM update to happen synchronously.
        await config.openBook(target.bookId);
      } catch (err) {
        console.error('Router: failed to open book from hash:', err);
        navigateTo('library', null, { replace: true });
      }
    }
  } else if (target.view === 'guide') {
    if (!config.isBookOpen(target.bookId)) {
      try {
        const opened = await config.openBook(target.bookId);
        if (opened === false) {
          navigateTo('library', null, { replace: true });
          return;
        }
        // openBook keeps playback deep links canonical. Restore the requested
        // guide route once its async book load has finished.
        if (window.location.hash !== `#/guide/${encodeURIComponent(target.bookId)}`) {
          lastRenderedKey = null;
          navigateTo('guide', target.bookId, { replace: true });
          return;
        }
      } catch (err) {
        console.error('Router: failed to open guide book from hash:', err);
        navigateTo('library', null, { replace: true });
        return;
      }
    }
    runViewTransition(previousView, 'guide', () => config.showView('guide'));
    await config.openGuide?.(target.bookId);
  } else {
    runViewTransition(previousView, target.view, () => config.showView(target.view, target));
  }
}

// `param` is a book id for player/guide routes and a section name for settings.
export function navigateTo(view, param = null, { replace = false } = {}) {
  const hash = (view === 'player' || view === 'guide') || (view === 'settings' && param)
    ? `#/${view}/${encodeURIComponent(param)}`
    : `#/${view}`;
  if (window.location.hash === hash) {
    route({ force: true });
    return;
  }
  if (replace) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search + hash);
    route();
  } else {
    window.location.hash = hash; // triggers hashchange → route()
  }
}

// openBook() is still called directly from flows that need to await it
// (library tap, post-download, post-upload). This keeps the address bar and
// history in sync without re-triggering the router for a book that is already
// being opened.
export function syncPlayerHash(bookId, { replace = false, replaceSheet = false } = {}) {
  const hash = `#/player/${encodeURIComponent(bookId)}`;
  // Play from the narrator picker must keep its user gesture. Consume that
  // sheet in place so an asynchronous history.back() cannot undo the tap.
  if (replaceSheet && window.history.state?.xandrioSheet && sheetStack.length) {
    sheetStack.pop()();
    replace = true;
  }
  if (window.location.hash === hash) {
    lastRenderedKey = `player:${bookId}`;
    return;
  }
  lastRenderedKey = `player:${bookId}`; // set first so the hashchange no-ops
  if (replace) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search + hash);
    return;
  }
  window.location.hash = hash;
}

// --- History-backed sheets/modals ------------------------------------------

export function sheetOpened(closeFn) {
  sheetStack.push(closeFn);
  window.history.pushState({ xandrioSheet: sheetStack.length }, '');
}

// UI-driven close (backdrop, ✕, selection, Esc). Closes immediately and
// consumes the history entry the open pushed. Returns false when no
// history-backed sheet is open (or the top of the stack is a different
// sheet), so callers can fall back to a direct close.
export function requestSheetClose(expectedCloseFn = null) {
  const top = sheetStack[sheetStack.length - 1];
  if (!top || (expectedCloseFn && top !== expectedCloseFn)) return false;
  sheetStack.pop();
  top();
  ignorePops += 1;
  window.history.back();
  return true;
}

// View-change teardown (closeTransientSheets) closes the DOM directly; drop
// the stale closers so a later back press doesn't re-run them.
export function clearSheetStack() {
  sheetStack = [];
}

// The library stays underneath, so Back leaves the player as usual. A book
// that is gone, cannot load, or was finished elsewhere opens the library.
async function restorePlayer(bookId) {
  const key = `player:${bookId}`;
  lastRenderedKey = key;
  window.history.pushState(null, '', `${window.location.pathname}${window.location.search}#/player/${encodeURIComponent(bookId)}`);
  let opened = false;
  try {
    opened = await config.openBook(bookId);
  } catch (err) {
    console.error('Router: failed to restore the player:', err);
  }
  // The listener may have gone somewhere else while the book loaded.
  if (lastRenderedKey !== key) return;
  if (opened === false || config.isBookFinished?.()) navigateTo('library', null, { replace: true });
}

export function initRouter(options) {
  config = options;

  window.addEventListener('hashchange', () => route());
  window.addEventListener('popstate', () => {
    if (ignorePops > 0) {
      ignorePops -= 1;
      return;
    }
    const closeFn = sheetStack.pop();
    if (closeFn) closeFn();
    // History entries can differ in query parameters as well as their hash.
    // Those traversals do not always emit hashchange; route() deduplicates
    // the event when both fire.
    void route();
  });

  if (!window.location.hash) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search + '#/library');
    // A fresh launch returns to the player when the listener left from it.
    // Any address that names a view wins over that memory.
    const bookId = config.getRestoredBookId?.() || null;
    if (bookId) {
      void restorePlayer(bookId);
      return;
    }
  }
  route({ force: true });
}
