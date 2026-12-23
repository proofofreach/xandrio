/**
 * Project Gutenberg client.
 * Searches a local copy of the official catalog (lib/gutenberg-catalog.js).
 * No authentication needed. EPUB downloads are direct URLs.
 */

const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const { requestRemote, declaredLength } = require('./remote-fetch');
const { streamResponseToFile } = require('./remote-download');
const { assertAllowedDownloadHost, GUTENBERG_HOSTS } = require('./download-hosts');
const { createGutenbergCatalog } = require('./gutenberg-catalog');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const SETTINGS_FILE = path.join(DATA_DIR, 'gutenberg-settings.json');
const CATALOG_FILE = path.join(DATA_DIR, 'gutenberg-catalog.csv.gz');
const CATALOG_TIMEOUT_MS = 60000;
const MAX_CATALOG_BYTES = 64 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = Number(process.env.GUTENBERG_MAX_DOWNLOAD_BYTES || 1024 * 1024 * 1024);
const USER_AGENT = 'Xandrio-Audiobook-Player/1.0';

function remoteOptions(timeoutMs) {
  return {
    timeoutMs,
    maxRedirects: 3,
    headersForUrl: () => ({ 'User-Agent': USER_AGENT }),
    proxyUrl: process.env.BOOK_PROXY_URL || undefined
  };
}

async function fetchToFile(url, destPath, { timeoutMs, maxBytes }) {
  const remote = await requestRemote(url, remoteOptions(timeoutMs));
  try {
    const { response } = remote;
    if (!response.ok) {
      throw new Error(`Gutenberg download failed: ${response.status} ${response.statusText}`);
    }
    if (!response.body) throw new Error('Gutenberg download returned an empty response');
    const length = declaredLength(response);
    if (length !== null && length > maxBytes) {
      throw new Error('Gutenberg download exceeds the allowed size');
    }
    await streamResponseToFile(response, destPath, maxBytes);
  } finally {
    remote.close();
  }
}

const catalog = createGutenbergCatalog({
  filePath: CATALOG_FILE,
  fetchCatalog: (url, destPath) => fetchToFile(url, destPath, {
    timeoutMs: CATALOG_TIMEOUT_MS, maxBytes: MAX_CATALOG_BYTES
  }),
  onError: error => console.warn(`[gutenberg] Catalog refresh failed: ${error.message}`)
});

/**
 * Check if Gutenberg source is enabled (default: true)
 */
function isEnabled() {
  try {
    const data = JSON.parse(fsSync.readFileSync(SETTINGS_FILE, 'utf-8'));
    return data.enabled !== false;
  } catch {
    return true; // enabled by default
  }
}

/**
 * Set enabled/disabled state
 */
async function setEnabled(enabled) {
  const dir = path.dirname(SETTINGS_FILE);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(SETTINGS_FILE, JSON.stringify({ enabled: !!enabled }, null, 2));
}

/**
 * Search the Project Gutenberg catalog.
 * Returns normalized result array matching the standard shape.
 */
async function search(query, { language } = {}) {
  const books = await catalog.search(query, { language });
  return books.map(book => ({
    title: book.title,
    author: book.author,
    format: 'EPUB',
    size: '',
    hash: `pg-${book.id}`,
    gutenbergId: String(book.id),
    publisher: 'Project Gutenberg',
    language: book.languages[0] || '',
    url: `https://www.gutenberg.org/ebooks/${book.id}`,
    source: 'gutenberg',
    downloadUrl: `https://www.gutenberg.org/ebooks/${book.id}.epub3.images`,
    coverUrl: `https://www.gutenberg.org/cache/epub/${book.id}/pg${book.id}.cover.medium.jpg`,
    subjects: book.subjects.split(';').map(subject => subject.trim()).filter(Boolean)
  }));
}

/**
 * Download a Gutenberg EPUB by direct URL
 */
async function downloadBook(gutenbergId, downloadUrl, destPath) {
  // The URL arrives from the client alongside `source: 'gutenberg'`, which is
  // what exempts the import from the unverified-source acknowledgement. Bind
  // the two together so the exemption cannot be borrowed for another host.
  assertAllowedDownloadHost(downloadUrl, GUTENBERG_HOSTS, 'Project Gutenberg');
  console.log(`[gutenberg] Downloading book ${gutenbergId} from: ${downloadUrl}`);

  await fetchToFile(downloadUrl, destPath, { timeoutMs: 30000, maxBytes: MAX_DOWNLOAD_BYTES });

  console.log(`[gutenberg] Downloaded to: ${destPath}`);
  return destPath;
}

module.exports = { isEnabled, setEnabled, search, downloadBook };
