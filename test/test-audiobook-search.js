'use strict';

// Exercise discovery from the remote HTTP boundary. Change the catalog's
// indexing, file order and availability independently of the query.
const assert = require('node:assert/strict');
const remote = require('../lib/remote-fetch');
const { searchRelevance, matchBook } = require('../lib/audiobook-selection');
const { buildCatalogSearchResponse } = require('../lib/catalog-search');
let respond;
remote.requestRemote = async (url, options) => {
  options.signal.throwIfAborted();
  return { response: Response.json(await respond(new URL(url), options)), close() {} };
};
const { discover } = require('../lib/torbox-audiobooks');

const catalog = { manifestUrl: 'https://books.example/manifest.json', catalogId: 'books' };
function recording(id, name, filenames = [name]) {
  return { id, hash: id.toString(16).padStart(40, '0'), name, download_type: 'torrent',
    download_present: true, download_finished: true,
    files: filenames.map((title, i) => ({ name: 'Set/' + title + '.m4b', id: i, size: 400 * 1024 ** 2 })) };
}

async function search(query, rows, {
  source = 'account', index, book, cached = true, onProgress, onDetail, expectedWarnings = []
} = {}) {
  const terms = { account: [], catalog: [] }, streams = [], errors = [];
  const lookup = async (provider, term) => {
    terms[provider].push(term);
    if (source !== provider && source !== 'both') return [];
    return index ? index(term, rows, provider) : rows;
  };
  respond = async (url, { body }) => {
    const path = decodeURIComponent(url.pathname);
    const ok = data => ({ success: true, data });
    if (path.endsWith('/downloads/search')) return ok(await lookup('account', url.searchParams.get('query')));
    if (path.startsWith('/catalog/audiobook/')) {
      const term = path.split('search=')[1].replace(/\.json$/, '');
      return { metas: (await lookup('catalog', term)).map(({ id, name }) => ({ id: String(id), name })) };
    }
    if (path.startsWith('/stream/audiobook/')) {
      const id = parseInt(path.split('/').pop(), 10);
      streams.push(id);
      await onDetail?.(id);
      return { streams: [{ infoHash: rows.find(row => row.id === id).hash }] };
    }
    if (path.endsWith('/torrents/checkcached')) {
      const { hashes } = JSON.parse(body);
      return ok(cached ? rows.filter(row => hashes.includes(row.hash)) : []);
    }
    errors.push(path);
    throw new Error('Unexpected source operation');
  };
  const progress = [];
  const config = { apiKey: 'test-only', catalogs: source === 'account' ? [] : [catalog] };
  const answer = await discover(config, { query, book, onProgress(results) { progress.push(results); onProgress?.(results); } });
  assert.deepEqual(errors, []);
  assert.deepEqual(answer.warnings, expectedWarnings, query);
  for (const calls of Object.values(terms)) {
    assert.equal(new Set(calls).size, calls.length, 'one request per distinct lookup');
    assert(calls.length <= 5, 'bounded fragment searches');
  }
  assert(streams.length <= 10 && new Set(streams).size === streams.length, 'bounded, deduplicated details');
  return { ...answer, progress, terms, streams };
}

const dune = ['Dune', 'Dune Messiah', 'Children of Dune', 'God Emperor of Dune', 'Heretics of Dune', 'Chapterhouse: Dune'];
const author = 'Frank Herbert';
function setOf(series, titles, credit = author, format = 'The Complete ' + series, prefix = '') {
  return recording(1, format + ' - ' + credit, titles.map((title, i) => prefix + (i + 1) + '. ' + title));
}
const singles = dune.map((title, i) => recording(i + 2, title + ' - ' + author, [title])).reverse();
const set = setOf('Dune', dune);
const sources = ['account', 'catalog', 'both'];
let passed = 0, failed = 0;
async function check(label, test) {
  try { await test(); passed++; }
  catch (error) {
    if (failed++ < 10) console.error('FAIL', label, error.message.slice(0, 450));
  }
}
async function run() {
  await check('hide only the unusable release before choosing an edition or publishing a preview', async () => {
    const ready = recording(205, 'The Garden - Mira Reed');
    const index = [
      [201, 'Empty Pages - Mira Reed', 0], [202, 'Shared Title - Mira Reed', 0],
      [203, 'Shared Title - Mira Reed', null], [204, 'Different Book - Mira Reed', 1],
      [205, ready.name, 0], [206, 'Signed Edition - Mira Reed', 12], [207, 'Signed Edition - Mira Reed', 1]
    ];
    const hash = n => n.toString(16).padStart(40, '0');
    respond = async url => {
      if (url.hostname === 'api.knaben.org') return { hits: index.map(([n, title, seeders]) =>
        ({ title, seeders, categoryId: [1003000], hash: hash(n) })) };
      if (url.pathname.endsWith('/torrents/checkcached')) return { success: true, data: [ready] };
      if (url.pathname.endsWith('/downloads/search')) return { success: true, data: [] };
      throw new Error('Unexpected network operation');
    };
    const frames = [];
    const answer = await discover({ apiKey: 'test-only', catalogs: [] }, {
      query: 'Mira Reed', indexes: ['knaben'], canRequest: hashValue => hashValue !== hash(206),
      onProgress: rows => frames.push(rows)
    });
    assert.deepEqual(answer.warnings, []);
    assert.deepEqual(answer.results.map(x => x.hash), [ready.hash], 'a cache hit needs no peers');
    assert.deepEqual(answer.requests.map(x => x.hash).sort(), [203, 204, 207].map(hash));
    assert(frames.length && frames.every(rows => !rows.some(r => r.needsRequest &&
      (r.seeders === 0 || r.hash === hash(206)))), 'partial results respect the same availability rules');
  });
  await check('previously saved release labels can find artwork without editing the library', async () => {
    const { createRecordingIndex } = require('../lib/audiobook-editions');
    const saved = Object.freeze({ id: 'recording-' + 'a'.repeat(32), title: 'C.S. Lewis - Mere Christianity - iTunes',
      author: '', recordingKey: 'one' });
    const index = await createRecordingIndex({})([saved]);
    const row = index.get('one');
    assert.deepEqual([row.title, row.author], ['Mere Christianity', 'C.S. Lewis']);
    assert.equal(row.recordingId, saved.id);
  });
  const fifth = 'Harry Potter and the Order of the Phoenix';
  const narrated = recording(45, fifth + ' - J.K. Rowling', [fifth + ' - Read by Stephen Fry/' + fifth]);
  const related = recording(46, 'The Tales of Max Carrados - Read by Stephen Fry - Ernest Bramah');
  const alternate = recording(47, fifth + ' - J.K. Rowling (Read by Jim Dale)');
  const zip = { ...recording(48, 'Harry Potter 1-7 Read by Stephen Fry Enhanced Edition - J.K. Rowling'),
    files: [{ id: 1, name: 'set.zip', size: 1000 }] };
  for (const source of sources) await check([source, 'verified folder credit'], async () => {
    const query = 'Harry Potter Stephen Fry';
    const { results, requests, unavailable } = await search(query, [related, alternate, zip, narrated], { source });
    assert.deepEqual(results.filter(row => searchRelevance(query, row)).map(row => row.id), [45]);
    assert.equal(results[0].narrator, 'Stephen Fry');
    assert.equal(results[0].author, 'J.K. Rowling');
    assert.equal(results.find(row => row.id === 46).author, 'Ernest Bramah');
    assert.equal(requests.length, 0);
    if (source !== 'account') assert.equal(unavailable[0]?.reason, 'zip');
  });
  await check('no credit borrowed from another title, URL, artwork or conflicting audio', async () => {
    const rows = ['Another Book - Read by Lane West/The Quiet City', 'The Quiet City - Read by https://bad.example/The Quiet City',
      'The Quiet City - Read by Lane West/The Quiet City - Read by Jesse Brown', 'The Quiet City'].map((file, i) =>
      recording(50 + i, 'The Quiet City - Mira Reed', [file]));
    rows[3].files.push({ id: 2, name: 'The Quiet City - Read by Lane West/artwork.jpg', size: 1000 });
    const { results } = await search('The Quiet City Lane West', rows);
    assert.equal(results.length, rows.length);
    assert(results.every(row => !row.narrator));
  });
  await check('a ZIP from another narrator cannot explain a missing edition', async () => {
    const { unavailable } = await search('Harry Potter Jim Dale', [zip], { source: 'catalog' });
    assert(!unavailable.some(row => row.reason === 'zip'));
  });
  await check('title-only catalog lookup can find a narrator in the audio path', async () => {
    const { results } = await search('Harry Potter Stephen Fry', [narrated, related],
      { source: 'catalog', index: term => term === 'Harry Potter' ? [narrated] : term === 'Stephen Fry' ? [related] : [] });
    assert.deepEqual(results.map(row => [row.title, row.narrator]), [[fifth, 'Stephen Fry']]);
  });
  // The series is also the first book. An exact match on that title must
  // not hide the other five. No part of discovery may depend on row order.
  for (const source of sources) {
    for (const kind of ['singles', 'set', 'reversed set']) {
      const rows = kind === 'singles' ? singles : [kind === 'set' ? set : { ...set, files: [...set.files].reverse() }];
      for (const [query, target] of [
        ...dune.map((title, i) => [title, i]),
        ['Dune Children of Dune', 2], ['Dune: Children', 2], ['heretics dune', 4],
        ['DUNE — MESSIAH', 1], ['  Dune  Messiah  (Frank Herbert) ', 1], ['Frank Herbert Children of Dune', 2],
        ['God Emperor Dune Herbert', 3], ['CHAPTERHOUSE DUNE', 5], ['Children', 2]
      ]) await check([source, kind, query], async () => {
        const { results } = await search(query, rows, { source });
        assert.equal(results[0]?.title, dune[target]);
        assert(searchRelevance(query, results[0]) > 0, 'first result should be a direct match');
        assert(results.every(row => !row.recommended), 'manual searches never recommend an edition for import');
        if (query === 'Dune' || kind === 'singles') assert.equal(results.length, dune.length);
        if (kind !== 'singles' && query === 'Dune') assert.deepEqual(results.map(r => r.volume), [1, 2, 3, 4, 5, 6]);
        if (source === 'both') assert(results.every(row => row.source === 'torbox'));
      });
    }
    for (const [query, target] of [['Dune 5', 5], ['Dune #5', 5], ['Dune book 05', 5], ['Dune volume V', 5],
      ['Dune book five', 5], ['Dune fifth book', 5], ['Dune 5th book', 5], ['Dune Vol. V', 5],
      ['Dune, Book #05', 5], ['Book 5 Dune', 5], ['Dune Book 5 Heretics', 5], ['Dune 9', 0], ['Dune book 3 Messiah', 0],
      ['Dune Wrong Title', 0], ['Children of Another Dune', 0]]) {
      await check([source, 'volume', query], async () => {
        const { results } = await search(query, [set], { source });
        if (!target) return assert.deepEqual(results.map(r => r.title), []);
        assert.equal(results[0]?.volume, target);
        assert.deepEqual(results.filter(r => searchRelevance(query, r) > 0).map(r => r.volume), [target]);
      });
    }
    // Provider only returns the container for an independent search of
    // the series name. The app cannot assume the query hit is a volume.
    for (const [series, titles, query, expected] of [
      ...dune.map((title, i) => ['Dune', dune, title, i + 1]),
      ['Dune', dune, 'Dune God Emperor', 4], ['Dune', dune, 'God Emperor Dune', 4], ['Dune', dune, 'Dune Heretics', 5],
      ['Dune', dune, 'Dune Chapterhouse', 6], ['Dune', dune, 'Dune Messiah by Frank Herbert', 2],
      ['Dune', dune, 'God Emperor of Dune by Herbert', 4],
      ['Dune', dune, 'Dune Children of Dune', 3], ['Dune', dune, 'Dune Book 5', 5],
      ['Quiet City', ['Quiet City and the River', 'Quiet City and the Sea'], 'Quiet City and the Sea', 2],
      ['The Deep', ['Edge of the Deep', 'River Beyond the Deep'], 'Edge of the Deep', 1],
      ['Meridian', ['River of Meridian', 'Dark Stars of Meridian'], 'Dark Stars of Meridian', 2],
      ['Quiet City', ['Quiet City and the River', 'Quiet City and the Sea'], 'Sea Quiet City', 2],
      ['Silver Road', ['Storm of Silver Road', 'Dark Stars of Silver Road'], 'Dark Stars of Silver Road', 2],
      ['Song of the Sky', ['Song of the Sky: North', 'Song of the Sky: South'], 'Song of the Sky: South', 2],
      ['The Glass Mountain', ['The Glass Mountain and the Rain', 'The Glass Mountain and the Wind'], 'The Glass Mountain and the Wind', 2],
      ['星海', ['星海：黎明', '星海：遠方'], '星海：遠方', 2]
    ]) await check([source, 'only indexed under', series, query], async () => {
      const { results, terms } = await search(query, [setOf(series, titles)], {
        source, index: (term, rows) => term.toLowerCase() === series.toLowerCase() ? rows : []
      });
      assert.equal(results[0]?.volume, expected, JSON.stringify(terms));
      assert(results.every(row => row.author === author));
    });
    await check([source, 'fallback only returns proven matches'], async () => {
      const { results, requests } = await search('Dune Galaxy', [set, singles[0]], {
        source, index: (term, rows) => term === 'Dune' ? rows : []
      });
      assert.deepEqual([...results, ...requests], []);
    });
    const noisy = Array.from({ length: 24 }, (_, i) => recording(100 + i, 'Side Story ' + i + ' - Nina Bell'));
    for (const wanted of [singles[3], set]) {
      await check([source, 'rank before limiting', wanted.name], async () => {
        const { results } = await search('Children of Dune', [...noisy, wanted], { source });
        assert.equal(results[0]?.title, dune[2]);
      });
    }
    for (const book of [{ title: dune[2], author }, { title: dune[2], author: 'Another Person' },
      { title: 'Dune Children of Dune', author }]) {
      await check([source, 'linked', book], async () => {
        const { results } = await search(book.title, [set], { source, book });
        const strict = matchBook(book, { title: dune[2], author }) === 'strong';
        assert.deepEqual(results.map(row => [row.volume, row.recommended]), strict ? [[3, true]] : []);
      });
    }
  }
  // Vary the size of the series name, where it appears in a title,
  // and every combination of optional articles in the typed title.
  for (const series of ['Meridian', 'Silver Road', 'Pale Blue Planet', 'Islands of the Dawn']) {
    for (const lead of [true, false]) {
      const title = piece => lead ? series + ' and the ' + piece : piece + ' of ' + series;
      const titles = [title('River'), title('Garden'), title('Order of the Stars'), title('Silver Star')];
      const bundle = setOf(series, titles);
      for (const and of ['', 'and', '&']) for (const article of ['', 'the']) for (const of of ['of', 'opf', '']) {
        const query = [series, and, article, 'Order', of, 'Stars'].filter(Boolean).join(' ');
        await check([lead, query], async () => {
          const { results } = await search(query, [bundle]);
          assert.equal(results[0]?.volume, 3);
          assert.deepEqual(results.filter(row => searchRelevance(query, row) > 0).map(row => row.volume), [3]);
        });
      }
    }
  }
  for (const [query, title] of [['Dune', 'Duneland'], ['Herbert', 'Herbertson'], ['Moon', 'Moonlight'],
    ['Red Dawn 2', 'Red Dawn 12'], ['Rise of Earth', 'Rise of Mars'], ['Café', 'Cafeteria']]) {
    await check([query, title], async () => assert.equal(searchRelevance(query, { title }), 0));
  }
  for (const source of sources) {
    await check([source, 'unrelated volume set cannot crowd out the desired volume'], async () => {
      const other = { ...setOf('Dune', ['Dune North', 'Dune South'], 'Another Writer'), id: 42, hash: '4'.repeat(40) };
      const { results } = await search('Dune Children of Dune', [other, set], { source });
      assert.equal(results[0].title, 'Children of Dune');
      assert(results.every(row => row.author === author));
    });
    await check([source, 'series present only in declared metadata'], async () => {
      const books = ['The Eye of the World', 'The Great Hunt', 'The Dragon Reborn'];
      const wheel = setOf('Wheel of Time', books, 'Robert Jordan', 'The Complete Wheel of Time Series', 'Book ');
      const { results } = await search('Wheel of Time Great Hunt', [wheel], { source });
      assert.equal(results[0]?.title, books[1]);
      assert.equal(searchRelevance('Wheel of Time', results[2]) > 0, true);
    });
    await check([source, 'no content-free volume substitution'], async () => {
      const chapters = setOf('Meridian', ['Meridian Chapter 1', 'Meridian Chapter 2']);
      const { results } = await search('Meridian', [chapters], { source });
      assert.deepEqual(results.map(row => row.title), []);
    });
  }
  // A strict phrase-only source reveals whether the search reached
  // the container. No fixture here recognizes the original full query.
  for (const series of ['Meridian', 'Quiet City', 'Pale Blue Planet', 'Islands of the Dawn', 'O’Brien’s Road']) {
    const titles = ['River', 'Gold', 'Order of the Stars'].map(title => series + ' and the ' + title);
    const bundle = setOf(series, titles, 'J. K. Winter');
    for (const [piece, volume] of [['3', 3], ['#02', 2], ['Book Three', 3], ['3rd book', 3], ['Volume III', 3], ['Book 3 Stars', 3],
      ['River', 1], ['Stars', 3], ['Order Stars', 3], ['Order of Stars', 3], ['and the River', 1]]) {
      const query = series + ' ' + piece;
      await check(['strict index', query], async () => {
        const { results, terms } = await search(query, [bundle], {
          index: (term, rows) => term.toLowerCase() === series.toLowerCase() ? rows : []
        });
        assert.equal(results[0]?.volume, volume, JSON.stringify(terms));
        assert(searchRelevance(query, results[0]) > 0);
      });
    }
    for (const query of ['Order Stars ' + series, series + ' 3 Order Stars', 'Stars ' + series,
      'JK Winter ' + series + ' Order of Stars', series + ' Order of Stars by Winter, J. K.']) {
      await check(['field order', query], async () => {
        const { results } = await search(query, [bundle]);
        assert.equal(results[0]?.volume, 3);
        assert(searchRelevance(query, results[0]) > 0);
      });
    }
  }
  // A catalog which only indexes a complete series will not correct a bad
  // split for us. Cross different series lengths and internal connectors
  // with the same titles, queries and file naming conventions.
  const subtitles = ['Stone', 'First Snow', 'East Wind', 'Court of the Ravens', 'Silver River', 'Return to the City'];
  for (const series of ['Lantern', 'Amber Lantern', 'High Amber Lantern', 'Kings of the Sea',
    'Beyond the Violet Horizon', 'Sky and Stone']) {
    for (const style of ['prefix', 'suffix', 'standalone']) {
      const titles = subtitles.map(title => style === 'standalone' ? title :
        style === 'prefix' ? series + ' and the ' + title : title + ' of ' + series);
      const bundle = setOf(series, titles, 'Alex Allen', 'The Complete ' + series, 'Book ');
      for (const [i, title] of subtitles.entries()) {
        const part = title.replace(' the ', ' ');
        const volume = i + 1;
        for (const query of [series + ' ' + part, part + ' ' + series, series + ': ' + part,
          series + ' book ' + volume, '#' + volume + ' ' + series, series + ' book ' + volume + ' ' + part,
          series + ' ' + part + ' by Alex Allen']) {
          await check(['series-only catalog', style, query], async () => {
            const { results, terms } = await search(query, [bundle], {
              source: 'catalog', index: (term, rows) => term.toLowerCase() === series.toLowerCase() ? rows : []
            });
            assert.equal(results[0]?.volume, volume, JSON.stringify(terms.catalog));
            assert(searchRelevance(query, results[0]) > 0);
          });
        }
      }
    }
  }
  for (const [word, title] of [['of', 'Order of the Stars'], ['and', 'Clouds and the Stars'],
    ['in', 'Light in the Dark'], ['to', 'Road to the Stars']]) {
    const mutations = new Set();
    for (let i = 0; i <= word.length; i++) {
      mutations.add(word.slice(0, i) + 'p' + word.slice(i));
      if (i && i < word.length) mutations.add(word.slice(0, i - 1) + word[i] + word[i - 1] + word.slice(i + 1));
    }
    const titles = ['River', 'Garden', title].map(piece => 'Meridian and the ' + piece);
    const bundle = setOf('Meridian', titles);
    for (const mutation of mutations) {
      const query = 'Meridian ' + title.replace(' ' + word + ' the ', ' ' + mutation + ' ');
      await check(['single connector edit', query], async () => {
        const { results } = await search(query, [bundle]);
        assert.deepEqual(results.filter(item => searchRelevance(query, item)).map(item => item.volume), [3]);
      });
    }
  }
  await check('an unresponsive catalog cannot block the account fallback', async () => {
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(resolve, 3000);
    try {
      const { results, terms } = await search('Dune Messiah', [set], { source: 'both',
        async index(term, rows, provider) {
          if (provider === 'catalog') await promise;
          if (provider === 'account' && term === 'Dune') { resolve(); return rows; }
          return [];
        }
      });
      assert.equal(results[0]?.volume, 2, JSON.stringify(terms));
    } finally { clearTimeout(timer); }
  });
  await check('publish the complete ready list while a second source is still running', async () => {
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(resolve, 1500);
    try {
      const { progress } = await search('Frank Herbert', singles, { source: 'both',
        async index(term, rows, provider) {
          if (provider === 'account') return rows;
          await promise;
          return [];
        },
        onProgress(rows) { if (rows.length === singles.length) resolve(); }
      });
      assert.deepEqual(progress.at(-1).map(row => row.title).sort(), [...dune].sort());
    } finally { clearTimeout(timer); }
  });
  await check('publish a set from an account lookup before the next phrase returns', async () => {
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(resolve, 1000);
    try {
      const { progress } = await search('Dune Messiah', [set], {
        async index(term, rows) {
          if (term === 'Dune') return rows;
          if (term === 'Messiah') await promise;
          return [];
        },
        onProgress: items => { if (items[0]?.volume === 2) resolve(); }
      });
      assert.equal(progress[0]?.[0]?.volume, 2);
    } finally { clearTimeout(timer); }
  });
  await check('a partial title match does not override an ambiguous track order', async () => {
    const row = recording(14, 'Meridian and the River - Nina Bell');
    row.files = ['Book III - Chapter 01', 'Book IV - Chapter 02', 'Synopsis'].map((name, id) =>
      ({ id, name: name + '.mp3', size: 100000 }));
    const { results, requests } = await search('Meridian River', [row], { source: 'both' });
    assert.deepEqual([...results, ...requests], []);
  });
  await check('no twelve-row cutoff on already verified downloads', async () => {
    const ready = Array.from({ length: 40 }, (_, i) => recording(i + 10, 'Story ' + i + ' - ' + author));
    const { results } = await search(author, ready);
    assert.equal(results.length, 40);
  });
  // A volume title can differ from the series name by just an article.
  // Preserve numeric order for a broad search even across the display limit.
  for (const count of [4, 5, 8, 14, 59, 60, 61, 75, 99]) {
    const titles = Array.from({ length: count }, (_, i) => i === 13 ? 'The Nightfall' : 'Nightfall Case ' + (i + 1));
    const bundle = setOf('Nightfall', titles, 'Marie Ann', 'Nightfall Series', 'Book ');
    for (const source of ['account', 'catalog']) {
      bundle.files.reverse();
      for (const query of ['Nightfall', 'Nightfall book ' + count, '#' + count + ' Nightfall', titles.at(-1)]) {
        await check(['display limit', count, source, query], async () => {
          // An alias for the whole series keeps the other books visible,
          // with the literal title first. A distinct full title narrows it.
          const narrow = query === titles.at(-1) && query !== 'The Nightfall';
          const { results } = await search(query, [bundle], {
            source, index: (term, rows) => term.toLowerCase() === 'nightfall' ? rows : [],
            expectedWarnings: !narrow && count > 60 ? ['Showing the first 60 ready audiobooks. Try a more specific title.'] : []
          });
          const order = Array.from({ length: count }, (_, i) => i + 1);
          if (query !== 'Nightfall') order.unshift(order.pop());
          assert.deepEqual(results.map(row => row.volume), order.slice(0, narrow ? 1 : 60));
        });
      }
    }
  }
  await check('single completed book with artwork', async () => {
    const single = recording(3, 'The Complete Guide to Maps - Nina Bell');
    single.files.push({ name: 'Set/cover.jpg', size: 5000, id: 50 });
    assert.equal((await search('Maps', [single])).results.length, 1);
  });
  await check('set with artwork', async () => {
    const withJacket = { ...set, files: [...set.files, { name: 'Set/cover.jpg', size: 5000, id: 50 }] };
    const { results } = await search('Dune', [withJacket]);
    assert.equal(results.length, 6);
    assert(results.every(item => item.files.length === 1 && item.files[0].ext === 'm4b'));
  });
  // Separately vary the catalog's release label, the file convention,
  // and the presence of non-audio companions in that release.
  for (const [series, books] of [['Dune', dune], ['Quiet City', ['Quiet City and the River',
    'Quiet City and the Sea', 'Quiet City and the Garden']]]) {
    for (const source of ['account', 'catalog']) {
      for (const label of [series + ' Series', series + ' (Books 1-' + books.length + ')',
        series + ' Complete', 'The Complete ' + series, series + ' Series (Complete)',
        'The Complete ' + series + ' Updated With Improved Binaural Surround 128kps']) {
        for (const stem of ['', series + ' ']) {
          const row = recording(1, label + ' - ' + author, books.map((title, i) => stem + '0' + (i + 1) + ' - ' + title));
          row.files.push(...row.files.map(f => ({ ...f, id: f.id + 40, name: f.name.slice(0, -4) + '.epub' })));
          await check([source, label, stem, 'paired ebooks'], async () => {
            const { results } = await search(series + ' book 3', [row], { source });
            assert.equal(results[0]?.title, books[2]);
            assert.equal(results.length, books.length);
            assert(results.every(r => r.files.length === 1 && r.files[0].ext === 'm4b'));
          });
        }
      }
    }
    const count = books.length;
    const numbered = setOf(series, books, author, series + ' Series');
    const dated = recording(27, 'The ' + series + ' Saga - Fully Chaptered - ' + author,
      books.map((title, i) => (1965 + i) + ' - ' + title));
    for (const query of [series, series + ' series']) {
      await check(['broad title', query], async () => {
        const { results, terms } = await search(query, [dated, numbered], { source: 'catalog',
          index: term => term.toLowerCase() === series.toLowerCase() ? [dated]
            : term.toLowerCase() === series.toLowerCase() + ' series' ? [numbered] : []
        });
        assert.equal(results.length, count, JSON.stringify(terms));
        assert(results.every(r => r.id === numbered.id && searchRelevance(query, r)));
      });
    }
    for (const query of [series + ' 3', series + ' book three', series + ' vol. III', '3rd book ' + series, series + ' #3']) {
      await check(['numbered series hidden by unplayable releases', query], async () => {
        const duplicate = { ...dated, hash: '1'.repeat(40), id: 97 };
        const { results, terms } = await search(query, [dated, duplicate, numbered], { source: 'catalog',
          index: term => term.toLowerCase() === series.toLowerCase() ? [dated, duplicate]
            : term.toLowerCase() === series.toLowerCase() + ' series' ? [numbered] : []
        });
        assert.equal(results[0]?.volume, 3, JSON.stringify(terms));
        assert.equal(results.length, count);
      });
    }
    for (const [label, files] of [[series + ' (Books 1-' + (count + 1) + ')', numbered.files],
      [series + ' Series', [...numbered.files, { name: 'Other.epub', id: 52, size: 5000 }]],
      [series + ' Series', numbered.files.map(f => ({ ...f, name: f.name.replace('Set/', 'Set/Other ') }))],
      [series + ' Series', dated.files]]) {
      await check(['ambiguous set', label], async () => {
        const { results } = await search(series, [{ ...numbered, name: label + ' - ' + author, files }]);
        assert.deepEqual(results, []);
      });
    }
  }
  await check('a main result and an edition under the subtitle are both accessible', async () => {
    const full = 'Quiet City and the River';
    const series = setOf('Quiet City', [full, 'Quiet City and the Sea']);
    const alternative = recording(77, full + ' - ' + author);
    const { results } = await search('Quiet City River', [series, alternative], {
      index: term => term === 'River' ? [alternative] : [series]
    });
    assert.deepEqual(results.map(r => r.id).sort(), [1, 1, 77]);
  });
  await check('container without playable volumes cannot block a subtitle', async () => {
    const movies = setOf('Quiet City', ['Quiet City Chapter 1', 'Quiet City Chapter 2']);
    const alternative = recording(77, 'Quiet City and the River - ' + author);
    const { results } = await search('Quiet City River', [movies, alternative], { source: 'catalog',
      index: term => term === 'River' ? [alternative] : term === 'Quiet City' ? [movies] : []
    });
    assert.deepEqual(results.map(r => r.id), [77]);
  });
  // Individual releases often carry a numbered series field next to the
  // title. A catalog label is search evidence, never a set selection.
  for (const [series, title] of [['The Wheel of Time', 'The Great Hunt'], ['A Song of Ice and Fire', 'A Clash of Kings'],
    ['Quiet City', 'Blue Skies']]) {
    for (const label of [title + ' (' + series + ', 2)', title + ' (' + series + ', Book 2)',
      title + ' [' + series + ' #2]', title + ': ' + series + ', Book 2', title + ' (' + series + ' 2) (Chapterized)',
      series + ' 02 - ' + title, series + ' Book II: ' + title]) {
      const wrong = recording(11, 'Other Story (' + series + ', 3) - Nina Bell');
      const right = recording(12, label + ' - Nina Bell');
      for (const query of [series + ' ' + title, title + ' ' + series, series + ' 2', series + ' book two']) {
        await check(['labeled standalone', label, query], async () => {
          const { results } = await search(query, [wrong, right], { source: 'catalog' });
          assert.equal(results[0]?.id, right.id);
          assert.equal(results[0].volume, undefined, 'no invented set membership');
          assert.deepEqual(results.filter(item => searchRelevance(query, item)).map(item => item.id), [right.id]);
        });
      }
    }
  }
  for (const [series, title] of [['A Song of Ice and Fire', 'A Clash of Kings'], ['Quiet City', 'The Sea'],
    ['The Long Road', 'The Wind'], ['Meridian', 'Dark Stars']]) {
    await check(['a slow set must not block a standalone title', series, title], async () => {
      const broken = [1, 2, 3].map(id => recording(id, series + ' (Books 1-3) - Nina Bell', ['Archive']));
      const exact = recording(47, title + ' (' + series + ', Book 2) - Nina Bell');
      const { promise, resolve } = Promise.withResolvers();
      const timer = setTimeout(resolve, 1300);
      try {
        const { results, progress, terms } = await search(series + ' ' + title, [...broken, exact], {
          source: 'catalog',
          index: term => term.toLowerCase() === title.toLowerCase() ? [exact] : broken,
          onDetail: id => id !== exact.id ? promise : undefined,
          onProgress: items => { if (items.some(item => item.id === exact.id)) resolve(); }
        });
        assert.equal(results[0]?.id, exact.id, JSON.stringify(terms));
        assert(progress.some(items => items[0]?.id === exact.id), 'the title should stream before slower sets');
      } finally { clearTimeout(timer); }
    });
  }
  for (const name of ['Emerald Valley 1+2+3', 'Emerald Valley 1-7', 'Emerald Valley books 1 through 7', 'Emerald Valley Vols. 1 to 7',
    'Emerald Valley (Books 1 - 7)', 'Emerald Valley - Complete Series', 'The Complete Emerald Valley',
    'Emerald Valley Complete', 'Emerald Valley (Complete)', 'Emerald Valley Series (Complete)']) {
    await check(['avoid requesting a whole collection', name], async () => {
      const { requests } = await search('Emerald Valley', [recording(1, name + ' - ' + author)], { source: 'catalog', cached: false });
      assert.deepEqual(requests, []);
    });
  }
  await check('a subtitle indexed only as a second search can have many verified recordings', async () => {
    const title = 'Quiet City and the River';
    const rows = Array.from({ length: 6 }, (_, i) => recording(i + 1, title + ' - ' + author));
    const { results } = await search('Quiet City River', rows, {
      index: (term, rows) => term === 'River' ? rows : []
    });
    assert.equal(results.length, rows.length);
  });
  await check('an author credit copied from the title cannot block volume discovery', async () => {
    const bad = recording(45, 'Quiet City and the River - Quiet City');
    const books = setOf('Quiet City', ['Quiet City and the River', 'Quiet City and the Sea']);
    const dated = recording(78, 'The Quiet City Saga - Fully Chaptered - ' + author);
    const { results } = await search('Quiet City', [bad, books, dated], { source: 'both',
      index: (term, rows, provider) => provider === 'account' ? [bad] :
        term === 'Quiet City' ? [dated]
          : term === 'Quiet City series' ? [books] : []
    });
    assert.deepEqual(results.filter(r => r.volume).map(r => r.volume), [1, 2]);
  });
  for (const source of sources) {
    for (const query of ['Dune 5', 'Dune #5', 'Dune book five', 'Dune volume V']) {
      await check([source, query, 'unrelated titles share only the book number'], async () => {
        const wrong = Array.from({ length: 18 }, (_, i) => recording(i + 100, 'Unrelated ' + i + ', Book 5 - Nina Bell'));
        const { results, requests } = await search(query, [...wrong, set], { source });
        assert.equal(results[0]?.volume, 5);
        assert.deepEqual(results.map(r => r.volume), [5, 1, 2, 3, 4, 6]);
        assert.deepEqual(requests, []);
      });
    }
  }
  await check('a volume number alone cannot surface unrelated requests', async () => {
    const { requests } = await search('Dune book 5', [recording(27, 'Other Adventures Book 5 - Nina Bell'),
      recording(3, 'Heretics of Dune - Frank Herbert')], { source: 'catalog', cached: false });
    assert.deepEqual(requests.map(r => r.title), ['Heretics of Dune']);
  });
  await check('no request for an unverified set', async () => {
    const { requests } = await search('Dune', [set], { source: 'catalog', cached: false });
    assert.deepEqual(requests, []);
  });
  for (const [query, target] of [['Dune Children of Dune', 2], ['Dune Messiah (Frank Herbert)', 1],
    ['Heretics Dune', 4], ['Harry Potter Order of Phoenix', 6]]) {
    await check(['ebook', query], async () => {
      const titles = [...dune, 'Harry Potter and the Order of the Phoenix', 'Harry Potter and the Goblet of Fire'];
      const results = titles.map((title, i) => ({ title, author: i < 6 ? author : 'J. K. Rowling', format: 'EPUB',
        source: i === target ? 'zlibrary' : 'standardebooks', size: '1 MB', hash: String(i) })).reverse();
      const response = await buildCatalogSearchResponse({ query, results });
      assert.equal(response.works[0].title, titles[target]);
      assert.notEqual(response.searchIntent.kind, 'author');
    });
  }
  for (const [query, target] of [['Dune: Children', 2], ['Dune Children', 2], ['Dune God Emperor', 3],
    ['Frank Herbert God Emperor Dune', 3], ['Harry Potter Order of Phoenix', 6], ['JK Rowling Harry Potter Order of Phoenix', 6]]) {
    await check(['competing author and preferred source', query], async () => {
      const titles = [...dune, 'Harry Potter and the Order of the Phoenix', 'A Mislabelled Edition'];
      const results = titles.map((title, i) => ({ title, author: i === 7 ? query : i < 6 ? author : 'J. K. Rowling',
        format: 'EPUB', source: i === target ? 'zlibrary' : 'standardebooks', size: '1 MB', hash: String(i) }));
      const response = await buildCatalogSearchResponse({ query, results });
      assert.equal(response.works[0].title, titles[target]);
      assert.equal(response.searchIntent.kind, 'title');
      assert.equal(response.works.filter(row => row.isBestMatch).length, 1);
    });
  }
  for (const [query, title] of [['Dune', 'Dune'], ['The Odyssey', 'The Odyssey'],
    ['Dune God Emperor', 'God Emperor of Dune'], ['Harry Potter Order of Phoenix', 'Harry Potter and the Order of the Phoenix'],
    ['Quiet City River', 'Quiet City and the River'], ['海边', '海边']]) {
    for (const reverse of [true, false]) {
      await check(['complete title outranks commentary from preferred source', query, reverse], async () => {
        const results = [title, 'Reading ' + query, query + ': A Reading Guide', 'Stories about ' + title, title + ' Explained']
          .map((name, i) => ({ title: name, author: i ? 'Other Writer' : 'Original Writer', format: 'EPUB',
            source: i ? 'standardebooks' : 'zlibrary', size: '1 MB', hash: String(i) }));
        const response = await buildCatalogSearchResponse({ query, results: reverse ? results.reverse() : results });
        assert.equal(response.works[0].title, title);
        assert(response.works[0].isBestMatch);
        assert.equal(response.recommended.title, title);
        assert.equal(response.works.filter(work => work.isBestMatch).length, 1);
      });
    }
  }
  console.log(passed + ' passed, ' + failed + ' failed');
  if (failed) process.exitCode = 1;
}
run().catch(error => { console.error(error); process.exitCode = 1; });
