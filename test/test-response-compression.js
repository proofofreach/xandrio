'use strict';

const assert = require('assert');
const http = require('http');
const zlib = require('zlib');
const express = require('express');
const { createResponseCompression } = require('../lib/response-compression');

let passed = 0;
let failed = 0;
async function test(name, run) {
  try {
    await run();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  ✗ ${name}\n    ${error.stack}`);
  }
}

// node:http leaves the body encoded, unlike fetch.
function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ port, path, headers: { 'Accept-Encoding': 'gzip, br', ...headers } }, res => {
      const parts = [];
      res.on('data', part => parts.push(part));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
      res.on('error', reject);
    }).on('error', reject);
  });
}

(async () => {
  const library = { books: Array.from({ length: 80 }, (_, id) => ({ id, title: `Book ${id}`, author: 'Author' })) };
  const audio = Buffer.alloc(64 * 1024, 7);
  const app = express();
  app.use(createResponseCompression());
  app.get('/library', (_req, res) => res.json(library));
  app.get('/small', (_req, res) => res.json({ ok: true }));
  app.get('/audio', (_req, res) => res.type('audio/mpeg').send(audio));
  app.get('/playlist', (_req, res) => res.type('application/vnd.apple.mpegurl').send('#EXTM3U\n'.repeat(1000)));
  app.get('/text', (_req, res) => res.type('text/plain').send('x'.repeat(4096)));
  let releaseStream;
  for (const [path, type] of [['/events', 'text/event-stream'], ['/progress', 'application/x-ndjson']]) {
    app.get(path, (_req, res) => {
      res.set('Content-Type', type);
      res.write('first\n');
      releaseStream = () => res.end('last\n');
    });
  }
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();

  try {
    await test('JSON is compressed and decodes to the same body', async () => {
      const response = await get(port, '/library');
      assert.strictEqual(response.headers['content-encoding'], 'br');
      assert.match(response.headers.vary, /Accept-Encoding/i);
      assert.deepStrictEqual(JSON.parse(zlib.brotliDecompressSync(response.body)), library);
      assert(response.body.length * 3 < JSON.stringify(library).length);
    });

    await test('a client without compression gets the plain body', async () => {
      const response = await get(port, '/library', { 'Accept-Encoding': 'identity' });
      assert.strictEqual(response.headers['content-encoding'], undefined);
      assert.deepStrictEqual(JSON.parse(response.body), library);
    });

    await test('an unchanged body still revalidates as 304', async () => {
      const first = await get(port, '/library');
      const second = await get(port, '/library', { 'If-None-Match': first.headers.etag });
      assert.strictEqual(second.status, 304);
    });

    await test('small bodies, audio, playlists and ranges keep their exact bytes', async () => {
      for (const [path, headers] of [['/small'], ['/audio'], ['/playlist'], ['/text', { Range: 'bytes=0-9' }]]) {
        const response = await get(port, path, headers);
        assert.strictEqual(response.headers['content-encoding'], undefined, path);
        assert.strictEqual(Number(response.headers['content-length']), response.body.length, path);
      }
    });

    await test('progress streams deliver each event as it is written', async () => {
      for (const path of ['/events', '/progress']) {
        await new Promise((resolve, reject) => {
          http.get({ port, path, headers: { 'Accept-Encoding': 'gzip, br' } }, res => {
            assert.strictEqual(res.headers['content-encoding'], undefined, path);
            // The first event must arrive while the response is still open.
            res.once('data', part => {
              assert.strictEqual(String(part), 'first\n');
              releaseStream();
              res.resume();
              res.on('end', resolve);
            });
          }).on('error', reject);
        });
      }
    });
  } finally {
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
