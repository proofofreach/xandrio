// Library search and "is this already here?". Both answer from the books this
// page has loaded; nothing here talks to a server or a book source.

// One spelling for comparison: no case, no accents, one apostrophe.
function fold(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[\u2018\u2019\u02BC\u0060\u00B4]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeLibraryQuery(value) {
  return fold(value);
}

/** True when every word of the normalized query is in the title or author. */
export function matchesLibraryQuery(book, query) {
  if (!query) return true;
  const text = `${fold(book?.title)} ${fold(book?.author)}`;
  return query.split(' ').every(word => text.includes(word));
}

/** The library book made from exactly this edition. A book keeps the
    identifier of the edition it was imported from. */
export function findOwnedEdition(books, edition) {
  if (!edition?.hash) return null;
  const id = String(edition.hash);
  return (books || []).find(book => String(book.id) === id) || null;
}

const words = value => fold(value).replace(/'/g, '').match(/[\p{L}\p{N}]+/gu) || [];
const phrase = value => words(value).join(' ');
const authorKey = value => words(value).sort().join(' ');
const workKey = value => String(value || '').trim().replace(/^\/?works\//i, '').toUpperCase();

function titleParts(title) {
  // "Dune (Dune Chronicles, Book 1)" is the same work as "Dune".
  const [main, ...rest] = String(title || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').split(':');
  return { main: phrase(main), subtitle: phrase(rest.join(' ')) };
}

/** A library book that is the same work in some other edition. It only backs a
    hint, so anything uncertain is no match. */
export function findOtherEdition(books, work) {
  const key = workKey(work?.openLibraryWorkKey);
  const title = titleParts(work?.title);
  const author = authorKey(work?.author);
  return (books || []).find(book => {
    const bookKey = workKey(book.openLibraryWorkKey);
    if (key && bookKey) return key === bookKey;
    if (!title.main || !author || author === 'unknown' || author !== authorKey(book.author)) return false;
    const own = titleParts(book.title);
    return own.main === title.main && (!own.subtitle || !title.subtitle || own.subtitle === title.subtitle);
  }) || null;
}
