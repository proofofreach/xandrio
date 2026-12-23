// Failure cases: a book below the download cutoff never reaches ranking, a
// reversed author name loses the match, a hint excludes other authors, repeated
// hits spend the file budget, slow/broken authority prevents results, syntax
// gets rewritten, a slow file lookup stalls a ready book, or an empty title
// search suppresses ordinary keyword matches.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const report = { passed: false, checks: [], searches: [] };

async function verify() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-archive-'));
  process.env.DATA_DIR = root;
  process.env.CACHE_DIR = path.join(root, 'cache');
  process.env.XANDRIO_TOKEN = 'local-test';
  process.env.INTERNET_ARCHIVE_SEARCH_ROWS = '12';
  const policy = { operatorPolicy: { version: 1, acknowledgedAt: new Date().toISOString(), unverifiedSourcesEnabled: true } };
  await fs.mkdir(process.env.CACHE_DIR);
  await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify(policy));
  const query = 'second coming of christ';
  const author = 'Paramahansa Yogananda';
  const candidate = { title: 'SpiritualQuest - ' + author + ' - The Second Coming of Christ',
    creator: author, identifier: 'target', language: 'eng' };
  const sameTitle = { title: 'The Second Coming of Christ', creator: 'Another Writer', identifier: 'other', language: 'eng' };
  const broad = { ...sameTitle, title: 'Collected Essays', identifier: 'broad' };
  let trace, server;
  const remote = require('../lib/remote-fetch');
  const requestRemote = remote.requestRemote;
  // Only the external transport is simulated. Run the real HTTP route, source
  // policy, resolver, file selection, filtering, ranking and stream.
  remote.requestRemote = (url, options) => requestRemote(url, {
    ...options, lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchImpl: async (target, request) => {
      const reply = (data, status = 200) => Response.json(data, { status });
      if (target.hostname === 'openlibrary.org') {
        if (trace.kind === 'unavailable' || trace.kind === 'no-hint') return reply({}, 503);
        return reply({ docs: [{ title: 'The Second Coming of Christ', author_name: ['Yogananda Paramahansa'],
          key: '/works/OL525W', language: ['eng'] }] });
      }
      if (target.hostname !== 'archive.org') return reply({}, 503);
      if (target.pathname.startsWith('/metadata/')) {
        const id = target.pathname.split('/').pop();
        trace.files.push(id);
        if (trace.kind === 'slow' && id === 'slow-edition') {
          const row = trace;
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 2800);
            request.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              row.cancelled = true;
              reject(request.signal.reason);
            }, { once: true });
          });
        }
        return reply({ files: [{ name: id + '.epub', format: 'EPUB', size: '3200000' }] });
      }
      const q = target.searchParams.get('q');
      const rows = Number(target.searchParams.get('rows'));
      trace.queries.push({ q, rows });
      if (trace.kind === 'rate-limit') return reply({}, 429);
      let docs = [broad];
      if (trace.kind === 'overflow' && q.includes('title:"' + query + '"')) {
        if (q.includes('AND creator:') && /yogananda/i.test(q)) docs = [candidate];
        else return reply({ response: { numFound: 400, docs: [sameTitle] } });
      } else if (q.includes('title:"' + query + '"') || q.includes('title:"the ' + query + '"')) {
        const pool = Array.from({ length: 78 }, (_, i) => ({ ...sameTitle, identifier: 'edition-' + i,
          creator: 'Writer ' + String.fromCharCode(65 + i % 26) }));
        pool[0] = sameTitle;
        // Item records are kept between searches, so the slow one is new here.
        if (trace.kind === 'slow') pool[1] = { ...pool[1], identifier: 'slow-edition' };
        docs = [...pool, candidate, candidate];
      } else if (q.includes('title:"forgotten story"')) {
        docs = [];
      } else if (q.includes('title:"a different title"')) {
        docs = [{ ...sameTitle, title: 'A Different Title' }];
      } else if (q.includes('title:"Dracula"')) {
        docs = [{ ...sameTitle, title: 'Dracula', creator: 'Bram Stoker' }];
      }
      return reply({ response: { numFound: docs.length, docs: docs.slice(0, rows) } });
    }
  });
  try {
    const { app, __test } = require('../server');
    __test.updateSettingsCache(policy);
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    async function search(title, kind) {
      trace = { kind, queries: [], files: [] };
      report.searches.push(trace);
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/search', {
        method: 'POST', headers: { authorization: 'Bearer local-test', 'content-type': 'application/json',
          accept: 'application/x-ndjson, application/json' },
        body: JSON.stringify({ query: title, language: 'en', sources: ['internetarchive'] })
      });
      assert.equal(response.status, 200);
      const lines = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
      if (lines[0].works?.length) assert.ok(lines[1].updates.length);
      return lines[0];
    }
    const first = await search(query, 'title-only');
    assert.equal(first.works[0]?.bestEdition?.iaIdentifier, 'target', 'title-only search must surface the 79th record first');
    assert.ok(first.works.some(w => w.bestEdition.iaIdentifier === 'other'), 'preserve other authors');
    assert.equal(trace.files.filter(id => id === 'target').length, 1);
    assert.ok(trace.files.length <= 12);
    assert.ok(trace.queries.every(q => q.rows <= 200));
    report.checks.push('Title and reversed author match beyond the first page, with bounded file requests and other authors retained');
    const overflow = await search(query, 'overflow');
    assert.equal(overflow.works[0].bestEdition.iaIdentifier, 'target');
    assert.equal(trace.queries.length, 2);
    assert.ok(overflow.works.some(w => w.bestEdition.iaIdentifier === 'other'));
    report.checks.push('Narrow by creator when the likely author falls outside the title window');
    const before = performance.now();
    const fast = await search(query, 'slow');
    assert.equal(fast.works[0].bestEdition.iaIdentifier, 'target');
    assert.ok(trace.cancelled && performance.now() - before < 2000);
    report.checks.push('A slow alternative cannot hold a verified match until the file timeout');
    const noHint = await search('the ' + query, 'no-hint');
    assert.ok(noHint.works.some(w => w.bestEdition.iaIdentifier === 'target'));
    report.checks.push('Title with a credited author prefix survives loss of the authority lookup');
    const plain = await search('a different title', 'unavailable');
    assert.equal(plain.works[0].bestEdition.iaIdentifier, 'other');
    report.checks.push('Title search survives unavailable Open Library');
    const single = await search('Dracula', 'single-word');
    assert.equal(single.works[0].title, 'Dracula');
    report.checks.push('Single-word titles also use field search');
    const keywords = await search('forgotten story', 'keywords');
    assert.equal(keywords.works[0]?.bestEdition.iaIdentifier, 'broad');
    assert.equal(trace.queries.length, 2);
    report.checks.push('Broad keyword fallback after a title miss');
    const explicit = 'title:"Artificial intelligence" AND creator:Smith';
    await search(explicit, 'advanced');
    assert.deepEqual(trace.queries, [{ q: '(' + explicit + ') AND mediatype:texts', rows: 12 }]);
    report.checks.push('Advanced search syntax preserved');
    const limited = await search('any test title', 'rate-limit');
    assert.equal(limited.sourceStatus.internetarchive.ok, false);
    assert.equal(trace.queries.length, 1);
    report.checks.push('No extra Archive requests after a rate limit');
    report.passed = true;
  } finally {
    server?.closeAllConnections();
    server?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}

verify().catch(err => { console.error(err); process.exitCode = 1; }).finally(async () => {
  const output = path.resolve(__dirname, '../output/search-performance/archive-targeting.json');
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n');
  console.log(report.checks.length + ' passed. ' + output);
});
