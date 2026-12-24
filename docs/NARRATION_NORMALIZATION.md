# Narration normalization

Xandrio keeps three views of a passage. The source stays available for
reading, searching, rebuilding and applying pronunciation overrides.
The corrected reading and the spoken text exist during narration planning.

1. **Source.** The importer saves chapter text. New PDF imports also keep
   the selected text of each physical page before line joining. This
   increases the size of the XBook. Older XBooks still play. Reimport an
   original PDF to supply missing line evidence.
2. **Corrected reading.** A worker scans one English book. It returns edits
   indexed by chapter and original character offsets. Saved pronunciation
   rules win when edits overlap. The cache belongs to that chapter array
   and expires with it. No vocabulary crosses between books.
3. **Spoken text.** The chapter planner interprets expressions before it
   splits the text. A recognized span has a start, end, type and proposed
   reading. The planner resolves overlaps and renders the spans once.
   Engines can still add pause cues. Language is part of the chunk cache
   key. Generation, playback seeks, pronunciation repair and audio reuse
   use the same preparation. Version 14 separates older audio variants. Previously downloaded
   audio retains its original pronunciation until regenerated.

## Evidence and limits

| Input | What determines the reading |
| --- | --- |
| `Chapter IV`, `Henry IV`, `an IV drip` | A structural reference supports “four”. A royal title or known regnal name supports “the fourth”. A medical abbreviation stays intact. Canonical Roman spelling is required. |
| `Pt. IIA`, `Parts iv–vi`, `each part is` | A legal reference accepts plain Roman numerals in either case. A letter suffix requires uppercase notation. A full stop after a spelled-out marker ends the reference. |
| `III The Lake` | Three consecutive Roman chapter titles support an unpunctuated heading when its opening line matches the title. A sequence never changes body text. |
| `€1.234,56`, `$12.50` | The parser keeps decimal digits as strings and validates grouping and precision. It uses the language's decimal mark from `Intl.NumberFormat`. Two consistent grouped prices with explicit fractions can identify a book's thousands separator for that currency marker. |
| `¥` | Explicit currency codes take precedence. English narration uses nearby Chinese or Japanese cues. Conflicting cues leave the symbol intact. Without cues, the existing default is yen. |
| `2024-02-29`, `1/2 cup`, `12.5%`, `2.5 km` | A valid calendar date, a fraction with a quantity cue, a percent sign or a recognized unit supports expansion. Ambiguous slash dates, malformed grouping and unsupported precision stay literal. |
| Split words and portmanteaus | Require a printed line break, the same letters and matching adjacent words. Use independent occurrences on other pages. If both spellings occur, abstain. With no independent occurrence, a unique entry in the CMU Pronouncing Dictionary can resolve a wrap. Intact coined words are never segmented by dictionary lookup. |
| English capitals | Common two-letter words such as `MY` and short dictionary words such as `THE` use ordinary casing for speech. Three-letter entries with three or more syllables usually represent spelled initials. Known abbreviations, alphanumeric identifiers and canonical Roman numerals keep their casing. Context helps distinguish `9 AM` from `I AM`. |
| Names and abbreviations | Repeated mixed-case spelling can restore capitalization. An explicit expansion whose initials match a parenthesized abbreviation can support spelling it out. Known acronyms keep their pronunciation. |

An abstention keeps the existing reading. The earlier PDF extractor can
already have joined a word such as `re-` followed by `sign`. Evidence
elsewhere in the book can recover `re-sign`. Some cases remain ambiguous.
Use a book pronunciation rule for persistent exceptions.

The book scan skips inputs over 16 million characters in either the chapter
text or the raw pages. It tracks up to 50,000 mixed-case forms and 1,024
initialisms. More than 16,000 candidate wraps disables line repair. Other
speech preparation still runs. Workers share the existing chunk planning
pool and use its in-process fallback.

English has the broadest grammar. French, German, Spanish, Italian,
Portuguese, Japanese and Russian use local `n2words` currency support
where available. Percentage expansion also covers French, German, Spanish,
Italian and Portuguese. Unsupported combinations pass through to the voice.
Language comes from the book metadata. The default for missing metadata
is English. Xandrio does not detect language changes within a passage.

## Reproduce the checks

Run on Node 24 with the locked dependencies and Poppler installed.

```sh
npm run verify:normalization
XANDRIO_CHUNK_PLAN_WORKERS=0 npm run verify:normalization
npm run benchmark:vocabulary -- --imports
```

The first two commands use synthetic text and a generated PDF. They check
the XBook reader, reconstruction, override precedence, all four splitting
policies and the text sent to the speech engine. Each run writes a JSON
report under `output/playback-processing/`. No audio provider is called.

The benchmark uses the [local real-book corpus](JEV_REAL_BOOK_RESULTS.md)
in `data/benchmarks/real-books/`. For Darwin, Walden and Frankenstein it
needs the saved `.raw-layout.txt` files and `.epub.extraction.json`
references. The two frozen judgment files identify 66 diagnostic cases.
The `--imports` option also needs the three PDFs. It imports temporary
copies, reopens their XBooks and hashes the resulting synthesis requests.
The reader never sees the EPUB. Only the scorer uses it.

The scorer matches three surrounding words on each side from page 16
onward. It excludes the frozen positions from the larger comparison. It
reports fixed-layout and reopened-book results separately because import
can change the available passages. On the three reference editions the
fixed-layout comparison improved from 2,676 to 2,920 matches in 3,012
passages. The reopened books improved from 2,653 to 2,875 in 2,967
uniquely aligned passages. Both checks require zero newly wrong matches.
Different editions can use different spellings. These scores measure
agreement with the EPUB. They do not establish audio quality.

## Offline model experiment

The optional evaluation requires a local snapshot of
`HuggingFaceTB/SmolLM2-135M-Instruct` at revision
`12fd25f77366fa6b3b4b768ec3050bf629380bac`, including its tokenizer,
configuration and safetensors file. The script checks the weights' SHA-256.
Use Python 3.11 or newer with PyTorch and Transformers installed.

```sh
python3 scripts/evaluate-local-normalization.py /path/to/snapshot
```

The model scores two supplied readings and an abstention. The evaluator
swaps the choices and requires the same reading with at least 90% of the
probability among those three labels in both orders. It cannot generate
replacement prose. No choice cleared that gate across the 66 frozen cases.
The historical baseline matched 35 and the book-aware reader matched 38.
These intentionally difficult cases are a separate diagnostic sample.
The model stays out of playback and imports. The application downloads no
weights for this feature.
