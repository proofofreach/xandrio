# Recorded audiobooks

An existing recording is a separate edition of a work. A listener should see it before picking a synthetic voice and be able to return to either edition at its own saved place.

## Discovery

1. An admin enables sources with unverified rights status and connects TorBox under Settings → Book sources. A searchable Stremio audiobook catalog extends discovery beyond the downloads in that account. Both credentials are write-only. Automatic checks on opening a book are a separate opt-in. A library refresh never sends the shelf to another service.
2. One Add books search takes a title or author to the selected ebook providers and configured recording sources independently. Put ready audiobooks first. Group a matching ebook beneath the recording only when the title and author identify one work with no known language conflict. The narrator picker checks the local library first. Recommend a ready match only with strong title and author evidence. Avoid samples, summaries, known language conflicts, sequels, collections and archives.
3. Follow the separation used by Tesio. The [Stremio protocol](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/protocol.md) supplies a catalog and stream hashes. [TorBox search](https://api-docs.torbox.app/operations/search_downloads) covers the connected account. [TorBox cache checks](https://api-docs.torbox.app/docs/torrents) confirm external availability and file lists. Search never adds anything to TorBox. Keep the API key, manifest URL, item identifiers, signed links and file paths on the server. Never pass the key to an add-on.
4. **Add** revalidates the selected files and uses a cache-only add for a ready catalog result. For an uncached release, **Add** opens a separate **Start download** confirmation. Where counts are enabled, show uncached releases with at least three reported seeders by default. **Any** includes lower and unknown counts. Resume accepted transfers by ID, verify the release and files, then import. Never import from a client URL or choose another release after a failure. Report partial searches and import failures without disrupting TTS.
5. **All sources** checks TorBox downloads plus AudioBookBay and an optional custom catalog. Deduplicate manifest URLs and hashes. Reserve time for the cache check even when some stream lookups stall. Distinguish a cache miss from an incomplete check. Verify author searches, partial failure, retry and format filtering with simulated providers in both browser engines.

## Listening

- Preserve the source ebook, narrator override, prepared audio and downloads. Keep positions, bookmarks, chapters, offline data and deletion independent by assigning the recording its own library ID. Link the two editions and label them in the library and player. Opening a suggestion always takes a tap.
- Return verified matches as each source finishes. Share identical work for the same admin and stop it when the last reader leaves. A repeat search can reuse a recent successful answer. Refresh and Add always check the provider.
- Fetch audio through the server's bounded HTTPS transport. Parallel ranges must agree on identity, length and boundaries. Sort numbered files naturally. Inspect media with ffprobe, preserve embedded chapters and retain the original MP3 or standard AAC packets. Publish only a complete, validated local recording. The existing player, range responses, continuous streaming and offline packages read that recording without asking a speech engine to speak placeholder text.
- Keep Readable's system type, grouped graphite or light surfaces, 4 px spacing scale and amber primary action. Use the existing narrator sheet, Add books view and import activity. Leave the transport stable during a search. Put provider failures and retry beside the choice.

## Acceptance checks

Run an isolated instance with deterministic TorBox and add-on responses, real audio fixtures and the real browser player. Cover disabled and member access, wrong or expired choices, policy changes, stale files, missing cache entries, partial failures, duplicate and cancelled imports, track order, M4B chapter boundaries, playback, switching, independent progress, offline use, deletion, restart and redaction. Check narrow phone and desktop layouts. No real account mutation is needed for this suite.
