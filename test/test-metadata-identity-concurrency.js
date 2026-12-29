#!/usr/bin/env node
// Open Library identity searches run concurrently but must select exactly what
// the sequential resolver selected: same work, same matchedFrom, same warnings.

const { buildOpenLibrarySearches, resolveOpenLibraryIdentity } = require('../lib/metadata-service');

let passed = 0;
let failed = 0;

function test(condition, message) {
  if (condition) {
    passed++;
    console.log(`  PASS ${message}`);
  } else {
    failed++;
    console.error(`  FAIL ${message}`);
  }
}

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const input = { title: 'The Hobbit [retail]', author: 'J. R. R. Tolkien', isbn: '9780547928227' };
const hobbit = { key: '/works/OL1W', title: 'The Hobbit', author_name: ['J. R. R. Tolkien'], edition_key: ['OL1M'] };

// Every search returns the same equally scored work, so the winner is decided
// purely by search order. Later searches answer first to expose reordering.
function searchService({ failing = new Set() } = {}) {
  const state = { inflight: 0, maxInflight: 0, started: [] };
  const queries = buildOpenLibrarySearches(input).map(search => search.q);
  state.fetchImpl = async url => {
    const q = new URL(url).searchParams.get('q');
    state.started.push(q);
    state.inflight++;
    state.maxInflight = Math.max(state.maxInflight, state.inflight);
    await new Promise(resolve => setTimeout(resolve, 10 + (queries.length - queries.indexOf(q)) * 15));
    state.inflight--;
    if (failing.has(q)) return { ok: false, status: 503, async json() { return {}; } };
    return { ok: true, async json() { return { docs: [hobbit] }; } };
  };
  return state;
}

(async () => {
  console.log('\n--- Open Library identity search concurrency ---');
  const searches = buildOpenLibrarySearches(input);
  test(searches.length >= 4, `fixture exercises several searches (${searches.length})`);

  const sequential = searchService();
  const sequentialResult = await resolveOpenLibraryIdentity(input, {
    lookupImpl: publicLookup, fetchImpl: sequential.fetchImpl, searchConcurrency: 1
  });
  const concurrent = searchService();
  const started = Date.now();
  const concurrentResult = await resolveOpenLibraryIdentity(input, {
    lookupImpl: publicLookup, fetchImpl: concurrent.fetchImpl
  });
  const concurrentMs = Date.now() - started;

  test(sequential.maxInflight === 1, 'searchConcurrency 1 keeps the sequential baseline');
  test(concurrent.maxInflight === 2, `default runs two searches at once (max ${concurrent.maxInflight})`);
  test(concurrent.started.join('|') === sequential.started.join('|'), 'searches start in the same priority order');
  test(JSON.stringify(concurrentResult) === JSON.stringify(sequentialResult),
    'concurrent resolution selects the identical identity, matchedFrom and warnings');
  test(concurrentResult.matchedFrom === 'isbn', 'ties still resolve to the earliest search');

  const failing = new Set([searches[0].q, searches[2].q]);
  const sequentialFailures = searchService({ failing });
  const concurrentFailures = searchService({ failing });
  const sequentialFailureResult = await resolveOpenLibraryIdentity(input, {
    lookupImpl: publicLookup, fetchImpl: sequentialFailures.fetchImpl, searchConcurrency: 1
  });
  const concurrentFailureResult = await resolveOpenLibraryIdentity(input, {
    lookupImpl: publicLookup, fetchImpl: concurrentFailures.fetchImpl
  });
  test(JSON.stringify(concurrentFailureResult) === JSON.stringify(sequentialFailureResult) &&
    concurrentFailureResult.warnings.length >= 2,
  'failed searches report the same warnings in the same order');
  test(concurrentFailureResult.matchedFrom === searches[1].matchedFrom,
    'the earliest successful search still wins after failures');

  // The audiobook jacket can use an exact title and author immediately.
  // Keep the slower request open until the resolver cancels it.
  const other = Promise.withResolvers();
  const stalled = Promise.withResolvers();
  const jacket = resolveOpenLibraryIdentity({ title: hobbit.title, author: input.author }, {
    lookupImpl: publicLookup, preferExactCover: true,
    fetchImpl: async (url, { signal }) => {
      if (new URL(url).searchParams.get('q').includes('Tolkien')) {
        await stalled.promise;
        return Response.json({ docs: [{ ...hobbit, cover_i: 123 }] });
      }
      stalled.resolve();
      signal.addEventListener('abort', () => other.resolve('cancelled'));
      await other.promise;
      return Response.json({ docs: [] });
    }
  });
  const timer = setTimeout(() => other.resolve('timeout'), 1500);
  const direct = await jacket;
  test(direct.coverId === 123 && direct.confidence.level === 'high' && await other.promise === 'cancelled',
    'exact audiobook jacket cancels the slower title-only fallback');
  clearTimeout(timer);

  const fallback = await resolveOpenLibraryIdentity({ title: hobbit.title, author: input.author }, {
    lookupImpl: publicLookup, preferExactCover: true,
    fetchImpl: async url => Response.json({ docs: [new URL(url).searchParams.get('q').includes('Tolkien')
      ? { ...hobbit, author_name: ['Wrong Writer'], cover_i: 999 }
      : { ...hobbit, cover_i: 123 }] })
  });
  test(fallback.coverId === 123 && fallback.matchedFrom === 'title',
    'a conflicting author must not win because its picture arrived first');

  const works = [
    { title: 'Screwtape Letters', author_name: ['C. S. Lewis'] },
    { title: 'The Screwtape Letters', author_name: ['G. H. Lewis'], cover_i: 333 },
    { title: 'Screwtape Letters 2', author_name: ['C. S. Lewis'], cover_i: 444 },
    { title: 'The Screwtape Letters', author_name: ['C. S. Lewis'], cover_i: 555 }
  ];
  const candidate = { title: 'Screwtape Letters', author: 'C.S. Lewis' };
  const catalog = { lookupImpl: publicLookup, fetchImpl: async () => Response.json({ docs: works }) };
  const artwork = await resolveOpenLibraryIdentity(candidate, { ...catalog, preferExactCover: true });
  test(artwork.coverId === 555, 'missing initial article can use the matching jacket, never another writer or volume');
  test(!(await resolveOpenLibraryIdentity(candidate, catalog)).coverId,
    'an artwork preference cannot change normal metadata ranking');
  const wrong = await resolveOpenLibraryIdentity(candidate, { ...catalog, preferExactCover: true,
    fetchImpl: async () => Response.json({ docs: works.slice(1, 3) }) });
  test(wrong.confidence.level !== 'high', 'a matching surname or numbered sequel alone cannot supply artwork');

  const shelley = { title: 'Frankenstein', author: 'Mary Shelley' };
  const misspelling = { ...shelley, title: 'Frankenstain' };
  const original = { title: shelley.title, author_name: [shelley.author], cover_i: 601 };
  const spelling = (peers, docs = [original], item = misspelling, page = []) =>
    resolveOpenLibraryIdentity(item, {
      lookupImpl: publicLookup, preferExactCover: true, jacketBatch: { peers }, authorCovers: new Map(),
      fetchImpl: async url => Response.json({ docs: new URL(url).searchParams.get('q').startsWith('author:') ? docs : page })
    });
  const corrected = await spelling([shelley]);
  test(corrected.coverId === 601 && corrected.confidence.level === 'high',
    'a long title with one vowel changed needs both the credited recording and the author catalog');
  test((await spelling([shelley], [original], misspelling, [{ ...original, title: misspelling.title, cover_i: 602 }])).coverId === 602,
    'an exact edition beats a similar work by the same writer');
  const ambiguous = [
    ['no other recording', spelling([])],
    ['wrong peer author', spelling([{ ...shelley, author: 'Percy Shelley' }])],
    ['different language', spelling([{ ...shelley, language: 'fi' }], [original], { ...misspelling, language: 'en' })],
    ['numbered recording', spelling([{ ...shelley, volume: 1 }])],
    ['changed title scope', spelling([shelley], [{ ...original, subtitle: 'Book 2' }])],
    ['uncertain credit order', spelling([shelley], [original], { ...misspelling, unordered: true })],
    ['competing title', spelling([shelley], [original, { ...original, title: 'Frankenstoin', cover_i: 603 }])],
    ['known title without artwork', spelling([shelley], [original], misspelling, [{ title: misspelling.title, author_name: [shelley.author] }])],
    ['another author', spelling([shelley], [{ ...original, author_name: ['Percy Shelley'] }])],
    ['short name', spelling([{ ...shelley, title: 'Dracula' }], [{ ...original, title: 'Dracula' }], { ...shelley, title: 'Dracola' })],
    ['changed consonant', spelling([shelley], [original], { ...shelley, title: 'Frankensteim' })],
    ['second spelling error', spelling([shelley], [original], { ...shelley, title: 'Frenkenstain' })],
    ['volume suffix', spelling([shelley], [original], { ...misspelling, title: 'Frankenstain 2' })]
  ];
  for (const [reason, result] of ambiguous) {
    test(!(await result).coverId, 'no borrowed jacket for ' + reason);
  }

  const volume = { title: 'Legends of Dune Book 3 The Battle of Corrin', author: 'Brian Herbert, Kevin J. Anderson' };
  const series = { title: 'The Battle of Corrin', author_name: ['Kevin J. Anderson', 'Brian Herbert'], cover_i: 610 };
  const edition = { title: 'The Battle of Corrin (Legends of Dune, Book 3)', cover_i: 611 };
  const volumeCover = (change, item = volume) => resolveOpenLibraryIdentity(item, {
    lookupImpl: publicLookup, preferExactCover: true, jacketBatch: { peers: [] },
    fetchImpl: async url => Response.json({ docs: new URL(url).searchParams.get('q').includes('title:"The Battle of Corrin"')
      ? [{ ...series, editions: { docs: [{ ...edition, ...change }] } }] : [] })
  });
  const named = await volumeCover({});
  test(named.coverId === 611 && !named.alternateCoverId, 'use only the exact numbered edition when the series is listed first');
  const short = { title: 'Dawn of the Dreadfuls', author: 'Jane Austen and Steve Hockensmith' };
  const full = { title: 'Pride and Prejudice and Zombies: Dawn of the Dreadfuls' };
  const book = { title: 'Pride and Prejudice and Zombies', subtitle: short.title, author_name: ['Steve Hockensmith'], cover_i: 612 };
  const subCover = (peers, page = [book], item = short) => resolveOpenLibraryIdentity(item, {
    lookupImpl: publicLookup, preferExactCover: true, jacketBatch: { peers },
    fetchImpl: async () => Response.json({ docs: page })
  });
  test((await subCover([full])).coverId === 612, 'an independently listed full title corroborates an exact subtitle and named coauthor');
  test((await subCover([full], [book, { title: short.title, author_name: ['Jane Austen'], cover_i: 613 }])).coverId === 613,
    'a direct title match wins over a corroborated subtitle');
  for (const [reason, value] of [
    ['wrong number', volumeCover({ title: edition.title.replace('3', '2') })],
    ['wrong series', volumeCover({ title: edition.title.replace('Legends', 'Children') })],
    ['wrong writer', volumeCover({ author_name: ['Frank Herbert'] })],
    ['incompatible language', volumeCover({ language: ['fra'] }, { ...volume, language: 'en' })],
    ['missing edition artwork', volumeCover({ cover_i: null })],
    ['extra qualifier', volumeCover({ subtitle: 'Study Guide' })],
    ['subtitle without a peer', subCover([])],
    ['numbered peer', subCover([{ ...full, volume: 2 }])],
    ['conflicting full byline', subCover([{ ...full, author: 'Another Writer' }])],
    ['uncredited author', subCover([full], [{ ...book, author_name: ['Steven Hocken'] }])],
    ['ambiguous release order', subCover([full], [book], { ...short, unordered: true })],
    ['incompatible peer language', subCover([{ ...full, language: 'fr' }], [book], { ...short, language: 'en' })],
    ['competing series', subCover([full, { title: 'Other Series: ' + short.title }], [book, { ...book, title: 'Other Series' }])]
  ]) test(!(await value).coverId, 'no inferred series artwork for ' + reason);

  const slowService = searchService();
  const slowStarted = Date.now();
  await resolveOpenLibraryIdentity(input, { lookupImpl: publicLookup, fetchImpl: slowService.fetchImpl, searchConcurrency: 1 });
  const sequentialMs = Date.now() - slowStarted;
  test(concurrentMs < sequentialMs * 0.75,
    `concurrent searches finish sooner (${concurrentMs} ms vs ${sequentialMs} ms sequential)`);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
