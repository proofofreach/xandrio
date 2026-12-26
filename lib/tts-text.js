const { removeNarrationNotes } = require('./narration-notes');
// Kokoro's English grapheme-to-phoneme layer treats many unknown ALL-CAPS
// lexical words as initialisms ("JOYCE" becomes J-O-Y-C-E). Converted ebooks
// commonly use casing instead of semantic markup for headings and emphasis, so
// repair lexical tokens at the shared narration boundary. Known acronyms
// receive the casing that makes Kokoro pronounce them as words; known
// initialisms stay uppercase. Unknown long tokens deliberately fall back to
// normal word casing, which is safer for names and emphasized prose.
const { LEGAL_INITIALISMS, normalizeLegalCitations } = require('./tts-legal-text');
const { normalizeLanguageCode } = require('./book-language');
const { romanToInteger } = require('./tts-number-words');
const { verbalize } = require('./narration-expressions');

const WORD_SPOKEN_ACRONYM_FORMS = new Map([
  ['AIDS', 'Aids'], ['AJAX', 'Ajax'], ['ANSI', 'Ansi'], ['APEC', 'Apec'],
  ['ASEAN', 'Asean'], ['ASCII', 'Ascii'], ['AWOL', 'Awol'], ['BASIC', 'Basic'],
  ['BIOS', 'BIOS'], ['CAPTCHA', 'Captcha'], ['CERN', 'Cern'], ['COBOL', 'Cobol'],
  ['COVID', 'Covid'], ['FEMA', 'Fema'], ['FIFA', 'Fifa'], ['FOIA', 'Foia'],
  ['FOMO', 'Fomo'], ['FORTRAN', 'Fortran'], ['GIF', 'Gif'], ['IMAX', 'IMAX'],
  ['JPEG', 'Jpeg'], ['JSON', 'Json'], ['LASER', 'Laser'], ['MIDI', 'Midi'],
  ['NAFTA', 'Nafta'], ['NASA', 'Nasa'], ['NATO', 'Nato'], ['NOAA', 'Noaa'],
  ['OPEC', 'Opec'], ['OSHA', 'Osha'], ['PETA', 'Peta'], ['RADAR', 'Radar'],
  ['SARS', 'Sars'], ['SCUBA', 'Scuba'], ['SNAFU', 'Snafu'], ['SQL', 'SQL'],
  ['SWAT', 'Swat'], ['UNESCO', 'Unesco'], ['UNICEF', 'Unicef'],
  ['UNIX', 'Unix'], ['WIFI', 'Wifi'], ['WYSIWYG', 'Wysiwyg'], ['YAML', 'Yaml'],
  ['YOLO', 'Yolo']
]);

const LETTER_SPELLED_INITIALISMS = new Set([
  'AI', 'EU', 'LA', 'UK', 'UN', 'TV', 'USA', 'WHO', 'IOS', 'MIT', 'MBA',
  'AARP', 'ACLU', 'ADHD', 'BDSM', 'CCTV', 'COPD', 'DHCP', 'ESPN', 'HDTV',
  'HDMI', 'HTML', 'HTTP', 'HTTPS', 'IEEE', 'ISBN', 'LGBT', 'LGBTQ',
  'LGBTQIA', 'NAACP', 'NCAA', 'NDAA', 'NSFW', 'OECD', 'PTSD', 'RSVP',
  'SMTP', 'UCLA', 'UNHCR', 'USDA', 'USPS', 'USSR', 'UUID', 'XHTML', 'YMCA',
  ...LEGAL_INITIALISMS
]);

function removeStandaloneOrnaments(text) {
  // EPUB scene breaks and footnote dividers often survive extraction as lines
  // such as "~•~", "* * *", "—", or "§". They carry layout meaning but no
  // spoken content. Restrict removal to whole lines containing only Unicode
  // punctuation/symbols so inline notation and prose remain untouched.
  return String(text || '').replace(
    /^[^\S\r\n]*[\p{P}\p{S}](?:[^\S\r\n]*[\p{P}\p{S}])*[^\S\r\n]*$/gmu,
    ''
  );
}

function removePrintedPageMarkers(text) {
  const lines = String(text || '').split(/\r?\n/);
  const remove = new Set();
  const bareMarkers = [];

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*page\s+\d{1,5}(?:\s+(?:of|\/)\s+\d{1,5})?\s*$/i.test(line) ||
        /^\s*[-–—]\s*\d{1,5}\s*[-–—]\s*$/.test(line)) {
      remove.add(index);
      continue;
    }

    const bare = line.match(/^\s*(\d{1,5})\s*$/);
    const value = bare ? Number(bare[1]) : 0;
    // Low standalone numbers are common list markers. Printed-page leakage
    // later in a chapter is much safer to identify, provided that at least
    // three markers form an exact sequence even when prose separates them.
    if (value >= 10) bareMarkers.push({ index, value });
  }

  for (let start = 0; start < bareMarkers.length;) {
    let end = start + 1;
    while (end < bareMarkers.length && bareMarkers[end].value === bareMarkers[end - 1].value + 1) {
      end++;
    }
    if (end - start >= 3) {
      for (let marker = start; marker < end; marker++) remove.add(bareMarkers[marker].index);
    }
    start = end;
  }

  return lines.filter((_line, index) => !remove.has(index)).join('\n');
}

// Two-letter dictionary entries include state codes and letter names.
// Limit those repairs to common prose. For three letters, CMU marks each
// pronounced vowel with a stress digit. Three or more syllables usually
// indicate spelling (F-B-I, C-P-U). Leave unknown abbreviations alone.
const SHORT_WORDS = new Set(
  'AH AM AN AS AT AW AX AY BE BY DO EH EX GO HA HE HI HO IF IN IS IT LO MA ME MY NO OF OH ON OR OW OX PA SO TO UH UM UP WE YA YE YO'.split(' ')
);
let dictionary;
function hasWordReading(word) {
  if (word.length === 2) return SHORT_WORDS.has(word);
  dictionary ||= require('cmu-pronouncing-dictionary').dictionary;
  const phones = dictionary[word.toLowerCase()];
  return phones && (word.length > 3 || !/\d.*\d.*\d/.test(phones));
}

function normalizeNarrationCasing(text) {
  return String(text || '').replace(
    /(?<![\p{L}\p{N}_])(\p{Lu}{2,}|I(?=['’](?:M|D|LL|VE)\b))(['’](?:S|M|D|LL|RE|VE|T))?(?![\p{L}\p{N}_])/gu,
    (match, word, suffix = '', offset, source) => {
      // A stressed syllable in a pronunciation override (ZAN-dree-oh)
      // is different from an all-caps compound (TWO-CIRCUIT).
      const end = offset + match.length;
      if ((source[offset - 1] === '-' && /[a-z]/.test(source[offset - 2] || '')) ||
          (source[end] === '-' && /[a-z]/.test(source[end + 1] || ''))) return match;

      // A few common words also have established abbreviation readings.
      if (word === 'AM' && /\d\s*$/.test(source.slice(Math.max(0, offset - 8), offset))) return match;
      if (word === 'IT' && /^\s+(?:support|department|team|services|systems|security)\b/i.test(source.slice(end, end + 22))) return match;
      if (word === 'US' && /\b(?:let|tell|give|help|show|with|for|from|of|to)\s+$/i.test(source.slice(Math.max(0, offset - 12), offset)) &&
          /^(?:[.,!?;:]|$)/.test(source.charAt(end))) return 'Us';
      if (word === 'WHO' && (suffix || /^\s+(?:am|is|are|was|were|did|do|does|can|will|would|has|had|I|we|you|they|he|she)\b/i.test(source.slice(end, end + 13)))) {
        return 'Who' + suffix.toLowerCase();
      }
      if (LETTER_SPELLED_INITIALISMS.has(word)) return match;
      const acronym = WORD_SPOKEN_ACRONYM_FORMS.get(word);
      if (!acronym && word !== 'I' && !suffix.endsWith('T')) {
        // Keep genuine numerals and unknown runs like IIII. DID and
        // CIVIL use Roman letters but are not canonical numerals.
        const roman = /^[IVXLCDM]+$/.test(word);
        if (roman && romanToInteger(word)) return match;
        if ((roman || word.length < 4) && !hasWordReading(word)) return match;
      }
      const spokenWord = acronym || (word.charAt(0) + word.slice(1).toLocaleLowerCase('en'));
      return spokenWord + suffix.toLowerCase();
    }
  );
}

function prepareTtsText(text, options = {}) {
  const language = normalizeLanguageCode(options.language || 'en');
  let prepared = removeStandaloneOrnaments(removePrintedPageMarkers(removeNarrationNotes(text)));
  if (language === 'en') {
    // Rejoin a broken decimal only when both a money symbol and a scale
    // anchor the expression. Ordinary sentence boundaries must survive.
    prepared = prepared.replace(/([$£€¥]\s*\d+)\.\s+(\d+)(?=\s+(?:thousand|million|billion|trillion)\b)/gi, '$1.$2');
    prepared = normalizeLegalCitations(prepared);
  }
  prepared = verbalize(prepared, { ...options, language });
  if (!options.preserveCasing && language === 'en') prepared = normalizeNarrationCasing(prepared);
  return prepared
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([,;:!?])(?=[A-Za-z])/g, '$1 ')
    .replace(/\.(?=[A-Z])/g, '. ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Shortest prepared text an engine is asked to synthesize unless its adapter
// declares another floor (engineTextLimits in tts-engine-adapters.js).
const DEFAULT_MINIMUM_TEXT_LENGTH = 20;

function isSpeakableText(text, { minimumLength = DEFAULT_MINIMUM_TEXT_LENGTH, prepared: ready, language } = {}) {
  const prepared = ready ? text : prepareTtsText(text, { language });
  if (prepared.length < minimumLength) return false;
  // Mandarin glosses surround individual characters with punctuation,
  // pronunciation guides and footnote numbers. Even a single Han word speaks.
  if (minimumLength === 1 && /\p{Script=Han}/u.test(prepared)) return true;
  const nonWhitespace = (prepared.match(/\S/g) || []).length;
  const lettersAndNumbers = (prepared.match(/[\p{L}\p{N}]/gu) || []).length;
  if (!nonWhitespace) return false;
  if (minimumLength < 20 && prepared.length < 20) return lettersAndNumbers > 0;
  return lettersAndNumbers / nonWhitespace >= 0.55;
}

// Import partitioning must retain authored words and abbreviations. Speech
// preparation can expand them later without changing persisted chapter text.
function splitSourceText(text, maxChars) {
  const prepared = String(text || '').trim();
  if (prepared.length <= maxChars) return prepared ? [prepared] : [];

  const chunks = [];
  let remaining = prepared;
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars + 1);
    const body = window.slice(0, maxChars);
    let cut = Math.max(
      body.lastIndexOf('。'), body.lastIndexOf('！'), body.lastIndexOf('？'),
      window.lastIndexOf('. '),
      window.lastIndexOf('? '),
      window.lastIndexOf('! '),
      window.lastIndexOf('; '),
      window.lastIndexOf(', ')
    );
    if (cut < Math.floor(maxChars * 0.5)) {
      cut = Math.max(window.lastIndexOf(' '), body.lastIndexOf('，'), body.lastIndexOf('；'), body.lastIndexOf('、'));
    }
    if (cut < Math.floor(maxChars * 0.5)) {
      cut = Math.max(0, maxChars - 1);
    }
    // A rare Han character may span two UTF-16 code units.
    if (cut > 0 && /[\uD800-\uDBFF]/.test(remaining[cut]) && /[\uDC00-\uDFFF]/.test(remaining[cut + 1])) cut--;
    chunks.push(remaining.slice(0, cut + 1).trim());
    remaining = remaining.slice(cut + 1).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks.filter(Boolean);
}

const NON_TERMINAL_ABBREVIATIONS = new Set([
  'dr.', 'mr.', 'mrs.', 'ms.', 'prof.', 'sr.', 'jr.', 'st.', 'mt.',
  'vs.', 'fig.', 'no.', 'vol.', 'ch.', 'pp.', 'rev.', 'hon.'
]);

function splitNarrationSentences(text, options = {}) {
  const value = (options.prepared ? text : prepareTtsText(text, options)).replace(/\n+/g, ' ').trim();
  if (!value) return [];

  const sentences = [];
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    if (!'.!?'.includes(value[i])) continue;

    const previous = value[i - 1] || '';
    const next = value[i + 1] || '';
    if (value[i] === '.' && /\d/.test(previous) && /\d/.test(next)) continue;

    const prefix = value.slice(start, i + 1);
    const token = (prefix.match(/(?:^|\s)([^\s]+)$/) || [])[1]?.toLowerCase() || '';
    if (value[i] === '.' && (NON_TERMINAL_ABBREVIATIONS.has(token) || /^[a-z]\.$/i.test(token))) {
      continue;
    }

    // Consume repeated punctuation and closing quotation/bracket characters.
    let end = i + 1;
    while (/[.!?]/.test(value[end] || '')) end++;
    while (/['"’”\)\]]/.test(value[end] || '')) end++;
    if (end < value.length && !/\s/.test(value[end])) continue;

    const sentence = value.slice(start, end).trim();
    if (sentence) sentences.push(sentence);
    while (/\s/.test(value[end] || '')) end++;
    start = end;
    i = end - 1;
  }

  const remainder = value.slice(start).trim();
  if (remainder) sentences.push(remainder);
  return sentences;
}

function isNarrationHeading(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 100 || /[.!?。！？]$/.test(value)) return false;
  const words = value.split(/\s+/);
  if (words.length > 12) return false;
  return /^(chapter|book|part|section|prologue|epilogue|introduction|preface|table[t]?|act)\b/i.test(value) ||
    (/[\p{L}]/u.test(value) && value === value.toUpperCase());
}

function isDialogueSentence(text) {
  const value = String(text || '').trim();
  return /^[“"‘']/.test(value) || /[“"][^”"]+[”"]/.test(value);
}

/**
 * Build an engine-neutral narration plan before voice-specific adaptation.
 * Structural blocks and sentence boundaries are retained so chunking never
 * has to rediscover them with an engine-specific regular expression.
 */
const FRAGMENT = Object.freeze({ prepared: true });

function splitBlocks(text) {
  return text.split(/\n\s*\n/).map(value => value.trim()).filter(Boolean);
}

function buildNarrationPieces(text, maxChars, options = {}) {
  // Keep authored casing for heading detection. Both views share the same
  // decisions. A sentence, chunk or engine must never reinterpret a span.
  const authored = prepareTtsText(text, { ...options, preserveCasing: true });
  const english = normalizeLanguageCode(options.language || 'en') === 'en';
  const prepared = english ? normalizeNarrationCasing(authored) : authored;
  if (!prepared) return { text: prepared, blocks: [], pieces: [] };
  const casingBlocks = splitBlocks(authored);
  const blocks = splitBlocks(prepared).map((value, index) => {
    const preparedHeading = isNarrationHeading(value);
    const kind = preparedHeading || isNarrationHeading(casingBlocks[index]) ? 'heading' : 'paragraph';
    return {
      index,
      kind,
      text: value,
      sentences: preparedHeading ? [value] : splitNarrationSentences(value, FRAGMENT)
    };
  });

  const pieces = [];
  for (const block of blocks) {
    const sentences = block.sentences.length ? block.sentences : [block.text];
    for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex++) {
      const parts = splitSourceText(sentences[sentenceIndex], maxChars);
      for (let partIndex = 0; partIndex < parts.length; partIndex++) {
        pieces.push({
          text: parts[partIndex],
          kind: block.kind === 'paragraph' && isDialogueSentence(sentences[sentenceIndex]) ? 'dialogue' : block.kind,
          blockIndex: block.index,
          sentenceIndex,
          paragraphFinal: sentenceIndex === sentences.length - 1 && partIndex === parts.length - 1,
          pauseIntent: block.kind === 'heading'
            ? 'heading'
            : (sentenceIndex === sentences.length - 1 && partIndex === parts.length - 1 ? 'paragraph' : 'sentence')
        });
      }
    }
  }

  // Symbol runs can outweigh the prose of a whole chapter. Skip the chapter
  // only when no piece of it is speakable; chunk coalescing removes the rest.
  const check = { prepared: true, minimumLength: options.minimumLength };
  if (!isSpeakableText(prepared, check) && !pieces.some(piece => isSpeakableText(piece.text, check))) {
    return { text: prepared, blocks: [], pieces: [] };
  }
  return { text: prepared, blocks, pieces };
}

function packNarrationPieces(pieces, maxChars) {
  const chunks = [];
  let current = null;
  for (const piece of pieces) {
    const sameBlock = current && current.lastBlockIndex === piece.blockIndex;
    const separator = !current ? '' : (sameBlock ? ' ' : '\n\n');
    if (current && current.text.length + separator.length + piece.text.length > maxChars) {
      chunks.push(current);
      current = null;
    }
    if (!current) {
      current = {
        text: piece.text,
        paragraphFinal: piece.paragraphFinal,
        segments: [piece],
        lastBlockIndex: piece.blockIndex
      };
    } else {
      current.text += separator + piece.text;
      current.paragraphFinal = piece.paragraphFinal;
      current.segments.push(piece);
      current.lastBlockIndex = piece.blockIndex;
    }
  }
  if (current) chunks.push(current);
  for (const chunk of chunks) delete chunk.lastBlockIndex;
  return chunks;
}

function planNarration(text, { maxChars = 4000, ...options } = {}) {
  const structure = buildNarrationPieces(text, maxChars, options);
  if (structure.pieces.length === 0) {
    return { text: structure.text, blocks: structure.blocks, chunks: [] };
  }

  return {
    text: structure.text,
    blocks: structure.blocks,
    chunks: packNarrationPieces(structure.pieces, maxChars)
  };
}

module.exports = {
  hasKnownAcronym: token => WORD_SPOKEN_ACRONYM_FORMS.has(token) || LETTER_SPELLED_INITIALISMS.has(token),
  DEFAULT_MINIMUM_TEXT_LENGTH,
  prepareTtsText,
  isSpeakableText,
  splitOversizedText: splitSourceText,
  splitSourceText,
  splitNarrationSentences,
  isNarrationHeading,
  isDialogueSentence,
  buildNarrationPieces,
  packNarrationPieces,
  planNarration
};
