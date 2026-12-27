'use strict';

const { lookup } = require('node:dns/promises');
const { isIP } = require('node:net');
const { parseDocument, DomUtils: dom } = require('htmlparser2');
const { assertPublicTarget, requestRemote, readBoundedBuffer } = require('./remote-fetch');

const MAX_TRACKERS = 16;
// Only the built-in add-on has this ID format. Do not use an arbitrary
// catalog-supplied URL as a destination, even after confirmation.
function listingPath(id) {
  if (!/^abb:[A-Za-z0-9+/_-]+={0,2}$/.test(id)) return;
  const decoded = Buffer.from(id.slice(4), 'base64url').toString('utf8');
  return decoded.match(/^https:\/\/audiobookbay\.lu(\/abss\/[a-z0-9-]{1,320}\/?)$/i)?.[1];
}

// Only TorBox receives these announce endpoints. Optional seeder checks
// use a separate fixed list and never contact a catalog-supplied address.
function tracker(value) {
  if (typeof value !== 'string' || value.length > 256 ||
      !/^(?:udp|https?):\/\/[a-z0-9.-]+(?::\d{1,5})?\/announce\/?$/i.test(value)) return;
  try {
    const url = new URL(value);
    if (url.port === '0' || isIP(url.hostname) || !url.hostname.includes('.') ||
        url.hostname.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return;
    return url.href;
  } catch { return; }
}

function streamTrackers(streams, hash) {
  const trackers = new Set();
  for (const stream of streams) {
    if (typeof stream?.infoHash !== 'string' || stream.infoHash.toLowerCase() !== hash || !Array.isArray(stream.sources)) continue;
    for (const value of stream.sources.slice(0, 32)) {
      if (typeof value !== 'string' || !value.startsWith('tracker:')) continue;
      const target = tracker(value.slice(8));
      if (target) trackers.add(target);
      if (trackers.size === MAX_TRACKERS) return [...trackers];
    }
  }
  return [...trackers];
}

async function listingTrackers(path, hash, signal) {
  const { response, close } = await requestRemote(new URL(path, 'https://audiobookbay.lu'), {
    signal, timeoutMs: 1800, maxRedirects: 0,
    headersForUrl: () => ({ Accept: 'text/html', 'User-Agent': 'Xandrio/1.0' })
  });
  try {
    if (!response.ok || !/^text\/html\b/i.test(response.headers.get('Content-Type'))) return [];
    const html = (await readBoundedBuffer(response, 512 * 1024)).toString('utf8');
    const doc = parseDocument(html);
    const tables = new Map();
    let matchingTable;
    for (const row of dom.findAll(el => el.name === 'tr', doc.children)) {
      const parent = row.parent;
      const table = parent?.name === 'table' ? parent : parent?.parent;
      if (table?.name !== 'table') continue;
      const cells = row.children.filter(el => el.name === 'td');
      if (cells.length !== 2) continue;
      const key = dom.textContent(cells[0]).trim();
      if (!/^(?:Info Hash|Tracker|Announce URL):$/i.test(key)) continue;
      const value = dom.textContent(cells[1]).trim();
      if (/^Info Hash:/i.test(key)) {
        if (matchingTable || value.toLowerCase() !== hash) return [];
        matchingTable = table;
      } else {
        const target = tracker(value);
        if (!target) continue;
        if (!tables.has(table)) tables.set(table, new Set());
        const values = tables.get(table);
        if (values.size < MAX_TRACKERS) values.add(target);
      }
    }
    return [...(tables.get(matchingTable) || [])];
  } finally { close(); }
}

async function requestTrackers(choice, config, signal) {
  const { hash, trackers = [], listing } = choice;
  const extra = choice.catalog === 'audiobookbay' && /^\/abss\/[a-z0-9-]{1,320}\/?$/i.test(listing) &&
      !listing.toLowerCase().includes(config.apiKey.toLowerCase()) && trackers.length < MAX_TRACKERS
    ? await listingTrackers(listing, hash, signal).catch(() => []) : [];
  signal.throwIfAborted();
  const unique = [...new Set([...trackers, ...extra])].slice(0, MAX_TRACKERS);
  const verified = await Promise.all(unique.map(async address => {
    if (!tracker(address) || address.toLowerCase().includes(config.apiKey.toLowerCase())) return;
    const { hostname } = new URL(address);
    try {
      await assertPublicTarget(new URL('https://' + hostname), lookup, 600, signal);
      return address;
    } catch { return; }
  }));
  signal.throwIfAborted();
  return verified.filter(Boolean);
}

module.exports = { listingPath, streamTrackers, requestTrackers };
