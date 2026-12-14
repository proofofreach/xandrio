# Import heuristic policy and inventory

This document is the control surface for import heuristics. The importer may
use generic evidence about a file. It must not contain a rule for a named book,
author, publisher, or provider record.

New PDF imports retain the selected page text before line joining in
`sourceDocument.pages[].rawText`. This adds evidence to the XBook. The
stored chapter text, import decision and mutation registry stay unchanged.
The [narration pass](NARRATION_NORMALIZATION.md) uses this evidence when
preparing speech.

## User contract

- Import readable, narratable text automatically.
- Do not require a user to review an otherwise listenable import.
- Reject only verified invalid or unnarratable input: unsupported data, DRM,
  unreadable data, no narratable text, or proven destructive corruption.
- Treat uncertain chapter boundaries and low extraction scores as internal,
  typed diagnostics. They do not block import.
- Do not show an empty success warning such as “no specific warnings occurred.”
- Offer **Rebuild chapters** only when the retained source can reproduce the
  narration text. A rebuild preserves the current book if that proof fails.

## Change rule

A new heuristic is incomplete unless the same change:

1. defines a format-independent evidence class and a strict bound;
2. adds its text mutation to `ALLOWED_TEXT_MUTATIONS` when it changes text;
3. adds a synthetic, non-copyrighted characterization fixture;
4. records the fixture source checksum, normalized narration hash, chapter
   structure key, diagnostics, and import decision; and
5. proves the full committed corpus does not regress.

The corpus in `test/fixtures/import-corpus.js` is a ratchet. A baseline may
change only when the new result is intentionally better and the source fixture
still exercises a general evidence class.

## Decision heuristics

| Class | Evidence and bound | Effect | Characterization |
| --- | --- | --- | --- |
| Work-identity front matter | A section under 700 characters whose opening line restates the work's own title and which names its author | Classified as the title page rather than a narrative chapter, so it is skipped by playback and carries no chapter number | `test-chapter-utils.js` |
| Format dispatch | File extension and validated container/parser result | Selects EPUB, PDF, or Kindle extractor | `test-book-document.js` |
| Compatible acquisition fallback | Canonical work identity, language, format, and provider compatibility | May try another edition; never combines unrelated works | `test-book-importer.js`, `test-search-work-groups.js` |
| Candidate retention | Compatible candidates only; prefer more narratable text. An equally structured candidate may replace one with decode-loss markers only when it retains at least 99% of the text, has the same chapter-structure key, and removes all or at least 75% of those markers. | Chooses one extraction candidate without trading material text or structure for cosmetic cleanup | `test-import-corpus.js`, `test-book-importer.js`, `test-pdf-extraction.js`, `test-kindle-extraction.js` |
| Page coverage | Prefer aligned extractions that account for pages with at least 200 characters in another parser. Retry a compatible copy for a broken page map, damaged text, confirmed sparse text or two consecutive empty interior pages. | A complete PDF can win over a longer copy only if it contains every distinct readable page from that copy. Unresolved pages prevent source deletion. | `verify-pdf-fallback-e2e.js` |
| Narration validity | Non-empty readable text and every planned TTS chunk within its engine limit | The only content gate after verified format/DRM failures; short works remain valid | `test-extraction-result.js`, `test-import-corpus.js` |
| Confidence diagnostics | Parser score, structure confidence, replacement characters, OCR indicators | Emits typed diagnostics; meaningful text remains importable | `test-extraction-result.js`, `test-import-corpus.js`, format extractor tests |
| Source recovery proof | Serialize the recovery data, re-extract it in a fresh call, and compare exact narration bytes and length | Original PDF may be removed only after exact recovery proof and a durable deletion intent; otherwise it is retained | `test-extraction-recovery.js`, `test-book-importer.js` |

## Text mutation registry

`lib/extraction-result.js` contains the closed registry. An extraction result
rejects an unregistered mutation code or an activation without a positive
count. PDF normalization emits measured activations from its diagnostic
counters. EPUB and Kindle mutation behavior is also characterized at the pure
transformation and extractor boundaries.

| Mutation code | Generic trigger | Maximum scope | Primary tests |
| --- | --- | --- | --- |
| `mutation.whitespace-normalization` | Line endings, source wrapping, repeated spaces, or punctuation spacing | Whitespace only | `test-pdf-extraction.js`, `test-chapter-utils.js` |
| `mutation.semantic-page-marker-removal` | A semantic EPUB page-break node or a line containing only a page number | The matched marker or line only | `test-chapter-utils.js`, `test-pdf-extraction.js` |
| `mutation.exact-duplicate-removal` | Exact duplicate navigation/content identity | One exact duplicate only | `test-epub-parser.js`, `test-chapter-utils.js` |
| `mutation.invisible-character-removal` | Soft-hyphen and zero-width Unicode format characters | Listed invisible code points only | `test-chapter-utils.js` |
| `mutation.recognized-boilerplate-removal` | Semantic cover/TOC/copyright/auxiliary spine evidence or a characterized boilerplate class | The matched non-narrative section only | `test-epub-parser.js`, `test-chapter-utils.js` |
| `mutation.line-wrap-dehyphenation` | A letter-hyphen-line-break-lowercase-letter sequence | The matched line break only | `test-pdf-extraction.js`, `test-chapter-utils.js` |
| `mutation.ligature-normalization` | One of the listed Unicode presentation ligatures | One code point at a time | `test-pdf-extraction.js` |
| `mutation.spaced-caps-normalization` | Three or more single capital letters separated by whitespace | The matched capital run only | `test-pdf-extraction.js`, `test-chapter-utils.js` |
| `mutation.repeated-header-footer-removal` | The same short edge line on at least three pages | Matched repeated edge lines only | `test-pdf-extraction.js` |
| `mutation.page-text-recovery` | Empty, damaged or verified sparse text layer with a usable OCR result | Only targeted pages at the same physical position and page count, one pass | `verify-pdf-fallback-e2e.js --ocr` |
| `mutation.layout-reordering` | Two sustained prose columns with a gutter or isolated small-print notes near the bottom | Up to 600 lines per page, with the same normalized letter and digit counts | `verify-pdf-fallback-e2e.js` |
| `mutation.ocr-token-repair` | An allowlisted OCR token in a separately validated prose context | One allowlisted token at a time | `test-pdf-extraction.js` |

## Structure heuristics

| Class | Evidence and bound | Text preservation rule | Characterization |
| --- | --- | --- | --- |
| Authored navigation | EPUB TOC/spine, PDF outline/TOC, or Kindle TOC | Authored order wins when resolvable | `test-epub-parser.js`, format extractor tests |
| Named contents | In the first 40 pages, match at least three ordered headings and 80% of numbered rows on one contents page. Allow a shift of four pages between offsets. | Retain the source list. Check the complete normalized chapter stream against physical page order after explicit exclusions. | `verify-pdf-fallback-e2e.js` |
| Bound works | A printed ending in the last 300 characters before an uppercase title leaf of up to 180 characters | Start a new page group. Retain both texts. | `verify-pdf-fallback-e2e.js` |
| Heading recovery | Generic chapter/part/volume headings and layout evidence | Falls back to page groups or content, never rejection | `test-pdf-extraction.js`, `test-epub-parser.js` |
| Auxiliary spine filtering | Verified non-linear EPUB spine items and semantic auxiliary documents | Does not delete linear narrative content | `test-epub-parser.js` |
| Degenerate section merge | A section at or below 500 characters whose body is nothing but heading lines, or which has no authored navigation entry and no title beyond an ordinal placeholder, adjacent to a substantive section. A section already recognized as auxiliary (cover, copyright, contents, front or back matter, author) is never absorbed: playback skips it by type, and absorbing it would turn skippable material into narration. Declines entirely unless inferred degenerate sections are a clear minority — recognized dividers are excluded from that count, since a collection introducing every excerpt with one is half dividers by construction. The guard therefore does not second-guess the divider classifier: for sections it types as dividers, protection rests on that classifier alone. Never pushes a host past the oversized bound. | Joins its text to the neighbouring section with the same `\n\n` separator the narration hash uses; discards nothing. Runs in `normalizeChapterSequence`, so every format and every re-read of a stored artifact is treated identically. | `test-chapter-utils.js`, `test-import-corpus.js`, `test-epub-parser.js` |
| Oversized section split | More than 100,000 characters without an authored boundary, or more than 150,000 with one | Splits at punctuation/word boundaries and conserves normalized narration | `test-import-corpus.js`, `test-chapter-utils.js` |
| Sequence/title repair | A complete generic numeric or Roman-numeral series with local structural evidence, or a merged divider heading adjacent to a host still labelled with a generic ordinal that is not part of a contiguous numbered run — a divider standing before every excerpt names each one, while a divider before a run of adjacent numbered chapters is a heading over all of them and they keep their numbers | Changes display metadata, not narration text; `rawTitle` retains the original, so the chapter structure key is unaffected | `test-chapter-utils.js`, `test-epub-parser.js` |
| Chapter rebuild | Retained source plus exact continuous normalized narration match | Commits only text-conserving boundary changes | `test-chapter-rebuild.js`, `test-chapter-transition-state.js` |

## Staged segmentation rollout

A segmentation change re-cuts books that are already imported. That resets
saved reading positions to approximate and clears generated audio for every
affected book, so which libraries get re-cut is a scope decision separate from
whether the rule is correct.

`DEGENERATE_MERGE_SOURCE_FORMATS` in `lib/chapters/partitioning.js` (re-exported from `lib/chapter-utils.js`) names the source
formats a segmentation rule is currently rolled out to; `lib/book-document.js`
passes the artifact's source format into `normalizeChapterSequence`. The rule
itself never inspects a container: `mergeDegenerateSections` is
format-independent and characterized as such. Only the rollout is staged.

The degenerate section merge is rolled out to Kindle containers
(`mobi`, `azw`, `azw3`, `prc`, `kfx`), where the defect is worst. EPUB and PDF
libraries keep their current segmentation until the set is widened, which is a
scope decision recorded here and declared in the release benchmark.

## Corpus evidence behind each structure heuristic

A rule phrased generically is not the same as a rule shown to be general. These
counts come from running every structure rule over the whole private library —
51 books, of which the 42 EPUB ones informed none of this work and so serve as
the out-of-sample check. Re-measure them when the rules change; a rule that
stops firing anywhere is dead weight and should be removed rather than kept
alive by its own unit test.

| Rule | Books it fires in | Shown outside the books that shaped it |
| --- | --- | --- |
| Degenerate section merge | 21 of 51, 101 sections | Yes — 15 of the 42 out-of-sample books |
| Group heading recorded | 5 of 51, 22 headings | Yes — 3 of the 42 |
| Title page by work identity | 3 of 9 measurable | Partly; legacy caches carry no work metadata |
| Retype after naming | 2 of 51, 7 sections | No |
| Divider and note rejoined | 1 of 51, 1 section | No |

The last two are bounded and conserve text, so the cost of their being narrow
is capped, but they are single- or two-book evidence and are recorded here as
such rather than presented as proven classes. Widen or remove them as the
corpus grows.

## Previous-versus-current release benchmark

Run `npm run benchmark:imports -- --candidate HEAD` before releasing an import-policy change. The command binds the comparison to the approved previous-system commit `b2873a24f7bd1c1ecc02c882abfb9321284d7bbd`, the committed candidate at `HEAD`, and exactly the five most recent private imports. It rejects a dirty worktree, a different baseline, an uncommitted candidate, or a different private-corpus size.

Both revisions run through `createBookImporter`, including rejection and compatible-candidate acquisition paths. Real synthetic EPUB/PDF/Kindle adapters feed that importer. A headless browser then performs clean, warning-bearing, and empty-warning successful imports against each revision and counts the post-success actions in the rendered UI. `npm run release:production` reruns the full suite, browser smoke, and this exact paired benchmark before publication can start.

The release gate requires:

- all expected import and rejection decisions to match;
- all required typed diagnostics and candidate selections to match;
- at least one previously rejected listenable class to improve;
- no import, narration, or content-defect regression;
- every chapter-structure change to be declared, every declaration to still
  describe a real change, and every must-conserve case to be checkable at all;
- exact normalized narration conservation, or an explicitly declared correction
  that exactly matches a pinned, verified extraction reference;
- zero unexpected defects in synthetic and format output after accounting for
  defects deliberately present in a characterization source; and
- zero manual actions after either a clean or warning-bearing successful import.

A re-segmentation is sometimes the point of a change, so the structure gate is
not "nothing changed" — that would freeze chapter structure permanently. It is
"nothing changed that the change did not declare". Declare each re-cut case in
`test/fixtures/import-structure-changes.json` as
`{"schemaVersion":1,"changes":[{"id","fromChapterCount","toChapterCount"}]}`.
An entry that names a different chapter count does not pre-approve the change,
and an entry that no longer matches any real change fails the release in its own
right. The check is exact at chapter-count granularity only: a later, different
re-cut of the same book that happens to land on the same count would still be
accepted. Structure keys would describe it exactly but are content-derived, and
this report publishes no content hashes.

A re-cut that leaves the chapter count unchanged is the one a reader cannot see
coming and a diff cannot show. Unchanged counts describe nothing, so such an
entry must also carry `"structureChangedWithoutChapterCount": true` before it
accepts anything. A case that must conserve narration but exposes neither a
structure key nor comparable chapter counts is reported as unverifiable rather
than treated as conserved.

The file holds opaque case ids and chapter counts only, matching the report's
privacy contract; structure keys are deliberately excluded from it because they
are content-derived.

Private results are opaque. The report contains no book metadata, paths, text,
or content hashes. Existing defects in an unrebuildable legacy artifact remain
visible in the aggregate but do not authorize a lossy repair or a title-specific
rule.

Source corrections are declared in
`test/fixtures/import-narration-corrections.json`. Its `referenceCommit` is a
full commit SHA for the already tested corrected extraction. It must be an
earlier ancestor of the candidate; `HEAD`, tags, and the candidate itself cannot
be references. Each correction names an opaque case id, exact before/after
normalized character counts, and a reason. The original approved baseline
remains fixed.

The benchmark re-extracts identical inputs with the pinned reference and
requires the candidate's normalized narration hash to match it exactly. Hashes
are compared in memory and omitted from declarations and reports. Character
counts alone never authorize a correction. Missing reference evidence,
undeclared changes, same-length substitutions, deletions, reordered prose,
changed bounds, and stale declarations fail the gate. The report retains the
baseline difference and separately marks an accepted correction, so a corrected
case is not reported as unchanged narration.

The initial reference preserves authored citation abbreviations, numeric forms,
casing, and inline spacing. These corrections conserve the extracted EPUB
source rather than the previous system's speech rewrites. Repeat the historical
import and fault-injection checks with `npm run verify:benchmark-corrections`.
The command writes a repeatable JSON artifact under
`output/playback-processing/`; public CI also saves that artifact.

## Bounded old-versus-new confirmation

Use `npm run benchmark:imports:bakeoff -- --historical-manifest <path>` when a
small directional check is more useful than another broad release gate. The
private manifest must contain `{"schemaVersion":1,"paths":[...]}` with exactly
four distinct sources already present in the library. Choose sources that
represent known processing problems before running the comparison.

The command runs those four sources and four checksum-pinned, previously unused
public-domain holdouts through the approved previous system and the committed
candidate at `HEAD`. It compares import success, narration validity and length,
chapter structure, content defects, warnings, errors, and post-import user
actions. It fails on any regression or on any candidate that is not listenable.
The report uses opaque case IDs and excludes metadata, paths, text, content
hashes, and source digests.

This check does not add a review step to the product. Unchanged cases need no
manual inspection. Any narration or chapter-structure change stops automatic
confirmation. The report lists only changed case IDs so a developer can inspect
or listen to those outputs before deciding whether the change is an improvement.

## Safe chapter rebuild

Rebuild is a journaled per-book transaction. It backs up the XBook, records the
transition, updates book state, maps positions and bookmarks by character
offset, preserves the approximate flag when the player estimated that offset
from audio time, writes an explicit durable commit point, and then reconciles only
affected audio. Recovery rolls back before that commit point and rolls forward
after it. Only uniquely matching audio with a matching generation fingerprint
(text, voice/model, output settings, and chunking policy) is reusable. Duplicate
narration hashes are intentionally not reused.

The transition store keeps one previous structure version. A write from that
version is mapped forward. An older write is clamped to a valid chapter start
and marked approximate instead of being silently discarded.
