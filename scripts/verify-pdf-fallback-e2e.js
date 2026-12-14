#!/usr/bin/env node
'use strict';

// Exercise the importer, disk artifact and narration planner. The optional
// --ocr run uses real raster pages, OCRmyPDF and Tesseract, never a service.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { deflateSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const { buildSimplePdf } = require('../test/fixtures/simple-pdf');
const { evaluateBakeoffVersion } = require('./lib/import-bakeoff-evaluator');
const { extractPdfChapters, reprocessPdfSourceDocument } = require('../lib/pdf-extraction');
const { normalizedNarrationText } = require('../lib/extraction-result');

const root = path.resolve(__dirname, '..');
const withOcr = process.argv.includes('--ocr');
const withBooks = process.argv.includes('--books');
const digest = data => createHash('sha256').update(data).digest('hex');
const checks = [];
const evidence = [];
function check(name, pass) {
  checks.push({ name, pass: Boolean(pass) });
  console.log(pass ? 'PASS' : 'FAIL', name);
}

const names = 'Amber Birch Cedar Dawn Elm Flint Gold Hazel Iris Jade Kite Leaf'.split(' ');
const body = name => Array.from({ length: 26 }, (_, i) =>
  names[i % names.length] + ' carried a letter to the ' + name + ' lighthouse on a quiet afternoon.');
const marker = i => 'Beacon ' + names[i] + '.';
const clean = names.map((name, i) => [marker(i), ...body(name)]);
const columns = names.slice(0, 6).map((_, i) => [0, 1].map(col => {
  const key = names[i * 2 + col];
  return 'BT /F1 11 Tf ' + (col ? 322 : 46) + ' 720 Td 18 TL\n' +
    Array.from({ length: 33 }, (_, j) => '(' + key + ' row ' + (j + 1) + '. We visited the orchard.) Tj T*').join('\n') + '\nET';
}).join('\n'));

// Embed only the rendered image. No searchable copy of the text survives.
function scan(file, page) {
  const pgm = execFileSync('pdftoppm', ['-gray', '-r', '180', '-f', String(page), '-l', String(page), file],
    { maxBuffer: 8 * 1024 * 1024 });
  const header = /^P5\s+(\d+)\s+(\d+)\s+255\s/.exec(pgm.subarray(0, 100).toString('ascii'));
  const data = deflateSync(pgm.subarray(header[0].length)).toString('hex');
  return 'q 612 0 0 792 0 0 cm BI /W ' + header[1] + ' /H ' + header[2] +
    ' /BPC 8 /CS /G /F [/AHx /Fl] ID\n' + data + '>\nEI Q';
}

async function main(dir) {
  const files = new Map();
  async function fixture(name, pages, options) {
    const file = path.join(dir, name + '.pdf');
    await fs.writeFile(file, buildSimplePdf(pages, options));
    files.set(name, file);
    return file;
  }
  const original = await fixture('native', clean);
  const hidden = [2, 3, 8];
  const mixed = clean.map((lines, i) => hidden.includes(i) ? scan(original, i + 1) : lines);
  await fixture('mixed', mixed);
  await fixture('short', [...hidden.map(i => mixed[i]), scan(original, 1)]);
  await fixture('bound', [
    body('Dawn'), [...body('Birch'), '', 'THE END.'], ['A NEW VOYAGE'], [], body('Elm')
  ]);
  await fixture('appendix', [
    ['Chapter One', ...body('Amber')], ['Chapter Two', ...body('Dawn')],
    ['NOTES', ...body('Elm')], ['After the notes we open another volume.', ...body('Cedar')]
  ], { outline: [{ title: 'Chapter One', pageNumber: 1 }, { title: 'Chapter Two', pageNumber: 2 },
    { title: 'Notes', pageNumber: 3 }] });
  // The extra pages make length alone prefer this incomplete scan.
  await fixture('padded', [...mixed, ...clean.slice(0, 5)]);
  await fixture('columns', columns);
  await fixture('named', [
    ['CONTENTS', '', 'First Light .... 1', '', 'Low Tide .... 2', '', 'Returning Home .... 3'],
    ['FIRST LIGHT', '', ...body('Amber')], ['LOW TIDE', '', ...body('Birch')], [],
    ['RETURNING HOME', '', ...body('Cedar')]
  ]);
  await fixture('edges', [
    ['Before sunrise we left home'], ['Chapter One', ...body('Amber')], ['Chapter Two', ...body('Birch')],
    ['Notes from the island reached us in winter.', ...body('Cedar')]
  ], { outline: [{ title: 'Chapter One', pageNumber: 2 }, { title: 'Chapter Two', pageNumber: 3 },
    { title: 'Notes', pageNumber: 4 }] });
  await fixture('dividers', [
    ['Introduction', ...body('Amber')], ['part of this story was hidden before.', ...body('Birch')],
    ['A missing section must still be readable.', ...body('Cedar')],
    ['412', 'NAVIGATION', ...body('Dawn')], ['434', 'WINTER', ...body('Elm')]
  ]);
  await fixture('outline', [
    ['This opening paragraph must survive.', ...body('Amber')],
    ['Chapter One', ...body('Birch')], ['Part Two', 'The divider has real prose.', ...body('Cedar')],
    ['Chapter Two', ...body('Dawn')]
  ], { outline: [{ title: 'Chapter One', pageNumber: 2 }, { title: 'Part Two', pageNumber: 3 },
    { title: 'Chapter Two', pageNumber: 4 }] });
  await fixture('margins', names.slice(0, 5).map((name, i) =>
    ['The steady refrain', ...body(name).slice(0, 10), ...(i === 1 ? ['The steady refrain'] : []), ...body(name).slice(10)]));
  await fixture('notes', names.slice(0, 3).map(name =>
    'BT /F1 12 Tf 56 735 Td 18 TL ' + body(name).map(line => '(' + line + ') Tj T*').join(' ') +
    ' ET BT /F1 8 Tf 56 82 Td (1. A reference for ' + name + ' only.) Tj ET'));
  async function run(label, ids, ocr) {
    process.env.XANDRIO_PDF_OCR = String(ocr);
    const scratchRoot = path.join(dir, label);
    const cases = ids.map(id => ({ id, path: files.get(id), format: 'pdf' }));
    const { cases: results } = await evaluateBakeoffVersion({
      versionRoot: root, scratchRoot, cases, evaluateUx: async () => ({ skipped: true })
    });
    const out = {};
    for (const [i, item] of results.entries()) {
      check(label + ' imports ' + item.id, item.importable && item.narrationValid);
      if (!item.importable) continue;
      const prefix = path.join(scratchRoot, 'cache', 'bakeoff-' + (i + 1));
      const saved = JSON.parse(await fs.readFile(prefix + '.xbook.json', 'utf8'));
      const { chapters, sourceDocument: source } = saved;
      const report = chapters[0].pdfExtraction;
      const retained = await fs.access(prefix + '.pdf').then(() => true, () => false);
      const text = normalizedNarrationText(chapters);
      const rebuilt = await reprocessPdfSourceDocument(source, { warn: false });
      check(item.id + ' rebuild conserves narration', text === normalizedNarrationText(rebuilt));
      evidence.push({ label, ...item, sourceHash: digest(await fs.readFile(cases[i].path)), retained,
        coverage: report.coverage, ocr: report.ocr, structure: report.structure });
      out[item.id] = { text, retained, source, report, chapters };
    }
    return out;
  }
  const base = await run('disabled', ['native', 'mixed', 'columns', 'named', 'dividers', 'outline', 'margins', 'notes', 'bound', 'appendix', 'edges'], false);
  check('unresolved gaps keep the actual PDF and mark its page numbers',
    base.mixed?.retained && base.mixed.report.coverage?.unresolved === '3-4,9' && base.mixed.report.status !== 'ready');
  check('text-only source remains recoverable without the original', base.native && !base.native.retained);
  const rows = [...(base.columns?.text || '').matchAll(/(\w+) row (\d+)\./g)].map(m => m[1] + m[2]);
  check('left column before right, once each', rows.length === 396 &&
    rows.every((r, i) => r === names[Math.floor(i / 33)] + (i % 33 + 1)));
  check('named contents survive an inserted leaf', base.named?.chapters.filter(c => c.type === 'content')
    .map(c => c.title).join('|') === 'First Light|Low Tide|Returning Home');
  check('ordinary text and running numbers do not become chapter boundaries',
    base.dividers?.text.includes('A missing section must still be readable.') &&
    !base.dividers.chapters.some(c => /Chapter 4\d\d/.test(c.title)));
  check('partial bookmarks cannot hide earlier pages or text under a part',
    base.outline?.text.includes('This opening paragraph must survive.') && base.outline.text.includes('The divider has real prose.'));
  check('a repeated margin survives when used inside prose', base.margins?.text.split('The steady refrain').length === 2);
  check('small-print footnotes follow the body without interrupting it', base.notes?.text.includes('reference for Amber') &&
    base.notes.text.indexOf('reference for Amber') > base.notes.text.lastIndexOf('Cedar lighthouse'));
  check('short opening prose and a false terminal notes bookmark survive',
    base.edges?.text.startsWith('Before sunrise we left home') && base.edges.text.includes('Notes from the island'));
  check('an unbookmarked second work starts separately', base.bound?.chapters.some(c => c.pageStart === 3));
  check('a notes bookmark cannot swallow a later work', base.appendix?.text.includes('After the notes we open another volume.'));
  await fixture('excerpt', clean.slice(0, 2));
  const choices = [['short', 'native'], ['padded', 'native'], ['native', 'padded'], ['mixed', 'excerpt']];
  const { cases: selections } = await evaluateBakeoffVersion({
    versionRoot: root, scratchRoot: path.join(dir, 'alternatives'),
    cases: choices.map(([id]) => ({ id, path: files.get(id), format: 'pdf' })),
    alternativesForCase: ({ id }) => choices.filter(([primary]) => primary === id)
      .map(([, other]) => ({ id: 'alt-' + id, originalName: other + '.pdf', sourcePath: files.get(other), shouldTry: () => true })),
    evaluateUx: async () => ({ skipped: true })
  });
  const expected = digest(base.native.text);
  for (const selection of selections) {
    evidence.push({ label: 'alternatives', ...selection });
    if (selection.id === 'mixed') {
      check('a shorter excerpt cannot replace the book', selection.importable && selection.normalizedHash === digest(base.mixed.text));
    } else {
      check('compatible PDF with full coverage wins from ' + selection.id,
        selection.importable && selection.normalizedHash === expected);
    }
  }
  for (const [name, runner] of [
    ['failed', async () => { throw new Error('OCR failed'); }],
    ['misaligned', async ({ outputPath }) => fs.copyFile(files.get('short'), outputPath)],
    ['empty', async ({ inputPath, outputPath }) => fs.copyFile(inputPath, outputPath)]
  ]) {
    const stillReadable = await extractPdfChapters(files.get('mixed'), { ocr: true, ocrRunner: runner, warn: false });
    const report = stillReadable[0].pdfExtraction;
    check(name + ' OCR preserves usable text and reports gaps',
      normalizedNarrationText(stillReadable) === base.mixed?.text && report.ocr?.attempted &&
      !report.ocr.used && report.coverage?.unresolved === '3-4,9');
  }
  if (withOcr) {
    const fixed = await run('enabled', ['mixed', 'short'], true);
    check('only missing pages retried', fixed.mixed?.report.ocr?.pages === '3-4,9' && fixed.mixed.report.ocr.used);
    check('native text unchanged and all markers recovered', fixed.mixed && clean.every((_, i) =>
      fixed.mixed.text.split(marker(i)).length === 2 && (hidden.includes(i) ||
      fixed.mixed.source.pages[i].text === base.native.source.pages[i].text)));
    check('short scan recovered', fixed.short && [...hidden, 0].every(i => fixed.short.text.includes(marker(i))));
    check('mixed scan matches the full native transcript', fixed.mixed?.text === base.native.text);
  }
  if (withBooks) {
    const editions = {
      walden: require('../test/fixtures/processing-real-corpus.json').cases.find(c => c.id === 'walden-en').sourceSha256,
      darwin: '06c3644f4165ad44ca3c39febcd5d0af7b87f5eacaa9f4c1b272af3fb1812633',
      frankenstein: 'de7a80dd3b56694030b1f4208bd0c5430b813f884df6fbae6a5646a87f213e26'
    };
    for (const [id, hash] of Object.entries(editions)) {
      const file = path.join(root, 'data/benchmarks/real-books', id + '.pdf');
      if (digest(await fs.readFile(file)) !== hash) throw new Error('Unexpected edition of ' + id);
      files.set(id, file);
    }
    const real = await run('books', ['walden', 'darwin', 'frankenstein'], withOcr);
    const content = real.walden?.chapters.filter(c => c.type === 'content') || [];
    check('eighteen named chapters including shifted pages', content.length === 18 &&
      content[0].pageStart === 9 && content[16].pageStart === 326 && content[17].pageStart === 348);
    check('second bound work is preserved separately', real.frankenstein?.text.includes('Narrative of the Count O.') &&
      real.frankenstein.chapters.some(c => c.pageStart === 215));
    if (withOcr) {
      const pages = new Map(real.darwin.source.pages.map(p => [p.pageNumber, p.text]));
      // The source itself repeats a spread. Each occurrence must match
      // a separate, later passage, never the first hit in the entire book.
      let cursor = 0;
      let verified = 0;
      for (let n = 11; n <= 504; n++) {
        const text = normalizedNarrationText([{ text: pages.get(n) }]);
        const mid = Math.floor(text.length / 2);
        const passage = text.slice(Math.max(mid - 60, 0), mid + 60);
        const at = real.darwin.text.indexOf(passage, cursor);
        if (!passage || at === -1) {
          check('missing body passage at page ' + n, false);
          break;
        }
        cursor = at + passage.length;
        verified++;
      }
      check('494 distinct body page positions are present in order', verified === 494);
      check('selective OCR recovers the complete missing run', real.darwin.report.ocr?.recovered === '425-504' &&
        real.darwin.text.includes('endless forms most beautiful and most wonderful'));
    } else check('missing ending retains original', real.darwin?.retained);
  }
}

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-pdf-e2e-'));
  const file = path.join(root, 'output', 'playback-processing', 'pdf-fallback-' + Date.now() + '.json');
  try { await main(dir); }
  finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ withBooks, withOcr, checks, evidence }, null, 2) + '\n', { flag: 'wx' });
    console.log(file);
  }
  const failures = checks.filter(c => !c.pass).length;
  console.log('PDF fallback: ' + (checks.length - failures) + ' passed, ' + failures + ' failed');
  if (failures) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
