# PDF-to-Audiobook Extraction Notes

Goal: make TTS spend time only on clean, human-ordered prose.

## Findings

- PDF text order is not inherently reading order. PyMuPDF documents this directly: extracted text may follow creator/content-stream order, not the visual order a reader expects. Coordinates and sorted blocks/words are the right raw material for better ordering.
- Poppler is already in the Docker image, so `pdftotext` is the lowest-risk production extractor. Use several modes and score the result instead of betting on one mode:
  - default: good general extraction
  - `-layout`: often better for preserving visual reading structure
  - `-raw`: useful when content-stream order is already correct
- `pdf-parse` remains useful as a pure Node fallback and metadata source, but it is not enough by itself for high-quality audiobook text.
- A book can have a high average text density and still lack entire chapters. Count physical pages, retain empty positions and verify the narration independently of chapter boundaries.

## Import behavior

The importer compares `pdf-parse` and Poppler's default, layout, raw and bounding-box extractions. It uses `pdfinfo` when available. Page coverage takes priority over chapter confidence. A compatible alternative can replace an image-only PDF. A shorter alternative must preserve every distinct readable source page to win on coverage. Pages from different copies are never combined.

The per-page XBook data records physical positions, text, detached notes and accepted OCR. The first chapter's `pdfExtraction.coverage` gives 1-based ranges for empty, damaged, sparse and unresolved pages. Blank leaves and illustrations can remain unresolved. A readable book stays playable. A book with no narratable text still fails import. Deleting a source requires both complete coverage and an exact narration round trip.

### Local OCR

OCR is off by default. Set `XANDRIO_PDF_OCR=true` and install Poppler, OCRmyPDF, Tesseract and the language packs for `XANDRIO_PDF_OCR_LANG` (default `eng`). The default mode is `redo-ocr`. The jobs and timeout settings in [the template](../.env.template) limit the OCRmyPDF run.

For a mixed PDF the importer can preview up to 20 short or empty pages in 20 seconds. An isolated empty leaf with fewer than 10 confident words stays unresolved. A sparse layer with at least 30 confident words in the preview becomes a retry target. Longer gaps and image-only books go directly to one OCRmyPDF pass. These thresholds can miss short inserts and text in scripts without word spacing.

The pass writes a temporary PDF. The importer checks page count and positions, then merges usable results only on the requested pages. It preserves native text elsewhere. Read `pdfExtraction.ocr.pages` and `pdfExtraction.ocr.recovered` to compare requested and accepted pages. Rebuilding from saved text cannot restore missing images. Use the original PDF for a fresh import.

### Reading order and chapters

A sustained gutter between prose columns permits column ordering. Small marked notes below a gap at the foot of a page move to a Notes section. Either change must conserve the page's normalized letters and numbers. Ambiguous layouts keep the selected extractor's order.

Chapter plans use bookmarks, printed contents, headings or page groups. A named contents list can survive changes to the printed page offset after a plate. Each explicit exclusion is recorded in `sourceDocument.structure.excluded`. If the resulting chapter text differs from the expected normalized page sequence, page groups take over. The importer checks the same rule on rebuild.

## Verify locally

Run `npm run verify:pdf` with Node 24 and Poppler. The script creates synthetic PDFs, imports copies into scratch storage, reads the XBooks and rebuilds chapters. It writes checks, source and text hashes, chapter structure keys and diagnostics to `output/playback-processing/pdf-fallback-*.json`.

Add `-- --ocr` for real OCR on mixed and four-page scans. Add `-- --ocr --books` to include the local public-domain editions at `data/benchmarks/real-books/{walden,darwin,frankenstein}.pdf`. The real-book checks cover shifted chapter openings, 494 ordered body-page samples including 80 recovered pages, and the start of a second bound work. These checks measure coverage and order. They do not grade every transcribed word or synthesize audio.

## Sources

- [OCRmyPDF page selection](https://ocrmypdf.readthedocs.io/en/latest/cookbook.html)
- [Tesseract TSV output](https://tesseract-ocr.github.io/tessdoc/Command-Line-Usage.html)
- [Poppler text and layout options](https://manpages.debian.org/testing/poppler-utils/pdftotext.1.en.html)

- PyMuPDF text extraction guide: https://pymupdf.readthedocs.io/en/latest/recipes-text.html
- PyMuPDF text extraction appendix: https://pymupdf.readthedocs.io/en/latest/app1.html
- PyMuPDF CLI extraction modes: https://pymupdf.readthedocs.io/en/latest/module.html
- pdf.js ordering issue discussion: https://github.com/mozilla/pdf.js/issues/17191
