'use strict';

const assert = require('node:assert/strict');
const { describeRelease, recordingCredit, recordingPeers, recordingJacket, jacketCredit, matchBook, matchAudioRelease, audioFiles, seriesVolumes, searchRelevance } = require('../lib/audiobook-selection');
const fifth = { title: 'Harry Potter and the Order of the Phoenix', author: 'J.K. Rowling' };
for (const title of ['harry potter order of phoenix', 'Harry Potter & the Order of Phoenix',
  'Order of the Phoenix', 'Order of Phoenix', 'Harry Potter', 'J.K. Rowling', 'Harry Potter order opf phoenix']) {
  assert(searchRelevance(title, fifth) > 0, title);
}
assert(searchRelevance(fifth.title, fifth) > searchRelevance('harry potter order of phoenix', fifth));
assert.equal(searchRelevance('Harry Potter Goblet of Fire', fifth), 0);
assert.equal(searchRelevance('Harry Potter order of phoen', fifth), 0);
assert.equal(searchRelevance('Harry Potter order of phoennix', fifth), 0);
assert.equal(searchRelevance('Harry Potter order opf moon', fifth), 0);
assert.equal(searchRelevance('Harry Potter phoenix order', fifth), 0);
assert.equal(searchRelevance('It', { title: 'A Quiet City' }), 0);
assert.equal(searchRelevance('A', { title: 'The Long Road' }), 0);
assert(searchRelevance('海边', { title: '海边' }) > 0);
assert.equal(matchBook({ title: 'Harry Potter order of Phoenix' }, fifth), null, 'search never relaxes edition identity');
const work = { title: 'On Art and the Inner Life', author: 'Thomas Fisher', language: 'en' };
const edition = work.title + ' Linked to the Bible and Illustrated';
const offered = describeRelease({ name: 'St. Thomas Fisher - ' + edition });
const singleFile = [{ name: 'Title/' + edition + '.m4b' }];
assert.equal(matchBook(work, offered), null, 'a longer title alone is insufficient');
assert.equal(matchAudioRelease(work, offered, singleFile), 'strong');
assert.equal(matchAudioRelease(work, describeRelease({ name: edition + ' - Saint Thomas Fisher' }), singleFile), 'strong');
assert.equal(matchAudioRelease(work, offered, [{ name: work.title + '.m4b' }]), null);
assert.equal(matchAudioRelease(work, offered, [...singleFile, ...singleFile]), null);
for (const replacement of [{ author: '' }, { author: 'Thomas Clark' }, { language: 'de' }]) {
  assert.equal(matchAudioRelease(work, { title: edition, author: work.author, ...replacement }, singleFile), null);
}
for (const suffix of [' Book 2 Illustrated', ' Part 2', ' and Other Stories', ' Study Guide', ' Revised Edition']) {
  const title = work.title + suffix;
  assert.equal(matchAudioRelease(work, { title, author: work.author }, [{ name: title + '.m4b' }]), null);
}
const spoken = { ...fifth, narrator: 'Stephen Fry', series: 'Harry Potter', volume: 5 };
for (const query of ['Harry Potter Stephen Fry', 'Stephen Fry Harry Potter', 'Stephen Fry', 'Harry Potter read by Stephen Fry',
  'Harry Potter narrated by Stephen Fry', 'Harry Potter book 5 Stephen Fry', 'Order of Phoenix Stephen Fry']) {
  assert(searchRelevance(query, spoken) > 0, query);
}
for (const query of ['Harry Potter Jim Dale', 'Dune Stephen Fry', 'Harry Potter book 4 Stephen Fry',
  'Harry Potter Stephen Fryer', 'Harry Potter Jim Stephen Fry']) assert.equal(searchRelevance(query, spoken), 0, query);
assert.equal(searchRelevance('Harry Potter Stephen Fry', fifth), 0);
assert.equal(searchRelevance('Harry Potter Stephen Fry', { title: 'Another Book', narrator: 'Stephen Fry' }), 0);
for (const name of ['The Quiet City - Read by Anne-Marie West - Mira Reed', 'The Quiet City (Narrated by Anne-Marie West) - Mira Reed',
  'The Quiet City - Mira Reed - Narrated by Anne-Marie West.m4b', 'The Quiet City Read by Anne-Marie West Enhanced Edition - Mira Reed']) {
  const { title, author, narrator } = describeRelease({ name });
  assert.deepEqual([title, author, narrator], ['The Quiet City', 'Mira Reed', 'Anne-Marie West'], name);
}
for (const [name, expected, writer, reader = ''] of [
  ['C.S. Lewis - The Great Divorce - iTunes AudioBook', 'The Great Divorce', 'C.S. Lewis'],
  ['C.S. Lewis - Mere Christianity - iTunes', 'Mere Christianity', 'C.S. Lewis'],
  ['C.S. Lewis - Screwtape Letters (Read by John Cleese)', 'Screwtape Letters', 'C.S. Lewis', 'John Cleese'],
  ['C.S. Lewis - Space Trilogy', 'Space Trilogy', 'C.S. Lewis'],
  ['Nora Bell - Eleanor Trent in 90 Minutes', 'Eleanor Trent in 90 Minutes', 'Nora Bell'],
  ['Nora Bell - Aristotle in 90 minutes', 'Aristotle in 90 minutes', 'Nora Bell'],
  ['Aristotle in 90 Minutes - Nora Bell', 'Aristotle in 90 Minutes', 'Nora Bell'],
  ['Nora Bell by Eleanor Trent', 'Nora Bell', 'Eleanor Trent'],
  ['J. R. R. Tolkien — The Hobbit [MP3]', 'The Hobbit', 'J. R. R. Tolkien'],
  ['The Hobbit - J.R.R. Tolkien - iTunes AudioBook', 'The Hobbit', 'J.R.R. Tolkien'],
  ['C.S. Lewis by Mira Reed', 'C.S. Lewis', 'Mira Reed'],
  ['C.S. Lewis - J.R.R. Tolkien', 'C.S. Lewis', 'J.R.R. Tolkien'],
  ['Learning iTunes - Mira Reed', 'Learning iTunes', 'Mira Reed'],
  ['The Quiet City - Mira Reed - A Sequel', 'The Quiet City - Mira Reed - A Sequel', '']
]) {
  const release = Object.freeze(describeRelease({ name }));
  const credit = recordingCredit(release);
  assert.deepEqual([credit.title, credit.author, release.narrator], [expected, writer, reader], name);
  assert.equal(release.name, name);
}
assert.equal(describeRelease({ name: 'C.S. Lewis - Space Trilogy', author: 'Mira Reed' }), null);
const explicit = describeRelease({ name: 'C.S. Lewis - Space Trilogy - iTunes AudioBook', author: 'Mira Reed' });
assert.equal(recordingCredit(explicit).author, 'Mira Reed');
const catalogCredit = { title: 'C.S. Lewis', author: 'Mira Reed', name: 'C.S. Lewis - Mira Reed', source: 'stremio' };
assert.deepEqual(recordingCredit(catalogCredit), { title: catalogCredit.title, author: catalogCredit.author });
assert.equal(describeRelease({ name: 'C.S. Lewis - Space Trilogy', author: 'Space Trilogy' }).title, 'C.S. Lewis');
// Cover credits can recover a filename's field boundaries. They cannot
// change the title, author, files or volume used by the import verifier.
for (const [name, title, author, coverTitle = title] of [
  ['CS Lewis Out of the Silent Planet - The Space Trilogy - book 1',
    'Out of the Silent Planet - The Space Trilogy - book 1', 'C.S. Lewis', 'Out of the Silent Planet'],
  ['Perelandra CS Lewis', 'Perelandra', 'C.S. Lewis'],
  ['CS Lewis - El le&oacute;n, la bruja y el ropero [audible]', 'El león, la bruja y el ropero', 'C.S. Lewis'],
  ['CS Lewis - The tales of Narnia', 'The tales of Narnia', 'C.S. Lewis'],
  ['CS Lewis That Hideous Strength - The Space Trilogy - book 3',
    'That Hideous Strength - The Space Trilogy - book 3', 'C.S. Lewis', 'That Hideous Strength'],
  ['CS Lewis Perelandra - The Space Trilogy - book 2',
    'Perelandra - The Space Trilogy - book 2', 'C.S. Lewis', 'Perelandra'],
  ['Hästen och hans pojke, C.S Lewis (Narnia)', 'Hästen och hans pojke', 'C.S. Lewis'],
  ['Silvertronen, CS Lewis (Narnia)', 'Silvertronen', 'C.S. Lewis'],
  ['JRR Tolkien - The Hobbit [MP3]', 'The Hobbit', 'J.R.R. Tolkien'],
  ['C.S. Lewis - Velho ja leijona - Äänikirja (Finnish)', 'Velho ja leijona', 'C.S. Lewis'],
  ['C.S. Lewis - Kaspianin matka maailman aariin (Finnish)', 'Kaspianin matka maailman aariin', 'C.S. Lewis'],
  ['The Lost City - Mira Reed - Audible', 'The Lost City', 'Mira Reed'],
  ['Fields-of-Glass-by-Mira-Reed-audio-book', 'Fields of Glass', 'Mira Reed'],
  ['The Fountainhead - Ayn Rand - 2007 (miok) [Audiobook] (Classic)', 'The Fountainhead', 'Ayn Rand'],
  ['Mira Reed - The Quiet City - A Sequel', 'Mira Reed - The Quiet City - A Sequel', ''],
  ['The Quiet City - Book 3', 'The Quiet City', 'Book 3', 'The Quiet City - Book 3'],
  ['A Life of C.S. Lewis', 'A Life of C.S. Lewis', ''],
  ['An Evening with CS Lewis', 'An Evening with CS Lewis', ''],
  ['The Biography of JRR Tolkien', 'The Biography of JRR Tolkien', ''],
  ['CS Lewis by Mira Reed', 'CS Lewis', 'Mira Reed'],
  ['US History in Ten Minutes', 'US History in Ten Minutes', '']
]) {
  const raw = describeRelease({ name });
  const release = Object.freeze({ ...raw, catalog: 'knaben', source: 'catalog' });
  const credit = recordingCredit(release);
  assert.deepEqual(credit, { title, author }, name);
  assert.equal(jacketCredit(credit).title, coverTitle, name);
  assert.deepEqual(release, { ...raw, catalog: 'knaben', source: 'catalog' });
}
const authority = Object.freeze({ title: 'Harry Potter and the Order of the Phoenix', author: 'J. K. Rowling' });
const missing = { title: 'Harry Potter Order of the Phoenix', author: '' };
assert.deepEqual(jacketCredit(missing, [authority]), authority);
assert.deepEqual(jacketCredit(missing, [authority, { ...authority, author: 'Other Writer' }]), missing);
assert.deepEqual(jacketCredit({ ...missing, author: 'Other Writer' }, [authority]), { ...missing, author: 'Other Writer' });
assert.equal(jacketCredit({title: 'The City', author: ''}, [{title: 'The City', author: 'Mira Reed'}]).author, '');
assert.equal(jacketCredit({title: 'The Lost Book Vol 2', author: ''}, [{title: 'The Lost Book Vol 3', author: 'Mira Reed'}]).author, '');
assert.equal(jacketCredit({ ...missing, language: 'el' }, [{ ...authority, language: 'en' }]).author, '');
assert.deepEqual(jacketCredit({ title: 'Ayn Rand', author: 'Atlas Shrugged' },
  [{ title: 'Anthem', author: 'Ayn Rand' }]), { title: 'Atlas Shrugged', author: 'Ayn Rand' });
assert.equal(recordingCredit({ title: 'CS Lewis', author: 'Tales', name: 'CS Lewis - Tales', source: 'stremio' }).title, 'CS Lewis');
// A title repeated on the wrong side of an index separator is not an
// independent author credit when the add-on identifies that same work.
const twin = { name: 'Homage to Catalonia -- George Orwell (Audiobook, Mp3)', source: 'catalog' };
Object.assign(twin, describeRelease(twin));
const bothWays = { title: 'George Orwell', author: 'Homage to Catalonia', source: 'catalog' };
const trusted = { title: 'Homage to Catalonia', author: 'George Orwell', source: 'stremio' };
const jacketWith = (...others) => recordingJacket(twin, recordingCredit(twin), recordingPeers([twin, ...others]));
assert.deepEqual(jacketWith(bothWays, trusted), { title: trusted.title, author: trusted.author });
assert.equal(jacketWith(bothWays, trusted, { ...bothWays, source: 'stremio' }).author, '');
assert.equal(jacketWith(bothWays, { ...trusted, source: 'catalog' }).author, '');
assert.equal(twin.author, '');
function groupedCredits(names) {
  const listings = names.map(name => typeof name === 'string'
    ? { ...describeRelease({ name }), source: 'catalog' } : name);
  const peers = recordingPeers(listings);
  return listings.map(item => recordingJacket(item, recordingCredit(item), peers));
}
const gatsby = groupedCredits(['The Great Gatsby - F. Scott Fitzgerald (Unabridged)',
  'F. Scott Fitzgerald - The Great Gatsby', 'The Great Gatsby - F. Scott Fitzgerald (BBC 1998)']);
assert(gatsby.every(row => row.unordered), 'two mirrored filename credits cannot resolve their own order');
assert.equal(gatsby[2].author, 'F. Scott Fitzgerald');
for (const [title, author, names] of [
  ['The Martian', 'Andy Weir', ['The Martian - Andy Weir - Chapterized',
    'The Martian - Andy Weir - Audible Audiobook MP3 CBR 64k', 'The Martian by Andy Weir 2013 [160kbps]']],
  ['Frankenstein', 'Mary Shelley', ['Mary Shelley - Frankenstein - Äänikirja (Finnish)',
    'Mary Shelley - 1818 - Frankenstein - Norsk Lydbok', 'Frankenstein by Mary Shelley - BBC Radio - SeymourDAC']],
  ['Jane Eyre', 'Charlotte Bronte', ['Jane Eyre - Charlotte Bronte (Unabridged - Naxos)', 'Jane Eyre by Charlotte Bronte']],
  ['Brave New World', 'Aldous Huxley', ['Aldous Huxley - Brave New World - AudioBook - MP3 - Slimoo',
    'Brave New World [BBC] By Aldous Huxley ABEE', { source: 'catalog', title: 'Brave New World',
      author: 'Aldous Huxley', name: 'Brave New World Aldous Huxley 2008 miok Audiobook Classics' }]]
]) {
  for (const row of groupedCredits(names)) assert.deepEqual([row.title, row.author], [title, author]);
}
assert.notEqual(groupedCredits(['Other - 1984 - A Story', 'A Tale by Other'])[0].title, 'A Story');
assert.notEqual(groupedCredits(['Old Town - Mira Reed - Part 2', 'Old Town by Mira Reed'])[0].title, 'Old Town');
assert.notEqual(groupedCredits(['Old Town - Mira Reed (Unabridged - Book 3)', 'Old Town by Mira Reed'])[0].title, 'Old Town');
assert.equal(groupedCredits(['Under the Sky by Maria DE SOUZA'])[0].author, 'Maria DE SOUZA');
const unsafeName = 'CS Lewis - &#104;ttps:&#47;&#47;private.example&#47;token';
assert(!recordingCredit({ ...describeRelease({name:unsafeName}), source:'catalog' }).title.includes('https://'));
const book = { title: 'The Quiet City', author: 'Mira Reed', language: 'en' };
const match = (name, metadata = {}) => matchBook(book, describeRelease({ name, ...metadata }));
for (const name of ['The Quiet City - Mira Reed', 'Mira Reed - The Quiet City [MP3]', 'The_Quiet_City by Mira Reed (Unabridged).m4b',
  'The Quiet City - Reed, Mira [64 kbps]', 'The Quiet City — Mira Reed — Narrated by Lane West']) {
  assert.equal(match(name), 'strong', name);
}
assert.equal(match('The Quiet City', { author: 'Mira Reed', language: 'eng' }), 'strong');
assert.equal(match('The Quiet City'), 'possible');
assert.equal(match('The Quiet City', { author: 'Unknown' }), 'possible');
assert.equal(match('The Quiet City', { author: 'Mira Reed', language: 'fr' }), null);
for (const name of ['Quiet', 'The Quiet City 2 - Mira Reed', 'The Quiet City - Another Writer', 'Mira Reed - The Quiet City (Volume 2)',
  'The Quiet City - Mira Reed - Summary', 'The Quiet City (Abridged) - Mira Reed', 'The Quiet City - Mira Reed [TTS]',
  'The Quiet City collection - Mira Reed', 'The Quiet City - Mira Reed [French]', 'The Quiet City - Mira Reed (sample)']) {
  assert.equal(match(name), null, name);
}
assert.equal(matchBook({ title: '海边', author: '林青' }, describeRelease({ name: '海边 - 林青' })), 'strong');
assert.equal(matchBook({ title: '海边', author: '林青' }, describeRelease({ name: '海边 - 王华' })), null);
const track = (name, id = 0) => ({ id, name, size: 1000 });
const tracks = names => audioFiles(names.map(track)).map(f => f.name);
assert.deepEqual(tracks(['cover.jpg', 'ch 10.mp3', 'sample.mp3', 'ch 02.mp3']), ['ch 02.mp3', 'ch 10.mp3']);
assert.deepEqual(tracks(['A/CD2/10.mp3', 'A/CD1/20.mp3']), ['A/CD1/20.mp3', 'A/CD2/10.mp3']);
for (const bad of [['A.m4b', 'B.m4b'], ['A.m4b', 'A.mp3'], ['A/01.mp3', 'B/02.mp3'], ['A.aax'], ['X.zip'],
  ['ch1.mp3', 'ch2.flac'], ['book.m4b.exe'], ['book.mp3', 'book.mp3'], ['book.m4b', 'book.part2.rar']]) {
  assert.deepEqual(tracks(bad), [], bad.join(', '));
}
for (const invalid of [{ infected: true }, { zipped: true }, { size: 0 }, { size: 50 * 1024 ** 3 }]) {
  assert.deepEqual(audioFiles([{ ...track('1.mp3'), ...invalid }]), []);
}
const series = 'The Complete Quiet City - Mira Reed';
const first = 'Set/1. Quiet City and the River.m4b';
const second = 'Set/2. Quiet City and the Sea.m4b';
const volumes = (names, name = series) => seriesVolumes({ name, files: names.map(track) });
const range = 'Quiet City 1-2 UK Studio Collection reader Lane West m4b';
const parent = 'Mira Reed - Quiet City 1-2 Lane West UK Studio Collection m4b/';
const suffixes = ['Quiet City and the Sea, Book 2 (Unabridged).m4b', 'Quiet City and the River, Book 1 (Unabridged).m4b'];
const numbered = suffixes.map(name => parent + name);
assert.deepEqual(volumes([parent + range + '.txt', ...numbered], range).map(v => [v.title, v.volume, v.files.map(f => f.id)]),
  [['Quiet City and the River', 1, [2]], ['Quiet City and the Sea', 2, [1]]]);
for (const wrong of [suffixes, numbered.map(x => x.replace('1-2', '1-3')), numbered.map(x => x.replace('Lane West', 'Another Voice')),
  [numbered[0], numbered[1].replace('Book 1', 'Book 3')], [numbered[0], numbered[1].replace('River,', 'Sea,')],
  [numbered[0], numbered[1].replace('Quiet City and the River', 'Other Novel')], [numbered[0], numbered[1].replace('Book 1', 'Book 2')],
  [numbered[0], numbered[1].replace('Unabridged', 'Abridged')], [numbered[0], numbered[1].replace('.m4b', '.mp3')],
  [numbered[0], numbered[1].replace('Mira Reed', 'Different Author')], [...numbered, parent + 'unknown.txt'],
  [...numbered, parent + 'other.zip']]) assert.deepEqual(volumes(wrong, range), [], wrong.join(', '));
assert.deepEqual(volumes(numbered, range.replace('1-2', '1-3')), [], 'all declared books must be present');
assert.equal(describeRelease({ name: 'Quiet City Collection - Mira Reed' }), null, 'an unnumbered collection is still ambiguous');
const parts = ['Set/2. Quiet City and the Sea Pt 2.m4b', 'Set/2. Quiet City and the Sea Pt 1.m4b'];
assert.deepEqual(volumes([...parts, first]).map(v => [v.volume, v.title, v.files.map(f => f.id)]),
  [[1, 'Quiet City and the River', [2]], [2, 'Quiet City and the Sea', [1, 0]]]);
assert.deepEqual(volumes([parts[0], first, parts[1].replace('Pt 1', 'Pt. 1')])[1].files.map(f => f.id),
  [2, 0], 'parsed part numbers take priority over punctuation and provider order');
assert.deepEqual(tracks([first, second]), [], 'never treat a series as one book');
for (const names of [
  [first], [first, first], [first, second, second], [first, second.replace('2.', '3.')],
  [first, second.replace('Sea', 'River')], [first, second.replace('Quiet City', 'Another Town')],
  [first, second.replace('Set/', 'Elsewhere/')], [first, second.replace('m4b', 'mp3')],
  [first, second, 'Set/bonus.zip'], [first, second, 'Set/preview.m4b'], [first, second, 'Set/other.exe'],
  [first, parts[0]], [first, parts[1]], [first, parts[1], parts[0].replace('Pt 2', 'Pt 3')],
  [first, second, ...parts], [first, second.replace('Sea', 'Sea (Abridged)')],
  ['1. Quiet City Chapter One.m4b', '2. Quiet City Chapter Two.m4b'],
  ['1. Quiet City Part 1.m4b', '2. Quiet City Part 2.m4b']
]) assert.deepEqual(volumes(names), [], names.join(', '));
for (const name of ['Quiet City - Mira Reed', 'The Complete Quiet City', 'The Complete Other Story - Mira Reed',
  'The Complete Quiet City [TTS] - Mira Reed']) assert.deepEqual(volumes([first, second], name), [], name);
for (const invalid of [{ infected: true }, { zipped: true }, { size: 0 }]) {
  assert.deepEqual(seriesVolumes({ name: series, files: [track(first), { ...track(second, 1), ...invalid }] }), []);
}
const duneTracks = ['01. Dune.m4b', '02. Dune Messiah.m4b', '03. Children of Dune.m4b', '04. Chapterhouse: Dune.m4b'];
for (const title of ['The Complete Dune', 'The Complete Dune Series', 'The Complete Dune Saga', 'Dune: The Complete Series']) {
  assert.deepEqual(volumes(duneTracks, title + ' - Frank Herbert').map(v => v.title),
    ['Dune', 'Dune Messiah', 'Children of Dune', 'Chapterhouse: Dune'], title);
}
const wheel = 'The Complete Wheel of Time Series - Robert Jordan';
assert.deepEqual(volumes(['Book 01 - The Eye of the World.m4b', 'Book 02 - The Great Hunt.m4b'], wheel)
  .map(v => [v.volume, v.title]), [[1, 'The Eye of the World'], [2, 'The Great Hunt']]);
for (const names of [
  ['1. Dune.m4b', '2. Duneland.m4b'], ['1. Dune.m4b', '2. Red Moon.m4b'],
  ['1. Dune.m4b', '2. Dune Chapter 2.m4b'], ['1. Dune.m4b', '2. Dune (sample).m4b'],
  ['1. Dune.m4b', '2. Dune Part 1.m4b'], ['1. Dune.m4b', '2. Dune!.m4b'],
  ['1. Sunrise.m4b', '2. Afternoon.m4b'], ['Book 1 - Sunrise.m4b', '2. Afternoon.m4b'],
  ['Book 1 - Chapter One.m4b', 'Book 2 - Chapter Two.m4b']
]) assert.deepEqual(volumes(names, 'The Complete Dune Series - Frank Herbert'), [], names.join(', '));
assert.deepEqual(volumes(duneTracks, 'The Complete Dune Series'), [], 'no credit');
assert.deepEqual(volumes(duneTracks, 'The Complete Dune Universe - Frank Herbert'), [], 'require the whole declared name');

console.log('PASS conservative recorded edition identity and complete audio sets');
console.log('1 passed, 0 failed');
