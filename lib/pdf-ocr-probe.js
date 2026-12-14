'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);

// A scan may also contain blank leaves, maps and plates. For small gaps
// avoid a costly whole-file OCRmyPDF rewrite unless a low-resolution render
// contains prose. Uncertain leaves remain in coverage and retain the PDF.
// Long gaps go directly to the bounded OCR pass rather than doing OCR twice.
async function probeSparsePages(file, pages, targets, language, timeoutMs) {
  const deadline = Date.now() + Math.min(20000, timeoutMs / 4);
  const needed = new Set(targets);
  const isolated = [];
  for (let i = 0; i < targets.length;) {
    const first = i++;
    while (i < targets.length && targets[i] === targets[i - 1] + 1) i++;
    if (i - first <= 12) isolated.push(...targets.slice(first, i));
  }
  const sparse = pages.filter(p => !needed.has(p.pageNumber) && p.text.trim().length < 80);
  const candidates = new Set([...isolated, ...sparse.map(p => p.pageNumber)]);
  let budget = 20;
  for (const n of candidates) {
    if (budget-- <= 0 || Date.now() >= deadline) break;
    try {
      const options = () => ({
        timeout: Math.max(1, Math.min(4000, deadline - Date.now())),
        maxBuffer: 2 * 1024 * 1024, killSignal: 'SIGKILL'
      });
      const { stdout } = await run('pdftoppm', ['-f', String(n), '-l', String(n),
        '-scale-to', '1300', '-gray', file], { ...options(), encoding: 'buffer' });
      const tsv = await new Promise((resolve, reject) => {
        const child = execFile('tesseract', ['stdin', 'stdout', '-l', language, 'tsv'],
          options(), (err, data) => err ? reject(err) : resolve(data));
        child.stdin.on('error', reject);
        child.stdin.end(stdout);
      });
      const words = tsv.split('\n').filter(row => {
        const fields = row.split('\t');
        return fields[0] === '5' && Number(fields[10]) >= 75 && /\p{L}{2}/u.test(fields[11] || '');
      });
      if (words.length < 10 && !pages[n - 1].text.trim()) needed.delete(n);
      if (words.length >= 30) needed.add(n);
    } catch (err) {
      // Missing preview tools must not disable an installed OCR engine.
      if (err.code === 'ENOENT') break;
    }
  }
  return [...needed].sort((a, b) => a - b);
}

module.exports = { probeSparsePages };
