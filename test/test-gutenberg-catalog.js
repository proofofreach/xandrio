'use strict';

const assert = require('assert');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { CATALOG_URL, createGutenbergCatalog, primaryAuthor } = require('../lib/gutenberg-catalog');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-gutenberg-'));
  try {
    await fn(directory);
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${error.stack || error.message}`);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

const HEADER = 'Text#,Type,Issued,Title,Language,Authors,Subjects,LoCC,Bookshelves';
const ROWS = [
  '1342,Text,1998-06-01,Pride and Prejudice,en,"Austen, Jane, 1775-1817",Courtship -- Fiction; England -- Fiction,PR,',
  '105,Text,1994-02-01,Persuasion,en,"Austen, Jane, 1775-1817",,PR,',
  '22536,Text,2007-09-07,"Jane Austen, Her Life and Letters\r\nA Family Record",en,"Austen-Leigh, William, 1843-1921",,PR,',
  '17489,Text,2006-01-10,Les misérables Tome I: Fantine,fr,"Hugo, Victor, 1802-1885",,PQ,',
  '24264,Text,2008-01-12,紅樓夢,zh,"Cao, Xueqin, 1717?-1763",,PL,',
  '900,Sound,2003-01-01,Pride and Prejudice,en,"Austen, Jane, 1775-1817",,PR,',
  '4000,Text,2003-01-01,"The ""Quoted"" Tale",en,,,PR,'
];
const catalogFile = (rows = ROWS) => zlib.gzipSync([HEADER, ...rows].join('\r\n'));

function catalogAt(directory, options = {}) {
  const requests = [];
  const errors = [];
  const filePath = path.join(directory, 'catalog.csv.gz');
  const catalog = createGutenbergCatalog({
    filePath,
    fetchCatalog: async (url, destination) => {
      requests.push(url);
      await fs.writeFile(destination, await (options.body?.() ?? catalogFile()));
    },
    now: options.now,
    onError: error => errors.push(error.message)
  });
  return { catalog, requests, errors, filePath };
}
const ids = books => books.map(book => book.id);

(async () => {
  await test('searches titles and authors in the official catalog', async directory => {
    const { catalog, requests } = catalogAt(directory);
    const [first, second] = await Promise.all([
      catalog.search('pride and prejudice'), catalog.search('austen prejudice')
    ]);
    assert.deepStrictEqual(ids(first), [1342], 'an audio edition is not a book');
    assert.deepStrictEqual(ids(second), [1342], 'words can come from the title and the author');
    assert.deepStrictEqual(requests, [CATALOG_URL], 'searches share one download');
    assert.strictEqual(first[0].author, 'Jane Austen');
    assert.deepStrictEqual(ids(await catalog.search('jane austen')), [105, 1342, 22536],
      'books by an author come before books about them');
    assert.deepStrictEqual(ids(await catalog.search('les miserables')), [17489], 'accents are optional');
    assert.deepStrictEqual(ids(await catalog.search('樓夢')), [24264]);
    assert.deepStrictEqual(ids(await catalog.search('persuasion', { language: 'fr' })), []);
    assert.deepStrictEqual(ids(await catalog.search('persuasion', { language: 'all' })), [105]);
    assert.deepStrictEqual(ids(await catalog.search('udice')), [], 'a word matches from its start');
    assert.deepStrictEqual(ids(await catalog.search('  !! ')), []);
    const [record] = await catalog.search('family record');
    assert.strictEqual(record.title, 'Jane Austen, Her Life and Letters: A Family Record');
    assert.strictEqual((await catalog.search('quoted tale'))[0].title, 'The "Quoted" Tale');
  });

  await test('author names read naturally', () => {
    assert.strictEqual(primaryAuthor('Tolstoy, Leo, graf, 1828-1910'), 'Leo Tolstoy');
    assert.strictEqual(primaryAuthor('Homer, 751? BCE-651? BCE'), 'Homer');
    assert.strictEqual(primaryAuthor('Marcus Aurelius, Emperor of Rome, 121-180'), 'Marcus Aurelius');
    assert.strictEqual(primaryAuthor('Garnett, Constance, 1861-1946 [Translator]; Chekhov, Anton Pavlovich, 1860-1904'),
      'Anton Pavlovich Chekhov');
    assert.strictEqual(primaryAuthor('Wells, H. G. (Herbert George), 1866-1946'), 'H. G. Wells');
    assert.strictEqual(primaryAuthor(''), 'Unknown');
  });

  await test('an old catalog answers while its replacement downloads', async directory => {
    let clock = Date.now();
    let body = () => catalogFile();
    const state = catalogAt(directory, { now: () => clock, body: () => body() });
    await state.catalog.search('persuasion');
    clock += 8 * 24 * 60 * 60 * 1000;
    body = () => 'not a catalog';
    assert.deepStrictEqual(ids(await state.catalog.search('persuasion')), [105]);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.strictEqual(state.errors.length, 1);
    assert.deepStrictEqual(ids(await state.catalog.search('persuasion')), [105], 'a broken download changes nothing');
    assert.strictEqual(state.requests.length, 2, 'a failed refresh waits before the next one');
    assert.deepStrictEqual(await fs.readdir(directory), ['catalog.csv.gz']);

    clock += 2 * 60 * 60 * 1000;
    body = () => catalogFile([...ROWS, '9,Text,2026-01-01,New Arrival,en,,,,']);
    await state.catalog.search('persuasion');
    await new Promise(resolve => setTimeout(resolve, 50));
    // The new file carries the real time; a clock still days ahead would start
    // another download that writes while this directory is being removed.
    clock = Date.now();
    assert.deepStrictEqual(ids(await state.catalog.search('new arrival')), [9]);
  });

  await test('a missing catalog that cannot be downloaded is a failed search', async directory => {
    const { catalog } = catalogAt(directory, { body: () => { throw new Error('offline'); } });
    await assert.rejects(catalog.search('persuasion'), /offline/);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})();
