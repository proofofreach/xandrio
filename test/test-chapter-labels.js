const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`    ${err.message}`);
  }
}

(async () => {
  const moduleUrl = pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'util', 'chapter-labels.mjs'));
  const { chapterStartIndex, chapterListRows, chapterListItemState, chapterListOrdinal, chapterProgressContext, chapterNumbering, chapterTotal, chapterPositionLabel, chapterResumeLabel, sharedTitlePrefixes, expandNumericChapterTitle, findPreferredStartChapterIndex, firstDisplaySentence } = await import(moduleUrl.href);

  test('punctuated number words, Roman numerals and ordinary words remain distinct', () => {
    const { titleLeadingNumber } = require('../public/js/util/chapter-labels.mjs');
    for (const sep of [',', ';', '…', '?', '/', '‑', '−', '―']) {
      assert.equal(titleLeadingNumber('Chapter 18' + sep + ' The River'), 18);
    }
    assert.equal(titleLeadingNumber('IV The Storm'), 4);
    assert.equal(titleLeadingNumber('D. H. Lawrence'), null);
    assert.equal(titleLeadingNumber('Chapter One Hundred and Twenty-One: Winter'), 121);
    assert.equal(chapterTotal(['The River', '24 Hours in Tulsa', 'Home'].map(title => ({ title }))), 3);
    assert.equal(findPreferredStartChapterIndex(['Genesis', '1 Samuel', 'Psalms'].map(title => ({ title, textLength: 900 }))), 0);
    assert.equal(titleLeadingNumber('Chapter Twenty One: The River'), 21);
    assert.equal(chapterTotal(['One: The River', 'Two: The Port', 'Three: The Return'].map(title => ({ title }))), 3);
    assert.equal(titleLeadingNumber('Twenty-One: Home'), 21);
    assert.equal(titleLeadingNumber('One Day in May'), null);
    assert.equal(titleLeadingNumber('Chapter Twenty-One. The River'), 21);
    assert.equal(titleLeadingNumber('Ch. Eleven: Winter'), 11);
    assert.equal(titleLeadingNumber('Chapter CIVIL: Rights'), null);
    assert.equal(titleLeadingNumber('Civil: Society'), null);
    assert.equal(titleLeadingNumber('Chapter IIII'), null);
    assert.equal(titleLeadingNumber('Chapter IX—Home'), 9);
    assert.equal(findPreferredStartChapterIndex([
      { title: 'I Remember', type: 'frontmatter' }, { title: 'Chapter 1', type: 'chapter' }
    ]), 1);
  });

  test('Gibbon’s chapter parts keep playback indices and share one chapter number', () => {
    const first = 'Chapter I: The Extent Of The Empire In The Age Of The Antonines';
    const second = 'Chapter II: The Internal Prosperity In The Age Of The Antonines';
    const chapters = ['1782 (Written), 1845 (Revised)', first + '—Part I.', first + '.—Part II.',
      first + '.—Part III.', second + '.—Part I.', second + '.—Part II.', second + '.—Part III.',
      second + '. Part IV.', 'Chapter III: Rome'].map(title => ({ title, type: 'chapter' }));
    assert.deepEqual(chapterNumbering(chapters).numbers, [null, 1, 1, 1, 2, 2, 2, 2, 3]);
    assert.equal(chapterPositionLabel(chapters, 2), 'Chapter 1 of 3 · Part II');
    assert.equal(chapterResumeLabel(chapters, 7), 'Ch 2 · Part IV');
    const rows = chapterListRows(chapters);
    assert.deepEqual(rows.map(row => row.indices), [[0], [1, 2, 3], [4, 5, 6, 7], [8]]);
    assert.equal(chapterStartIndex(chapters, 7), 4);
    assert.equal(rows[1].chapter.title, first);
    assert.equal(rows[2].chapter.title, second);
    assert.equal(chapters[7].title, second + '. Part IV.');
    assert.deepEqual(chapterListRows([{ title: 'Part I' }, { title: 'Part II' }]).map(row => row.indices), [[0], [1]]);
    for (const other of [first + '—Part I.', 'Chapter I: Another title—Part II.', first + '—Part CIVIL.']) {
      assert.equal(chapterTotal([{ title: first + '—Part I.' }, { title: other }]), 2);
    }
  });

  test('numeric source titles are presented as chapter labels', () => {
    assert.strictEqual(expandNumericChapterTitle('1'), 'Chapter 1');
    assert.strictEqual(expandNumericChapterTitle('15'), 'Chapter 15');
    assert.strictEqual(expandNumericChapterTitle('Acknowledgments'), 'Acknowledgments');
  });

  test('narrative progress excludes front and back matter', () => {
    const chapters = [
      { title: 'Copyright', type: 'copyright' },
      ...Array.from({ length: 15 }, (_, index) => ({ title: String(index + 1), type: 'content' })),
      { title: 'Acknowledgments', type: 'backmatter' },
      { title: 'About the Author', type: 'author' }
    ];

    assert.strictEqual(chapterProgressContext(chapters, 1), 'Chapter 1 of 15');
  });

  test('non-narrative progress retains the section name', () => {
    const chapters = [
      { title: 'Copyright', type: 'copyright' },
      { title: '1', type: 'content' },
      { title: 'Acknowledgments', type: 'backmatter' },
      { title: 'About the Author', type: 'author' }
    ];

    assert.strictEqual(chapterProgressContext(chapters, 0), 'Copyright');
    assert.strictEqual(chapterProgressContext(chapters, 2), 'Acknowledgments');
    assert.strictEqual(chapterProgressContext(chapters, 3), 'About the Author');
  });

  test('named content is never assigned an invented chapter number', () => {
    const chapters = [
      { title: 'Preface To The Second Edition', type: 'content' },
      { title: 'Introduction', type: 'frontmatter' },
      { title: 'WARNING', type: 'content' },
      { title: 'Chapter Two', type: 'chapter' },
      { title: 'Interlude: The Leary-Wilson Paradigm', type: 'content' },
      { title: 'Chapter Nineteen', type: 'chapter' }
    ];

    assert.strictEqual(chapterProgressContext(chapters, 0), 'Preface To The Second Edition');
    assert.strictEqual(chapterProgressContext(chapters, 2), 'WARNING');
    assert.strictEqual(chapterProgressContext(chapters, 3), 'Chapter 2 of 19');
    assert.strictEqual(chapterProgressContext(chapters, 4), 'Interlude: The Leary-Wilson Paradigm');
    assert.strictEqual(chapterProgressContext(chapters, 5), 'Chapter 19 of 19');
  });

  test('chapter-list ordinals exclude front matter and preserve authored numbers', () => {
    const chapters = [
      { title: 'Copyright', type: 'copyright' },
      { title: 'Dedication', type: 'frontmatter' },
      { title: 'Contents', type: 'toc' },
      { title: 'Preface To The Second Edition', type: 'frontmatter' },
      { title: 'Introduction', type: 'frontmatter' },
      { title: '1 - The Thinker & The Prover', type: 'chapter' },
      { title: 'Chapter Two', type: 'chapter' }
    ];

    assert.strictEqual(chapterListOrdinal(chapters, 0), '');
    assert.strictEqual(chapterListOrdinal(chapters, 4), '');
    assert.strictEqual(chapterListOrdinal(chapters, 5), '01');
    assert.strictEqual(chapterListOrdinal(chapters, 6), '02');
  });

  test('Roman-authored chapters keep their exact ordinal in the list and player', () => {
    const chapters = [
      { title: 'Prologue: The Way of What Is to Come fol. i(r)', type: 'content' },
      { title: 'Chapter I Refinding the Soul fol. ii(r)', type: 'chapter' },
      { title: 'Chapter II Soul and God fol. ii(r)', type: 'chapter' },
      { title: 'Chapter III On the Service of the Soul fol. ii(v)', type: 'chapter' },
      { title: 'Chapter IV The Desert fol. iii(r)', type: 'chapter' },
      { title: 'Experiences in the Desert fol. iii(r)', type: 'content' },
      { title: 'Chapter V Descent into Hell in the Future fol. iii(v)', type: 'chapter' },
      { title: 'Chapter VI Splitting of the Spirit fol. iv(r)', type: 'chapter' },
      { title: 'Chapter XX The Way of the Cross fol. xii(r)', type: 'chapter' }
    ];

    assert.deepStrictEqual(
      chapters.map((_, index) => chapterListOrdinal(chapters, index)),
      ['', '01', '02', '03', '04', '', '05', '06', '20']
    );
    assert.strictEqual(chapterProgressContext(chapters, 2), 'Chapter 2 of 20');
  });

  test('one numbering rule and denominator: numbering that restarts per part counts chapters in order', () => {
    const chapters = [
      { title: 'Praise', type: 'backmatter' },
      { title: 'Contents', type: 'toc' },
      { title: 'Epigraph', type: 'content' },
      { title: 'Part I: Sick Kids', type: 'divider', empty: true },
      { title: 'Part I: Sick Kids — Chapter 1', type: 'chapter' },
      { title: 'Part I: Sick Kids — Chapter 2', type: 'chapter' },
      { title: 'Part II: Influences', type: 'divider', empty: true },
      { title: 'Part II: Influences — Chapter 1', type: 'chapter' },
      { title: 'Chapter 1A', type: 'content' },
      { title: 'Chapter 1B', type: 'content' },
      { title: 'Notes', type: 'backmatter' }
    ];
    const numbering = chapterNumbering(chapters);
    assert.strictEqual(numbering.mode, 'ordinal');
    assert.strictEqual(numbering.total, 3);
    assert.strictEqual(chapterTotal(chapters), 3);
    assert.strictEqual(chapterPositionLabel(chapters, 7), 'Chapter 3 of 3');
    assert.strictEqual(chapterPositionLabel(chapters, 7, { short: true }), 'Ch 3 of 3');
    assert.strictEqual(chapterPositionLabel(chapters, 7, { short: true, withTotal: false }), 'Ch 3');
    assert.strictEqual(chapterListOrdinal(chapters, 7), '03');
    // Unnumbered pieces and matter keep their names; no "Section 8 of 62".
    assert.strictEqual(chapterPositionLabel(chapters, 2), 'Epigraph');
    assert.strictEqual(chapterPositionLabel(chapters, 3), 'Part I: Sick Kids');
    assert.strictEqual(chapterPositionLabel(chapters, 8), 'Chapter 1A');
    assert.strictEqual(chapterListOrdinal(chapters, 8), '');
  });

  test('authored numbers set the denominator on every surface', () => {
    const chapters = [
      { title: 'Prologue', type: 'content' },
      { title: 'Chapter 1', type: 'chapter' },
      { title: 'Chapter 2', type: 'chapter' },
      { title: 'Interlude', type: 'chapter' },
      { title: 'Chapter 3', type: 'chapter' }
    ];
    assert.strictEqual(chapterNumbering(chapters).mode, 'authored');
    assert.strictEqual(chapterTotal(chapters), 3);
    assert.strictEqual(chapterPositionLabel(chapters, 4), 'Chapter 3 of 3');
    assert.strictEqual(chapterResumeLabel(chapters, 4), 'Ch 3');
    assert.strictEqual(chapterPositionLabel(chapters, 3), 'Interlude');
    assert.strictEqual(chapterListOrdinal(chapters, 3), '');
  });

  test('chapter sheet prints a shared part prefix once as a heading', () => {
    const chapters = [
      { title: 'Epigraph', type: 'content' },
      { title: 'Part I: Sick Kids', type: 'divider', empty: true },
      { title: 'Part I: Sick Kids — Chapter 1', type: 'chapter' },
      { title: 'Part I: Sick Kids — Chapter 2', type: 'chapter' },
      { title: 'Part I: Lone', type: 'content' },
      { title: 'Part II: Influences — Chapter 1', type: 'chapter' },
      { title: 'Part II: Influences — Chapter 2', type: 'chapter' },
      { title: 'Chapter 7: The Boy', type: 'chapter' }
    ];
    const shared = sharedTitlePrefixes(chapters);
    assert.deepStrictEqual(shared[2], { heading: 'Part I: Sick Kids', rest: 'Chapter 1' });
    assert.deepStrictEqual(shared[3], { heading: 'Part I: Sick Kids', rest: 'Chapter 2' });
    assert.strictEqual(shared[4], null);
    assert.strictEqual(shared[5].heading, 'Part II: Influences');
    assert.strictEqual(shared[6].rest, 'Chapter 2');
    assert.strictEqual(shared[0], null);
    assert.strictEqual(shared[1], null);
    assert.strictEqual(shared[7], null);
  });

  test('player start does not jump to a late generic chapter after real content', () => {
    const chapters = [
      { title: 'Copyright', type: 'copyright', text: 'x'.repeat(1200) },
      { title: 'Introduction', type: 'content', text: 'x'.repeat(5000) },
      { title: 'Chapter 27', type: 'chapter', text: 'x'.repeat(2000) }
    ];
    assert.strictEqual(findPreferredStartChapterIndex(chapters), 1);
  });

  test('display-title sentence detection does not split at abbreviations', () => {
    assert.strictEqual(firstDisplaySentence('Son of Man vs. Son of God', { minLength: 12 }), '');
    assert.strictEqual(firstDisplaySentence('A Complete Title. This is body text.', { minLength: 12 }), 'A Complete Title.');
  });

  test('chapter order alone never presents enabled rows as played or disabled', () => {
    assert.strictEqual(chapterListItemState(4, 12), 'available');
    assert.strictEqual(chapterListItemState(12, 12), 'active');
    assert.strictEqual(chapterListItemState(18, 12), 'available');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error(err);
  console.log(`\n${passed} passed, ${failed + 1} failed`);
  process.exit(1);
});
