const { normalizeLanguageCode } = require('./book-language');
const path = require('path');
const { requestRemote, readBoundedBuffer } = require('./remote-fetch');
const { boundedQueryTypoEvidence } = require('./search-fuzzy-matching');
const { matchesJacket, selectJacket, corroboratedSpelling, titlePage, posterIsbn,
  originalTitle, translatedTitle, numberedTranslation } = require('./audiobook-jackets');

const METADATA_TIMEOUT_MS = 10000;
const MAX_METADATA_JSON_BYTES = 2 * 1024 * 1024;
const METADATA_USER_AGENT = 'Xandrio-Audiobook-Player/1.0';

function remoteOptions(options = {}, timeoutMs = METADATA_TIMEOUT_MS) {
  return {
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    lookupImpl: options.lookupImpl,
    timeoutMs,
    // Artwork queries use fixed catalog endpoints. Keep the title lookup
    // and the author-ID-only translation request on their original hosts.
    maxRedirects: options.preferExactCover ? 0 : 3,
    headersForUrl: url => url.hostname === 'query.wikidata.org' ? {
      'Accept': 'application/sparql-results+json',
      'User-Agent': METADATA_USER_AGENT + ' (https://github.com/ProofOfReach/xandrio)'
    } : {
      'Accept': 'application/json',
      'User-Agent': METADATA_USER_AGENT
    }
  };
}

async function readRemoteJson(response) {
  // The json() fallback preserves the lightweight response doubles used by
  // callers' tests; production responses always take the bounded body path.
  if (!response?.body && typeof response?.arrayBuffer !== 'function' && typeof response?.json === 'function') {
    return response.json();
  }
  return JSON.parse((await readBoundedBuffer(response, MAX_METADATA_JSON_BYTES)).toString('utf8'));
}

async function fetchMetadataJson(url, options = {}, timeoutMs = METADATA_TIMEOUT_MS) {
  const remote = await requestRemote(url, remoteOptions(options, timeoutMs));
  try {
    if (!remote.response.ok) {
      throw new Error(`Metadata request failed: ${remote.response.status} ${remote.response.statusText}`);
    }
    return await readRemoteJson(remote.response);
  } finally {
    remote.close();
  }
}

function isGarbageTitle(title) {
  if (!title) return true;
  const trimmed = String(title).trim();
  if (/^(?:[A-Za-z]\s+){2,}[A-Za-z]$/.test(trimmed)) return true;
  if (/^[a-f0-9]{32}$/i.test(trimmed)) return true;
  if (/^[a-f0-9]{40,64}$/i.test(trimmed)) return true;
  if (/\.(epub|pdf|mobi|azw3?|prc|fb2|fbz|txtz?|rtf|docx?|odt|htmlz?)$/i.test(title)) return true;
  if (/^[A-Za-z0-9_-]+\.(epub|pdf|mobi|azw3?|prc|fb2|fbz|txtz?|rtf|docx?|odt|htmlz?)$/i.test(title)) return true;
  if (title.includes('_') && title.split('_').length > 2) return true;
  if (!/\s/.test(title) && /^[A-Z][a-z]+([A-Z][a-z]+){2,}$/.test(title.replace(/[^A-Za-z]/g, ''))) return true;
  if (!title.includes(' ') && title.split('-').length >= 3) return true;
  if (/\(Ver\d+\)|\(v\d+\)|_Ver\d+/i.test(title)) return true;
  if (/\(c-?\d+\)|\(z-lib/i.test(title)) return true;
  if (/\b[A-Z][a-z]{2,}[A-Z][a-z]{2,}\b/.test(trimmed)) return true;
  return false;
}

function isGarbageAuthor(author) {
  if (!author) return true;
  const lower = author.toLowerCase().trim();
  if (lower === 'unknown' || lower === 'unknown author' || lower === '') return true;
  if (lower === 'calibre' || lower === 'calibre ebook manager') return true;
  if (lower === 'n/a' || lower === 'none' || lower === 'anonymous') return true;
  if (/^(?:1[5-9]\d{2}|20\d{2})(?:\s*\([^)]*\))?$/.test(lower)) return true;
  if (/^(?:z-library|z-lib)(?:\s+book)?$/.test(lower)) return true;
  return false;
}

function normalizeMetadataText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(the|a|an|and|of|to|in|for|with|why|how|is|are|on|by)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleTokenOverlap(a, b) {
  const aTokens = new Set(normalizeMetadataText(a).split(' ').filter(token => token.length > 2));
  const bTokens = new Set(normalizeMetadataText(b).split(' ').filter(token => token.length > 2));
  if (aTokens.size === 0 || bTokens.size === 0) return 0;

  let matches = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) matches++;
  }
  return matches / Math.min(aTokens.size, bTokens.size);
}

function balancedTitleTokenOverlap(a, b) {
  const aTokens = new Set(normalizeMetadataText(a).split(' ').filter(token => token.length > 2));
  const bTokens = new Set(normalizeMetadataText(b).split(' ').filter(token => token.length > 2));
  if (aTokens.size === 0 || bTokens.size === 0) return 0;

  // Filenames often omit the apostrophe in a possessive. Require the
  // entire title to agree before treating that spelling as an exact match.
  const joinPossessives = title => title.toLowerCase().replace(/(\p{L})['’]s\b/gu, '$1s');
  if (joinPossessives(a) === joinPossessives(b)) return 1;

  let matches = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) matches++;
  }
  return matches / Math.max(aTokens.size, bTokens.size);
}

function normalizeIsbn(value) {
  return String(value || '').replace(/[^0-9Xx]/g, '').toUpperCase();
}

function normalizeIsbnList(value) {
  const raw = Array.isArray(value) ? value : [value];
  return [...new Set(raw.map(normalizeIsbn).filter(isbn => isbn.length === 10 || isbn.length === 13))];
}

function normalizeLanguageCodes(value) {
  const raw = Array.isArray(value) ? value : [value];
  return [...new Set(raw.map(normalizeLanguageCode).filter(Boolean))];
}

function cleanTitleForIdentity(title, author) {
  const cleaned = String(title || '')
    .replace(/([\p{Ll}])([\p{Lu}])/gu, '$1 $2')
    .replace(/\s*\/\s*A\s+Dramatization\b.*$/i, '')
    .replace(/\s*:\s*(?:a\s+)?novel\s*$/i, '')
    .replace(/(.+?)\s*,\s*((?:1[5-9]\d{2}|20\d{2})\s*[-–—]\s*\d{2,4})\s*$/i, '$1')
    .replace(/\s*[-–—]\s*\(?\s*(illus|illustrated|annotated|abridged|adapted|summary|study guide)\s*\)?\s*$/i, '')
    .replace(/\s*:\s*(?:a\s+)?(?:classic\s+)?(?:illustrated|annotated|abridged|adapted|summary|study guide)\b.*$/i, '')
    .replace(/\s*\([^)]*(?:illustrated|annotated|abridged|adapted|summary|study guide|dramatization)[^)]*\)\s*/gi, ' ')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const dashParts = cleaned.split(/\s+[-–—]\s+/).map(part => part.trim()).filter(Boolean);
  if (author && dashParts.length > 1 && titleTokenOverlap(dashParts[0], author) >= 0.8) {
    return dashParts.slice(1).join(' - ');
  }
  return cleaned;
}

function cleanAuthorForIdentity(author) {
  return String(author || '')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    .replace(/\s*,?\s*\b(?:1[5-9]\d{2}|20\d{2})\s*[-–—]\s*(?:1[5-9]\d{2}|20\d{2})?\b\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeAuthorForDisplay(author) {
  const cleaned = cleanAuthorForIdentity(author);
  if (!cleaned || /[;&/]|\band\b/i.test(cleaned)) return cleaned;

  const catalogOrder = cleaned.match(/^([^,]{2,80}),\s*([^,]{2,80})$/u);
  if (!catalogOrder) return cleaned;
  const familyName = catalogOrder[1].trim();
  const givenNames = catalogOrder[2].trim();
  if (!/[\p{L}]/u.test(familyName) || !/[\p{L}]/u.test(givenNames)) return cleaned;
  return `${givenNames} ${familyName}`.replace(/\s+/g, ' ').trim();
}

function buildOpenLibraryTitleQuery(title, author) {
  const queryTitle = String(title || '').replace(/\s+/g, ' ').trim();
  const queryAuthor = String(author || '').replace(/\s+/g, ' ').trim();
  if (!queryTitle) return '';
  return queryAuthor ? `${queryTitle} ${queryAuthor}` : queryTitle;
}

function addOpenLibrarySearch(searches, q, matchedFrom) {
  const query = String(q || '').replace(/\s+/g, ' ').trim();
  if (!query) return;
  const key = query.toLowerCase();
  if (searches.some(search => search.key === key)) return;
  searches.push({ q: query, matchedFrom, key });
}

function buildOpenLibrarySearches(input = {}, isbns = normalizeIsbnList(input.isbn || input.isbns)) {
  const searches = [];
  const title = input.title;
  const author = cleanAuthorForIdentity(input.author);
  const cleanTitle = cleanTitleForIdentity(title, author);
  const queryTitle = input.queryTitle || input.searchedTitle;
  const queryAuthor = cleanAuthorForIdentity(input.queryAuthor || input.searchedAuthor);
  const explicitQuery = input.query || input.openLibraryQuery || input.searchQuery;

  if (isbns.length > 0) {
    addOpenLibrarySearch(searches, `isbn:${isbns[0]}`, 'isbn');
  }
  addOpenLibrarySearch(searches, explicitQuery, 'query');
  addOpenLibrarySearch(searches, buildOpenLibraryTitleQuery(title, author), 'raw');
  addOpenLibrarySearch(searches, buildOpenLibraryTitleQuery(title, null), 'title');
  if (cleanTitle && cleanTitle !== title) {
    addOpenLibrarySearch(searches, buildOpenLibraryTitleQuery(cleanTitle, author), 'cleaned');
    addOpenLibrarySearch(searches, buildOpenLibraryTitleQuery(cleanTitle, null), 'cleaned-title');
  }
  if (queryTitle && queryTitle !== title && queryTitle !== cleanTitle) {
    addOpenLibrarySearch(searches, buildOpenLibraryTitleQuery(queryTitle, queryAuthor || author), 'query');
  }

  return searches.map(({ q, matchedFrom }) => ({ q, matchedFrom }));
}

function parseBookFilename(filename) {
  if (!filename) return {};
  const noExt = path.basename(filename).replace(/\.(epub|pdf|mobi|azw3?|prc)$/i, '');
  const normalized = noExt
    .replace(/[_]+/g, ' ')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s*\[[^\]]*\]\s*/g, ' ')
    .replace(/\b(ver|v)\d+\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const dashParts = normalized.split(/\s+-\s+/).map(part => part.trim()).filter(Boolean);
  if (dashParts.length >= 2) {
    return {
      title: dashParts.slice(0, -1).join(' - '),
      author: dashParts[dashParts.length - 1]
    };
  }

  return { title: normalized };
}

function resolveMetadataSeed(metadata, fallbackTitle, fallbackAuthor, filename, storageId) {
  if (filename && storageId) {
    const name = path.basename(filename);
    const stem = name.slice(0, name.length - path.extname(name).length);
    if (stem === storageId) filename = undefined;
    else if (stem.startsWith(`${storageId} `)) filename = name.slice(storageId.length).trim();
  }
  const filenameMetadata = parseBookFilename(filename);
  const embeddedTitle = metadata?.title;
  const embeddedAuthor = metadata?.author;
  const filenameTitle = isGarbageTitle(filenameMetadata.title) ? undefined : filenameMetadata.title;
  const filenameAuthor = isGarbageAuthor(filenameMetadata.author) ? undefined : filenameMetadata.author;
  const trustedTitle = filenameTitle || (!isGarbageTitle(fallbackTitle) ? fallbackTitle : undefined);
  const embeddedLooksWrong = embeddedTitle && trustedTitle &&
    !isGarbageTitle(embeddedTitle) &&
    titleTokenOverlap(embeddedTitle, trustedTitle) < 0.25;

  return {
    title: embeddedLooksWrong
      ? trustedTitle
      : pickBestTitle(embeddedTitle, trustedTitle, filename),
    author: embeddedLooksWrong
      ? (filenameAuthor || fallbackAuthor || pickBestAuthor(embeddedAuthor, null))
      : (filenameAuthor || pickBestAuthor(embeddedAuthor, fallbackAuthor)),
    embeddedLooksWrong,
    filenameMetadata
  };
}

function trustedEnrichedTitle(enrichedTitle, seedTitle, metadataSeed) {
  if (!enrichedTitle) return undefined;
  if (!metadataSeed?.embeddedLooksWrong) return enrichedTitle;
  return titleTokenOverlap(enrichedTitle, seedTitle) >= 0.25 ? enrichedTitle : undefined;
}

function pickBestTitle(epubTitle, searchTitle, filename) {
  if (epubTitle && !isGarbageTitle(epubTitle)) return epubTitle;
  if (searchTitle && !isGarbageTitle(searchTitle)) return searchTitle;

  if (filename) {
    let clean = filename
      .replace(/\.(epub|pdf|mobi|azw3?|prc|fb2|fbz|txtz?|rtf|docx?|odt|htmlz?)$/i, '')
      .replace(/_/g, ' ')
      .replace(/\s*\([^)]*\)\s*/g, ' ')
      .replace(/\s*\[[^\]]*\]\s*/g, ' ')
      .replace(/\bVer\d+\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

    clean = clean
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');

    const dashParts = clean.split(/\s+-\s+|\s{2,}/);
    if (dashParts.length >= 2) {
      return dashParts.slice(1).join(' ').trim() || dashParts[0];
    }

    const origNoExt = filename.replace(/\.(epub|pdf|mobi|azw3?|prc|fb2|fbz|txtz?|rtf|docx?|odt|htmlz?)$/i, '');
    const hyphenParts = origNoExt.split(/-/);
    if (hyphenParts.length >= 3) {
      for (let i = 1; i < hyphenParts.length; i++) {
        const part = hyphenParts[i];
        if (/[a-z][A-Z]/.test(part) || (i >= 2 && part.length > 4)) {
          const titleParts = hyphenParts.slice(i).join(' ')
            .replace(/([a-z])([A-Z])/g, '$1 $2')
            .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
            .replace(/\s*\([^)]*\)/g, '')
            .replace(/\bVer\d+\b/gi, '')
            .trim();
          if (titleParts) return titleParts;
        }
      }
    }

    const underParts = origNoExt.split(/_/);
    if (underParts.length >= 3) {
      for (let i = 1; i < underParts.length; i++) {
        const part = underParts[i];
        if (/[a-z][A-Z]/.test(part) || (i >= 2 && part.length > 4 && /^[A-Z]/.test(part))) {
          const titleParts = underParts.slice(i).join(' ')
            .replace(/([a-z])([A-Z])/g, '$1 $2')
            .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
            .replace(/\s*\([^)]*\)/g, '')
            .replace(/\bVer\d+\b/gi, '')
            .trim();
          if (titleParts) return titleParts;
        }
      }
    }

    return clean;
  }

  return epubTitle || 'Unknown Title';
}

function pickBestAuthor(epubAuthor, searchAuthor) {
  if (epubAuthor && !isGarbageAuthor(epubAuthor)) return epubAuthor;
  if (searchAuthor && !isGarbageAuthor(searchAuthor)) return searchAuthor;
  return null;
}

async function enrichMetadataFromOpenLibrary(title, author, options = {}) {
  try {
    if (!title) return {};

    const cleanTitle = title
      .replace(/\s*\([^)]*\)\s*/g, '')
      .replace(/\s*\[[^\]]*\]\s*/g, '')
      .trim();

    const searchQuery = author ? `${cleanTitle} ${author}` : cleanTitle;
    const searchUrl = `https://openlibrary.org/search.json?q=${encodeURIComponent(searchQuery)}&limit=5`;
    const data = await fetchMetadataJson(searchUrl, options);

    if (!data.docs || data.docs.length === 0) return {};

    const book = data.docs.find(doc => enrichmentMatchesBook(doc.title, doc.author_name, title, author));
    if (!book) return {};
    return {
      title: book.title,
      author: book.author_name ? book.author_name.join(', ') : undefined,
      publisher: book.publisher ? book.publisher[0] : undefined,
      publishedDate: book.first_publish_year,
      description: book.subtitle || undefined,
      subjects: book.subject ? book.subject.slice(0, 5) : []
    };
  } catch (err) {
    console.error('Open Library metadata enrichment error:', err.message);
    return {};
  }
}

/**
 * Whether a remote record describes the requested book.
 *
 * Enrichment fills in author, description, publisher and subjects, and the
 * importer takes the remote author outright when the embedded one is junk.
 * Open Library's first hit and Google's best-scored hit were taken even for a
 * different book, so they now pass the gate Open Library identity matching
 * uses: the title must match, and the author too when a real one is known.
 */
function enrichmentMatchesBook(candidateTitle, candidateAuthors, title, author) {
  if (!candidateTitle) return false;
  const confidence = scoreOpenLibraryDoc({
    title: candidateTitle,
    author_name: Array.isArray(candidateAuthors) ? candidateAuthors : []
  }, {
    title,
    author: isGarbageAuthor(author) ? '' : author
  });
  return confidence.level === 'high' || confidence.level === 'medium';
}

function scoreOpenLibraryDoc(doc, query = {}) {
  const requestedTitle = normalizeMetadataText(query.title);
  const titleOverlap = requestedTitle
    ? balancedTitleTokenOverlap(cleanTitleForIdentity(query.title, query.author), cleanTitleForIdentity(doc?.title || ''))
    : 0;
  const requestedAuthor = normalizeMetadataText(cleanAuthorForIdentity(query.author));
  const docAuthors = Array.isArray(doc?.author_name) ? doc.author_name.join(' ') : '';
  const authorOverlap = requestedAuthor ? titleTokenOverlap(requestedAuthor, docAuthors) : 0;
  const queryIsbns = normalizeIsbnList(query.isbn || query.isbns);
  const docIsbns = normalizeIsbnList(doc?.isbn || []);
  const isbnMatch = queryIsbns.length > 0 && docIsbns.some(isbn => queryIsbns.includes(isbn));
  const queryLanguages = normalizeLanguageCodes(query.language || query.languages);
  const docLanguages = normalizeLanguageCodes(doc?.language);
  const languageMatch = queryLanguages.length > 0 && docLanguages.some(lang => queryLanguages.includes(lang));
  const hasWork = Boolean(doc?.key);
  const hasEdition = Array.isArray(doc?.edition_key) && doc.edition_key.length > 0;
  let score = 0;

  if (isbnMatch) score += 0.55;
  score += Math.min(0.3, titleOverlap * 0.3);
  if (requestedAuthor) score += Math.min(0.25, authorOverlap * 0.25);
  if (languageMatch) score += 0.05;
  if (hasWork) score += 0.05;
  if (hasEdition) score += 0.03;
  score = Math.min(1, Number(score.toFixed(3)));

  let level = 'low';
  const warnings = [];
  if (isbnMatch || (titleOverlap >= 0.95 && requestedAuthor && authorOverlap >= 0.8)) {
    level = 'high';
    score = Math.max(score, 0.75);
  } else if (titleOverlap >= 0.8 && (!requestedAuthor || authorOverlap >= 0.6)) {
    level = score >= 0.75 ? 'high' : 'medium';
  } else if ((requestedTitle && titleOverlap < 0.25) || (requestedAuthor && authorOverlap < 0.2)) {
    level = 'conflict';
  } else if (score >= 0.45) {
    level = 'medium';
  }

  if (requestedTitle && titleOverlap < 0.25) warnings.push(`Open Library title mismatch: "${doc?.title || 'Unknown'}"`);
  if (requestedAuthor && authorOverlap < 0.2) warnings.push(`Open Library author mismatch: "${docAuthors || 'Unknown'}"`);
  if (queryLanguages.length > 0 && docLanguages.length > 0 && !languageMatch) warnings.push(`Open Library language mismatch: ${[...new Set(docLanguages)].join(', ')}`);

  return { score, level, titleOverlap, authorOverlap, isbnMatch, languageMatch: Boolean(languageMatch), warnings };
}

function openLibraryDocToIdentity(doc, confidence, requestedLanguage) {
  const editionKey = Array.isArray(doc?.edition_key) && doc.edition_key[0]
    ? `/books/${doc.edition_key[0]}`
    : undefined;
  const primaryAuthor = Array.isArray(doc?.author_name) ? doc.author_name[0] : undefined;
  const docLanguages = normalizeLanguageCodes(doc?.language);
  const requestedLanguages = normalizeLanguageCodes(requestedLanguage);
  const selectedLanguage = requestedLanguages.find(language => docLanguages.includes(language)) || docLanguages[0];
  return {
    source: 'openlibrary',
    openLibraryWorkKey: doc?.key,
    openLibraryEditionKey: editionKey,
    title: doc?.title,
    author: Array.isArray(doc?.author_name) ? doc.author_name.join(', ') : undefined,
    primaryAuthor,
    publishYear: doc?.first_publish_year,
    language: selectedLanguage,
    isbn: normalizeIsbnList(doc?.isbn || []).slice(0, 10),
    coverId: doc?.cover_i,
    confidence,
    warnings: confidence?.warnings || []
  };
}

// Bounded so one import never bursts more than a few requests at Open Library.
const OPEN_LIBRARY_SEARCH_CONCURRENCY = 2;

async function mapInOrder(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function matchingJacket(docs, input, matchedFrom, peers) {
  const doc = selectJacket(docs, input, peers);
  if (!doc) return;
  // The generic metadata ranker discards short words and non-Latin
  // characters. Here the author and complete, ordered title were verified
  // against the work or an edition, including the subtitle when present.
  const confidence = { level: 'high', warnings: [] };
  return { ...openLibraryDocToIdentity(doc, confidence, input.language), matchedFrom,
    alternateCoverId: doc.alternateCoverId, alternateForMissingOnly: doc.alternateForMissingOnly };
}

// Only for a manual author search or a set. Share the pending page as
// well as its response, so the first screen needs one metadata request.
async function authorWorks(input, options) {
  const author = cleanAuthorForIdentity(input.author).replace(/(\p{L}\.)(?=\p{L})/gu, '$1 ');
  if (!/^[\p{L}\p{M} .’',-]{2,100}$/u.test(author)) return [];
  const cache = options.authorCovers;
  const key = author.toLowerCase().replaceAll('.', '');
  let pending = cache.get(key);
  if (!pending) {
    const url = new URL('https://openlibrary.org/search.json');
    const names = ['author:"' + author + '"'];
    if (/^(?:\p{L}\. ){3}/u.test(author)) names.push('author:"' + author.replace(/\. (?=\p{L}\.)/gu, '.') + '"');
    url.searchParams.set('q', names.join(' OR '));
    url.searchParams.set('fields', 'key,title,subtitle,author_name,author_key,cover_i,language');
    url.searchParams.set('limit', '60');
    pending = fetchMetadataJson(url, options, Math.min(options.timeoutMs || 3000, 3000))
      .then(data => data.docs.slice(0, 60).filter(doc => doc?.cover_i))
      .catch(() => []);
    if (cache.size >= 16) cache.delete(cache.keys().next().value);
    cache.set(key, pending);
    pending.then(docs => {
      setTimeout(() => {
        if (cache.get(key) === pending) cache.delete(key);
      }, docs.length ? 90_000 : 5000).unref();
    });
  }
  return pending;
}

function verifiedPosterIsbn(descriptor, options) {
  return posterIsbn(descriptor, url => fetchMetadataJson(url, { ...options, preferExactCover: true }, 2500))
    .catch(() => undefined);
}

async function editionJacket(input, works, options) {
  const state = options.jacketBatch;
  const fetchPage = url => fetchMetadataJson(url, options, Math.min(options.timeoutMs || 6000, 6000));
  const reverse = input.unordered && input.author && { title: input.author, author: input.title, language: input.language };
  const [page, other] = await Promise.all([titlePage(input, state, fetchPage), reverse && titlePage(reverse, state, fetchPage)]);
  const direct = matchingJacket(page, input, 'edition', state.peers);
  if (reverse) {
    const swapped = matchingJacket(other, reverse, 'edition');
    if (swapped) return direct ? undefined : swapped;
  }
  if (direct || !works.length || !input.author || options.signal?.aborted) return direct;
  const title = await originalTitle(page, input, state, url => fetchMetadataJson(url, options, 3000));
  const translation = title ? { title } : await translatedTitle(works, input, state, fetchPage);
  if (translation && !options.signal?.aborted) {
    const original = { title: translation.title, author: input.author };
    if (translation.edition) {
      const local = { title: translation.edition, author: input.author, language: translation.language };
      const editions = await titlePage(local, state, fetchPage);
      return matchingJacket(editions.filter(doc => matchesJacket(doc, original)), local, 'edition');
    }
    const part = numberedTranslation(input.title);
    if (part) {
      const confirmed = page.filter(doc => matchesJacket(doc, original));
      const local = matchingJacket(confirmed, { ...input, title: part.title }, 'edition');
      if (local) return local;
    }
    return matchingJacket(works, original, 'translation');
  }
  if (options.signal?.aborted) return;
  const spelling = corroboratedSpelling(works, page, input, state.peers);
  if (spelling) return matchingJacket(works, { ...input, title: spelling }, 'author');
}

async function resolveOpenLibraryIdentity(input = {}, options = {}) {
  const warnings = [];
  try {
    const title = input.title;
    const cleanTitle = cleanTitleForIdentity(title, input.author);
    const queryTitle = input.queryTitle || input.searchedTitle;
    const queryAuthor = input.queryAuthor || input.searchedAuthor;
    const isbns = normalizeIsbnList(input.isbn || input.isbns);
    const searches = buildOpenLibrarySearches(input, isbns);
    if (searches.length === 0) {
      return { matchedFrom: null, confidence: { score: 0, level: 'low' }, warnings: ['Open Library skipped: no title, ISBN, or query'] };
    }

    const timeoutMs = options.timeoutMs || 8000;
    // Only the audiobook jacket lookup can finish early. Full metadata
    // resolution still compares every candidate and preserves tie order.
    const cover = options.preferExactCover && !isbns.length && title && input.author ? new AbortController() : null;
    const signal = cover ? AbortSignal.any([cover.signal, ...(options.signal ? [options.signal] : [])]) : options.signal;
    let works = [];
    if (cover && options.authorCovers && !signal.aborted) {
      works = await authorWorks(input, options);
      const match = matchingJacket(works, input, 'author');
      if (match) return match;
    }
    if (options.preferExactCover && options.jacketBatch && !isbns.length && title) {
      return await editionJacket(input, works, options) || { confidence: { level: 'low' } };
    }
    let jacket;
    // The searches are independent, so a few run at once instead of one
    // timeout after another. Outcomes are merged in search order, which keeps
    // ranking ties, matchedFrom and warnings identical to a sequential run.
    const outcomes = await mapInOrder(searches, options.searchConcurrency || OPEN_LIBRARY_SEARCH_CONCURRENCY, async search => {
      if (signal?.aborted) return { docs: [] };
      const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(search.q)}&limit=5`;
      try {
        const remote = await requestRemote(url, remoteOptions({ ...options, signal }, timeoutMs));
        try {
          if (!remote.response.ok) {
            return { docs: [], warning: `Open Library ${search.matchedFrom} search failed (${remote.response.status})` };
          }
          const data = await readRemoteJson(remote.response);
          if (cover && !signal.aborted) {
            jacket = matchingJacket(data.docs || [], input, search.matchedFrom);
            if (jacket) cover.abort();
          }
          return {
            docs: (data.docs || []).map(doc => ({
              ...doc,
              _matchedFrom: search.matchedFrom
            }))
          };
        } finally {
          remote.close();
        }
      } catch (err) {
        return { docs: [], warning: `Open Library ${search.matchedFrom} search unavailable: ${err.message}` };
      }
    });
    if (jacket) return jacket;
    const docs = [];
    for (const outcome of outcomes) {
      if (outcome.warning) warnings.push(outcome.warning);
      docs.push(...(cover ? outcome.docs.filter(doc => matchesJacket(doc, input)) : outcome.docs));
    }

    if (docs.length === 0) {
      return { matchedFrom: null, confidence: { score: 0, level: 'low' }, warnings: warnings.length ? warnings : ['No Open Library match'] };
    }

    const ranked = docs
      .map(doc => ({
        doc,
        confidence: scoreOpenLibraryDoc(doc, {
          ...input,
          title: doc._matchedFrom === 'cleaned' || doc._matchedFrom === 'cleaned-title'
            ? cleanTitle
            : (input.title || queryTitle || input.query || input.openLibraryQuery || input.searchQuery),
          // A broader search query may discover a candidate, but it may not
          // replace the provider listing's own author when we score identity.
          author: cleanAuthorForIdentity(input.author || (!input.title ? queryAuthor : ''))
        })
      }))
      .sort((a, b) => b.confidence.score - a.confidence.score);
    const best = ranked[0];
    return {
      ...openLibraryDocToIdentity(best.doc, best.confidence, input.language || input.languages),
      matchedFrom: best.doc._matchedFrom,
      warnings: [...new Set([...warnings, ...(best.confidence.warnings || [])])]
    };
  } catch (err) {
    return {
      matchedFrom: null,
      confidence: { score: 0, level: 'low' },
      warnings: [`Open Library unavailable: ${err.message}`]
    };
  }
}

async function resolveSearchQueryCorrection(input = {}, options = {}) {
  const query = String(input.query || '').replace(/\s+/g, ' ').trim();
  if (!query) return { warnings: ['Search correction skipped: no query'] };
  try {
    const params = new URLSearchParams({
      action: 'query',
      list: 'search',
      srsearch: query,
      srlimit: '5',
      srinfo: 'suggestion',
      format: 'json',
      origin: '*'
    });
    const data = await fetchMetadataJson(
      `https://en.wikipedia.org/w/api.php?${params}`,
      options,
      options.timeoutMs || 4000
    );
    const suggestion = String(data?.query?.searchinfo?.suggestion || '').replace(/\s+/g, ' ').trim();
    if (!suggestion || !boundedQueryTypoEvidence(query, suggestion)) {
      return { warnings: ['No bounded spelling suggestion'] };
    }

    const identity = await resolveOpenLibraryIdentity({
      query: suggestion,
      language: input.language
    }, options);
    if (!identity.openLibraryWorkKey) {
      return {
        ...identity,
        warnings: [...new Set([...(identity.warnings || []), 'Spelling suggestion was not validated by Open Library'])]
      };
    }
    return { ...identity, spellingSuggestion: suggestion };
  } catch (error) {
    return { warnings: [`Search correction unavailable: ${error.message}`] };
  }
}

async function enrichMetadataFromGoogleBooks(title, author, options = {}) {
  try {
    if (!title) return {};
    const query = author ? `intitle:${title} inauthor:${author}` : title;
    const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(query)}&maxResults=5`;
    const data = await fetchMetadataJson(url, options);
    const items = data.items || [];
    if (items.length === 0) return {};

    const normalizedAuthor = normalizeMetadataText(author);
    const candidates = items
      .map(item => item.volumeInfo || {})
      .map(info => {
        const authors = (info.authors || []).join(', ');
        return {
          info,
          score: titleTokenOverlap(title, info.title || '') +
            (normalizedAuthor && normalizeMetadataText(authors).includes(normalizedAuthor) ? 1 : 0)
        };
      })
      .sort((a, b) => b.score - a.score);

    const best = candidates.find(candidate =>
      enrichmentMatchesBook(candidate.info.title, candidate.info.authors, title, author))?.info;
    if (!best) return {};

    return {
      title: best.title,
      author: best.authors ? best.authors.join(', ') : undefined,
      publisher: best.publisher,
      publishedDate: best.publishedDate ? parseInt(best.publishedDate, 10) : undefined,
      description: best.description,
      subjects: best.categories || []
    };
  } catch (err) {
    console.error('Google Books metadata enrichment error:', err.message);
    return {};
  }
}

async function enrichBookMetadata(title, author, options = {}) {
  const [google, openLibrary] = await Promise.all([
    enrichMetadataFromGoogleBooks(title, author, options),
    enrichMetadataFromOpenLibrary(title, author, options)
  ]);

  return {
    ...openLibrary,
    ...google,
    subjects: google.subjects?.length ? google.subjects : (openLibrary.subjects || [])
  };
}

module.exports = {
  isGarbageTitle,
  isGarbageAuthor,
  normalizeMetadataText,
  titleTokenOverlap,
  normalizeIsbn,
  normalizeIsbnList,
  normalizeLanguageCode,
  normalizeLanguageCodes,
  cleanTitleForIdentity,
  cleanAuthorForIdentity,
  normalizeAuthorForDisplay,
  buildOpenLibrarySearches,
  parseBookFilename,
  resolveMetadataSeed,
  trustedEnrichedTitle,
  pickBestTitle,
  pickBestAuthor,
  scoreOpenLibraryDoc,
  enrichmentMatchesBook,
  resolveOpenLibraryIdentity,
  verifiedPosterIsbn,
  resolveSearchQueryCorrection,
  enrichMetadataFromOpenLibrary,
  enrichMetadataFromGoogleBooks,
  enrichBookMetadata
};
