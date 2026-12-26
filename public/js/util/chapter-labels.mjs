import { isPlayableChapter } from './chapter-playability.mjs';

// A boundary alone says nothing about how the label was obtained. A
// generated label from the first line may still contain body prose.
export function hasAuthoredTitle(chapter) {
  return chapter?.fromToc === true || chapter?.tocTitleSource === 'href' ||
    ['toc-href', 'heading', 'spine', 'printed-page-heading'].includes(chapter?.titleSource);
}

export function expandNumericChapterTitle(title) {
  const normalized = String(title || '').replace(/\s+/g, ' ').trim();
  return /^\d+$/.test(normalized) ? `Chapter ${normalized}` : normalized;
}

const COMMON_SENTENCE_ABBREVIATION = /(?:\b(?:vs|mr|mrs|ms|dr|prof|sr|jr|st|no|vol|rev|etc|e\.g|i\.e)|(?:^|\s)[a-z])\.$/i;

export function firstDisplaySentence(text, options = {}) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  const minLength = Number.isFinite(options.minLength) ? options.minLength : 1;
  const maxLength = Number.isFinite(options.maxLength) ? options.maxLength : 80;
  const boundary = /[.!?](?=\s+[A-Z"'])/g;
  let match;

  while ((match = boundary.exec(raw))) {
    const candidate = raw.slice(0, match.index + 1).trim();
    if (candidate.length < minLength) continue;
    if (candidate.length > maxLength) return '';
    if (match[0] === '.' && COMMON_SENTENCE_ABBREVIATION.test(candidate)) continue;
    return candidate;
  }

  return '';
}

// Only for inferred or legacy labels. A sentence boundary followed by
// more text can signal a leaked opening paragraph. A verb by itself cannot.
function inferredSubtitle(text) {
  const end = findTitleSentenceEnd(text);
  if (end < 0 || end === text.length - 1) return text.length <= 80 ? text : '';
  const candidate = text.slice(0, end).trim();
  const words = candidate.split(/\s+/);
  const capitals = words.filter(word => /^["'“‘(]*\p{Lu}/u.test(word));
  if (words.length > 3 && capitals.length < 2) return '';
  return candidate;
}

export function inferredChapterTitle(raw, normalizeCase = value => value) {
  const marker = chapterMarker(raw);
  if (marker) {
    const tail = raw.slice(marker.label.length);
    const punctuation = tail.match(/^\s*([:.)\-–—])/)?.[1] || '';
    const suffix = tail.replace(/^\s*[:.)\-–—]?\s*/, '');
    if (marker.explicit || /[.!?]\s+[A-Z"']/.test(suffix)) {
      const prefix = normalizeCase(marker.label) + (marker.explicit ? '' : punctuation);
      const subtitle = inferredSubtitle(suffix);
      return subtitle ? `${prefix} ${normalizeCase(subtitle)}` : prefix;
    }
  }
  const sentence = firstDisplaySentence(raw, { minLength: 12, maxLength: 80 });
  if (sentence) return sentence;
  return raw.length <= 80 ? raw : `${raw.slice(0, 77).trim()}...`;
}

function findTitleSentenceEnd(text, maxLength = 80) {
  const boundary = /[.!?](?=\s+[A-Z"']|$)/g;
  let match;
  while ((match = boundary.exec(text)) !== null) {
    if (match.index > maxLength) return -1;
    if (match[0] === '.') {
      const prefix = text.slice(0, match.index + 1);
      if (
        /\b(?:Mr|Mrs|Ms|Dr|Prof|St|vs|v|etc|Jr|Sr|No|Nos|Vol|Dept|Inc|Ltd|Co)\.$/i.test(prefix) ||
        /\b[A-Z]\.$/.test(prefix)
      ) {
        continue;
      }
    }
    return match.index;
  }
  return -1;
}

const NON_NARRATIVE_TYPES = new Set([
  'cover',
  'copyright',
  'toc',
  'frontmatter',
  'backmatter',
  'author',
  'divider'
]);

export function isNarrativeChapter(chapter) {
  // Publication history on a title page can itself be a numbered-looking TOC entry.
  return Boolean(chapter && !chapter.empty && !NON_NARRATIVE_TYPES.has(chapter.type) &&
    !/^\s*\d{4}\s*\((?:written|revised|published)\)/i.test(chapter.title));
}

const CARDINAL_CHAPTER_NUMBERS = new Map(Object.entries({
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90
}));

export function romanChapterNumber(value) {
  const roman = String(value || '').toUpperCase();
  if (!roman || !/^M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/.test(roman)) return null;
  const values = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let index = 0; index < roman.length; index++) {
    const current = values[roman[index]];
    const next = values[roman[index + 1]] || 0;
    total += current < next ? -current : current;
  }
  return total > 0 ? total : null;
}

// Consume the longest valid English cardinal up to 999. Retain its exact
// spelling so the subtitle starts after all number words and separators.
function cardinalMarker(text, allowHundreds = true) {
  const first = text.match(/^[a-z]+(?![\p{L}\p{N}])/iu)?.[0];
  let number = CARDINAL_CHAPTER_NUMBERS.get(first?.toLowerCase());
  if (!number) return null;
  let label = first;
  const tail = text.slice(first.length);
  const hundred = tail.match(/^ hundred(?![\p{L}\p{N}])/iu)?.[0];
  if (allowHundreds && number < 10 && hundred) {
    label += hundred;
    number *= 100;
    const join = text.slice(label.length).match(/^ (?:and )?/i)?.[0];
    if (join) {
      const units = cardinalMarker(text.slice(label.length + join.length), false);
      if (units) return { label: label + join + units.label, number: number + units.number };
    }
  } else if (number >= 20 && number % 10 === 0) {
    const ones = tail.match(/^[ -]([a-z]+)(?![\p{L}\p{N}])/iu);
    const digit = CARDINAL_CHAPTER_NUMBERS.get(ones?.[1].toLowerCase());
    if (digit && digit < 10) {
      label += ones[0];
      number += digit;
    }
  }
  return { label, number };
}

// Return the exact prefix so the player removes all of "Chapter Twenty
// One" and never guesses where the title begins from a word count.
export function chapterMarker(title) {
  const normalized = String(title || '').replace(/\s+/g, ' ').trim();
  const prefix = normalized.match(/^(?:chapter\s+|ch\.\s*|ch\s+|ch(?=\d))/i)?.[0] || '';
  const rest = normalized.slice(prefix.length);
  const token = rest.match(/^(\d+|[a-z]+)(?![\p{L}\p{N}])/iu)?.[1];
  if (!token) return null;
  let marker = token;
  let number;
  if (/^\d+$/.test(token)) {
    number = Number(token);
    if (!Number.isSafeInteger(number)) return null;
  } else {
    const roman = prefix || token === token.toUpperCase() || token === token.toLowerCase()
      ? romanChapterNumber(token) : null;
    const cardinal = cardinalMarker(rest);
    const first = rest.match(/^the first(?![\p{L}\p{N}])/iu)?.[0];
    marker = cardinal?.label || first || token;
    number = cardinal?.number ?? (first ? 1 : roman);
    if (!prefix) {
      // A first-person title and an author's initials are not numerals.
      if (/^[A-Z]\.\s*[A-Z]\./.test(rest)) return null;
      if (!/^(?:[.:)\-–—]|$)/.test(rest.slice(marker.length)) && !(roman && token.length > 1 && /^[IVXLCDM]+\s/.test(rest))) return null;
    }
  }
  return number == null ? null : { number, label: prefix + marker, explicit: Boolean(prefix) };
}

function chapterNumberFromTitle(title) {
  return chapterMarker(title)?.number ?? null;
}

export function chapterListItemState(index, currentIndex) {
  return Number(index) === Number(currentIndex) ? 'active' : 'available';
}

// ---- The one chapter numbering rule ----------------------------------------
// Every surface that numbers chapters (the player's chapter row, the chapter
// sheet, the mini player, the Recent sheet, the Continue strip and library
// rows) uses chapterNumbering(), so a book never reads "Section 8 of 62" in
// one place and "50 chapters" in another.
//
//   1. Authored numbers win when they are trustworthy: an explicit marker or
//      multiple numbered titles ("Chapter Two", "12", "XX ...")
//      and those numbers strictly increase between chapters. Consecutive
//      parts of the same chapter share its number. The number is
//      the authored one and the total is the highest authored number.
//      Unnumbered narrative pieces (Prologue, Interlude) keep their own name.
//   2. Otherwise (no authored numbers, or numbering that restarts per part,
//      as in "Part II — Chapter 1"), chapters are counted in reading order:
//      the items typed `chapter` when the book has any, else every narrative
//      item. The total is that count.
//   3. Front and back matter, contents, dividers and empty sections never get
//      a number; they are shown by name.
//
// Returns { mode: 'authored' | 'ordinal', total, numbers } where numbers[i]
// is the displayed number for index i, or null.
const numberingCache = new WeakMap();

// Some TOCs split one authored chapter into independently playable parts.
// Keep the original indices for audio, bookmarks and offline storage.
function chapterPart(title, marker) {
  if (!marker?.explicit) return null;
  const raw = title.replace(/\s+/g, ' ').trim();
  const suffix = raw.match(/(?:\.? *[—–-] *|\. +)Part +(\d+|[IVXLCDM]+)\.?$/i);
  if (!suffix) return null;
  const order = Number(suffix[1]) || romanChapterNumber(suffix[1]);
  if (!order || !Number.isSafeInteger(order)) return null;
  const heading = raw.slice(0, suffix.index).trim();
  const name = heading.slice(marker.label.length).replace(/^\s*[:.—–-]?\s*/, '');
  return { heading, name, order, rest: `Part ${suffix[1].toUpperCase()}` };
}

export function chapterNumbering(chapters) {
  const list = Array.isArray(chapters) ? chapters : [];
  const cached = numberingCache.get(list);
  if (cached && cached.length === list.length) return cached.result;
  const numbers = new Array(list.length).fill(null);
  const narrative = [];
  list.forEach((chapter, index) => { if (isNarrativeChapter(chapter)) narrative.push(index); });

  const authored = [];
  const parts = [];
  let previous;
  for (const index of narrative) {
    const title = String(list[index].title || '').trim();
    const marker = chapterMarker(title);
    if (!marker?.number) {
      previous = null;
      continue;
    }
    const part = chapterPart(title, marker);
    const continuation = part && previous?.part?.heading === part.heading &&
      part.order === previous.part.order + 1 &&
      list[previous.index].groupHeading === list[index].groupHeading &&
      list.slice(previous.index + 1, index).every(item => item?.empty);
    if (continuation) {
      previous.part.start ??= previous.index;
      part.start = previous.part.start;
      parts[previous.index] = previous.part;
      parts[index] = part;
    }
    authored.push({ index, number: marker.number, continuation });
    previous = { index, part };
  }
  // A single number in a title such as "24 Hours in Tulsa" cannot
  // establish numbering for an otherwise unnumbered collection.
  const isolated = authored.length === 1 && narrative.length > 1 &&
    !chapterMarker(list[authored[0].index].title).explicit;
  const increasing = !isolated && authored.length > 0 &&
    authored.every((entry, position) => position === 0 || entry.continuation || entry.number > authored[position - 1].number);

  let result;
  if (increasing) {
    authored.forEach(entry => { numbers[entry.index] = entry.number; });
    result = { mode: 'authored', total: authored[authored.length - 1].number, numbers, parts };
  } else {
    const typed = narrative.filter(index => list[index]?.type === 'chapter');
    const counted = typed.length && !isolated ? typed : narrative;
    counted.forEach((index, position) => { numbers[index] = position + 1; });
    result = { mode: 'ordinal', total: counted.length, numbers };
  }
  if (list.length) numberingCache.set(list, { length: list.length, result });
  return result;
}

// The book's chapter count under the same rule: a library row says
// "34 chapters" where the player says "Chapter 12 of 34".
export function chapterTotal(chapters) {
  return chapterNumbering(chapters).total;
}

// The position label for one index under the rule above.
//   "Chapter 12 of 50"  (default: the player's chapter row)
//   "Ch 12 of 50"       ({ short: true }: mini player)
//   "Ch 12"             ({ short: true, withTotal: false }: Continue, Recent)
// An unnumbered section returns its own name ("Prologue", "Copyright").
export function chapterPositionLabel(chapters, currentIndex, { short = false, withTotal = true } = {}) {
  const list = Array.isArray(chapters) ? chapters : [];
  if (!list.length) return '';
  const index = Math.max(0, Math.min(list.length - 1, Number(currentIndex) || 0));
  const { numbers, total, parts } = chapterNumbering(list);
  const number = numbers[index];
  if (number) {
    const word = short ? 'Ch' : 'Chapter';
    const label = withTotal ? `${word} ${number} of ${total}` : `${word} ${number}`;
    return parts?.[index] ? `${label} · ${parts[index].rest}` : label;
  }
  return expandNumericChapterTitle(list[index]?.title) || `Section ${index + 1}`;
}

// True when a displayed title already starts with the chapter's number
// ("6. That he has received…" for chapter 6), so a number column would
// repeat it.
export function titleLeadingNumber(title) {
  return chapterNumberFromTitle(title);
}

export function titleRepeatsChapterNumber(title, number) {
  const value = Number(number);
  return Number.isFinite(value) && value > 0 && chapterNumberFromTitle(title) === value;
}

// The chapter sheet's number column ("01"), same rule.
export function chapterListOrdinal(chapters, currentIndex) {
  const list = Array.isArray(chapters) ? chapters : [];
  const index = Number(currentIndex);
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return '';
  const number = chapterNumbering(list).numbers[index];
  return number ? String(number).padStart(2, '0') : '';
}

export function chapterProgressContext(chapters, currentIndex) {
  return chapterPositionLabel(chapters, currentIndex);
}

// The resume-point label every compact surface uses (Continue strip,
// Recent sheet): the mini player's "Ch 12 of 50" without the total.
export function chapterResumeLabel(chapters, currentIndex) {
  return chapterPositionLabel(chapters, currentIndex, { short: true, withTotal: false });
}

// Preserve physical indices for audio, positions and automatic advancement.
export function chapterStartIndex(chapters, index) {
  return chapterNumbering(chapters).parts?.[index]?.start ?? index;
}

export function chapterListRows(chapters) {
  const { parts } = chapterNumbering(chapters);
  const rows = [];
  chapters.forEach((chapter, index) => {
    if (chapter.empty) return;
    const part = parts?.[index];
    if (part && part.start !== index) {
      rows.at(-1).indices.push(index);
    } else {
      rows.push({ chapter: part ? { ...chapter, title: part.heading } : chapter, index, indices: [index] });
    }
  });
  return rows;
}

// ---- Shared part prefixes ------------------------------------------------------
// "Part I: Sick Kids — Chapter 1", "Part I: Sick Kids — Chapter 2": when
// neighbouring listed rows start with the same name followed by a separator
// (" — ", " – ", " - " or ": "), the chapter sheet shows that name once as a
// group heading and each row keeps only the rest. Returns, per index,
// { heading, rest } or null. Empty sections are skipped when finding
// neighbours; a heading needs at least two rows.
const TITLE_SEPARATOR = /\s+[—–-]\s+|:\s+/g;

function titlePrefixCandidates(title) {
  const raw = String(title || '').replace(/\s+/g, ' ').trim();
  const candidates = [];
  for (const match of raw.matchAll(TITLE_SEPARATOR)) {
    const heading = raw.slice(0, match.index).trim();
    const rest = raw.slice(match.index + match[0].length).trim();
    if (heading && rest) candidates.push({ heading, rest });
  }
  return candidates.reverse(); // longest heading first
}

export function sharedTitlePrefixes(chapters) {
  const list = Array.isArray(chapters) ? chapters : [];
  const result = new Array(list.length).fill(null);
  const listed = [];
  list.forEach((chapter, index) => { if (chapter && !chapter.empty) listed.push(index); });
  const candidates = listed.map(index => titlePrefixCandidates(list[index]?.title));
  const shares = (position, heading) => Boolean(candidates[position]?.some(candidate => candidate.heading === heading));
  const chosen = candidates.map((own, position) => own.find(candidate =>
    shares(position - 1, candidate.heading) || shares(position + 1, candidate.heading)) || null);
  // A row keeps its heading only when a neighbour chose the same one, so a
  // lone "Part I: Y" next to a "Part I: X" run does not open a one-row group.
  let changed = true;
  while (changed) {
    changed = false;
    chosen.forEach((match, position) => {
      if (!match) return;
      const paired = chosen[position - 1]?.heading === match.heading || chosen[position + 1]?.heading === match.heading;
      if (!paired) { chosen[position] = null; changed = true; }
    });
  }
  listed.forEach((index, position) => { result[index] = chosen[position]; });
  return result;
}

// Labels for every index, trimmed for storage in the per-book meta cache
// so the library can label resume points without loading the book.
export function chapterResumeLabels(chapters, maxLength = 28) {
  const list = Array.isArray(chapters) ? chapters : [];
  return list.map((_, index) => {
    const label = chapterResumeLabel(list, index);
    return label.length > maxLength ? `${label.slice(0, maxLength - 1).trimEnd()}…` : label;
  });
}

// Preload, online playback and downloaded previews must open at the same
// section. Prefer a substantial prologue before Chapter 1 and never skip an
// earlier story just because a later title has a generated chapter number.
export function findPreferredStartChapterIndex(chapters) {
  const list = Array.isArray(chapters) ? chapters : [];
  let firstPlayable = -1;
  let firstNarrative = -1;
  let firstSubstantial = -1;
  let prologue = -1;
  for (const [index, chapter] of list.entries()) {
    if (!isPlayableChapter(chapter)) continue;
    if (firstPlayable === -1) firstPlayable = index;
    if (!isNarrativeChapter(chapter)) continue;
    if (firstNarrative === -1) firstNarrative = index;
    const marker = chapterMarker(chapter.title);
    if (marker?.number === 1 && (marker.explicit || chapterNumbering(list).mode === 'authored' ||
        /^(?:1|i|one)\s*[:.)\p{Pd}]/iu.test(chapter.title))) return prologue === -1 ? index : prologue;
    const length = Number.isFinite(chapter.textLength) ? chapter.textLength : String(chapter.text || '').trim().length;
    if (prologue === -1 && /^prologue\b/i.test(chapter.title) && length > 500) prologue = index;
    if (firstSubstantial === -1 && (chapter.type === 'chapter' || length > 500)) firstSubstantial = index;
  }
  if (firstSubstantial !== -1) return firstSubstantial;
  if (firstNarrative !== -1) return firstNarrative;
  return Math.max(0, firstPlayable);
}

const CHAPTER_TYPE_LABELS = {
  frontmatter: 'Front matter',
  backmatter: 'Back matter',
  copyright: 'Copyright',
  toc: 'Contents',
  divider: 'Divider',
  cover: 'Cover',
  author: 'About the author',
  'pdf-page-group': 'Pages'
};

export function friendlyChapterType(type) {
  const key = String(type || '').trim().toLowerCase();
  if (!key) return '';
  if (CHAPTER_TYPE_LABELS[key]) return CHAPTER_TYPE_LABELS[key];
  const words = key.replace(/[-_]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
