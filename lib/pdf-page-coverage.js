'use strict';

// Compact 1-based physical page numbers for both the OCR command and reports.
function pageRanges(numbers) {
  const ranges = [];
  for (const n of numbers) {
    const last = ranges.at(-1);
    if (last && last.end + 1 === n) last.end = n;
    else ranges.push({ start: n, end: n });
  }
  return ranges.map(({ start, end }) => start === end ? String(start) : start + '-' + end).join(',');
}

function damaged(text) {
  return (text.match(/\uFFFD/g) || []).length >= 3 ||
    (text.length >= 100 && (text.match(/[\p{L}\p{N}]/gu) || []).length < text.length * 0.3);
}

function pageCoverage(pages, pageCount) {
  const missing = [];
  const suspect = [];
  const sparse = [];
  let misaligned = pages.length !== pageCount;
  for (const [index, page] of pages.entries()) {
    if (page.pageNumber !== index + 1) misaligned = true;
    if (!page.text.trim()) missing.push(page.pageNumber);
    else if (damaged(page.text)) suspect.push(page.pageNumber);
    else if (page.suspect) sparse.push(page.pageNumber);
  }
  // A single illustration or an unprinted cover is weak evidence for
  // downloading another edition. A run of missing body pages is stronger.
  const first = pages.find(p => p.text.trim())?.pageNumber;
  const last = pages.findLast(p => p.text.trim())?.pageNumber;
  const bodyGap = missing.some((n, i) => n > first && n + 1 < last && missing[i + 1] === n + 1);
  const targets = [...missing, ...suspect, ...sparse].sort((a, b) => a - b);
  return {
    targets,
    summary: {
      pageCount, textPages: pages.length - missing.length, misaligned,
      empty: pageRanges(missing), damaged: pageRanges(suspect), sparse: pageRanges(sparse),
      likelyTextLoss: Boolean(misaligned || bodyGap || suspect.length || sparse.length),
      unresolved: pageRanges(targets), unresolvedCount: targets.length,
      complete: !misaligned && !targets.length
    }
  };
}

function usableReplacement(before, after) {
  const text = after?.text?.trim();
  if (!text || damaged(text) || !/\p{L}/u.test(text)) return false;
  // Avoid turning noise on maps or blank leaves into spoken words. Retain
  // short uncertain results for retry via the original, rather than guessing.
  if ((text.match(/\p{L}/gu) || []).length < 20) return false;
  if (!before.text.trim()) return true;
  if (damaged(before.text)) {
    return text.length >= before.text.length * 0.9 && !text.includes('\uFFFD');
  }
  // For a sparse layer, require the original fragment to survive the retry.
  return before.text.length < 80 && text.length >= Math.max(150, before.text.length * 4) &&
    text.toLowerCase().includes(before.text.trim().toLowerCase());
}

module.exports = { pageCoverage, pageRanges, usableReplacement };
