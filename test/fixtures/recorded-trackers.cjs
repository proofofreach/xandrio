'use strict';

// Preload in the isolated recording server. No UDP packet leaves a test.
// Inspect complete packets at the last hop, including the scrape hash list.
const { EventEmitter } = require('node:events');
const dgram = require('node:dgram');
const trackers = ['tracker.opentrackr.org', 'open.stealth.si', 'tracker.torrent.eu.org'];
const addresses = ['1.1.1.2', '1.1.1.3', '1.1.1.4'];
const ports = [1337, 80, 451];

module.exports = function simulateTrackers({ trace, mode }) {
  dgram.createSocket = family => {
    const socket = new EventEmitter();
    const scenario = mode();
    let index, sent = 0, closed = false, timer;
    function invalid() {
      trace('UNEXPECTED UDP');
      throw new Error('Unexpected tracker packet');
    }
    socket.connect = (port, address, connected) => {
      index = addresses.indexOf(address);
      if (family !== 'udp4' || index < 0 || port !== ports[index]) invalid();
      trace('tracker connect ' + index);
      setImmediate(connected);
    };
    socket.close = () => {
      clearTimeout(timer);
      closed = true;
      trace('tracker close ' + index);
    };
    const cookie = Buffer.from('12345678');
    socket.send = (packet, callback) => {
      if (closed || !Buffer.isBuffer(packet) || packet.length < 16) invalid();
      const action = packet.readUInt32BE(8);
      const response = (body, op = action) => {
        const reply = Buffer.alloc(8 + body.length);
        reply.writeUInt32BE(op);
        packet.copy(reply, 4, 12, 16);
        body.copy(reply, 8);
        return reply;
      };
      sent++;
      if (sent === 1 && action === 0 && packet.length === 16 && packet.readBigUInt64BE(0) === 0x41727101980n) {
        setImmediate(() => { if (!closed) socket.emit('message', response(cookie)); });
      } else {
        if (scenario === 'seeds-send-error') throw new Error('socket closed');
        const count = (packet.length - 16) / 20;
        if (sent !== 2 || action !== 2 || !Number.isInteger(count) || count < 1 || count > 20 ||
            !packet.subarray(0, 8).equals(cookie)) invalid();
        const data = Buffer.alloc(12 * count);
        const ids = [];
        for (let i = 0; i < count; i++) {
          const hex = packet.subarray(16 + 20 * i, 36 + 20 * i).toString('hex');
          const n = parseInt(hex.slice(-2), 16);
          const unavailableAtlas = ['cache-down', 'miss'].includes(scenario) && hex === 'd'.repeat(40);
          if (ids.includes(n) || !(unavailableAtlas || /^(?:0{38}[a-f0-9]{2}|([2-7])\1{39})$/.test(hex))) invalid();
          ids.push(n);
          const seeds = n === 11 ? [3, 2, 1][index] : n === 9 ? 1 : n === 13 ? [1, 11, 5][index] : n >= 0x22 ? n % 7 : 0;
          const current = scenario === 'refine-mid-search' && n === 11 ? 4 : seeds;
          data.writeInt32BE(scenario === 'seeds-negative' ? -1 : scenario === 'seeds-empty' ? 0 : current, i * 12);
          data.writeUInt32BE(900, i * 12 + 4); // completions and leechers are not seeders
          data.writeUInt32BE(700, i * 12 + 8);
        }
        trace('tracker scrape ' + index + ' ' + ids.sort((a, b) => a - b).join(','));
        if (scenario === 'seeds-silent') return;
        let reply = response(data);
        if (scenario === 'seeds-invalid' || scenario === 'reader-availability-invalid') {
          if (index === 0) reply[4] ^= 1;
          if (index === 1) reply = reply.subarray(0, reply.length - 1);
          if (index === 2) reply = response(data, 1); // an announce response must be rejected
        }
        if (scenario === 'seeds-partial' && index !== 0) reply = response(Buffer.from('error'), 3);
        timer = setTimeout(() => { if (!closed) socket.emit('message', reply); }, scenario === 'seeds-wait' ? 300 : 5);
      }
      if (typeof callback === 'function') setImmediate(callback);
    };
    return socket;
  };
  return hostname => {
    const index = trackers.indexOf(hostname);
    if (index === -1) return null;
    const results = [{ address: addresses[index], family: 4 }];
    if (mode() === 'seeds-private') results.push({ address: '10.1.2.3', family: 4 });
    return results;
  };
};
