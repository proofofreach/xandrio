# Xandrio — Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

---

## [Unreleased]

### Deprecated

- Anna's Archive is inactive for search, cover lookup and new imports.
  Existing books retain their source history. Older clients can still
  remove the local key. Download requests now require an explicit source.

### Added

- Places, a third tab beside Chapters and Bookmarks, keeps the spots you left:
  before a jump, where the sleep timer stopped, and where an earlier session
  ended. They stay on the device.
- After a jump the player offers Go back. After the sleep timer stops a book it
  offers Resume here, Back 5 min and Back 15 min.

### Changed

- Xandrio now uses the Cadence Amber Ankh in the app, home screen icons, notifications and Calibre toolbar. The smallest browser tab icon keeps just the Ankh.
- Library search is always on the page. It looks through every book you can
  open, lists the current scope first, and offers Save to My Shelf on shared
  books. "Search online for …" carries the words to Add books.
- Find is now Add books. A result you already have offers Open or Save to My
  Shelf instead of a second import, another edition is pointed out, and a
  source that did not answer is named beside the results.
- The narrator row shows at the start of a book, where the choice is made, or
  when another narrator stands in. After that it is the first row of ••• and
  the cover is larger.
- While a book prepares, the player says nothing when 30 minutes or more are
  ready, one line when less is, and shows the full card only when it needs a
  decision. The same controls are in •••. Pausing it never pushes Play off a
  small screen, and the last minute of ready audio is stated.
- A tap on Play or Pause is no longer lost when the icon changes under the
  finger.
- Up Next in the library has full-size move and remove buttons that name their
  book.
- On desktop, Up Next starts below the full-height player, so a queue no
  longer shrinks the cover.
- A phone on its side shows the whole player: cover left, controls right.
- The player page takes its colour from the book's cover, with white text and
  controls in both light and dark mode.
- On the shortest phones a preparation or playback card takes the cover's
  place, so Play stays on screen.
- Kokoro and MOSS Nano give their memory back after 15 minutes without
  narration. Kokoro drops from about 1.5 GB or more to about 60 MB. Opening
  the library starts loading the engine again. Set
  `KOKORO_IDLE_UNLOAD_SECONDS` or `MOSS_NANO_IDLE_UNLOAD_SECONDS` to `0` to
  keep a model loaded.
- The server deletes saved audio that no current narration version can read:
  seven days after the version changed, or at once when the disk is low.
  Rendered passages that a new version can reuse stay.
- Reading a cached file no longer counts as listening to it. A restart used
  to make the whole audio cache look recently used, so a full disk could not
  recover for two days.
- The book you will probably continue starts almost at once. When the library
  opens, the app loads that book's details and the first seconds of audio at
  the saved position. In an iPhone simulator with a 150 ms network delay, the
  time from tap to sound fell from about 1.2 s to 0.3 s. The app does not do
  this when automatic downloads are off.
- Opening the app no longer loads the library, positions and covers twice after
  a recent import.
- When the server disk is low, it first deletes whole-chapter files that it can
  rebuild from saved passages in seconds. Audio that needs narration again goes
  last. The cleanup also reads a few files at a time, so it no longer pauses
  the server for two to three seconds.
- The app downloads about 1 MB less with each update. Icons are now stored
  near the size at which they are shown.
- The player gives the cover all the space the controls do not need, and the
  title and author moved into its header. The Recent button is gone: go back
  and tap a book in Continue.
- Previous behaves the same on screen as on headphones: it takes back an
  accidental Next, then restarts the chapter, then goes to the one before.
- Xandrio reopens in the player when you left it there.
- Kokoro narrates about four times faster on a CPU server. Its vocoder runs
  through a small C++ kernel that is compiled for the host at startup and
  checked against PyTorch before use. Without a compiler, the engine runs as
  before. Existing audio stays valid.
- The next passage starts synthesis while the previous one is being mastered.
- Opening a book asks the server for its last position's audio at the same
  time as the book details, so Play has less to wait for.
- A production release now also updates the native Kokoro engine, and restores
  the previous one if the new engine does not become healthy.
- A partly downloaded book keeps playing on a locked phone when the next
  chapter is not on the device. Xandrio prepares that chapter up to five
  minutes ahead instead of opening a stream after audio has stopped.
- Resuming a stream whose buffer the phone discarded waits for the refill
  instead of restarting the stream, and time spent suspended no longer counts
  as a stall.
- One Play press, including on the lock screen, now starts playback after
  Xandrio rebuilds a source that was not ready.
- While a stream is paused, an iPhone or iPad holds the current chapter in
  memory, so Play still works after iOS discards the stream's buffer. This
  follows the automatic download setting for cellular and data saving.
- Previous on the lock screen or headphones restarts the chapter first. After
  Next was pressed by mistake, Previous returns to the place that was left,
  and the app offers "Go back" when it is opened.
- Lock-screen skip buttons move by the distance that iOS shows on them.
- An experimental setting, off by default, keeps lock-screen Play ready for up
  to ten minutes after a pause. It uses more battery.
- On iPhone and iPad, the server starts encoding a book's stream as soon as
  the app opens the book, so the first Play does not wait for the encoder.
- Opening a book no longer checks every voice's saved audio. The voice lists
  ask for it when they are open.
- A chapter whose narration failed because the engine was down is tried again
  after a pause that starts at five minutes. It used to stay blocked until
  someone pressed Retry.
- Cancelling one preparation no longer stalls another that waits for the same
  chapter, and a failed look-ahead is retried during playback.
- A chapter with nothing to say, such as a page number, no longer stops the
  whole book's offline preparation.
- Project Gutenberg search uses the project's own weekly catalog, stored on
  the server, in place of the Gutendex service.
- Once one catalog has results, search waits at most six seconds for the
  others. One slow Internet Archive item no longer holds the rest.
- Covers use the source's own thumbnail before slower lookups, and the app
  does not request a cover that the server knows is missing.
- The server compresses JSON, HTML, CSS and JavaScript. Audio, Range reads,
  playlists and progress streams keep their exact bytes.
- Internet Archive automatically searches title and creator fields. A
  matching author from Open Library helps surface less popular editions.
- Z-Library identifies Xandrio to the API and uses the connected account
  only on its issuing origin. Duplicate searches share a request. Slow
  mirrors get a bounded backup, and cached results are available during outages.
- Readers can select an edition as soon as the first catalog returns usable
  books. The remaining catalogs finish in the background. The final list
  preserves keyboard focus and open version lists across ranking changes.
- Imports with reliable title and author information can open while optional
  descriptions and covers load. Fetching artwork no longer blocks reading.
- When the signed-in Z-Library API returns no books even for a known title,
  Xandrio automatically tries General Search on the server. If both fail,
  readers can retry on Internet Archive where enabled.

### Removed

- Umbrel packaging: the app-store manifest, digest-pinned bundle renderer,
  image-verification workflow, and Umbrel documentation. Native, Docker, and
  Docker Compose remain the supported packaging paths.

### Fixed

- A notification that had been shown once could stay silent the second time.
- Catalog writes now take a cross-process `<store>.lock` file, and metadata
  backfill patches one book at a time, so a live server cannot lose library
  updates to a stale backfill snapshot.
- A failed book switch restores the previous chapter time and replaces the
  failed book's history entry instead of restarting at 0:00 or leaving the
  unopened book in Back.
- Atomic artifact writes always remove their temporary files after a failed
  rename, and XBook/chapter-cache temps are created mode `0600`.

- A downloaded book now plays from the device whenever it is on the device.
  Local availability was previously only consulted while offline, so a fully
  downloaded, verified book streamed anyway whenever the phone had signal.
- Resume now starts on the first tap. Play, lock-screen and Control Center
  resumes reach the native `play()` call inside the activation window iOS grants
  for the tap, and Smart Rewind degrades rather than reloading a nonseekable
  stream — which previously consumed that window and made the tap do nothing.
- The "Resume" action offered after an interruption now prepares the audio
  before appearing, so the tap only starts playback. If preparation fails, the
  action is labelled "Try again" instead of promising a resume it cannot give.
- One interrupted resume no longer starts a burst of server audio sessions. The
  canonical request is captured once and replayed verbatim, the transport opens
  directly at the resume position instead of opening at zero and relocating, and
  retries reuse one session. The same tuple and exhausted retry budget now
  survive the handoff to manual Resume, preventing creeping offsets from
  re-arming another burst. Automatic attempts are capped at two, only one runs
  at a time, and a rate-limited response is reported with its retry delay.
- A new app shell can no longer select a downloaded source while an older,
  network-first service worker still controls the page. The idle boot page
  activates a fully installed compatible worker and reloads once before routing.
  Activation is deferred while another window is open, so `skipWaiting()` cannot
  switch or interrupt that tab. Deferred handoff is visible and never silently
  falls back to streaming a chapter labelled as downloaded.
- Partial, in-progress and unverified downloads no longer appear under
  Downloaded or claim to be available on this device. They keep their own
  labels, and the chapters they do have still play offline.
- Client disconnects during audio streaming are no longer logged as server
  errors, and nothing is written to an already-closed connection.

### Changed

- A completed download is now confirmed by probing the exact service-worker
  route that will play it, not only by verifying stored bytes. A download whose
  route cannot yet be confirmed — an uncontrolled page on first install, or a
  service worker from another build — waits in "Verifying" with its audio
  intact and is re-checked on the next launch and whenever the worker changes.
- Offline worker compatibility now uses an explicit cache-route contract rather
  than exact build equality; response and playback diagnostics include both.
- The explicitly scoped offline media URL is served only from the cache. This is
  a permanent contract: the server route behind that URL returns a different
  encode from the downloaded package, so falling through to it would stream the
  wrong audio while appearing to play locally.
- A playback failure on a downloaded chapter now falls back to streaming once,
  visibly, and diagnoses the cause away from the playback path. Cached audio is
  deleted only on a proven hash mismatch; a dropped request, an old worker or a
  momentary server error never discards a download.
- Full-book offline use now has two explicit stages: durable server preparation
  creates a mono 24 kHz, 48 kbps MP3 package from completed narration, then a
  foreground-only device transfer reports real bytes, measured throughput, and
  ETA. Transfer never regenerates audio, can resume chapter by chapter, and is
  unavailable until the complete server package is ready. Canceling the device
  transfer leaves that prepared package intact.
- Installed PWAs can opt into a Web Push notification when a prepared title is
  ready to download. Preparation continues safely after the browser closes.
- Full-title downloads now expose each verified chapter for offline playback as
  soon as it reaches the device. Interrupted titles retain a playable chapter
  count and resume without waiting for the entire book to finish again.
- Offline audio now verifies the bytes stored by Cache Storage, performs a
  one-time integrity upgrade for existing playable downloads, and removes
  damaged chapters before playback.
- First listening now uses one persistent native media element and one stable
  progressive chapter stream, avoiding background chunk-boundary `play()`
  calls when a PWA is locked or another app is active.
- Replaced the permanently floating narration queue counter with a quiet
  book-count activity control. Its sheet groups live work by book and chapter,
  filters it to the signed-in reader's shelf and progress, and keeps raw global
  chunk totals in operator diagnostics.
- Mobile book search now uses compact horizontal shelf rows, sticky search and
  sort controls, and a focus-trapped filter sheet. Pixel-sized layouts expose
  several actionable results per viewport while preserving full desktop cards,
  version selection, safe-area spacing, and mini-player clearance.
- Search now handles bounded misspellings in both provider results and user
  queries. Cross-source work grouping accepts a single corroborated title typo
  or a missing/transposed creator character while retaining hard conflict and
  ambiguity guards. Healthy zero-result searches may apply one Wikipedia
  spelling suggestion only after Open Library validation, retry the same
  sources once, and disclose the correction in the UI and API.
- Work resolution now treats compatible primary-creator forms—initials,
  surname-first order, and bounded bibliographic abbreviations such as `Wm.`—as
  aliases. Official `Title: Subtitle` listings can resolve to an unsuffixed
  title, while different creators, sibling subtitles, derivatives, adaptations,
  languages, volumes, and conflicting catalog keys remain separate.
- Calibre-style/generated Anna edition-page covers are now last-resort
  fallbacks. High-confidence Open Library and Google Books covers are tried
  first, and the search-cover cache revision forces older choices to be
  reconsidered.
- Open Library candidates discovered through an overall author query are now
  scored against each provider listing's own title and primary author. This
  prevents unrelated results from inheriting one work identity, merging into
  false versions, or receiving that work's cover.
- Search now resolves high-confidence cross-source work aliases into one clean
  card while preserving every provider version, acquisition route, and source
  policy. Display titles are chosen independently from the preferred file.
- Automatic import retries now stay within server-validated language, volume,
  abridgement, adaptation, derivative, and textual-version groups.
- Search version disclosure now reports versions and sources without merge or
  rights-status badges. Operators retain a temporary exact-grouping escape hatch
  and opt-in local resolution diagnostics.
- Restored Anna search with the current `annas-mcp book-search` command, automatic mirror discovery, and user-local CLI discovery for restricted service environments.
- Restored Z-Library search through its working `go-to-library.sk` EAPI access domain while retaining validated fallback domains.
- Removed repetitive rights-status tags from search results, source pills, and provider rows; the instance-level Settings checkbox remains the enablement control.
- New instances acknowledge the operator notice without automatically enabling sources whose rights status is unverified; default searches begin with Standard Ebooks and Project Gutenberg.
- Anna browser search is disabled by default, requires `ANNAS_BROWSER_SEARCH_MODE=permitted`, and runs only after the primary search returns no results.
- Anna failures no longer contact Z-Library silently; cross-provider retries remain explicit and retain the selected provider's provenance.
- File-managed Anna keys can be replaced locally with redacted status and update time; environment-managed keys must be changed in the deployment environment.
- Security and conduct reporting now use `xandrio.xyz` addresses; monitoring and delivery verification remain release gates.

### Security

- Removed private search terms and opaque upstream Anna errors from logs and responses.
- Documented the non-rotatable historical Anna credential and blocked publication of the legacy private Git history.

## [1.1.0] — 2026-07-12

### Added

- Self-hosted instance authentication with signed `HttpOnly` sessions, bearer-token clients, CORS allowlists, security headers, and rate limits.
- Multi-provider search and import for Standard Ebooks, Project Gutenberg, Internet Archive, Anna's Archive, Z-Library, generic OPDS catalogs, and operator uploads.
- Provider rights-status labels, persisted operator acknowledgement, import provenance, and voice-reference authority confirmation without removing any provider or narration engine.
- EPUB, MOBI, PRC, AZW, AZW3, and PDF normalization with compact XBook artifacts for extracted formats.
- Edge, local Kokoro, and local Chatterbox narration; custom Chatterbox voice references; calibrated audio checks; pronunciation repair; premium preparation; and durable generation recovery.
- Multi-user positions, bookmarks, device pairing, client preferences, listening statistics, offline playback, and single-file iOS audio.
- Native, Docker Compose, optional local-engine, and digest-pinned Umbrel packaging.
- Public-project legal, privacy, threat-model, security, support, contribution, governance, asset-provenance, and release-approval documentation.
- Signed-tag release automation with full-history secret scanning, dependency audit, SBOM, third-party notices, multi-architecture execution, persistence and rollback checks, container scanning, signing, checksums, and owner-approved promotion.

### Changed

- Standardized the supported runtime on Node.js 24 and upgraded production dependencies, including the EPUB parser, to remove known production audit findings.
- Reworked search into work-first grouping with selectable editions, safer cover handling, provider failure isolation, and bounded fallbacks.
- Reworked playback around a shared orchestration layer, durable variant-scoped caches, measured timelines, improved mobile controls, and atomic offline shell updates.
- Hardened stored JSON, provider sessions, voice references, upload/import cleanup, errors, remote fetches, and container build context.
- Made native configuration load `.env`, defaulted native servers to loopback, honored custom data/cache paths, and added opt-out control for import-time narration warming.
- Added source-built optional-engine image validation and an architecture-specific container smoke test that imports a synthetic EPUB, generates playable Edge narration, and verifies byte ranges.

### Security

- Private API reads and writes now share one optional instance-auth boundary; trusted-LAN mode remains explicit when no token is configured.
- Remote provider and cover fetches reject private/reserved destinations, validate redirects, enforce time and size limits, and redact upstream failures.
- Publication fails closed until historical credentials, bundled-asset provenance, owner approvals, counsel review, public contacts, and release infrastructure are resolved.

## [0.2.0] — 2026-02-05

### Added

#### Chunked TTS System (fully integrated)
- **TTSQueue** (`lib/tts-queue.js`): Priority-based TTS generation queue with concurrency control (max 2 simultaneous). Three priority levels: `immediate` (playing now), `next` (upcoming chunks), `background` (look-ahead chapters). Emits events for progress tracking.
- **ChunkedTTS** (`lib/chunked-tts.js`): Smart text splitting at ~4,000-character chunks with sentence-boundary awareness. Splits by paragraph first, then by sentence if a paragraph exceeds the limit — never breaks mid-sentence. Per-chapter in-memory manifests track chunk status lifecycle (`pending` → `queued` → `generating` → `ready`/`error`).
- **ChunkPlayer** (`public/js/chunk-player.js`): Double-buffered gapless audio playback using two alternating `<audio>` elements. Preloads the next chunk in the standby player and swaps on chunk end for seamless transitions. Supports cross-chunk seeking with cumulative duration tracking, percentage-based seeking, and waiting state with manifest polling when chunks aren't ready yet.

#### Chunk API Endpoints
- `GET /api/chunks/:bookId/:chapterIndex/manifest` — Returns chunk manifest with generation status; triggers generation if needed; auto-queues next chapter at background priority (look-ahead).
- `GET /api/chunks/:bookId/:chapterIndex/status` — Returns chunk generation progress (`ready`/`generating`/`error` with counts).
- `GET /api/chunks/:bookId/:chapterIndex/:chunkIndex` — Serves individual chunk MP3 with range request support; returns 202 if chunk is still generating.
- `GET /api/queue/status` — Returns TTS queue status (`active`, `queued`, `completed` counts).

#### Anna's Archive browser fallback
- New `lib/annas-scraper.js`: Uses the configured Playwright browser integration to search Anna's Archive when `annas-mcp` CLI fails or returns no results.
- Uses an operator-controlled browser fallback (headless Chromium with configured browser integration); upstream defenses can make it unavailable and the fallback does not determine whether access is permitted.
- Browser instance is pooled and reused across requests; auto-closes after 5 minutes of idle time.
- Search falls back transparently: `annas-mcp` CLI (15s timeout) → Playwright browser fallback.

### Changed

#### Search Improvements
- **Improved relevance scoring** with normalized title matching: strips subtitles, parentheticals, and punctuation before comparison. Scoring now ranges up to +200 for exact normalized matches (previously max was +100 for raw title match).
- **Work grouping**: Search results are grouped into works and expose the recommended version plus compatible alternate versions.
- **Search UI overhaul**: Top results displayed as cards with Best Match badge, edition count, format badges, and individual download buttons — no longer hidden behind a toggle.

#### Audio Playback
- `GET /api/audio/:bookId/:chapterIndex` now uses chunked generation under the hood. Resolution order: legacy monolithic MP3 → concatenated chapter MP3 → chunk concatenation → fresh chunk generation. Fully backward compatible.
- Frontend playback fully migrated to `ChunkPlayer`. The old `<audio id="audio-player">` element is retained in the DOM but no longer used for playback.
- Pre-generation on book download now uses the chunked TTS system (`TTSQueue` + `ChunkedTTS`).

#### Chapter Parsing Fixes
- **TOC fallback titles**: When a chapter has no spine title, the system now looks up the TOC by matching `href` to find the correct title before falling back to content-based title extraction.
- **HTML entity cleanup**: `stripHTML()` now handles `&nbsp;`, `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`, and generic `&entity;` patterns.
- **Styled text handling**: `stripHTML()` now detects and fixes spaced-out styled text (e.g., `W INNIE-THE- P OOH` → `WINNIE-THE-POOH`) by collapsing single-letter uppercase sequences.

### Fixed
- **Delete button** for book titles containing quotes: properly escaped in `onclick` attributes using `&quot;` encoding.
- **Codebase cleanup**: 68 dead/unused files archived to reduce project noise.

---

## [0.1.0] — 2026-02-05

Initial documented release. This captures the full feature set as of the first formal documentation pass.

### Added

#### Core Playback
- EPUB chapter extraction with intelligent chapter identification (cover, copyright, toc, frontmatter, author, chapter, divider, content types).
- Edge TTS integration via `node-edge-tts` for text-to-speech conversion.
- Multi-language TTS support: English, German, Spanish, French, Italian, Portuguese, Russian, Chinese, Japanese — each with a dedicated neural voice.
- Audio caching: generated MP3 files are cached per chapter for instant replay.
- HTTP Range request support for audio seeking without re-downloading.
- Background pre-generation of chapters 0 through Chapter 1 after book download for near-instant first playback.
- Playback speed control with 6 speed options (0.75×, 1.0×, 1.25×, 1.5×, 1.75×, 2.0×), persisted via `localStorage`.
- Sleep timer with 5 presets (5, 10, 15, 30, 60 minutes), volume fade-out in the last 30 seconds, persisted across page reloads.
- Automatic position saving every 30 seconds and on page unload.
- Position restore on book reopen (chapter + timestamp).
- Auto-advance to next chapter when current chapter ends.

#### Book Search & Download
- Anna's Archive integration via `annas-mcp` CLI for book search and download.
- Relevance scoring: exact title match, partial match, word-level match, and author match.
- Quality scoring (5-star system): format preference (EPUB > MOBI > PDF), file size, metadata completeness, edition recency.
- Language filtering on search results (9 languages + "any").
- Recommended edition with alternatives UI — hero card for best result, expandable list for others.
- Minimum book size filter (100 KB) to exclude broken/fake files.

#### EPUB Upload
- Direct EPUB file upload via multipart form (max 50 MB).
- Duplicate detection by title + author match.
- Upload progress UI with filename display and status messages.

#### EPUB Validation
- 7-stage validation pipeline for all downloaded and uploaded EPUBs:
  1. File existence
  2. Minimum file size (10 KB)
  3. ZIP integrity (`unzip -t`)
  4. EPUB parsability
  5. Table of contents presence
  6. Readable content flow
  7. Audiobook suitability analysis (≥50K chars, ≥60% substantial chapters)
- Automatic cleanup of corrupted downloads.
- Validation warnings surfaced to the user.
- Diagnostic validation endpoint for existing books (`POST /api/validate/:bookId`).

#### Library Management
- JSON-file-based library (books.json) with full CRUD operations.
- Book cover extraction from EPUB files.
- Open Library API fallback for cover images and metadata enrichment.
- Library search (filter by title or author).
- Library sorting (recently added, title A-Z/Z-A, author A-Z/Z-A).
- List/grid view toggle.
- Book deletion with confirmation modal.
- Swipe-to-delete on touch devices.
- Delete removes: EPUB file, cover image, all cached audio, library entry, saved position.
- Metadata refresh endpoint to re-extract and re-enrich book metadata.

#### Chunked TTS System (`lib/`)
- `ChunkedTTS` class: splits chapter text into ~4,000-character chunks at paragraph/sentence boundaries.
- Per-chapter manifest tracking with chunk status lifecycle (pending → queued → generating → ready/error).
- `TTSQueue` class: priority-based job queue with configurable concurrency (default 2).
- Three priority levels: immediate, next, background.
- ffmpeg-based chunk concatenation into single chapter files.
- Chunked audio API endpoint (`GET /api/audio-chunked/:bookId/:chapterIndex`).
- Secure chunk serving with regex-validated filenames.

#### Frontend
- Mobile-first single-page application (vanilla JS, no framework).
- Three-view navigation: Library → Search → Player.
- PWA meta tags (`apple-mobile-web-app-capable`).
- Touch-optimised controls with platform detection.
- Accessible UI: ARIA labels, roles, screen-reader announcements.
- Audio loading indicator with status messages.
- Error display with suggestions for resolution.
- Toast notifications for actions (delete, timer expiry).
- Chapter type display in chapter selector dropdown.
- Book details panel (description, publisher, year, language) in expandable section.

### Known Issues

- Background chapter pre-generation disabled due to server crash risk (needs rate limiting).
- The `src/` refactored service layer exists but is not integrated into `server.js`.
- Shell command execution for `annas-mcp` uses string interpolation rather than parameterised execution.
- No authentication or rate limiting on the API.
- No client-side service worker for offline playback.
- Chapter filtering heuristics may misclassify unusual EPUB structures.
