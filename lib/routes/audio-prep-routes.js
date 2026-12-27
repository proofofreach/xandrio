const { isSafeBookId, parseNonNegativeInteger } = require('../request-guards');
const { createBookRouteHelpers } = require('./book-route-helpers');
const { isRecordingId } = require('../recorded-audio');
const { requireAdmin: defaultRequireAdmin } = require('../auth');
const { badRequest, notFound, conflict, forbidden, invalidBookId, sendError } = require('../http-error');

function registerAudioPrepRoutes(app, {
  getBookNarration, setBookNarration, getPreparationStatus, withNarrationLock = (_id, fn) => fn(),
  booksFile, shelvesFile, positionsFile, settingsFile, loadJSON, updateJSON, fs,
  shelves, positionsForUser, ttsQueue, premiumPrep, offlinePreparationCoordinator,
  getChaptersCached, chunkedTTS, getTTSVariantKey, getActiveInstantVoice,
  isPremiumPrepEnabled, isPremiumVoiceActive, updateSettingsCache, userIdFromRequest,
  getAvailableVoices, transformNarrationText, getChunkSizeForVoice, getSplitPolicyForVoice = () => null,
  getTTSVariantKeyForVoice, getTtsOutputFormatForVoice, sendServerError,
  findPreferredAudioStartChapterIndex, requireAdmin = defaultRequireAdmin
}) {
  const { userIdFor, requireBook } = createBookRouteHelpers({ loadJSON, booksFile, isSafeBookId, userIdFromRequest });
async function requireNarrationBook(req, res) {
  const context = await requireBook(req, res);
  if (context && isRecordingId(context.bookId) && req.method === 'POST') {
    conflict(res, 'Recorded audiobooks have a fixed narrator.');
    return null;
  }
  if (!context || req.user?.role === 'admin') return context;
  const userId = userIdFor(req);
  const [shelvesStore, positionsStore] = await Promise.all([loadJSON(shelvesFile, {}), loadJSON(positionsFile, {})]);
  if (shelves.shelfForUser(shelvesStore, userId).includes(context.bookId) ||
      Object.hasOwn(positionsForUser(positionsStore, userId), context.bookId)) return context;
  forbidden(res, 'Add this book to your library before changing preparation');
  return null;
}

if (getBookNarration && setBookNarration) {
  app.get('/api/narration/:bookId', async (req, res) => {
    try {
      if (!await requireNarrationBook(req, res)) return;
      res.json(getBookNarration(req.params.bookId));
    } catch (error) { sendServerError(res, error, 'Failed to read narrator choice'); }
  });
  app.post('/api/narration/:bookId', requireAdmin, async (req, res) => {
    try {
      if (!await requireNarrationBook(req, res)) return;
      if (!req.body || (!Object.hasOwn(req.body, 'voiceId') && !Object.hasOwn(req.body, 'fallbackPolicy'))) {
        return badRequest(res, 'Choose a narrator or fallback policy');
      }
      res.json(await setBookNarration(req.params.bookId, req.body));
    } catch (error) {
      if (error.statusCode) return sendError(res, error.statusCode, error.message, 'NARRATION_CHOICE');
      sendServerError(res, error, 'Failed to save narrator choice');
    }
  });
}

app.get('/api/voice-cache/:bookId/:chapterIndex', async (req, res) => {
  try {
    const { bookId } = req.params;
    const chapterIndex = parseNonNegativeInteger(req.params.chapterIndex);
    if (!isSafeBookId(bookId) || chapterIndex === null) {
      return badRequest(res, 'Invalid book or chapter identifier');
    }
    const books = await loadJSON(booksFile, {});
    const book = books[bookId];

    if (!book) {
      return notFound(res, 'Book not found');
    }

    const chapters = await getChaptersCached(book.path);
    const chapter = chapters[chapterIndex];

    if (!chapter) {
      return notFound(res, 'Chapter not found');
    }

    if (isRecordingId(bookId)) return res.json({ voices: [] });
    const voices = await getAvailableVoices();
    const narrationText = await transformNarrationText({ text: chapter.text, bookId, chapterIndex, language: book.language, chapters });
    // Each voice's engine has its own chunk size and split policy; planning
    // with another voice's policy names chunk files that never exist.
    // Voices share a few plans, so plan each distinct one once. Plans run on
    // the chunk-plan pool, so a long chapter cannot hold the event loop.
    const planFor = voice => [getSplitPolicyForVoice(voice.id) || null, getChunkSizeForVoice(voice.id)];
    const planKey = ([policy, chunkSize]) => `${policy || ''}\u0000${chunkSize}`;
    const chunkCounts = new Map();
    for (const voice of voices) {
      const plan = planFor(voice);
      if (chunkCounts.has(planKey(plan))) continue;
      chunkCounts.set(planKey(plan), (await chunkedTTS.planChunks(narrationText, plan[1], plan[0], { language: book.language })).length);
    }
    const summaries = await Promise.all(voices.map(async voice => {
      const totalChunks = chunkCounts.get(planKey(planFor(voice)));
      const variantKey = getTTSVariantKeyForVoice(voice.id);
      let readyChunks = 0;

      await Promise.all(Array.from({ length: totalChunks }, async (_value, index) => {
        const chunkPath = chunkedTTS.chunkPathForVariant(
          bookId,
          chapterIndex,
          index,
          variantKey,
          getTtsOutputFormatForVoice(voice.id)
        );
        try {
          await fs.access(chunkPath);
          readyChunks++;
        } catch {}
      }));

      return {
        voiceId: voice.id,
        totalChunks,
        readyChunks,
        status: readyChunks === 0 ? 'uncached' : (readyChunks === totalChunks ? 'ready' : 'partial')
      };
    }));

    res.json({ bookId, chapterIndex, voices: summaries });
  } catch (err) {
    console.error('Voice cache status error:', err);
    sendServerError(res, err, "Failed to read voice cache status");
  }
});


// --- Progressive premium audio: book-level background prep -----------------

// Status for the book prep panel and chapter-sheet readiness dots.
app.get('/api/premium-prep/:bookId/status', async (req, res) => {
  try {
    const { bookId } = req.params;
    if (!isSafeBookId(bookId)) {
      return invalidBookId(res);
    }
    const context = await requireNarrationBook(req, res);
    if (!context) return;
    const { book } = context;
    if (getPreparationStatus) return res.json(await getPreparationStatus(bookId, book, req.query));

    const enabled = isPremiumPrepEnabled();
    const premiumActive = isPremiumVoiceActive();
    if (!premiumActive) {
      return res.json({ enabled, premiumActive, status: 'idle' });
    }

    const chapters = await getChaptersCached(book.path);
    // Chapter-file existence only: cheap stats, and the prep pipeline always
    // concatenates, so this is the authoritative "fully premium" signal.
    const readiness = await Promise.all(chapters.map(async (_, index) => {
      try {
        const stat = await fs.stat(chunkedTTS.chapterPath(bookId, index));
        return stat.size > 0;
      } catch {
        return false;
      }
    }));
    const readyChapters = readiness.filter(Boolean).length;

    const state = premiumPrep.getState(bookId);
    let status = state && state.variantKey === getTTSVariantKey() ? state.status : 'idle';
    if (readyChapters === chapters.length) status = 'ready';

    res.json({
      enabled,
      premiumActive,
      instantVoice: getActiveInstantVoice(),
      status,
      readyChapters,
      totalChapters: chapters.length,
      currentChapter: state?.currentChapter ?? null,
      error: state?.error || null,
      chapters: readiness
    });
  } catch (err) {
    console.error('Premium prep status error:', err);
    sendServerError(res, err, "Failed to get premium prep status");
  }
});

// Start, reposition, or retry book prep (also the panel's Retry action).
app.post('/api/premium-prep/:bookId/start', async (req, res) => {
  try {
    const { bookId } = req.params;
    if (!isSafeBookId(bookId)) {
      return invalidBookId(res);
    }
    if (!await requireNarrationBook(req, res)) return;
    if (!isPremiumVoiceActive(bookId)) {
      return conflict(res, 'Active voice has no premium tier');
    }
    const fromChapter = parseNonNegativeInteger(String(req.body?.fromChapter ?? 0)) ?? 0;
    const retry = Boolean(req.body?.retry);
    const state = await withNarrationLock(bookId, async () => {
      const selected = await (retry ? premiumPrep.retry(bookId, fromChapter) : premiumPrep.ensureBookPrep(bookId, fromChapter));
      await selected?.persisted;
      return selected;
    });
    res.json({ started: Boolean(state), status: state?.status || 'idle' });
  } catch (err) {
    console.error('Premium prep start error:', err);
    sendServerError(res, err, "Failed to start premium prep");
  }
});

for (const action of ['pause', 'resume']) {
  app.post(`/api/premium-prep/:bookId/${action}`, async (req, res) => {
    try {
      if (!await requireNarrationBook(req, res)) return;
      const state = await withNarrationLock(req.params.bookId, () => premiumPrep[action](req.params.bookId));
      res.json({ status: state?.status || 'idle', started: Boolean(state) });
    } catch (error) { sendServerError(res, error, `Failed to ${action} preparation`); }
  });
}

app.get('/api/premium-prep/settings', (req, res) => {
  res.json({ enabled: isPremiumPrepEnabled() });
});

// Single settings toggle: "Prepare premium audio in background" (default on).
app.post('/api/premium-prep/settings', requireAdmin, async (req, res) => {
  try {
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') {
      return badRequest(res, 'enabled must be a boolean');
    }
    const settings = await updateJSON(settingsFile, current => {
      current.premiumPrepEnabled = enabled;
      return current;
    });
    updateSettingsCache(settings);
    if (enabled) await premiumPrep.restore();
    else await premiumPrep.suspend?.();
    res.json({ enabled });
  } catch (err) {
    console.error('Premium prep settings error:', err);
    sendServerError(res, err, "Failed to save premium prep settings");
  }
});

// API: Get reader-facing audio activity. Raw global queue counts remain in
// operator diagnostics; this endpoint only exposes books relevant to the
// requesting account.
app.get('/api/queue/status', async (req, res) => {
  try {
    const userId = userIdFor(req);
    const [books, shelvesStore, positionsStore] = await Promise.all([
      loadJSON(booksFile, {}),
      loadJSON(shelvesFile, {}),
      loadJSON(positionsFile, {})
    ]);
    const relevantBookIds = new Set([
      ...shelves.shelfForUser(shelvesStore, userId),
      ...Object.keys(positionsForUser(positionsStore, userId))
    ]);
    const activity = ttsQueue.getQueueActivity({ bookIds: relevantBookIds });
    const activityBooks = await Promise.all(activity.books.map(async item => {
      const book = books[item.bookId];
      if (!book) return null;
      const chapters = await getChaptersCached(book.path).catch(() => []);
      return {
        id: item.bookId,
        title: book.title || 'Untitled',
        author: book.author || 'Unknown Author',
        hasCover: Boolean(book.coverPath),
        active: item.active,
        queued: item.queued,
        origins: item.origins || {},
        chapters: item.chapters.map(chapter => ({
          ...chapter,
          title: String(chapters[chapter.chapterIndex]?.title || '').trim() || undefined
        }))
      };
    }));
    // Import warmup persists a terminal error on the book record, while the
    // generation queue only reports pending work. Include those errors here so
    // an empty queue cannot be mistaken for successful audio preparation.
    const activeBookIds = new Set(activity.books.map(item => item.bookId));
    const failedBooks = await Promise.all([...relevantBookIds].map(async bookId => {
      const book = books[bookId];
      if (!book || book.audioGenerationState !== 'error' || activeBookIds.has(bookId)) return null;
      const chapters = await getChaptersCached(book.path).catch(() => []);
      const preferredIndex = typeof findPreferredAudioStartChapterIndex === 'function'
        ? findPreferredAudioStartChapterIndex(chapters)
        : -1;
      return {
        id: bookId,
        title: book.title || 'Untitled',
        author: book.author || 'Unknown Author',
        hasCover: Boolean(book.coverPath),
        active: 0,
        queued: 0,
        origins: {},
        chapters: [],
        failed: true,
        error: String(book.audioGenerationError || 'Audio preparation failed'),
        retryChapterIndex: Number.isInteger(preferredIndex) && preferredIndex >= 0 ? preferredIndex : null
      };
    }));
    const visibleBooks = [...activityBooks.filter(Boolean), ...failedBooks.filter(Boolean)];
    if (getPreparationStatus) {
      await Promise.all([...relevantBookIds].map(async bookId => {
        const state = premiumPrep.getState(bookId);
        const book = books[bookId];
        if (!book || !state || state.status === 'ready') return;
        const preparation = await getPreparationStatus(bookId, book, { chapterIndex: state.fromChapter }, { cachedDurationsOnly: true });
        let row = visibleBooks.find(item => item.id === bookId);
        if (!row) {
          row = { id: bookId, title: book.title || 'Untitled', author: book.author || 'Unknown Author',
            hasCover: Boolean(book.coverPath), active: 0, queued: 0, origins: {}, chapters: [] };
          visibleBooks.push(row);
        }
        Object.assign(row, { preparationStatus: preparation.status, narratorVoiceId: preparation.voiceId, narratorName: preparation.voiceName,
          readyAudioSeconds: preparation.readyAudioSeconds, durationEstimated: preparation.durationEstimated, readyChapters: preparation.readyChapters,
          totalChapters: preparation.totalChapters, preparationError: preparation.error });
      }));
    }
    res.json({
      active: activity.active,
      queued: activity.queued,
      books: visibleBooks
    });
  } catch (err) {
    sendServerError(res, err, 'Failed to load audio activity');
  }
});

// API: Move one title through the audio generation order.
//
// The order is a tie-break inside each priority band, never across them, so
// this can rearrange a backlog but can never put speculative work in front of
// the chapter someone is listening to. The move is expressed relative to the
// list the reader is looking at: the account's own activity order is what gets
// seeded, so a reader can only reposition titles they can already see.
app.post('/api/queue/order', async (req, res) => {
  try {
    const bookId = String(req.body?.bookId || '');
    const direction = req.body?.direction;
    if (!isSafeBookId(bookId)) {
      return invalidBookId(res);
    }
    if (direction !== 'up' && direction !== 'down') {
      return badRequest(res, "Direction must be 'up' or 'down'");
    }
    const userId = userIdFor(req);
    const [shelvesStore, positionsStore] = await Promise.all([
      loadJSON(shelvesFile, {}),
      loadJSON(positionsFile, {})
    ]);
    const relevantBookIds = new Set([
      ...shelves.shelfForUser(shelvesStore, userId),
      ...Object.keys(positionsForUser(positionsStore, userId))
    ]);
    if (!relevantBookIds.has(bookId)) {
      return notFound(res, 'Book is not in this library');
    }
    const visible = ttsQueue
      .getQueueActivity({ bookIds: relevantBookIds })
      .books.map(item => item.bookId);
    const movedPreparation = offlinePreparationCoordinator.move(bookId, direction);
    const order = ttsQueue.moveBook(bookId, direction, visible);
    if (!order && !movedPreparation) {
      // Nothing to reorder: either the title holds no queued work, or it is
      // already at the end it was moved towards.
      return sendError(res, 409, 'This title cannot move any further', 'QUEUE_ORDER_UNCHANGED', { order: ttsQueue.bookOrder() });
    }
    res.json({ bookId, direction, order: order || ttsQueue.bookOrder() });
  } catch (err) {
    sendServerError(res, err, 'Failed to reorder audio activity');
  }
});


}

module.exports = { registerAudioPrepRoutes };
