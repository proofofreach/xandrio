'use strict';

const assert = require('node:assert/strict');
const { describeRelease, matchBook, audioFiles } = require('../lib/audiobook-selection');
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
console.log('PASS conservative recorded edition identity and complete audio sets');
console.log('1 passed, 0 failed');
