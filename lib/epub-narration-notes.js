const { createHash } = require('node:crypto');
const { parseDocument, DomUtils } = require('htmlparser2');
const { stripHTML } = require('./chapters/text-sanitization');

const identity = text => createHash('sha256').update(text).digest('hex');

// Mark up a second copy only. Map its non-whitespace characters back to
// the ordinary extraction so markup never changes source text or boundaries.
function noteRanges(html, text) {
  if (!/noteref|footnote|<sup\b|#[^"'<>\s]*\d/i.test(html)) return [];
  const doc = parseDocument(html, { withStartIndices: true, withEndIndices: true });
  const elements = DomUtils.findAll(node => ['a', 'sup'].includes(node.name) || /\b(?:doc-)?footnote\b/i.test([node.attribs.class, node.attribs['epub:type'], node.attribs.role].join(' ')), doc.children);
  const pieces = [];
  let cursor = 0;
  for (const node of elements) {
    const { name, attribs, startIndex, endIndex } = node;
    if (startIndex < cursor || endIndex == null || !html.slice(startIndex, endIndex + 1).toLowerCase().endsWith('</' + name + '>')) continue;
    const types = [attribs['epub:type'], attribs.role].join(' ').split(/\s+/);
    const aside = types.some(t => ['footnote', 'doc-footnote'].includes(t)) ||
      (['p', 'div', 'aside'].includes(name) && /(?:^|\s)footnote(?:\s|$)/i.test(attribs.class || ''));
    if (!aside) {
      const label = DomUtils.textContent(node).trim();
      if (!/^(?:\[?\d{1,5}[a-z]?\]?|[*†‡]+)$/i.test(label)) continue;
      const explicit = types.some(t => ['noteref', 'doc-noteref'].includes(t));
      const target = /#[^#]*\d[a-z]?$/i.test(attribs.href || '');
      if (!explicit && !(target && (node.parent?.name === 'sup' || /^\[/.test(label) || node.children.some(child => child.name === 'sup')))) continue;
    }
    pieces.push(html.slice(cursor, startIndex), '\uE000', html.slice(startIndex, endIndex + 1), '\uE001');
    cursor = endIndex + 1;
  }
  if (!cursor) return [];
  const marked = stripHTML(pieces.join('') + html.slice(cursor));
  if (/[\uE000\uE001]/.test(text)) return [];
  const ranges = [];
  let pos = 0;
  let start = null;
  for (const char of marked) {
    if (/\s/.test(char)) continue;
    while (pos < text.length && /\s/.test(text[pos])) pos++;
    if (char === '\uE000') start = pos;
    else if (char === '\uE001') {
      if (start === null) return [];
      let end = pos;
      while (end > start && /\s/.test(text[end - 1])) end--;
      const referenced = /^\[?\d+[a-z]?\]?$/i.test(text.slice(start, end)) &&
        /\b(?:see|at|cf|note|page|section|para|paragraph|chapter|figure|table)\s+$/i.test(text.slice(Math.max(0, start - 32), start));
      if (end > start && !referenced) ranges.push({ start, end });
      start = null;
    } else {
      if (!text.startsWith(char, pos)) return [];
      pos += char.length;
    }
  }
  return text.slice(pos).trim() || start !== null ? [] : ranges;
}

function attachNoteRanges(chapter, items) {
  if (!chapter.text || !items.some(item => item?.noteRanges?.length)) return;
  const ranges = [];
  let offset = 0;
  for (const item of items) {
    if (!item) continue;
    let base = offset;
    if (!chapter.text.startsWith(item.text, offset)) {
      const start = item.text.indexOf(chapter.text);
      if (items.length !== 1 || start < 0 || item.text.lastIndexOf(chapter.text) !== start) return;
      base = -start;
    }
    for (const range of item.noteRanges || []) {
      const start = base + range.start;
      const end = base + range.end;
      if (start >= 0 && end <= chapter.text.length) ranges.push({ start, end });
    }
    offset += item.text.length + 2; // TOC range items join with a blank line.
  }
  if (ranges.length) chapter.narrationNotes = { hash: identity(chapter.text), ranges };
}

function noteEdits(chapter) {
  const notes = chapter?.narrationNotes;
  if (!Array.isArray(notes?.ranges) || notes.hash !== identity(chapter.text)) return [];
  const edits = [];
  for (const range of notes.ranges) {
    const { start, end } = range || {};
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < (edits.at(-1)?.end || 0) ||
        end <= start || end > chapter.text.length) return [];
    edits.push({ start, end, replacement: ' ' });
  }
  return edits;
}

module.exports = { noteRanges, attachNoteRanges, noteEdits };
