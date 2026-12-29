'use strict';

const { randomBytes } = require('node:crypto');
const { createSocket } = require('node:dgram');
const { lookup } = require('node:dns/promises');
const { assertPublicTarget } = require('./remote-fetch');

// BEP 15 metadata only. Never use an address from a catalog, magnet or
// tracker reply. There is no announce, peer ID, peer list or media client.
const TRACKERS = [
  ['tracker.opentrackr.org', 1337],
  ['open.stealth.si', 80],
  ['tracker.torrent.eu.org', 451]
];
const CONNECT = 0, SCRAPE = 2;
const PROTOCOL = Buffer.from('0000041727101980', 'hex');

async function scrape([hostname, port], hashes, signal) {
  // Reject mixed/private answers and pin the approved address for both
  // packets. A connected UDP socket also filters out other senders.
  const { address, family } = await assertPublicTarget(new URL('https://' + hostname),
    (name, options) => lookup(name, { ...options, verbatim: false }), 500, signal);
  signal.throwIfAborted();
  if (family !== 4) return;
  const socket = createSocket('udp4');
  let stopped = false, stop;
  try {
    return await new Promise(resolve => {
      let action = CONNECT;
      let transaction = randomBytes(4);
      stop = () => { stopped = true; resolve(); };
      signal.addEventListener('abort', stop, { once: true });
      socket.on('error', stop);
      function send(packet) {
        if (stopped) return;
        try { socket.send(packet, error => { if (error) stop(); }); }
        catch { stop(); }
      }
      socket.on('message', packet => {
        if (stopped || packet.length < 8 || !packet.subarray(4, 8).equals(transaction)) return;
        if (packet.readUInt32BE(0) !== action) return stop();
        if (action === CONNECT) {
          if (packet.length !== 16) return stop();
          action = SCRAPE;
          transaction = randomBytes(4);
          send(Buffer.concat([packet.subarray(8), Buffer.from([0, 0, 0, SCRAPE]), transaction,
            Buffer.from(hashes.join(''), 'hex')]));
          return;
        }
        if (packet.length !== 8 + hashes.length * 12) return stop();
        stopped = true;
        resolve(hashes.map((_, i) => packet.readInt32BE(8 + i * 12)));
      });
      socket.connect(port, address, () => {
        send(Buffer.concat([PROTOCOL, Buffer.alloc(4), transaction]));
      });
    });
  } finally {
    stopped = true;
    signal.removeEventListener('abort', stop);
    socket.close();
  }
}

let active = 0;
// One public index contributes up to 20 releases. Even a full batch is
// just 416 bytes on the wire and needs only one exchange per tracker.
const BATCH_SIZE = 20;
async function scrapeSeeders(hashes, signal) {
  const counts = new Map();
  if (signal.aborted || active >= 3 || !hashes.length || hashes.length > BATCH_SIZE ||
      hashes.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{40}$/.test(hash))) return counts;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(950)]);
  active++;
  try {
    await Promise.all(TRACKERS.map(async tracker => {
      const seeds = await scrape(tracker, hashes, deadline).catch(() => null);
      // Trackers can see the same peers. Never sum their counts, and never
      // turn an invalid reply, timeout or busy server into a reported zero.
      seeds?.forEach((n, i) => {
        if (n > (counts.get(hashes[i]) ?? -1)) counts.set(hashes[i], n);
      });
    }));
  } finally { active--; }
  return counts;
}

module.exports = { scrapeSeeders, BATCH_SIZE };
