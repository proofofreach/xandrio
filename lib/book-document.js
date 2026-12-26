const fsPromises = require('fs').promises;
const fsSyncDefault = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { extractChapters: extractEpubChapters } = require('./chapter-extraction');
const {
  splitOversizedChapters,
  repairTextArtifacts,
  normalizeChapterType,
  normalizeChapterSequence,
  validateExtractedChapters
} = require('./chapter-utils');
const {
  extractPdfChapters,
  extractPdfMetadata
} = require('./pdf-extraction');
const {
  capBookMetadata,
  extractKindleChapters,
  extractKindleMetadata,
  extractKindleCover
} = require('./kindle-extraction');
const { getChapterText } = require('./chapter-extraction');
const { extractCover: extractEpubCover } = require('./cover-service');
const { assessExtractedContent } = require('./import-validation');
const { fromLegacyChapters, attachMutationActivations, normalizedNarrationText, PROCESSING_VERSION } = require('./extraction-result');
const { parseEpub } = require('./epub-parser');
const { buildChapterTransition } = require('./chapter-reprocess');
const { chapterStructureKey } = require('./chapter-structure');
const {
  SUBSTANTIAL_SECTION_CHARS,
  assessReadableContentLength
} = require('./content-length-policy');

const execFileAsync = promisify(execFile);
const DEFAULT_FORMATS = new Set(['epub', 'mobi', 'prc', 'azw', 'azw3', 'pdf']);
const KINDLE_FORMATS = new Set(['mobi', 'prc', 'azw', 'azw3']);

async function defaultExtractEpubMetadata(epubPath, log = console) {
  try {
    const epub = await parseEpub(epubPath);
    // The OPF is attacker-written and these strings are persisted to
    // books.json; cap them as Kindle metadata is capped.
    const metadata = capBookMetadata({
      title: epub.metadata.title,
      author: epub.metadata.creator,
      publisher: epub.metadata.publisher,
      date: epub.metadata.date,
      language: epub.metadata.language,
      description: epub.metadata.description
    });
    log.log('Extracted EPUB metadata:', metadata);
    return metadata;
  } catch (err) {
    log.error('Metadata extraction error:', err);
    return {};
  }
}

function createEpub(epubPath) {
  return parseEpub(epubPath);
}

function createBookDocument(options = {}) {
  const fileSystem = options.fs || fsPromises;
  const fsSync = options.fsSync || fsSyncDefault;
  const log = options.log || console;
  const formats = options.supportedFormats || DEFAULT_FORMATS;
  const chapterCacheVersion = options.chapterCacheVersion || 31;
  const maxChapterMemoryCacheEntries = options.maxChapterMemoryCacheEntries || 16;
  const maxExtractedChapterCacheEntries = options.maxExtractedChapterCacheEntries || 32;
  const largeBookWarningSize = options.largeBookWarningSize || 50 * 1024 * 1024;
  const getIdentity = options.getFileIdentity || (async filePath => {
    const stat = await fileSystem.stat(filePath);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  });
  const invalidateIdentity = options.invalidateFileIdentity || (() => {});
  const chapterExtractor = options.extractEpubChapters || extractEpubChapters;
  const pdfChapterExtractor = options.extractPdfChapters || extractPdfChapters;
  const kindleChapterExtractor = options.extractKindleChapters || extractKindleChapters;
  const epubMetadataExtractor = options.extractEpubMetadata || (source => defaultExtractEpubMetadata(source, log));
  const pdfMetadataExtractor = options.extractPdfMetadata || extractPdfMetadata;
  const kindleMetadataExtractor = options.extractKindleMetadata || extractKindleMetadata;
  const epubCoverExtractor = options.extractEpubCover || extractEpubCover;
  const kindleCoverExtractor = options.extractKindleCover || extractKindleCover;
  const splitChapters = options.splitOversizedChapters || splitOversizedChapters;
  const repairText = options.repairTextArtifacts || repairTextArtifacts;
  const normalizeType = options.normalizeChapterType || normalizeChapterType;
  const normalizeSequence = options.normalizeChapterSequence || normalizeChapterSequence;
  const validateChapters = options.validateExtractedChapters || validateExtractedChapters;
  const assessContent = options.assessExtractedContent || assessExtractedContent;
  const readChapterText = options.getEpubChapterText || getChapterText;
  const runCommand = options.execFileAsync || execFileAsync;
  const makeEpub = options.createEpub || createEpub;
  const getXBookStore = options.getXBookStore || (() => null);

  const extractedChapterCache = new Map();
  const extractedChapterInflight = new Map();
  const chapterMemoryCache = new Map();
  const chapterInflightReads = new Map();
  const chapterInflightGenerations = new Map();
  const repairedXBookChapters = new WeakMap();

  function xbookStore() {
    return getXBookStore() || null;
  }

  function isXBookPath(bookPath) {
    const store = xbookStore();
    return store?.isXBookPath?.(bookPath) || /\.xbook\.json$/i.test(bookPath || '');
  }

  function getFormatFromName(fileName) {
    const extension = path.extname(fileName || '').toLowerCase().replace(/^\./, '');
    return formats.has(extension) ? extension : '';
  }

  function getChapterCachePath(bookPath) {
    return bookPath.replace(/\.[^.]+$/i, '') + '.chapters.json';
  }

  function getRebuildArtifactPath(bookPath) {
    return isXBookPath(bookPath) ? bookPath : getChapterCachePath(bookPath);
  }

  async function canRebuildChapters(bookPath) {
    if (isXBookPath(bookPath)) return xbookStore()?.canRebuildXBookArtifact(bookPath) || false;
    if (getFormatFromName(bookPath) !== 'epub') return false;
    try {
      await Promise.all([fileSystem.access(bookPath), fileSystem.access(getChapterCachePath(bookPath))]);
      return true;
    } catch { return false; }
  }

  async function planChapterRebuild(bookPath, options = {}) {
    if (isXBookPath(bookPath)) return xbookStore().planXBookRebuild(bookPath, options);
    if (!await canRebuildChapters(bookPath)) {
      const error = new Error('The retained source and chapter cache are unavailable for rebuilding');
      error.code = 'XBOOK_REPROCESS_UNSUPPORTED';
      throw error;
    }
    // Read the persisted narration directly. A cache-version migration or
    // fresh extraction here would erase the evidence needed to remap readers.
    const artifact = JSON.parse(await fileSystem.readFile(getChapterCachePath(bookPath), 'utf8'));
    if (!Number.isInteger(artifact._cacheVersion) || !Array.isArray(artifact.chapters)) {
      return { safe: false, reason: 'invalid-chapter-cache' };
    }
    const chapters = await extractChapters(bookPath);
    const transition = buildChapterTransition(artifact.chapters, chapters);
    const previousStructureKey = chapterStructureKey(artifact.chapters);
    const nextStructureKey = chapterStructureKey(chapters);
    return {
      safe: transition.safe,
      changed: transition.safe && previousStructureKey !== nextStructureKey,
      artifact,
      candidate: { _cacheVersion: chapterCacheVersion, processingVersion: PROCESSING_VERSION, chapters },
      transition,
      previousStructureKey,
      nextStructureKey,
      canRebuild: true
    };
  }

  function invalidateChapterMemoryCache(cachePath) {
    chapterMemoryCache.delete(cachePath);
    invalidateIdentity(cachePath);
  }

  function rememberChapterMemory(cachePath, entry) {
    if (chapterMemoryCache.has(cachePath)) {
      chapterMemoryCache.delete(cachePath);
    } else if (chapterMemoryCache.size >= maxChapterMemoryCacheEntries) {
      const oldest = chapterMemoryCache.keys().next().value;
      if (oldest !== undefined) chapterMemoryCache.delete(oldest);
    }
    chapterMemoryCache.set(cachePath, entry);
  }

  async function writeChapterCache(cachePath, chapters) {
    const temporaryPath = path.join(
      path.dirname(cachePath),
      `.${path.basename(cachePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    );
    try {
      await fileSystem.writeFile(
        temporaryPath,
        JSON.stringify({ _cacheVersion: chapterCacheVersion, narrationNotesVersion: 1, chapters }),
        { flag: 'wx', mode: 0o600 }
      );
      await fileSystem.rename(temporaryPath, cachePath);
    } catch (err) {
      await fileSystem.unlink(temporaryPath).catch(() => {});
      throw err;
    }
  }

  function rememberExtractedChapters(cacheKey, entry) {
    if (extractedChapterCache.size >= maxExtractedChapterCacheEntries) {
      const firstKey = extractedChapterCache.keys().next().value;
      if (firstKey) extractedChapterCache.delete(firstKey);
    }
    extractedChapterCache.set(cacheKey, entry);
  }

  async function readXBookArtifact(bookPath) {
    const store = xbookStore();
    if (!store?.readXBookArtifact) throw new Error('XBook store is unavailable');
    return store.readXBookArtifact(bookPath);
  }

  function attachSourceDocument(chapters, sourceDocument) {
    if (!Array.isArray(chapters) || !sourceDocument) return chapters;
    Object.defineProperty(chapters, 'sourceDocument', {
      value: sourceDocument,
      enumerable: false,
      configurable: true
    });
    return chapters;
  }

  function conserveChapterText(chapters, transform) {
    // Structure changes may move boundaries, but may not rewrite narration.
    // Snapshot before invoking either transform, and give it chapter copies so
    // a failed in-place rewrite cannot poison an extractor or XBook read cache.
    const before = normalizedNarrationText(chapters);
    const input = chapters.map(chapter => chapter && typeof chapter === 'object' ? { ...chapter } : chapter);
    const transformed = transform(input);
    if (!Array.isArray(transformed) || normalizedNarrationText(transformed) !== before) {
      throw Object.assign(new Error('Chapter partitioning changed source text; chapters were not saved.'), {
        code: 'CHAPTER_PARTITION_TEXT_MISMATCH'
      });
    }
    return transformed;
  }

  function normalizeExtractedChapters(chapters, sourceDocument = chapters?.sourceDocument, sourceFormat = '', work = null) {
    const mutations = chapters?.mutationActivations || chapters?.extractionResult?.mutations || [];
    const normalized = conserveChapterText(chapters, input => normalizeSequence(splitChapters(input), { sourceFormat, work }));
    attachMutationActivations(normalized, mutations);
    return attachSourceDocument(normalized, sourceDocument);
  }

  async function extractChapters(bookPath) {
    if (isXBookPath(bookPath)) {
      const xbook = await readXBookArtifact(bookPath);
      return normalizeExtractedChapters(
        xbook.chapters,
        xbook.sourceDocument,
        xbook.sourceFormat,
        xbook.metadata
      );
    }

    const format = getFormatFromName(bookPath);
    const identity = await getIdentity(bookPath).catch(() => null);
    const cacheKey = identity ? `${bookPath}:${identity.mtimeMs}:${identity.size}` : null;
    if (cacheKey) {
      const cached = extractedChapterCache.get(cacheKey);
      if (cached) return cached.chapters;
      if (extractedChapterInflight.has(cacheKey)) return extractedChapterInflight.get(cacheKey);
    }

    const extraction = (async () => {
      let chapters;
      if (format === 'epub') {
        chapters = await chapterExtractor(bookPath);
      } else if (format === 'pdf') {
        chapters = await pdfChapterExtractor(bookPath);
      } else if (KINDLE_FORMATS.has(format)) {
        chapters = await kindleChapterExtractor(bookPath, format);
      } else {
        throw new Error(`Unsupported book format: ${format || 'unknown'}`);
      }

      chapters = normalizeExtractedChapters(chapters, undefined, format);
      if (cacheKey) rememberExtractedChapters(cacheKey, { chapters });
      return chapters;
    })();

    if (!cacheKey) return extraction;
    extractedChapterInflight.set(cacheKey, extraction);
    try {
      return await extraction;
    } finally {
      extractedChapterInflight.delete(cacheKey);
    }
  }

  // Seeds the extraction cache with chapters another document service already
  // extracted from this exact file. Callers must only pass chapters produced
  // by an extractor identical to this service's for the file's format.
  async function primeExtractedChapters(bookPath, chapters) {
    if (!Array.isArray(chapters) || isXBookPath(bookPath)) return false;
    const identity = await getIdentity(bookPath).catch(() => null);
    if (!identity) return false;
    rememberExtractedChapters(`${bookPath}:${identity.mtimeMs}:${identity.size}`, { chapters });
    return true;
  }

  async function extractResult(bookPath) {
    const chapters = await extractChapters(bookPath);
    if (chapters?.extractionResult) return chapters.extractionResult;
    if (isXBookPath(bookPath)) {
      const xbook = await readXBookArtifact(bookPath);
      return fromLegacyChapters(chapters, {
        sourceFormat: xbook.sourceFormat || 'xbook',
        sourceDocument: xbook.sourceDocument,
        processingVersion: Number.isInteger(xbook.processingVersion) ? xbook.processingVersion : 0
      });
    }
    return fromLegacyChapters(chapters, {
      sourceFormat: getFormatFromName(bookPath),
      sourceDocument: chapters?.sourceDocument
    });
  }

  // Library resume labels need structure, never a fresh extraction or a
  // cache migration. Missing/stale legacy caches remain unknown until opened.
  async function getCachedChapterStructure(bookPath) {
    let chapters;
    if (isXBookPath(bookPath)) {
      chapters = await getChaptersCached(bookPath); // XBooks are retained artifacts; this branch is read-only.
    } else {
      const cachePath = getChapterCachePath(bookPath);
      const [bookIdentity, cacheIdentity] = await Promise.all([getIdentity(bookPath), getIdentity(cachePath)]);
      if (cacheIdentity.mtimeMs <= bookIdentity.mtimeMs) return null;
      const data = JSON.parse(await fileSystem.readFile(cachePath, 'utf8'));
      if (data._cacheVersion !== chapterCacheVersion || !Array.isArray(data.chapters)) return null;
      chapters = data.chapters;
    }
    if (!Array.isArray(chapters) || !chapters.length) return null;
    return {
      structureKey: chapterStructureKey(chapters),
      chapters: chapters.map(chapter => ({
        title: chapter?.title || '', type: chapter?.type || '', empty: Boolean(chapter?.empty),
        fromToc: chapter?.fromToc, titleSource: chapter?.titleSource, tocTitleSource: chapter?.tocTitleSource
      }))
    };
  }

  async function getChaptersCached(bookPath) {
    if (isXBookPath(bookPath)) {
      const xbook = await readXBookArtifact(bookPath);
      let repaired = repairedXBookChapters.get(xbook.chapters);
      if (!repaired) {
        const repairedInput = xbook.chapters.map(chapter => {
          const repairedChapter = chapter && typeof chapter.text === 'string'
            ? { ...chapter, text: repairText(chapter.text) }
            : chapter;
          return normalizeType(repairedChapter);
        });
        repaired = conserveChapterText(repairedInput, input => normalizeSequence(splitChapters(input), {
          sourceFormat: xbook.sourceFormat, work: xbook.metadata
        }));
        attachSourceDocument(repaired, xbook.sourceDocument);
        repairedXBookChapters.set(xbook.chapters, repaired);
      }
      return repaired;
    }

    const cachePath = getChapterCachePath(bookPath);
    try {
      const [bookIdentity, cacheIdentity] = await Promise.all([
        getIdentity(bookPath),
        getIdentity(cachePath).catch(() => null)
      ]);
      if (cacheIdentity && cacheIdentity.mtimeMs > bookIdentity.mtimeMs) {
        const memoryEntry = chapterMemoryCache.get(cachePath);
        if (
          memoryEntry &&
          memoryEntry.version === chapterCacheVersion &&
          memoryEntry.sourceMtimeMs === bookIdentity.mtimeMs &&
          memoryEntry.cacheMtimeMs === cacheIdentity.mtimeMs
        ) {
          rememberChapterMemory(cachePath, memoryEntry);
          return memoryEntry.chapters;
        }

        const inflightKey = `chapter-cache:${cachePath}:${bookIdentity.mtimeMs}:${cacheIdentity.mtimeMs}`;
        if (chapterInflightReads.has(inflightKey)) return chapterInflightReads.get(inflightKey);

        const readPromise = (async () => {
          const data = JSON.parse(await fileSystem.readFile(cachePath, 'utf-8'));
          // v30 -> v31 only corrects standalone license metadata. Preserve
          // cached narration/indices so new source-layout rules cannot recut
          // existing playback. Fresh imports use the current extractor.
          if (chapterCacheVersion === 31 && data._cacheVersion === 30 && Array.isArray(data.chapters)) {
            data.chapters = data.chapters.map(chapter => {
              const normalized = normalizeType(chapter);
              return normalized?.type === 'copyright' && chapter?.type !== 'copyright'
                ? { ...chapter, type: 'copyright' } : chapter;
            });
            await writeChapterCache(cachePath, data.chapters);
            data._cacheVersion = 31;
          }
          if (data._cacheVersion === chapterCacheVersion) {
            // Older classifiers mistook chapter return links for TOC headings.
            // Source HTML must confirm an actual return link. Restore only
            // metadata; retain every cached narration range and audio index.
            let repaired = false;
            const needsContentsRepair = chapter => chapter.title === 'Contents' && chapter.rawTitle &&
              !/^(?:table\s+of\s+)?contents$/i.test(String(chapter.rawTitle).trim());
            // Backfill only metadata for exact text matches. An older book
            // can have different boundaries, which must remain untouched.
            const backfillNotes = data.narrationNotesVersion !== 1 && getFormatFromName(bookPath) === 'epub';
            const fresh = backfillNotes || data.chapters.some(needsContentsRepair)
              ? await extractChapters(bookPath).catch(() => null) : [];
            if (!fresh) return data.chapters;
            if (backfillNotes) {
              const byText = new Map();
              for (const chapter of fresh) {
                byText.set(chapter.text, byText.has(chapter.text) ? null : chapter.narrationNotes);
              }
              for (const chapter of data.chapters) {
                const notes = byText.get(chapter.text);
                if (notes) chapter.narrationNotes = notes;
              }
              repaired = true;
            }
            data.chapters = data.chapters.map(chapter => {
              if (!needsContentsRepair(chapter)) return chapter;
              const source = fresh.find(candidate => candidate.index === chapter.index &&
                candidate.originalIndex === chapter.originalIndex && candidate.title === chapter.rawTitle &&
                candidate.contentsBacklink === true &&
                normalizedNarrationText([candidate]) === normalizedNarrationText([chapter]));
              if (!source) return chapter;
              const normalized = normalizeType({ ...chapter, contentsBacklink: true });
              if (normalized.title === chapter.title && normalized.type === chapter.type) return chapter;
              repaired = true;
              return normalized;
            });
            if (repaired) await writeChapterCache(cachePath, data.chapters).catch(() => {});
            rememberChapterMemory(cachePath, {
              version: chapterCacheVersion,
              sourceMtimeMs: bookIdentity.mtimeMs,
              cacheMtimeMs: cacheIdentity.mtimeMs,
              chapters: data.chapters
            });
            return data.chapters;
          }
          return null;
        })();
        chapterInflightReads.set(inflightKey, readPromise);
        try {
          const chapters = await readPromise;
          if (chapters) return chapters;
        } finally {
          chapterInflightReads.delete(inflightKey);
        }
      }
    } catch {
      // A cache failure never blocks reading the source document.
    }

    if (chapterInflightGenerations.has(cachePath)) {
      return chapterInflightGenerations.get(cachePath);
    }

    const generation = (async () => {
      const chapters = await extractChapters(bookPath);
      try {
        await writeChapterCache(cachePath, chapters);
        invalidateIdentity(cachePath);
        const [bookIdentity, cacheIdentity] = await Promise.all([
          getIdentity(bookPath),
          getIdentity(cachePath)
        ]);
        rememberChapterMemory(cachePath, {
          version: chapterCacheVersion,
          sourceMtimeMs: bookIdentity.mtimeMs,
          cacheMtimeMs: cacheIdentity.mtimeMs,
          chapters
        });
      } catch (err) {
        log.error('Failed to write chapter cache:', err.message);
      }
      return chapters;
    })();
    chapterInflightGenerations.set(cachePath, generation);
    try {
      return await generation;
    } finally {
      chapterInflightGenerations.delete(cachePath);
    }
  }

  function invalidateChapterCache(bookPath) {
    const cachePath = getChapterCachePath(bookPath);
    chapterMemoryCache.delete(cachePath);
    invalidateIdentity(cachePath);
    fileSystem.unlink(cachePath).catch(() => {});
  }

  async function extractMetadata(bookPath) {
    if (isXBookPath(bookPath)) {
      const xbook = await readXBookArtifact(bookPath);
      return xbook.metadata || {};
    }
    const format = getFormatFromName(bookPath);
    if (format === 'epub') return epubMetadataExtractor(bookPath);
    if (format === 'pdf') return pdfMetadataExtractor(bookPath);
    if (KINDLE_FORMATS.has(format)) return kindleMetadataExtractor(bookPath, format);
    return {};
  }

  async function extractCover(bookPath, outputPath) {
    if (isXBookPath(bookPath)) return Boolean((await readXBookArtifact(bookPath)).embeddedCover);
    const format = getFormatFromName(bookPath);
    if (format === 'epub') return epubCoverExtractor(bookPath, outputPath);
    if (KINDLE_FORMATS.has(format)) return kindleCoverExtractor(bookPath, format, outputPath);
    return false;
  }

  async function analyzeEpubChapterContent(epubPath, flow, epub) {
    const minContentRatioForAudiobook = 0.6;
    let totalTextLength = 0;
    let chaptersWithContent = 0;
    let emptyChapters = 0;
    let consecutiveEmpty = 0;
    let maxConsecutiveEmpty = 0;
    const chaptersToCheck = Math.min(flow.length, 50);

    for (let index = 0; index < chaptersToCheck; index++) {
      try {
        const text = await readChapterText(epub, flow[index].id);
        totalTextLength += text.length;
        if (text.length >= SUBSTANTIAL_SECTION_CHARS) {
          chaptersWithContent++;
          consecutiveEmpty = 0;
        } else {
          emptyChapters++;
          consecutiveEmpty++;
          maxConsecutiveEmpty = Math.max(maxConsecutiveEmpty, consecutiveEmpty);
        }
      } catch {
        emptyChapters++;
        consecutiveEmpty++;
        maxConsecutiveEmpty = Math.max(maxConsecutiveEmpty, consecutiveEmpty);
      }
    }

    const contentRatio = chaptersWithContent / chaptersToCheck;
    const result = {
      isAudiobookSuitable: true,
      warnings: [],
      error: null,
      stats: {
        totalChapters: flow.length,
        chaptersChecked: chaptersToCheck,
        chaptersWithContent,
        emptyChapters,
        contentRatio: Math.floor(contentRatio * 100),
        totalTextLength,
        avgChapterLength: Math.floor(totalTextLength / chaptersToCheck),
        maxConsecutiveEmpty
      }
    };

    log.log(`Content analysis: ${chaptersWithContent}/${chaptersToCheck} substantial chapters`);
    log.log(`Empty/short chapters: ${emptyChapters}, Max consecutive: ${maxConsecutiveEmpty}`);
    log.log(`Total text: ${totalTextLength} chars, Average: ${Math.floor(totalTextLength / chaptersToCheck)} chars/chapter`);

    const lengthAssessment = assessReadableContentLength({
      totalChars: totalTextLength,
      substantialSections: chaptersWithContent
    });
    if (!lengthAssessment.valid) {
      result.isAudiobookSuitable = false;
      result.error = `${lengthAssessment.error}. This file appears corrupted or is not a complete book.`;
      return result;
    }
    if (lengthAssessment.warning) result.warnings.push(lengthAssessment.warning);
    if (contentRatio < minContentRatioForAudiobook) {
      result.warnings.push(`${Math.floor(contentRatio * 100)}% of chapters are empty or very short. Consider finding a better formatted edition.`);
    }
    if (maxConsecutiveEmpty >= 3) {
      result.warnings.push(`Found ${maxConsecutiveEmpty} consecutive empty/short chapters. Audio playback may have noticeable gaps.`);
    }
    if (contentRatio < 0.7) {
      result.warnings.push(`${Math.floor((1 - contentRatio) * 100)}% of chapters are empty or very short. Consider finding a better formatted edition.`);
    }
    return result;
  }

  async function validateEpub(epubPath) {
    const validationResult = { valid: false, errors: [], warnings: [] };
    try {
      let stats;
      try {
        stats = await fileSystem.stat(epubPath);
      } catch {
        validationResult.errors.push('File does not exist');
        return validationResult;
      }
      if (stats.size < 50 * 1024) {
        validationResult.warnings.push(`File is small (${stats.size} bytes) - may be incomplete`);
      }
      try {
        await runCommand('unzip', ['-t', epubPath], { maxBuffer: 128 * 1024 * 1024 });
      } catch {
        validationResult.errors.push('Invalid ZIP structure - file is corrupted');
        return validationResult;
      }
      const epub = await makeEpub(epubPath);
      const epubData = { metadata: epub.metadata, toc: epub.toc, flow: epub.flow };
      if (!epubData.metadata || !epubData.metadata.title) validationResult.warnings.push('No title in metadata');
      if (!epubData.flow || epubData.flow.length === 0) {
        validationResult.errors.push('No readable content - book is empty');
        return validationResult;
      }
      if (!epubData.toc || epubData.toc.length === 0) {
        const chapters = await extractChapters(epubPath);
        const contentValidation = assessContent(chapters, { format: 'epub', tocCount: 0 });
        if (!contentValidation.valid) {
          validationResult.errors.push(...contentValidation.errors);
          validationResult.warnings.push(...contentValidation.warnings);
          validationResult.content = contentValidation;
          return validationResult;
        }
        validationResult.warnings.push('Missing EPUB table of contents; using spine-based chapter extraction.');
        validationResult.warnings.push(...contentValidation.warnings);
        validationResult.content = contentValidation;
        validationResult.valid = true;
        return validationResult;
      }
      log.log('Analyzing content depth for audiobook playback...');
      const chapterAnalysis = await analyzeEpubChapterContent(epubPath, epubData.flow, epub);
      if (!chapterAnalysis.isAudiobookSuitable) {
        validationResult.errors.push(chapterAnalysis.error);
        if (chapterAnalysis.warnings) validationResult.warnings.push(...chapterAnalysis.warnings);
        return validationResult;
      }
      if (chapterAnalysis.warnings?.length) validationResult.warnings.push(...chapterAnalysis.warnings);
      validationResult.valid = true;
      return validationResult;
    } catch (err) {
      validationResult.errors.push(`Validation error: ${err.message}`);
      return validationResult;
    }
  }

  async function validateBook(bookPath) {
    if (isXBookPath(bookPath)) {
      const validationResult = { valid: false, errors: [], warnings: [] };
      try {
        const xbook = await readXBookArtifact(bookPath);
        const contentValidation = assessContent(conserveChapterText(xbook.chapters, splitChapters), {
          format: xbook.sourceFormat || 'xbook'
        });
        validationResult.errors.push(...contentValidation.errors);
        validationResult.warnings.push(...contentValidation.warnings);
        validationResult.content = contentValidation;
        if (!contentValidation.valid) return validationResult;
        validationResult.valid = true;
        return validationResult;
      } catch (err) {
        validationResult.errors.push(`Validation error: ${err.message}`);
        return validationResult;
      }
    }
    const format = getFormatFromName(bookPath);
    if (format === 'epub') return validateEpub(bookPath);
    const validationResult = { valid: false, errors: [], warnings: [] };
    try {
      if (!fsSync.existsSync(bookPath)) {
        validationResult.errors.push('File does not exist');
        return validationResult;
      }
      const stats = fsSync.statSync(bookPath);
      if (stats.size > largeBookWarningSize) {
        validationResult.warnings.push(`Large ${format.toUpperCase()} file (${Math.round(stats.size / 1024 / 1024)}MB); extraction may be slower`);
      }
      const chapters = await extractChapters(bookPath);
      return validateChapters(chapters, {
        format,
        fileSize: stats.size,
        largeBookWarningSize
      });
    } catch (err) {
      validationResult.errors.push(`Validation error: ${err.message}`);
      return validationResult;
    }
  }

  return {
    getFormatFromName,
    getChapterCachePath,
    getRebuildArtifactPath,
    canRebuildChapters,
    planChapterRebuild,
    invalidateChapterMemoryCache,
    isXBookPath,
    extractResult,
    extractChapters,
    primeExtractedChapters,
    getChaptersCached,
    getCachedChapterStructure,
    invalidateChapterCache,
    extractMetadata,
    extractCover,
    validateExtractedChapters: validateChapters,
    validateBook,
    validateEpub
  };
}

module.exports = { createBookDocument };
