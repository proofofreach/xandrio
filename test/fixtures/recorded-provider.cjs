'use strict';

// Preloaded into an isolated test server. Exercise the normal DNS, redirect,
// size, abort and JSON handling. No call in this fixture can hit TorBox.
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const remote = require('../../lib/remote-fetch');
const original = remote.requestRemote;
const dir = process.env.DATA_DIR;
const key = 'only-a-test-torbox-key';
// requestdl can return the account key itself as a TorBox CDN token.
const delivery = 'https://node.region.tb-cdn.earth/dld/462871d9-bcf0-47f8-8336-2574199a096d?token=' + key;
const hash = 'a'.repeat(40);
const miss = 'b'.repeat(40);
const atlas = 'd'.repeat(40);
const fountainhead = 'e'.repeat(40);
const requestTitles = ['Desolation Angels', 'Tristessa', 'The Subterraneans', 'Big Sur',
  'Doctor Sax', 'On the Road', 'The Sea Is My Brother', 'Visions of Cody', 'The Town and the City', 'The Dharma Bums'];
const requestHash = index => (index + 8).toString(16).padStart(40, '0');
const listingId = page => 'abb:' + Buffer.from(page).toString('base64');
const selectedPage = 'https://audiobookbay.lu/abss/kerouac-bigsur/';
const creditPage = 'https://audiobookbay.lu/abss/album-credit/';
const creditTitle = 'Readings on the Beat Generation';
const creditPoster = 'http://ecx.images-amazon.com/images/I/51STORY123X._AA200_.jpg';
const streamTracker = 'udp://first.example:6969/announce';
const pageTracker = 'https://backup.example/announce';
const authorTitles = ['The Fountainhead', 'Atlas Shrugged', 'Anthem', 'We the Living',
  'The Romantic Manifesto', 'The Virtue of Selfishness', 'Capitalism', 'For the New Intellectual'];
const names = ['The Quiet City - Mira Reed', 'The Quiet City - Other Author', 'The Quiet City 2 - Mira Reed',
  'The Quiet City (Abridged) - Mira Reed', 'The Quiet City - Mira Reed', 'The Quiet City - Mira Reed',
  'The Quiet City [AI Narration] - Mira Reed', 'An unrelated work - John Reed'];
const readerBook = 'Harry Potter and the Order of the Phoenix';
const lewis = ['The Great Divorce', 'Mere Christianity', 'Screwtape Letters', 'Space Trilogy',
  'The Abolition of Man', 'The Problem of Pain', 'Perelandra', 'The Four Loves', 'That Hideous Strength'];
function indexedJackets(mode) {
  if (mode === 'reader-jackets-duplicate') return [
    'On the Road - Jack Kerouac', 'Visions of Gerard - Jack Kerouac', 'Readings by Jack Kerouac on the Beat Generation'
  ];
  if (mode === 'reader-jackets-posters') return ['The Passion of Ayn Rand, by Barbara Branden'];
  if (mode === 'reader-jackets-audible') return [
    'A Hanging - George Orwell', 'TMS World of George Orwell', 'The Black River - John Mills',
    'The Missing Edition - John Mills', 'Some Very Long Title', 'The Last Letter - John Mills',
    'A Bad Image - John Mills', 'Proxy Failure - John Mills', 'The Four Loves - C.S. Lewis'
  ];
  if (mode === 'reader-jackets-credits') return [
    'Andy Weir - Project Hail Mary',
    'George Orwell - 1984 reader Andrew Wincott m4b',
    '1984 by George Orwell',
    '1984.George.Orwell.Audiobook.MP3-JD07',
    '1984 (George Orwell)',
    'The Hobbit by J.R.R. Tolkien',
    'JRR Tolkien - The Hobbit',
    'The Hobbit Complete and unabridged',
    'The Hobbit - NPR Audio Drama',
    'The Other Book by Jane Ward',
    'The Other Book by James Palmer',
    'The Other Book',
    'Silent Lake - Winter Rain',
    'Frankenstein by Mary Shelley - BBC Radio'
  ];
  if (mode === 'reader-jackets-originals') return [
    'C.S. Lewis - Prins Narnia', 'Caspian prins av Narnia, C.S Lewis',
    'C.S. Lewis - Drottning Havet', 'C.S. Lewis - Prins Norden', 'C.S. Lewis - Valter prins av Norden',
    'C.S. Lewis - Prins Fjorden', 'C.S. Lewis - Axel prins av Fjorden',
    'C.S. Lewis - Velho ja leijona - Äänikirja (Finnish)',
    'C.S. Lewis - Prinssi Kaspian - Äänikirja (Finnish)',
    'Väärä kirja, CS Lewis',
    'Kung Caspian och Skeppet Gryingen, CS Lewis (Narnia)',
    'Narnia.CS.Lewis.Complete.ENG.128kbps',
    'CS Lewis - Le livre bleu',
    'CS Lewis - Un autre titre',
    'CS Lewis - Sagan om havet (del 1)',
    'CS Lewis - Sagan om havet (del 2)',
    'CS Lewis - Havet del II - Stormen',
    'CS Lewis - Fel serie del II - Stormen',
    'CS Lewis - Island Cycle',
    'CS Lewis - Desert Cycle'
  ];
  if (mode === 'reader-jackets-bare' || mode === 'reader-jackets-pending') return [
    'CS Lewis Out of the Silent Planet - The Space Trilogy - book 1',
    'Perelandra CS Lewis',
    'CS Lewis - El le&oacute;n, la bruja y el ropero [audible]',
    'CS Lewis - The tales of Narnia',
    'CS Lewis That Hideous Strength - The Space Trilogy - book 3',
    'CS Lewis Perelandra - The Space Trilogy - book 2',
    'Silvertronen, CS Lewis (Narnia)',
    'CS Lewis - A Lost Radio Interview'
  ];
  // Exercise both spellings of the initials, keeping the browser's warmed
  // thumbnails separate from the API test's cold requests after restart.
  const scroll = mode === 'reader-jackets-scroll';
  return lewis.slice(0, scroll ? lewis.length : 4).map((title, i) => i === 8
    ? "C. S. Lewis' " + title : (scroll ? 'C. S. Lewis' : 'C.S. Lewis') + ' - ' + title +
    (i < 2 ? ' - iTunes AudioBook' : i === 2 ? ' (Read by John Cleese)' : ''));
}
const readerZip = 'Harry Potter 1-7 Read by Stephen Fry Enhanced Edition - J.K. Rowling';
const readerSet = 'Harry Potter 1-7 UK Studio Collection reader Stephen Fry m4b';
const readerFiles = () => {
  const folder = 'J K Rowling - Harry Potter 1-7 Stephen Fry UK Studio Collection m4b/';
  const titles = ['Philosophers Stone', 'Chamber of Secrets', 'Prisoner of Azkaban', 'Goblet of Fire',
    'Order of the Phoenix', 'Half-Blood Prince', 'Deathly Hallows'];
  return [{ id: 0, name: folder + readerSet + '.txt', size: 1092 }, ...titles.map((name, i) => ({
    id: i + 1, name: folder + 'Harry Potter and the ' + name + ', Book ' + (i + 1) + ' (Unabridged).m4b', size: size('voice.m4b')
  })).reverse()];
};
const size = name => fs.statSync(path.join(dir, name)).size;
const download = (id, name, files) => ({
  id, name, hash: id === 42 ? hash : 'c'.repeat(40), download_finished: true, download_present: true, files
});
const single = () => download(42, names[0], [
  { id: 0, name: 'The Quiet City.m4b', size: size('voice.m4b') },
  { id: 1, name: 'cover.jpg', size: 500 }
]);
const dune = () => download(42, 'Dune Series - Frank Herbert',
  ['Dune', 'Dune Messiah', 'Children of Dune', 'God Emperor of Dune', 'Heretics of Dune', 'Chapterhouse: Dune']
    .flatMap((title, i) => ['m4b', 'epub'].map((ext, j) => ({ id: i + 1 + j * 10,
      name: 'Set/' + (i + 1) + ' - ' + title + '.' + ext, size: j ? 2000 : size('voice.m4b') }))).reverse());
const seriesName = 'The Complete Quiet City - Mira Reed';
const series = () => download(42, seriesName, [
  { id: 6, name: 'Set/2. Quiet City and the Sea Pt 2.m4b', size: size('second.m4b') },
  { id: 5, name: 'Set/1. Quiet City and the River.m4b', size: 1500 * 1024 ** 2 },
  { id: 3, name: 'Set/2. Quiet City and the Sea Pt. 1.m4b', size: size('voice.m4b') },
  { id: 4, name: 'Set/3. Quiet City and the Mystery of the Silver Moon.m4b', size: 1300 * 1024 ** 2 }
]);
const multiple = () => download(13, 'Along the River - Mira Reed [MP3]', [10, 2, 1].map((n, id) =>
  ({ id, name: `River/Chapter ${n}.mp3`, size: size('voice.mp3') })));
const json = data => Response.json({ success: true, data });
function listenBook(mode) {
  const m4b = mode.includes('m4b');
  const tracks = mode.includes('parts') ? 12 : 1;
  const title = m4b ? 'The Quiet City' : tracks > 1 ? 'Along the River'
    : mode.includes('large') ? 'In the Mountains' : 'The Long Trail';
  const ext = m4b ? 'm4b' : 'mp3';
  const bytes = size('voice.' + ext);
  return { ...download(42, title + ' - Mira Reed', Array.from({ length: tracks }, (_, id) => ({
    id, name: title + (tracks === 1 ? '' : ' - Chapter ' + (id + 1)) + '.' + ext, size: bytes
  }))), download_type: 'torrent' };
}
function trace(value) { fs.appendFileSync(path.join(dir, 'requests'), value + '\n'); }
async function held(name, signal) {
  trace('waiting ' + name);
  try {
    while (!fs.existsSync(path.join(dir, 'release-' + name))) await delay(10, null, { signal });
  } catch (err) {
    trace('cancelled ' + name);
    throw err;
  }
}

function rangedAudio(file, headers, signal, mode) {
  const bytes = fs.statSync(file).size;
  const index = /^listen-m4b-index-(\d+)-hold$/.exec(mode);
  const range = new Headers(headers).get('range');
  const match = /^bytes=(\d+)-(\d+)$/.exec(range);
  if (range) assertRange(match);
  const partial = match && mode !== 'range-ignored';
  const start = partial ? Number(match[1]) : 0, end = partial ? Number(match[2]) : bytes - 1;
  const tag = '"voice-1"';
  function assertRange(m) {
    if (!m || Number(m[1]) > Number(m[2]) || Number(m[2]) >= bytes) throw new Error('Invalid range');
  }
  trace('bytes ' + (partial ? start + '-' + end : 'full'));
  if (start && ![new Headers(headers).get('if-match'), new Headers(headers).get('if-range')].includes(tag)) {
    throw new Error('Missing file validator');
  }
  if (start && mode === 'range-busy') return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
  if (start && mode === 'range-expired') return new Response(null, { status: 403 });
  if (partial && mode === 'range-unsupported') return new Response(null, { status: 416 });
  async function* transfer() {
    if (mode === 'range-hold' && start) await held('transfer', signal);
    const stream = fs.createReadStream(file, { start, end, highWaterMark: 128 * 1024, signal });
    let sent = 0;
    for await (const chunk of stream) {
      // A front index can be larger than the first seconds of audio.
      if (index && start + sent > Number(index[1])) await held('listen', signal);
      if (mode.startsWith('listen-') && mode.endsWith('-hold') && start + sent >= 2 * 1024 ** 2 &&
          start + sent < bytes - 1024 ** 2) await held(mode === 'listen-parts-second-hold' ? 'second' : 'listen', signal);
      // Let the first seconds decode, then break a later AAC packet.
      if (mode === 'listen-m4b-damaged-hold' && start + sent >= 2 * 1024 ** 2 &&
          start + sent < 3 * 1024 ** 2) chunk.fill(0xff);
      if (mode === 'range-short' && start && sent + chunk.length > end - start) return;
      // Model a bandwidth-limited connection, not a delay per file.
      if (mode === 'timed-media' || mode.startsWith('listen-')) {
        await delay(chunk.length / (2 * 1024 ** 2) * 1000, null, { signal });
      }
      sent += chunk.length;
      yield chunk;
    }
  }
  return new Response(transfer(), { status: partial ? 206 : 200, headers: {
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes', ETag: mode === 'range-weak' ? 'W/' + tag : mode === 'range-changed' && start ? '"voice-2"' : tag,
    ...(partial ? { 'Content-Range': 'bytes ' + (mode === 'range-wrong' && start ? start - 1 : start) + '-' + end + '/' + bytes } : {})
  } });
}
async function reply(url, { headers, method, body, signal, dispatcher }) {
  const mode = fs.readFileSync(path.join(dir, 'mode'), 'utf8');
  const preset = url.hostname === 'audiobookbay-stremio.obamarama.workers.dev';
  const route = preset ? '/private' + url.pathname : url.pathname.replace('/v1/api/', '');
  const auth = new Headers(headers).get('authorization');
  trace(`${method} ${url.hostname} ${route}`);
  if (mode === 'reader-held' || mode === 'request-held') await held(mode, signal);
  if (mode.startsWith('timed-') || mode === 'reader-timed') {
    const ms = route === 'downloads/search' ? 310 : route.includes('/catalog/') ? 100 :
      route.includes('/stream/') ? mode === 'timed-tail' && route.endsWith('author%3A7.json') ? 4800 : 70 :
      route === 'torrents/checkcached' ? 250 : url.hostname === 'jackets.example' ? 45 : 0;
    if (ms) await delay(ms, null, { signal });
  }
  if (url.hostname !== 'api.torbox.app' && (auth || (decodeURIComponent(url.href).includes(key) && url.href !== delivery))) {
    trace('LEAK'); throw new Error('TorBox credential forwarded');
  }
  if (mode === 'reader-jackets-duplicate' && url.href === creditPage) {
    if (method !== 'GET' || body || new Headers(headers).get('accept') !== 'text/html' ||
        new Headers(headers).has('cookie') || new Headers(headers).has('referer')) {
      trace('LEAK'); throw new Error('Unsafe listing lookup');
    }
    return new Response('<div class="post"><div class="postTitle"><h1>' + creditTitle + '</h1></div>' +
      '<div class="postContent"><div class="center"><p class="center"><a><img src="' + creditPoster +
      '" alt="' + creditTitle + ' "></a></p></div><p><span></span></p><p>Jack Kerouac(Author)<br>Readings</p>' +
      '<div class="des"><a href="https://audio.example/never">Audio</a></div></div></div>',
    { headers: { 'Content-Type': 'text/html' } });
  }
  if (url.hostname === 'api.audible.com' || url.hostname === 'm.media-amazon.com') {
    const leak = () => { trace('LEAK'); throw new Error('Unapproved Audible request'); };
    if (dispatcher.proxy !== 'http://cover-proxy.example:8888' || method !== 'GET' ||
        url.protocol !== 'https:' || new Headers(headers).has('cookie')) leak();
    if (url.hostname === 'm.media-amazon.com') {
      if (mode === 'reader-jackets-duplicate' && !url.search && route === '/images/I/51STORY123X._SL500_.jpg') {
        return new Response(fs.readFileSync(path.resolve(__dirname, '../../public/icon-192.png')));
      }
      if (mode === 'reader-jackets-posters' && !url.search && [
        '/images/I/51ABC1234XL._SL500_.jpg',
        '/images/S/compressed.photo.goodreads.com/books/1567890123i/123456789._SY500_.jpg'
      ].includes(route)) return new Response(fs.readFileSync(path.resolve(__dirname, '../../public/icon-192.png')));
      if (url.search || !/^\/images\/I\/(?:essay|lecture|bad)\._SL500_\.jpg$/.test(route)) leak();
      if (route.includes('/bad.')) return Response.redirect('https://jackets.example/leak.jpg');
      return new Response(fs.readFileSync(path.resolve(__dirname, '../../public/icon-192.png')));
    }
    const params = url.searchParams;
    if (route !== '/1.0/catalog/products' || params.get('response_groups') !== 'contributors,product_attrs,media' ||
        params.get('image_sizes') !== '500' || params.get('num_results') !== '5' ||
        [...params.keys()].some(k => !['title', 'author', 'num_results', 'response_groups', 'image_sizes'].includes(k))) leak();
    if (mode !== 'reader-jackets-audible') return Response.json({ products: [] });
    const title = params.get('title');
    const product = (author, image, content_type = 'Product') => ({
      title, content_type, authors: [{ name: author }], language: 'english',
      product_images: { 500: 'https://m.media-amazon.com/images/I/' + image + '._SL500_.jpg' },
      sample_url: 'https://audio.example/never'
    });
    if (title === 'A Hanging' && params.get('author') === 'George Orwell') {
      return Response.json({ products: [product('Another Writer', 'wrong'), product('George Orwell', 'essay')] });
    }
    if (title === 'The Modern Scholar: World of George Orwell' && !params.has('author')) {
      return Response.json({ products: [product('Professor Michael Shelden', 'lecture', 'Lecture')] });
    }
    if (title === 'Some Very Long Title') return Response.json({ products: [product('Jane Hill', 'one'), product('John Doe', 'two')] });
    if (params.get('author') !== 'John Mills') leak();
    if (title === 'The Black River') return Response.json({ products: [product('Other Writer', 'wrong')] });
    if (title === 'The Missing Edition') return Response.json({ products: [product('John Mills', 'podcast', 'Podcast')] });
    if (title === 'The Last Letter') return Response.json({ products: [
      { ...product('John Mills', 'wrong'), product_images: { 500: 'https://jackets.example/leak.jpg' } }
    ] });
    if (title === 'A Bad Image') return Response.json({ products: [product('John Mills', 'bad')] });
    if (title === 'Proxy Failure') throw new Error('Proxy down');
    leak();
  }
  const legacyImageHost = /(?:^|\.)(?:ssl-)?images-amazon\.com\.?$/.test(url.hostname);
  if (dispatcher.proxy || legacyImageHost || url.hostname === 'audio.example' ||
      route === '/leak.jpg' || route === '/images/default_cover.jpg') trace('LEAK');
  if (mode === 'reader-jackets-posters') {
    if (url.hostname === 'prodimage.images-bn.com') return new Response(null, { status: 404 });
    if (url.hostname === 'openlibrary.org') {
      const q = url.searchParams.get('q');
      if (q === 'isbn:9780916366377') return Response.json({ docs: [{
        author_name: ['Bill Henderson'], editions: { docs: [{ title: 'The Pushcart Prize X: Best of the Small Presses',
          subtitle: '1985-86 (Pushcart Prize)', isbn: ['9780916366377'] }] }
      }] });
      if (q?.includes('The Passion of Ayn Rand')) return Response.json({ docs: [{
        title: 'The Passion of Ayn Rand', author_name: ['Barbara Branden'], cover_i: 871,
        editions: { docs: [{ title: 'The Passion of Ayn Rand', cover_i: 872 }] }
      }] });
    }
    // A mostly white title page, then a visually distinct edition jacket.
    const scan = url.hostname === 'covers.openlibrary.org' && route === '/b/id/871-M.jpg';
    if (scan || (url.hostname === 'covers.openlibrary.org' && route === '/b/id/872-M.jpg') ||
        url.href === 'https://books.google.com/books/content?vid=ISBN9780916366377&printsec=frontcover&img=1&zoom=1') {
      const pattern = scan ? 'color=white:s=320x480,drawbox=x=30:y=100:w=260:h=14:c=black:t=fill,' +
        'drawbox=x=60:y=370:w=200:h=12:c=black:t=fill' : 'testsrc2=s=320x480';
      return new Response(require('node:child_process').execFileSync('ffmpeg', [
        '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', pattern, '-frames:v', '1', '-f', 'mjpeg', 'pipe:1'
      ]));
    }
  }
  if (mode.startsWith('reader-jackets') && url.hostname === 'query.wikidata.org') {
    const q = url.searchParams.get('query');
    if (!q.includes('"OL1234A"') || /lewis|livre|titre|token|topsecret|private|havet|stormen|island|desert/i.test(q)) {
      trace('LEAK'); throw new Error('Only a public author ID may be used');
    }
    if (q.includes('pq:P1545')) return Response.json({ results: { bindings: [
      { original: { value: 'The Shore' }, number: { value: '1' }, parent: { value: 'The Sea' } },
      { original: { value: 'The Storm' }, number: { value: '2' }, parent: { value: 'The Sea' } }
    ] } });
    return Response.json({ results: { bindings: [
      ['The Blue Book', 'Le livre bleu'], ['The Wrong Book', 'Un autre titre'], ['The Blue Book', 'Un autre titre'],
      ['Prince Caspian', 'Caspian, prins av Narnia', 'sv'], ['The Sea', 'Maria, drottning av Havet', 'sv'],
      ['The Shore', 'Valter, prins av Norden', 'sv'], ['The Sea', 'Karl, prins av Norden', 'sv'],
      ['The Shore', 'Axel, prins av Fjorden', 'sv'],
      ['The Sea', 'Sagan om havet', 'sv'], ['The Shore', 'Sagan om havet', 'sv'],
      ['The Sea', 'Havet', 'sv'], ['The Storm', 'Stormen', 'sv']
    ].map(([original, translated, lang = 'fr']) => ({ original: { value: original }, translated: { value: translated, 'xml:lang': lang } })) } });
  }
  if (mode === 'reader-jackets-originals' && url.hostname === 'openlibrary.org' && route === '/api/books') {
    const books = {
      OL11M: ['Velho ja leijona', 'The Lion, the Witch and the Wardrobe'],
      OL12M: ['Prinssi Kaspian', 'Prince Caspian'],
      OL13M: ['Väärä kirja', 'The Great Divorce']
    };
    const ids = url.searchParams.get('bibkeys').split(',');
    return Response.json(Object.fromEntries(ids.map(id => {
      const edition = id.slice(5);
      const [title, original] = books[edition];
      return [id, { details: { key: '/books/' + edition, title, work_titles: [original],
        authors: [{ name: edition === 'OL13M' ? 'Other Author' : 'C. S. Lewis' }] } }];
    })));
  }
  if (mode.startsWith('reader-jackets') && url.hostname === 'openlibrary.org' && route === '/search.json') {
    const q = url.searchParams.get('q');
    if (mode === 'reader-jackets-credits') {
      const docs = [
        ['Project Hail Mary', 'Andy Weir', 840], ['1984', 'George Orwell', 841],
        ['The Hobbit', 'J. R. R. Tolkien', 842], ['The Other Book', 'Jane Ward', 843],
        ['The Other Book', 'James Palmer', 844], ['Silent Lake', 'Winter Rain', 845],
        ['Winter Rain', 'Silent Lake', 846], ['Frankenstein', 'Mary Shelley', 847, 'or, The Modern Prometheus'],
        ['Frankenstein', 'Mary Shelley', 848]
      ].filter(([title, by]) => q.includes('title:"' + title + '"') || q.includes('author:"' + by + '"'));
      const series = [];
      if (q.includes('Dawn of the Dreadfuls')) series.push({
        title: 'Pride and Prejudice and Zombies', subtitle: 'Dawn of the Dreadfuls', author_name: ['Steve Hockensmith'], cover_i: 851
      });
      if (q.includes('title:"The Battle of Corrin"')) series.push({
        title: 'The Battle of Corrin', author_name: ['Kevin J. Anderson', 'Brian Herbert'], cover_i: 852,
        editions: { docs: [{ title: 'The Battle of Corrin (Legends of Dune, Book 3)', cover_i: 853 }] }
      });
      return Response.json({ docs: docs.map(([title, by, cover_i, subtitle]) => ({ title, subtitle, author_name: [by], cover_i })).concat(series) });
    }
    const extra = q.startsWith('author:') ? [] : [
      ...['Velho ja leijona', 'Prinssi Kaspian', 'Väärä kirja'].map((title, i) => ({
        title, author_name: ['C. S. Lewis'], editions: { docs: [{ title, key: '/books/OL' + (11 + i) + 'M' }] }
      })),
      { title: 'The Voyage of the Dawn Treader', author_name: ['C. S. Lewis'],
        editions: { docs: [{ title: 'Kung Caspian och skeppet Gryningen', cover_i: 830 }] } },
      { title: 'Prince Caspian', author_name: ['C. S. Lewis'],
        editions: { docs: [{ title: 'Caspian, prins av Narnia', language: ['swe'], cover_i: 838 }] } },
      { title: 'The Sea', author_name: ['C. S. Lewis'],
        editions: { docs: [{ title: 'Axel, prins av Fjorden', language: ['swe'], cover_i: 839 }] } },
      { title: 'The Tales of Narnia', author_name: ['C. S. Lewis'], cover_i: 821 },
      { title: 'The Lion, the Witch and the Wardrobe', author_name: ['C. S. Lewis'], cover_i: 822,
        editions: { docs: [{ title: 'El Leon, la Bruja y el Ropero (Narnia®)', cover_i: 823 }] } },
      { title: 'The Silver Chair', author_name: ['C. S. Lewis'], cover_i: 824,
        editions: { docs: [{ title: 'Silvertronen', cover_i: 825 }] } },
      { title: 'A Lost Radio Interview', author_name: ['Different Writer'], cover_i: 829 },
      { title: 'The Shore', author_name: ['C. S. Lewis'], cover_i: 827,
        editions: { docs: [{ title: 'Sagan om havet', cover_i: 835 }] } },
      { title: 'C. S. Lewis', author_name: ['C. S. Lewis'], editions: { docs: [
        { title: 'C. S. Lewis: The Desert Novels and Stories Vol. 1: A Boxed Set', cover_i: 828 },
        { title: 'C. S. Lewis: The Island Novels and Stories: A Library of America Boxed Set', cover_i: 837 }
      ] } }
    ];
    return Response.json({ docs: [
      ...extra,
      { title: 'The Blue Book', author_name: ['C. S. Lewis'], cover_i: 834, author_key: ['OL1234A'] },
      { title: 'The Storm', author_name: ['C. S. Lewis'], cover_i: 836 },
      { title: 'The Sea', author_name: ['C. S. Lewis'], cover_i: 826 },
      { title: 'The Lion, the Witch and the Wardrobe', author_name: ['C. S. Lewis'], cover_i: 831 },
      { title: 'Prince Caspian', author_name: ['C. S. Lewis'], cover_i: 832 },
      { title: 'The Chronicles of Narnia', subtitle: 'The Complete Set', author_name: ['C. S. Lewis'], cover_i: 833 },
      { title: 'Out of the Silent Planet', author_name: ['C. S. Lewis'], cover_i: 820 },
      { title: 'Screwtape Letters', author_name: ['C. S. Lewis'] },
      { title: 'Space Trilogy', author_name: ['Another Writer'], cover_i: 999 },
      ...lewis.map((title, i) => ({ title: i === 2 ? 'The ' + title : title, author_name: ['C. S. Lewis'], cover_i: 801 + i }))
    ] });
  }
  if (mode.startsWith('reader-jackets') && url.hostname === 'covers.openlibrary.org') {
    if (mode === 'reader-jackets-pending') await held('jackets', signal);
    if (!/^\/b\/id\/8(?:0[1-9]|2[0-5]|3[0-9]|4[0-8]|5[1-3])-M\.jpg$/.test(route)) return new Response(null, { status: 404 });
    return new Response(fs.readFileSync(path.resolve(__dirname, '../../public/icon-192.png')));
  }
  if (['api.knaben.org', 'apibay.org'].includes(url.hostname)) {
    const bay = url.hostname === 'apibay.org';
    const data = bay ? null : JSON.parse(body);
    const term = bay ? url.searchParams.get('q') : data.query;
    if (!mode.startsWith('reader-') || (bay ? method !== 'GET' || route !== '/q.php' || url.searchParams.get('cat') !== '102'
      : method !== 'POST' || route !== '/v1' || data.search_field !== 'title' || data.categories?.join() !== '1003000' ||
        data.hide_unsafe !== true || JSON.stringify(data).includes(key))) {
      trace('UNEXPECTED index query');
      throw new Error('Wrong index request');
    }
    trace('lookup ' + term);
    if (bay && mode === 'reader-forbidden') return new Response('private body', { status: 403 });
    if (mode === 'reader-offline') return new Response('private body', { status: 429 });
    const row = (title, id, count) => bay
      ? { name: title, id: '912', info_hash: id.toUpperCase(), category: '102', seeders: String(count), username: 'never-public' }
      : { title, hash: id.toUpperCase(), categoryId: [1000000, 1003000], tracker: 'The Pirate Bay', seeders: count,
        magnetUrl: 'magnet:?private', details: 'https://other.example/ignored', description: 'private body' };
    if (mode.startsWith('reader-availability')) {
      // Each index reports a live release that has no complete source,
      // and one reports a stale zero for a release that now has seeders.
      const matches = bay ? [row('Mira Reed - Ancient Rome in 60 Minutes', requestHash(0), 7)] :
        [row('Nora Bell - Eleanor Trent in 90 Minutes', requestHash(2), 1),
          row('Nora Bell - Aristotle in 90 minutes', requestHash(5), 0),
          row('Nora Bell - Hume in 90 minutes', requestHash(3), 1),
          row('Nora Bell - Kant in 90 minutes', requestHash(4), 0)];
      return Response.json(bay ? matches : { hits: matches });
    }
    if (mode.startsWith('reader-jackets')) return Response.json(bay ? [] : {
      hits: indexedJackets(mode).map((name, i) => row(name, requestHash(40 + i), 20 - i))
    });
    const hits = [
      row(bay ? readerSet : readerSet + ' ...', hash, 43),
      row('Harry Potter and the Sea - Read by Stephen Fry - J.K. Rowling', miss, 24),
      row('Harry Potter and the Sea - Read by Stephen Fry - J.K. Rowling', miss, 24),
      row('Harry Potter and the Sea - Read by Stephen Fry - J.K. Rowling', requestHash(12), 3),
      row('Harry Potter Audio Books 1-7; Read by Stephen Fry [MP3]', fountainhead, 315),
      row('Harry Potter 1-7 Read by Stephen Fry', requestHash(7), 99),
      row('Harry Potter full set.zip', requestHash(8), 89),
      row('Harry Potter and the Closed Door - Read by Stephen Fry (C', requestHash(16), 12),
      row('Harry Potter and the Mountain ...', requestHash(17), 17),
      row('Harry Potter U.K Edition 7 IPOD AudioBooks (Read by Stephen Fry)', requestHash(19), 2),
      row('Harry Potter and the Deathly Hallows Read By Stephen Fry', requestHash(18), 9),
      row('Harry Potter an the Chamber of Secrets by Stephen Fry', requestHash(20), 0),
      row('Harry Potter bonus - J.K. Rowling', '0'.repeat(40), 123),
      row('Harry Potter reference', 'bad', 10),
      { ...row('Harry Potter movie', requestHash(9), 500), category: '201', categoryId: [2000000] }
    ];
    return Response.json(bay ? hits : { hits });
  }
  if (url.href === selectedPage) {
    if (mode === 'request-listing-outage') return new Response('unavailable', { status: 503 });
    if (mode === 'request-redirect') return Response.redirect('https://other.example/announce');
    const current = mode === 'request-wrong-page' ? miss : requestHash(3);
    const row = (k, v) => '<tr><td>' + k + ':</td><td>' + v + '</td></tr>';
    const trackers = [pageTracker, streamTracker, 'https://localhost/announce', 'http://127.0.0.1/announce',
      'https://mixed.example/announce', 'udp://bad.example/announce?secret=yes', 'https://u:p@bad.example/announce'];
    return new Response('<div>https://unrelated.example/announce</div><table>' +
      trackers.map((t, i) => row(i ? 'Tracker' : 'Announce URL', t)).join('') +
      row('Info Hash', current.toUpperCase()) + '</table><table>' +
      row('Tracker', 'https://unrelated.example/announce') + '</table>', { headers: { 'Content-Type': 'text/html' } });
  }
  if (url.href === delivery) {
    if (mode === 'cdn-redirect') return Response.redirect(delivery.replace('tb-cdn.earth', 'other.example'));
    if (mode.startsWith('range-')) return rangedAudio(path.join(dir, 'voice.m4b'), headers, signal, mode);
    return new Response(fs.readFileSync(path.join(dir, 'voice.m4b')));
  }
  if (url.hostname === 'jackets.example') {
    if (url.pathname === '/missing.jpg') return new Response('not an image');
    if (['/atlas.png', '/quiet.png', '/request.png'].includes(url.pathname)) {
      return new Response(fs.readFileSync(path.resolve(__dirname, '../../public/icon-512.png')), {
        headers: { 'Content-Type': 'image/png' }
      });
    }
  }
  if (url.hostname === 'addon.example' || preset) {
    if (mode === 'addon-down' || (mode === 'custom-down' && !preset)) return new Response('private body', { status: 503 });
    if (route === '/redirect/manifest.json') return Response.redirect('https://addon.example/private/manifest.json');
    if (route === '/films/manifest.json') return Response.json({
      resources: ['catalog', 'stream'], catalogs: [{ type: 'movie', id: 'films', extraSupported: ['search'] }]
    });
    if (route === '/books/v1/manifest.json') return Response.json({
      resources: ['catalog', { name: 'stream', types: ['audiobook'] }],
      catalogs: [{ id: 'works:all', type: 'audiobook', extraSupported: ['search'] }]
    });
    if (route === '/books/v1/catalog/audiobook/works%3Aall/search=Ayn%20Rand.json') {
      return Response.json({ metas: [{ id: 'book:part/1+2', name: 'Atlas Shrugged', author: 'Ayn Rand' }] });
    }
    if (route === '/books/v1/stream/audiobook/book%3Apart%2F1%2B2.json') {
      return Response.json({ streams: mode === 'direct-only' ? [{ url: 'https://other.example/unsafe.mp3' }]
        : [{ infoHash: atlas.toUpperCase() }] });
    }
    if (route === '/private/manifest.json') return Response.json({
      resources: ['catalog', 'meta', 'stream'], types: ['audiobook', 'series'],
      catalogs: [{ id: 'latest', type: 'audiobook', extra: [{ name: 'search' }] }]
    });
    if (route.startsWith('/private/catalog/audiobook/latest/search=')) {
      if (mode === 'reader-jackets-duplicate') return Response.json({ metas: !preset ? [] : [
        { id: 'road-75', name: 'Another Work - Jack Kerouac & William S. Burroughs' },
        { id: listingId(creditPage), name: creditTitle, poster: creditPoster }
      ] });
      if (mode === 'reader-jackets-credits') return Response.json({ metas: !preset ? [] : [
        { id: 'road-66', name: 'Frankenstain - Mary Shelley', poster: 'https://audiobookbay.lu/images/default_cover.jpg' },
        { id: 'road-67', name: 'Pride and Prejudice and Zombies: Dawn of the Dreadfuls' },
        { id: 'road-68', name: 'Dawn of the Dreadfuls - Jane Austen and Steve Hockensmith' },
        { id: 'road-69', name: 'Legends of Dune Book 3 The Battle of Corrin - Brian Herbert, Kevin J. Anderson' },
        { id: 'road-70', name: 'Legends of Dune Book 2 The Battle of Corrin - Brian Herbert, Kevin J. Anderson' }
      ] });
      if (mode === 'reader-jackets-posters') return Response.json({ metas: !preset ? [] : [
        { id: 'road-61', name: 'First Thought Best Thought',
          poster: 'http://ecx.images-amazon.com/images/I/51ABC1234XL._BO2,204,203,200_AA300_.jpg' },
        { id: 'road-62', name: 'An Older Book',
          poster: 'https://images-na.ssl-images-amazon.com/images/S/compressed.photo.goodreads.com/books/1567890123i/123456789.jpg' },
        { id: 'road-63', name: 'Untrusted',
          poster: 'https://m.media-amazon.com/images/I/51ABC1234XL.jpg?signature=topsecret' },
        { id: 'road-64', name: 'The Blue Book - C. S. Lewis',
          poster: 'https://audiobookbay.lu/images/default_cover.jpg' },
        { id: 'road-65', name: 'Unknown', poster: 'https://audiobookbay.lu/images/default_cover.jpg' },
        { id: 'road-72', name: 'The Pushcart Prize X: Best of the Small Presses, 1985-1986 - ed. Bill Henderson',
          poster: 'https://prodimage.images-bn.com/pimages/9780916366377_p0_v1_s1200x630.jpg' }
      ] });
      if (mode.startsWith('reader-')) {
        const metas = [{ id: 'reader-title', name: readerBook + ' - J.K. Rowling' },
          { id: mode === 'reader-limited' ? 'limited-reader-zip' : 'reader-zip', name: readerZip }];
        return Response.json({ metas: !preset || !/Harry%20Potter/i.test(route) ? [] :
          mode === 'reader-zip' ? metas.slice(1) : metas });
      }
      if (route.includes('Big%20Sur')) {
        return Response.json({ metas: [{ id: listingId(selectedPage), name: 'Big Sur - Jack Kerouac',
          poster: 'https://jackets.example/atlas.png?signature=topsecret' }] });
      }
      if (route.includes('Jack%20Kerouac')) {
        const names = route.includes('&skip=9') ? [0, 9, -1] : Array.from({ length: 9 }, (_, i) => i);
        if (mode === 'request-page-down' && route.includes('&skip=')) return new Response('private body', { status: 503 });
        const release = mode === 'request-offsite' ? 'https://other.example/abss/offsite/' : selectedPage;
        return Response.json({ metas: names.map(i => ({ id: i === 3 ? listingId(release) : 'road-' + i,
          name: i < 0 ? 'Kerouac in Context - Someone Else' : requestTitles[i] + ' - Jack Kerouac',
          poster: 'https://jackets.example/atlas.png?signature=topsecret' })) });
      }
      if (mode === 'series-eight') return Response.json({ metas: [] });
      if (mode === 'series-dune') {
        return Response.json({ metas: /search=dune(?:%20series)?\.json$/i.test(route) ? [{ id: 'dune', name: dune().name }] : [] });
      }
      if (mode.startsWith('series')) {
        const short = route.endsWith('search=Quiet%20City.json');
        if (mode === 'series-prefix' && !short) return Response.json({ metas: [] });
        if ((mode === 'series-direct-late' && !short) || (mode === 'series-prefix-late' && short)) await held(mode, signal);
        if (mode === 'series-direct-down' && !short) {
          return new Response('temporary catalog error', { status: 502 });
        }
        if (mode === 'series-prefix-down' && short) {
          return new Response('optional lookup error', { status: 502 });
        }
        if (mode === 'series-limit' || mode === 'series-limit-no-set') {
          const name = short && mode === 'series-limit' ? seriesName : 'Quiet City and the Sea - Mira Reed';
          return Response.json({ metas: Array.from({ length: 12 }, (_, i) => ({ id: (short ? 'set-' : 'direct-') + i, name })) });
        }
        return Response.json({ metas: [{ id: 'series', name: seriesName, type: 'audiobook', language: 'English' }] });
      }
      if (route.includes('Atlas%20Shrugged')) {
        await held('title', signal);
        return Response.json({ metas: [{ id: 'author:1', type: 'audiobook', name: 'Atlas Shrugged - Ayn Rand',
          poster: 'https://jackets.example/atlas.png?signature=topsecret' }] });
      }
      if (route.includes('Ayn%20Rand')) {
        const jacket = mode === 'missing-cover' ? 'https://jackets.example/missing.jpg'
          : mode === 'unsafe-cover' ? 'https://jackets.example/atlas.png?token=' + key
            : 'https://jackets.example/atlas.png?signature=topsecret';
        return Response.json({
          metas: authorTitles.map((title, i) => ({ id: 'author:' + i, type: 'audiobook', name: title + ' - Ayn Rand',
            poster: i === 1 ? jacket : i === 0 ? 'https://mixed.example/unsafe.png' : 'https://jackets.example/request.png' }))
        });
      }
      if (mode === 'slow-search') {
        await new Promise((_, reject) => signal.addEventListener('abort', () => {
          trace('cancelled search');
          reject(signal.reason);
        }, { once: true }));
      }
      if (!route.includes('Quiet%20City')) return Response.json({ metas: [] });
      return Response.json({ metas: names.map((name, i) => ({
        id: `abb:${i}==`, type: 'audiobook', name, narrator: 'Lane West',
        language: i === 4 ? 'French' : 'English', poster: 'https://jackets.example/quiet.png'
      })) });
    }
    if (route.startsWith('/private/stream/audiobook/')) {
      if (mode === 'refine-mid-search' && route.endsWith('/road-4.json')) await held(mode, signal);
      if (mode === 'request-staggered') {
        if (route.endsWith('/road-1.json')) await held('first-checked', signal);
        if (route.includes('abb%3A')) await held('second-checked', signal);
        if (route.endsWith('/road-4.json')) await held(mode, signal);
      }
      if (route.endsWith('/reader-title.json')) {
        if (mode === 'reader-blip' && !fs.existsSync(path.join(dir, 'reader-retried'))) {
          fs.writeFileSync(path.join(dir, 'reader-retried'), '');
          return new Response('private body', { status: 503 });
        }
        return Response.json({ streams: [{ infoHash: atlas }] });
      }
      if (route.endsWith('reader-zip.json')) {
        if (mode === 'reader-limited') return new Response('private body', { status: 429 });
        return Response.json({ streams: [{ infoHash: fountainhead }] });
      }
      if (decodeURIComponent(route).startsWith('/private/stream/audiobook/abb:aHR0cHM6')) {
        const sources = ['tracker:' + streamTracker, 'dht:bad.example:1', 'tracker:http://10.0.0.1/announce',
          'tracker:https://private.example/secret/announce', 'tracker:https://example.test/announce?passkey=' + key];
        return Response.json({ streams: [{ infoHash: requestHash(3) }, { infoHash: requestHash(3), sources }] });
      }
      if (route.includes('/road-')) {
        const index = Number(route.split('/road-')[1].split('.')[0]);
        if (mode === 'request-bad' && index === 0) return Response.json({ streams: [{ url: 'https://other.example/direct' }] });
        if (mode === 'request-bad' && index === 1) return Response.json({ streams: [{ infoHash: hash }, { infoHash: miss }] });
        return Response.json({ streams: [{ infoHash: requestHash(index) }, { infoHash: requestHash(index), fileIdx: 1 }] });
      }
      if (mode.startsWith('series')) return Response.json({ streams: [{ infoHash: hash }] });
      if (route.includes('author')) {
        const index = Number(decodeURIComponent(route).split(':')[1].split('.')[0]);
        if (mode === 'delayed-detail' && index === 7) await held('detail', signal);
        if (mode === 'browser-tail' && index === 7) await held('browser', signal);
        if (mode === 'slow-details' && index !== 1) {
          await new Promise((_, reject) => {
            signal.throwIfAborted();
            signal.addEventListener('abort', () => {
              trace('cancelled detail');
              reject(signal.reason);
            }, { once: true });
          });
        }
        const infoHash = index === 1 ? atlas : index === 0 && !preset ? fountainhead : String(index).repeat(40);
        return Response.json({ streams: [{ name: 'Audiobook', infoHash, fileIdx: 0 }] });
      }
      const id = decodeURIComponent(route).split(':')[1];
      return Response.json({ streams: [
        { url: 'https://other.example/unsafe.mp3' }, { infoHash: '../bad' },
        { infoHash: id.startsWith('0') ? hash : miss, fileIdx: 0 }, { infoHash: miss, fileIdx: 1 }
      ] });
    }
  }
  if (url.hostname === 'api.torbox.app') {
    if (route.endsWith('/requestdl')) {
      if (url.searchParams.get('token') !== key) throw new Error('Missing download token');
      const id = url.searchParams.get('file_id');
      trace('file ' + id);
      if (mode.startsWith('listen-')) return json('https://cdn.example/signed/voice.' +
        (mode.includes('m4b') ? 'm4b' : 'mp3') + '?signature=topsecret');
      if (mode.startsWith('series') && id === '6') return json('https://cdn.example/signed/second.m4b?signature=topsecret');
      if (mode === 'cdn-lookalike') return json(delivery.replace('.earth', '.earth.example'));
      if (mode === 'cdn-encoded') return json(delivery.replace('tb-cdn.earth', 'other.example').replace(key, '%6f' + key.slice(1)));
      if (mode === 'cdn-path') return json(delivery.replace('/dld/', '/unexpected/'));
      if (mode === 'cdn-port') return json(delivery.replace('.earth/', '.earth:8443/'));
      if (mode === 'cdn-duplicate') return json(delivery + '&token=other');
      if (mode === 'cdn-http') return json(delivery.replace('https:', 'http:'));
      if (mode === 'cdn-redirect' || mode === 'cdn-token' || mode.startsWith('range-')) return json(delivery);
      return json(mode === 'private' ? 'https://127.0.0.1/book' :
        `https://cdn.example/signed/${route.startsWith('usenet') ? 'voice.mp3' : 'voice.m4b'}?signature=topsecret`);
    }
    if (auth !== 'Bearer ' + key) return Response.json({ success: false, error: 'BAD_TOKEN', detail: key }, { status: 401 });
    if (route === 'user/me') return json({ id: 80, email: 'never-public@example.com' });
    if (route === 'downloads/search') {
      if (mode.startsWith('reader-')) return json([]);
      if (mode.startsWith('listen-')) return json([listenBook(mode)]);
      if (mode === 'delayed-account') await held('account', signal);
      const query = url.searchParams.get('query');
      if (query?.split(/\s+/).length > 10 || Array.from(query || '').length > 200) {
        trace('UNEXPECTED query length');
        return new Response('Long query', { status: 422 });
      }
      if (mode === 'account-down') return new Response(key, { status: 503 });
      if (mode.startsWith('series')) {
        if (mode === 'series-standalone' && query.toLowerCase() === 'order of phoenix') {
          const name = 'Harry Potter and the Order of the Phoenix';
          return json([{ ...download(42, name + ' - J. K. Rowling', [{ id: 1, name: name + '.m4b', size: 100000 }]),
            download_type: 'torrent' }, { ...single(), download_type: 'torrent' }]);
        }
        if ((mode === 'series-long' && query.toLowerCase() === 'harry potter') ||
            (mode === 'series-eight' && query === 'Harry Potter Order of Phoenix')) {
          const files = Array.from({ length: mode === 'series-eight' ? 8 : 14 }, (_, i) => {
            const title = i === 4 ? 'Order of the Phoenix' : 'Story ' + (i + 1);
            return { id: i, name: 'Set/' + (i + 1) + '. Harry Potter and the ' + title + '.m4b', size: 100000 };
          });
          return json([{ ...download(42, 'The Complete Harry Potter - J. K. Rowling', files), download_type: 'torrent' }]);
        }
        return json(mode === 'series-account' && ['Quiet City', 'quiet city mystery of silver moon'].includes(query)
          ? [{ ...series(), download_type: 'torrent' }] : []);
      }
      if (query === 'Ayn Rand' || query === 'Jack Kerouac' || query === 'Big Sur') return json([]);
      if (mode === 'web') return json([{ download_type: 'webdl', id: 44 }]);
      if (mode === 'account-match') {
        return json([{ ...single(), name: 'Mira Reed - The Quiet City (Unabridged).m4b', download_type: 'torrent' }]);
      }
      if (mode === 'possible') return json([{ ...single(), download_type: 'torrent', name: 'The Quiet City' }]);
      if (/river/i.test(url.searchParams.get('query'))) return json([{ download_type: 'usenet', id: 13, name: multiple().name, cached: true }]);
      return json([
        { ...download(30, names[0], [{ id: 0, name: 'sample.mp3', size: 10000 }]), download_type: 'webdl' },
        { ...download(31, names[0], [{ id: 1, name: 'book.zip', size: 10000 }]), download_type: 'torrent' },
        { ...download(33, names[0], ['Volume 1 - Novel A.m4b', 'Volume 2 - Novel B.m4b'].map((name, id) =>
          ({ id, name, size: 10000 }))), download_type: 'torrent' },
        { ...single(), id: 32, download_type: 'torrent', download_present: false }
      ]);
    }
    if (route === 'usenet/myitem') return json(multiple());
    if (route === 'webdl/myitem') return json({ ...single(), id: 44, hash: null });
    if (route === 'torrents/checkcached' && method === 'POST') {
      const hashes = JSON.parse(body).hashes;
      if (mode === 'request-staggered') {
        const batch = hashes.includes(requestHash(1)) ? 'second' : 'first';
        fs.writeFileSync(path.join(dir, 'release-' + batch + '-checked'), '');
      }
      if (url.searchParams.get('list_files') !== 'true' || hashes.length !== new Set(hashes).size) throw new Error('Invalid batch');
      if (mode.startsWith('reader-availability')) return json([]);
      if (mode.startsWith('reader-jackets')) return json(indexedJackets(mode).slice(0, 2).map((name, i) => ({
        hash: requestHash(40 + i), name, files: [{ id: 1, name: lewis[i] + '.m4a', size: 50000000 }]
      })).filter(item => hashes.includes(item.hash)));
      if (mode.startsWith('reader-')) {
        const allowed = [hash, atlas, miss, fountainhead, ...[7, 12, 18, 20].map(requestHash)];
        if (hashes.some(id => !allowed.includes(id))) trace('UNEXPECTED release');
        return json([
          { hash, name: readerSet, files: readerFiles() },
          { hash: atlas, name: readerBook + ' - J.K. Rowling', files: [{ id: 1, size: 120000,
            name: readerBook + ' - Read by Stephen Fry/' + readerBook + '.m4b' }] },
          { hash: fountainhead, name: readerZip, files: [{ id: 1, size: 500000, name: 'set.zip' }] }
        ].filter(item => hashes.includes(item.hash)));
      }
      if (mode === 'cache-down') return new Response('private body', { status: 503 });
      if ((mode === 'request-now-ready' || mode === 'request-incomplete-ready') && hashes.includes(requestHash(3))) {
        return json([{ hash: requestHash(3), name: 'Big Sur - Jack Kerouac',
          files: [{ id: 1, size: size('voice.m4b'), name: 'Big Sur.m4b' }] }]);
      }
      if (mode === 'cache-blip' && !fs.existsSync(path.join(dir, 'retried'))) {
        fs.writeFileSync(path.join(dir, 'retried'), '');
        return new Response('private body', { status: 502 });
      }
      if (mode.startsWith('series') && hashes.includes(hash)) {
        const item = mode === 'series-dune' ? dune() : series();
        if (mode === 'series-cache-changed') item.files[2].size++;
        return json([item]);
      }
      if (mode !== 'miss' && (hashes.includes(atlas) || hashes.includes(fountainhead))) return json(
        [[atlas, 'Atlas Shrugged'], [fountainhead, 'The Fountainhead']].filter(([hash]) => hashes.includes(hash))
          .map(([hash, title]) => ({ hash, name: title + ' - Ayn Rand', files: [
            { id: 0, name: title + '.m4b', size: size('voice.m4b') }
          ] })));
      if (mode === 'cache-object') {
        const { id, hash: torrent, name, files } = single();
        return json({ [torrent]: { name, files } });
      }
      return json(mode === 'miss' || !hashes.includes(hash) ? [] : [single()]);
    }
    if (route === 'torrents/createtorrent') {
      if (mode.startsWith('request-')) {
        const magnet = new URL(body.get('magnet'));
        const trackers = magnet.searchParams.getAll('tr');
        const full = !['request-offsite', 'request-listing-outage', 'request-redirect', 'request-wrong-page'].includes(mode);
        if (JSON.stringify(trackers) !== JSON.stringify(full ? [streamTracker, pageTracker] : [streamTracker])) {
          trace('wrong tracker count ' + trackers.length);
          return Response.json({ success: false, error: 'BAD_TRACKERS' }, { status: 400 });
        }
        if (String(body.get('add_only_if_cached')) === 'true' || magnet.searchParams.get('xt') !== 'urn:btih:' + requestHash(3) ||
            body.get('allow_zip') !== 'false' || body.get('seed') !== '3') throw new Error('Wrong request');
        trace('requested Big Sur');
        if (mode === 'request-limit') return Response.json({ success: false, error: 'ACTIVE_LIMIT', detail: key }, { status: 400 });
        if (mode.startsWith('request-duplicate')) return Response.json({ success: false, error: 'DUPLICATE_ITEM' }, { status: 400 });
        if (mode === 'request-lost' || mode === 'request-missing') throw new Error('Connection closed after submission');
        return json({ torrent_id: 84, hash: requestHash(3) });
      }
      if (String(body.get('add_only_if_cached')) !== 'true' || body.get('magnet') !== 'magnet:?xt=urn:btih:' + hash ||
          String(body.get('allow_zip')) !== 'false' || String(body.get('seed')) !== '3') throw new Error('Unsafe torrent creation');
      return json({ torrent_id: 42, hash });
    }
    if (route === 'torrents/mylist' && mode.startsWith('request-')) {
      return json(mode.startsWith('request-duplicate') || mode === 'request-lost'
        ? [{ id: 83, hash: miss }, { id: 84, hash: requestHash(3) }] : [{ id: 83, hash: miss }]);
    }
    if (route === 'torrents/controltorrent' && mode === 'request-peers' && method === 'POST') {
      const control = JSON.parse(body);
      if (control.torrent_id !== 84 || control.operation !== 'reannounce' || control.all !== undefined) throw new Error('Wrong transfer');
      trace('asked for peers');
      return json({});
    }
    if (route === 'torrents/myitem' && url.searchParams.get('id') === '84') {
      const item = { ...single(), id: 84, hash: requestHash(3), name: 'Big Sur - Jack Kerouac' };
      item.files[0].name = 'Big Sur.m4b';
      if (mode === 'request-hash') item.hash = miss;
      if (mode === 'request-mismatch') item.name = 'Big Sur - Someone Else';
      if (mode === 'request-illustrated' || mode === 'request-unrelated-file') {
        const edition = 'Big Sur Illustrated Edition';
        item.name = 'Jack Kerouac - ' + edition;
        item.files[0].name = 'Release/' + (mode === 'request-illustrated' ? edition : 'Another Book') + '.m4b';
        item.files.push({ id: 7, name: 'Release/' + edition + '.jpg', size: 4000 });
      }
      if (mode.startsWith('request-incomplete-')) {
        const active = mode !== 'request-incomplete-idle';
        if (!active) trace('inactive transfer');
        return json({ ...item, download_present: false, download_finished: false,
          active, download_state: 'checking', progress: 0, size: -1, total_downloaded: 0, download_speed: 0,
          peers: active ? 1 : 0, availability: 0, seeds: 0, files: null });
      }
      if (mode === 'request-archive') item.files[0].name = 'Big Sur.zip';
      if (mode === 'request-peers' || mode === 'request-duplicate-peers') return json({ ...item, download_present: false, download_finished: false,
        active: true, download_state: 'checking', progress: 0, size: -1, total_downloaded: 0, download_speed: 0, peers: 0, seeds: 0, files: null });
      if (mode === 'request-stalled') return json({ ...item, download_present: false, download_finished: false,
        active: true, download_state: 'stalled (no seeds)', progress: 0, size: 382577298, total_downloaded: 0, download_speed: 0, peers: 0, seeds: 0, files: null });
      if (mode === 'request-wait' || mode === 'request-near') return json({ ...item, download_present: false,
        download_finished: false, download_state: 'downloading', progress: mode === 'request-near' ? 0.97 : 0.34,
        download_speed: 196608, seeds: 1, files: [] });
      return json(item);
    }
    if (route === 'torrents/myitem' && url.searchParams.get('id') === '42') {
      if (mode.startsWith('listen-')) return json(listenBook(mode));
      if (mode.startsWith('series')) {
        const item = mode === 'series-dune' ? dune() : series();
        if (mode === 'series-changed') item.files.shift();
        if (mode === 'series-id-collision') item.files[1].id = item.files[2].id;
        return json(item);
      }
      if (mode === 'reader-wide') return json(download(42, readerSet, readerFiles()));
      const item = single();
      if (mode === 'changed') item.files[0].size += 1024;
      return json(item);
    }
  }
  if (url.hostname === 'cdn.example') {
    if (mode === 'request-listen') return rangedAudio(path.join(dir, 'voice.m4b'), headers, signal, 'listen-m4b-hold');
    if (mode === 'pipeline' && route.endsWith('.mp3')) {
      trace('mp3 started');
      while ((fs.readFileSync(path.join(dir, 'requests'), 'utf8').match(/mp3 started/g) || []).length < 3) {
        await delay(10, null, { signal });
      }
    }
    if (mode === 'timed-media' || mode.startsWith('range-') || mode.startsWith('listen-')) {
      return rangedAudio(path.join(dir, path.basename(route)), headers, signal, mode);
    }
    if (mode === 'hold') await new Promise((_, reject) => {
      signal.throwIfAborted();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const file = fs.readFileSync(path.join(dir, path.basename(route)));
    if (mode === 'broken') return new Response(Buffer.alloc(file.length));
    return new Response(mode === 'truncated' ? file.subarray(0, 128) : file);
  }
  trace('UNEXPECTED ' + url.hostname + ' ' + route);
  throw new Error('Unexpected remote request');
}
// Exercise the production dispatcher selection and DNS pin. Only replace the
// last hop, so a rejected hostname can never reach even the simulated server.
const trackerDNS = require('./recorded-trackers.cjs')({ trace, mode: () => fs.readFileSync(path.join(dir, 'mode'), 'utf8') });
const lookupImpl = async hostname => {
  const pinned = trackerDNS(hostname);
  if (pinned) return pinned;
  const records = [{ family: 4, address: '1.1.1.1' }];
  if (hostname === 'mixed.example') records.push({ family: 4, address: '127.0.0.1' });
  return records;
};
const assertPublicTarget = remote.assertPublicTarget;
remote.assertPublicTarget = (url, _, timeout, signal) => assertPublicTarget(url, lookupImpl, timeout, signal);
remote.requestRemote = (url, options) => original(url, {
  ...options, lookupImpl,
  dispatcherFactory: ({ connect }) => ({ lookup: connect.lookup }),
  proxyDispatcherFactory: ({ uri }) => ({ proxy: new URL(uri).origin }),
  directFetchImpl: async (target, init) => {
    if (init.dispatcher.proxy) return reply(target, init);
    const address = await new Promise((resolve, reject) => {
      init.dispatcher.lookup(target.hostname, {}, (error, ip) => error ? reject(error) : resolve(ip));
    });
    if (address !== '1.1.1.1' || init.redirect !== 'manual') throw new Error('Expected a pinned, single-hop request');
    return reply(target, init);
  }
});

// Mock the providers behind the real progressive ebook API. WebKit routes
// service-worker requests outside Playwright's page-level interception.
const registryModule = require('../../lib/search-providers');
const createRegistry = registryModule.createSearchProviderRegistry;
registryModule.createSearchProviderRegistry = options => {
  const registry = createRegistry(options);
  for (const provider of registry.providers()) {
    provider.search = async query => {
      if (provider.id !== 'gutenberg') return [];
      const [author, ...books] = /^Dune/i.test(query) ? ['Frank Herbert', 'Heretics of Dune', 'Dune']
        : /^Harry Potter/.test(query) ? ['J. K. Rowling', 'Harry Potter and the Story 4', 'Harry Potter and the Order of the Phoenix']
          : query === 'Ayn Rand' ? ['Rand, Ayn', 'Atlas Shrugged', 'Anthem'] : [];
      return books.map((title, index) => ({
        title, author, source: provider.id, hash: 'pg-' + (123 + index), language: 'en', format: 'EPUB',
        gutenbergId: String(123 + index), downloadUrl: 'https://www.gutenberg.org/ebooks/' + (123 + index) + '.epub'
      }));
    };
  }
  return registry;
};
const { resolveOpenLibraryIdentity } = require('../../lib/metadata-service');
Object.assign(require('../../lib/metadata-service'), {
  resolveOpenLibraryIdentity: async (...args) => fs.readFileSync(path.join(dir, 'mode'), 'utf8').startsWith('reader-jackets')
    ? resolveOpenLibraryIdentity(...args) : {},
  resolveSearchQueryCorrection: async () => ({ warnings: ['No bounded spelling suggestion'] })
});
Object.assign(require('../../lib/cover-service'), {
  fetchCoverFromGutenbergId: async (_, dest) => {
    await fs.promises.copyFile(path.resolve(__dirname, '../../public/icon-192.png'), dest);
    return true;
  },
  fetchCoverFromGoogleBooks: async (title, author, dest) => {
    if (author !== 'Mira Reed' || (title !== 'The Quiet City' && !title.startsWith('Quiet City and the '))) return null;
    await fs.promises.copyFile(path.resolve(__dirname, '../../public/icon-192.png'), dest);
    return true;
  }
});
