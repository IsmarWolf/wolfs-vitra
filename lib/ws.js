'use strict';
// Minimal RFC 6455 WebSocket server (no dependencies).
// Supports text/binary messages, fragmentation, ping/pong, close, and
// exposes bufferedAmount so callers can drop frames for slow clients.

const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 32 * 1024 * 1024; // 32 MB hard cap per message

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return [header, payload];
}

class WsConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.open = true;
    this._buf = Buffer.alloc(0);
    this._fragments = [];
    this._fragOpcode = 0;
    this._fragLen = 0;
    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }

  get bufferedAmount() {
    return this.socket.writableLength;
  }

  send(data) {
    if (!this.open) return false;
    const isText = typeof data === 'string';
    const payload = isText ? Buffer.from(data, 'utf8') : (Buffer.isBuffer(data) ? data : Buffer.from(data));
    const [h, p] = encodeFrame(isText ? 0x1 : 0x2, payload);
    this.socket.cork();
    this.socket.write(h);
    const ok = this.socket.write(p);
    this.socket.uncork();
    return ok;
  }

  sendJSON(obj) {
    return this.send(JSON.stringify(obj));
  }

  close(code = 1000, reason = '') {
    if (!this.open) return;
    const r = Buffer.from(reason, 'utf8');
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    const [h, body] = encodeFrame(0x8, p);
    try {
      this.socket.write(h);
      this.socket.end(body);
    } catch (_) { /* ignore */ }
    this._closed();
  }

  _closed() {
    if (!this.open) return;
    this.open = false;
    try { this.socket.destroy(); } catch (_) { /* ignore */ }
    this.emit('close');
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    while (this.open) {
      const b = this._buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return this.close(1009, 'too big');
        len = Number(big);
        off = 10;
      }
      if (!masked) return this.close(1002, 'client frames must be masked');
      if (len > MAX_MESSAGE) return this.close(1009, 'too big');
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      this._buf = b.subarray(off + 4 + len);
      this._frame(fin, opcode, payload);
    }
  }

  _frame(fin, opcode, payload) {
    if (opcode === 0x8) { // close
      this.close(1000);
      return;
    }
    if (opcode === 0x9) { // ping -> pong
      const [h, p] = encodeFrame(0xA, payload);
      this.socket.write(h);
      this.socket.write(p);
      return;
    }
    if (opcode === 0xA) { this.emit('pong'); return; }
    if (opcode === 0x0) { // continuation
      if (!this._fragOpcode) return this.close(1002, 'unexpected continuation');
      this._fragments.push(payload);
      this._fragLen += payload.length;
      if (this._fragLen > MAX_MESSAGE) return this.close(1009, 'too big');
      if (fin) {
        const all = Buffer.concat(this._fragments);
        const op = this._fragOpcode;
        this._fragments = [];
        this._fragOpcode = 0;
        this._fragLen = 0;
        this._message(op, all);
      }
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (!fin) {
        this._fragOpcode = opcode;
        this._fragments = [payload];
        this._fragLen = payload.length;
        return;
      }
      this._message(opcode, payload);
      return;
    }
    this.close(1002, 'bad opcode');
  }

  _message(opcode, payload) {
    if (opcode === 0x1) this.emit('message', payload.toString('utf8'), false);
    else this.emit('message', payload, true);
  }
}

// Completes the HTTP upgrade. Returns a WsConnection or null if rejected.
function handleUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return null;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  );
  return new WsConnection(socket, req);
}

module.exports = { handleUpgrade, WsConnection, acceptKey, encodeFrame };
