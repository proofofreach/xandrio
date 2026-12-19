// Local HTTP regression cases. A timeout can masquerade as an empty catalog,
// language aliases can hide or split editions, "all" can block a correction,
// and an upload can use English for identity lookup despite its EPUB language.
// A work key shared by two translations must not prevent adding both.
// Run with node scripts/verify-search-import-e2e.js. No provider credentials needed.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { createSyntheticImportEpub } = require('./lib/import-benchmark-fixtures');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xandrio-catalog-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.CACHE_DIR = path.join(dir, 'cache');
process.env.SEARCH_SOURCE_TIMEOUT_MS = '100';
process.env.XANDRIO_PREGENERATE_ON_IMPORT = 'false';
for (const directory of [process.env.DATA_DIR, process.env.CACHE_DIR]) fs.mkdirSync(directory);

fs.writeFileSync(path.join(process.env.DATA_DIR, 'settings.json'), JSON.stringify({
  operatorPolicy: { version: 1, acknowledgedAt: new Date().toISOString(), unverifiedSourcesEnabled: true }
}));

// Use the production routes, registry, ranking, job queue and importer.
// Replace external catalog requests only.
require('../lib/remote-fetch').requestRemote = async url => {
  const parsed = new URL(url);
  if (parsed.href === 'https://www.gutenberg.org/ebooks/4.epub') {
    return { response: new Response(fs.readFileSync(path.join(dir, 'english.epub'))), close() {} };
  }
  if (parsed.hostname === 'archive.org') {
    const title = 'Spanish Edition';
    const identifier = parsed.searchParams.get('q')?.includes('broken') ? 'broken' : 'fixture';
    if (parsed.pathname === '/metadata/broken') throw new Error('No metadata');
    const body = parsed.pathname === '/advancedsearch.php'
      ? { response: { docs: [{ identifier, title, creator: 'Fixture Author', language: ['spa'] }] } }
      : { files: [{ name: 'fixture.epub', format: 'EPUB', size: 2097152 }] };
    return { response: Response.json(body), close() {} };
  }
  if (parsed.hostname !== 'gutendex.com') throw new Error('Network disabled');
  const query = parsed.searchParams.get('search');
  if (['stalled', 'cached'].includes(query)) return new Promise(() => {});
  if (query === 'offline') throw new Error('Unavailable');
  const results = query === 'Slaugterhouse-Five' ? [] : query === 'Slaughterhouse-Five'
    ? [edition('en', 5, query, 'Kurt Vonnegut')]
    : ['fr-CA', '[fre] French', 'fra', 'eng'].map((language, index) => edition(language, index + 1));
  return { response: Response.json({ results }), close() {} };
};
const gutenberg = require('../lib/gutenberg');
const metadata = require('../lib/metadata-service');
const identities = [];
const corrections = [];
metadata.resolveOpenLibraryIdentity = async input => {
  identities.push(input.language);
  return { openLibraryWorkKey: '/works/OL1W', confidence: { level: 'medium', score: 0.8 } };
};
metadata.resolveSearchQueryCorrection = async input => {
  corrections.push(input.query);
  return { title: 'Slaughterhouse-Five', author: 'Kurt Vonnegut', openLibraryWorkKey: '/works/OL1W', language: 'eng' };
};
function edition(language, id, title = 'Synthetic Import Benchmark', author = 'Fixture Author') {
  return { id, title, authors: [{ name: author }], languages: [language],
    formats: { 'application/epub+zip': 'https://www.gutenberg.org/ebooks/' + id + '.epub' } };
}
gutenberg.isEnabled = () => true;
fs.writeFileSync(path.join(process.env.DATA_DIR, 'gutenberg-cache.json'), JSON.stringify({
  'fr:cached': { cachedAt: new Date().toISOString(), results: [
    { hash: 'pg-20', source: 'gutenberg', title: 'Cached Edition', author: 'Fixture Author', format: 'EPUB', language: 'fr' }
  ] }
}));
const server = http.createServer(require('../server').app);
const checks = [];
function check(name, passed, observed) {
  checks.push({ name, passed: Boolean(passed), observed });
  console.log(passed ? 'PASS' : 'FAIL', name, JSON.stringify(observed));
  if (!passed) process.exitCode = 1;
}

async function run() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const search = (query, language, source = 'gutenberg') => fetch(base + '/api/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, language, sources: [source] })
  }).then(response => response.json());

  const stalled = await search('stalled', 'en');
  check('timeout is not a successful empty search or a typo', stalled.sourceStatus?.gutenberg?.ok === false &&
    !corrections.includes('stalled'), { status: stalled.sourceStatus?.gutenberg, corrections: [...corrections] });
  const offline = await search('offline', 'en');
  check('provider errors reach the reader', offline.sourceStatus?.gutenberg?.ok === false &&
    !corrections.includes('offline'), offline.sourceStatus?.gutenberg);
  const cached = await search('cached', 'fr');
  check('timeout keeps cached editions and marks them as cached', cached.works?.length === 1 &&
    cached.sourceStatus?.gutenberg?.cached, cached.sourceStatus?.gutenberg);
  const spanish = await search('Spanish Edition', 'es', 'internetarchive');
  check('Archive language spa is Spanish', spanish.works?.[0]?.bestEdition?.language === 'es', spanish.works?.[0]?.bestEdition?.language);
  const broken = await search('broken', 'all', 'internetarchive');
  check('failed Archive metadata is not zero matches', broken.sourceStatus?.internetarchive?.ok === false,
    broken.sourceStatus?.internetarchive);
  const french = await search('Synthetic Import Benchmark', 'fr');
  const hashes = french.works?.flatMap(work => work.editions.map(item => item.hash)).sort();
  check('French aliases form one work without English editions', french.works?.length === 1 &&
    hashes?.join() === 'pg-1,pg-2,pg-3', hashes);
  const corrected = await search('Slaugterhouse-Five', 'all');
  check('all languages permits a validated spelling correction', corrected.works?.[0]?.title === 'Slaughterhouse-Five', corrected.searchCorrection);

  const file = await createSyntheticImportEpub(dir);
  fs.copyFileSync(file, path.join(dir, 'english.epub'));
  const root = path.join(dir, 'epub-source');
  const opf = path.join(root, 'OEBPS/content.opf');
  const template = fs.readFileSync(opf, 'utf8');
  async function uploadLanguage(language, filename = 'fixture.epub') {
    fs.writeFileSync(opf, template.replace('>en</dc:language>', '>' + language + '</dc:language>'));
    execFileSync('zip', ['-q', file, 'OEBPS/content.opf'], { cwd: root });
    const form = new FormData();
    form.append('epub', new Blob([fs.readFileSync(file)], { type: 'application/epub+zip' }), filename);
    const upload = await fetch(base + '/api/upload', { method: 'POST', body: form, headers: { Prefer: 'respond-async' } });
    return waitForImport(upload);
  }
  async function waitForImport(response) {
    if (response.status !== 202) throw new Error('Import did not start, HTTP ' + response.status);
    const { jobId } = await response.json();
    for (let attempt = 0; jobId && attempt < 300; attempt++) {
      const job = await (await fetch(base + '/api/download/' + jobId + '/status')).json();
      if (job.status !== 'running') return job;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Import did not complete');
  }
  identities.length = 0;
  const job = await uploadLanguage('fr-CA');
  const id = job?.result?.bookId;
  const playback = bookId => fetch(base + '/api/book/' + bookId + '?playback=1').then(response => response.json());
  const book = id && await playback(id);
  check('upload identity lookup uses the embedded language', identities.length === 1 && identities[0] === 'fr', [...identities]);
  check('playback reads three chapters and the same language', book?.book?.language === 'fr' && book?.chapters?.length === 3,
    { status: job?.status, language: book?.book?.language, chapters: book?.chapters?.length, error: job?.error });
  const translation = await uploadLanguage('deu');
  check('different languages with the same work key can coexist', translation.result?.book?.language === 'de' &&
    translation.result?.bookId !== id, translation.status);
  const repeat = await uploadLanguage('fra');
  check('same-language duplicate still points at the original', id && repeat.error?.existingBookId === id, repeat.status);

  const chinese = await uploadLanguage('zh-CN', '山海经 (方韬 译注).epub');
  const chinesePlayback = chinese.result?.bookId && await playback(chinese.result.bookId);
  check('Chinese multipart filenames survive import and playback',
    chinesePlayback?.book?.title === '山海经' && chinesePlayback.book.language === 'zh',
    { title: chinesePlayback?.book?.title, status: chinese.status });

  // Reopen a pre-fix upload with Latin-1 mojibake, without reimporting or changing its ID.
  const booksFile = path.join(process.env.DATA_DIR, 'books.json');
  const books = JSON.parse(fs.readFileSync(booksFile, 'utf8'));
  const legacy = books[chinese.result.bookId];
  legacy.title = Buffer.from('山海经').toString('latin1');
  legacy.uploadedFile = Buffer.from('山海经 (方韬 译注).epub').toString('latin1');
  fs.writeFileSync(booksFile, JSON.stringify(books));
  const restored = await playback(legacy.id);
  check('legacy upload recovers the Chinese title on its existing record',
    restored.book?.title === '山海经' && restored.book.id === legacy.id && restored.chapters?.length === 3,
    { title: restored.book?.title, chapters: restored.chapters?.length });

  const english = await search('Synthetic Import Benchmark', 'en');
  const edition = english.works?.[0]?.bestEdition;
  const download = await waitForImport(await fetch(base + '/api/download', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...edition, filename: 'english.epub' })
  }));
  const opened = download.result?.bookId && await playback(download.result.bookId);
  check('the English search result downloads and opens in the correct language',
    edition?.hash === 'pg-4' && opened?.book?.id === edition.hash && opened.book.language === 'en' &&
    opened.chapters?.length === 3, { status: download.status, language: opened?.book?.language, chapters: opened?.chapters?.length });
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
  const output = path.join(__dirname, '../output/server-performance/search');
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'import.json'), JSON.stringify(checks, null, 2) + '\n');
});
