# Xandrio Product Notes

<!-- impeccable:product-schema 1 -->

## Platform

web

## Product Purpose

Xandrio lets people listen to their own books on an iPhone, switch books quickly and return to the right place with or without a connection. A listener can use an existing recording or have a book read aloud with a chosen voice.

## Users

The operator runs the server and decides which sources, engines and voice references the instance may use. Listeners use the iPhone-first progressive web app or a desktop browser. An operator may be the only listener or give multiple accounts access to a shared library. Each listener has a shelf and their own listening progress.

## Positioning

One library brings together imported text, generated narration and recorded audiobooks. A recording can be added on its own or paired with an ebook. Switching editions preserves both places, even when the chapter boundaries and running times differ.

## Operating Context

Listeners often switch between books, use background or lock-screen controls and download chapters before going offline. Library search stays local. **Add books** searches the sources the operator has enabled. An admin can separately opt in to checking for a recording when opening an ebook.

### Operating model

Xandrio is a self-hosted personal reading server. Each operator runs an independent instance and controls its books, providers, credentials, generated narration, cache and retention. The project distributes software. Operators supply the books, catalog access, credentials and narration services for their own instances.

## Capabilities and Constraints

The operator decides whether content access, narration, voice references, sharing with other listeners on the instance and retention are permitted in their circumstances.

### Feature inventory

- Direct EPUB, MOBI, AZW, AZW3, PRC, and PDF import.
- Provider search/import: Z-Library, Project Gutenberg, Internet Archive, Ocean of PDF, WeLib, Many Archives, Standard Ebooks, and operator-configured OPDS. Anna's Archive is deprecated. Existing imports retain their source history.
- Provider visibility: upload, reported rights metadata, unverified rights status, and operator-configured catalog labels.
- Edge narration, local Kokoro, local Chatterbox, optional MOSS Nano, saved voices, and operator-authorized voice references.
- Book-specific narrators preserve the library default. Prepared narrators wait by default; the listener can explicitly choose an available instant narrator for unprepared audio. Book preparation retains completed audio and a manual pause across restarts. The player names the voice actually loaded and the continuous ready listening time at the selected speed: on the page at the start of a book or when another voice stands in, otherwise under •••.
- Chunked audio generation and caching, resumable playback, seeking, speed, sleep timer, bookmarks, offline use, and sync state.
- Library management, source credential controls, provider health state, deletion, and cache management.
- Experimental Book Guides: admin-started, evidence-linked study guides for explicitly tagged English nonfiction, with an on-demand TTS playlist in the active voice. Disabled by default; the admin acknowledges external processing once when configuring the provider and its write-only key. PPQ.ai is the default; an optional tool-free OpenAI API path replaces the former Codex CLI provider.

### Recorded audiobooks

- An admin with TorBox connected can search **Add books** once by title, author or narrator. A title and narrator must match the same recording. A specific title takes priority over other books in a series, even when the listener omits connecting words. Among direct matches, show ready audiobooks first. A matching ebook stays under the same title for a single book. When several volumes appear, keep them together and group ebooks below the recordings. **Language and sources** can narrow the search to one format or select every available source. Searching inside the library stays local until the listener chooses **Search online**.
- Listeners can act on a verified recording while the other sources finish. Add checks the selected files again. Imports preserve the original MP3 and standard AAC audio when splitting chapters.
- Once TorBox can deliver a recording, the admin who added it can listen as soon as Xandrio verifies the opening. **Play** opens the regular player. The listener can pause, seek through available audio, change speed, set a timed stop and mark a place. Keep the recording private until the full import passes its checks. Preserve the current screen and playback state when the recording joins the library, and save the listening position and any queued bookmarks against its final chapters.
- Keep ready and saved recordings visible. Hide a recording that still needs a download when the latest reliable count is zero or TorBox has spent five minutes without a source or any data. Other releases of the same book stay eligible. When seeder estimates are enabled, manual searches default to **3+**. Choose **Any** to include lower and unknown counts. Leave the filter off when estimates are unavailable by design. Admins can opt into manual tracker checks separately for AudioBookBay and for the public indexes. Only TorBox exchanges data with peers.
- Use the recording's cover in search, the library and the player. If the provider has no usable artwork, try a verified book cover, including the original work for a confirmed translation. Keep the headphones icon when artwork is missing or ambiguous. Save a separate copy with the recording for offline use. Missing artwork must never prevent listening.
- Only admins can search for and import recordings, and the server must allow sources with unverified rights status. **All sources** in the TorBox settings combines account downloads, AudioBookBay and an optional custom Stremio catalog. Admins can also opt into The Pirate Bay and Knaben separately for manual searches. Opening an ebook never contacts either index. Show ready recordings and individual books TorBox can try to fetch in one list. Let the reader retry a failed check without losing the other sources' results.
- Use **Add** for every unsaved recording. If TorBox still needs to fetch it, ask the listener to confirm with **Start download** before using a download slot. Track the selected recording across restarts and import it into the shared library only after checking the finished audio. Tell the reader when TorBox is looking for sources, waiting for someone to share, or transferring audio. Check more often as a download nears completion. A stalled transfer may never finish. Keep stalled downloads under **Add books → Waiting for a source** so readers can manage them without a persistent banner. Cancelling the library import leaves the remote download under the operator’s control.
- A clearly numbered M4B series can offer each book separately. Confirm before adding a catalog set to TorBox. Transfer only the chosen book into the shared library, including all its parts.
- Automatic lookups are off by default. If an admin enables them for the instance, opening an ebook as an admin can send its title to the configured providers. Xandrio checks for a local edition first and never scans the whole shelf.
- Recommend a ready recording above generated voices when the title and author match and there is no known language conflict. Label uncertain results as possible matches. Start an import only after the listener chooses **Add** and confirms any required download. A lookup never adds a download or changes the current narration.
- **Open** switches to the saved edition. Each edition has its own chapters, bookmarks, listening position and offline copy. Keep the ebook's narrator choice when switching back. Either edition can be removed independently.
- All library members can play an imported recording after the provider is disconnected. Treat its audio as library content and preserve it when reclaiming generated narration.

### Non-goals

- Hosted SaaS operation or a project-operated proxy.
- A claim that a source, work, or use is lawful worldwide.
- Social sharing, public catalog hosting, recommendation feeds, or audiobook publishing.
- Silent removal of providers, engines, import paths, or other existing features.
- Fiction study guides in V1. Fiction needs its own product and evaluation decision.

### Product boundaries

The first-run acknowledgement and provider enablement controls help operators make deliberate choices. They confer no rights and cannot guarantee availability. Edge is an unofficial consumer-endpoint integration that sends narration text to Microsoft. Local engines process narration on the operator's configured host. See [LEGAL-NOTICE.md](LEGAL-NOTICE.md) and [docs/PRIVACY.md](docs/PRIVACY.md).

## Evidence on Hand

- [Recorded audiobook setup and limits](docs/RECORDED_AUDIOBOOKS.md) describes source selection, outgoing requests, local storage and removal.
- [The recording workflow](scripts/verify-recorded-audiobooks-e2e.js) exercises provider boundaries and media processing with simulated providers. [The browser checks](scripts/lib/check-recorded-audiobooks-browser.js) exercise playback, switching and a reload with the server stopped.
- [Offline startup checks](scripts/verify-offline-startup-e2e.js) cover the library and player when the server is unreachable.

## Product Principles

- Keep the operator in control of providers, credentials and outbound requests.
- Give listeners a direct way to switch books and preserve their place in each edition.
- Name the narrator the listener actually hears and state how much audio is ready at the chosen speed.
- Show what is playable on this device. Keep verified chapters usable if the next download fails.

## Accessibility & Inclusion

Support system text sizing, high contrast, reduced motion, visible keyboard focus and touch targets of at least 44 px. Convey status in words or with a meaningful symbol alongside color. Keep playback controls reachable on small phones. [Readable design notes](DESIGN.md) define the visual and interaction details.
