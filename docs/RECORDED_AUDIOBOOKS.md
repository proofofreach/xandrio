# Recorded audiobooks

Use **My TorBox downloads** to find recordings already in your TorBox account. For a wider search, select **TorBox and AudioBookBay** or supply a trusted Stremio audiobook add-on. The add-on finds releases. TorBox checks which ones it can deliver from cache. You do not need to run the Stremio app.

## Connect as an admin

1. Open **Settings → Book sources**. Review the operator notice and enable **Sources with unverified rights status** only if appropriate for your instance. That switch also permits other unverified providers.
2. Expand **Recorded audiobooks → TorBox**. Enter your TorBox API key. The default search scope is your own downloads.
3. Optionally choose **TorBox and AudioBookBay** for the independent community add-on, or **TorBox and a Stremio add-on** for a custom manifest. Use a public domain on HTTPS port 443 with a direct path ending in `/manifest.json`. A `stremio://` link also works. Xandrio rejects IP addresses, private DNS results and redirects. Keep the TorBox key out of the URL.
4. Choose whether to **Check when I open a book**. This instance-wide setting is off by default. When on, opening an ebook as an admin can send its title to the selected sources. Xandrio checks the local library first. It never searches the whole shelf in the background.
5. Select **Connect TorBox**. Xandrio verifies the account and any selected manifest. To change just one setting, leave stored credentials blank and select **Save changes**.

Search and import require an admin. Everyone with library access can play an imported recording. Only add audio you have permission to store and share with those listeners. A cache hit says nothing about rights.

## Listen

- **Starting from an ebook** — Open the narrator picker in the player. Choose **Find a recorded audiobook** if the automatic check is off. A matching recording appears above the generated voices. **Add** imports a copy. **Open** switches editions. You can keep listening to the generated voice during the import.
- **Starting from a title or author** — Open **Add books → Audiobooks**, search, then choose **Add**. An ebook is optional. A standalone recording can pair with a single clear match in the library.
- **Switching back** — Tap the narrator in a recording and choose **Open ebook**. The library actions menu also offers the other edition. Each edition keeps its own chapters, bookmarks, position and offline download. No time estimate is used to move your place between different readings.

Xandrio recommends strong title and author matches with no known language conflict. A title-only result can appear as **Possible match**. Incomplete or misleading metadata can hide a recording or identify it incorrectly. The app cannot verify the speaker or whether every word is present. Check the release before adding it. If no recording is available, the ebook and its chosen TTS voice continue to work.

## How imports work

[Account search](https://api-docs.torbox.app/operations/search_downloads) covers ready TorBox torrents, Usenet items and web downloads. An optional [Stremio add-on](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/protocol.md) must expose a searchable `audiobook` catalog and [streams](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/responses/stream.md) with torrent `infoHash` values. Movie-only add-ons and direct playback URLs do not work. Xandrio checks the hashes and file lists through the [TorBox API](https://api-docs.torbox.app/docs/torrents). Searches never add items to your account.

**Add** rechecks the selected files. For catalog results it asks TorBox to add the torrent only if still cached, with seeding disabled. An existing account download is reused. TorBox plan limits and transfer usage can apply. Cancelling stops the local import. It does not remove a download already added to TorBox. If availability or the file list changed, search again.

The server needs `ffprobe` and `ffmpeg` with the MP3 encoder. It accepts unprotected MP3, M4A and M4B audio, preserves embedded chapter starts, and sorts numbered tracks in natural order. Long files without chapter markers are split for seeking. AAC and ALAC audio are converted to MP3. Ambiguous sets, archives, unsupported formats and releases labeled as samples, abridgments or synthetic readings are filtered out. Limits are 512 tracks or chapters, 60 hours, and 2 GiB each for input and stored audio. Leave enough space for the source file and processed audio during import.

## Storage and removal

The key and optional manifest URL are stored in plaintext in `DATA_DIR/audiobooks.json` with owner-only permissions. The settings API never returns them. Protect the data directory and its backups. The server stores playable chapter files and metadata in `CACHE_DIR/recording-<id>.recording/`. Include these directories when backing up the library. They are original library content and are excluded from generated narration eviction.

Turn off automatic checks to search manually, select **My TorBox downloads** to drop the catalog, or choose **Disconnect** to remove the local connection. Disabling unverified sources blocks both lookups and imports while retaining the saved connection. Existing recordings stay playable without a provider. Delete either edition from the library independently. See [Privacy and data flow](PRIVACY.md) for outbound data.

## Verify locally

`npm run verify:recordings` runs an isolated Xandrio instance with simulated provider responses, real FFmpeg media processing and Chromium playback. It stops the server and reloads the player to verify that the recording and artwork work offline. Use `RECORDINGS_BROWSER=webkit npm run verify:recordings` for WebKit. Install the corresponding Playwright browser first. No TorBox key is required.
