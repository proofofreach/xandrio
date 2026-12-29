'use strict';

const { parseDocument, DomUtils: dom } = require('htmlparser2');
const { requestRemote, readBoundedBuffer } = require('./remote-fetch');
const { creatorNames } = require('./search-work-normalization');
const { amazonPosterImage } = require('./audible-jackets');

const publicPath = /^\/abss\/[a-z0-9-]{1,320}\/?$/i;
const text = value => typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase() : '';

// An index can put a byline in the middle of a title, while the add-on
// omits the writer entirely. Only consider a writer independently credited
// in this result set. Neither the search text nor a title prefix is proof.
function listingJacket(item, items, peers, apiKey) {
  if (item.source !== 'catalog' || item.volume || item.poster || !item.title || !item.author ||
      text(item.name) !== text(item.title + ' by ' + item.author)) return;
  if (!items.some(row => row.catalog === 'audiobookbay' && !row.author && row.poster && row.listing)) return;
  const authors = new Map();
  for (const peer of peers) {
    if (!peer.author || text(peer.title) === text(item.title)) continue;
    for (const name of creatorNames(peer.author)) authors.set(text(name), name);
  }
  let match;
  const credit = text(item.author);
  for (const [key, author] of authors) {
    if (!key.includes(' ') || !(credit === key || credit.startsWith(key + ' '))) continue;
    const rest = credit.slice(key.length).trim();
    if (rest && !/^(?:on|in|at|from|of|for) .+/.test(rest)) continue;
    const title = text(item.title + ' ' + rest);
    const copies = items.filter(other => other !== item && text(other.title) === title);
    if (copies.length !== 1) continue;
    const copy = copies[0];
    if (copy.source !== 'stremio' || copy.catalog !== 'audiobookbay' || copy.author || copy.volume ||
        text(copy.name) !== title || (copy.language && item.language && copy.language !== item.language) ||
        !publicPath.test(copy.listing) || copy.listing.toLowerCase().includes(apiKey.toLowerCase())) continue;
    const image = amazonPosterImage(copy.poster);
    if (!image) continue;
    if (match) return;
    match = { title: copy.title, author, listing: copy.listing, image };
  }
  return match;
}

function confirmsCredit(html, hint) {
  const doc = parseDocument(html);
  const section = (el, name) => el?.name === 'div' && el.attribs.class === name;
  const bodies = dom.findAll(el => section(el, 'postContent'), doc.children);
  if (bodies.length !== 1 || !section(bodies[0].parent, 'post')) return false;
  const body = bodies[0];
  const headings = dom.findAll(el => el.name === 'h1', body.parent.children);
  if (headings.length !== 1 || !section(headings[0].parent, 'postTitle') ||
      text(dom.textContent(headings[0])) !== text(hint.title)) return false;

  // Read the first non-empty paragraph of the post. Mentions in comments,
  // descriptions, related results or track lists cannot establish authorship.
  const credit = body.children.find(el => el.name === 'p' && text(dom.textContent(el)));
  const [line, separator] = credit?.children || [];
  if (line?.type !== 'text' || (separator && separator.name !== 'br') ||
      (dom.textContent(credit).match(/\(author\)/gi) || []).length !== 1) return false;
  const byline = text(line.data).match(/^(.+)\(author\)$/);
  if (!byline || byline[1].trim() !== text(hint.author)) return false;

  const artwork = body.children.filter(el => section(el, 'center'));
  if (artwork.length !== 1) return false;
  const images = dom.findAll(el => el.name === 'img', artwork[0].children);
  if (images.length !== 1 || text(images[0].attribs.alt) !== text(hint.title)) return false;
  const src = images[0].attribs.src?.replace(/^http:/, 'https:');
  return amazonPosterImage(src) === hint.image;
}

// Only the fixed public listing can be read. Never follow a link from the
// HTML. The image returned here came from the original add-on result.
async function verifiedListingPoster(hint, { signal, lookupImpl, fetchImpl }) {
  if (!hint || !publicPath.test(hint.listing) || !hint.image || amazonPosterImage(hint.image) !== hint.image) return;
  let remote;
  try {
    remote = await requestRemote(new URL(hint.listing, 'https://audiobookbay.lu'), {
      signal, lookupImpl, fetchImpl, maxRedirects: 0, timeoutMs: 4500,
      headersForUrl: () => ({ Accept: 'text/html', 'User-Agent': 'Xandrio/1.0' })
    });
    const { response } = remote;
    if (!response.ok || response.redirected || !/^text\/html\b/i.test(response.headers.get('content-type'))) return;
    const html = (await readBoundedBuffer(response, 512 * 1024)).toString('utf8');
    if (!signal.aborted && confirmsCredit(html, hint)) return hint.image;
  } catch {
    // An unavailable or malformed listing supplies no evidence.
  } finally { remote?.close(); }
}

module.exports = { listingJacket, verifiedListingPoster };
