#!/usr/bin/env node
'use strict';
// Measure new errors separately. Editorial differences, unresolved OCR and
// unalignable spans make aggregate length or a balanced sample misleading.
// Only the scoring pass can access the EPUB. The reader sees a PDF alone.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { normalizePdfPages, normalizePdfText } = require('../lib/pdf-text-normalizer');
const { bookReading, bookEdits, prepareBookReadings } = require('../lib/book-vocabulary');
const ChunkedTTS = require('../lib/chunked-tts');
const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'data/benchmarks/real-books');
const read = name => fs.readFileSync(path.join(dir, name), 'utf8');
const hash = text => createHash('sha256').update(text).digest('hex');
const frozen = ['frozen-cases.json', 'frozen-repairs-frankenstein.json']
  .flatMap(name => JSON.parse(read(name)).cases)
  .filter(c => c.category === 'repair');
const known = new Set(frozen.map(c => [c.family, c.source.pageNumber, c.source.offset].join('/')));
const ids = ['darwin', 'walden', 'frankenstein'];

// Exercise the real extractor selection and XBook reader independently of
// the fixed-layout comparison. Score only uniquely aligned passages that
// still occur in the actual chapter text after opening the saved XBook.
function compareReadings(chapters, alignments) {
  const words = text =>
    ' ' +
    text
      .toLowerCase()
      .replace(/[^a-z-]+/g, ' ')
      .trim() +
    ' ';
  const original = words(chapters.map(c => c.text).join(' '));
  const corrected = words(chapters.map((_, i) => bookReading(chapters, i)).join(' '));
  const stats = { aligned: 0, baseline: 0, corrected: 0, fixed: 0, regressions: 0, changedUnmatched: 0 };
  for (const { contexts, expected } of alignments) {
    const old = contexts.filter(c => original.includes(c));
    if (old.length !== 1 || original.indexOf(old[0]) !== original.lastIndexOf(old[0])) continue;
    const next = contexts.filter(c => corrected.includes(c));
    const wasRight = old[0] === expected;
    const isRight = next.length === 1 && next[0] === expected;
    stats.aligned++;
    if (wasRight) stats.baseline++;
    if (isRight) stats.corrected++;
    if (!wasRight && isRight) stats.fixed++;
    if (wasRight && !isRight) stats.regressions++;
    if (!isRight && old[0] !== next[0]) stats.changedUnmatched++;
  }
  return stats;
}

async function importBooks(alignments) {
  const { evaluateBakeoffVersion } = require('./lib/import-bakeoff-evaluator');
  const { createBookDocument } = require('../lib/book-document');
  const { createXBookStore } = require('../lib/xbook-store');
  const { createEngineAdapterRegistry } = require('../lib/tts-engine-adapters');
  const { narrationRenderRecipe } = require('../lib/narration-render-recipe');
  const voice = 'en-US-AriaNeural';
  const adapter = createEngineAdapterRegistry().resolve(voice);
  const scratchRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'xandrio-import-readings-'));
  const cacheDir = path.join(scratchRoot, 'cache');
  const tts = new ChunkedTTS(scratchRoot, null);
  const results = [];
  try {
    process.env.XANDRIO_PDF_OCR = 'false';
    const { cases } = await evaluateBakeoffVersion({
      versionRoot: root,
      scratchRoot,
      cases: ids.map(id => ({ id, path: path.join(dir, id + '.pdf'), format: 'pdf' })),
      evaluateUx: async () => ({ skipped: true })
    });
    const store = createXBookStore({
      cacheDir,
      xbookVersion: 2,
      getFileIdentity: async filename => {
        const { size, mtimeMs } = await fs.promises.stat(filename);
        return { size, mtimeMs };
      }
    });
    const doc = createBookDocument({ getXBookStore: () => store, log: { log() {}, warn() {}, error() {} } });
    for (const [i, item] of cases.entries()) {
      if (!item.importable || !item.narrationValid) throw new Error('Cannot import ' + item.id);
      const filename = path.join(cacheDir, 'bakeoff-' + (i + 1) + '.xbook.json');
      const chapters = await doc.getChaptersCached(filename);
      const before = hash(JSON.stringify(chapters));
      const started = performance.now();
      await prepareBookReadings(chapters, 'en');
      const scanMs = Math.round(performance.now() - started);
      const counts = {};
      const speech = createHash('sha256');
      const reading = createHash('sha256');
      let requests = 0;
      for (const [index, chapter] of chapters.entries()) {
        for (const { kind } of bookEdits(chapters, index)) counts[kind] = (counts[kind] || 0) + 1;
        const corrected = bookReading(chapters, index);
        reading.update(corrected + '\n');
        const planned = await tts.planChunksWithMeta(corrected, 4000, 'ramp-v1', {
          language: 'en',
          retain: false
        });
        for (const chunk of planned) {
          const { recipe } = narrationRenderRecipe({
            adapter,
            voice,
            language: 'en',
            outputPath: 'sample.mp3',
            text: chunk.text,
            narration: { ...chunk, prepared: true }
          });
          speech.update(recipe.synthesis.text + '\n');
          requests++;
        }
      }
      const comparison = compareReadings(chapters, alignments.get(item.id));
      const passed =
        comparison.regressions === 0 &&
        comparison.fixed > 0 &&
        before === hash(JSON.stringify(chapters)) &&
        requests > 0 &&
        chapters.sourceDocument?.pages.some(p => p.rawText) &&
        counts['line-break'] > 0;
      results.push({
        id: item.id,
        extractor: chapters.sourceDocument?.extractor,
        chapters: chapters.length,
        requests,
        counts,
        comparison,
        scanMs,
        sourceHash: before,
        readingHash: reading.digest('hex'),
        speechHash: speech.digest('hex'),
        passed
      });
    }
    return results;
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

async function run() {
  const books = [];
  const diagnostic = { cases: 0, baseline: 0, corrected: 0, regressions: 0 };
  const alignments = new Map();
  for (const id of ids) {
    alignments.set(id, []);
    const raw = read(id + '.raw-layout.txt');
    const pages = raw.split('\f').map((text, i) => ({ pageNumber: i + 1, text }));
    const normalized = normalizePdfPages(pages).pages;
    const chapters = normalized.map(({ text }) => ({ text }));
    chapters.sourceDocument = { pages: normalized.map((page, i) => ({ ...page, rawText: pages[i].text })) };
    await prepareBookReadings(chapters, 'en');
    const corrected = chapters.map((_, i) => bookReading(chapters, i, 'en'));
    // The model experiment uses these same pre-labelled, deliberately
    // difficult cases. Keep them separate from the page alignment count.
    for (const example of frozen.filter(c => c.family === id)) {
      const index = example.source.pageNumber - 1;
      const choices = example.input.choices;
      const matches = Object.keys(choices).filter(key => corrected[index].includes(choices[key]));
      if (!chapters[index].text.includes(choices[example.baselineRecorded]) || matches.length !== 1)
        throw new Error('Cannot replay diagnostic ' + example.id);
      const before = example.baselineRecorded === example.expected;
      const after = matches[0] === example.expected;
      diagnostic.cases++;
      if (before) diagnostic.baseline++;
      if (after) diagnostic.corrected++;
      if (before && !after) diagnostic.regressions++;
    }
    const epub = JSON.parse(read(id + '.epub.extraction.json'));
    const reference =
      ' ' +
      epub.import.chapters
        .map(c => c.text)
        .join(' ')
        .toLowerCase()
        .replace(/[^a-z-]+/g, ' ')
        .trim() +
      ' ';
    const result = {
      id,
      sourceHash: hash(raw),
      referenceHash: hash(reference),
      readingHash: hash(corrected.join('\n')),
      cases: 0,
      baseline: 0,
      corrected: 0,
      fixed: 0,
      regressions: 0,
      changedUnmatched: 0,
      regressionPositions: []
    };
    for (const { text, pageNumber } of pages) {
      if (pageNumber < 16) continue;
      const index = pageNumber - 1;
      for (const match of text.matchAll(/\b([A-Za-z]{2,})-[ \t]*\n[ \t]*([a-z]{2,})/g)) {
        const [original, left, right] = match,
          at = match.index,
          end = at + original.length;
        if (known.has([id, pageNumber, at].join('/'))) continue;
        const before = (
          text
            .slice(Math.max(0, at - 80), at)
            .toLowerCase()
            .match(/[a-z]+/g) || []
        ).slice(-3);
        const after = (
          text
            .slice(end, end + 80)
            .toLowerCase()
            .match(/[a-z]+/g) || []
        ).slice(0, 3);
        if (before.length !== 3 || after.length !== 3) continue;
        const choices = [left + right, left + '-' + right, left + ' ' + right, left + '- ' + right];
        const gold = choices.filter(word =>
          reference.includes(' ' + [...before, word.toLowerCase(), ...after].join(' ') + ' ')
        );
        if (gold.length !== 1) continue;
        const start = text.lastIndexOf('\n', at - 1) + 1,
          next = text.indexOf('\n', end);
        const prefix = text.slice(start, at),
          suffix = text.slice(end, next < 0 ? undefined : next);
        const context = word => normalizePdfText(prefix + word + suffix).text;
        const snippet = context(original);
        if (!normalized[index].text.includes(snippet)) continue;
        const phrase = word => ' ' + [...before, word.toLowerCase(), ...after].join(' ') + ' ';
        alignments.get(id).push({ contexts: choices.map(phrase), expected: phrase(gold[0]) });
        // Score this occurrence only. An independent neighbouring repair must
        // not count as a loss on a long line with more than one corrected word.
        const find = value => {
          const words = value.toLowerCase().replace(/[^a-z-]+/g, ' ');
          return choices.find(w => words.includes([...before, w.toLowerCase(), ...after].join(' ')));
        };
        const current = choices.find(w => context(w) === snippet);
        const nextChoice = corrected[index].includes(snippet)
          ? current
          : choices.find(w => corrected[index].includes(context(w))) || find(corrected[index]);
        const oldMatch = current === gold[0],
          newMatch = nextChoice === gold[0];
        result.cases++;
        if (oldMatch) result.baseline++;
        if (newMatch) result.corrected++;
        if (!oldMatch && newMatch) result.fixed++;
        if (oldMatch && !newMatch) {
          result.regressions++;
          result.regressionPositions.push({ pageNumber, at });
        }
        if (!newMatch && nextChoice !== current) result.changedUnmatched++;
      }
    }
    books.push(result);
  }
  const sum = field => books.reduce((n, b) => n + b[field], 0);
  const totals = Object.fromEntries(
    ['cases', 'baseline', 'corrected', 'fixed', 'regressions', 'changedUnmatched'].map(k => [k, sum(k)])
  );
  const imports = process.argv.includes('--imports') ? await importBooks(alignments) : undefined;
  const importTotals =
    imports &&
    Object.fromEntries(
      Object.keys(imports[0].comparison).map(key => [
        key,
        imports.reduce((total, book) => total + book.comparison[key], 0)
      ])
    );
  const passed =
    (!imports ||
      (imports.length === ids.length &&
        imports.every(b => b.passed) &&
        importTotals.aligned >= 2900 &&
        importTotals.fixed >= 200)) &&
    diagnostic.cases === 66 &&
    diagnostic.baseline === 35 &&
    diagnostic.corrected >= 38 &&
    diagnostic.regressions === 0 &&
    totals.cases === 3012 &&
    totals.baseline === 2676 &&
    totals.fixed >= 200 &&
    totals.regressions === 0;
  const report = {
    passed,
    scope:
      'English line breaks with unique three-word EPUB context on each side. Frozen diagnostic positions excluded. Editions can differ.',
    totals,
    diagnostic,
    books,
    importTotals,
    imports
  };
  const out = path.join(root, 'output/playback-processing', 'vocabulary-' + Date.now() + '.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(out, totals);
  for (const item of imports || []) console.log(item.id, JSON.stringify(item.comparison));
  if (!passed) process.exitCode = 1;
}
run()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => ChunkedTTS.closeChunkPlanPool());
