'use strict';

const crypto = require('node:crypto');
const { stat } = require('node:fs/promises');
const { parseDocument, DomUtils: dom } = require('htmlparser2');
const { normalizeLanguageCode } = require('../book-language');
const { requestRemote, readBoundedBuffer } = require('../remote-fetch');
const { streamResponseToFile } = require('../remote-download');

const OCEAN = 'https://oceanofpdf.com';
const MANY = 'https://manyarchives.org';
const MANY_DOWNLOAD = MANY + '/download/';
const WELIB = 'https://welib.gl';
const FILE_HOSTS = new Set(['https://fs3.oceanofpdf.com', 'https://fs4.oceanofpdf.com']);
const MAX_PAGE = 2 * 1024 * 1024;
const MAX_FILE = 250 * 1024 * 1024;
const formats = new Set(['EPUB', 'PDF', 'MOBI', 'AZW3']);
const all = (node, name) => dom.findAll(el => el.name === name, node.children);
const first = (node, name) => dom.findOne(el => el.name === name, node.children);
const hasClass = (el, name) => el.attribs.class?.split(/\s+/).includes(name);
const clean = value => (value || '').replace(/\s+/g, ' ').trim().slice(0, 400);
const text = el => el ? clean(dom.textContent(el)) : '';

function unavailable() {
  throw new Error('Catalog unavailable');
}

function verification() {
  throw Object.assign(new Error('Site verification required'), { code: 'CATALOG_VERIFICATION_REQUIRED' });
}

function siteUrl(href, base) {
  if (typeof href !== 'string' || !href || href.length > 2048) return null;
  const url = URL.parse(href, base);
  return url && url.protocol === 'https:' && url.origin === base && !url.username && !url.password ? url : null;
}

// Only send form data to its original endpoint. Validate each redirect,
// including file hosts, before DNS or transport. Never replay a POST.
async function fetchPage(url, { signal, body, dest, origin, redirects = 3 }) {
  if (redirects < 0 || url.protocol !== 'https:' || url.username || url.password ||
      (url.origin !== origin && !(origin === OCEAN && dest && FILE_HOSTS.has(url.origin)))) unavailable();
  if (/^\/verify_captcha\b/.test(url.pathname)) verification();
  const { response, close } = await requestRemote(url, {
    timeoutMs: dest ? 60000 : 9000, signal, maxRedirects: 0, redirectAsResponse: true,
    method: body ? 'POST' : 'GET', body,
    headersForUrl: () => ({
      'User-Agent': 'Xandrio/1.1',
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
    })
  });
  try {
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location || (body && [307, 308].includes(response.status))) unavailable();
      await response.body?.cancel();
      return fetchPage(new URL(location, url), { signal, dest, origin, redirects: redirects - 1 });
    }
    if ([401, 403].includes(response.status) || response.headers.get('cf-mitigated') === 'challenge') verification();
    if (response.status !== 200) unavailable();
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (origin === MANY && !dest) {
      if (type !== 'application/json') unavailable();
      return JSON.parse((await readBoundedBuffer(response, MAX_PAGE)).toString('utf8'));
    }
    if (dest && ['application/epub+zip', 'application/pdf', 'application/octet-stream',
      'application/zip', 'application/x-mobipocket-ebook', 'application/vnd.amazon.ebook'].includes(type)) {
      await streamResponseToFile(response, dest, MAX_FILE);
      return null;
    }
    if (!['text/html', 'application/xhtml+xml'].includes(type)) unavailable();
    const markup = (await readBoundedBuffer(response, MAX_PAGE)).toString('utf8');
    if (/<title>\s*(?:just a moment|verify (?:you|human)|captcha)|id=["']captcha-form|\/verify_captcha\b/i.test(markup)) verification();
    const page = parseDocument(markup);
    for (const el of dom.findAll(e => ['script', 'style', 'template', 'noscript'].includes(e.name), page.children)) {
      dom.removeElement(el);
    }
    return page;
  } finally {
    close();
  }
}

function oceanId({ url, format }) {
  const book = siteUrl(url, OCEAN);
  if (!book || book.origin + book.pathname !== url || !['EPUB', 'PDF'].includes(format) ||
      !/^\/(?:authors\/[a-z0-9_%-]+\/)?[a-z0-9_%-]+-download\/$/i.test(book.pathname)) return null;
  return 'oceanofpdf-' + crypto.createHash('sha256').update(book.pathname + format).digest('hex').slice(0, 32);
}

function welibId({ url, format }) {
  const book = siteUrl(url, WELIB);
  const md5 = book?.pathname.match(/^\/md5\/([a-f0-9]{32})$/)?.[1];
  return md5 && url === WELIB + book.pathname && formats.has(format) ? 'welib-' + md5 : null;
}

function oceanResults(page) {
  const editions = [];
  for (const entry of all(page, 'article').slice(0, 40)) {
    const links = all(entry, 'a');
    const link = links.find(a => hasClass(a, 'entry-title-link'));
    const book = siteUrl(link?.attribs.href, OCEAN);
    if (!book) continue;
    const url = OCEAN + book.pathname;
    const header = text(link);
    const prefix = header.match(/^(?:\[[^\]]{1,30}\]\s*)+/)?.[0] || '';
    const name = header.slice(prefix.length).replace(/\s+download$/i, '');
    const authorLink = links.find(a => /^\/authors\/[^/]+\/?$/.test(siteUrl(a.attribs.href, OCEAN)?.pathname));
    const meta = dom.findOne(el => hasClass(el, 'postmetainfo'), entry.children);
    // The site separates strong labels with <br>, which textContent drops.
    const field = label => {
      const key = meta && all(meta, 'strong').find(el => text(el).toLowerCase() === label + ':');
      return text(key?.nextSibling);
    };
    const info = text(meta);
    const author = text(authorLink) || field('author') || info.match(/Author(?: Name)?\s*:\s*(.+?)(?= Language:| Genre| Pages:|$)/i)?.[1] ||
      name.split(' by ').at(1) || '';
    const title = author && name.endsWith(' by ' + author) ? name.slice(0, -4 - author.length) : name;
    const language = normalizeLanguageCode(field('language') || info.match(/Language\s*:\s*([a-z-]+)/i)?.[1]);
    const advertised = prefix || book.pathname.split('/').at(-2);
    for (const format of ['EPUB', 'PDF']) {
      if (!title || !new RegExp('\\b' + format + '\\b', 'i').test(advertised)) continue;
      const hash = oceanId({ url, format });
      if (hash) editions.push({ source: 'oceanofpdf', hash, url, title, author, language, format });
    }
  }
  return editions;
}

function welibResults(page) {
  const editions = [];
  const cards = dom.findAll(el => hasClass(el, 'book-card'), page.children);
  for (const card of cards.slice(0, 40)) {
    const links = all(card, 'a');
    const book = links.map(el => siteUrl(el.attribs.href, WELIB)).find(u => u?.pathname.startsWith('/md5/'));
    if (!book) continue;
    const url = WELIB + book.pathname;
    const image = first(card, 'img')?.attribs;
    const title = text(first(card, 'h2')) || clean(image?.['data-title']);
    const author = clean(image?.['data-author']) || text(links.find(a => a.attribs.href?.startsWith('/search?')));
    const spans = all(card, 'span');
    const download = spans.find(el => el.attribs['data-ext'] && '/md5/' + el.attribs['data-md5'] === book.pathname);
    const fields = spans.map(el => text(el).replace(/^·\s*/, ''));
    const format = (download?.attribs['data-ext'] || fields.find(s => /^(epub|pdf|mobi|azw3)\b/i.test(s))?.split(' ')[0] || '').toUpperCase();
    const hash = welibId({ url, format });
    if (!hash || !title) continue;
    const language = fields.map(normalizeLanguageCode).find(code => /^[a-z]{2}$/.test(code)) || '';
    const size = fields.find(s => /^[\d.,]+\s*(?:KB|MB|GB)$/i.test(s));
    editions.push({ source: 'welib', hash, url, title, author, language, format, size });
  }
  return editions;
}

async function search(url, origin, parse, signal) {
  const page = await fetchPage(url, { origin, signal });
  const editions = parse(page);
  if (!editions.length && !/\b(?:nothing found|no (?:books|results|matches) found|no results for|no posts found)\b/i.test(dom.textContent(page))) {
    unavailable();
  }
  return [...new Map(editions.map(e => [e.hash, e])).values()].slice(0, 20);
}

async function downloadOcean(result, dest) {
  const page = await fetchPage(new URL(result.url), { origin: OCEAN });
  for (const form of all(page, 'form')) {
    const url = siteUrl(form.attribs.action, OCEAN);
    if (url?.href !== OCEAN + '/Fetching_Resource.php' || form.attribs.method?.toLowerCase() !== 'post') continue;
    const inputs = all(form, 'input');
    const field = name => inputs.find(el => el.attribs.name === name)?.attribs.value;
    const id = field('id'), filename = field('filename');
    if (!id || id.length > 100 || !filename || filename.length > 500 ||
        !filename.toUpperCase().endsWith('.' + result.format)) continue;
    const body = new URLSearchParams({ id, filename }).toString();
    const resource = await fetchPage(url, { origin: OCEAN, body, dest });
    if (!resource) return;
    const refresh = all(resource, 'meta').find(el => el.attribs['http-equiv']?.toLowerCase() === 'refresh');
    const file = refresh?.attribs.content?.match(/^\s*\d+\s*;\s*url\s*=\s*["']?(https:\/\/[^"']+)/i)?.[1];
    const target = file && URL.parse(file);
    if (!target || !FILE_HOSTS.has(target.origin) || await fetchPage(target, { origin: OCEAN, dest })) unavailable();
    return;
  }
  unavailable();
}

async function downloadWeLib(result, dest) {
  const book = new URL(result.url);
  const page = await fetchPage(book, { origin: WELIB });
  const path = '/auto_download/' + book.pathname.slice('/md5/'.length) + '/0/0';
  const target = all(page, 'a').map(el => siteUrl(el.attribs.href, WELIB)).find(url => url?.pathname === path);
  if (!target || await fetchPage(target, { origin: WELIB, dest })) unavailable();
}

// Bind the file size to the selection so a truncated response cannot be imported.
function manyId({ url, format, hash }, bytes = Number(String(hash).split('-')[1])) {
  if (typeof url !== 'string' || url.length > 300 || !url.startsWith(MANY_DOWNLOAD) ||
      !/^[a-z0-9_-]+(?:%3A[a-z0-9_-]+){1,5}$/i.test(url.slice(MANY_DOWNLOAD.length)) ||
      !formats.has(format) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_FILE) return null;
  return 'manyarchives-' + bytes + '-' + crypto.createHash('sha256').update(url + '|' + format).digest('hex').slice(0, 32);
}

async function searchMany(query, { signal } = {}) {
  const params = new URLSearchParams({ group: 'books', q: query.trim().toLowerCase().slice(0, 180), offset: 0 });
  const data = await fetchPage(new URL('/find?' + params, MANY), { origin: MANY, signal });
  if (!Array.isArray(data?.rows)) unavailable();
  const editions = new Map();
  for (const row of data.rows) {
    if (row?.kind !== 'book' || typeof row.key !== 'string' || typeof row.title !== 'string') continue;
    const title = clean(row.title);
    const url = MANY_DOWNLOAD + encodeURIComponent(row.key);
    const format = String(row.format).toUpperCase();
    const hash = manyId({ url, format }, row.bytes);
    if (!hash || !title) continue;
    editions.set(hash, { source: 'manyarchives', hash, url, title, author: clean(String(row.author || '')),
      language: normalizeLanguageCode(row.lang), format, size: (row.bytes / 1048576).toFixed(2) + ' MB' });
    if (editions.size === 20) break;
  }
  return [...editions.values()];
}

module.exports = [
  {
    id: 'manyarchives', label: 'Many Archives', bookId: manyId, search: searchMany,
    async download(result, dest) {
      if (await fetchPage(new URL(result.url), { origin: MANY, dest, redirects: 0 })) unavailable();
    },
    async verifyDownload(result, dest) {
      const { size } = await stat(dest);
      if (manyId(result, size) !== result.hash) throw new Error('Many Archives file size does not match this edition.');
    }
  },
  {
    id: 'oceanofpdf', label: 'Ocean of PDF', bookId: oceanId,
    search(query, { signal } = {}) {
      return search(new URL('/?' + new URLSearchParams({ s: query }), OCEAN), OCEAN, oceanResults, signal);
    },
    download: downloadOcean
  },
  {
    id: 'welib', label: 'WeLib', bookId: welibId,
    search(query, { signal } = {}) {
      return search(new URL('/search?' + new URLSearchParams({ q: query }), WELIB), WELIB, welibResults, signal);
    },
    download: downloadWeLib
  }
];
