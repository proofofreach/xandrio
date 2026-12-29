const assert = require('assert');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { resolveOpenLibraryIdentity } = require('../lib/metadata-service');
const {
  createSearchCoverService,
  isSafeRemoteCoverUrl,
  normalizeIsbns
} = require('../lib/search-cover-service');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`    ${err.stack || err.message}`);
  }
}

function jpegFixture() {
  const buffer = Buffer.alloc(2200, 7);
  buffer[0] = 0xff;
  buffer[1] = 0xd8;
  return buffer;
}

function responseFor(buffer, url = 'https://covers.example/book.jpg') {
  return {
    ok: true,
    url,
    headers: { get: name => name.toLowerCase() === 'content-length' ? String(buffer.length) : null },
    arrayBuffer: async () => buffer
  };
}

function redirectResponse(location) {
  return {
    ok: false,
    status: 302,
    redirected: false,
    headers: { get: name => name.toLowerCase() === 'location' ? location : null }
  };
}

async function withService(overrides, fn) {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-search-covers-'));
  const service = createSearchCoverService({
    cacheDir,
    getDimensions: () => ({ width: 320, height: 480 }),
    fetchCoverByISBN: async () => false,
    fetchCoverByOpenLibraryWorkKey: async () => false,
    fetchCoverFromGutenbergId: async () => false,
    fetchCoverFromAnnasPage: async () => false,
    fetchCoverFromGoogleBooks: async () => false,
    resolveOpenLibraryIdentity: async () => ({ confidence: { level: 'low' } }),
    lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }],
    ...overrides
  });
  try {
    await fn(service, cacheDir);
  } finally {
    await service.flush();
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
}

(async () => {
  await test('only a unique uncredited built-in listing can back a matching byline in this search', async () => {
    const { listingJacket } = require('../lib/audiobook-listing-jackets');
    const { describeRelease, recordingPeers } = require('../lib/audiobook-selection');
    const indexed = { ...describeRelease({ name: 'Readings by Jack Kerouac on the Beat Generation' }), source: 'catalog' };
    const byline = { ...describeRelease({ name: 'On the Road - Jack Kerouac' }), source: 'stremio' };
    const duplicate = { ...describeRelease({ name: 'Readings on the Beat Generation' }),
      source: 'stremio', catalog: 'audiobookbay', listing: '/abss/older-listing/',
      poster: 'https://ecx.images-amazon.com/images/I/51STORY123X._AA200_.jpg' };
    const find = (a, b, others = [byline]) => {
      const items = [a, b, ...others];
      return listingJacket(a, items, recordingPeers(items), 'private-test-key');
    };
    const candidate = find(indexed, duplicate);
    const coauthor = { ...describeRelease({ name: 'Another Work - Jack Kerouac & William S. Burroughs' }), source: 'stremio' };
    assert.deepEqual(find(indexed, duplicate, [coauthor]), candidate);
    assert.equal(candidate.listing, duplicate.listing);
    assert.equal(candidate.author, byline.author);
    assert.equal(candidate.title, duplicate.title);
    assert.equal(candidate.image, 'https://m.media-amazon.com/images/I/51STORY123X._SL500_.jpg');
    assert(!find(indexed, duplicate, []), 'no independent writer credit');
    assert(!find(indexed, duplicate, [byline, { ...duplicate, listing: '/abss/second/' }]));
    assert(!find(indexed, duplicate, [byline, { ...duplicate, author: 'Different Person' }]));
    for (const changes of [
      { catalog: 'custom' }, { source: 'catalog' }, { volume: 3 }, { author: 'John Reed' },
      { title: duplicate.title + ' II' }, { name: duplicate.title + ' (abridged)' },
      { listing: '//example.org/abss/unsafe' }, { listing: '/abss/PRIVATE-test-key/' },
      { listing: '/abss/other/?token=private' }, { listing: '/abss/../books/' },
      { poster: 'https://example.org/files/1.jpg' }, { poster: duplicate.poster + '?signature=private' }
    ]) assert(!find(indexed, { ...duplicate, ...changes }), JSON.stringify(changes));
    for (const changes of [{ name: 'Readings - Jack Kerouac on the Beat Generation' }, { volume: 2 },
      { source: 'stremio' }, { poster: 'https://example.org/poster.jpg' }, { author: 'Jack Kerouac on the Lost Generation' }
    ]) assert(!find({ ...indexed, ...changes }, duplicate));
    assert(!find({ ...indexed, language: 'it' }, { ...duplicate, language: 'en' }));
  });

  await test('a listing must confirm its own heading, cover ID and explicit writer line without redirects', async () => {
    const { verifiedListingPoster } = require('../lib/audiobook-listing-jackets');
    const hint = { listing: '/abss/a-single-release/', title: 'Letters on the River', author: 'Mary West',
      image: 'https://m.media-amazon.com/images/I/51STORY123X._SL500_.jpg' };
    const page = '<div class="post"><div class="postTitle"><h1>Letters on the River</h1></div>' +
      '<div class="postContent"><div class="center"><p><a><img alt="Letters on the River " ' +
      'src="http://ecx.images-amazon.com/images/I/51STORY123X._AA200_.jpg"></a></p></div>' +
      '<p><span></span></p><p>Mary West(Author)<br>Read by Joe Doe</p><div class="des">Description</div></div></div>';
    const calls = [];
    const read = (body, input = hint, opts = {}) => verifiedListingPoster(input, {
      signal: new AbortController().signal,
      lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }],
      fetchImpl: async (url, init) => {
        calls.push([url.href, init.method, init.redirect, Object.keys(init.headers).sort()]);
        return typeof body === 'string' ? new Response(body, { headers: { 'Content-Type': 'text/html; charset=UTF-8' } }) : body;
      }, ...opts
    });
    assert.equal(await read(page), hint.image);
    assert.deepEqual(calls, [['https://audiobookbay.lu/abss/a-single-release/', 'GET', 'manual', ['Accept', 'User-Agent']]]);
    for (const other of [
      page.replace('Mary West', 'Mary East'), page.replace('(Author)', '(Narrator)'),
      page.replace('Mary West(Author)', 'Other Writer(Author)<br>Mary West(Author)'),
      page.replace('<p>Mary West', '<p>Notes<br>Mary West'),
      page.replace('Letters on the River</h1>', 'Letters on the River II</h1>'),
      page.replace('51STORY123X', '51STORY124X'), page.replace('alt="Letters', 'alt="Songs'),
      page.replace('postContent', 'comments'), page + page,
      new Response(page, { headers: { 'Content-Type': 'text/plain' } }),
      new Response(page + ' '.repeat(524288), { headers: { 'Content-Type': 'text/html' } })
    ]) assert(!await read(other));
    calls.length = 0;
    assert(!await read(Response.redirect('https://example.org/abss/another/')));
    assert.equal(calls.length, 1);
    assert(!await read(page, hint, { signal: AbortSignal.abort() }));
    assert(!await read(page, hint, { lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }] }));
    assert(!await read(page, { ...hint, listing: '//example.org/abss/another/' }));
    assert.equal(calls.length, 1);
  });

  await test('duplicate proof is scoped to a manual thumbnail and never persists the listing', async () => {
    const listingJacket = { listing: '/abss/one-release/', author: 'Mary West', title: 'Letters on the River',
      image: 'https://m.media-amazon.com/images/I/51STORY123X._SL500_.jpg' };
    const row = { source: 'audiobook', title: 'Letters', author: 'Mary West on the River' };
    const signal = new AbortController().signal;
    for (const audibleCoverProxy of [undefined, 'http://proxy.example:8888']) {
      const visits = [];
      await withService({ audibleCoverProxy, lookupImpl: async host => { visits.push(host); throw new Error('offline'); } },
        async (service, dir) => {
          const linked = service.register(row, { signal, listingJacket });
          const manual = service.register(row, { signal, manual: true, listingJacket });
          const ordinary = service.register(row, { signal, manual: true });
          if (audibleCoverProxy) assert.notEqual(manual.key, ordinary.key, 'a later matching result must bypass an earlier miss');
          await service.resolve(linked.key, { thumbnail: true });
          await service.resolve(manual.key, { retry: true });
          assert.deepEqual(visits, []);
          await service.resolve(manual.key, { retry: true, thumbnail: true });
          assert.equal(visits.filter(host => host === 'audiobookbay.lu').length, audibleCoverProxy ? 1 : 0);
          service.register({ title: 'Other book' });
          await service.flush();
          assert.doesNotMatch(await fs.readFile(path.join(dir, 'descriptors.json'), 'utf8'), /one-release|51STORY123X|Letters/);
        });
    }
  });

  await test('only canonical public book images can cross the manual artwork proxy', async () => {
    const { amazonPosterImage, requiresCoverProxy } = require('../lib/audible-jackets');
    const cdn = 'https://m.media-amazon.com';
    const old = 'https://ecx.images-amazon.com';
    const secure = 'https://images-na.ssl-images-amazon.com';
    const path = '/images/I/51ABC1234XL';
    const expected = cdn + path + '._SL500_.jpg';
    const goodreads = '/images/S/compressed.photo.goodreads.com/books/1567890123i/123456789.jpg';
    for (const host of [cdn, old, secure]) {
      assert(requiresCoverProxy(new URL(host).hostname));
      assert.equal(amazonPosterImage(host + path + '.jpg'), expected);
      assert.equal(amazonPosterImage(host + path + '._BO2,204,203,200_PIsitb-sticker-arrow-click,TopRight,35,-76_AA300_.jpg'), expected);
      assert.equal(amazonPosterImage(host + goodreads), cdn + goodreads.replace('.jpg', '._SY500_.jpg'));
    }
    assert.equal(amazonPosterImage(cdn + '/images/W/BW_AVIF_01-T4' + path + '._SL1500_.jpg'), expected);
    for (const url of [
      old + path + '.jpg?key=private', old + path + '.jpg#account', old + path + '.mp3', old + '/images/I/sample.jpg',
      old + '/images/I/1234567890A%2Fsecret.jpg', old + '/private/..' + path + '.jpg',
      old + '.other.example' + path + '.jpg', old + ':8443' + path + '.jpg', 'https://api.audible.com' + path + '.jpg',
      cdn + goodreads.replace('goodreads.com', 'other.example'), cdn + goodreads + '?v=secret',
      'https://someone@m.media-amazon.com' + path + '.jpg', old.replace('https:', 'http:') + path + '.jpg'
    ]) assert.equal(amazonPosterImage(url), undefined, url);
  });

  await test('Audible is opt-in, needs an operator proxy and never follows a poster there directly', async () => {
    const signal = new AbortController().signal;
    const listing = { source: 'audiobook', title: 'A Hanging', author: 'George Orwell', manual: true };
    const proxy = 'http://proxy.example:8888';
    for (const audibleCoverProxy of [undefined, '', 'bad', 'file:///test', 'http://proxy.example/other', proxy]) {
      const calls = [];
      await withService({
        audibleCoverProxy,
        lookupImpl: async host => {
          calls.push(host);
          throw new Error('Unexpected external lookup');
        }
      }, async service => {
        const manual = service.register(listing, { signal, manual: true });
        const linked = service.register(listing, { signal });
        if (audibleCoverProxy === proxy) assert.notEqual(manual.key, linked.key, 'manual permission cannot carry over');
        else assert.equal(await service.resolve(manual.key, { thumbnail: true }), null);
        assert.equal(await service.resolve(linked.key, { thumbnail: true }), null);
        assert.equal(await service.resolve(manual.key, { retry: true }), null, 'background import');
        const untrusted = service.register(listing, { manual: true });
        assert.equal(await service.resolve(untrusted.key, { retry: true, thumbnail: true }), null);
        assert.deepEqual(calls, []);
      });
    }
    const seen = [];
    await withService({
      fetchImpl: async url => {
        seen.push(url.hostname);
        return redirectResponse('https://api.audible.com/1.0/catalog/products');
      }
    }, async service => {
      for (const coverUrl of ['https://m.media-amazon.com/images/I/a.jpg', 'https://api.audible.com/image',
        'https://images-na.ssl-images-amazon.com/images/I/51ABC1234XL.jpg',
        'https://ecx.images-amazon.com/images/I/51ABC1234XL.jpg',
        'https://covers.example/redirect.jpg']) {
        const { key } = service.register({ ...listing, coverUrl }, { signal, manual: true });
        await service.resolve(key, { thumbnail: true });
      }
      assert.deepEqual(seen, ['covers.example']);
    });
  });

  await test('rejects local and private remote cover URLs', async () => {
    assert.strictEqual(isSafeRemoteCoverUrl('http://covers.example/book.jpg'), false);
    assert.strictEqual(isSafeRemoteCoverUrl('https://127.0.0.1/book.jpg'), false);
    assert.strictEqual(isSafeRemoteCoverUrl('https://192.168.1.2/book.jpg'), false);
    assert.strictEqual(isSafeRemoteCoverUrl('https://localhost./book.jpg'), false);
    assert.strictEqual(isSafeRemoteCoverUrl('https://covers.local./book.jpg'), false);
    assert.strictEqual(isSafeRemoteCoverUrl('https://[::1]/book.jpg'), false);
    assert.strictEqual(isSafeRemoteCoverUrl('https://[fc00::1]/book.jpg'), false);
    assert.strictEqual(isSafeRemoteCoverUrl('https://[::ffff:127.0.0.1]/book.jpg'), false);
    assert.strictEqual(isSafeRemoteCoverUrl('https://covers.example/book.jpg'), true);
  });

  await test('normalizes and deduplicates ISBN identities', async () => {
    assert.deepStrictEqual(normalizeIsbns(['978-1-234-56789-7', '9781234567897', 'bad']), ['9781234567897']);
  });

  await test('rejects path-like cover keys without touching files outside the cache', async () => {
    await withService({}, async (service, cacheDir) => {
      const outsideName = `${path.basename(cacheDir)}-outside`;
      const outsidePath = path.join(path.dirname(cacheDir), `${outsideName}.img`);
      assert.strictEqual(await service.resolve(`../${outsideName}`), null);
      await assert.rejects(fs.access(outsidePath));
      assert.deepStrictEqual(
        (await fs.readdir(cacheDir)).filter(name => name.endsWith('.img')),
        []
      );
    });
  });

  await test('does not fetch a cover hostname that resolves to a private address', async () => {
    let fetches = 0;
    await withService({
      lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
      fetchImpl: async () => {
        fetches += 1;
        return responseFor(jpegFixture());
      }
    }, async service => {
      const registered = service.register({
        source: 'standardebooks', hash: 'private-dns', title: 'Private DNS',
        coverUrl: 'https://covers.example/private.jpg'
      });
      assert.strictEqual(await service.resolve(registered.key), null);
      assert.strictEqual(fetches, 0);
    });
  });

  await test('validates each manual redirect before fetching the next cover URL', async () => {
    const requests = [];
    await withService({
      lookupImpl: async hostname => hostname === 'redirector.example'
        ? [{ address: '8.8.8.8', family: 4 }]
        : [{ address: '192.168.1.10', family: 4 }],
      fetchImpl: async (url, options) => {
        requests.push([String(url), options.redirect]);
        return redirectResponse('https://private-target.example/cover.jpg');
      }
    }, async service => {
      const registered = service.register({
        source: 'standardebooks', hash: 'private-redirect', title: 'Private Redirect',
        coverUrl: 'https://redirector.example/cover.jpg'
      });
      assert.strictEqual(await service.resolve(registered.key), null);
      assert.deepStrictEqual(requests, [['https://redirector.example/cover.jpg', 'manual']]);
    });
  });

  await test('proxies a curated provider cover and reuses its disk cache', async () => {
    let fetchCount = 0;
    await withService({
      fetchImpl: async () => {
        fetchCount += 1;
        return responseFor(jpegFixture());
      }
    }, async service => {
      const registered = service.register({
        source: 'standardebooks', hash: 'edition-1', title: 'Correct Book', author: 'Correct Author',
        coverUrl: 'https://covers.example/book.jpg'
      });
      assert.match(registered.url, /^\/api\/search-cover\/[a-f0-9]{32}$/);
      const [first, concurrent] = await Promise.all([
        service.resolve(registered.key),
        service.resolve(registered.key)
      ]);
      assert.strictEqual(first.contentType, 'image/jpeg');
      assert.strictEqual(concurrent.contentType, 'image/jpeg');
      assert.strictEqual(fetchCount, 1);
      await service.resolve(registered.key);
      assert.strictEqual(fetchCount, 1);
    });
  });

  await test('promotes an already-resolved search cover into the library cache', async () => {
    let fetchCount = 0;
    await withService({
      fetchImpl: async () => {
        fetchCount += 1;
        return responseFor(jpegFixture());
      }
    }, async (service, cacheDir) => {
      const registered = service.register({
        source: 'standardebooks', hash: 'selected-edition', title: 'Selected Book', author: 'Selected Author',
        coverUrl: 'https://covers.example/selected.jpg'
      });
      assert.ok(await service.resolve(registered.key));
      const libraryPath = path.join(cacheDir, 'library-cover.jpg');
      assert.strictEqual(await service.copyTo(registered.key, libraryPath), true);
      assert.deepStrictEqual(await fs.readFile(libraryPath), jpegFixture());
      assert.strictEqual(fetchCount, 1);
    });
  });

  await test('falls back to a high-confidence catalog identity after a broken provider image', async () => {
    let workFetches = 0;
    await withService({
      fetchImpl: async () => responseFor(Buffer.from('not an image')),
      resolveOpenLibraryIdentity: async () => ({
        confidence: { level: 'high' },
        openLibraryWorkKey: '/works/OL123W'
      }),
      fetchCoverByOpenLibraryWorkKey: async (_key, outputPath) => {
        workFetches += 1;
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      }
    }, async service => {
      const registered = service.register({
        source: 'annas', hash: 'edition-2', title: 'Matched Book', author: 'Matched Author',
        coverUrl: 'https://covers.example/broken.jpg'
      });
      const cover = await service.resolve(registered.key);
      assert.strictEqual(cover.contentType, 'image/jpeg');
      assert.strictEqual(workFetches, 1);
    });
  });

  await test('audiobooks try the matched jacket directly before probing edition and ISBN aliases', async () => {
    const calls = [];
    await withService({
      resolveOpenLibraryIdentity: async () => ({ confidence: { level: 'high' },
        openLibraryEditionKey: '/books/OL123M', coverId: 456, isbn: ['9780141439518'] }),
      fetchImpl: async url => {
        calls.push(new URL(url).pathname);
        return responseFor(jpegFixture());
      }
    }, async service => {
      const { key } = service.register({ source: 'audiobook', title: 'Matched Book', author: 'Matched Author' });
      assert.strictEqual((await service.resolve(key)).contentType, 'image/jpeg');
      assert.deepStrictEqual(calls, ['/b/id/456-L.jpg']);
    });
  });

  await test('prefers a known catalog work over a scraped-source thumbnail', async () => {
    let remoteFetches = 0;
    let workFetches = 0;
    await withService({
      fetchImpl: async () => { remoteFetches += 1; return responseFor(jpegFixture()); },
      fetchCoverByOpenLibraryWorkKey: async (_key, outputPath) => {
        workFetches += 1;
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      }
    }, async service => {
      const registered = service.register({
        source: 'annas', hash: 'edition-catalog', title: 'Catalog Book', author: 'Author',
        openLibraryWorkKey: '/works/OLCATALOGW', coverUrl: 'https://covers.example/scan-page.jpg'
      });
      assert.ok(await service.resolve(registered.key));
      assert.strictEqual(workFetches, 1);
      assert.strictEqual(remoteFetches, 0);
    });
  });

  await test('continues after a visually empty catalog candidate', async () => {
    let inspections = 0;
    let googleFetches = 0;
    await withService({
      inspectVisualQuality: async () => ({ lowInformation: inspections++ === 0 }),
      fetchCoverByOpenLibraryWorkKey: async (_key, outputPath) => {
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      },
      fetchCoverFromGoogleBooks: async (_title, _author, outputPath) => {
        googleFetches += 1;
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      }
    }, async service => {
      const registered = service.register({
        source: 'annas',
        hash: 'edition-empty-work-cover',
        title: 'Catalog Book',
        author: 'Author',
        openLibraryWorkKey: '/works/OLEMPTYW'
      });
      assert.ok(await service.resolve(registered.key));
      assert.strictEqual(inspections, 2);
      assert.strictEqual(googleFetches, 1);
    });
  });

  await test('does not use low-confidence title-only catalog matches', async () => {
    let identityCalls = 0;
    await withService({
      resolveOpenLibraryIdentity: async () => {
        identityCalls += 1;
        return { confidence: { level: 'medium' }, openLibraryWorkKey: '/works/wrong' };
      }
    }, async service => {
      const registered = service.register({ source: 'annas', hash: 'edition-3', title: 'Ambiguous', author: 'Unknown' });
      assert.strictEqual(await service.resolve(registered.key), null);
      assert.strictEqual(await service.resolve(registered.key), null);
      assert.strictEqual(identityCalls, 1);
    });
  });

  await test('does not render a scraped thumbnail when catalog identity is ambiguous', async () => {
    let remoteFetches = 0;
    await withService({
      fetchImpl: async () => { remoteFetches += 1; return responseFor(jpegFixture()); }
    }, async service => {
      const registered = service.register({
        source: 'annas', hash: 'edition-scan', title: 'Ambiguous Translation', author: 'Known Author',
        coverUrl: 'https://covers.example/scanned-interior-page.jpg'
      });
      assert.strictEqual(await service.resolve(registered.key), null);
      assert.strictEqual(remoteFetches, 0);
    });
  });

  await test('falls back to a validated Google Books cover after Open Library misses', async () => {
    let googleFetches = 0;
    await withService({
      fetchCoverFromGoogleBooks: async (_title, _author, outputPath) => {
        googleFetches += 1;
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      }
    }, async service => {
      const registered = service.register({
        source: 'annas', hash: 'edition-google', title: 'Book of Sketches', author: 'Jack Kerouac'
      });
      assert.ok(await service.resolve(registered.key));
      assert.strictEqual(googleFetches, 1);
    });
  });

  await test('uses a catalog cover before an Anna edition-page fallback', async () => {
    let pageFetches = 0;
    let googleFetches = 0;
    await withService({
      fetchCoverFromAnnasPage: async (_pageUrl, outputPath) => {
        pageFetches += 1;
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      },
      fetchCoverFromGoogleBooks: async (_title, _author, outputPath) => {
        googleFetches += 1;
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      }
    }, async service => {
      const registered = service.register({
        source: 'annas', hash: 'anna-generated-fallback', title: 'Catalogued Book', author: 'Known Author',
        url: 'https://annas.example/md5/0123456789abcdef0123456789abcdef'
      });
      assert.ok(await service.resolve(registered.key));
      assert.strictEqual(googleFetches, 1);
      assert.strictEqual(pageFetches, 0);
    });
  });

  await test('recovers an Anna edition-page cover after catalog fallbacks miss', async () => {
    let pageFetches = 0;
    let googleFetches = 0;
    let identityCalls = 0;
    await withService({
      resolveOpenLibraryIdentity: async () => {
        identityCalls += 1;
        return { confidence: { level: 'low' } };
      },
      fetchCoverFromAnnasPage: async (pageUrl, outputPath) => {
        pageFetches += 1;
        assert.equal(pageUrl, 'https://annas.example/md5/0123456789abcdef0123456789abcdef');
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      },
      fetchCoverFromGoogleBooks: async () => {
        googleFetches += 1;
        return false;
      }
    }, async service => {
      const registered = service.register({
        source: 'annas', hash: 'anna-page-cover', title: 'Edition-specific Book', author: 'Known Author',
        url: 'https://annas.example/md5/0123456789abcdef0123456789abcdef'
      });
      assert.ok(await service.resolve(registered.key));
      assert.strictEqual(pageFetches, 1);
      assert.strictEqual(googleFetches, 1);
      assert.strictEqual(identityCalls, 1);
    });
  });

  await test('does not pass an unsafe Anna page URL to the page-cover fetcher', async () => {
    let pageFetches = 0;
    await withService({
      fetchCoverFromAnnasPage: async () => {
        pageFetches += 1;
        return false;
      }
    }, async service => {
      const registered = service.register({
        source: 'annas', hash: 'unsafe-anna-page', title: 'Unsafe Page', author: 'Author',
        url: 'https://127.0.0.1/md5/0123456789abcdef0123456789abcdef'
      });
      assert.strictEqual(await service.resolve(registered.key), null);
      assert.strictEqual(pageFetches, 0);
    });
  });

  await test('coalesces equivalent work cover requests across provider editions', async () => {
    let workFetches = 0;
    await withService({
      fetchCoverByOpenLibraryWorkKey: async (_key, outputPath) => {
        workFetches += 1;
        await new Promise(resolve => setTimeout(resolve, 10));
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      }
    }, async service => {
      const anna = service.register({
        source: 'annas', hash: 'anna-edition', title: 'Shared Work', author: 'Known Author',
        openLibraryWorkKey: '/works/OLSHAREDW'
      });
      const zlib = service.register({
        source: 'zlibrary', hash: 'zlib-edition', title: 'Shared Work', author: 'Known Author',
        openLibraryWorkKey: '/works/OLSHAREDW'
      });
      const covers = await Promise.all([service.resolve(anna.key), service.resolve(zlib.key)]);
      assert.ok(covers.every(Boolean));
      assert.strictEqual(workFetches, 1);
    });
  });

  await test('loads a persisted descriptor after a service restart', async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-search-cover-restart-'));
    const options = {
      cacheDir,
      getDimensions: () => ({ width: 320, height: 480 }),
      fetchCoverByISBN: async () => false,
      fetchCoverByOpenLibraryWorkKey: async (_key, outputPath) => {
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      },
      fetchCoverFromGutenbergId: async () => false,
      fetchCoverFromAnnasPage: async () => false,
      fetchCoverFromGoogleBooks: async () => false,
      resolveOpenLibraryIdentity: async () => ({ confidence: { level: 'low' } }),
      lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }]
    };
    try {
      const first = createSearchCoverService(options);
      const registered = first.register({
        source: 'annas', hash: 'restart-edition', title: 'Restart-safe Book', author: 'Known Author',
        openLibraryWorkKey: '/works/OLRESTARTW'
      });
      await first.flush();
      const restarted = createSearchCoverService(options);
      assert.ok(await restarted.resolve(registered.key));
    } finally {
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  await test('persists an uncached provider URL descriptor across a restart', async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-search-cover-url-restart-'));
    const options = {
      cacheDir,
      getDimensions: () => ({ width: 320, height: 480 }),
      fetchImpl: async () => responseFor(jpegFixture()),
      fetchCoverByISBN: async () => false,
      fetchCoverByOpenLibraryWorkKey: async () => false,
      fetchCoverFromGutenbergId: async () => false,
      fetchCoverFromAnnasPage: async () => false,
      fetchCoverFromGoogleBooks: async () => false,
      resolveOpenLibraryIdentity: async () => ({ confidence: { level: 'low' } }),
      lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }]
    };
    try {
      const first = createSearchCoverService(options);
      const registered = first.register({
        source: 'standardebooks', hash: 'restart-url', title: 'Restart URL', author: 'Author',
        coverUrl: 'https://covers.example/restart.jpg'
      });
      await first.flush();
      const restarted = createSearchCoverService(options);
      assert.ok(await restarted.resolve(registered.key));
      await restarted.flush();
    } finally {
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  await test('rejects a tampered persisted descriptor before it can fetch a page URL', async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-search-cover-tampered-'));
    let pageFetches = 0;
    const options = {
      cacheDir,
      getDimensions: () => ({ width: 320, height: 480 }),
      fetchCoverFromAnnasPage: async () => {
        pageFetches += 1;
        return false;
      },
      fetchCoverByISBN: async () => false,
      fetchCoverByOpenLibraryWorkKey: async () => false,
      fetchCoverFromGutenbergId: async () => false,
      fetchCoverFromGoogleBooks: async () => false,
      resolveOpenLibraryIdentity: async () => ({ confidence: { level: 'low' } }),
      lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }]
    };
    try {
      const first = createSearchCoverService(options);
      const registered = first.register({
        source: 'annas', hash: 'tampered-registry', title: 'Tampered Registry', author: 'Author'
      });
      await first.flush();
      const registryPath = path.join(cacheDir, 'descriptors.json');
      const persisted = JSON.parse(await fs.readFile(registryPath, 'utf8'));
      persisted.entries[0].descriptor.sourcePageUrl = 'https://127.0.0.1/md5/0123456789abcdef0123456789abcdef';
      await fs.writeFile(registryPath, JSON.stringify(persisted));

      const restarted = createSearchCoverService(options);
      assert.strictEqual(await restarted.resolve(registered.key), null);
      assert.strictEqual(pageFetches, 0);
      await restarted.flush();
    } finally {
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  await test('recovers descriptor persistence after an atomic write failure', async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-search-cover-persist-failure-'));
    const registryPath = path.join(cacheDir, 'descriptors.json');
    await fs.mkdir(registryPath);
    const service = createSearchCoverService({ cacheDir });
    try {
      service.register({ source: 'annas', hash: 'persistence-failure-1', title: 'First' });
      await assert.rejects(service.flush(), /Unable to persist search-cover descriptor registry/);

      await fs.rm(registryPath, { recursive: true, force: true });
      service.register({ source: 'annas', hash: 'persistence-failure-2', title: 'Second' });
      await service.flush();
      const persisted = JSON.parse(await fs.readFile(registryPath, 'utf8'));
      assert.strictEqual(persisted.entries.length, 2);
    } finally {
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  await test('coalesces burst descriptor registrations into one registry write', async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xandrio-search-cover-persist-burst-'));
    const registryPrefix = `${path.join(cacheDir, 'descriptors.json')}.`;
    const originalWriteFile = fs.writeFile;
    let registryWrites = 0;
    fs.writeFile = async (filePath, ...args) => {
      if (String(filePath).startsWith(registryPrefix) && String(filePath).endsWith('.part')) registryWrites += 1;
      return originalWriteFile(filePath, ...args);
    };
    try {
      const service = createSearchCoverService({ cacheDir });
      for (let index = 0; index < 50; index += 1) {
        service.register({ source: 'annas', hash: `burst-${index}`, title: `Burst ${index}` });
      }
      await service.flush();
      assert.strictEqual(registryWrites, 1);
    } finally {
      fs.writeFile = originalWriteFile;
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });

  await test('explicit retry bypasses a transient negative cover cache', async () => {
    let available = false;
    await withService({
      fetchCoverFromGoogleBooks: async (_title, _author, outputPath) => {
        if (!available) return false;
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      }
    }, async service => {
      const registered = service.register({ source: 'annas', hash: 'retry-cover', title: 'Retry Book', author: 'Author' });
      assert.strictEqual(await service.resolve(registered.key), null);
      available = true;
      assert.strictEqual(await service.resolve(registered.key), null);
      assert.ok(await service.resolve(registered.key, { retry: true }));
    });
  });

  await test('falls back to a validated Z-Library cover after catalog lookups miss', async () => {
    let remoteFetches = 0;
    await withService({
      fetchImpl: async url => {
        remoteFetches += 1;
        assert.equal(String(url), 'https://covers.z-library.test/covered.jpg');
        return responseFor(jpegFixture(), String(url));
      }
    }, async service => {
      const registered = service.register({
        source: 'zlibrary', hash: 'zlib-covered', title: 'Covered Book', author: 'Known Author',
        coverUrl: 'https://covers.z-library.test/covered.jpg'
      });
      assert.ok(await service.resolve(registered.key));
      assert.strictEqual(remoteFetches, 1);
    });
  });

  await test('an author search shares one lookup for different jackets and preserves full artwork on import', async () => {
    const docs = [
      { title: 'Screwtape Letters', author_name: ['C. S. Lewis'] },
      { title: 'Screwtape Letters', author_name: ['G. H. Lewis'], cover_i: 987 },
      { title: 'Space Trilogy, Book 2', author_name: ['C. S. Lewis'], cover_i: 999 },
      { title: 'The Screwtape Letters', author_name: ['C. S. Lewis'], cover_i: 901 },
      { title: 'Space Trilogy', author_name: ['C. S. Lewis'], cover_i: 902 },
      { title: 'The Great Divorce', author_name: ['C. S. Lewis'], cover_i: 903 }
    ];
    const queries = [], images = [];
    await withService({
      resolveOpenLibraryIdentity: (input, options) => resolveOpenLibraryIdentity(input, {
        ...options, lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }],
        fetchImpl: async url => {
          queries.push(new URL(url).searchParams.get('q'));
          return Response.json({ docs });
        }
      }),
      fetchImpl: async url => {
        images.push(new URL(url).pathname);
        const jpeg = jpegFixture();
        jpeg[2] = String(url).includes('-M.jpg') ? 1 : 2;
        return responseFor(jpeg);
      }
    }, async service => {
      const signal = new AbortController().signal;
      const ids = ['Screwtape Letters', 'Space Trilogy', 'The Great Divorce'].map(title =>
        service.register({ source: 'audiobook', title, author: 'C.S. Lewis' }, { signal, byAuthor: true }).key);
      assert.equal(queries.length, 0, 'registration alone never contacts catalog services');
      const preview = key => service.resolve(key, { thumbnail: true });
      const pair = await Promise.all([preview(ids[0]), preview(ids[1]), preview(ids[0])]);
      assert.deepEqual(pair.map(item => item?.buffer[2]), [1, 1, 1]);
      assert.equal((await preview(ids[2])).buffer[2], 1, 'later visible rows reuse the same lookup');
      assert.equal((await preview(ids[1])).buffer[2], 1);
      assert.deepEqual(queries, ['author:"C. S. Lewis"']);
      assert.deepEqual(images.sort(), ['/b/id/901-M.jpg', '/b/id/902-M.jpg', '/b/id/903-M.jpg']);
      assert.equal((await service.resolve(ids[0])).buffer[2], 2);
      assert.equal(images.at(-1), '/b/id/901-L.jpg', 'the search thumbnail is not the full-size cache entry');
      assert.equal(queries.length, 1);
    });
  });

  await test('a page of translated and subtitled recordings shares a bounded edition search', async () => {
    const docs = [
      { title: 'Silvertronen', author_name: ['Another Writer'], cover_i: 101 },
      { title: 'The Silver Chair', author_name: ['C. S. Lewis'], cover_i: 102,
        editions: { docs: [{ title: 'Silvertronen', language: ['swe'], cover_i: 103 }] } },
      { title: 'The Lion, the Witch and the Wardrobe', author_name: ['C. S. Lewis'], cover_i: 104,
        editions: { docs: [{ title: 'El Leon, la Bruja y el Ropero (Narnia®)', language: ['spa'], cover_i: 105 }] } },
      { title: 'The Lost Planet', author_name: ['Jane West'], cover_i: 106,
        editions: { docs: [{ title: 'Lost Planet', subtitle: 'The First Voyage', cover_i: 107 }] } },
      { title: 'The City', subtitle: 'The Great Escape', author_name: ['Jane West'], cover_i: 108 }
    ];
    const queries = [], images = [];
    await withService({
      resolveOpenLibraryIdentity: (input, options) => resolveOpenLibraryIdentity(input, {
        ...options, lookupImpl: async () => [{address: '8.8.8.8', family: 4}],
        fetchImpl: async url => {
          const params = new URL(url).searchParams;
          queries.push(params.get('q'));
          assert.match(params.get('fields'), /editions/);
          return Response.json({ docs });
        }
      }),
      fetchImpl: async url => {
        images.push(new URL(url).pathname);
        return responseFor(jpegFixture());
      }
    }, async service => {
      const signal = new AbortController().signal;
      const get = (title, author, language) => service.resolve(service.register({
        source: 'audiobook', title, author, language }, { signal }).key, { thumbnail: true });
      const covers = await Promise.all([get('Silvertronen', 'C.S. Lewis', 'sv'), get('El león, la bruja y el ropero', 'C.S. Lewis'),
        get('Lost Planet: The First Voyage', 'Jane West'), get('The City The Great Escape', 'Jane West')]);
      assert(covers.every(Boolean));
      assert.equal(queries.length, 1);
      assert.deepEqual(images.sort(), [103, 105, 107, 108].map(id => '/b/id/' + id + '-M.jpg'));
      for (const cover of await Promise.all([get('Silvertronen', 'G.S. Lewis'), get('Silvertronen', 'C.S. Lewis', 'fr'),
        get('Lost Planet: The First Voyage 2', 'Jane West'), get('Lost Planet: The Last Voyage', 'Jane West'),
        get('The City The Great Escape - A Study Guide', 'Jane West')])) assert.equal(cover, null);
      assert.equal(images.length, 4);
    });
  });

  await test('uncredited searches require a distinctive complete title and a unique catalog author', async () => {
    const docs = [
      { title: 'Dune', author_name: ['Frank Herbert'], cover_i: 210 },
      { title: 'A Long Walk Through The City', author_name: ['Jane West'], cover_i: 211 },
      { title: 'Our Voyage Across the Ocean', author_name: ['Mary Reed'], cover_i: 212 },
      { title: 'Our Voyage Across the Ocean', author_name: ['Amy Moore'], cover_i: 213 },
      { title: 'The Lost Years of Mary Taylor, Book 2', author_name: ['Jane West'], cover_i: 214 }
    ];
    const images = [];
    await withService({
      resolveOpenLibraryIdentity: (input, options) => resolveOpenLibraryIdentity(input, {
        ...options, lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }], fetchImpl: async () => Response.json({ docs })
      }),
      fetchImpl: async url => { images.push(new URL(url).pathname); return responseFor(jpegFixture()); }
    }, async service => {
      const signal = new AbortController().signal;
      const cover = title => service.resolve(service.register({source: 'audiobook', title}, { signal }).key, { thumbnail: true });
      const result = await Promise.all(['A Long Walk Through the City', 'Dune', 'Our Voyage Across the Ocean',
        'The Lost Years of Mary Taylor', 'The Lost Years of Mary Taylor, Book 3'].map(cover));
      assert.deepEqual(result.map(Boolean), [true, false, false, false, false]);
      assert.deepEqual(images, ['/b/id/211-M.jpg']);
    });
  });

  await test('a broken local edition jacket falls back to the work it belongs to, independent of other editions', async () => {
    const paths = [], controller = new AbortController();
    await withService({
      resolveOpenLibraryIdentity: (input, options) => resolveOpenLibraryIdentity(input, {
        ...options, lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }],
        fetchImpl: async () => Response.json({ docs: [{ title: 'The Silver Chair', author_name: ['C. S. Lewis'], cover_i: 401,
          editions: { docs: [{ title: 'Silvertronen', cover_i: 402 }] } }] })
      }),
      fetchImpl: async url => {
        const p = new URL(url).pathname;
        paths.push(p);
        return responseFor(p.includes('402') ? Buffer.alloc(50) : jpegFixture());
      }
    }, async service => {
      const { key } = service.register({ source: 'audiobook', title: 'Silvertronen', author: 'C.S. Lewis' }, { signal: controller.signal });
      assert(await service.resolve(key, { thumbnail: true }));
      assert.deepEqual(paths, ['/b/id/402-M.jpg', '/b/id/401-M.jpg']);
      assert(await service.resolve(key));
      assert.equal(paths.at(-1), '/b/id/401-L.jpg');
    });
  });

  await test('a scan can yield to one stronger jacket and the selected image survives cache hits and import', async () => {
    for (const outcome of ['strong', 'weak', 'failed', 'unknown', 'original']) {
      const paths = [];
      await withService({
        resolveOpenLibraryIdentity: async () => ({ confidence: { level: 'high' }, coverId: 201, alternateCoverId: 202 }),
        inspectVisualQuality: async file => {
          const first = (await fs.readFile(file))[2] === 1;
          if (!first && outcome === 'unknown') return { status: 'unknown' };
          return { status: 'measured', lowInformation: false, preferAlternative: first ? outcome !== 'original' : outcome === 'weak' };
        },
        fetchImpl: async url => {
          const path = new URL(url).pathname;
          paths.push(path);
          const bytes = jpegFixture();
          bytes[2] = path.includes('201-') ? 1 : 2;
          if (bytes[2] === 2 && outcome === 'failed') return new Response(null, { status: 503 });
          return responseFor(bytes, String(url));
        }
      }, async (service, dir) => {
        const { key } = service.register({ source: 'audiobook', title: 'The Long Road', author: 'Ed Stone' },
          { signal: new AbortController().signal, manual: true });
        const expected = outcome === 'strong' ? 2 : 1;
        const preview = () => service.resolve(key, { thumbnail: true });
        const pair = await Promise.all([preview(), preview()]);
        assert.deepEqual(pair.map(p => p.buffer[2]), [expected, expected], outcome);
        assert.equal((await preview()).buffer[2], expected);
        assert.equal((await service.cachedThumbnail(key)).buffer[2], expected);
        assert.equal((await fs.readdir(dir)).length, 1, 'no rejected candidate or partial file remains');
        assert.equal((await service.resolve(key)).buffer[2], expected);
        assert.deepEqual(paths, ['/b/id/201-M.jpg', ...(outcome === 'original' ? [] : ['/b/id/202-M.jpg']),
          '/b/id/20' + expected + '-L.jpg']);
      });
    }
  });

  await test('a valid local edition keeps its jacket when the parent title differs', async () => {
    const images = [];
    await withService({
      resolveOpenLibraryIdentity: (input, options) => resolveOpenLibraryIdentity(input, {
        ...options, lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }],
        fetchImpl: async () => Response.json({ docs: [{ title: 'The Blue Cycle', author_name: ['Ada Hunt'], cover_i: 400,
          editions: { docs: [{ title: 'Blue Cycle Book 2', cover_i: 401 }] } }] })
      }),
      inspectVisualQuality: async () => ({ status: 'measured', preferAlternative: images.length === 1 }),
      fetchImpl: async url => { images.push(new URL(url).pathname); return responseFor(jpegFixture(), String(url)); }
    }, async service => {
      const { key } = service.register({ source: 'audiobook', title: 'Blue Cycle Book 2', author: 'Ada Hunt' },
        { manual: true, signal: new AbortController().signal });
      assert(await service.resolve(key, { thumbnail: true }));
      assert.deepEqual(images, ['/b/id/401-M.jpg']);
    });
  });

  await test('a weak shared author image needs an edition of the same verified work', async () => {
    for (const change of [{}, { key: '/works/OL2W' }, { subtitle: 'Book 3' }, { author_name: ['Other Writer'] }]) {
      const calls = [], images = [];
      const work = { title: 'An Island in the Wind', author_name: ['Ada Hunt'], key: '/works/OL1W', cover_i: 203 };
      await withService({
        resolveOpenLibraryIdentity: (input, options) => resolveOpenLibraryIdentity(input, {
          ...options, lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }],
          fetchImpl: async url => {
            const query = new URL(url).searchParams.get('q');
            calls.push(query);
            const edition = { title: work.title, cover_i: 204, subtitle: change.subtitle };
            return Response.json({ docs: query.startsWith('author:') ? [work] : [{
              ...work, key: change.key || work.key, author_name: change.author_name || work.author_name, editions: { docs: [edition] }
            }] });
          }
        }),
        inspectVisualQuality: async () => ({ status: 'measured', preferAlternative: images.length === 1 }),
        fetchImpl: async url => {
          images.push(new URL(url).pathname);
          return responseFor(jpegFixture(), String(url));
        }
      }, async service => {
        const { key } = service.register({ source: 'audiobook', title: work.title, author: 'Ada Hunt' },
          { byAuthor: true, signal: new AbortController().signal, manual: true });
        assert(await service.resolve(key, { thumbnail: true }));
        assert.equal(calls.length, 2);
        assert.deepEqual(images, Object.keys(change).length ? ['/b/id/203-M.jpg'] : ['/b/id/203-M.jpg', '/b/id/204-M.jpg']);
      });
    }
  });

  await test('existing audiobook previews keep good jackets and repair old scans without discarding the only copy', async () => {
    for (const [prefix, mode] of [['thumbnail|', 'keep'], ['thumbnail|', 'repair'], ['thumbnail|', 'offline'],
      ['thumbnail:v2|', 'keep'], ['thumbnail:v2|', 'repair'], ['thumbnail:v2|', 'offline']]) {
      let calls = 0;
      await withService({
        inspectVisualQuality: async file => ({ status: 'measured', preferAlternative: (await fs.readFile(file))[2] === 1 }),
        resolveOpenLibraryIdentity: async () => {
          calls++;
          return mode === 'offline' ? null : { confidence: { level: 'high' }, coverId: 302 };
        },
        fetchImpl: async url => responseFor(jpegFixture(), String(url))
      }, async (service, dir) => {
        const { key } = service.register({ source: 'audiobook', title: 'An Old Book', author: 'S. Hunt' },
          { manual: true, signal: new AbortController().signal });
        const legacy = require('crypto').createHash('sha256').update(prefix + key).digest('hex').slice(0, 32);
        const bytes = jpegFixture();
        bytes[2] = mode === 'keep' ? 3 : 1;
        await fs.writeFile(path.join(dir, legacy + '.img'), bytes);
        for (let i = 0; i < 2; i++) {
          const preview = await service.resolve(key, { thumbnail: true });
          assert.equal(preview.buffer[2], mode === 'repair' ? 7 : bytes[2]);
          assert.deepEqual(await fs.readFile(preview.filePath), preview.buffer);
        }
        assert.equal(calls, mode === 'keep' ? 0 : 1);
        assert.equal((await fs.readdir(dir)).length, 1);
      });
    }
  });

  await test('pending jacket batches stop on disconnect and disclose no posters or download credentials', async () => {
    const queries = [], controller = new AbortController();
    await withService({
      resolveOpenLibraryIdentity: (input, options) => resolveOpenLibraryIdentity(input, {
        ...options, lookupImpl: async () => [{address: '8.8.8.8', family: 4}],
        fetchImpl: async url => {
          queries.push(String(url));
          return Response.json({ docs: [] });
        }
      })
    }, async service => {
      const keys = Array.from({length: 11}, (_, index) => service.register({
        source: 'audiobook', title: 'The Voyage to Mars Volume ' + index, author: 'Mira Reed',
        file: 'private-download', token: 'private-token'
      }, {signal:controller.signal}).key);
      const results = await Promise.all(keys.map(key => service.resolve(key, {thumbnail: true})));
      assert(results.every(r => r === null));
      assert(queries.length >= 2 && queries.length <= 3);
      assert(queries.every(q => q.length < 2048 && !q.includes('private')));
      const after = service.register({source:'audiobook', title:'The Voyage to Venus', author:'Mira Reed'},
        {signal:controller.signal}).key;
      const count = queries.length;
      const pending = service.resolve(after, {thumbnail:true});
      controller.abort();
      assert.equal(await pending, null);
      assert.equal(queries.length, count);
    });
  });

  await test('a broken bookstore poster can recover by exact ISBN, editor and edition with no private fields', async () => {
    const isbn = '9780916366377';
    const coverUrl = 'https://prodimage.images-bn.com/pimages/' + isbn + '_p0_v1_s1200x630.jpg';
    const title = 'The Prize X: Best of the Presses';
    const edition = { title, subtitle: '1985-86 (The Prize)', isbn: [isbn], language: ['eng'] };
    const record = { title: title + ', 1985-1986', author: 'ed. Bill Henderson', language: 'en', coverUrl };
    for (const [name, item, changes, expected] of [
      ['exact published edition', {}, {}, true],
      ['other year', {}, { subtitle: '1985-87 (The Prize)' }, false],
      ['different volume', {}, { title: title.replace(' X', ' IX') }, false],
      ['different ISBN', {}, { isbn: ['9780141439518'] }, false],
      ['different credit', { author: 'Other Writer' }, {}, false],
      ['unknown writer', { author: '' }, {}, false],
      ['different language', { language: 'fr' }, {}, false],
      ['invalid checksum', { coverUrl: coverUrl.replace(isbn, '9780916366378') }, {}, false],
      ['unrelated host', { coverUrl: coverUrl.replace('images-bn.com', 'images-bn.com.example') }, {}, false],
      ['tracking parameter', { coverUrl: coverUrl + '?token=private' }, {}, false],
      ['image placeholder', {}, {}, false],
      ['redirected thumbnail', {}, {}, false],
      ['automatic lookup', {}, {}, false]
    ]) {
      const requests = [];
      await withService({
        fetchImpl: async url => {
          const u = new URL(url);
          requests.push(u);
          if (u.hostname === 'openlibrary.org') return Response.json({ docs: [{
            title, author_name: ['Bill Henderson'], editions: { docs: [{ ...edition, ...changes }] }
          }] });
          if (u.hostname !== 'books.google.com') return new Response(null, { status: 404 });
          if (name === 'redirected thumbnail') return redirectResponse('https://covers.example/fake.jpg');
          const image = jpegFixture();
          if (name === 'image placeholder') Buffer.from('89504e470d0a1a0a', 'hex').copy(image);
          return responseFor(image, u.href);
        }
      }, async service => {
        const { key } = service.register({ source: 'audiobook', ...record, ...item },
          { signal: new AbortController().signal, manual: name !== 'automatic lookup' });
        assert.equal(!!(await service.resolve(key, { thumbnail: true })), expected, name);
        const [poster, lookup, image] = requests;
        assert.equal(poster.href, item.coverUrl || coverUrl);
        if (lookup) assert.equal(lookup.searchParams.get('q'), 'isbn:' + isbn);
        if (expected) assert.equal(image?.href, 'https://books.google.com/books/content?vid=ISBN' + isbn + '&printsec=frontcover&img=1&zoom=1');
        if (!expected && !['redirected thumbnail', 'image placeholder'].includes(name)) assert(!image, name);
        if (['automatic lookup', 'invalid checksum', 'unrelated host', 'tracking parameter'].includes(name)) assert(!lookup, name);
        assert(requests.length <= 3, name);
      });
    }
  });

  await test('a failed medium image can fall back to the large image without a new search', async () => {
    const paths = [];
    await withService({
      resolveOpenLibraryIdentity: async () => ({ confidence: { level: 'high' }, coverId: 234 }),
      fetchImpl: async url => {
        paths.push(new URL(url).pathname);
        return responseFor(String(url).includes('-M.jpg') ? Buffer.alloc(50) : jpegFixture());
      }
    }, async service => {
      const { key } = service.register({ source: 'audiobook', title: 'A Book', author: 'An Author' });
      assert.ok(await service.resolve(key, { thumbnail: true }));
      assert.ok(await service.resolve(key));
      assert.deepEqual(paths, ['/b/id/234-M.jpg', '/b/id/234-L.jpg']);
    });
  });

  await test('uses the provider cover before a title guess from Google Books', async () => {
    let guesses = 0;
    let identityTimeout = 0;
    await withService({
      fetchImpl: async url => responseFor(jpegFixture(), String(url)),
      fetchCoverFromGoogleBooks: async () => { guesses += 1; return false; },
      resolveOpenLibraryIdentity: async (_input, { timeoutMs }) => {
        identityTimeout = timeoutMs;
        return { confidence: { level: 'low' } };
      }
    }, async service => {
      const registered = service.register({
        source: 'zlibrary', hash: 'zlib-thumb', title: 'Thumbnail Book', author: 'Known Author',
        coverUrl: 'https://covers.z-library.test/thumb.jpg'
      });
      assert.ok(await service.resolve(registered.key));
      assert.strictEqual(guesses, 0);
      assert.ok(identityTimeout <= 2500, 'a book that has a cover does not wait long for a better one');
    });
  });

  await test('matches an audiobook filename missing a possessive apostrophe only for the same title and author', async () => {
    for (const apostrophe of ["'", '’']) {
      const doc = {
        title: 'The Cartographer' + apostrophe + 's Hidden Atlas',
        author_name: ['Jane Evans'],
        cover_i: 109465
      };
      await withService({
        resolveOpenLibraryIdentity: input => resolveOpenLibraryIdentity(input, {
          lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }],
          fetchImpl: async () => ({ ok: true, json: async () => ({ docs: [doc] }) })
        }),
        fetchImpl: async url => {
          assert.match(String(url), /covers\.openlibrary\.org\/b\/id\/109465-L\.jpg/);
          return responseFor(jpegFixture());
        }
      }, async service => {
        const cover = (title, author = 'Jane Evans') =>
          service.resolve(service.register({ source: 'audiobook', title, author }).key);
        assert.equal(await cover('The Cartographers Hidden Journal'), null);
        assert.equal(await cover('The Cartographers Hidden Atlas', 'Morgan Field'), null);
        assert.equal((await cover('The Cartographers Hidden Atlas'))?.contentType, 'image/jpeg');
      });
    }
  });

  await test('uses a high-confidence Open Library search cover id directly', async () => {
    let remoteFetches = 0;
    await withService({
      fetchImpl: async url => {
        remoteFetches += 1;
        assert.match(String(url), /covers\.openlibrary\.org\/b\/id\/109465-L\.jpg/);
        return responseFor(jpegFixture(), String(url));
      },
      resolveOpenLibraryIdentity: async () => ({
        confidence: { level: 'high' },
        openLibraryWorkKey: '/works/OLSKETCHESW',
        coverId: 109465
      })
    }, async service => {
      const registered = service.register({
        source: 'annas', hash: 'edition-cover-id', title: 'Book of Sketches', author: 'Jack Kerouac'
      });
      assert.ok(await service.resolve(registered.key));
      assert.strictEqual(remoteFetches, 1);
    });
  });

  await test('uses an ISBN without fetching an unsafe supplied URL', async () => {
    let remoteFetches = 0;
    let isbnFetches = 0;
    await withService({
      fetchImpl: async () => { remoteFetches += 1; return responseFor(jpegFixture()); },
      fetchCoverByISBN: async (_isbn, outputPath) => {
        isbnFetches += 1;
        await fs.writeFile(outputPath, jpegFixture());
        return true;
      }
    }, async service => {
      const registered = service.register({
        source: 'annas', hash: 'edition-4', title: 'ISBN Book', author: 'Author',
        coverUrl: 'https://127.0.0.1/private.jpg', isbn: ['978-1-234-56789-7']
      });
      assert.ok(await service.resolve(registered.key));
      assert.strictEqual(remoteFetches, 0);
      assert.strictEqual(isbnFetches, 1);
    });
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
