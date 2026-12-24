'use strict';

// Evidence belongs to one immutable chapter array. No global dictionary is
// learned from a library. Old artifacts without line evidence never guess
// where an intact word might have been split.
const { normalizeLanguageCode } = require('./book-language');
const { romanToInteger, integerToCardinalWords } = require('./tts-number-words');
const { observeMoneyFormats, applyMoneyFormats } = require('./spoken-quantities');
const { hasKnownAcronym } = require('./tts-text');
const cache = new WeakMap();
const pending = new WeakMap();
const precomputed = new WeakMap();
const MAX_VOCABULARY = 50000;
const MAX_CANDIDATES = 16000;
const MAX_CHARS = 16000000;
const LETTERS = /\p{L}+/gu;
const fold = word => word.normalize('NFKC').toLowerCase();

function contextKey(text, start, end, value) {
  const before =
    text
      .slice(Math.max(0, start - 64), start)
      .match(LETTERS)
      ?.at(-1) || '';
  const after = text.slice(end, end + 64).match(LETTERS)?.[0] || '';
  return fold(before + '|' + value + '|' + after);
}

function learnWraps(pages) {
  const candidates = [];
  const evidence = new Map();
  let size = 0;
  for (const { rawText, pageNumber } of pages) {
    if (!rawText) continue;
    size += rawText.length;
    if (size > MAX_CHARS) return new Map();
    for (const match of rawText.matchAll(/(?<!\p{L})(\p{L}{2,48})-[ \t]*\r?\n[ \t]*(\p{Ll}{2,48})(?!\p{L})/gu)) {
      if (candidates.length >= MAX_CANDIDATES) return new Map();
      const [span, left, right] = match;
      const joined = left + right,
        compound = left + '-' + right;
      const spaced = /[ \t]/.test(span);
      // XBook hydration removes the space in "appli- cation". Keep
      // the hyphen in the key so an intact closed word never matches.
      const visible = spaced ? compound : joined;
      const key = contextKey(rawText, match.index, match.index + span.length, visible);
      const coordination =
        /^(?:and|or|nor)$/i.test(right) &&
        /^\s+\p{L}{2,48}-\p{L}/u.test(rawText.slice(match.index + span.length, match.index + span.length + 80));
      candidates.push({ key, joined, compound, spaced, left, right, coordination, pageNumber });
      evidence.set(fold(joined), null);
      evidence.set(fold(compound), null);
    }
  }
  if (!candidates.length) return new Map();
  // Count distinct physical pages, never count the proposed repair itself.
  for (const { rawText, pageNumber } of pages) {
    if (!rawText) continue;
    for (const match of rawText.matchAll(/\p{L}+(?:-\p{L}+)*/gu)) {
      const word = fold(match[0]);
      if (!evidence.has(word)) continue;
      const first = evidence.get(word);
      evidence.set(word, first == null || first === pageNumber ? pageNumber : -1);
    }
  }
  const edits = new Map();
  let dictionary;
  for (const { key, joined, compound, spaced, left, right, coordination, pageNumber } of candidates) {
    const elsewhere = value => {
      const seen = evidence.get(fold(value));
      return seen != null && seen !== pageNumber;
    };
    const hasJoined = elsewhere(joined),
      hasCompound = elsewhere(compound);
    let choice;
    if (coordination) choice = left + '- ' + right;
    else if (hasJoined !== hasCompound) {
      // A normal joined form is already readable. Other editions often
      // alternate between closed and hyphenated compounds. Only revisit a
      // closed form at a productive prefix with independent print evidence.
      if (spaced) choice = hasJoined ? joined : compound;
      else if (hasCompound && /^(?:re|self|well|non|co|ex|anti|pre|post)$/i.test(left)) choice = compound;
    }
    // The independent lexicon may settle a unique form, but cannot
    // contradict even one intact sample or split an unbroken portmanteau.
    if (!choice && !hasJoined && !hasCompound) {
      dictionary ||= require('cmu-pronouncing-dictionary').dictionary;
      const closed = Object.hasOwn(dictionary, fold(joined));
      const hyphenated = Object.hasOwn(dictionary, fold(compound));
      if (closed !== hyphenated) {
        if (hyphenated) choice = compound;
        else if (spaced) choice = joined;
      }
    }
    if (choice) edits.set(key, edits.has(key) && edits.get(key) !== choice ? null : choice);
  }
  return edits;
}

// A written expansion supplies evidence for an initialism. A repeated
// mixed-case word supplies its authored spelling when it appears in capitals.
function learnTerms(chapters) {
  const formats = new Map();
  const forms = new Map();
  const initialisms = new Set();
  let size = 0;
  for (const { text = '' } of chapters) {
    if ((size += text.length) > MAX_CHARS) break;
    if (/\d/.test(text)) observeMoneyFormats(text, formats);
    for (const m of text.matchAll(/\(([A-Z]{2,8})\)/g)) {
      const letters = m[1];
      const words = text
        .slice(Math.max(0, m.index - 160), m.index)
        .match(LETTERS)
        ?.slice(-letters.length);
      // Short forms collide with everyday words. Require a written
      // title-case expansion, not two stray capitals in a heading.
      if (letters.length < 4 && !words?.every(w => /^[A-Z][a-z]/.test(w))) continue;
      if (!hasKnownAcronym(letters) && words?.map(w => w[0]).join('') === letters && initialisms.size < 1024)
        initialisms.add(letters);
    }
    for (const m of text.matchAll(/\b[A-Za-z]{4,40}\b/g)) {
      const word = m[0];
      if (!/[a-z][A-Z]/.test(word)) continue;
      const key = word.toUpperCase();
      if (!forms.has(key) && forms.size < MAX_VOCABULARY) forms.set(key, { word, count: 0 });
      const form = forms.get(key);
      if (form) form.count = form.word === word ? form.count + 1 : -Infinity;
    }
  }
  return { forms, initialisms, formats };
}

// Require three consecutive titles in the table of contents. Even then,
// only annotate a matching opening line, never an occurrence in the body.
function learnHeadings(chapters) {
  const headings = new Map();
  let run = [];
  for (let index = 0; index < chapters.length; index++) {
    const title = String(chapters[index].title || '').trim();
    const token = title.match(/^([IVXLCDMⅠ-Ⅿ]{1,15})(?=\s|$)/u)?.[1];
    const value = token && romanToInteger(token.normalize('NFKC'));
    if (!value || value !== run.at(-1)?.value + 1) run = [];
    if (!value) continue;
    run.push({ index, token, value, title });
    if (run.length >= 3) {
      for (const item of run.slice(run.length === 3 ? 0 : -1)) headings.set(item.index, item);
    }
  }
  return headings;
}

function bookVocabulary(chapters) {
  if (!cache.has(chapters)) {
    const pages = chapters.sourceDocument?.pages || [];
    const edits = learnWraps(pages);
    const targets = new Set([...edits.keys()].map(key => key.split('|')[1]));
    cache.set(chapters, {
      ...learnTerms(chapters),
      headings: learnHeadings(chapters),
      edits,
      targets,
      readings: new Map()
    });
  }
  return cache.get(chapters);
}

function bookEdits(chapters, index, language = 'en') {
  const text = chapters?.[index]?.text;
  if (!text || normalizeLanguageCode(language || 'en') !== 'en') return [];
  if (precomputed.has(chapters)) return precomputed.get(chapters).get(index) || [];
  const { forms, initialisms, formats, headings, edits, targets, readings } = bookVocabulary(chapters);
  if (readings.has(index)) return readings.get(index);
  const changes = [];
  const add = (start, source, kind, replacement) => {
    if (source !== replacement) changes.push({ start, end: start + source.length, kind, replacement });
  };
  const heading = headings.get(index);
  if (heading && text.split('\n', 1)[0].trim() === heading.title) {
    add(text.indexOf(heading.token), heading.token, 'chapter-sequence', integerToCardinalWords(heading.value));
  }
  applyMoneyFormats(text, formats, add);
  if (edits.size) {
    for (const match of text.matchAll(/\p{L}+(?:- ?\p{Ll}+)?/gu)) {
      const value = match[0],
        start = match.index;
      const visible = value.replace('- ', '-');
      if (!targets.has(fold(visible))) continue;
      const choice = edits.get(contextKey(text, start, start + value.length, visible));
      // The exact letters, including casing, must survive an edit.
      if (choice && choice.replace(/[- ]/g, '') === value.replace(/[- ]/g, ''))
        add(start, value, 'line-break', choice);
    }
  }
  if (initialisms.size || forms.size) {
    for (const match of text.matchAll(/\b[A-Z]{2,40}\b/g)) {
      const token = match[0],
        learned = forms.get(token);
      if (learned?.count >= 2 && !hasKnownAcronym(token)) add(match.index, token, 'spelling', learned.word);
      else if (initialisms.has(token)) add(match.index, token, 'initialism', [...token].join(' '));
    }
  }
  changes.sort((a, b) => a.start - b.start || b.end - a.end);
  readings.set(index, changes);
  return changes;
}

// Both lists use original offsets. Authorised pronunciation edits always
// win, including a rule that starts inside a proposed correction.
function applyReadingEdits(text, automatic, manual = []) {
  if (!automatic.length && !manual.length) return text;
  const parts = [];
  let cursor = 0,
    next = 0;
  const append = edit => {
    if (edit.start < cursor) return;
    parts.push(text.slice(cursor, edit.start), edit.replacement);
    cursor = edit.end;
  };
  for (const edit of automatic) {
    while (next < manual.length && manual[next].end <= edit.start) append(manual[next++]);
    if (next >= manual.length || manual[next].start >= edit.end) append(edit);
  }
  while (next < manual.length) append(manual[next++]);
  parts.push(text.slice(cursor));
  return parts.join('');
}

function bookReading(chapters, index, language = 'en') {
  return applyReadingEdits(chapters[index]?.text || '', bookEdits(chapters, index, language));
}

// Workers only receive text and titles. The source document on a chapter
// array is non-enumerable and would be lost in a structured clone.
function planBookEdits({ chapters, pages }) {
  chapters.sourceDocument = { pages };
  const result = new Map();
  for (let i = 0; i < chapters.length; i++) {
    const edits = bookEdits(chapters, i);
    if (edits.length) result.set(i, edits);
  }
  return result;
}

async function prepareBookReadings(chapters, language = 'en') {
  if (!chapters?.length || normalizeLanguageCode(language || 'en') !== 'en' || precomputed.has(chapters)) return;
  if (pending.has(chapters)) return pending.get(chapters);
  const pages = chapters.sourceDocument?.pages || [];
  const length = (list, field) => list.reduce((n, item) => n + (item[field]?.length || 0), 0);
  if (length(chapters, 'text') > MAX_CHARS || length(pages, 'rawText') > MAX_CHARS) {
    precomputed.set(chapters, new Map());
    return;
  }
  const book = {
    chapters: chapters.map(({ title, text }) => ({ title, text })),
    pages: pages.map(({ pageNumber, rawText }) => ({ pageNumber, rawText }))
  };
  const { getChunkPlanPool } = require('./chunk-plan-pool');
  const job = getChunkPlanPool()
    .planBook(book)
    .then(result => {
      precomputed.set(chapters, result);
    })
    .finally(() => pending.delete(chapters));
  pending.set(chapters, job);
  return job;
}

module.exports = { bookEdits, applyReadingEdits, bookReading, planBookEdits, prepareBookReadings };
