'use strict';

function escapePdfText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function writePdfObject(objects, id, body) {
  objects[id] = `${id} 0 obj\n${body}\nendobj\n`;
}

function repeatedLines(line, count) {
  return Array.from({ length: count }, () => line);
}

function buildSimplePdf(pages, options = {}) {
  const objects = [];
  const pageRefs = [];
  writePdfObject(objects, 3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  pages.forEach((lines, index) => {
    const pageId = 4 + index * 2;
    const contentId = pageId + 1;
    pageRefs.push(`${pageId} 0 R`);
    const content = typeof lines === 'string' ? lines : [
      'BT',
      '/F1 11 Tf',
      '72 760 Td',
      '15 TL',
      ...lines.map(line => `(${escapePdfText(line)}) Tj T*`),
      'ET'
    ].join('\n');
    writePdfObject(objects, pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
    writePdfObject(objects, contentId, `<< /Length ${Buffer.byteLength(content, 'utf8')} >>\nstream\n${content}\nendstream`);
  });

  writePdfObject(objects, 2, `<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pageRefs.length} >>`);
  const outlines = Array.isArray(options.outline) ? options.outline : [];
  if (outlines.length > 0) {
    const outlineRootId = 4 + pages.length * 2;
    const itemIds = outlines.map((_, index) => outlineRootId + 1 + index);
    writePdfObject(
      objects,
      outlineRootId,
      `<< /Type /Outlines /First ${itemIds[0]} 0 R /Last ${itemIds[itemIds.length - 1]} 0 R /Count ${itemIds.length} >>`
    );
    outlines.forEach((item, index) => {
      const pageIndex = Math.max(0, Math.min(pages.length - 1, Number(item.pageNumber || 1) - 1));
      const pageId = 4 + pageIndex * 2;
      const links = [
        index > 0 ? `/Prev ${itemIds[index - 1]} 0 R` : '',
        index + 1 < itemIds.length ? `/Next ${itemIds[index + 1]} 0 R` : ''
      ].filter(Boolean).join(' ');
      writePdfObject(
        objects,
        itemIds[index],
        `<< /Title (${escapePdfText(item.title)}) /Parent ${outlineRootId} 0 R ${links} /Dest [${pageId} 0 R /Fit] >>`
      );
    });
    writePdfObject(objects, 1, `<< /Type /Catalog /Pages 2 0 R /Outlines ${outlineRootId} 0 R >>`);
  } else {
    writePdfObject(objects, 1, '<< /Type /Catalog /Pages 2 0 R >>');
  }

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(pdf, 'utf8');
    pdf += objects[id];
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length}\n`;
  pdf += '0000000000 65535 f \n';
  for (let id = 1; id < objects.length; id++) {
    pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return pdf;
}

module.exports = { buildSimplePdf, repeatedLines };
