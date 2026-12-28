'use strict';

const { primaryCreatorDisplay } = require('./search-work-normalization');
const { integerToCardinalWords, integerToOrdinalWords, romanToInteger } = require('./tts-number-words');

// These are search signals only. Edition identity, recommendations and
// file selection must still use the original, unmodified metadata.
const MATCH = { PARTIAL: 1, FIELD: 2, TITLE: 3, EXACT: 4 };
function text(value) {
  return String(value || '').slice(0, 400).normalize('NFKD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/['’]/g, '').replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const contains = (phrase, part) => Boolean(part) && (' ' + phrase + ' ').includes(' ' + part + ' ');
const core = phrase => phrase.split(' ').filter(word => !/^(?:a|an|the|and|of)$/.test(word)).join(' ');

function mentionsSeries(query, series) {
  return contains(core(text(query)), core(text(series)));
}

function namesSeries(query, series) {
  const label = core(text(series)), term = core(text(query));
  return label && (term === label || term === label + ' series');
}

// A field may precede or follow a title. Never take arbitrary words out
// of the middle of a title just because they occurred in another field.
function stripField(phrase, field) {
  if (!field) return phrase;
  if (phrase === field) return '';
  if (phrase.startsWith(field + ' ')) return phrase.slice(field.length + 1);
  if (phrase.endsWith(' ' + field)) return phrase.slice(0, -field.length - 1);
  return phrase;
}

function authorForms(author) {
  const writer = text(primaryCreatorDisplay(author));
  if (!writer) return [];
  const parts = writer.split(' ');
  const last = parts.pop();
  const forms = new Set([writer, last]);
  if (parts.length) {
    forms.add([last, ...parts].join(' '));
    if (parts.every(part => part.length === 1)) forms.add(parts.join('') + ' ' + last);
  }
  return [...forms];
}

// Correct at most one inserted or transposed letter in a connector.
// Both neighboring words must surround it in the actual title. This
// never changes a distinguishing title word or its position.
function repairLink(term, title) {
  const tokens = term.split(' ');
  const source = title.replace(/ (?:the|an?) /g, ' ');
  for (let i = 1; i < tokens.length - 1; i++) {
    const word = tokens[i];
    if (word.length < 2 || word.length > 4 || contains(title, word)) continue;
    for (let j = 0; j < word.length; j++) {
      const left = word.slice(0, j), right = word.slice(j + 1);
      const edits = [left + right];
      if (right) edits.push(left + right[0] + word[j] + right.slice(1));
      for (const link of edits) {
        if (!/^(?:and|of|in|on|to)$/.test(link)) continue;
        if (!contains(source, [tokens[i - 1], link, tokens[i + 1]].join(' '))) continue;
        tokens[i] = link;
        return tokens.join(' ');
      }
    }
  }
  return term;
}

// Only read spelled-out numbers beside a volume marker. Reuse the
// project's number vocabulary and the same 1–99 range as the file parser.
const cardinals = new Map(), ordinals = new Map();
for (let i = 1; i <= 99; i++) {
  cardinals.set(text(integerToCardinalWords(i)), i);
  ordinals.set(text(integerToOrdinalWords(i)), i);
}

function volumeHint(phrase) {
  const words = phrase.split(' ');
  const marker = words.findIndex(word => /^(?:book|vol|volume)$/.test(text(word)));
  function hint(volume, start, end) {
    const before = words.slice(0, start).join(' '), after = words.slice(end).join(' ');
    const explicit = marker >= 0 || words[start].startsWith('#');
    const numeric = explicit || /^\d+$/.test(words[start]);
    return { volume, explicit, numeric, before, after, rest: [before, after].filter(Boolean).join(' ') };
  }
  if (marker >= 0) {
    for (const size of [2, 1]) {
      const value = text(words.slice(marker + 1, marker + 1 + size).join(' '));
      if (cardinals.has(value)) return hint(cardinals.get(value), marker, marker + 1 + size);
      if (size > marker) continue;
      const ordinal = text(words.slice(marker - size, marker).join(' '));
      if (ordinals.has(ordinal)) return hint(ordinals.get(ordinal), marker - size, marker + 1);
      const digits = ordinal.match(/^(\d{1,2})(?:st|nd|rd|th)$/);
      if (digits) return hint(Number(digits[1]), marker - size, marker + 1);
    }
  }
  // A bare number suggests a lookup. Only verified series metadata can
  // make it a constraint. Keep numbers in ordinary book titles intact.
  const index = marker >= 0 ? marker + 1 : words.findIndex(word => /^#?(?:\d{1,2}|[ivxlcdm]+)$/i.test(word));
  if (index < 0 || index >= words.length) return null;
  const number = text(words[index]);
  const volume = /^\d{1,2}$/.test(number) ? Number(number) : romanToInteger(number);
  if (volume === null || volume > 99) return null;
  return hint(volume, marker >= 0 ? marker : index, index + 1);
}

// A shared volume number is not evidence of a shared title. When the
// reader supplies a series or title with that number, require at least
// one of its words before spending a detail request on a known listing.
function listingFilter(query) {
  const numbered = volumeHint(query.trim().replace(/\s+/g, ' '));
  if (!numbered?.numeric) return () => true;
  const required = core(text(numbered.rest)).split(' ').filter(word => /\p{L}/u.test(word));
  return ({ credit }) => {
    if (!required.length || !credit) return true;
    const label = text(credit.title + ' ' + credit.author);
    return required.some(word => contains(label, word));
  };
}

function titleScore(typed, name, series) {
  if (!typed || !name) return 0;
  // A literal title was already checked before dropping articles. An
  // article alone must not promote a volume over its series siblings.
  if (series && (typed === series || typed === series + ' series')) return MATCH.FIELD;
  if (typed === name) return MATCH.TITLE;
  const part = stripField(typed, series);
  const target = stripField(name, series);
  if (part && (part === target || part === name)) return MATCH.TITLE;
  // A catalog can index a standalone book under its full title, including
  // a series the reader already prefixed to the query.
  if (typed.endsWith(' ' + name) && name.endsWith(' ' + typed.slice(0, -name.length - 1))) return MATCH.TITLE;
  return contains(name, typed) || contains(target, part) ? MATCH.PARTIAL : 0;
}

// A standalone title may itself supply a boundary. Both sides must
// match in full, retaining the word order within each side.
function reorderedTitle(typed, name) {
  for (const boundary of name.matchAll(/ (?:and|of) /g)) {
    const left = core(name.slice(0, boundary.index));
    const right = core(name.slice(boundary.index + boundary[0].length));
    if (left && right && typed === right + ' ' + left) return true;
  }
  return false;
}

// A numbered series field can sit on either side of a standalone
// title. Interpret it for ranking only. In particular, do not attach a
// volume to the result: that field controls which files get imported.
function catalogFields(title) {
  const parts = String(title || '').slice(0, 400).split(/\s+[-–—]\s+|[:：]|[([]/u, 2);
  if (parts.length !== 2) return;
  for (const side of [1, 0]) {
    const field = text(parts[side].split(/[)\]]/, 1)[0]);
    const hint = volumeHint(field);
    if (hint?.numeric && hint.before && !hint.after) {
      return { title: text(parts[1 - side]), series: hint.before, volume: hint.volume };
    }
  }
}

function searchRelevance(query, { title, author, series, volume }) {
  const term = text(query), name = text(title);
  if (!term) return 0;
  if (term === name) return MATCH.EXACT;
  const fields = !series && catalogFields(title);
  const fullTitle = fields?.title || name;
  const target = core(fullTitle), context = core(fields?.series || text(series));
  const position = volume || fields?.volume;
  const prefix = core(text(String(query).slice(0, 400).split(/[:：–—]/, 1)[0]));
  const label = context || (prefix !== core(term) && contains(target, prefix) ? prefix : '');
  const numbered = position && volumeHint(term);
  const constrained = numbered && (numbered.explicit || contains(core(numbered.rest), context));
  if (constrained && numbered.volume !== position) return 0;
  const phrase = constrained ? numbered.rest : term;
  const compare = value => {
    const typed = core(repairLink(value, fullTitle));
    return !label && typed.length === target.length && reorderedTitle(typed, name)
      ? MATCH.TITLE : titleScore(typed, target, label);
  };
  let score = compare(phrase);
  for (const credit of authorForms(author)) {
    if (phrase === credit) score = Math.max(score, MATCH.FIELD);
    else if (contains(credit, phrase)) score = Math.max(score, MATCH.PARTIAL);
    const rest = stripField(phrase, credit);
    if (rest !== phrase && rest) score = Math.max(score, compare(rest.replace(/ by$/, '')));
  }
  return constrained && score ? MATCH.TITLE : score;
}

// A catalog may reveal the field boundary after the first lookup.
// Derive a better subtitle from the reader's original words, keeping
// articles intact. Never send text from a provider to another service.
function titleWithinSeries(query, series) {
  const words = query.trim().split(/\s+/);
  const label = text(series);
  for (let i = 1; i < words.length; i++) {
    const left = words.slice(0, i).join(' '), right = words.slice(i).join(' ');
    const part = text(left) === label ? right : text(right) === label ? left : '';
    if (core(text(part)) && !volumeHint(part) && /\p{L}/u.test(part)) return part;
  }
}

// Search fragments retrieve candidates, never establish a match. Use an
// explicit field boundary first, then try balanced prefixes and suffixes.
// Limit the work regardless of query length or the number of providers.
function searchFragments(query, { linked, catalog }) {
  const raw = query.trim().replace(/\s+/g, ' ');
  const seen = new Set([text(raw)]), terms = [];
  function add(value) {
    const key = text(value);
    if (terms.length === 4 || !core(key) || key === 'series' || !/\p{L}/u.test(key) || seen.has(key)) return;
    seen.add(key);
    terms.push(value);
  }
  // With an explicit byline, spend lookups on the title. The original
  // query (including the author) is still used to grade every hit.
  const title = raw.split(/ by /iu, 1)[0];
  add(title);
  const numbered = volumeHint(title);
  const phrase = numbered?.rest || title;
  if (numbered) {
    // With explicit numbering the most useful index is the series,
    // especially when the bare title is also the name of a single book.
    const series = (numbered.before || numbered.after).replace(/[,.:]+$/, '');
    if (catalog && !linked && series && numbered.numeric) add(series + ' series');
    add(numbered.before);
    add(numbered.after);
    add(phrase);
  }
  // Delimiters take precedence over connectors inside either field.
  // For example, a series name can itself contain a conjunction.
  const fields = phrase.split(/\s*[:：–—()]\s*| - /u).filter(Boolean);
  if (fields.length > 1) fields.forEach(add);
  const joined = phrase.split(linked ? / (?:and|&) (?:the |an? )?/iu : / (?:and|&) (?:the |an? )/iu);
  if (joined.length > 1) joined.forEach(add);
  if (!linked && terms.length < 4) {
    for (const candidate of phraseCandidates(phrase)) {
      add(candidate.value);
      if (terms.length === 4) break;
    }
  }
  return terms;
}

function phraseCandidates(phrase) {
  const words = phrase.split(' ');
  const positions = words.map((word, i) => core(text(word)) && !/^(?:in|on|to)$/iu.test(word) ? i : -1)
    .filter(i => i >= 0);
  if (positions.length === 1) return [{ value: words[positions[0]] }];
  const candidates = [];
  for (let i = 1; i < positions.length; i++) {
    const end = positions[i - 1] + 1;
    let start = positions[i];
    if (start > end && /^(?:the|an?)$/iu.test(words[start - 1])) start--;
    const distance = Math.abs(positions.length - 2 * i);
    const linkedWords = start > end;
    const left = words.slice(0, end).join(' '), right = words.slice(start).join(' ');
    // Balance the fields, then prefer a boundary outside a connected phrase.
    // When both directions are equally likely, keep the more specific names.
    // Across a preposition, try its object (including an article) first.
    candidates.push({ value: left, distance, linkedWords, priority: linkedWords ? 0 : i, prefix: true },
      { value: right, distance, linkedWords, priority: linkedWords ? 1 : positions.length - i, prefix: false });
  }
  return candidates.sort((a, b) => a.distance - b.distance || a.linkedWords - b.linkedWords ||
    b.priority - a.priority || b.prefix - a.prefix);
}

module.exports = { MATCH, searchText: text, searchRelevance, mentionsSeries, namesSeries, searchFragments, listingFilter, titleWithinSeries };
