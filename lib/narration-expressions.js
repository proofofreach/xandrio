'use strict';

const { normalizeLanguageCode } = require('./book-language');
const {
  romanToInteger,
  ambiguousRomanReference,
  integerToCardinalWords,
  integerToOrdinalWords
} = require('./tts-number-words');
const { recognizeQuantities } = require('./spoken-quantities');

// A regnal name is a lexical cue, not a general rule for title-case words.
// Most proper names beside a Roman token (e.g. Room IV) are ambiguous.
const royalNames = new Set(
  'Alexander Alfonso Anne Benedict Catherine Charles Edward Elizabeth Ferdinand Francis Frederick George Gregory Henry Innocent James John Leo Louis Mary Nicholas Paul Peter Philip Pius Richard Victoria William'.split(
    ' '
  )
);
// Lowercase numerals require an explicit reference. A lowercase "mix"
// in ordinary prose has no numeric meaning.
const numeral = '(?:[IVXLCDMⅠ-Ⅿ]+|[ivxlcdmⅰ-ⅿ]+)';
const romanToken = new RegExp('(?<![\\p{L}\\p{N}_])' + numeral + '(?![\\p{L}\\p{N}_])', 'gu');
const reference =
  /(?:^|[^\p{L}])(chapters?|ch|books?|volumes?|vol|acts?|scenes?|sections?|cantos?|world war)\.?[ \t]+$/iu;
const range = new RegExp('^[ \\t]*[–—-][ \\t]*(' + numeral + ')(?![\\p{L}\\p{N}_])', 'u');

function recognizeRomans(text, options, add) {
  if (!/[IVXLCDMⅠ-ⅿ]/iu.test(text)) return;
  let through = 0;
  for (const match of text.matchAll(romanToken)) {
    const start = match.index,
      raw = match[0],
      end = start + raw.length;
    if (start < through || raw.length > 15) continue;
    const value = romanToInteger(raw.normalize('NFKC'));
    if (!value) continue;
    const before = text.slice(Math.max(0, start - 72), start);
    const after = text.slice(end, end + 108);
    const marker = before.match(reference)?.[1];
    if (marker) {
      if (ambiguousRomanReference(marker, raw, after)) continue;
      const pair = after.match(range);
      const last = pair && romanToInteger(pair[1].normalize('NFKC'));
      if ((pair && !last) || (!pair && /^[–—-]\p{L}/u.test(after))) continue;
      through = end + (pair?.[0].length || 0);
      add(
        start,
        through - start,
        'section',
        integerToCardinalWords(value) + (last ? ' through ' + integerToCardinalWords(last) : '')
      );
      continue;
    }
    if (raw !== raw.toUpperCase()) continue;
    const name = before.match(/(?:^|\s)(?:(King|Queen|Emperor|Pope|Tsar|Empress) )?(\p{Lu}\p{Ll}+)[ \t]+$/u);
    if (
      name &&
      value <= 50 &&
      (name[1] || royalNames.has(name[2])) &&
      !/^[—–-]\p{L}/u.test(after) &&
      !(raw === 'I' && /^\s+\p{Ll}/u.test(after) && !name[1])
    ) {
      add(start, raw.length, 'regnal', 'the ' + integerToOrdinalWords(value));
      continue;
    }
    // Never infer a heading from a dash within a word or stutter. Large
    // numerals and short all-cap words need an explicit structural cue.
    const first = options.documentStart !== false && start <= 64 && !before.trim();
    const startsBlock = first || /\n[ \t]*\n[ \t]*$/.test(before);
    if (!startsBlock || value > 100) continue;
    const rest = after.split(/\n\s*\n/)[0].trimEnd();
    const isolated = /^[ \t]*\.?$/.test(rest) && (after.length < 108 || after.includes('\n'));
    const label =
      /^[ \t]*[.:\-–—][ \t]+\p{Lu}/u.test(rest) &&
      rest.length <= 96 &&
      !/[.!?]$/.test(rest) &&
      (first || rest === rest.toUpperCase());
    const line = /^[ \t]*\r?\n/.test(after);
    if (isolated || label || (first && line && raw !== 'I'))
      add(start, raw.length, 'heading', integerToCardinalWords(value));
  }
}

// Recognizers see the same input. No emitted words can become input for a
// second interpretation. Offsets refer to that exact string, in UTF-16.
function planExpressions(text, options = {}) {
  const language = normalizeLanguageCode(options.language || 'en');
  const expressions = [];
  const add = (start, length, kind, spoken) => expressions.push({ start, end: start + length, kind, spoken });
  if (language === 'en') recognizeRomans(text, options, add);
  recognizeQuantities(text, language, add);
  expressions.sort((a, b) => a.start - b.start || b.end - a.end);
  const accepted = [];
  let cursor = 0;
  for (const span of expressions) {
    if (span.start < cursor) continue;
    accepted.push(span);
    cursor = span.end;
  }
  return accepted;
}

function verbalize(text, options = {}) {
  const parts = [];
  let cursor = 0;
  for (const { start, end, spoken } of planExpressions(text, options)) {
    parts.push(text.slice(cursor, start), spoken);
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

module.exports = { planExpressions, verbalize };
