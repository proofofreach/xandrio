'use strict';

// Artwork only. These comparisons never select a recording or a file.
const { normalizeLanguageCode } = require('./book-language');
const { creatorNames, creatorIdentityProfiles, creatorProfilesCompatible, contentQualifiers, normalizedIsbns } = require('./search-work-normalization');
const { boundedTitleTypoEvidence } = require('./search-fuzzy-matching');
const { romanToInteger } = require('./tts-number-words');

function jacketTitle(value) {
  return String(value || '').slice(0, 400).normalize('NFKD').toLowerCase()
    .replace(/[\p{M}'’]/gu, '').replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .replace(/^(?:the|an?) /, '');
}

function distinctiveTitle(value) {
  const key = jacketTitle(value);
  return key.length >= 14 && new Set(key.split(' ').filter(w => w.length > 2 && !/^(?:the|and|for|with|from)$/.test(w))).size >= 3;
}

function sameWriter(a, b) {
  return typeof a === 'string' && typeof b === 'string' && (
    a.toLowerCase() === b.toLowerCase() ||
    (!/[^\p{Script=Latin}\p{P}\p{Z}\p{M}]/u.test(a + b) &&
      creatorProfilesCompatible(creatorIdentityProfiles(a), creatorIdentityProfiles(b))));
}

function sameTitle(title, target, credited) {
  const full = jacketTitle(title);
  if (target === full) return true;
  if (!credited) return false;
  // Alternate title in an edition, e.g. "Hobitten eller Ud og hjem igen".
  if (target.length >= 7 && full.startsWith(target + ' eller ')) return true;
  if (!distinctiveTitle(target)) return false;
  if (target.replace(/ the /g, ' ') === full.replace(/ the /g, ' ')) return true;
  // One missing or transposed letter in a long word. All other words
  // and every number must match. Never treat a changed volume as a typo.
  if (target.split(' ').length < 4 || /[^a-z ]/.test(target + full)) return false;
  const typo = boundedTitleTypoEvidence(target, full);
  return typo && typo.edit !== 'substitution' && typo.left.length >= 6;
}

function compatibleCredit(doc, input) {
  if (!Array.isArray(doc?.author_name) || !doc.author_name.some(name => typeof name === 'string' && name.trim())) return false;
  if (input.author ? !doc.author_name.some(name => sameWriter(input.author, name)) : !distinctiveTitle(input.title)) return false;
  const languages = Array.isArray(doc.language) ? doc.language : [doc.language];
  return !input.language || !languages.some(Boolean) || languages.some(l => normalizeLanguageCode(l) === normalizeLanguageCode(input.language));
}

// Some bookstore image links outlive their CDN. Only use the public ISBN
// from a known path after checking it against a credited catalog edition.
async function posterIsbn(input, fetchPage) {
  const isbn = /^https:\/\/prodimage\.images-bn\.com\/pimages\/(97[89]\d{10})_p\d{1,2}_v\d{1,3}_s\d{2,4}x\d{2,4}\.jpg$/.exec(input.sourceCoverUrl)?.[1];
  if (!isbn || !normalizedIsbns(isbn).includes(isbn) || !input.author || !input.title) return;
  const url = new URL('https://openlibrary.org/search.json');
  url.search = new URLSearchParams({ q: 'isbn:' + isbn, limit: '2',
    fields: 'key,author_name,editions,editions.key,editions.title,editions.subtitle,editions.language,editions.isbn' });
  const data = await fetchPage(url);
  if (!Array.isArray(data?.docs) || data.docs.length !== 1 || data.numFound > 1) return;
  const [work] = data.docs;
  if (!Array.isArray(work?.editions?.docs)) return;
  const author = input.author.replace(/^ed\.\s+/i, '');
  if (!author) return;
  for (const edition of work.editions.docs.slice(0, 5)) {
    if (!Array.isArray(edition?.isbn) || !edition.isbn.includes(isbn) || typeof edition.title !== 'string' ||
        !compatibleCredit({ ...edition, author_name: edition.author_name || work.author_name }, { ...input, author })) continue;
    // An annual may shorten the end year and repeat the series in
    // parentheses. Preserve every volume number and both years.
    const title = jacketTitle(edition.title);
    let subtitle = String(edition.subtitle || '').slice(0, 400);
    const series = /\s+\(([^()]{1,80})\)$/.exec(subtitle);
    if (series && title.startsWith(jacketTitle(series[1]) + ' ')) subtitle = subtitle.slice(0, series.index);
    subtitle = subtitle.replace(/^((?:19|20)\d\d)[–-](\d\d)$/, (_, start, end) => start + '-' + start.slice(0, 2) + end);
    if (title && jacketTitle(edition.title + ' ' + subtitle) === jacketTitle(input.title)) return isbn;
  }
}

function matchesJacket(doc, input) {
  const target = jacketTitle(input.title);
  if (!target || typeof doc?.title !== 'string' || !compatibleCredit(doc, input)) return false;

  // A series trademark is not part of an edition title. Keep qualifiers,
  // including parenthesized numbers and the scope of boxed sets.
  const title = doc.title.slice(0, 400).replace(/\s*\([\p{L} ]{1,50}®\)$/u, '');
  const subtitle = typeof doc.subtitle === 'string' ? doc.subtitle.slice(0, 400) : '';
  if (sameTitle(title + ' ' + subtitle, target, input.author)) return true;
  if (input.author && target.endsWith(' complete series') && /^(?:the )?complete (?:set|series|collection)$/i.test(subtitle)) {
    return jacketTitle(title).replace(/^(?:chronicles|tales|legends) of /, '') === target.replace(/ complete series$/, '');
  }
  const scope = contentQualifiers(subtitle);
  return !scope.volume && !scope.derivative && !scope.adapted && sameTitle(title, target, input.author);
}

// An omnibus may be catalogued under the writer's name. Require a full box
// explicitly naming the same cycle. Individual volumes and subsets fail.
function cycleBox(edition, input) {
  const stem = cycleStem(input);
  if (!stem || typeof edition.title !== 'string' || edition.subtitle || !compatibleCredit(edition, input)) return false;
  const parts = edition.title.split(/:\s+/);
  if (parts.length !== 3 || !sameWriter(input.author, parts[0]) ||
      !/^(?:a |the )?[\p{L} ]{0,60}box(?:ed)? set$/iu.test(parts[2]) ||
      /\b(?:volume|book|part|first|second|last|partial)\b/i.test(parts[2])) return false;
  const name = jacketTitle(parts[1]).replace(/ (?:novels and stories|complete novels|cycle)$/, '');
  return name === stem;
}

function cycleStem(input) {
  const key = input.author && jacketTitle(input.title);
  return key && /^([\p{L} ]{5,60}) cycle$/u.exec(key)?.[1];
}

function matchingEdition(doc, input) {
  return Array.isArray(doc?.editions?.docs) && doc.editions.docs.find(e => {
    const edition = { ...e, author_name: e?.author_name || doc.author_name, language: e?.language || doc.language };
    return matchesJacket(edition, input) || cycleBox(edition, input);
  });
}

// Even a writer without an image makes an uncredited listing ambiguous.
// A broken edition image can fall back to its work, never an adjacent hit.
function selectJacket(docs, input, peers) {
  let selected, firstWriter;
  for (const doc of docs) {
    const work = matchesJacket(doc, input);
    const edition = matchingEdition(doc, input);
    if (!work && !edition) continue;
    if (!input.author) {
      const author = doc.author_name?.[0];
      if (!author || (firstWriter && !sameWriter(author, firstWriter))) return;
      firstWriter = author;
    }
    const ids = work ? [doc.cover_i, edition?.cover_i] : [edition?.cover_i, doc.cover_i];
    const valid = [...new Set(ids.filter(id => Number.isSafeInteger(id) && id > 0))];
    if (valid.length && !selected) {
      selected = { ...doc, title: work ? doc.title : edition.title, cover_i: valid[0], alternateCoverId: valid[1] };
      // If only the edition matched, a series or translated parent may
      // fill a missing image but must never replace that edition's jacket.
      selected.alternateForMissingOnly = !work;
      if (input.author) return selected;
    }
  }
  if (selected || !peers || !input.author || input.unordered) return selected;
  const part = seriesFirst(input);
  return part ? numberedEdition(docs, input, part) : corroboratedSubtitle(docs, input, peers);
}

function seriesFirst(input) {
  if (!input.author || input.unordered) return;
  const m = /^(.{3,80}?)\s+book\s+([1-9]\d?)\s+(.{4,200})$/i.exec(input.title);
  if (m) return { title: m[3], series: m[1], number: m[2] };
}

// A series listed first can be last in an edition. Check every word and
// the book number, and never substitute the parent work's jacket here.
function numberedEdition(docs, input, part) {
  const target = jacketTitle(part.title + ' ' + part.series + ' Book ' + part.number);
  for (const doc of docs) {
    if (!Array.isArray(doc?.editions?.docs)) continue;
    for (const e of doc.editions.docs) {
      if (!Number.isSafeInteger(e?.cover_i) || e.cover_i < 1 || e.subtitle ||
          typeof e.title !== 'string' || jacketTitle(e.title) !== target) continue;
      const edition = { ...e, key: doc.key, author_name: e.author_name || doc.author_name, language: e.language || doc.language };
      if (compatibleCredit(edition, input)) return edition;
    }
  }
}

// A retelling may credit both writers. Match a complete name, the whole
// subtitle and an independent listing of the full title.
function corroboratedSubtitle(docs, input, peers) {
  const names = creatorNames(input.author);
  const target = jacketTitle(input.title);
  if (names.length !== 2 || !peers.length || target.length < 14 || target.split(' ').length < 3) return;
  let found;
  for (const doc of docs) {
    if (typeof doc?.title !== 'string' || !doc.title.trim() || typeof doc.subtitle !== 'string' || jacketTitle(doc.subtitle) !== target ||
        !Array.isArray(doc.author_name) || doc.author_name.length !== 1) continue;
    const author = doc.author_name[0];
    if (typeof author !== 'string' || !author.trim().includes(' ') ||
        !names.some(name => name.toLowerCase() === author.toLowerCase()) || !compatibleCredit(doc, { ...input, author })) continue;
    const title = doc.title + ': ' + doc.subtitle;
    const full = jacketTitle(title);
    if (full === target || !peers.some(p => !p.volume && jacketTitle(p.title) === full &&
        (!p.author || sameWriter(p.author, author)) && (!p.language || !input.language || p.language === input.language))) continue;
    if (found && (jacketTitle(found.title) !== full || found.author_name[0] !== author)) return;
    found = { ...doc, title };
  }
  if (Number.isSafeInteger(found?.cover_i) && found.cover_i > 0) return found;
}

function singleVowelChange(title, other) {
  if (title.length !== other.length || !/^[a-z]+$/.test(other)) return false;
  const i = [...title].findIndex((c, index) => c !== other[index]);
  return i > 0 && i < title.length - 1 && /[aeiou]/.test(title[i]) && /[aeiou]/.test(other[i]) &&
    title.slice(i + 1) === other.slice(i + 1);
}

// A near match alone is insufficient. Only suggest a spelling when a
// second credited recording and the author's catalog agree on it. Let the
// normal jacket lookup choose the same edition as the credited recording.
function corroboratedSpelling(works, page, input, peers) {
  if (input.unordered || !peers?.length || !/^[a-z]{10,32}$/i.test(input.title) ||
      !/\S+\s+\S+/.test(input.author) || page.some(doc => matchesJacket(doc, input) || matchingEdition(doc, input))) return;
  const title = input.title.toLowerCase();
  const writer = input.author.toLowerCase();
  let candidate;
  for (const work of works) {
    if (typeof work.title !== 'string' || work.title.length !== title.length ||
        !Array.isArray(work.author_name) || work.author_name.length !== 1 ||
        typeof work.author_name[0] !== 'string' || work.author_name[0].toLowerCase() !== writer) continue;
    const other = work.title.toLowerCase();
    if (!singleVowelChange(title, other) || !compatibleCredit(work, input)) continue;
    if (candidate && candidate !== other) return;
    candidate = other;
  }
  if (!candidate) return;
  return peers.find(p => !p.volume && p.author?.toLowerCase() === writer && p.title?.toLowerCase() === candidate &&
    (!input.language || !p.language || input.language === p.language))?.title;
}

// Only group lookups triggered by visible rows of the same search. Leave
// room for the fixed URL fields and bound both request and response sizes.
function grouped(state, group, term, fetchPage) {
  const size = encodeURIComponent(term).length + 12;
  if (size > 1500) return Promise.resolve();
  if (state[group]?.terms.has(term)) return state[group].promise;
  if (!state[group] || state[group].terms.size >= 6 || state[group].size + size > 1500) {
    const batch = { terms: new Set(), size: 0 };
    state[group] = batch;
    batch.promise = new Promise(resolve => setTimeout(resolve, 35)).then(() => {
      if (state[group] === batch) delete state[group];
      return fetchPage([...batch.terms]);
    }).catch(() => null);
  }
  state[group].terms.add(term);
  state[group].size += size;
  return state[group].promise;
}

function numberedTranslation(title) {
  // "Title (del 2)" and "Series del II - Title".
  const part = title.match(/^(.+?)\s+\(?del\s+(\d{1,3}|[IVXLCDM]{1,8})\)?(?:\s+[-–—]\s+(.+))?$/iu);
  if (part) return { title: part[3] || part[1], series: part[3] && part[1], number: Number(part[2]) || romanToInteger(part[2]) };
}

async function titlePage(input, state, fetchPage) {
  const term = numberedTranslation(input.title)?.title || seriesFirst(input)?.title || input.title;
  let title = cycleStem(input) || term.replace(/[^\p{L}\p{M}\p{N}'’]+/gu, ' ').trim();
  if (!title || (!input.author && !distinctiveTitle(title))) return [];
  // Leave the final long word out of the search phrase when there is
  // enough context. Always verify the entire title against the response.
  if (input.author && title.split(' ').length >= 5) {
    const prefix = title.replace(/ \p{L}{7,}$/u, '');
    if (distinctiveTitle(prefix) && !/\b(?:of|the|and|in|to|a|an|for)$/i.test(prefix)) title = prefix;
  }
  // Generic short titles otherwise crowd out the other books in a
  // batch. Narrow those by the credited writer and verify both locally.
  const author = String(input.author || '').replace(/[^\p{L}\p{M} .’'-]+/gu, ' ').trim();
  let phrase = 'title:"' + title + '"';
  if (author && title.split(' ').length <= 3 && !input.unordered && !String(input.author).includes(',')) {
    phrase = '(' + phrase + ' AND author:"' + author + '")';
  }
  const data = await grouped(state, 'titles', phrase, terms => {
    const url = new URL('https://openlibrary.org/search.json');
    url.searchParams.set('q', terms.join(' OR '));
    url.searchParams.set('fields', 'key,title,subtitle,author_name,cover_i,language,editions,editions.key,editions.title,editions.subtitle,editions.cover_i,editions.language');
    url.searchParams.set('limit', String(Math.min(36, terms.length * 8)));
    return fetchPage(url);
  });
  return Array.isArray(data?.docs) ? data.docs.slice(0, 36) : [];
}

// The catalog can list a translated edition as a separate work with no
// cover. Follow its explicit original-title field, rechecking the byline
// and edition ID before consulting the author's already-fetched works.
async function originalTitle(docs, input, state, fetchPage) {
  for (const doc of docs) {
    const edition = matchingEdition(doc, input);
    const id = /^\/books\/(OL[0-9]{1,15}M)$/.exec(edition?.key)?.[1];
    if (!id) continue;
    const key = 'OLID:' + id;
    const records = await grouped(state, 'editions', key, ids => {
      const url = new URL('https://openlibrary.org/api/books');
      url.search = new URLSearchParams({ bibkeys: ids.join(','), format: 'json', jscmd: 'details' });
      return fetchPage(url);
    });
    const book = records?.[key]?.details;
    if (book?.key !== edition.key || !Array.isArray(book.authors) || !matchesJacket({
      title: book.title, author_name: book.authors.map(a => a?.name)
    }, input)) return;
    if (Array.isArray(book.work_titles) && book.work_titles.length === 1 &&
        typeof book.work_titles[0] === 'string') return book.work_titles[0];
    return;
  }
}

// Only the validated public author ID varies. No title, search terms or
// provider fields leave Xandrio. The second page is only for numbered
// translations. Keep both requests shared within the same search.
function wikidataRows(state, id, volumes, fetchPage) {
  const pages = state.translations ||= new Map();
  const key = id + (volumes ? '/volumes' : '/titles');
  if (pages.has(key)) return pages.get(key);
  const query = volumes
    ? 'SELECT DISTINCT ?original ?number ?parent WHERE { ?author wdt:P648 "' + id +
      '". ?work wdt:P50 ?author; rdfs:label ?original. FILTER(lang(?original)="en") ' +
      '{ ?work p:P179 ?seq. ?seq ps:P179 ?series. } UNION { ?work p:P361 ?seq. ?seq ps:P361 ?series. } ' +
      'UNION { ?series p:P527 ?seq. ?seq ps:P527 ?work. } ?series rdfs:label ?parent. ' +
      'FILTER(lang(?parent)="en") ?seq pq:P1545 ?number. FILTER(isLiteral(?number)) } LIMIT 400'
    : 'SELECT DISTINCT ?original ?translated WHERE { ?author wdt:P648 "' + id +
      '". ?work wdt:P50 ?author; rdfs:label ?original. FILTER(lang(?original)="en") ' +
      '{ ?work rdfs:label ?translated. } UNION { ?work skos:altLabel ?translated. } FILTER (' +
      'lang(?translated) IN ("fi","sv","no","da","nb","fr","es","pl","it","de","nl","pt","el","ja","ru","cs","uk","zh","hi","he","ko","tr","hu","ro","ar")) } LIMIT 2500';
  const url = new URL('https://query.wikidata.org/sparql');
  url.search = new URLSearchParams({ format: 'json', query });
  const pending = fetchPage(url).then(data => {
    const rows = data?.results?.bindings;
    if (!Array.isArray(rows) || rows.length >= (volumes ? 400 : 2500)) return [];
    return rows.flatMap(row => {
      const title = row?.original?.value;
      const label = volumes ? row?.parent : row?.translated;
      if (typeof title !== 'string' || typeof label?.value !== 'string' ||
          !title || !label.value || title.length > 400 || label.value.length > 400) return [];
      return [{ title, label: label.value, key: jacketTitle(label.value), language: normalizeLanguageCode(label['xml:lang']),
        number: volumes ? Number(row.number?.value) : undefined }];
    });
  }).catch(() => []);
  if (pages.size >= 4) pages.delete(pages.keys().next().value);
  pages.set(key, pending);
  pending.then(records => {
    setTimeout(() => {
      if (pages.get(key) === pending) pages.delete(key);
    }, records.length ? 90_000 : 2500).unref();
  });
  return pending;
}

async function translatedTitle(works, input, state, fetchPage) {
  const ids = new Set();
  for (const doc of works) {
    const id = doc?.author_key?.[0];
    if (typeof id === 'string' && /^OL\d{1,15}A$/.test(id) && sameWriter(input.author, doc.author_name?.[0])) ids.add(id);
  }
  if (ids.size !== 1) return;
  const [id] = ids;
  // A series translation can also name its first book. Require both
  // the title and ordinal, and the series in the same language if given.
  const part = numberedTranslation(input.title);
  if (part && !part.number) return;
  const [translations, volumes] = await Promise.all([
    wikidataRows(state, id, false, fetchPage),
    part && wikidataRows(state, id, true, fetchPage)
  ]);
  const target = jacketTitle(part?.title || input.title);
  const language = normalizeLanguageCode(input.language);
  const candidates = new Set();
  for (const row of translations) {
    if (row.key !== target || (language && row.language !== language)) continue;
    if (part && !volumes.some(v => v.title === row.title && v.number === part.number &&
      (!part.series || translations.some(t => t.language === row.language &&
        t.key === jacketTitle(part.series) && jacketTitle(t.title) === v.key)))) continue;
    candidates.add(row.title);
  }
  if (candidates.size === 1) return { title: candidates.values().next().value };
  if (candidates.size || part || !state.peers?.length || !/^\p{L}{4,} \p{L}{4,}$/u.test(target)) return;

  // An abbreviated subtitle ("Prins Narnia") needs a unique localized
  // label ("Caspian, prins av Narnia"), an independent full credit here
  // and a separate check of the complete edition and work in Open Library.
  const expanded = translations.filter(row => {
    if (language && row.language !== language) return false;
    const phrase = row.label.match(/^\p{Lu}\p{L}+, (\p{L}+) (?:av|af|van|von|de|du|di) (\p{L}+)$/u);
    return phrase && jacketTitle(phrase[1] + ' ' + phrase[2]) === target;
  });
  if (expanded.length !== 1) return;
  const match = expanded[0];
  if (state.peers.some(p => sameWriter(input.author, p.author) && jacketTitle(p.title) === match.key &&
      (!p.language || normalizeLanguageCode(p.language) === match.language))) {
    return { title: match.title, edition: match.label, language: match.language };
  }
}

module.exports = { matchesJacket, selectJacket, corroboratedSpelling, titlePage, distinctiveTitle, posterIsbn,
  originalTitle, translatedTitle, numberedTranslation };
