# Search provider status

## Anna's Archive

Deprecated in December 2026. The server no longer registers the provider or
runs its LibGen, CLI, browser, cover or member download paths. Existing books
keep their provenance. Saved defaults drop the retired source while retaining
other selections. A download must name an active source.

Legacy keys remain inactive. An administrator can remove the local key with
`DELETE /api/annas/configure`. Remove any `ANNAS_SECRET_KEY` separately from
the server environment. Neither action revokes a key at the provider.

## Z-Library

Enable unverified sources only after reviewing the operator notice. Connect
the instance account in Settings → Sources. Xandrio identifies itself to the
EAPI and sends the saved session only to its issuing origin. The provider may
associate searches with that account. Other mirrors receive guest searches
and can require sign-in. A guest refusal directs the reader to Sources.

If the configured origin is unavailable, verify the provider and origin
independently before changing `ZLIBRARY_BASE_URL`. Restart the server and
reconnect. Xandrio will not transfer the previous session to a new origin.
The optional `BOOK_PROXY_URL` setting applies to Z-Library and Gutendex.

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
- When one source provides matches, the browser shows editions before
  Open Library metadata and covers arrive. Z-Library-only searches allow
  600 ms for metadata. Multi-source searches retain the four-second grouping
  budget. Other selected providers can still affect total latency.

### Verification

Run `npm run verify:search-zlibrary`. The check sends real HTTP requests to
the app with local provider fixtures. It writes timings, request counts,
cancellation evidence and assertions to `output/search-performance/verified.json`.
These measurements cover the application path. Live latency and availability
depend on the operator's network, account and selected providers.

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
