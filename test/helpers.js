'use strict';
const net = require('net');
const crypto = require('crypto');
const { createServer } = require('../server');

async function startServer(overrides = {}, state = {}) {
  const config = {
    port: 0, key: 'chave-teste-123', hostKey: 'host-key-abcdef', maxViewers: 4,
    upnp: false, openBrowser: false, iceServers: [{ urls: 'stun:127.0.0.1:3478' }], ...overrides,
  };
  const s = createServer(config, state);
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  const port = s.server.address().port;
  config.port = port;
  return {
    ...s, config, port,
    base: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    // Upgraded (WebSocket) sockets are not always counted by server.close(),
    // so do not wait forever for its callback.
    close: () => new Promise((r) => {
      s.server.closeAllConnections?.();
      s.server.close(() => r());
      setTimeout(r, 100);
    }),
  };
}

// A WebSocket client that queues messages so tests can await them in order.
function client(url, headers) {
  const ws = new WebSocket(url, headers ? { headers } : undefined);
  ws.binaryType = 'arraybuffer';
  const queue = [];
  const waiters = [];
  ws.addEventListener('message', (ev) => {
    const msg = typeof ev.data === 'string' ? JSON.parse(ev.data) : { binary: Buffer.from(ev.data), at: performance.now() };
    const w = waiters.findIndex((x) => x.pred(msg));
    if (w >= 0) { const [x] = waiters.splice(w, 1); x.resolve(msg); } else queue.push(msg);
  });
  ws.next = (pred = () => true, ms = 3000) => {
    const i = queue.findIndex(pred);
    if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout waiting for message')), ms);
      waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
    });
  };
  ws.type = (t, ms) => ws.next((m) => m.t === t, ms);
  ws.opened = new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  ws.closed = new Promise((res) => ws.addEventListener('close', (e) => res(e)));
  ws.json = (o) => ws.send(JSON.stringify(o));
  ws.queue = queue;
  return ws;
}

// Raw TCP WebSocket client that can stop reading (simulates a slow viewer).
function rawClient(port, path) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const key = crypto.randomBytes(16).toString('base64');
    sock.once('error', reject);
    sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    let buf = '';
    const onData = (d) => {
      buf += d.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        sock.removeListener('data', onData);
        resolve(sock);
      }
    };
    sock.on('data', onData);
  });
}

function maskedFrame(opcode, payload, fin = true) {
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | len]); }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = (fin ? 0x80 : 0) | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = (fin ? 0x80 : 0) | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2); }
  const body = Buffer.from(payload);
  for (let i = 0; i < len; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([header, mask, body]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { startServer, client, rawClient, maskedFrame, sleep };
