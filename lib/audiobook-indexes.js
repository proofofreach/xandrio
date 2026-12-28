'use strict';

const { describeRelease, matchBook, seriesName } = require('./audiobook-selection');

// Public index lookups are explicit and manual. Neither index receives
// account credentials, related terms, automatic book opens or file URLs.
function manualIndexes(config, automatic) {
  const indexes = [];
  if (!automatic && config.pirateBay === true) indexes.push('piratebay');
  if (!automatic && config.knaben === true) indexes.push('knaben');
  return indexes;
}

function publicListing(index, row) {
  const bay = index === 'piratebay';
  if (bay ? ![102, '102'].includes(row?.category) : !Array.isArray(row?.categoryId) || !row.categoryId.includes(1003000)) return;
  const hash = bay ? row.info_hash : row.hash;
  if (typeof hash !== 'string' || !/^[a-f0-9]{40}$/i.test(hash) || /^0+$/.test(hash)) return;
  const title = bay ? row.name : row.title;
  if (typeof title !== 'string' || title.length > 360) return;
  // Knaben sometimes appends an ellipsis to a complete set name. Only
  // keep it for a verified volume lookup. Never request a clipped title.
  const name = bay ? title : title.replace(/\s+(?:\.{3}|…)\s*$/u, '');
  if (/(?:\.{3}|…)\s*$|\([^)]*$|\[[^\]]*$/u.test(name) ||
      /\.(?:zip|rar|7z|aax?|flac|ogg|opus|m4p|exe|torrent)\b/i.test(name)) return;
  const credit = describeRelease({ name });
  if (!credit || /^[-–—]/.test(credit.author)) return;
  if ((name !== title || /\b\d+\s+(?:ipod\s+)?audio\s*books\b/i.test(name)) && !seriesName(credit)) return;
  const seeders = ['string', 'number'].includes(typeof row.seeders) && /^(?:0|[1-9]\d{0,6})$/.test(row.seeders)
    ? Number(row.seeders) : null;
  // No magnet, description, tracker address, download URL or uploader
  // supplied by an index ever crosses this boundary.
  return { credit, hash: hash.toLowerCase(), seeders, viaPirateBay: !bay && row.tracker === 'The Pirate Bay' };
}

async function indexListings(index, { query, book, paused }, readJson, signal) {
  if (paused?.get(index) > Date.now()) throw new Error('Index temporarily unavailable');
  const bay = index === 'piratebay';
  const url = new URL(bay ? 'https://apibay.org/q.php' : 'https://api.knaben.org/v1');
  const options = { signal, timeoutMs: 4000 };
  if (bay) {
    url.searchParams.set('q', query);
    url.searchParams.set('cat', '102');
  } else {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify({ query, search_field: 'title', search_type: '100%', categories: [1003000],
      order_by: 'seeders', order_direction: 'desc', size: 50, hide_unsafe: true });
  }
  let data;
  try { data = await readJson(url, options); }
  catch (error) {
    if ([403, 429].includes(error.httpStatus)) {
      paused?.set(index, Date.now() + Math.max(120000, error.retryAfterMs || 0));
    }
    throw error;
  }
  const rows = bay ? data : data?.hits;
  if (!Array.isArray(rows)) throw new Error('Invalid index response');
  return rows.slice(0, 100).map(row => publicListing(index, row)).filter(row =>
    row && (!book || matchBook(book, row.credit) || seriesName(row.credit)));
}

module.exports = { manualIndexes, indexListings };
