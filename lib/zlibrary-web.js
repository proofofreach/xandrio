// General Search returns HTML. Read only public edition fields from the
// result list. Cards can also contain account tokens and download URLs.
const { Parser } = require('htmlparser2');
const { isSafeBookId } = require('./request-guards');

const clean = value => (value || '').replace(/\s+/g, ' ').trim();
const matches = (filter, value) => !filter?.length || filter.some(item => item.toLowerCase() === value.toLowerCase());

function edition(card, origin, params) {
  const title = clean(card.title);
  const extension = clean(card.extension).toLowerCase();
  const language = clean(card.language);
  if (!title || !/^\d{1,20}$/.test(card.id) || !/^[a-z0-9]{1,12}$/.test(extension) ||
      !matches(params['extensions[]'], extension) || !matches(params['languages[]'], language)) return;
  // Only the public book link identifies the hash for the EAPI file ticket.
  // Never forward the original URL, query, slug or download attributes.
  let url;
  try { url = new URL(card.href, origin); } catch { return; }
  if (url.origin !== origin || url.username || url.password) return;
  const [, id, hash] = url.pathname.match(/^\/book\/(\d+)\/([^/]+)(?:\/|$)/) || [];
  if (id !== card.id || !isSafeBookId(hash)) return;
  return {
    id, hash, title, extension, language, author: clean(card.author),
    publisher: clean(card.publisher), isbn: card.isbn, filesizeString: clean(card.filesize),
    href: '/book/' + id + '/' + hash
  };
}

function parseSearchPage(html, origin, params) {
  const books = new Map();
  const limit = Number(params.limit);
  let depth = 0, listDepth = 0, cardDepth = 0, slotDepth = 0, ignoredDepth = 0;
  let card, slot, foundList = false;
  const parser = new Parser({
    onopentag(name, attrs) {
      if (++depth > 128) throw new Error('Invalid search page depth');
      if (ignoredDepth) return;
      if (['script', 'style', 'template', 'noscript'].includes(name)) {
        ignoredDepth = depth;
        return;
      }
      if (!listDepth && attrs.id === 'searchResultBox') {
        listDepth = depth;
        foundList = true;
      }
      if (!listDepth) return;
      if (!card && name === 'z-bookcard') {
        const { id, href, language, extension, isbn, publisher, filesize } = attrs;
        card = { id, href, language, extension, isbn, publisher, filesize, title: '', author: '' };
        cardDepth = depth;
      }
      if (!card) return;
      if (!slot && (attrs.slot === 'title' || attrs.slot === 'author')) {
        slot = attrs.slot;
        slotDepth = depth;
      }
      if (slot === 'title' && name === 'a') card.href ||= attrs.href;
    },
    ontext(text) {
      if (slot && !ignoredDepth) card[slot] += text;
    },
    onclosetag() {
      if (depth === ignoredDepth) ignoredDepth = 0;
      if (depth === slotDepth) {
        slot = undefined;
        slotDepth = 0;
      }
      if (depth === cardDepth) {
        const book = edition(card, origin, params);
        if (book) books.set(book.id, book);
        if (books.size >= limit) parser.pause();
        card = undefined;
        cardDepth = 0;
      }
      if (depth === listDepth) listDepth = 0;
      depth--;
    }
  });
  parser.end(html);
  if (!foundList) throw new Error('Missing General Search results');
  return [...books.values()];
}

module.exports = { parseSearchPage };
