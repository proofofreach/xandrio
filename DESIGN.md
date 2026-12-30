---
name: Xandrio
description: Readable, the iPhone-first interface for a personal audiobook library.
colors:
  accent: oklch(76% 0.14 82)
  accent-strong: oklch(82% 0.15 82)
  accent-text: oklch(76% 0.14 82)
  on-accent: "#0B0B0D"
  bg: "#0B0B0D"
  surface: "#1C1C1E"
  surface-2: "#2A2A2E"
  surface-raised: "#232326"
  surface-inset: "#141416"
  border: "#2E2E33"
  border-strong: "#48484F"
  track: "#3A3A40"
  text: "#F5F5F7"
  text-secondary: "#A6A6AD"
  text-muted: "#8E8E95"
  danger: "#FF7A70"
  danger-fill: "#C4302B"
  success-text: "#5BD08A"
  warning-text: oklch(80% 0.14 80)
  info-text: "#9CC3FF"
  focus-ring: oklch(84% 0.16 82)
  light-accent-strong: oklch(70% 0.15 82)
  light-accent-text: "#704500"
  light-on-accent: "#141416"
  light-bg: "#F2F2F7"
  light-surface: "#FFFFFF"
  light-surface-2: "#E9E9EE"
  light-surface-raised: "#FFFFFF"
  light-surface-inset: "#E5E5EA"
  light-border: "#D9D9DE"
  light-border-strong: "#B8B8C0"
  light-track: "#D1D1D6"
  light-text: "#141416"
  light-text-secondary: "#5C5C66"
  light-text-muted: "#6E6E78"
  light-danger: "#B3261E"
  light-danger-fill: "#B3261E"
  light-success-text: "#1E7A3C"
  light-warning-text: "#7A4A00"
  light-info-text: "#1D5FBF"
  light-focus-ring: "#8A5500"
typography:
  large-title:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", system-ui, \"Segoe UI\", Roboto, sans-serif"
    fontSize: "2.125rem"
    fontWeight: 700
    lineHeight: 1.206
    letterSpacing: "-0.02em"
  title1:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", system-ui, \"Segoe UI\", Roboto, sans-serif"
    fontSize: "1.75rem"
    fontWeight: 700
    lineHeight: 1.15
  title2:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", system-ui, \"Segoe UI\", Roboto, sans-serif"
    fontSize: "1.375rem"
    fontWeight: 700
  title3:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", system-ui, \"Segoe UI\", Roboto, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 600
  headline:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", system-ui, \"Segoe UI\", Roboto, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 600
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", system-ui, \"Segoe UI\", Roboto, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 400
    lineHeight: 1.3
  callout:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", system-ui, \"Segoe UI\", Roboto, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
  subhead:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", system-ui, \"Segoe UI\", Roboto, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 400
  button:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", system-ui, \"Segoe UI\", Roboto, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 600
  selected:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", system-ui, \"Segoe UI\", Roboto, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 700
  footnote:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"SF Pro Display\", system-ui, \"Segoe UI\", Roboto, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
rounded:
  cover: 4px
  segment: 8px
  control: 10px
  card: 14px
  sheet: 24px
  play: 38px
spacing:
  space-1: 4px
  space-2: 8px
  space-3: 12px
  space-4: 16px
  space-6: 24px
  space-8: 32px
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "10px 20px"
  button-primary-hover:
    backgroundColor: "{colors.accent-strong}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    typography: "{typography.subhead}"
    rounded: "{rounded.control}"
    padding: "10px 20px"
  button-ghost:
    textColor: "{colors.text-secondary}"
    typography: "{typography.subhead}"
    rounded: "{rounded.segment}"
    padding: "0px 16px"
  input:
    backgroundColor: "{colors.surface-inset}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "8px 12px"
  sidebar-link:
    backgroundColor: "{colors.surface-2}"
    textColor: "{colors.text}"
    typography: "{typography.selected}"
    rounded: "{rounded.control}"
    padding: "0px 12px"
  source-selected:
    backgroundColor: "{colors.text}"
    textColor: "{colors.bg}"
    typography: "{typography.selected}"
    rounded: "{rounded.control}"
    padding: "4px 12px"
  settings-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
    rounded: "{rounded.card}"
    padding: "0px 16px"
  play:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    rounded: "{rounded.play}"
    size: "76px"
  format:
    backgroundColor: "{colors.surface-inset}"
    rounded: "{rounded.control}"
    padding: "2px"
  recording:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    padding: "{spacing.space-3}"
---

# Xandrio Design Notes

## Overview

**Creative North Star: "Readable"**

Xandrio is an iPhone-first listening library. The owner's brief is **HIGH FUNCTION, HIGH READABILITY**. Listeners switch books often, so a single tap on a library row or Continue card resumes the book.

Book covers identify the work. Platform type, plain status words and a few large controls do the rest. The player gives spare space to the cover and keeps playback within reach.

**Key Characteristics**

- System type that follows the reader’s text size.
- Solid graphite or light neutral surfaces with one amber accent.
- Uncropped player artwork, clear transport controls and an explicit way back after a jump.

## Colors

[The base stylesheet](public/style-v3.css) defines the palette. The default tokens describe dark mode. A `light-` prefix in the token list above maps to the same custom property under `prefers-color-scheme: light`. Amber fill stays the same in both schemes.

- **Amber.** Fill primary controls and selected segments with `--accent` and use `--on-accent` for their contents. Use `--accent-text` for a link or selected tab. This switches to dark brown on light backgrounds.
- **Neutrals.** Put inset fields on `--surface-inset` and grouped rows on `--surface`. Use `--surface-2` for hover and current navigation. The primary, secondary and muted text colors distinguish titles, supporting information and hints.
- **Status.** Pair a status color with words or a glyph. Show failures on a tinted surface with a warning symbol, a short explanation and a recovery action. Use `--danger` for error text and `--danger-fill` for destructive actions.
- **Legibility.** Keep body text at or above 7:1 and muted text at or above 4.5:1. On the dark `--surface`, primary text reaches 15.6:1 and secondary text reaches 7.0:1. On `--surface-2`, secondary text reaches 5.9:1. Use it for supporting information there, since muted text falls below 4.5:1. Show a 3px focus ring on `:focus-visible`.

## Xandrio mark

Use the [Cadence Ankh](public/icon-xandrio-ankh.svg) in amber on dark surfaces and graphite on light surfaces. Its three bars on each side run medium, tall, short from the crossbar outward. The repository uses the outlined Xandrio wordmark on [dark](docs/brand/xandrio-on-dark.svg) and [light](docs/brand/xandrio-on-light.svg) backgrounds. Keep the app name in system type inside the app.

Show the mark above sign-in and beside the operator acknowledgement, version information and return link on the legal page. In the library, use a single 32px mark in the desktop sidebar or beside the phone scope name. Give the scope name and audio controls priority when space is tight. Keep the player and book covers free of branding.

Home screen icons use amber on solid graphite. Leave corner rounding to the device. Keep all six bars at 32px and above. The 16px favicon uses the Ankh alone with a two-pixel stem. Run `node scripts/build-icons.mjs` to render the icons with Playwright Chromium, then `node scripts/build-calibre-plugin.mjs` to package the 192px icon for Calibre. Refresh the [asset inventory](docs/ASSET_PROVENANCE.md) and bump the offline shell after changing them.

## Typography

Use the system stack in `--font` throughout. The app loads no web font. The sizes below are the default Dynamic Type Large equivalents. The rem values in the token list use a 16px root. The app's `--type-unit` also accounts for a 17px iOS body root and respects the reader's text size.

- The large library title is 34px on a 41px line. Smaller titles step through 28px, 22px and 20px.
- Headlines and row titles use 17px semibold. Body copy uses 17px regular with about 22px leading. Callouts use 16px. Authors and status lines use 15px with 20px leading.
- Footnotes and captions share a 13px floor. Reserve them for short hints, column headings, navigation labels and skip numerals. Use tabular figures for every time, count and percentage.
- Use regular (400), semibold (600) and bold (700) weights. Navigation and tool labels also use medium (500).

## Layout

Use a 4px spacing rhythm and 16px phone gutters that clear the safe areas. The player uses 24px gutters. A 232px sidebar replaces the tab bar at 760px wide when the screen is at least 500px tall. Short landscape phones retain the phone controls. At 1200px the player can dock beside the library in a 400px pane.

Keep transport and its tools accessible as text grows. Let the cover absorb changes in available height. Preserve the minimum 44px target, with `--touch-min` set to 45px for standard controls.

## Elevation & Depth

Solid surfaces and dividers separate groups. Inset fields sit one tone below their group. The mini player and tab bar have a top border. Floating controls such as the mini player's coach hint use `--shadow`. Most rows and cards need no shadow. Honor reduced motion for transitions and press feedback.

## Shapes

Covers have 4px corners. Segments and quiet actions use 8px, standard controls 10px and grouped settings 14px. Bottom sheets round only their top corners at 24px. Transport buttons are circular. Use stroked SVGs for navigation and a filled Play glyph.

## Components

To build the Impeccable panel examples in a fresh checkout, run `node .impeccable/build-previews.mjs` with Playwright Chromium installed. Rerun it after editing these notes or the [preview definitions](.impeccable/build-previews.mjs). The generated `.impeccable/design.json` stays local because the panel checks file modification times.

### Controls and groups

- A primary button pairs a solid amber fill with a semibold label. Hover uses `--accent-strong`. A press scales it to 97%. Secondary actions use the surface color. Quiet settings actions use an outline that strengthens on hover.
- Settings cards have 16px side padding and a divider between rows. Use a labeled inset field, a visible border and the keyboard focus ring. Keep room for the chevron on selects.
- A selected source shows a check, bold text and an inverted fill. Use `aria-pressed` for source and format choices. A disabled source keeps a visible label and a dashed outline.
- Active sidebar links pair a bold label with an amber icon. On phones the active tab uses a bold label and the text-safe accent.

### Recorded audiobooks

- In **Settings → Book sources**, admins configure TorBox under **Recorded audiobooks**. **All sources** includes account downloads, AudioBookBay and an optional custom Stremio catalog. Give The Pirate Bay and Knaben separate manual-search switches. Name the destinations of each search and explain which checks run on book open. Never echo stored credentials.
- **Add books** starts with one search. For connected admins, put ready recordings first in the same row layout as ebooks. Label them **Audiobook** and show the narrator when known, format, size and source. Put **Ebook version** under an unambiguous title and author match with compatible language. Keep the ebook's own action. Explain that **Add** imports into the shared library and a catalog choice also goes to TorBox.
- Show the complete jacket, including square artwork. Prefer the recording's own cover. A verified book cover can fill a gap. Keep the headphones visible while the image loads and when no verified cover is available. Keep the file format in the metadata.
- Show a verified recording and enable **Add** while slower sources finish. Keep the search status below usable results. Preserve open ebook choices and focus as results arrive.
- When the opening is ready, **Play** in either the result row or import activity opens the regular player. The mini player and lock screen control the same recording. Use the chapter row to label the available audio while the book is being added. Keep **Cancel** and transfer details in import activity outside the player. Restore chapter navigation when the book is ready without changing the listener’s screen, position or pause state.
- Put a direct title and narrator match above related recordings, even when TorBox needs to download it. Keep series volumes together. For a multi-volume list, put ebook editions in a separate **Ebooks** section below all the recordings. Use **Related audiobooks** for other results. Say “No direct match” only after a successful search with related results and no direct match. If a matching narrated set comes only as a ZIP, explain the limitation once without an unusable row or retry action.
- Show the seeder estimate beside the source. Show ready editions immediately. Wait for enabled seeder checks before showing other editions. Under **Language and sources**, default **Minimum seeders** to **3+** when counts are enabled. **Any** and **Show all recordings** include lower and unknown counts without another search. Keep zero-seeder downloads hidden. Keep **Check AudioBookBay seeders** separate from **Verify index seeder counts**, which appears when Knaben or The Pirate Bay is enabled.
- Use **Add** for unsaved recordings and **Open** for saved ones. When TorBox needs to fetch a recording, **Add** opens a confirmation with **Cancel** and **Start download**. Show the cover, credits and source. Omit unknown file sizes and formats. The confirmation names the book and explains the download slot, uncertain completion and automatic library import.
- Put the transfer status under the book’s credits. **Pending** means TorBox has yet to report progress. After five minutes with no data and no source, remove that release from search. Move the download into the collapsed **Waiting for a source** section on **Add books**. Keep the title, **No complete source found**, the zero-byte explanation and **Cancel** there. Return it to import activity when it recovers. When data starts moving, show the percentage and speed if known. Keep the cover and open ebook choices in place during updates. Explain that cancellation stops the library import.
- In **Language and sources**, offer **All**, **Audiobooks** and **Ebooks** when recording search is available. Show ebook source controls only when ebooks are included. **All sources** selects the enabled sources for this search. Omit listings with no usable action. A failed check offers one **Search again** action without clearing successful ebook results. When an audiobook-only search has no matches, offer **Search ebooks** with the same query if an ebook source is available.
- Label a book from a series with its number and show the size of that book. Before adding a set from a catalog, name the chosen book and explain that TorBox saves the set while the shared library receives just that book.
- Offer an existing local edition first in the narrator picker. Put a strong match above generated voices as **Recommended audiobook**. A title alone can earn **Possible match**. Show partial failures next to results with a way to search again. Keep playback available while checking or importing.
- Label the recording **Audiobook** in the library and player. Show **Open** for a saved edition and **Open ebook** to return to the paired book. Each edition keeps its own place. A recording has a fixed narrator. Hide generation and voice selection controls for it. If the other edition is unavailable offline, say “Reconnect to open the other edition.”

### Patterns

- One time vocabulary. `public/js/util/time-left.mjs` is the only formatter. Time left = remaining 1x audio / effective speed, written "9h 12m left". Minutes are rounded first and then split ("12h 00m", never "11h 60m"); under a minute is "< 1m"; zero is "Finished".
- Speed is stated once per surface. The library sort line says "Time left at 1.25×". A row adds " at 1.0×" only when its own speed differs from that reference. The player says "9h 12m left in book"; its Speed tool shows the speed. Prepared lead time is "2h 10m ready ahead", also at the selected speed.
- Chapter numbering is shared by the player, chapter sheet, mini player, Recent, Continue, library rows, and preparation messages through `chapter-labels.mjs`. Trust authored chapter numbers only when they strictly increase; their highest number is the total. Otherwise count narrative chapters in reading order, preferring sections typed `chapter`. Front matter, back matter, contents, dividers, and empty sections retain their names and do not count. Continue and resumed rows use "Ch 4 of 50". When cached structure is unavailable, omit the number; raw section counts do not prove a chapter position. A bounded read-only summary progressively fills labels for unopened books and the structure key invalidates them after a rebuild.
- Library status words come from `library-status.mjs`. A row shows one primary state: device state, then narration, then listening context. The row's offline control is one 44px glyph: arrow (download), ring with percent (saving), check (on device), circular arrow (retry or failed).
- Truncation order for a status line: full "9h 12m left at 1.0× · Narration failed", then drop the speed suffix, then use the short state word ("Failed"). The state word never clips mid-word; the time clips first. Grid cells use short forms ("46% ready", "6h 02m · 1.0×") on two 13px lines.
- Sheets and modals use `registerSheet()` for focus trapping, `aria-hidden`, body state, and history-backed dismissal. Each sheet does one job. Focus goes to the sheet title on open.
- Toasts are for state changes and failures only. Dedupe by key (a repeat restarts the timer, no stacking). A toast is suppressed when an inline status area already shows the same key or error text (`registerInlineStatus`, `markInlineStatus`). Toasts dock above the tab bar and mini player; above an open sheet's top edge; over the tools row in the player. They never cover transport. Local confirmations ("Saved · 12:04") use `showInlineConfirmation` on the tool for about 2s, not a toast. Undo toasts last 5s; others 3s.
- Skeletons appear only for cold loads. Chapter transitions include five seconds of encoded silence for background and lock-screen playback.
- Download is one request, from the book menu, its row or the player's •••, and all three say and do the same. The server narrates from the listener's chapter to the end, then the start; each chapter is saved as soon as it is narrated; the book is called Downloaded only when every playable chapter is verified. One failed chapter never holds back the others.
- A partly saved book states what it is worth without a connection: "3h 10m offline · Preparing", "Rest of book offline", or "9/21 saved" when the current chapter is not. Before the first chapter: "Preparing · about 50 min". The ring means one thing, chapters saved on this device, and spins until there is one. The Downloaded scope lists partly saved books in these words; only complete ones count.
- Without a connection the library opens on, or after 2 s moves to, Downloaded; the chosen scope is kept and returns with the connection. With nothing saved it says "No downloaded books", not that loading failed. Settings › Offline deletes one download (with Undo) or all of them (asks first).
- Trouble is named with what to do: "Device is full" (how much to free, then Retry), "2 chapters failed" (Retry). Interrupted connections retry by themselves and say nothing. Cancel is the same everywhere and keeps the saved chapters; Remove download is offered for any saved part. Starting a download opens no sheet.
- Library narration readiness is stated only from narrator-aware activity or verified device evidence. A narrator-aware per-book summary endpoint is follow-up work; durations and import warm-up fields cannot prove readiness for the selected narrator.
- Prepared narrators wait by default. The user may choose an instant narrator instead; the choice is explicit and sits beside preparation status.
- Book Guides keep their existing constraints (nonfiction only; the admin tag lives in Settings › Study guides) and keep their own layout.

### Composition

- App shell (`shell.css`, `ui/shell.js`). Phone: tab bar Library / Add / Settings, hidden in the player. Desktop (at least 760px wide and 500px tall): a 232px sidebar with scope links and counts (My Shelf, Downloaded, Shared Library), Add books, Upload a file, Audio activity, Listening stats, Settings. `--shell-bottom` is the docked height; views and toasts clear it.
- Mini player: 64px on phones, 72px on desktop, with a 3px progress line. Phone shows play/pause and skip forward; skip back joins with the desktop layout. Tap opens the player. Press and hold (500ms, 10px slop) opens the Recent sheet. The coach hint teaches this once (two or more in-progress books, mini player shown, not in the player) and stays dismissed.
- Library, phone: large title is the scope menu (My Shelf, Downloaded, Shared Library, Listening stats). Under it: the search field, the Continue strip, then the sort line ("Last played · Time left at 1.25×"), then rows. Desktop uses the sidebar scope links and hides the strip; the table is the switcher. A segmented scope control is a fallback only when the sidebar is absent.
- Two searches, never mixed. "Search your library" finds books that are already here; "Add books" asks outside sources. Neither runs the other: typing or Enter in the library sends nothing to a source.
- Library search is always on the page: under the title on phones, in the header on desktop. It matches every word against title and author, ignoring case and accents. Matches in the chosen scope come first; other books the listener can open follow under "In Shared Library" (or "Not downloaded"), each with its own Save to My Shelf when it is not on the shelf. A book is listed once. Changing scope keeps the words; Clear or Escape removes them. `/` focuses the search field of the page shown.
- Under the matches, "Search online for “…”" is the only way across. It opens Add books with the words filled in and searches once. Offline the field says "Search downloaded books", covers downloads only, and the online action is absent.
- Continue strip: up to five in-progress books, 168 x 76px cards with a 44x66 cover, title, resume point "Ch 4 of 50 · 08:51", and a progress hairline. The timestamp drops when space is tight; the chapter label stays. One tap resumes. It is hidden while filtering and restored when filters clear.
- Rows: Compact is the default (72px, cover 44x66; 60px with a 34x51 cover on desktop). Title 17px semibold on one line with an ellipsis; author 15px with the resume chapter label beside it; one 15px status line; 44px offline control. Comfortable (Settings › Library › Shelf rows) is 96px with a two-line title clamp and a progress bar. Grid view uses four columns with a two-line title box. Open menus escape the list paint boundary.
- Desktop table columns: Book, Time left at speed, Narration, Offline.
- Player, top to bottom: header (close; title and author, one centred line each, which open About this book; •••); the cover; the narration line, only when it matters (next item); the chapter row (Previous, "Chapter 12 of 50" and title, Next), one tap to the Chapters sheet; the chapter timeline (amber elapsed) with elapsed, "9h 12m left in book" and remaining under it (plain text; Go to position in book lives in •••); transport (skip back, Play, skip forward); three tools.
- The narrator line normally appears when a visit begins in the first five minutes, when a substitute narrator is playing or when none is chosen. For a recording or a recommended recording it can also appear later. Preparation and failure messages take priority. Opening the line shows the picker or recording details. For prepared voices, show the ready time below the name. A seek across the five-minute boundary keeps the original choice of layout for that visit. When the line is hidden, the first row of ••• gives access to narration.
- The cover is the one flexible part of the player. Everything else has a fixed height, about 370px together, and the cover takes the rest at its real ratio, never cropped and never above 1.5 times its file height or 720px (480px in the docked pane). Do not give it a size per device. A book without an image gets a plain set cover: title over author.
- The player page is one solid colour, never a gradient or a blurred cover. `util/cover-ground.mjs` takes that colour from the cover: a strong one under white text and white controls in both schemes, brighter in light and deeper in dark, with body text at 7:1 and secondary text at 4.5:1. The unplayed part of the timeline is a white mix (`--track`) near 3:1 against the page; no single tone reaches 3:1 against both the page and the white fill. Do not use a pale page with black text in light: it turns every cover into the same few pastels. Chroma gives way to fit the screen, never hue: clipping turned burnt orange into red. Orange and yellow lead only when they clearly outweigh the cover's other colours. A grey cover, or none, keeps the neutral page with the amber accent. There is no setting for this.
- A deliberate jump always has a way back (`jumpFromHere` in `app.js`): Previous and Next, a chapter pick, a bookmark, a scrub of a minute or more. The toast "Moved from Chapter 4 · 12:04 · Go back" lasts 10s, and the spot stays in Places. Skips, automatic advance and Smart Rewind are not jumps. Previous takes back one Next within a minute, else restarts a chapter under way, else goes to the chapter before; buttons, keys, headphones and the lock screen agree.
- After the sleep timer stops a book, a card offers Resume here, Back 5 min and Back 15 min. Playing in any way dismisses it.
- A launch without an address returns to the player, paused, when the listener left from it; otherwise to the library. A finished or missing book opens the library.
- A phone on its side has two columns, all on screen without scrolling: the cover (over its narrator, when shown) on the left; the chapter row, timeline, transport and tools on the right.
- Type steps on the player: 17px semibold for the title, the chapter and the speed; 15px for everything else. Class rules set control sizes, never an id rule.
- Transport is three buttons with 32px gaps: Back 15 56px (44px glyph), Play/Pause 76px with the active page accent, Forward 15 56px. Previous and Next chapter (44px, 24px glyph, secondary colour) stand at the two ends of the chapter row, away from the thumb. In a container no wider than 300px the transport uses 48px skips, a 64px Play button and 20px gaps.
- Tools, unboxed, a glyph over a word: Speed (its value is the glyph), Sleep (amber with its countdown when armed), Bookmark (confirms inline). Each stands under a transport button. No tool switches books: Back and the Continue strip take the same two taps.
- ••• menu "This book": Narrator for this book, Preparation and If a chapter isn't ready (while preparing), Fix pronunciation, Go to position in book, Add to Up Next, Study guide (when tagged), Smart rewind for this book and Automatic cache for this book (Default / On / Off), About this book, Rebuild chapters and Start over when available.
- Preparation coverage counts actual numbered chapter entries (for authored chapters 2, 7 and 9, all ready is "3 of 3 chapters"). Authored gaps remain in position labels such as "Chapter 7 of 9".
- Preparing takes only the room the listener's situation needs. Thirty minutes or more ready ahead: nothing on the page (it returns below 25, so it does not flicker). Less than that: one line, "Preparing · 12m ready ahead" (or Paused, Not preparing, Narrator offline; "< 1m" in the last minute) over "Then waits for Ryan" or "Then Andrew takes over", which opens •••. Nothing ready to play: the card, with progress and chapter counts, Pause/Resume, the ready stretch, and the explicit choice (Wait for the narrator, or Use instant narrator), 44px controls that wrap. While a book prepares, ••• always has the count, Pause/Resume and "If a chapter isn't ready". Failed: a tinted card with a warning glyph and words ("Narration failed at chapter 13"), Retry and Use instant narrator; kept audio stays playable. Both sit between the narrator line and the chapter row and are inline status for toast suppression. The cover shrinks; transport does not move. On the shortest phones (640px and under) the card takes the cover's place, so Play stays on screen.
- Sheets: Speed has a large value, "9h 12m left in this book at this speed", a 0.05 stepper, presets 0.8 / 1.0 / 1.25 / 1.5 / 2.0, and "Applies to" This book / All books. Sleep lists durations and marks the chosen one with a check. Chapters, Bookmarks and Places share one sheet with a segmented control; Places lists up to 12 spots left by a jump, the sleep timer or an earlier session; the playing chapter says "Now playing". Recent lists the last five other books (title, "Ch 4 · 08:51 · 6h 02m left"), then the open one, marked in words, and ends with All books; a tap switches and resumes with no confirmation.
- Add books (tab "Add", plus glyph, `find.css`) offers "Title or author to add", Search, Language and sources, and Upload a file. Source chips are toggles with a check when on. Results show format, size, year when known, and source in words, with a 44px Add button. Loading, empty, failure, and needs-settings states use an icon, a plain sentence, and one action.
- A result says what the library already has before anything is imported. The same edition offers Open ("On My Shelf") or Save to My Shelf ("In Shared Library") in place of Add. Another edition of the book is a hint only, and Add stays. When the library has not loaded, results say nothing about it.
- An incomplete answer is never shown as a complete one. If a source fails beside results, a line names it and why, with Retry. If nothing matched and a source failed, the state is "Search incomplete"; if none answered, "Sources unavailable". "No results found" means every chosen source answered.
- Settings: a hub with one page per section (`#/settings/playback`, `#/settings/voice`, …). Sections: Listening, Library, Devices and integrations, Admin. Hub rows show the current value. Phones swap hub and page; 760px and wider show them side by side. Admin-only pages are omitted at render time. Pages use inset grouped cards with 56px rows. Voice creation is a disclosure, separate from choosing a narrator. Smart rewind and Automatic chapter cache live in Settings › Playback.
- Narrator cards use native selection buttons, with Preview and Save as separate controls. Model and Language stay visible, with presets US deep male, English voices, All voices. Start with US deep male and remember filters on this device. Gender, accent, and tone sit under More filters. The selected default stays visible outside filtered results. The US deep male preset also lists English male Nano voices in a separate, labelled group; upstream does not rate them, so keep them distinct and never hide them. Audio Activity lists paused and failed preparation jobs with narrator, ready time, and Pause/Resume.
- Up Next remains visible in the desktop library when the queue has books. It shows the queue order, Auto-continue, and move/remove controls (44px, naming their book). The docked player also has a compact Up Next list with one-tap playback; it starts below the full-height player and is reached by scrolling, so a queue never shrinks the cover.
- Desktop docking: at 1200px and wider the player is a 400px right pane beside the library table, which narrows; the sort line moves under the title. Toasts centre on the library column. At 760-1199px the player is one column beside the sidebar.
- Composition files: `shell.css`, `player.css`, `sheets.css`, `settings.css`, `find.css`, `library-composition.css`. All are versioned in the offline app shell.

## Do's and Don'ts

- **Do** keep touch targets at least 44px and meaningful text at least 13px at the default size.
- **Do** use words or a glyph alongside color to communicate state.
- **Do** keep engine code and state in `app.js`. Pass getters and actions to views. The shell navigates through hash links and owns no engine state.
- **Don't** use themed or skeuomorphic chrome, emoji icons or `backdrop-filter`.
- **Don't** introduce another time format, repeat speed on a screen or display “11h 60m”.
- **Don't** repeat a visible inline status in a toast.
- **Don't** move the transport when preparation state changes or switch a listener to a new edition without a tap.
