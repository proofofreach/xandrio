<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/xandrio-on-dark.svg">
    <img src="docs/brand/xandrio-on-light.svg" width="248" alt="Xandrio">
  </picture>
</h1>

Xandrio is a self-hosted personal reading server. You run it on your hardware and control its library, providers, credentials, generated narration, and playback cache. It is not a hosted content, catalog, account, or TTS service.

It imports EPUB, MOBI, AZW, AZW3, PRC, and PDF files; searches supported sources; and provides mobile-friendly, offline-capable audiobook playback. Narration can use Microsoft Edge, local Kokoro, or local Chatterbox.

Prefer an existing recording? [Connect TorBox](docs/RECORDED_AUDIOBOOKS.md) in **Settings → Book sources**, then search **Add books** by title or author. Direct matches appear first. For a series, related recordings stay together above the ebooks. In the player, a matching recording appears above generated voices. Each edition keeps its own listening position and bookmarks.

Existing Calibre users can install the Xandrio desktop plugin from **Settings → Calibre**, pair it with a one-time code, then send selected books or their full library with metadata and cover art. See [docs/CALIBRE.md](docs/CALIBRE.md).

> **Operator notice:** Before importing or narrating content, confirm that your use is permitted by applicable law and provider agreements. Provider metadata may be incomplete or wrong. Generated audio is for private playback unless you have broader rights. See [LEGAL-NOTICE.md](LEGAL-NOTICE.md) and the [connector policy](docs/CONNECTOR_POLICY.md).

## Start here

Choose an installation mode in [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md): native Node.js, Docker/Docker Compose, or a private remote path such as Tailscale. The short native path is:

```bash
git clone https://github.com/ProofOfReach/alexandrio.git xandrio
cd xandrio
npm ci
npx playwright install chromium
cp .env.template .env
npm start
```

Open `http://127.0.0.1:8181` and complete the first-run acknowledgement. Use a private network path; do not expose a library server to the public internet without authentication and TLS.

For Docker Compose, copy `.env.template` to `.env`, set `XANDRIO_TOKEN`, then run `docker compose up -d --build`.

### Requirements

- Node.js 24 LTS and npm 11
- ffmpeg, unzip, and Poppler utilities
- OCRmyPDF and Tesseract only when OCR is enabled for scanned PDFs
- A local Python/model host only when using Kokoro or Chatterbox

## Providers and rights status

The UI labels provider results so an operator can distinguish an upload, a source with reported rights metadata, a source with unverified rights status, and an operator-configured catalog. Those labels are not legal conclusions.

| Source | Status | Configuration |
| --- | --- | --- |
| Upload | Operator-supplied | No provider connection |
| Standard Ebooks | Rights metadata available | Built-in source when reachable |
| Project Gutenberg | Rights metadata available | Built-in source when enabled |
| Internet Archive | Rights status unverified | Built-in source |
| Many Archives | Rights status unverified | Select in Add books → Language and sources. Tap Add on a book to import it. Scanned PDFs may need OCR. |
| Ocean of PDF, WeLib | Rights status unverified | Select in Add books → Language and sources. If the site requires verification, open the search there and add a saved file. |
| Anna's Archive | Deprecated | Existing imports remain available. Search and new imports are disabled. |
| Z-Library | Rights status unverified | Connect in Settings → Sources. Some mirrors require sign-in for search. |
| TorBox and optional Stremio audiobook catalogs | Rights status unverified | Admins can [connect TorBox](docs/RECORDED_AUDIOBOOKS.md) to search account downloads, AudioBookBay and a custom catalog together. |
| OPDS | Operator-configured catalog | Configure the catalog and its credentials if needed |

Providers are independent services. Their terms, availability, accounts, rate limits, and rights status can change. Sources with unverified rights status are disabled on a new instance until the operator separately enables them. A provider can be left unconfigured or excluded without disabling upload or any other provider.

Xandrio does not include ebook DRM-removal functionality and rejects known DRM-protected Kindle imports. It does not provide project accounts, shared credentials, provider proxies, or content mirrors.

## Narration and voice references

Edge uses an unofficial consumer-endpoint integration. It sends narration text and selected voice settings to Microsoft and may break without notice. Kokoro and Chatterbox send narration to the local host configured by the operator; they do not require Microsoft. An official Azure Speech integration would be a separate, opt-in cloud option if added; it does not replace Edge.

Chatterbox can use an operator-supplied voice reference. Use one only with authority and required consent. Xandrio stores the reference and generated playback audio locally under the operator's configured data paths. It does not offer social sharing or audiobook publishing.

## Storage and privacy

`data/` contains library metadata, settings, credentials or sessions, playback state, sync state, deletion reconciliation state, optional push subscriptions, and custom-voice metadata. `cache/` contains imported material or extracted playback artifacts, covers, voice samples, generated narration, and compact offline derivatives. A full offline download has two storage milestones. **Prepare for offline** runs durably on the server, reusing completed narration and transcoding a separate mono 24 kHz, 48 kbps MP3 package without rerunning TTS. It survives a browser close, admits every bounded preparation intent into the shared chunk scheduler, and can send an opt-in Web Push notification when the whole title is ready. The foreground title retains priority as new chunks materialize, while an active chunk is never interrupted. Each device keeps its own browser copy, but all devices share that server package. On a new device, the prepare action starts **Download to this device** immediately when the shared package is already ready; otherwise the download becomes available when preparation completes. Device transfer stores bytes in the signed-in account's browser/PWA cache and reports actual bytes, measured throughput, and ETA. The transfer requires an online connection, Cache Storage, and a foreground PWA on platforms that suspend background networking. Xandrio requests a screen wake lock and eviction-resistant storage where supported. Every verified chapter is playable as soon as it reaches the device; interrupted transfers retain completed chapters and resume when Xandrio is reopened online. Removing offline setup releases only that device's preparation request. Deleting a title cancels preparation, removes server artifacts, and publishes a durable deletion record so devices remove older local copies when they reconnect.

See [docs/PRIVACY.md](docs/PRIVACY.md) for the outbound-data matrix, retention, and disablement controls. See [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) for private deployment, backups, upgrades, and deletion.

### PDF imports

Set `XANDRIO_PDF_OCR=true` to recover missing text locally during import. Install OCRmyPDF, Poppler and Tesseract with the language data for `XANDRIO_PDF_OCR_LANG` (default `eng`). OCR is off by default. A readable partial book stays playable. Xandrio keeps the original PDF if it cannot account for every page, including possible blank leaves and illustrations. Reimport the PDF to recover text missing from an older import. [PDF processing and verification](docs/PDF-AUDIOBOOK-RESEARCH.md)

### How Xandrio reads books aloud

Xandrio uses the book language and surrounding text to read numbers, prices and Roman numerals. English books also supply evidence for names, abbreviations and words split across PDF lines. Saved pronunciation rules take priority over automatic word repairs. New PDF imports retain line breaks for this purpose. See [Narration normalization](docs/NARRATION_NORMALIZATION.md) for coverage, limits and verification.

## Experimental book guides

Book Guides are disabled by default. V1 is for explicitly tagged English nonfiction and uses an operator-configured external provider. PPQ.ai is the default; an optional tool-free OpenAI Responses API provider replaces the former Codex CLI connection. The admin acknowledges outbound processing once when configuring the provider; only nonfiction-tagged titles expose the study-guide action. Guides are evidence-linked, versioned artifacts with an on-demand TTS playlist in the active Xandrio voice; no EPUB conversion is required. Guides and cached guide audio are deleted with their book. See [docs/BOOK_GUIDES.md](docs/BOOK_GUIDES.md) for provider, certification, privacy, cost, and evaluation requirements. Fiction support is future scope, not a fallback mode.

## Configuration

Copy [`.env.template`](.env.template) to `.env` and set only the features you use. Choose a trusted Z-Library account origin with `ZLIBRARY_BASE_URL` if the default is unavailable. Connect in Settings → Sources. Only that origin receives the saved session. Changing origins requires a new login. See [search provider status](docs/SEARCH_PROVIDER_STATE.md) for cache behavior and legacy Anna key removal. Search resolves only high-confidence cross-source work aliases; operators can temporarily set `SEARCH_WORK_GROUPING_MODE=exact` to disable typo and publisher/imprint alias resolution. The standard container defaults to Edge and disables local engine auto-start.

Common controls include `PORT`, `HOST`, `XANDRIO_TOKEN`, provider timeouts, upload/OCR limits, and local-engine URLs. The template is the current configuration reference.

Multiple people can share one instance: create username/password accounts with `node --env-file-if-exists=.env scripts/manage-accounts.js add <username> [--admin]`. Each account gets its own reading progress, bookmarks, settings, and shelf over the shared library; sessions are per-device and revocable (sign-out, password change). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the auth modes and role split.

## Project docs

- [Self-hosting](docs/SELF_HOSTING.md)
- [Privacy and data flow](docs/PRIVACY.md)
- [Connector policy](docs/CONNECTOR_POLICY.md)
- [Threat model](docs/THREAT_MODEL.md)
- [Legal notice](LEGAL-NOTICE.md)
- [Security policy](SECURITY.md)
- [Support](SUPPORT.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Feature and verification matrix](docs/FEATURE_MATRIX.md)
- [Experimental Book Guides](docs/BOOK_GUIDES.md)
- [Calibre integration](docs/CALIBRE.md)
- [API reference](docs/API.md)
- [Contributing](CONTRIBUTING.md)

## Contributing and governance

Contributions use the Developer Certificate of Origin. Read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Features are not silently removed: any removal or permanent disablement requires an announced proposal, migration path, and explicit project-owner approval.

## Licence

[MIT](LICENSE). The licence grant has no field-of-use restriction; responsible-use notices are informational and do not alter it.
