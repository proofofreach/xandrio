'use strict';

// Physical reading order is only inferred on pages with a sustained gutter.
// Keep the source order when the page looks like a table or has spanning text
// between columns. Each line must appear exactly once in the result.
function orderColumns(lines, width) {
  if (!width || lines.length < 12 || lines.length > 600) return null;
  const middle = width / 2;
  const left = lines.filter(l => l.xMax <= middle);
  const right = lines.filter(l => l.xMin >= middle);
  if (left.length < 6 || right.length < 6 || left.length + right.length < lines.length * 0.85) return null;
  const prose = l => l.text.length >= 24 && (l.text.match(/\p{L}{2,}/gu) || []).length >= 4;
  if ([left, right].some(col => col.filter(prose).length < col.length * 0.7)) return null;
  if (Math.min(...right.map(l => l.xMin)) - Math.max(...left.map(l => l.xMax)) < width * 0.03) return null;
  const byHeight = (a, b) => a.yMin - b.yMin || a.xMin - b.xMin;
  left.sort(byHeight);
  right.sort(byHeight);
  const top = Math.min(left[0].yMin, right[0].yMin);
  const bottom = Math.max(left.at(-1).yMax, right.at(-1).yMax);
  const overlap = Math.min(left.at(-1).yMax, right.at(-1).yMax) - Math.max(left[0].yMin, right[0].yMin);
  if (!(overlap > (bottom - top) * 0.6)) return null;
  const spanning = lines.filter(l => l.xMin < middle && l.xMax > middle);
  const ordered = [...spanning.filter(l => l.yMax <= top), ...left, ...right, ...spanning.filter(l => l.yMin >= bottom)];
  if (ordered.length !== lines.length || new Set(ordered).size !== lines.length) return null;
  return ordered;
}

// A reference marker alone is not enough. Require a separate, smaller block
// below the body. Keep the note in the artifact and give it its own section.
function splitNotes(lines, height) {
  if (!height || lines.length < 8 || lines.length > 600) return null;
  const sizes = lines.map(l => l.height).sort((a, b) => a - b);
  const typical = sizes[Math.floor(sizes.length / 2)];
  if (!(typical > 0)) return null;
  const first = lines.find(l => l.yMin >= height * 0.75 && l.height < typical * 0.85 &&
    /^(?:\d{1,3}[.)]?|[*†‡])\s+\p{L}/u.test(l.text));
  if (!first) return null;
  const notes = lines.filter(l => l.yMin >= first.yMin);
  const main = lines.filter(l => l.yMin < first.yMin);
  if (notes.length > 12 || !main.length || notes.some(l => l.height >= typical * 0.85) ||
      main.some(l => first.yMin - l.yMax < typical) || notes.length + main.length !== lines.length) return null;
  return { main, notes };
}

function recoverPageLayout(page) {
  if (!page?.lines?.length) return null;
  const split = splitNotes(page.lines, page.height);
  const main = split?.main || page.lines;
  const columns = orderColumns(main, page.width);
  if (!split && !columns) return null;
  return {
    ...page,
    lines: columns || main,
    text: (columns || main).map(l => l.text).join('\n'),
    columns: columns ? 2 : undefined,
    notes: split?.notes.map(l => l.text).join('\n')
  };
}

// Layout may change whitespace and line-wrap punctuation. Require all
// letters and numbers, with multiplicity, across the body and detached notes.
function samePageContent(before, after) {
  const counts = new Map();
  function add(text, delta) {
    for (const ch of text.normalize('NFKC')) {
      if (/[\p{L}\p{N}]/u.test(ch)) counts.set(ch, (counts.get(ch) || 0) + delta);
    }
  }
  add(before.text, 1);
  add(after.text, -1);
  if (after.notes) add(after.notes, -1);
  return [...counts.values()].every(n => n === 0);
}

module.exports = { recoverPageLayout, samePageContent };
