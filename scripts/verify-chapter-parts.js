// Exercise the shipped chapter sheet without a library, server or audio engine.
const { parseDocument, DomUtils } = require('htmlparser2');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');

async function verify() {
  const browser = await (process.env.WEBKIT ? webkit : chromium).launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(2500);
    await page.route('**/*', route => {
      const name = new URL(route.request().url()).pathname;
      if (name === '/') {
        const doc = parseDocument(fs.readFileSync('public/index.html', 'utf8'));
        for (const script of DomUtils.getElementsByTagName('script', doc.children)) DomUtils.removeElement(script);
        const html = DomUtils.getOuterHTML(doc);
        return route.fulfill({ contentType: 'text/html', body: html });
      }
      const path = 'public' + name;
      return fs.existsSync(path) ? route.fulfill({ path, contentType: /\.m?js$/.test(path) ? 'application/javascript' : undefined }) : route.abort();
    });
    await page.goto('http://localhost/');
    const chapters = process.argv[2] ? JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) : [
      ...Array.from({ length: 7 }, (_, i) => ({ title: 'Introduction ' + i, type: 'frontmatter' })),
      ...['I', 'II', 'III'].flatMap((number, i) => ['I', 'II', 'III', 'IV'].slice(0, [3, 4, 2][i])
        .map(part => ({ title: 'Chapter ' + number + ': The Age of the Antonines.—Part ' + part + '.', type: 'chapter', estimatedDuration: 600 })))
    ];
    await page.evaluate(async chapters => {
      const ui = await import('/js/views/player-ui.js');
      window.current = 12;
      window.renderList = ui.renderChapterList;
      ui.initPlayerUI({ getChapters: () => chapters, getCurrentBook: () => ({}),
        getCurrentChapter: () => window.current, selectChapter: i => { window.clicked = i; } });
      ui.openChapterSheet();
    }, chapters);
    const list = page.locator('#chapter-list');
    assert.equal(await list.locator('details[open]').count(), 1);
    assert.equal(await list.locator('details[open] button').count(), 4);
    assert.equal(await list.locator('.active').getAttribute('data-chapter-index'), '12');
    assert.match(await list.locator('.active').innerText(), /Part III/);
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 840 });
      assert(await list.locator('details[open] .chapter-list-item').evaluateAll(items =>
        items.every(item => item.clientWidth > 0 && item.scrollWidth <= item.clientWidth)));
    }
    await list.locator('summary').first().click();
    assert.equal(await page.evaluate(() => window.clicked), undefined);
    await page.evaluate(() => window.renderList());
    assert.equal(await list.locator('details[open]').count(), 2);
    await page.evaluate(() => { window.current = 14; window.renderList(); });
    assert.equal(await list.locator('details[open] .active').getAttribute('data-chapter-index'), '14');
    await list.locator('[data-chapter-index="8"]').click();
    assert.equal(await page.evaluate(() => window.clicked), 8);
    console.log('Chapter disclosures, playback selection and responsive layout passed');
  } finally { await browser.close(); }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
