# Deployment topology — what runs where

One codebase, two instances, delineated by environment configuration (never by
forked code). The sanitized public export (`scripts/release/prepare-public-root.mjs`
→ the public repository → `git` checkout on the web host) ships the whole tree;
each instance enables only its own features via `.env`.

## Production (xandrio.xyz — remote web host, nginx → `xandrio-web` systemd unit)

Enabled:
- Accounts, sessions, roles, shelves — the multi-user surface (`data/accounts.json`,
  `data/sessions.json`, `data/shelves.json`). `XANDRIO_TOKEN` stays set as the
  admin Bearer credential for scripts/monitoring.
- Library, import/upload, search providers, Anna's/Z-Library (with
  `BOOK_PROXY_URL` egress proxy), covers, playback, PWA/offline.
- Edge TTS (network engine; no local model runtime needed).
- Kokoro and MOSS Nano CPU workers on loopback. Nano is an explicit per-book
  prepared narrator; it does not replace the library's saved default. Its
  supervised worker uses a 2 GiB memory limit, four CPU threads, no swap, and
  low scheduling priority. See `moss-nano/README.md` for setup and measurements.

Provider configuration:
- `XANDRIO_VOICE_PROVIDERS=edge,kokoro,moss-nano` — the voice catalog (picker, voice
  selection, voice cloning) only offers providers listed here; Chatterbox
  voices and the cloning UI never appear on the web host.
- `CHATTERBOX_AUTO_START=false` (and `KOKORO_AUTO_START` as appropriate) —
  disabled model engines never spawn. The `m4-server/` and `python/` trees
  ship with the code but are inert without these flags and a local runtime.
- `MOSS_NANO_ENABLED=true`, `MOSS_NANO_AUTO_START=false`, and
  `MOSS_NANO_TTS_URL=http://127.0.0.1:8768` connect the app to the separately
  supervised worker. Models and its Python environment live in shared state.

Kokoro engine (`xandrio-kokoro.service`):
- `scripts/deploy-prod.sh` points the unit at `current/m4-server/` with the
  `release-directory.conf` drop-in. It restarts the engine only when a
  `kokoro*` or `engine_*` file changed, and only after the web release is ready. If the new
  engine is not healthy, the previous release's engine is restored; the
  receipt's `engine` field records the outcome.
- Every deployment then has the engine speak one short line per language
  (`scripts/check-narrators.js`). Narrators of a language that fails are not
  offered; the receipt's `narrators` field names it. After repairing the engine,
  run the script on the server with `DATA_DIR=/opt/xandrio/data`.
- `g++` must be on the host for the fast kernel. `curl
  http://127.0.0.1:8766/health` must show `"acceleration":{"enabled":true`
  while `loaded` is true.
- After 15 minutes without narration the engine replaces itself with an
  unloaded process (same PID and socket). `/health` stays `ok` and reports
  `"loaded":false`. `POST /warm` or the next narration loads the model. The
  MOSS Nano worker does the same.

nginx `listen 443 ssl http2;` — opening a book sends several API reads at
once. Over HTTP/1.1 each needed its own TLS connection; five parallel reads
after an idle period took 478 ms, and 157 ms over HTTP/2 (medians, Chromium,
about 150 ms round trip).

nginx `location /` (production sets these for every route, which covers
`/api/audio-continuous/` and the other `/api/audio-*` streams):
- `proxy_buffering off;` and `proxy_http_version 1.1;` — the response is a live,
  paced encode; buffering would hold the first audio back.
- `send_timeout 1800s;` and `proxy_read_timeout 600s;`.
  A browser stops reading once its media buffer is full (Chromium holds about
  8–20 MB, 7–17 minutes at 160 kbps), so the default `send_timeout 60s` closes
  a healthy stream roughly once every few minutes of listening. The server
  resumes such reconnects with `206` from the requested byte
  (`lib/chapter-audio-stream.js` `planResumeFromRange`), so the drops are
  recoverable, but each one costs a fresh encoder and a 30 s burst. Node has no
  idle-write timeout of its own on these responses.

## Local (Apple-Silicon M4 — launchd `com.xandrio.server`, port 8181, trusted LAN)

- Everything production has, plus the heavy TTS engine stack: Kokoro and
  Chatterbox/MLX model servers (`m4-server/`, project venvs), voice cloning and
  voice references, premium background prep.
- Runs in trusted-LAN mode (no token, no accounts) unless accounts are created
  here too; accounts are per-instance (`data/` is not shared between instances).
- Install or repair the tracked launchd service with
  `npm run local-service:install`. Its supervisor reloads `server.js`, `lib/`,
  package metadata, and `.env` after a stable content change. It ignores
  `data/`, `cache/`, and live static assets, so normal use cannot create a
  restart loop. `/health` reports the loaded `runtimeRevision` and `startedAt`.

## Promotion — when a feature is "proven"

Promotion is gated by the test suite, by flag defaults, and by the deployment's
own readiness checks — not by elapsed time. There is no soak period: work that
is green and safely gated ships when it is ready. A feature is promoted, in
order:

1. Developed on a short-lived branch off `main`; merged back to `main` with the
   full `npm test` suite and `npm run test:browser` green. `main` is the only
   branch `sync:public` will publish (`--allow-source` exists for deliberate
   exceptions only).
2. Any new runtime/engine capability is gated behind an env flag that defaults
   **off** and is documented in `.env.template`, so shipping the code is
   harmless before the flag is enabled anywhere.
3. Run `npm run release:production` from `main`. This single command first
   confirms the private source mirror already holds the revision being
   released — publication goes through the public repository and never touches
   the private remote, so the mirror can otherwise fall behind silently while
   every release still succeeds — and that GitHub and the VPS answer. It then
   scans the sanitized candidate for secrets and opens it as a public PR that
   cannot merge yet, so GitHub's checks and this machine's (`npm test`, the
   browser smoke, the import benchmark) run at the same time. If a local check
   fails, the PR is closed. If all pass, that exact commit is merged once every
   required check has passed, the merged tree is compared with the tested one,
   and that merged revision is deployed. A run that stops on an unresolved
   review comment or a lost connection keeps its PR; running the command again
   continues with it. The deployment runs on the VPS by itself, so a lost
   connection neither stops nor repeats it. The VPS stages an
   immutable release under `/opt/xandrio/releases/<sha>`, atomically switches
   `/opt/xandrio/current`, verifies internal and external readiness, and
   automatically restores the previous release on failure. If flag-gated,
   enable the flag in the production `.env`.

The public release account uses its GitHub no-reply address for source
snapshots, cherry-picks and the final GitHub merge. Keep **Keep my email
addresses private** and **Block command line pushes that expose my email**
enabled in [GitHub email settings](https://github.com/settings/emails).
The publisher checks the raw author, committer and message of every outgoing
commit before pushing. It supplies the merge author separately to GitHub and
checks the returned merge before recording or deploying it, including on retry.
If an identity check fails, inspect the affected revision privately. A failed
check after a merge means the commit is already public. A follow-up commit
cannot remove it from history.

"Local has more than production" therefore means more *enabled flags*, never
more *code*: both instances run the same lineage, and divergence lives in
`.env` alone.

## Rules

- New user-facing features (like accounts) go to production through the normal
  release export; nothing is cherry-picked or hot-edited on the server —
  server-local edits get lost on the next deploy. Operators use only
  `npm run release:production`; the internal deployment command is not a
  substitute for the full publication gate (see docs/SELF_HOSTING.md).
- A local service restart, localhost health response, or push to the private
  repository is development activity. None is evidence of a production
  deployment.
- New engine/runtime features stay local-only by default: gate them behind an
  explicit env flag that defaults to off, so shipping the code to production is
  harmless.
- Per-instance state (`data/`, `cache/`, `.env`) never moves between instances
  as part of a deploy.
- Production deployments are serialized, exact-revision, and rollback-safe.
  The last five immutable releases and a durable receipt history stay on the
  VPS; shared state remains outside release directories.
