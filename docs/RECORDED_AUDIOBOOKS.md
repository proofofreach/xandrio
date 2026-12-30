# Recorded audiobooks

Search **Add books** once for a title or author. With TorBox connected, admins see direct matches first. Among those matches, ready recordings come before those TorBox needs to download. Search by series name to see the available volumes, even when the first book shares that name. Add a title or volume number to bring the matching book to the top. You can use forms such as *Book 5*, *fifth book* and *Volume V*. Other books from the same set appear under **Related audiobooks**. A full title can narrow a set to that book. When only related audiobooks turn up, Xandrio says **No direct match**. A matching ebook normally appears under **Ebook version**. For a series, the **Ebooks** section follows the whole run of recordings. Open **Language and sources** to narrow the format or tap **All sources** to include every enabled ebook source and your configured audiobook sources for this search.

TorBox searches downloads in your account and checks which catalog results it can deliver from cache. AudioBookBay is the built-in catalog and uses the Stremio add-on protocol. You do not need to run the Stremio app. A different add-on may have a different collection. Supplying the same AudioBookBay manifest a second time does not expand the search.

To find a particular reading, type the title or series and the narrator’s full name in either order. Xandrio checks explicit narrator credits in the listing and in matching audio filenames or folders. A different book read by the same person appears under **Related audiobooks**. Credits come from metadata and can be wrong.

For wider coverage, **Include The Pirate Bay** and **Include Knaben** are separate options under **All sources**. They start off. Each enabled index receives manual searches, including **Find a recorded audiobook**. Automatic checks when you open a book skip both. API Bay searches The Pirate Bay’s audiobook category. [Knaben](https://knaben.org/api/v1/) indexes several sources, including The Pirate Bay. When both find the same release, Xandrio checks its files once through TorBox. You can use each index’s reported seeder counts or opt into a live check.

Search shows the recording’s own jacket first. Xandrio requests the first four covers right away and fetches the rest as you scroll. If the catalog has no usable artwork, Xandrio looks for a matching book jacket or uses the paired ebook’s cover. The headphones stay visible while the image loads and whenever a match is missing or ambiguous.

Recordings by the same author can share one Open Library lookup for up to 90 seconds. Xandrio checks titles, credits, edition details and volume numbers. It can recognize initials, reader credits and titles written in either order in an unlabeled filename. Separate releases can share a jacket. Each keeps its own **Add** action.

During a manual **Add books** search, an index can put the author inside a title while an AudioBookBay listing omits the credit. If other results confirm the writer and the image proxy is configured, Xandrio can check that listing when the index result needs a cover. The listing must confirm the full title, author and same image. The image still comes through the proxy. This check leaves the recording choices and files unchanged.

If an Open Library preview looks like a plain binding or a title page, Xandrio can try one other jacket for the same work. It keeps the first image if the second one fails or looks equally sparse. During a manual search, a broken Barnes & Noble image link can also provide an ISBN. Xandrio checks the edition title and the author or editor in Open Library before asking Google Books for that ISBN’s jacket.

When a listing puts the series first, Xandrio checks the book title, series and number against the same edition. If a listing credits two writers and uses only a subtitle, another recording in the search must confirm the full title and Open Library must credit one of those writers.

If a long, single-word title differs by one vowel, Xandrio can use the spelling from another recording credited to the same author. Open Library must confirm that spelling, and an exact edition takes priority. This affects only the cover. The catalog title and the recording you choose stay the same.

For a translation without local artwork, Xandrio can follow an edition’s original title or ask Wikidata for translations and series order using a public Open Library author ID. It compares titles on the server. A confirmed match can use the original book’s jacket. These checks never select audio files, start transfers or add a recording to the library.

An operator can set `AUDIBLE_COVER_PROXY_URL` to a trusted HTTP or HTTPS CONNECT proxy for manual **Add books** searches. If a listing supplies an Amazon jacket, Xandrio requests a search-sized copy through the proxy using only a recognized public image ID. It ignores generic provider icons.

When the other sources miss, Xandrio checks the listing’s title and credited author against Audible. Both the catalog request and the image use the proxy. If the proxy is missing or unavailable, Xandrio skips those requests. Opening an ebook and importing a recording never start an Audible lookup.

Selecting a recording requests the larger artwork for the library and offline player. If it takes too long, Xandrio can save the thumbnail instead.

## Connect as an admin

1. Open **Settings → Book sources**. Review the operator notice and enable **Sources with unverified rights status** only if appropriate for your instance. That switch also permits other unverified providers.
2. Expand **Recorded audiobooks → TorBox**. Enter your TorBox API key. **All sources** checks account downloads and the community AudioBookBay add-on. Turn on **Include a custom catalog** to add one more. To exclude AudioBookBay, choose **My TorBox downloads only** or **My downloads and a custom catalog**. Existing connections keep their current sources.
3. For a custom catalog, enter a trusted add-on's manifest URL. Use a public domain on HTTPS port 443 with a direct path ending in `/manifest.json`. A `stremio://` link also works. Xandrio rejects IP addresses, private DNS results and redirects. Keep the TorBox key out of the URL.
4. With **All sources** selected, you can enable **Check AudioBookBay seeders**. If you enable Knaben or The Pirate Bay, you can also choose **Verify index seeder counts**. Each switch is off by default. During manual searches, each enabled check shares public release IDs from the selected sources and the server’s IP with three [public trackers](PRIVACY.md#outbound-services).
5. Choose whether to **Check when I open a book**. This instance-wide setting is off by default. When on, opening an ebook as an admin can send its title to TorBox and selected Stremio catalogs. Xandrio checks the local library first. It never searches the whole shelf in the background.
6. Select **Connect TorBox**. Xandrio verifies the account and any selected manifest. To change just one setting, leave stored credentials blank and select **Save changes**.

Search and import require an admin. Everyone with library access can play an imported recording. Only add audio you have permission to store and share with those listeners. A cache hit says nothing about rights.

## Listen

- **Starting from an ebook** — Open the narrator picker in the player. Choose **Find a recorded audiobook** if the automatic check is off. A matching recording appears above the generated voices. **Add** imports a copy. **Open** switches editions. You can keep listening to the generated voice during the import.
- **Starting from a title or author** — Open **Add books**, search, then choose **Add** on a recording. An ebook is optional. A standalone recording can pair with a single clear match in the library. Typing in the library searches locally. Choosing **Search online** there runs the same combined search as **Add books**.
- **Switching back** — Tap the narrator in a recording and choose **Open ebook**. The library actions menu also offers the other edition. Each edition keeps its own chapters, bookmarks, position and offline download. No time estimate is used to move your place between different readings.

Xandrio recommends strong title and author matches with no known language conflict. A title-only result can appear as **Possible match**. Incomplete or misleading metadata can hide a recording or identify it incorrectly. The app cannot verify the speaker or whether every word is present. Check the release before adding it. If no recording is available, the ebook and its chosen TTS voice continue to work.

**Search never starts a download.** A matching recording already in the library can show **Open** as soon as you submit. You can choose **Add** while the other sources keep searching. If TorBox needs to download the recording, Xandrio asks you to confirm first.

For up to 90 seconds, submitting the same search or narrowing it to a title can bring back checked matches immediately, even if another source was slow. When a search found no ready copies, Xandrio rechecks TorBox using the same listings in case one is ready now. **Search again** checks the sources afresh.

## Listen during import

After you choose **Add** and confirm any required download, tap **Play** beside the recording or in the import card. The regular player opens while the rest of the book downloads. You can change speed, skip or scrub within the available audio and set a timed stop. **Pause** leaves the import running. Collapse the player to use the mini player or see transfer details.

Keep the tab open to carry your place and any queued bookmarks into the saved book. When the import finishes, chapter controls become available. The player continues at your place without changing screens. If you paused, Xandrio saves that place and waits for you to resume.

Only the admin who started the import can hear it early. TorBox has to finish fetching any uncached recording first. Xandrio reuses the same transfer to check the opening, copies the audio without re-encoding it and checks each subsequent part before playing it. Other listeners get access after the full import succeeds. Cancellation or a failed import stops early playback.

If the first file needs a different codec, its index is unavailable or the connection falls behind, you may need to wait for more data or for **Open**. The server gets audio only from TorBox delivery links. The browser receives local audio without the provider URL or key.

## Choose a recording

Ready recordings appear first among direct matches. They need no seeders. For other books, a seeder is someone reporting a complete copy. The Pirate Bay and Knaben can supply counts with their listings. These estimates may be out of date and can differ between indexes. Among equally relevant downloads, books with more reported seeders appear first.

- Xandrio hides recordings with zero reported seeders unless they’re already available. **Seeders unknown** means no usable count came back. A positive count cannot guarantee that TorBox will connect.
- With seeder estimates enabled, **Add books → Language and sources → Minimum seeders** starts at **3+**. Choose **Any** or **Show all recordings** to include lower and unknown counts without another search. Neither option brings back a download with zero seeders. **Use defaults** restores **3+**. Without an enabled source of estimates the filter stays off.

When you enable a live check, Xandrio asks for aggregate counts using [UDP tracker scrapes](https://www.bittorrent.org/beps/bep_0015.html). It uses the highest valid tracker count for each release because one person can appear on several trackers. This replaces an older index count, even when the new count is zero. If the trackers do not answer, Xandrio can still use the index count. Ready books appear while Xandrio checks other listings. The server never announces itself, asks for peer addresses or downloads audio from peers. Automatic checks on book open skip this lookup.

## Add a recording

1. Choose **Add** beside one book. If **Start download** appears, check the title and author before confirming. The [TorBox download](https://api-docs.torbox.app/operations/create_torrent) can use a download slot. If nobody is sharing the recording, it may never finish.
2. Keep reading or close the app. **Waiting for someone to share** means TorBox has found no complete source yet. If the download is at least five minutes old and TorBox reports no source and zero bytes, Xandrio hides that release in search. In **Add books**, expand **Waiting for a source** to check the original download or cancel the import. Xandrio keeps checking even if TorBox marks the empty transfer inactive. Other editions remain available. When the download starts, it returns to import activity with a percentage and the speed when available. Xandrio checks the finished release, title and audio files before adding it to the shared library. Choose **Open** when it’s ready.
3. **Cancel** stops the library import. Manage or remove the remote download in TorBox. Xandrio checks for up to seven days and can track up to twelve pending downloads at a time. Search again if a download finishes later.

## When a recording is missing

- A seeder count belongs to one release. Even a popular release can contain a ZIP archive. Xandrio cannot play ZIP files. For a numbered M4B set, it checks all volume numbers and titles before offering individual books. The volume number can appear before or after the title.
- Each optional public index gets one audiobook search per lookup. Xandrio checks up to 20 distinct release IDs from each. After a refusal or rate limit it pauses requests to that index for at least two minutes. Other sources keep working.
- A single identifiable release can offer **Add** with a download confirmation even if the TorBox cache check fails. Xandrio skips releases with no known active sources when the counts are zero, ambiguous releases, unverified sets and incompatible files. The size and format may only become known after TorBox finishes.
- If an availability check fails, **Search again** rechecks recordings and leaves your ebook results in place. After an audiobook-only search with no matches, **Search ebooks** uses the same words and language with your selected ebook sources.
- The list shows up to 60 ready recordings and tells you when more matched. Xandrio ranks the listings before checking up to ten titles and fifty distinct hashes per catalog. It can also check up to twelve account downloads that lack file details. Ready downloads with file details need no extra check. For a full nine-result author page on AudioBookBay, Xandrio also checks the next page within those limits. Searching by a particular title can uncover a release omitted from a broad author search.
- Some sources list only a series or a subtitle. Xandrio can try up to four shorter or related searches per selected source, using parts of your query and, for a series, the word *series*. These searches share the same limits and can use up to two of the detail checks. A set found this way must contain a match for your search.

## How imports work

[Account search](https://api-docs.torbox.app/operations/search_downloads) covers ready TorBox torrents, Usenet items and web downloads. An optional [Stremio add-on](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/protocol.md) must expose a searchable `audiobook` catalog and [streams](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/responses/stream.md) with torrent `infoHash` values. Movie-only add-ons and direct playback URLs do not work. Xandrio checks the hashes and file lists through the [TorBox API](https://api-docs.torbox.app/docs/torrents). Searches never add items to your account.

Xandrio can send TorBox up to 16 public tracker addresses for the selected release. After confirmation, Xandrio checks the add-on’s tracker hints and may read the matching AudioBookBay listing. It uses tracker addresses from that page only when the release hash matches. A missing or slow listing does not block the download. TorBox contacts the trackers. They help locate people sharing the recording and cannot guarantee a download.

For a new, active transfer with no peers, seeds or downloaded bytes after 90 seconds, Xandrio may ask TorBox to [look for peers again](https://api-docs.torbox.app/operations/control_torrent) once. It records this attempt before sending it, including across restarts. It never resubmits the download automatically. A moving transfer normally gets a status check at least every eight seconds, and about every two seconds near completion. Idle transfers back off to conserve API calls. Heavy concurrent use and [provider limits](https://api-docs.torbox.app/docs/rate-limits) can slow polling.

**Add** rechecks the selected files. For a ready catalog result, it asks TorBox to add the torrent only if still cached, with seeding disabled. An existing account download is reused. TorBox plan limits and transfer usage can apply. Cancelling stops the local import. It does not remove a download already added to TorBox. If availability or the file list changed, search again.

Xandrio verifies the release ID, title, author and playable files before importing a completed download. It can recognize an illustrated edition when the one audio filename confirms the longer title and the author matches. If the release is an archive, has no playable book or fails the edition check, Xandrio explains why and hides that download for up to 15 minutes. Other releases and verified ready copies stay available.

Xandrio can fetch up to four small tracks at once. For files of at least 16 MiB, it can download up to [16 parts in parallel](https://support.torbox.app/en/articles/15030073-why-are-zip-files-slow-downloading-to-my-computer). For a first M4B or M4A track of at least 2 MiB, Xandrio can fetch the sample index alongside the opening audio, even when the index is at the end. The same bytes go into the saved book. Parallel transfers require a matching strong ETag on every part. A server without that support gets a single download. Xandrio also falls back to one connection after a short [rate limit](https://support.torbox.app/en/articles/15315517-why-are-my-download-links-not-working). A changed file or incomplete part stops the import.

The server needs `ffprobe` and `ffmpeg` with the MP3 encoder. It accepts unprotected MP3, M4A and M4B files. Xandrio keeps MP3 and ordinary mono or stereo AAC-LC audio intact. It checks the AAC audio and puts the original packets into seekable M4A chapters. ALAC and other supported AAC profiles use an MP3 compatibility copy. Continuous streaming and compact offline downloads have their own encoding steps. Embedded chapter starts and natural track order are preserved. Long files without chapter markers are split for seeking.

Some complete series have a named author and a separate, numbered M4B for each book. Xandrio checks that the volume numbers form a complete sequence and groups explicitly numbered parts of the same book. Publication years alone cannot establish reading order. Matching EPUB companions and cover images stay out of the audio import. For a catalog set, confirm **Add book** to save the set to TorBox. Xandrio transfers only the selected book to the shared library. A set already in your TorBox account needs no second addition.

Ambiguous sets, archives, unsupported formats and releases labeled as samples, abridgments or synthetic readings are filtered out. Per-book limits are 512 tracks or chapters, 60 hours, and 2 GiB each for input and stored audio. Leave enough space for the source files and processed audio during import.

## Storage and removal

Xandrio saves accepted downloads in the owner-only `DATA_DIR/audiobook-requests.json` while the import is pending. After a restart it checks the same TorBox transfer without submitting it again. If TorBox’s reply is lost, Xandrio looks for the exact release in your recent TorBox downloads once. Check TorBox before retrying if Xandrio cannot confirm the download. Changing the TorBox connection or disabling unverified sources stops pending imports. These actions leave existing TorBox downloads in place.

The key and selected manifest URLs are stored in plaintext in `DATA_DIR/audiobooks.json` with owner-only permissions. The settings API never returns them. Protect the data directory and its backups. The server stores playable chapter files and metadata in `CACHE_DIR/recording-<id>.recording/`. Include these directories when backing up the library. They are original library content and are excluded from generated narration eviction.

Turn off automatic checks to search manually, select **My TorBox downloads only** to drop the catalogs, or choose **Disconnect** to remove the local connection. Disabling unverified sources blocks both lookups and imports while retaining the saved connection. Existing recordings stay playable without a provider. Delete either edition from the library independently. See [Privacy and data flow](PRIVACY.md) for outbound data.

## Verify locally

Run `RECORDINGS_RTT_MS=80 npm run benchmark:recordings:results` to measure five runs in a phone viewport. Add `RECORDINGS_BROWSER=webkit` for WebKit. The benchmark uses a local speech sample for a saved recording and simulated sources for new searches, repeats, an author-to-title search and a series-to-volume search. It measures milliseconds from Enter to the first visible enabled action, loaded cover (when available) and end of the search. The optional delay applies only to the submitted search request. No live accounts or downloads are involved.

`npm run benchmark:recordings:play` measures the time from clicking **Add** to the browser's first unmuted `playing` event. It clicks **Play** as soon as it appears and checks that audio time advances. It also measures when the book joins the library and verifies the position after the player takes over. The samples use local speech to make a one-hour chaptered M4B with a trailing index, twelve five-minute MP3s and a single MP3 of about three hours. The simulated TorBox files are ready when the run starts. Each connection delivers up to 2 MiB/s. The measurement excludes any wait for TorBox to acquire a recording.

Use `RECORDINGS_BROWSER=webkit` to test WebKit, `RECORDING_CASE=m4b`, `parts` or `mp3` for one sample and `RECORDING_RUNS=5` to change the number of runs per sample. For a larger test, run `RECORDING_CASE=large npm run benchmark:recordings:play` with at least 3 GiB free. It builds a 128 kbps MP3 of about 810 MiB and checks all 30 chapters. `npm run verify:recordings:play` holds the rest of the transfer back to check listening, cancellation, access control, pause and automatic handoff.

`npm run verify:recordings` runs an isolated Xandrio instance with simulated provider responses, real FFmpeg media processing and Chromium playback. It stops the server and reloads the player to verify that the recording and artwork work offline. Use `RECORDINGS_BROWSER=webkit npm run verify:recordings` for WebKit. Install the corresponding Playwright browser first. No TorBox key is required.

`RECORDINGS_WAIT_FOR_STALL=1 npm run verify:recordings` adds a five-minute wait. It checks that a stalled request disappears from search while its details and cancel control remain available under **Waiting for a source**, then verifies recovery of the same transfer.

`npm run benchmark:recordings` measures three runs of first result, first cover and completion for a fresh search, a repeat and a search with one 4.8-second detail delay. It also measures Add through the first playback bytes of a one-hour, twelve-chapter M4B. The benchmark uses real app routes and media tools with simulated sources and a 2 MiB/s limit per connection. Times are in milliseconds. A shared bandwidth limit, a server without range support or a slower provider can change the results.

`node scripts/verify-recorded-audiobooks-e2e.js --benchmark-request` simulates a confirmed request with a 145-second provider wait. It measures how long Xandrio takes to start retrieval and serve the first playable bytes after the provider finishes. It also counts provider checks and verifies that the app submitted the request once.
