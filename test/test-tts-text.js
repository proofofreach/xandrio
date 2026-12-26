const assert = require('node:assert/strict');
const { prepareTtsText, splitOversizedText, planNarration } = require('../lib/tts-text');
const { planNarrationForPolicy } = require('../lib/tts-split-policy');
const { adaptNarrationForEngine, ENGINE_DEFINITIONS } = require('../lib/tts-engine-adapters');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL ${name}: ${error.message}`);
  }
}

test('keeps narrative across nested Gutenberg notes and removes only matched calls', () => {
  const source = 'He had 3 ships. 1a His men, 2c too, sailed. 3\n\n 1 (return)\n [ Cassius [28, 29,] wrote.\n Another line.]\n 2c (return)\n [ Editor.]\n 3 (return)\n [ Source.] They returned.';
  for (const policy of ['legacy-v1', 'ramp-v1', 'hybrid-v1', 'paragraph-v1']) {
    const plan = planNarrationForPolicy(source, { policy, firstMaxChars: 40, maxChars: 40 });
    assert.equal(plan.chunks.map(chunk => chunk.text).join(' ').replace(/\s+/g, ' '),
      'He had 3 ships. His men, too, sailed. They returned.');
  }
  assert.equal(prepareTtsText('He sailed. 1 He had 1 ship.\n1 (return) [A source.]'), 'He sailed. He had 1 ship.');
  assert.equal(prepareTtsText('He paused. 3 ships sailed.\n3 (return) [Source.]'), 'He paused. 3 ships sailed.');
  assert.equal(prepareTtsText('He bought, 3 ships in all.\n3 (return) [Source.]'), 'He bought, 3 ships in all.');
  assert.match(prepareTtsText('The story. 1\n1 (return)\n[Incomplete. The story continues.'), /Incomplete.*continues/);
});

test('citation cleanup keeps prose, math, legal pinpoints and substantive parentheses', () => {
  assert.equal(prepareTtsText('Rome fell.[12] It changed.[3–5, 8] The claim stands.'),
    'Rome fell. It changed. The claim stands.');
  assert.equal(prepareTtsText('The court at [10].'), 'The court at paragraph ten.');
  for (const text of ['He paused (for a moment).', 'He paused. 3 ships sailed.', 'Use array[2] and x².', 'See [12].', 'The interval [0, 1] is closed.',
    'Define the closed interval as follows. [1, 5] contains three.', 'The vector [1, 2].', 'Choose a value in [1, 5].']) {
    assert.equal(prepareTtsText(text), text);
  }
});

test('Gibbon’s ordered note series does not interrupt a sentence mid-clause', () => {
  const prose = 'He arrived. 5 Their avarice; 6 and their pride. Undertaken by the most stupid, 7 maintained by the most dissolute, and terminated by the most timid. 8 The various tribes fought. 9';
  const notes = [5, 6, 7, 8, 9].map(n => '\n' + n + ' (return)\n [Source.]').join('');
  assert.equal(prepareTtsText(prose + notes), 'He arrived. Their avarice; and their pride. Undertaken by the most stupid, maintained by the most dissolute, and terminated by the most timid. The various tribes fought.');
});

test('recognizes a series of attached references, retaining isolated array indexes', () => {
  assert.equal(prepareTtsText('Rome[1] fell,[2] and “rose.”[3] He agreed.[4][5] Then came peace.'),
    'Rome fell, and “rose.” He agreed. Then came peace.');
  assert.equal(prepareTtsText('Use array[1] and array[2] with array[3].'), 'Use array[1] and array[2] with array[3].');
});

test('expands numeric ordinals before narration reaches a TTS engine', () => {
  assert.equal(
    prepareTtsText('The hearing was held on the 22nd of May.'),
    'The hearing was held on the twenty-second of May.'
  );
});

test('expands irregular and compound ordinal endings', () => {
  assert.equal(
    prepareTtsText('The 1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st, 23rd, and 31st entries.'),
    'The first, second, third, fourth, eleventh, twelfth, thirteenth, twenty-first, twenty-third, and thirty-first entries.'
  );
});

test('expands larger ordinals and comma-grouped source numbers', () => {
  assert.equal(
    prepareTtsText('Milestones were the 100th, 101st, 1,000th, and 1,001st.'),
    'Milestones were the one hundredth, one hundred first, one thousandth, and one thousand first.'
  );
});

test('expands currency amounts before narration reaches a TTS engine', () => {
  assert.equal(
    prepareTtsText('The award was $3,000, plus $4.00 in costs and $0.50 in interest.'),
    'The award was three thousand dollars, plus four dollars in costs and fifty cents in interest.'
  );
  assert.equal(
    prepareTtsText('Balances were $1, $1.01, $1000, and $1,000,000.'),
    'Balances were one dollar, one dollar and one cent, one thousand dollars, and one million dollars.'
  );
  assert.equal(
    prepareTtsText('Other amounts were £1.01, €2.50, and ¥3,000.'),
    'Other amounts were one pound and one penny, two euros and fifty cents, and three thousand yen.'
  );
});

test('narrates prose years using year phrasing', () => {
  for (const [year, words] of [['1986', 'nineteen eighty-six'], ['1981', 'nineteen eighty-one'], ['1906', 'nineteen oh six'], ['1900', 'nineteen hundred'], ['2006', 'two thousand six'], ['2026', 'twenty twenty-six']]) {
    assert.equal(prepareTtsText(`It was early in ${year}.`), `It was early in ${words}.`);
    assert.equal(prepareTtsText(year), words);
  }
  assert.equal(prepareTtsText('From 1981 to 1986, and during the summer of 1986.'),
    'From nineteen eighty-one to nineteen eighty-six, and during the summer of nineteen eighty-six.');
});

test('keeps year substitutions out of source partitioning but applies them to narration chunks', () => {
  const source = 'It was early in 1986. '.repeat(20).trim();
  const sourceParts = splitOversizedText(source, 100);
  assert.equal(sourceParts.join(' '), source);
  const plan = planNarration(source, { maxChars: 100 });
  assert.ok(plan.chunks.every(chunk => !chunk.text.includes('1986')));
  assert.ok(plan.text.includes('nineteen eighty-six'));
});

test('preserves quantities and identifiers that resemble years', () => {
  const text = 'We sold 1986 bonds, paid $1986, and filed invoice 1986, ISBN 9781986123456, and code A1986. Values 1986.50 and 1,986 remain quantities.';
  assert.equal(prepareTtsText(text), 'We sold 1986 bonds, paid one thousand nine hundred eighty-six dollars, and filed invoice 1986, ISBN 9781986123456, and code A1986. Values 1986.50 and one thousand nine hundred eighty-six remain quantities.');
});

test('narrates large currency amounts and written scales in the right order', () => {
  assert.equal(prepareTtsText('$31,000,000; $31 million; 31 million; $3.1 million; £2 billion; €1 trillion.'),
    'thirty-one million dollars; thirty-one million dollars; thirty-one million; three point one million dollars; two billion pounds; one trillion euros.');
  assert.equal(prepareTtsText('$31,000,000.50 and $31000000.'),
    'thirty-one million dollars and fifty cents and thirty-one million dollars.');
});

test('handles the numeric forms in the opening of Liars Poker chapter one', () => {
  const text = 'Early in 1986. The $40 million sale in 1981. He paid himself $3. 1 million in 1986.';
  const expected = 'Early in nineteen eighty-six. The forty million dollars sale in nineteen eighty-one. He paid himself three point one million dollars in nineteen eighty-six.';
  assert.equal(prepareTtsText(text), expected);
  assert.equal(prepareTtsText(expected), expected);
});

test('expands large cardinal numbers before narration reaches a TTS engine', () => {
  assert.equal(
    prepareTtsText('There were 90,000 claims among 110,000,000,000 records.'),
    'There were ninety thousand claims among one hundred ten billion records.'
  );
});

test('preserves decimal, malformed, and identifier forms while expanding ordinals', () => {
  assert.equal(
    prepareTtsText('Values 3,000.50 and 12,34,567; ordinal 1,000th; ISBN 9781862877337; docket 22-6810.'),
    'Values 3,000.50 and 12,34,567; ordinal one thousandth; ISBN 9781862877337; docket 22-6810.'
  );
});

test('preserves malformed ordinal suffixes instead of changing their meaning', () => {
  assert.equal(
    prepareTtsText('References 11st, 12nd, and 13rd are source errors.'),
    'References 11st, 12nd, and 13rd are source errors.'
  );
});

test('expands statutory sections, ranges, subsections, and jurisdictions', () => {
  assert.equal(
    prepareTtsText('The Companies Act\n2006 applies.'),
    'The Companies Act two thousand six applies.'
  );
  assert.equal(
    prepareTtsText('s 90 and s 138 of the Evidence Act 1995 (NSW).'),
    'section ninety and section one hundred thirty-eight of the Evidence Act nineteen ninety-five, New South Wales.'
  );
  assert.equal(
    prepareTtsText('ss 90–92; s 138(1)(a); sub-s 138(3)(a)-(h).'),
    'sections ninety through ninety-two; section one hundred thirty-eight, subsection one, paragraph A; subsection one hundred thirty-eight, subsection three, paragraphs A through H.'
  );
});

test('narrates Australian case citations with semantic volume and page labels', () => {
  assert.equal(
    prepareTtsText('R v Lee (1950) 82 CLR 133; R v Ireland (1970) 126 CLR 321; Bunning v Cross (1978) 141 CLR 54.'),
    'R versus Lee, nineteen fifty, volume eighty-two C L R, page one hundred thirty-three; R versus Ireland, nineteen seventy, volume one hundred twenty-six C L R, page three hundred twenty-one; Bunning versus Cross, nineteen seventy-eight, volume one hundred forty-one C L R, page fifty-four.'
  );
});

test('narrates neutral court citations, case numbers, and paragraph pinpoints', () => {
  assert.equal(
    prepareTtsText('A v Home Secretary (No 2) [2005] UKHL 71; R v Malloy (1999) ACTSC 118, at [10]; LK [2010] HCA 17, at [97].'),
    'A versus Home Secretary (Number two), two thousand five, U K H L, case seventy-one; R versus Malloy, nineteen ninety-nine, A C T S C, case one hundred eighteen, at paragraph ten; LK, twenty ten, H C A, case seventeen, at paragraph ninety-seven.'
  );
});

test('narrates United States reporter citations and shortened pinpoint ranges', () => {
  assert.equal(
    prepareTtsText('Wong Sun v United States, 371 U.S. 471 (1963), at 484–85; Brown v Illinois, 422 U.S. 590 (1975).'),
    'Wong Sun versus United States, volume three hundred seventy-one U S, page four hundred seventy-one, nineteen sixty-three, at four hundred eighty-four through four hundred eighty-five; Brown versus Illinois, volume four hundred twenty-two U S, page five hundred ninety, nineteen seventy-five.'
  );
});

test('narrates reporter series, court parentheticals, and qualified UK court codes', () => {
  assert.equal(
    prepareTtsText('United States v Smith, 366 F. Supp. 717 (E.D.N.Y. 1973); Roe v Wade, 45 L. Ed. 2d 90 (1975); R v Example [2000] EWCA Crim 12.'),
    'United States versus Smith, volume three hundred sixty-six Federal Supplement, page seven hundred seventeen, E D N Y, nineteen seventy-three; Roe versus Wade, volume forty-five Lawyers Edition second series, page ninety, nineteen seventy-five; R versus Example, two thousand, E W C A Criminal, case twelve.'
  );
});

test('expands legal structural markers, Roman provisions, rules, notes, and pages', () => {
  assert.equal(
    prepareTtsText('Pt IIA, Sch 1, Div IV, reg 7, cl 8, r 3.4(2), para 9, n 182–86, pp 619–20, No 2.'),
    'Part two A, Schedule one, Division four, regulation seven, clause eight, rule three point four, subsection two, paragraph nine, notes one hundred eighty-two through one hundred eighty-six, pages six hundred nineteen through six hundred twenty, Number two.'
  );
});

test('supports compact section symbols, plural subsections, and provision lists', () => {
  assert.equal(
    prepareTtsText('s.78; §1983; §§1983–1985; ss 76(4), 78 and 90; sub-ss 138(2)(a) and 138(2)(b).'),
    'section seventy-eight; section one thousand nine hundred eighty-three; sections one thousand nine hundred eighty-three through one thousand nine hundred eighty-five; sections seventy-six, subsection four, seventy-eight and ninety; subsections one hundred thirty-eight, subsection two, paragraph A and one hundred thirty-eight, subsection two, paragraph B.'
  );
});

test('narrates United States statutory code references without absorbing the next citation', () => {
  assert.equal(
    prepareTtsText('42 U.S.C. § 1983 and 28 C.F.R. § 35.130.'),
    'title forty-two U S C, section one thousand nine hundred eighty-three and title twenty-eight C F R, section thirty-five point one hundred thirty.'
  );
});

test('normalizes unambiguous month-name dates while preserving numeric dates', () => {
  assert.equal(
    prepareTtsText('The decisions were issued May 22, 1990, and 2 September 1997; 22/5/1990 remains ambiguous.'),
    'The decisions were issued May twenty-second, nineteen ninety, and the second of September, nineteen ninety-seven; 22/5/1990 remains ambiguous.'
  );
});

test('normalizes numeric and Roman constitutional amendment references', () => {
  assert.equal(
    prepareTtsText('Amendment 4, Amendments IV–VI, and the 22nd Amendment.'),
    'Amendment four, Amendments four through six, and the twenty-second Amendment.'
  );
});

test('narrates Roman chapter markers as cardinal numbers', () => {
  assert.equal(
    prepareTtsText('Chapter IV. Chapters IX–XI. Ch. XLII.'),
    'Chapter four. Chapters nine through eleven. Ch. forty-two.'
  );
  assert.equal(
    prepareTtsText('IV\n\nThe fourth chapter begins here.'),
    'four\n\nThe fourth chapter begins here.'
  );
  assert.equal(
    prepareTtsText('XIV: A Difficult Choice'),
    'fourteen: A Difficult Choice'
  );
});

test('reads a Roman marker only at the chapter start or as a whole heading block', () => {
  const prose = 'He paused. I-I think so, he said. I: The first thing is that. V. The fifth one came. X-rays were taken.';
  const text = `IV\n\n${prose}\n\nI—I froze in the doorway and could not move my feet at all for a long time, and the cold came in.\n\nII. THE RETURN\n\nIII\n\nV : Lucifer is fallen.`;
  const expected = `four\n\n${prose}\n\nI—I froze in the doorway and could not move my feet at all for a long time, and the cold came in.\n\ntwo. The Return\n\nthree\n\nV: Lucifer is fallen.`;
  // Planning re-prepares each block, sentence and split part. None of them
  // starts the document, so the planned chunks must keep the same words.
  for (const [policy, maxChars] of [['legacy-v1', 40], ['legacy-v1', 4000], ['ramp-v1', 40], ['hybrid-v1', 4000], ['paragraph-v1', 40]]) {
    const plan = planNarrationForPolicy(text, { policy, firstMaxChars: maxChars, maxChars });
    const spoken = plan.chunks.map(chunk => chunk.text).join(' ').replace(/\s+/g, ' ');
    assert.equal(spoken, expected.replace(/\s+/g, ' '), `${policy} at ${maxChars}`);
  }
  assert.equal(prepareTtsText(text), expected);
  // A planned chunk is a fragment at the synthesis boundary too.
  assert.equal(prepareTtsText('I—I froze.', { documentStart: false }), 'I—I froze.');
});

test('keeps procedural rule-set citations distinct from page citations', () => {
  assert.equal(
    prepareTtsText('Under Fed. R. Civ. P. 12(b)(6), Fed. R. Crim. P. 11, Fed.R.App.P. 4(a), Fed. R. Bankr. P. 7001, and Tex. R. Civ. P. 91a, see p. 12.'),
    'Under Fed. R. Civ. P. twelve, paragraph B, subsection six, Fed. R. Crim. P. eleven, Fed. R. App. P. four, paragraph A, Fed. R. Bankr. P. seven thousand one, and Tex. R. Civ. P. ninety-one A, see page twelve.'
  );
});

test('places each heading cue on the heading itself', () => {
  for (const definition of ENGINE_DEFINITIONS) {
    const cue = definition.narration.headingCue;
    const segments = [
      { kind: 'paragraph', text: 'As back in Chapter Two, the plan held.' },
      { kind: 'heading', text: 'Chapter Two' },
      { kind: 'paragraph', text: 'The night was long.' }
    ];
    const text = segments.map(segment => segment.text).join('\n\n');
    assert.equal(
      adaptNarrationForEngine(definition.id, text, { segments, pauseIntent: 'sentence' }).text,
      `As back in Chapter Two, the plan held.\n\nChapter Two${cue}\n\nThe night was long.`,
      definition.id
    );
  }
});

test('does not reinterpret unmarked identifiers or ambiguous numeric forms', () => {
  assert.equal(
    prepareTtsText('I was in Room 138 with version 3.4, code s90, docket 22-6810, ISBN 9781862877337, and date 22/5/1990.'),
    'I was in Room 138 with version 3.4, code s90, docket 22-6810, ISBN 9781862877337, and date 22/5/1990.'
  );
});

test('removes sequential standalone printed page markers before narration', () => {
  assert.equal(
    prepareTtsText([
      'The opening paragraph continues across the printed edition.',
      '37',
      'The next page continues the same chapter without a numbered list.',
      '38',
      'The discussion continues with another paragraph.',
      '39',
      'The final paragraph belongs to the chapter.'
    ].join('\n')),
    [
      'The opening paragraph continues across the printed edition.',
      'The next page continues the same chapter without a numbered list.',
      'The discussion continues with another paragraph.',
      'The final paragraph belongs to the chapter.'
    ].join('\n')
  );
});

test('preserves low numbered lists and isolated high numbers', () => {
  assert.equal(
    prepareTtsText('1\nFirst choice\n2\nSecond choice\n3\nThird choice\n\nRoom\n37\nwas reserved.'),
    '1\nFirst choice\n2\nSecond choice\n3\nThird choice\n\nRoom\n37\nwas reserved.'
  );
});

console.log(`tts-text tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
