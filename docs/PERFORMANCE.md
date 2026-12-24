# Performance Notes

This document records measured optimization decisions for the TTS and book normalization pipeline. Re-run with:

```bash
npm run benchmark:pipeline
npm run benchmark:pdf -- --input cache/<book-id>.xbook.json
TTS_BENCH_ITERATIONS=2 npm run benchmark:tts
npm test
```

## Current Recommendations

- Default to Edge TTS for speed. On this machine, Edge remains faster in raw synthesis latency.
- Kokoro is the higher-quality local path. Keep one shared model, warmed voices, and one queued synthesis worker; request WAV by default so shared mastering performs the only MP3 encode.
- Kokoro `quality`, `balanced`, and `fast` profiles tune chunk sizing and cache variants; current benchmarks do not show a reliable audible quality difference between those profiles.
- Cache parsed book artifacts aggressively in memory, but validate with source/cache mtime and file size.
- Coalesce in-flight cache/extraction requests so simultaneous playback requests share one backend parse.
- Use stable mastering calibration rather than per-chunk loudness normalization. Defaults measured from the checked-in July 2026 references are Edge Andrew `+3 dB`, Kokoro `af_heart` `+9.5 dB`, and Chatterbox Original `+2.5 dB`, followed by a `-2.5 dBFS` sample-peak limiter to preserve headroom through MP3 encoding. `scripts/audio-calibration-fixtures.json` records the exact source hashes, voices, gains, and Edge calibration passage; `npm run verify:audio:ci` rejects missing or changed fixtures and verifies every mastered result against the acoustic policy. Override with `EDGE_MASTERING_GAIN_DB`, `KOKORO_MASTERING_GAIN_DB`, or `CHATTERBOX_MASTERING_GAIN_DB` only after measuring a replacement corpus and updating that manifest.

## Optional Kokoro CUDA worker for offline narration

Keep the primary engine running. A separate NVIDIA worker can synthesize
explicit Kokoro downloads while the primary handles playback. The default
configuration needs no GPU or extra process. The worker receives individual
text chunks, language and voice, so use a trusted machine authorized to
process the book. Keep its unauthenticated HTTP port private.

On the GPU machine, use Linux x86_64 with a CUDA 13 compatible driver, Docker
with NVIDIA GPU support and Compose with `gpus` support. From the checkout run

```sh
docker compose -f docker-compose.kokoro-cuda.yml up --build -d
docker compose -f docker-compose.kokoro-cuda.yml ps
curl --fail http://127.0.0.1:8769/health
```

Allow time for the initial model and voice downloads. Check that `loaded` is
true, `device` starts with `cuda`, and `acceleratedProtocol` is 1. Match
`KOKORO_REPO_ID` on both hosts when using a custom repository. Run one
worker per dedicated GPU. The default worker keeps its model resident.

For a remote GPU, establish a private forward from the Node host. Substitute
the actual SSH destination and verify its host key.

```sh
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 \
  -L 127.0.0.1:8769:127.0.0.1:8769 gpu-host
```

Run the forward in the same network namespace as Node. With a containerized
app, use a tunnel sidecar sharing `network_mode: service:xandrio` or an
equivalent private forward. Host loopback is separate from container
loopback. For a GPU on the same host as a native Node process, skip SSH.

Set these values in the app environment and restart the app after testing.

```sh
KOKORO_GPU_URL=http://127.0.0.1:8769
KOKORO_TTS_AUDIO_FORMAT=wav
```

Keep the existing `KOKORO_TTS_URL` for playback and failover. Only loopback
IP origins are accepted for the accelerator. Redirects are refused. The
worker must match the expected repository and report CUDA on every take.
An unhealthy worker, stalled response or rejected take returns the job to
the normal scheduler and disables offload for 60 seconds. The next eligible
request probes again. Removing `KOKORO_GPU_URL` and restarting the app
disables offload without changing the voice or cache version.

Two HTTP requests may overlap. The model runs one segment at a time and
batches token and waveform transfers within a chunk. It keeps the original
phoneme boundaries and style selection. The next render can overlap host
encoding, transport, mastering and validation. A playback request for the
same in-flight chunk gives the remote render 1.2 seconds before reclaiming
the job locally. A cancelled download never initiates a fallback render.
An already running GPU kernel can finish after the client disconnects.

The existing `KOKORO_TTS_OUTPUT_FORMAT=wav` option avoids a lossy intermediate
encode and requires about 2.4 times the space of 160 kbps MP3 for chunk
storage. It changes the cache variant. Keep the default unless both the
disk budget and a fresh benchmark justify it.

### Verify the fivefold target

Run from the app checkout with FFmpeg and both engines warmed up. Export
the endpoint variables in the shell first. Each run creates a temporary
library and empty audio cache. The default input is six short English
chapters in `af_heart`. For a representative book, pass the same
`--input /path/to/book.txt` to both commands with form feeds between chapters.
Choose new output paths for repeat runs.

```sh
npm run benchmark:offline-narration -- --output /tmp/xandrio-primary.json
npm run benchmark:offline-narration -- --gpu --baseline /tmp/xandrio-primary.json \
  --output /tmp/xandrio-gpu.json
```

The timer starts at preparation request and ends after the coordinator's
ready commit. Every compact chapter is reopened, checked for verified
provenance, rehashed and probed after timing. The comparison rejects a
different corpus, variant, chunk count, chapter count, duration drift over
2%, or incomplete GPU coverage. It exits nonzero below 5× and reports
wall seconds, audio seconds and their ratio. Playback stitching and device
transfer are outside this timing. Compare repeated runs under the same load
and listen to difficult passages before rollout. Matching hashes prove
package integrity. They cannot establish voice quality across devices.

To check scheduling without a model, replay the checked-in calibration
recording with a serialized delay. This exercises actual mastering,
validation and publication. It cannot measure inference speed.

```sh
npm run benchmark:offline-narration -- --simulate 10
npm run benchmark:offline-narration -- --gpu --simulate 50
npm run benchmark:offline-narration -- --gpu --simulate 80
# In a Kokoro Python environment, exercise tensor slicing and the HTTP contract.
python test/kokoro-cuda-contract.py
```

A local six-chapter replay produced 386.2 seconds of packaged audio from
18 chunks. The simulated 10× primary took 39.51 seconds, the simulated 50×
worker took 10.02 seconds, and the simulated 80× worker took 7.13 seconds.
Those runs were 3.94× and 5.54× faster than the simulated primary. At equal simulated 50× engine speed, the primary took 10.16 seconds.
The result depends primarily on actual inference throughput. No real
CUDA speedup has been measured on this host.

Source revision checks now reuse the previous digest when all chapter texts,
empty flags, pronunciation settings, language and import date still match.
In a separate local test, 100 checks of a 100-chapter fixture with one
pronunciation rule took 5.9 ms, down from 2,594 ms. This measures only
revision checks. Narration still dominates the wall time for a new book.

## Measured Results

Latest representative run:

| Path | Baseline | Optimized |
| --- | ---: | ---: |
| 150-chunk manifest cache probing | ~697ms | ~3ms |
| Settings reads, 5000 lookups | ~51ms | ~0ms |
| Chapter cache JSON parse, 1000 reads | ~533ms | ~0ms |
| XBook artifact JSON parse, 1000 reads | ~462ms | ~0ms |
| Repeated extraction reuse, 5 uses | ~605ms | ~121ms |
| File identity checks, 5000 reads | ~8ms | ~0ms |
| In-flight CPU/parse duplicate work, 8 requests | ~16ms / 56 backend calls | ~2ms / 7 backend calls |

Live TTS benchmark from the first optimization pass:

| Provider | Avg ms | P95 ms | Avg RTF |
| --- | ---: | ---: | ---: |
| Kokoro `am_michael` | ~5965 | ~7870 | 0.338 |
| Edge `en-US-AndrewMultilingualNeural` | ~577 | ~749 | 0.038 |

Kokoro-specific follow-up benchmark, warm server, 1 iteration per sample:

| Kokoro path | Avg ms | P95 ms | Avg RTF | Notes |
| --- | ---: | ---: | ---: | --- |
| Existing server, WAV to Node ffmpeg | 3459 | 5354 | 0.163 | Baseline before this pass |
| Shared model + warmed voices, WAV fallback | 3159 | 4848 | 0.143 | Isolates server/model changes |
| Shared model + warmed voices + direct MP3 | 2952 | 4344 | 0.138 | Avoids Node-side WAV conversion |
| Direct MP3 + 8 torch threads | 2778 | 4470 | 0.124 | Best average on this machine; long sample varied slightly |

## Kokoro on a CPU server (December 2026)

Measured on the production host (4 vCPU AMD EPYC Rome, AVX2) over HTTP, with
the same six public-domain passages (98.8 s of audio):

| Engine | Total | Characters/s | Speed |
| --- | ---: | ---: | ---: |
| PyTorch, 4 threads | 38.2 s | 39 | 2.6x realtime |
| PyTorch, allocator tuning only | | 56 | |
| `m4-server/kokoro_fast.py` | 9.8 s | 153 | 10.0x realtime |

- The vocoder's residual blocks were almost all of the render. They now run as
  overlap-save FFT convolutions in `kokoro_fast.cpp`. Every block is compared
  with PyTorch at startup (largest relative error 1.6e-6, limit 1e-4). One
  failure, a missing compiler or a GPU keeps the stock model. `/health` reports
  the result under `acceleration`.
- The kernel multiplies at the host's measured arithmetic peak. More speed
  needs fewer operations or more cores, not a better kernel.
- OpenVINO (RTF 0.24) and ONNX Runtime (RTF 0.28) were slower than the kernel
  (RTF 0.10) and were not adopted.
- Production logs showed about 0.5 s of idle engine between passages, spent on
  mastering. The queue now releases the engine as soon as the audio arrives;
  at most two passages are mastered at once.

## Idle memory, disk and download size (December 2026)

| Measure | Before | After |
| --- | ---: | ---: |
| Kokoro resident memory, idle (production host) | 3,367 MB | 57 MB |
| Kokoro resident memory, after eight renders | 2,320 MB | 2,320 MB |
| App shell download for a new version, compressed | 1,639 KB | 680 KB |

- Unloading changes idle memory only. Size a host for the loaded engine.
- The first narration after an unload waits for the model. Opening the library
  sends `POST /warm` so that the wait usually ends before Play.
- Verification of the fast kernel is kept for the life of the service. A
  reload skips it, which saves about 7 s on the production CPU.
- Each narration version renames every cached file. Stitched chapters of old
  versions are duplicates, and chunks without a verified marker are never
  reused; `lib/audio-cache-budget.js` deletes both.

## Rejected Optimizations

- Removing ffmpeg `-ar 24000 -ac 1` from Kokoro WAV-to-MP3 conversion was not measurable: both tested variants averaged ~78ms for a 30s synthetic WAV.
- Parallel EPUB spine extraction did not improve the local cached EPUB corpus, so it was not retained.

## Implemented Optimizations

- Parallel manifest file probing in `ChunkedTTS`.
- Per-job TTS voice snapshots to avoid reading mutable settings during queue execution.
- Short-TTL settings cache for server hot paths.
- In-memory chapter cache for `.chapters.json`.
- Compact `.xbook.json` artifacts for non-EPUB sources.
- In-memory XBook cache keyed by path, mtime, and size.
- Source extraction cache keyed by path, mtime, and size.
- Short-TTL file identity cache for repeated stat-heavy cache validation.
- In-flight coalescing for XBook reads, chapter cache reads, and source chapter extraction.
- Shared one Kokoro `KModel` across language pipelines instead of loading one model per pipeline.
- Preloaded common Kokoro voices at server startup to reduce first-use voice switching delay.
- Direct Kokoro MP3 responses with WAV fallback for older servers.
- Configurable Kokoro server host/port, response format, preloaded voices, and torch thread count.
- Queue-level output-path deduplication so repeated prepare/playback calls do not regenerate the same chunk.

## Playback and app responsiveness (2026-10-29)

The playback changes keep the continuous online transport, native iOS HLS,
single audio element, scoped offline storage, and existing worker activation
rules. They target waiting and repeated work in the current implementation.

### Implemented behavior

- The service worker serves an installed shell from its own complete versioned
  cache immediately. Ordinary requests do not overwrite individual cached
  modules. A warm boot checks for an already waiting worker locally, activates
  only during the idle boot window when no other client blocks it, and reloads
  after activation. Otherwise the update check runs in the background.
- Deployment and authentication reads overlap and have three-second foreground
  budgets. Local client settings are available before the background profile
  refresh finishes. These are explicit read budgets; uploads and generation
  requests keep their existing behavior.
- Book metadata, saved position, and per-book settings reads begin together.
  Superseding an open aborts its reads. Metadata can fall back to a valid,
  account-scoped offline snapshot after 1.5 seconds; a network-only book gets
  six seconds. Position and settings reads have 1.5-second budgets. An observed
  401, 403, or 404 remains authoritative. A late response cannot seek a newer
  playback session.
- `GET /api/book/:id?playback=1` returns short chapter previews plus full text
  lengths. The default response still includes full chapter text. Pronunciation
  repair fetches a bounded excerpt on demand and requires both stored and
  extracted chapter structure identities to match the request.
- Finalized local chapter inputs seek before decoding, with one second of
  decoder preroll. Logical skipped PCM remains included in chapter duration
  accounting. Offsets at or beyond EOF use the conservative decode path when
  needed so they cannot consume the following chapter's audio.
- Continuous streams skip empty or unspeakable structural entries, preserving
  canonical chapter indexes and zero durations for those entries. Trailing
  structural entries no longer leave a timeline unfinished.
- HLS playlist refreshes retain identity/access checks and reuse the admitted
  session. The expensive readiness/seek gate runs for a new or replacement
  session. Session retention during request-silent iOS playback is unchanged.
- Completed, fully mapped timelines stop polling. Incomplete paused timelines
  back off and refresh on play. Downloaded/finite next-chapter prewarming uses
  remaining wall-clock time at the selected playback rate.
- Each library render or row refresh reads one current offline manifest
  snapshot. The next refresh reads a new snapshot so deletions and account
  changes remain visible.
- Queue status requests cannot overlap, abort on disposal, have a ten-second
  deadline, and use a thirty-second cadence when idle, failed, or paused.
  Queue-only preparation status returns marked estimates while duration probes
  are unresolved; exact callers still await the shared measurements. Cache keys
  retain audio path, file size, and modification time.
- The existing browser playback ledger records a per-intent attempt ID and
  elapsed time from explicit Play/Resume through metadata, source assignment,
  native `playing`, and first advancing playhead. The last milestone stays in
  memory; it does not add synchronous storage writes to `timeupdate`. These
  events describe browser progress, not verified speaker audibility.

### Measured seek result

On the development Linux environment with Node 24 and ffmpeg, seeking to 1,700
seconds in a synthetic 30-minute, 24 kHz mono, 160 kbps MP3 produced these
first-useful-PCM times across three trials:

| Decode path | Trials | Median |
| --- | --- | ---: |
| Decode and discard the full prefix | 3,375 / 3,492 / 3,640 ms | 3,492 ms |
| Input seek with one-second preroll | 85 / 79 / 94 ms | 85 ms |

Both paths emitted 4,800,000 PCM bytes and accounted for 81,600,000 skipped
bytes. This is an isolated decoder result, not a measured 41x improvement in
end-to-end app startup. The regression suite also compares decoded PCM content
for MP3 and WAV at fractional, middle, near-end, EOF, and beyond-EOF positions.

### Focused verification

```bash
node test/test-finalized-audio-seek.js
node test/test-playback-orchestrator.js
node test/test-progressive-audio-stream.js
node test/test-foreground-read-bounds.js
node test/test-book-open-commit.js
node test/test-playback-book-metadata.js
node test/test-library-offline-snapshot.js
node test/test-preparation-status-cached-duration.js
node test/test-single-file-player.js
node test/test-queue-status.js
node test/test-service-worker-media-routing.js
node test/test-app-shell-versions.js
```

Device-level acceptance still needs installed iOS testing: cold/warm launch,
slow or interrupted connectivity, downloaded playback, 1x/2x/3x transitions,
locked-screen continuation, and a waiting worker update with another window
open. Use the intent ledger to compare first-playing and first-playhead times
separately from server encoding timings.

Optional-view bundling, smaller logo assets, shared encoded transport
derivatives, delivery bitrate changes, GPU/CPU scheduler separation, and
speculative production limits remain separate measured follow-ups. They are
not prerequisites for these waiting, correctness, and polling fixes.

## PDF extraction benchmark

Run PDF quality checks before spending TTS time:

```bash
npm run benchmark:pdf -- --input cache/<book-id>.xbook.json --output /tmp/pdf-report.json
npm run benchmark:pdf -- --input cache/source.pdf --golden fixtures/source-golden.json
npm run benchmark:pdf -- --input cache/scanned.pdf --ocr --output /tmp/scanned-pdf-report.json
```

The PDF benchmark scores extracted text/chunk candidates, not audio. That is intentional:
PDF failures usually come from reading order, headers/footers, OCR artifacts, bad metadata,
or unsafe chapter inference before TTS starts.

Runtime imports check each page and the average text density. Set
`XANDRIO_PDF_OCR=true` to retry suspect pages through OCRmyPDF. The PDF benchmark
accepts `--ocr` to compare candidates. Exercise the actual selective retry and
artifact round trip with `npm run verify:pdf -- --ocr`.

## Kindle extraction benchmark

Run MOBI/AZW/AZW3 quality checks before spending TTS time:

```bash
npm run benchmark:kindle -- --input cache/source.mobi --output /tmp/kindle-report.json
npm run benchmark:kindle -- --input cache/source.azw3 --output /tmp/kindle-report.json
```

The Kindle benchmark reports parser candidate status, TOC/spine counts, text length,
quality score, malformed/DRM status, and section previews.

Optional golden files can include:

```json
{
  "mustInclude": ["phrase that must appear"],
  "mustNotInclude": ["repeated header"],
  "orderedPhrases": ["first phrase", "later phrase"],
  "chapterTitles": ["Chapter 1"]
}
```

Use TTS spot checks only after the text/chunk benchmark passes.
