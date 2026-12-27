#!/usr/bin/env node
// Run with the project's Playwright Chromium. Device launchers apply their own masks.
import { readFileSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const asset = name => new URL('../public/' + name, import.meta.url);
const mark = readFileSync(asset('icon-xandrio-ankh.svg'), 'utf8');
// The smallest tab icon needs an open loop and a two-pixel stem on the pixel grid.
const small = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="#DDA734">
  <path fill-rule="evenodd" d="M8 1C5.84 1 4.5 2.45 4.5 4.22C4.5 5.33 5.07 6.25 5.84 7H5A1 1 0 0 0 5 9H7V14A1 1 0 0 0 9 14V9H11A1 1 0 0 0 11 7H10.16C10.93 6.25 11.5 5.33 11.5 4.22C11.5 2.45 10.16 1 8 1ZM8 6.81C7.11 5.98 6.31 5.06 6.31 4.22C6.31 3.25 6.98 2.62 8 2.62C9.02 2.62 9.69 3.25 9.69 4.22C9.69 5.06 8.89 5.98 8 6.81Z"/>
</svg>`;

// ICO directory followed by one PNG per size, so the browser can select the
// plain Ankh at 16 px without downsampling the six bars from a larger icon.
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  for (const [index, png] of images.entries()) {
    const entry = 6 + index * 16;
    header[entry] = png.readUInt32BE(16);     // IHDR width
    header[entry + 1] = png.readUInt32BE(20); // IHDR height
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  }
  return Buffer.concat([header, ...images]);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ colorScheme: 'dark', offline: true });
  async function render(size, scale, transparent = false) {
    const url = await page.evaluate(async ({ svg, size, scale, transparent }) => {
      const image = new Image();
      image.src = 'data:image/svg+xml,' + encodeURIComponent(svg);
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d');
      if (!transparent) {
        ctx.fillStyle = '#0B0B0D';
        ctx.fillRect(0, 0, size, size);
      }
      const inset = size * (1 - scale) / 2;
      ctx.drawImage(image, inset, inset, size * scale, size * scale);
      return canvas.toDataURL();
    }, { svg: size === 16 ? small : mark, size, scale, transparent });
    return Buffer.from(url.split(',')[1], 'base64');
  }

  writeFileSync(asset('icon.png'), await render(1024, 0.75));
  writeFileSync(asset('apple-touch-icon.png'), await render(180, 0.75));
  for (const size of [192, 512]) {
    writeFileSync(asset(`icon-${size}.png`), await render(size, 0.75));
    writeFileSync(asset(`icon-maskable-${size}.png`), await render(size, 0.7));
  }
  writeFileSync(asset('icon-xandrio-ankh.png'), await render(192, 0.9, true));
  writeFileSync(asset('favicon.ico'), ico([await render(16, 1), await render(32, 30 / 32), await render(48, 44 / 48)]));
} finally {
  await browser.close();
}
