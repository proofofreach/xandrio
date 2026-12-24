// Failures: an unrelated edition wins on first load or forced refresh; the
// recheck interval hides old mistakes; repair clobbers a working or curated
// cover, requests remote artwork, retries forever or changes book content.
// Use the actual EPUB parser, HTTP routes, cover cache and persistent store.
'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createSyntheticImportEpub } = require('./lib/import-benchmark-fixtures');

const checks = [];
const digest = data => createHash('sha256').update(data).digest('hex');
function jpeg(pattern) {
  return execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', pattern,
    '-frames:v', '1', '-c:v', 'mjpeg', '-threads', '1', '-f', 'image2pipe', '-']);
}
async function verify() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'edition-covers-'));
  const cache = path.join(root, 'cache');
  const db = path.join(root, 'books.json');
  const books = {};
  const read = async id => JSON.parse(await fs.readFile(db, 'utf8'))[id];
  const initialCheck = new Date(Date.now() - 120000).toISOString();
  const artwork = jpeg('testsrc2=size=800x1200:rate=1');
  const other = jpeg('testsrc=size=400x600:rate=1');
  const tiny = jpeg('testsrc2=size=160x240:rate=1');
  const blank = jpeg('color=c=0x333333:s=480x720');
  const cached = id => path.join(cache, id + '_cover.jpg');
  let server;
  try {
    await fs.mkdir(cache);
    Object.assign(process.env, { DATA_DIR: root, CACHE_DIR: cache, XANDRIO_TOKEN: 'cover-reader' });
    async function seed(id, image, source, fields = {}) {
      const dir = path.join(root, id);
      const epub = await createSyntheticImportEpub(dir);
      if (image) {
        const oebps = path.join(dir, 'epub-source', 'OEBPS');
        const opf = path.join(oebps, 'content.opf');
        const modern = id === 'epub3';
        const metadata = modern ? '' : '<meta name="cover" content="edition"/>';
        const property = modern ? ' properties="cover-image"' : '';
        await fs.writeFile(opf, (await fs.readFile(opf, 'utf8'))
          .replace('version="2.0"', modern ? 'version="3.0"' : 'version="2.0"')
          .replace('</metadata>', metadata + '</metadata>')
          .replace('<manifest>', '<manifest><item id="edition" href="art.jpg" media-type="image/jpeg"' + property + '/>'));
        await fs.writeFile(path.join(oebps, 'art.jpg'), image);
        execFileSync('zip', ['-qr', epub, 'OEBPS'], { cwd: path.dirname(oebps) });
      }
      const file = path.join(cache, id + '.epub');
      await fs.rename(epub, file);
      const hasCover = source !== null;
      if (hasCover) await fs.writeFile(cached(id), other);
      books[id] = {
        id, title: 'Synthetic Import Benchmark', author: 'Fixture Author', language: 'en',
        path: file, filename: path.basename(file), downloadSource: 'zlibrary',
        openLibraryWorkKey: '/works/OL123W', addedAt: initialCheck, chapterCount: 3,
        ...(hasCover ? { coverSource: source, coverCheckedAt: initialCheck, coverPath: cached(id) } : {}),
        ...fields
      };
    }
    await seed('new', artwork, null);
    await seed('epub3', artwork, null);
    await seed('work', artwork, 'openlibrary-work');
    await seed('search', artwork, 'selected-search-result', { openLibraryWorkKey: undefined });
    await seed('legacy', artwork, undefined);
    await seed('calibre', artwork, 'calibre', { downloadSource: 'calibre' });
    await seed('manual', artwork, 'manual');
    await seed('missing', null, 'openlibrary-work');
    await seed('broken', Buffer.from('broken'), 'openlibrary-search');
    await seed('tiny', tiny, 'google-books');
    await seed('blank', blank, 'gutenberg');
    await seed('fallback', null, null);
    for (const id of ['retry', 'forced', 'recent']) {
      const coverCheckedAt = id === 'retry' ? new Date(Date.now() - 8 * 864e5).toISOString() : initialCheck;
      await seed(id, blank, 'embedded', { coverCheckedAt, embeddedCoverChecked: true });
      await fs.writeFile(cached(id), blank);
    }
    await fs.writeFile(db, JSON.stringify(books));
    let remoteCalls = 0;
    const extractions = {};
    const service = require('../lib/cover-service');
    const extract = service.extractCover;
    service.extractCover = async (file, dest) => {
      const id = path.basename(file, '.epub');
      extractions[id] = (extractions[id] || 0) + 1;
      return extract(file, dest);
    };
    service.fetchCoverByOpenLibraryWorkKey = async (_, dest) => {
      remoteCalls++;
      await fs.writeFile(dest, other);
      return true;
    };
    require('../lib/remote-fetch').requestRemote = async () => { remoteCalls++; throw new Error('Offline test'); };
    const { app } = require('../server');
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    async function cover(id, options = 'size=original') {
      const response = await fetch(origin + '/api/cover/' + id + '?' + options,
        { headers: { authorization: 'Bearer cover-reader' }, signal: AbortSignal.timeout(10000) });
      assert.equal(response.status, 200, id);
      return Buffer.from(await response.arrayBuffer());
    }
    assert.equal(digest(await cover('new')), digest(artwork), 'first load must use exact edition');
    assert.equal((await read('new')).coverSource, 'embedded');
    assert.equal(digest(await cover('new', 'size=original&force=1')), digest(artwork));
    assert.equal(digest(await cover('epub3')), digest(artwork), 'EPUB 3 manifest cover must work without a legacy meta tag');
    assert.equal(remoteCalls, 0);
    checks.push('New EPUB and forced refresh use embedded artwork before network access');
    for (const id of ['work', 'search', 'legacy', 'missing', 'broken', 'tiny', 'blank']) {
      const before = await read(id);
      const original = digest(await fs.readFile(before.path));
      const refresh = await cover(id);
      assert.ok([digest(artwork), digest(other)].includes(digest(refresh)));
      for (let i = 0; i < 150 && (await read(id)).coverCheckedAt === initialCheck; i++) await delay(20);
      const updated = await read(id);
      assert.notEqual(updated.coverCheckedAt, initialCheck, 'existing cover must be checked once for ' + id);
      const repair = ['work', 'search', 'legacy'].includes(id);
      assert.equal(updated.coverSource, repair ? 'embedded' : before.coverSource, id);
      const expected = repair ? artwork : other;
      assert.equal(digest(await cover(id)), digest(expected), id);
      assert.equal(digest(await fs.readFile(cached(id))), digest(expected), id);
      assert.equal(digest(await fs.readFile(before.path)), original);
      assert.equal(updated.chapterCount, before.chapterCount);
      assert.equal(updated.language, 'en');
    }
    const displayed = await cover('work', '');
    assert.equal(digest(displayed), digest(await cover('new', '')));
    assert.notEqual(digest(displayed), digest(other));
    checks.push('Recently cached work, search and legacy artwork repaired, including the display copy',
      'Missing, invalid, undersized and blank images keep the previous artwork');
    for (const id of ['calibre', 'manual']) {
      assert.equal(digest(await cover(id)), digest(other));
      assert.equal((await read(id)).coverSource, id);
    }
    await delay(120);
    assert.equal(remoteCalls, 0);
    for (const id of ['work', 'search', 'legacy', 'missing', 'broken', 'tiny', 'blank']) {
      assert.equal(extractions[id], 1, 'one local check for ' + id);
    }
    assert.ok(!extractions.calibre && !extractions.manual);
    checks.push('Curated art is preserved, no repeated extractions or remote migration traffic');
    assert.equal(digest(await cover('fallback')), digest(other));
    assert.equal((await read('fallback')).coverSource, 'openlibrary-work');
    assert.equal(remoteCalls, 1);
    checks.push('Coverless new EPUB retains normal catalog fallback');
    assert.equal(digest(await cover('recent')), digest(blank));
    assert.equal(digest(await cover('forced', 'size=original&force=1')), digest(other), 'forced refresh must retry a blank scan');
    assert.equal((await read('forced')).coverSource, 'openlibrary-work');
    assert.equal(digest(await cover('retry')), digest(blank), 'serve cached scan during background refresh');
    for (let i = 0; i < 150 && (await read('retry')).coverSource === 'embedded'; i++) await delay(20);
    assert.equal(digest(await cover('retry')), digest(other), 'scheduled refresh must replace a blank scan');
    assert.equal(extractions.recent, undefined);
    assert.equal(remoteCalls, 3);
    checks.push('Blank embedded scans respect cooldown and recover on forced and weekly refresh');
    const output = path.join(__dirname, '../output/edition-covers');
    await fs.mkdir(output, { recursive: true });
    await fs.writeFile(path.join(output, 'report.json'), JSON.stringify({ checks, extractions, remoteCalls,
      embedded: digest(artwork), repaired: digest(await fs.readFile(cached('work'))) }, null, 2) + '\n');
    console.log(checks.length + ' passed, 0 failed');
  } finally {
    server?.closeAllConnections();
    server?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
