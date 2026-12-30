# Search provider status

## Anna's Archive

Deprecated in December 2026. The server no longer registers the provider or
runs its LibGen, CLI, browser, cover or member download paths. Existing books
keep their provenance. Saved defaults drop the retired source while retaining
other selections. A download must name an active source.

Legacy keys remain inactive. An administrator can remove the local key with
`DELETE /api/annas/configure`. Remove any `ANNAS_SECRET_KEY` separately from
the server environment. Neither action revokes a key at the provider.

## Many Archives

Enable unverified sources and select **Many Archives** under **Add books →
Language and sources**. Tap **Add** to import an edition. The default search
switch in Settings is optional. Disable unverified sources to block imports too.

The `manyarchives` connector uses the site's undocumented `/find` books
endpoint and direct `/download/` links. It lists up to 20 supported editions
from the first response, excluding articles and the separate Gutenberg index.
Downloads must match the listed byte count and pass normal import validation.
A matching size alone cannot establish file identity. Scans may require OCR.
If the site refuses a request, use the site link and add a saved file.

## Ocean of PDF and WeLib

After an operator enables unverified sources, select either site in **Add
books → Language and sources**. To include it in future searches, turn on **Search by
default** in **Settings → Sources**. Removing that selection stops default
searches. Disabling unverified sources blocks server searches and downloads.
The API also requires an explicit source ID, `oceanofpdf` or `welib`.

Both connectors read public web pages on demand. Neither site provides a
supported integration contract here. Ocean of PDF lists EPUB and PDF versions.
WeLib lists one primary format per file. Use **Any Language** for listings
that omit the language. An import uses the selected site's own download link
or form and the normal book validation pipeline. WeLib downloads also have
to match the selected file's MD5.

Sites can require an interactive check or refuse the server request. Add books
keeps results from other sources and offers links that open the same search
in a new tab. A browser check applies only in that browser. To import a file
you have permission to use, save it there and choose **Upload a file** in
Add books.
Xandrio records this as a file upload. No reader session returns to the server.

Run `node scripts/verify-web-catalogs-e2e.js` to exercise the real app against
simulated catalog responses and a generated EPUB. The report and screenshots
are in `output/web-catalogs/`. Set `CATALOG_BROWSER=webkit` to test WebKit.

## Z-Library

Enable unverified sources only after reviewing the operator notice. Connect
the instance account in Settings → Sources. Xandrio identifies itself to the
EAPI and sends the saved session only to its issuing origin. The provider may
associate searches with that account. Other mirrors receive guest searches
and can require sign-in. A guest refusal directs the reader to Sources.

If the configured origin is unavailable, verify the provider and origin
independently before changing `ZLIBRARY_BASE_URL`. Restart the server and
reconnect. Xandrio will not transfer the previous session to a new origin.
The optional `BOOK_PROXY_URL` setting applies to Z-Library and Project Gutenberg.
The independent `AUDIBLE_COVER_PROXY_URL` setting enables Amazon cover
images and a final Audible catalog lookup in manual Add books searches.
Both the query and the image use that CONNECT proxy. Leave it unset to
skip both. A failed connection does not affect audio selection.

An authenticated account can still receive empty search pages during an
outage. After an empty signed-in search with no other matches from Z-Library,
Xandrio checks for `Dracula` without filters at the session origin. The
check has a 1.5-second limit. Concurrent searches share the check, and the
app reuses the health result for two minutes. A successful signed-in search
refreshes it immediately.

If the check also returns no books, the server tries Z-Library General Search
at the account origin. It sends the query in `GET /s/?q=…` and follows at most
two redirects within that origin's `/s/` path. It reads book cards from the
results section and applies the language and format filters. It discards
the page without running scripts or opening a browser. The request has a
2.5-second budget within the original search deadline.

If neither route supplies usable editions, Xandrio reports
`ZLIB_SEARCH_DEGRADED`. A verification page or failed web request pauses
General Search attempts for two minutes. A rate limit keeps its own status.
The next search still tries the API. When Internet Archive is available,
choose **Search Internet Archive** to retry there with the same language.
This action leaves saved defaults unchanged.

### Search timing

- One request starts immediately. If it stalls, a second mirror can start
  after 250 ms, or 900 ms for a recently successful mirror. The first valid
  nonempty result wins. A rate limit stops rotation.
- Each mirror has 2.5 seconds. The provider has eight seconds overall, subject
  to the server's shorter source deadline if configured. Cancelling the last
  reader stops outstanding work.
- Identical searches share a request. A bounded memory cache reuses nonempty
  results for two minutes. After a temporary failure, the app can show cached
  results up to 15 minutes old with the failure status. Changing the connected
  account clears this cache. There is no persistent query index.
- For a single source, readers can choose editions before Open Library
  metadata and covers arrive. Z-Library-only searches allow 600 ms for
  metadata.
- For several sources, the client requests NDJSON with
  `X-Search-Progress: sources`. The first usable provider supplies a partial
  list. The final list includes all responding providers and uses the same
  four-second grouping budget and ranking as a JSON search. Open edition
  lists and keyboard focus follow the source and edition through the merge.

### From Add to the first chapter

The server validates the file, extracts the chapters, checks work identity
and rules out duplicates before it reports success. If the file supplies a
reliable title and author that match the selection, the server can fill in
missing descriptions, subjects, publisher and year after saving the book.
These lookups are optional and can be skipped when all metadata slots are
busy. Ambiguous metadata still goes through the full checks during import.

The library and player request covers on demand. A cover lookup uses a
temporary file and takes the book lock only to publish the result. A
concurrent deletion or replacement invalidates the pending cover. Every
EPUB import tries its embedded artwork before any search or catalog cover.
Open Library work records can group editions in different languages.
For an existing automatic cover, the next view checks the EPUB once in the
background. Only a usable, display-quality image replaces the cached copy.
The check leaves manual and Calibre artwork alone and makes no network calls.

### Verification

Run `node scripts/verify-edition-covers-e2e.js` to check EPUB 2 and EPUB 3
cover selection and repair through the library API. The report is in
`output/edition-covers/report.json`.

Run `npm run verify:search-zlibrary`. The check sends real HTTP requests to
the app with local provider fixtures. It writes timings, request counts,
cancellation evidence and assertions to `output/search-performance/verified.json`.
These measurements cover the application path. Live latency and availability
depend on the operator's network, account and selected providers.

Run `npm run verify:search-to-read` to measure first results, final ranking,
import completion, readable chapter text and playback metadata over HTTP.
It uses a synthetic EPUB and simulated remote services. It also verifies
that a delayed cover cannot block book deletion or restore discarded data.
The report is in `output/search-performance/search-to-read-after.json`.
Playback metadata timing excludes speech synthesis and device startup.

## Internet Archive

For plain searches, Xandrio asks Internet Archive for up to 160 title and
creator records. It asks Open Library for a likely author in parallel, with
a 1.5-second deadline. A matching title and author help rank editions. Other
authors remain eligible. If the likely author is missing from a full page,
Xandrio can make one narrower title and creator request. A title search with
no candidates falls back to keywords. Explicit Archive queries keep their
original syntax.

The app checks files for up to 12 candidates by default. After confirming a
matching title, author and usable file in the requested language, it allows
500 ms for remaining file checks. Late alternatives may be absent. The app
keeps no local catalog.

Run `npm run verify:search-archive` to exercise the production search route
with simulated provider responses. The results go to
`output/search-performance/archive-targeting.json`.
