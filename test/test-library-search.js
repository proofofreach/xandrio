/**
 * Library search matching and the "do I already have this?" check on Add books.
 * Written before the module. Failure cases: a name in another word order or
 * with accents finds nothing; an edition is called owned because its title is
 * similar; a sequel is called another edition; a missing author matches all.
 *
 * Run: node test/test-library-search.js
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✗ ${name}\n    ${error.message}`);
  }
}

(async () => {
  const { matchesLibraryQuery, normalizeLibraryQuery, findOwnedEdition, findOtherEdition } = await import(
    pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'util', 'library-search.mjs')).href
  );
  const book = { id: 'h1', title: 'The Lighthouse Keeper’s Almanac', author: 'R. Voss' };
  const matches = (query, target = book) => matchesLibraryQuery(target, normalizeLibraryQuery(query));

  console.log('\n━━━ matching ━━━');
  test('title and author match in any case and any order', () => {
    assert.equal(matches('LIGHTHOUSE'), true);
    assert.equal(matches('voss almanac'), true);
    assert.equal(matches('  keep  '), true);
    assert.equal(matches('meridian'), false);
    assert.equal(matches('lighthouse calder'), false);
  });
  test('apostrophes and accents do not hide a book', () => {
    assert.equal(matches("keeper's"), true);
    assert.equal(matches('garcia', { title: 'Ficciones', author: 'Gabriel García Márquez' }), true);
    assert.equal(matches('三体', { title: '三体', author: '刘慈欣' }), true);
  });
  test('an empty query matches every book', () => {
    assert.equal(matches('   '), true);
    assert.equal(matches('', { title: null, author: undefined }), true);
  });

  console.log('\n━━━ owned editions ━━━');
  const books = [
    { id: 'pg-1', title: 'Dune', author: 'Frank Herbert' },
    { id: 'pg-2', title: 'Emma', author: 'Austen, Jane', openLibraryWorkKey: '/works/OL1W' }
  ];
  test('only the same edition identifier is an exact match', () => {
    assert.equal(findOwnedEdition(books, { hash: 'pg-1', title: 'Dune' })?.id, 'pg-1');
    assert.equal(findOwnedEdition(books, { hash: 'zz', title: 'Dune', author: 'Frank Herbert' }), null);
    assert.equal(findOwnedEdition(books, { title: 'Dune' }), null);
    assert.equal(findOwnedEdition(books, null), null);
  });
  test('the same work under another identifier is another edition', () => {
    assert.equal(findOtherEdition(books, { title: 'Dune (Dune Chronicles, Book 1)', author: 'Herbert, Frank' })?.id, 'pg-1');
    assert.equal(findOtherEdition(books, { title: 'Emma: A Novel', author: 'Jane Austen' })?.id, 'pg-2');
    assert.equal(findOtherEdition(books, { title: 'Different name', author: 'Someone', openLibraryWorkKey: 'OL1W' })?.id, 'pg-2');
  });
  test('sequels, other authors and unknown authors are not another edition', () => {
    assert.equal(findOtherEdition(books, { title: 'Dune Messiah', author: 'Frank Herbert' }), null);
    assert.equal(findOtherEdition(books, { title: 'Dune', author: 'Someone Else' }), null);
    assert.equal(findOtherEdition(books, { title: 'Dune', author: 'Unknown' }), null);
    assert.equal(findOtherEdition(books, { title: 'Emma', author: 'Jane Austen', openLibraryWorkKey: 'OL9W' }), null);
    assert.equal(findOtherEdition(
      [{ id: 'a', title: 'Foundation: Part One', author: 'Isaac Asimov' }],
      { title: 'Foundation: The Collected Stories', author: 'Isaac Asimov' }
    ), null);
  });

  console.log(`\nLibrary search: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch(error => {
  console.error(error);
  process.exit(1);
});
