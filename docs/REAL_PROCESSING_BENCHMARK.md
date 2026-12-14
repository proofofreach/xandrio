# Real processing benchmark

Run on Node 24 with the pinned public-domain sources present locally:

```sh
npm run benchmark:processing-real
npm run verify:processing-real
```

The first command runs six genuine books through the production importer in
temporary storage. It checks EPUB disk caches and MOBI/PDF XBook artifacts, then
reads them in a fresh process. It does not use the live library, download sources,
call models, or update reference fingerprints. The importer evaluator persists
book records in memory and artifacts on disk; this is processing E2E evidence,
not an HTTP or browser interaction test.

The frozen manifest is [processing-real-corpus.json](../test/fixtures/processing-real-corpus.json).
It records source URLs, rights, checksums, language, format, baseline fingerprints
and separately verified source assertions. Place each file at its manifest path.
The EPUB/MOBI and scanned PDF sources already used by prior assessments are
reused. Original German Kafka and French Maupassant EPUBs add missing language
coverage. Their Project Gutenberg source pages are linked in the manifest.

| Case | Format | Language | Specific source check |
| --- | --- | --- | --- |
| Kafka | EPUB | German | Ordered passages with authored punctuation and diacritics |
| Maupassant | EPUB | French | Original prose with accented letters |
| Leaves of Grass | EPUB | English | Exact consecutive verse lines from authored `<pre>` markup |
| Huckleberry Finn | MOBI | English | Authored chapter marker and its opening prose |
| Meditations | MOBI | English | A source note appears exactly once in the Notes chapter |
| Walden | Scanned PDF | English | Visually checked passages on pages 9, 326 and 348 belong to Economy, Spring and Conclusion |

Normalized whole-book hashes allow NFKC and whitespace normalization. Separate
exact text hashes detect formatting changes, and verse assertions compare
individual consecutive lines. Both the source markup/page and persisted output
must satisfy the references. A fresh-process artifact round trip must retain
the same text and chapter count. Networking is disabled in the runner and its
artifact reader.

The source reader removes markup completely and decodes named and numeric
entities once. It preserves visible text and authored line breaks without
calling production narration repair. A derived encoding fixture changes only
the entity spelling in the pinned Kafka EPUB; its expected narration hashes
remain unchanged. This is a separate CLI regression case, not a seventh book.

The original hashes came from deployed revision
`38ec736ab87cd62ef8692b75de71aacd9ff9075e`. For Walden, the complete normalized
source pages must still match that original narration hash. The new narration
hashes exclude the printed contents list on page 7. The 31 page groups became
18 named chapters and three preliminary sections. The final two chapter
references check the offset change after an inserted plate.

These hashes detect regressions. They cannot establish transcription accuracy. The source assertions prove only their recorded passages. The scanned
PDF's complete OCR text is not independently transcribed. This small selection
does not establish accuracy across all languages or layouts. Authored Unicode
joiners remain covered by the separate targeted synthetic import regressions;
this real-book selection does not contain a verified Indic/Persian joiner case.

Source bytes are kept under ignored `data/benchmarks/`. Sources may change at
their public URLs. A checksum mismatch or missing file fails explicitly; it must
not silently replace a pinned edition or update expectations. Reacquiring a
changed edition requires a separate reviewed manifest change. No source is
downloaded during this gate, and unavailable cases cannot count as passed.

The CLI accepts `--manifest`, `--source-root`, `--case`, and `--output`. A selected
case is reported as a partial selection. It never claims the full corpus passed.
Default JSON evidence is a new `output/playback-processing/real-processing-*.json` file;
CLI gate evidence is `real-processing-gates.json`. Reports record the manifest
hash, source revision, dirty-worktree flag, implementation hashes and each
failed check. Existing files and destinations inside source/library/test storage
are refused, including symlink aliases. Each run writes a new report. Keep
output outside source/library storage.

The CLI E2E checks were written before the runner. They exercise real books and
altered manifest controls for checksum drift, unavailable sources, missing
provenance, punctuation/diacritic/joiner disagreement, missing or reordered
passages, exact-text drift despite normalized equality, verse loss, duplicated
notes, incorrect scanned-page references and empty runs. These fault controls
are distinct from naturally observed extraction failures.
