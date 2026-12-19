const crypto = require('crypto');
const {
  normalizeLanguageCode,
  normalizeMetadataText,
  titleTokenOverlap,
  isGarbageTitle,
  isGarbageAuthor
} = require('./metadata-service');
const {
  buildChapterQuality,
  OVERSIZED_CHAPTER_THRESHOLD,
  UNUSABLE_CHAPTER_THRESHOLD
} = require('./chapter-utils');
const { assessReadableContentLength } = require('./content-length-policy');
const {
  DIAGNOSTIC_CODES,
  diagnostic,
  fromLegacyChapters,
  isBlockingDiagnostic
} = require('./extraction-result');

// Extractors keep these thresholds to classify and rank candidates. Import
// acceptance no longer treats a score as proof that meaningful text is invalid.
const PDF_MIN_SCORE = 55;
const PDF_REVIEW_SCORE = 70;
const KINDLE_MIN_SCORE = 55;
const KINDLE_REVIEW_SCORE = 70;

function normalizeWorkText(value) {
  return normalizeMetadataText(String(value || '').replace(/\s*:\s*.*/g, ' '))
    .replace(/\b(volume|vol|book|edition|ed|revised|complete|unabridged)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function canonicalWorkKey(title, author) {
  const normTitle = normalizeWorkText(title);
  const normAuthor = normalizeWorkText(author);
  if (!normTitle) return null;
  return crypto
    .createHash('sha1')
    .update(`${normTitle}|${normAuthor}`)
    .digest('hex')
    .slice(0, 20);
}

// The work key is a stored fingerprint of the main title and author. It drops
// the subtitle, so "Star Wars: Heir to the Empire" and "Star Wars: Dark Force
// Rising" share one key; equal keys therefore cannot prove two books are the
// same work. Duplicate detection compares the titles themselves.
const WORK_TITLE_NOISE = /\b(volume|vol|book|edition|ed|revised|complete|unabridged)\b/g;

function normalizeWorkPhrase(value) {
  return normalizeMetadataText(value)
    .replace(WORK_TITLE_NOISE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function workTitleParts(title) {
  // Parenthesised and bracketed text is series or edition noise:
  // "Dune (Dune Chronicles, Book 1)" is the same work as "Dune".
  const raw = String(title || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  const colon = raw.indexOf(':');
  const main = normalizeWorkPhrase(colon >= 0 ? raw.slice(0, colon) : raw);
  const subtitle = colon >= 0 ? normalizeWorkPhrase(raw.slice(colon + 1)) : '';
  return { main, subtitle, full: [main, subtitle].filter(Boolean).join(' ') };
}

// Numbers and roman numerals distinguish volumes ("Dune II"), so they count
// as tokens even though they are short.
function workTitleTokens(phrase) {
  return new Set(String(phrase || '').split(' ')
    .filter(token => token.length > 2 || /^(?:\d+|[ivx]+)$/.test(token)));
}

// Symmetric: "Dune" and "Dune Messiah" share one of two tokens, 0.5. The
// smaller-set ratio titleTokenOverlap uses scores them 1.0.
function symmetricWorkSimilarity(a, b) {
  if (a && a === b) return 1;
  const aTokens = workTitleTokens(a);
  const bTokens = workTitleTokens(b);
  if (aTokens.size === 0 || bTokens.size === 0) return 0;
  let matches = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) matches++;
  }
  return matches / Math.max(aTokens.size, bTokens.size);
}

function sameWorkTitle(aTitle, bTitle) {
  const a = workTitleParts(aTitle);
  const b = workTitleParts(bTitle);
  if (!a.full || !b.full) return false;
  if (symmetricWorkSimilarity(a.full, b.full) >= 0.9) return true;
  if (symmetricWorkSimilarity(a.main, b.main) < 0.9) return false;
  // One source often omits the subtitle; two different subtitles under one
  // main title are two books of a series.
  if (!a.subtitle || !b.subtitle) return true;
  return symmetricWorkSimilarity(a.subtitle, b.subtitle) >= 0.5;
}

function normalizeOpenLibraryWorkKey(value) {
  return String(value || '').trim().replace(/^\/?works\//i, '').toUpperCase();
}

function findDuplicateBook(books, bookRecord) {
  const incomingAuthor = normalizeWorkText(bookRecord.author);
  const incomingWork = normalizeOpenLibraryWorkKey(bookRecord.openLibraryWorkKey);
  const incomingLanguage = normalizeLanguageCode(bookRecord.language);

  for (const book of Object.values(books || {})) {
    if (!book || book.id === bookRecord.id) continue;
    if (bookRecord.sourceHash && book.sourceHash === bookRecord.sourceHash) return book;
    // One work can have several translations. Only separate them on a
    // definite language conflict, keeping legacy records without codes safe.
    const existingLanguage = normalizeLanguageCode(book.language);
    if (/^[a-z]{2}$/.test(incomingLanguage) && /^[a-z]{2}$/.test(existingLanguage) &&
        incomingLanguage !== existingLanguage) continue;
    const existingWork = normalizeOpenLibraryWorkKey(book.openLibraryWorkKey);
    if (incomingWork && existingWork && incomingWork === existingWork) return book;
    // Two different Open Library works are two different books, however
    // alike their titles read.
    if (incomingWork && existingWork) continue;

    if (!sameWorkTitle(bookRecord.title, book.title)) continue;

    const existingAuthor = normalizeWorkText(book.author);
    const authorOverlap = incomingAuthor && existingAuthor
      ? titleTokenOverlap(incomingAuthor, existingAuthor)
      : 0;
    const sameUnknownAuthor = (!incomingAuthor || incomingAuthor === 'unknown') &&
      (!existingAuthor || existingAuthor === 'unknown');

    if (incomingAuthor && incomingAuthor === existingAuthor) return book;
    if (authorOverlap >= 0.8 || sameUnknownAuthor) return book;
  }

  return null;
}

function getChapterPdfExtraction(chapters) {
  return (chapters || []).find(chapter => chapter?.pdfExtraction)?.pdfExtraction || null;
}

function getChapterKindleExtraction(chapters) {
  return (chapters || []).find(chapter => chapter?.kindleExtraction)?.kindleExtraction || null;
}

function assessExtractedContent(chapters, options = {}) {
  const warnings = [];
  const errors = [];
  const diagnostics = [];
  const format = String(options.format || '').toLowerCase();
  const quality = buildChapterQuality(chapters || [], options.tocCount || 0);
  const totalChars = (chapters || []).reduce((sum, chapter) => sum + (chapter.text || '').trim().length, 0);
  const substantialSections = (chapters || []).filter(
    chapter => String(chapter?.text || '').trim().length >= 500
  ).length;
  const text = (chapters || []).map(chapter => chapter.text || '').join('\n\n');
  const replacementChars = (text.match(/\uFFFD/g) || []).length;
  const suspiciousOcrTokens = (text.match(/\b(?:1s|th1s|hght|w1th|rnay|sorne|frorn)\b/gi) || []).length;
  const nonWhitespace = (text.match(/\S/g) || []).length;
  const lettersAndNumbers = (text.match(/[\p{L}\p{N}]/gu) || []).length;
  const alnumRatio = nonWhitespace ? lettersAndNumbers / nonWhitespace : 0;
  const pdfExtraction = getChapterPdfExtraction(chapters);
  const kindleExtraction = getChapterKindleExtraction(chapters);

  if (!chapters || chapters.length === 0) {
    errors.push('No readable content - book is empty or unsupported');
  }
  const lengthAssessment = assessReadableContentLength({
    totalChars,
    // Type and chapter boundaries are derived structure. A misclassified but
    // readable section must not become an import rejection.
    substantialSections
  });
  if (!lengthAssessment.valid) errors.push(lengthAssessment.error);
  else if (lengthAssessment.warning) {
    warnings.push(lengthAssessment.warning);
    diagnostics.push(diagnostic({
      code: DIAGNOSTIC_CODES.SHORT_CONTENT,
      severity: 'warning',
      category: 'text-integrity',
      recoverability: 'none',
      evidence: { totalChars }
    }));
  }
  if (quality.maxChapterSize > UNUSABLE_CHAPTER_THRESHOLD) {
    warnings.push(`Large playable section detected (${quality.maxChapterSize} chars); narration will use bounded chunks`);
    diagnostics.push(diagnostic({
      code: DIAGNOSTIC_CODES.STRUCTURE_LOW_CONFIDENCE,
      severity: 'warning',
      category: 'structure-confidence',
      recoverability: 'automatic',
      evidence: { maxChapterSize: quality.maxChapterSize }
    }));
  } else if (quality.maxChapterSize > OVERSIZED_CHAPTER_THRESHOLD) {
    warnings.push(`Large section detected (${quality.maxChapterSize} chars); chapter extraction may be coarse`);
    diagnostics.push(diagnostic({
      code: DIAGNOSTIC_CODES.STRUCTURE_LOW_CONFIDENCE,
      severity: 'warning',
      category: 'structure-confidence',
      recoverability: 'automatic',
      evidence: { maxChapterSize: quality.maxChapterSize }
    }));
  }
  let sparseSections = false;
  if (quality.contentChapters < 3 && totalChars >= 50000) {
    warnings.push(`Only ${quality.contentChapters} substantial sections found`);
    sparseSections = true;
  }
  if ((chapters || []).length > 0 && quality.emptyChapters / chapters.length > 0.5) {
    warnings.push(`${Math.floor((quality.emptyChapters / chapters.length) * 100)}% of sections are empty or very short`);
    sparseSections = true;
  }
  if (sparseSections) {
    diagnostics.push(diagnostic({
      code: DIAGNOSTIC_CODES.SPARSE_SECTIONS,
      severity: 'warning',
      category: 'structure-confidence',
      recoverability: 'automatic',
      evidence: {
        totalSections: quality.totalChapters,
        substantialSections: quality.contentChapters,
        emptySections: quality.emptyChapters
      }
    }));
  }
  if (replacementChars > 10) {
    warnings.push(`Found ${replacementChars} replacement characters in extracted text`);
  }
  // Internet Archive embeds page-level OCR estimates in its scan exports.
  const poorPages = format === 'epub' ? (text.match(/The text on this page is estimated to be only [0-4]?\d(?:\.\d+)?% accurate/gi) || []).length : 0;
  if (poorPages) {
    warnings.push(`The source reports less than 50% text recognition accuracy on ${poorPages} scanned pages. Check the text before listening or choose another edition.`);
    diagnostics.push(diagnostic({
      code: DIAGNOSTIC_CODES.OCR_SUSPECT, severity: 'warning', category: 'text-integrity',
      recoverability: 'different-candidate', evidence: { poorPages }
    }));
  }
  if (suspiciousOcrTokens > 50) {
    warnings.push(`Found ${suspiciousOcrTokens} suspicious OCR-like tokens after cleanup`);
    diagnostics.push(diagnostic({
      code: DIAGNOSTIC_CODES.OCR_SUSPECT,
      severity: 'warning',
      category: 'text-integrity',
      recoverability: 'different-candidate',
      evidence: { count: suspiciousOcrTokens }
    }));
  }
  if (nonWhitespace > 0 && alnumRatio < 0.65) {
    warnings.push(`Low readable character ratio (${Math.round(alnumRatio * 100)}%)`);
    diagnostics.push(diagnostic({
      code: DIAGNOSTIC_CODES.LOW_READABLE_RATIO,
      severity: 'warning',
      category: 'text-integrity',
      recoverability: 'different-candidate',
      evidence: { ratio: alnumRatio }
    }));
  }

  const extractionResult = fromLegacyChapters(chapters || [], { sourceFormat: format });
  diagnostics.push(...extractionResult.diagnostics);
  for (const item of extractionResult.diagnostics) {
    if (!isBlockingDiagnostic(item)) continue;
    if (item.code === DIAGNOSTIC_CODES.DRM_PROTECTED) {
      errors.push('Kindle file appears to be DRM-protected and cannot be imported');
    } else if (item.code === DIAGNOSTIC_CODES.UNSUPPORTED_FORMAT) {
      errors.push('Book file is unsupported or malformed');
    } else if (item.code === DIAGNOSTIC_CODES.OCR_REQUIRED) {
      errors.push('No narratable PDF text was extracted; OCR is required');
    } else if (!errors.length) {
      errors.push('No meaningful narratable text was extracted');
    }
  }
  if (pdfExtraction?.coverage?.complete === false) {
    warnings.push(pdfExtraction.coverage.misaligned
      ? 'PDF page numbers could not be verified'
      : 'Unverified PDF pages: ' + pdfExtraction.coverage.unresolved.slice(0, 160));
  } else if (pdfExtraction?.status && pdfExtraction.status !== 'ready') {
    warnings.push('PDF chapter structure was inferred automatically');
  }
  if (kindleExtraction?.status && kindleExtraction.status !== 'ready') {
    warnings.push('Kindle chapter structure was inferred automatically');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings: [...new Set(warnings)],
    diagnostics: [...new Map(diagnostics.map(item => [item.code, item])).values()],
    extractionResult,
    quality,
    stats: {
      totalChars,
      replacementChars,
      suspiciousOcrTokens,
      alnumRatio,
      pdfExtraction,
      kindleExtraction
    }
  };
}

function assessMetadataConfidence({ selectedTitle, selectedAuthor, embeddedTitle, embeddedAuthor, filenameTitle, enrichedTitle, enrichedAuthor, openLibrary }) {
  const warnings = [];
  const conflicts = [];
  let needsReview = false;
  const trustedTitle = selectedTitle || filenameTitle;

  if (trustedTitle && embeddedTitle && !isGarbageTitle(embeddedTitle)) {
    const overlap = titleTokenOverlap(embeddedTitle, trustedTitle);
    if (overlap < 0.25) {
      warnings.push(`Embedded title conflicts with selected title: "${embeddedTitle}" vs "${trustedTitle}"`);
      conflicts.push({ source: 'embedded', field: 'title', overlap });
      needsReview = true;
    }
  }

  if (trustedTitle && enrichedTitle) {
    const overlap = titleTokenOverlap(enrichedTitle, trustedTitle);
    if (overlap < 0.25) {
      warnings.push(`Remote metadata title conflicts with selected title: "${enrichedTitle}" vs "${trustedTitle}"`);
      conflicts.push({ source: 'remote', field: 'title', overlap });
      needsReview = true;
    }
  }

  if (selectedAuthor && embeddedAuthor && !isGarbageAuthor(embeddedAuthor)) {
    const overlap = titleTokenOverlap(embeddedAuthor, selectedAuthor);
    if (overlap < 0.25) {
      warnings.push(`Embedded author conflicts with selected author: "${embeddedAuthor}" vs "${selectedAuthor}"`);
      conflicts.push({ source: 'embedded', field: 'author', overlap });
      needsReview = true;
    }
  }

  if (selectedAuthor && enrichedAuthor) {
    const overlap = titleTokenOverlap(enrichedAuthor, selectedAuthor);
    if (overlap < 0.25) {
      warnings.push(`Remote metadata author conflicts with selected author: "${enrichedAuthor}" vs "${selectedAuthor}"`);
      conflicts.push({ source: 'remote', field: 'author', overlap });
      needsReview = true;
    }
  }

  if (openLibrary?.confidence?.level === 'conflict') {
    warnings.push(...(openLibrary.warnings || ['Open Library metadata conflicts with selected book']));
    conflicts.push({ source: 'openlibrary', field: 'work', overlap: 0 });
    needsReview = true;
  }

  const diagnostics = conflicts.length > 0 ? [diagnostic({
    code: DIAGNOSTIC_CODES.METADATA_CONFLICT,
    severity: 'warning',
    category: 'metadata-confidence',
    recoverability: 'automatic',
    evidence: { conflicts }
  })] : [];

  return { warnings, diagnostics, needsReview, openLibrary };
}

// File-level EPUB analysis counts raw spine documents — covers, dedications,
// figure and exercise pages — against a fixed length bar, while playback uses
// extracted chapters that group those fragments into real chapters. When the
// two disagree, extraction has the ground truth.
const SPINE_GRANULARITY_WARNING = /empty or very short|consecutive empty\/short/i;

function extractionContradictsSpineWarnings(quality) {
  return Boolean(quality &&
    quality.totalChapters > 0 &&
    quality.contentChapters >= 3 &&
    quality.emptyChapters / quality.totalChapters <= 0.2);
}

function buildImportValidationReport(parts = {}) {
  const fileWarnings = extractionContradictsSpineWarnings(parts.content?.quality)
    ? (parts.file?.warnings || []).filter(warning => !SPINE_GRANULARITY_WARNING.test(warning))
    : (parts.file?.warnings || []);
  const warnings = [
    ...fileWarnings,
    ...(parts.content?.warnings || []),
    ...(parts.metadata?.warnings || [])
  ];
  const errors = [
    ...(parts.file?.errors || []),
    ...(parts.content?.errors || [])
  ];
  const diagnostics = [
    ...(parts.content?.diagnostics || []),
    ...(parts.metadata?.diagnostics || [])
  ];

  return {
    valid: errors.length === 0,
    needsReview: Boolean(parts.needsReview || parts.metadata?.needsReview),
    errors,
    warnings: [...new Set(warnings)],
    diagnostics: [...new Map(diagnostics.map(item => [item.code, item])).values()],
    file: parts.file || undefined,
    content: parts.content || undefined,
    metadata: parts.metadata || undefined,
    source: parts.source || undefined
  };
}

// The book record keeps a fingerprint of the extraction, not the extraction.
// Full chapter text, source pages and PDF layout made each record megabytes
// (32 of 39 MB of production books.json), and every library read, write,
// backup and restart paid for it. Chapter text lives in the book artifact.
const CHAPTER_FINGERPRINT_FIELDS = ['index', 'type', 'rawType', 'title', 'rawTitle', 'sourceHref', 'sourceSpineId'];

function chapterTextSha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function chapterFingerprint(chapter) {
  if (!chapter || typeof chapter !== 'object') return chapter;
  const fingerprint = {};
  for (const field of CHAPTER_FINGERPRINT_FIELDS) {
    if (chapter[field] !== undefined) fingerprint[field] = chapter[field];
  }
  if (typeof chapter.text === 'string') {
    fingerprint.textSha256 = chapterTextSha256(chapter.text);
    fingerprint.textLength = chapter.text.length;
  } else if (typeof chapter.textSha256 === 'string') {
    fingerprint.textSha256 = chapter.textSha256;
    fingerprint.textLength = chapter.textLength;
  }
  return fingerprint;
}

/** Whether a stored chapter (full or fingerprinted) has exactly this text. */
function storedChapterTextMatches(stored, text) {
  if (typeof text !== 'string') return false;
  if (typeof stored?.text === 'string') return stored.text === text;
  return typeof stored?.textSha256 === 'string' && stored.textSha256 === chapterTextSha256(text);
}

/** Copy of a validation report safe to persist on a book record. */
function compactImportValidation(validation) {
  const result = validation?.content?.extractionResult;
  if (!result || typeof result !== 'object') return validation;
  if (!Array.isArray(result.chapters) && !result.sourceDocument) return validation;
  const { sourceDocument, chapters, ...rest } = result;
  return {
    ...validation,
    content: {
      ...validation.content,
      extractionResult: {
        ...rest,
        ...(Array.isArray(chapters) ? { chapters: chapters.map(chapterFingerprint) } : {})
      }
    }
  };
}

function isCompactImportValidation(validation) {
  const result = validation?.content?.extractionResult;
  return !result || (!result.sourceDocument &&
    (!Array.isArray(result.chapters) || result.chapters.every(chapter => typeof chapter?.text !== 'string')));
}

module.exports = {
  PDF_MIN_SCORE,
  PDF_REVIEW_SCORE,
  KINDLE_MIN_SCORE,
  KINDLE_REVIEW_SCORE,
  canonicalWorkKey,
  findDuplicateBook,
  assessExtractedContent,
  assessMetadataConfidence,
  buildImportValidationReport,
  compactImportValidation,
  isCompactImportValidation,
  storedChapterTextMatches
};
