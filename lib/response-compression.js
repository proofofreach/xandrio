'use strict';

const compression = require('compression');

// Text the client reads whole. Audio, images and fonts are already compressed,
// and Range reads need their exact bytes. HLS playlists stay untouched because
// native players fetch them on their own terms. Streams that deliver progress
// (server-sent events, NDJSON) are left out so no event waits in a buffer.
const COMPRESSIBLE_TYPES = new Set([
  'application/json',
  'application/javascript',
  'application/manifest+json',
  'image/svg+xml',
  'text/css',
  'text/html',
  'text/javascript',
  'text/plain'
]);

function shouldCompress(req, res) {
  if (req.headers.range || res.statusCode === 206) return false;
  const type = String(res.getHeader('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
  return COMPRESSIBLE_TYPES.has(type);
}

function createResponseCompression() {
  return compression({ threshold: 1024, filter: shouldCompress });
}

module.exports = { createResponseCompression, shouldCompress };
