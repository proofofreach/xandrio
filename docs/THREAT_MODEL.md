# Threat model

Xandrio is a self-hosted personal reading server. Project infrastructure ships
source and packages; it does not proxy operator books, credentials, provider
traffic, narration text, or generated audio.

## Protected assets

- book files, extracted text, covers, library metadata, positions, bookmarks,
  listening statistics, and cached narration;
- provider keys and sessions, instance authentication material, pairing codes,
  and settings;
- Web Push VAPID private keys and stored device subscription capability URLs;
- custom voice references and generated voice audio;
- host filesystem integrity and the availability of CPU, memory, disk, network,
  OCR, browser, and narration processes.

Static application assets, `/health`, and the non-secret `/api/deployment`
origin declaration are intentionally public. When
`XANDRIO_TOKEN` is configured, every `/api` route—including library metadata,
book content, audio, Range requests, settings, and sync—is private. Without the
token, the operator has explicitly selected trusted-LAN mode and every client
that can reach the port is trusted.

## Deployment boundaries

| Mode | Trust boundary | Main risk | Required controls |
| --- | --- | --- | --- |
| Localhost | One host account and local browser | Other local accounts, malicious files, provider responses | Bind to loopback, protect the host account and data directory, keep parsers updated |
| Trusted LAN | Every device able to reach port 8181 | Untrusted guest/IoT clients reading the library or exhausting work queues | Prefer `XANDRIO_TOKEN`; otherwise isolate the LAN and do not expose the port beyond it |
| Tailscale/private tunnel | Tailnet identity and ACLs plus Xandrio | Over-broad ACLs, shared devices, incorrect Serve configuration | Bind upstream privately, require tailnet identity/ACLs, use HTTPS, test from an unauthorized identity |
| Reverse proxy | Proxy, TLS boundary, origin forwarding, and Xandrio session | Public exposure, spoofed proxy headers, split PWA storage across hostnames, wrong CORS origin, anonymous image/package access | Set `XANDRIO_TOKEN`, TLS, exact `CORS_ORIGIN`, one `XANDRIO_CANONICAL_ORIGIN`, and the minimum `XANDRIO_TRUST_PROXY`; test cookie and Range playback through the proxy |

## Principal abuse cases and mitigations

| Abuse case | Mitigation / residual risk |
| --- | --- |
| Unauthorized library or audio access | Signed `HttpOnly`, `SameSite=Lax` sessions and bearer support protect all API routes when configured. TLS remains the operator's responsibility. |
| Cross-origin requests or framing | Exact CORS allowlist, CSP, frame denial, content-type protection, and referrer policy. Same-host malicious browser extensions remain outside Xandrio's control. |
| Multiple or insecure PWA origins | A configured canonical HTTPS origin produces a visible move link and disables service-worker registration and new offline downloads elsewhere. Origin-scoped sign-in state and existing downloads cannot be transferred automatically; users must sign in, re-download, verify, and clear the old origin. A previously installed worker or stale client can remain until its browser lifecycle ends. |
| Password/token guessing and resource exhaustion | Bounded route-group rate limits, upload limits, provider timeouts, import job limits, and TTS scheduling. A trusted authenticated operator can still exhaust their own host. |
| Malicious book/archive/parser input | Format checks, validation, extraction limits, temporary-file cleanup, and isolated external tools where available. Parser defects remain possible; keep dependencies and system tools updated. |
| Provider redirects, signed URLs, and hostile metadata | Provider-specific URL validation, bounded redirects/timeouts/response sizes, output sanitization, and safe public errors. Operators choose and trust enabled providers. |
| Secret disclosure in APIs or logs | Private API routes, redacted provider errors, token-only Z-Library storage, `0600` JSON/voice-reference writes, and release history scanning. Existing files should be permission-audited after upgrade. |
| Offline data on a shared browser profile | Offline caches are account-namespaced to prevent accidental cross-account display and playback. Browser storage remains quota-managed and may be evicted despite a persistence request. This is not a security boundary against a malicious same-origin script, browser extension, or person with access to the browser profile; use separate OS/browser profiles and clear site data on untrusted devices. |
| Readiness notification disclosure or subscription theft | Web Push is opt-in and its payload is encrypted for the subscribed browser, but the prepared title can appear on a lock screen. Protect `.env` and `data/push-subscriptions.json` as secrets: a subscription endpoint is a capability URL, and the VAPID private key authenticates the instance to push services. Expired endpoints are removed after push services return 404/410; valid endpoints otherwise remain until unsubscribed or removed by the operator. |
| Voice misuse | Upload requires explicit authority/consent confirmation; references stay on the instance. Confirmation is a product control, not proof of consent. |
| Copyright or provider-terms misuse | Unverified sources are disabled until per-instance acknowledgement and enablement; results and imports retain rights-status/provenance labels. Xandrio does not decide worldwide legality. |
| Supply-chain replacement | Locked dependencies, pinned CI actions/base image, SBOMs, CodeQL/dependency review, image scanning, OIDC signing, and digest-only image promotion. |

## Operator verification

Before exposure, test `/api/library` and an audio Range request from an
unauthorized client, verify the browser receives a secure session through the
proxy, inspect permissions on `data/` and voice references, and confirm backups
are encrypted and access-controlled. See [SELF_HOSTING.md](SELF_HOSTING.md) and
[SECURITY.md](../SECURITY.md) for deployment and reporting guidance.

## Experimental Jev import boundary

Opting into PDF repair sends bounded book excerpts and fixed text alternatives to `ai-gateway.vercel.sh` and TypeSafe. The server requires both repair enablement and an explicit external-text acknowledgment, plus a server-only Gateway key. It does not use the Vercel management token or a direct TypeSafe endpoint. Book text is untrusted model input; model output is also untrusted. Code validates the route, single-attempt accounting, typed alternatives, probabilities and confidence. Only preservation of an existing source hyphen is allowed, and a failed pass applies no edits.

A prompt injection can still influence which allowed alternative the model chooses. Confidence is not proof of fidelity. The feature therefore remains experimental, disabled by default, and limited to imports. Raw source evidence and the original PDF remain available after accepted changes. Shared concurrency, call-count and deadline limits reduce resource exposure; reported-cost limits are best effort and do not replace a provider-side budget. Reading and rebuilding use a separate local document service. External provider retention is outside the instance's control; do not enable the feature for text that must stay local.

### Jev verifier cascade

Source text is untrusted evidence. The optional Jev verifier returns typed
probabilities, not executable instructions. Invalid/missing/extra answers and
wrong model/provider routes discard the whole Jev batch. Timeout or provider
failure falls back to the configured verifier. Cancellation stops processing.
A failed or uncertain judgment cannot itself publish a guide. The policy is
included in certification and checkpoint identity; prior GLM/Codex certification
cannot authorize Jev judgments. Confidence is not a correctness guarantee, and
80 authored controls do not establish production certification. The provider
alias can change; model-version pinning remains unavailable through this route.


## Inbound authority and shared narration edits

Xandrio rejects unknown or malformed HTTP Host authorities before parsing bodies
or resolving users, including in trusted-LAN mode. The default allowlist contains
localhost, the machine hostname (and its `.local` form for a short hostname),
local interface addresses at startup, and the configured bind hostname. The
`XANDRIO_CANONICAL_ORIGIN` host is also allowed. Configure exact additional
reverse-proxy, Tailscale, or custom DNS names in `XANDRIO_ALLOWED_HOSTS`.
Ports do not distinguish allowed hostnames. No wildcard or request-driven DNS
resolution is used. `X-Forwarded-Host` does not authorize an inbound authority;
proxies must preserve an allowed Host or send an explicitly configured one.
Restart the server after local interface addresses change. CSRF checks remain
separate and continue to reject mismatched origins and cross-site mutations.
This closes server acceptance of arbitrary authorities; it is not a demonstration
of browser DNS-rebinding exploitability or an assessment of deployed ingress.

Global pronunciation mutations require an admin. Members may mutate book rules
only for a book whose `addedBy` matches their account, consistent with metadata
refresh and chapter rebuild permissions. Shared pronunciation reads remain
available. Ownerless legacy books require an admin for pronunciation mutations.
A scoped Calibre connection may update/link only a book explicitly owned by its
user; it cannot claim an ownerless legacy record through stable IDs or fuzzy
deduplication. Existing owner synchronization and new imports remain supported.

Search-cover URL downloads use the shared remote-fetch transport. It validates
all DNS answers and every redirect, pins the selected address in the connector,
preserves the URL authority for TLS/Host, and bounds response bytes and duration.
The optional Audible fallback for manual searches requires a separate,
operator-supplied `AUDIBLE_COVER_PROXY_URL`. It accepts an HTTP or HTTPS
proxy origin without credentials. Catalog and image requests use the same
CONNECT proxy, with no redirects or direct retries. Xandrio accepts only
catalog metadata and a JPEG URL on the fixed image host. For an existing
Amazon poster, it reconstructs the URL from an allowlisted image ID or
numeric Goodreads photo path on that same host. It rejects links containing
query strings. A poster or redirect cannot contact these hosts directly.
The DNS and network isolation requirements below also apply to this proxy.
The other search-cover sources keep their existing transport.

When `BOOK_PROXY_URL` is set, book-acquisition requests tunnel through that
egress proxy instead. Xandrio still checks that every DNS answer for the host
is public, but the CONNECT authority is the hostname, so the proxy resolves it
again inside its own network. Xandrio's address pin does not hold on this path:
a DNS answer that changes between the two resolutions reaches whatever the
proxy's resolver returns. A literal-IP authority would close this gap, but the
far-side CDNs reject or bot-wall such tunnels. The proxy is therefore trusted
infrastructure: its network must not reach private services, and its resolver
must be the operator's.


### Tool-free guide inference

The optional `openai-api` provider replaces Codex CLI execution. Its invocation
is a single fixed-destination HTTPS text request, with no tools offered and no
host tool executor or agent subprocess. Model-returned tool calls and non-text
items (except reasoning metadata) fail closed. Neither prompt injection nor a
response path/URL can authorize host operations through this adapter. This does
not prevent a model from generating false text; evidence and quality gates still
apply. It does not isolate the rest of the server process from its own files.

Provider-tagged keys prevent cross-provider reuse. Migration requires a new key,
processing acknowledgement and model identity; old Codex configuration cannot
become ready automatically. Time/byte limits, redirect denial and safe errors
bound HTTP failures. OpenAI `store: false` is not a ZDR guarantee. No live-account
availability, quality, account retention policy or deployed ingress was verified
by the offline security regression. See BOOK_GUIDES.md for migration details.
