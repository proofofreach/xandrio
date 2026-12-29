'use strict';

const { requestRemote, readBoundedBuffer } = require('./remote-fetch');
const { distinctiveTitle, matchesJacket } = require('./audiobook-jackets');

function coverProxy(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    if (url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password) return url.origin;
  } catch { /* An invalid setting disables the provider. */ }
}

function requiresCoverProxy(hostname) {
  return /(?:^|\.)(?:audible\.[a-z.]+|media-amazon\.com|(?:ssl-)?images-amazon\.com)\.?$/i.test(hostname);
}

// Legacy posters can contain overlays, tracking parameters or a CDN
// variant. Rebuild only recognized public image IDs at a fixed size.
function amazonPosterImage(value) {
  if (typeof value !== 'string' || value.length > 512) return;
  const match = value.match(/^https:\/\/(?:m\.media-amazon|ecx\.images-amazon|images-(?:na|eu)\.ssl-images-amazon)\.com(\/images\/[^?#\s]+)$/);
  if (!match) return;
  const cdn = 'https://m.media-amazon.com';
  const cover = match[1].match(/^(?:\/images\/W\/[A-Za-z0-9_-]{1,100})?\/images\/I\/([a-zA-Z0-9+-]{10,14})(?:\._[a-zA-Z0-9+_,.-]{1,154}_)?\.jpg$/);
  if (cover) return cdn + '/images/I/' + cover[1] + '._SL500_.jpg';
  const photo = match[1].match(/^\/images\/S\/compressed\.photo\.goodreads\.com\/books\/(\d{8,14}i?\/\d{1,14})(?:\._S[XY]\d{2,4}_)?\.jpg$/);
  if (photo) return cdn + '/images/S/compressed.photo.goodreads.com/books/' + photo[1] + '._SY500_.jpg';
}

// Audible exposes media links alongside artwork. Only a single, fixed CDN
// path for the requested cover size may leave this module.
function imageFor(page, input) {
  if (!Array.isArray(page?.products) || (!input.author && page.total_results > 5)) return;
  const hits = page.products.slice(0, 5).filter(product =>
    ['Product', 'Lecture'].includes(product?.content_type) && Array.isArray(product.authors) &&
    matchesJacket({
      title: product.title, subtitle: product.subtitle, language: product.language,
      author_name: product.authors.map(credit => credit?.name)
    }, input));
  if (!input.author && hits.length !== 1) return;
  for (const product of hits) {
    const image = product.product_images?.['500'];
    if (typeof image === 'string' && /^https:\/\/m\.media-amazon\.com\/images\/I\/[a-zA-Z0-9+_.-]{5,160}\.jpg$/.test(image)) return image;
  }
}

function createAudibleJacketLookup(proxyUrl) {
  const proxy = coverProxy(proxyUrl);
  if (!proxy) return;
  let pauseUntil = 0;
  return async function lookup({ title, author, language }, signal) {
    if (pauseUntil > Date.now() || signal.aborted || !title || (!author && !distinctiveTitle(title)) ||
        /(?:https?:|magnet:|[@/\\]|[\x00-\x1f])/i.test(title + author)) return;
    // The Modern Scholar lectures use the imprint as a title prefix.
    if (!author) title = title.replace(/^TMS\s+/u, 'The Modern Scholar: ');
    const url = new URL('https://api.audible.com/1.0/catalog/products');
    url.search = new URLSearchParams({
      title, ...(author ? { author } : {}), num_results: 5,
      response_groups: 'contributors,product_attrs,media', image_sizes: '500'
    });
    let remote;
    try {
      remote = await requestRemote(url, {
        proxyUrl: proxy, signal, maxRedirects: 0, timeoutMs: 3000,
        headersForUrl: () => ({ Accept: 'application/json', 'User-Agent': 'Xandrio/1.0 (https://github.com/ProofOfReach/xandrio)' })
      });
      const { response } = remote;
      if (response.status === 429 || response.status === 403) pauseUntil = Date.now() + 300_000;
      if (!response.ok || response.redirected) return;
      const page = JSON.parse((await readBoundedBuffer(response, 1024 * 1024)).toString('utf8'));
      const image = imageFor(page, { title, author, language });
      if (image) return { image, proxyUrl: proxy };
    } catch {
      // Do not repeatedly wait for a dead proxy as the user scrolls.
      if (!signal.aborted) pauseUntil = Date.now() + 30_000;
    } finally {
      remote?.close();
    }
  };
}

module.exports = { createAudibleJacketLookup, requiresCoverProxy, amazonPosterImage };
