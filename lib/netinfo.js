'use strict';
// Network helpers: LAN addresses, private/CGNAT detection, and a tiny STUN
// client used only to learn this PC's public IP. No video goes through STUN.

const os = require('os');
const dgram = require('dgram');
const crypto = require('crypto');

function ipv4ToInt(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

function inRange(ip, base, bits) {
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(base);
  if (a === null || b === null) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

function isPrivateIPv4(ip) {
  return inRange(ip, '10.0.0.0', 8) || inRange(ip, '172.16.0.0', 12) ||
    inRange(ip, '192.168.0.0', 16) || inRange(ip, '169.254.0.0', 16) ||
    inRange(ip, '127.0.0.0', 8);
}

// Carrier-grade NAT shared address space (RFC 6598). If the router's WAN IP
// is in here, port forwarding cannot reach this PC from the internet.
function isCgnatIPv4(ip) {
  return inRange(ip, '100.64.0.0', 10);
}

function isLoopback(addr) {
  if (!addr) return false;
  const a = addr.replace(/^::ffff:/, '');
  return a === '::1' || inRange(a, '127.0.0.0', 8);
}

function cleanAddr(addr) {
  return (addr || '').replace(/^::ffff:/, '');
}

function lanAddresses() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const i of ifs[name] || []) {
      if (i.family === 'IPv4' || i.family === 4) {
        if (!i.internal) out.push({ name, address: i.address });
      }
    }
  }
  // Prefer typical home LAN ranges first; virtual adapters last.
  const score = (a) => (/^192\.168\./.test(a.address) ? 0 : /^10\./.test(a.address) ? 1 : 2) +
    (/vEthernet|VirtualBox|VMware|WSL|Hyper-V|docker|br-|veth/i.test(a.name) ? 10 : 0);
  return out.sort((x, y) => score(x) - score(y));
}

function parseStunUrl(url) {
  // stun:host[:port]
  const m = /^stuns?:([^:?]+)(?::(\d+))?/i.exec(String(url || '').trim());
  if (!m) return null;
  return { host: m[1], port: m[2] ? Number(m[2]) : 3478 };
}

function buildBindingRequest(txId) {
  const b = Buffer.alloc(20);
  b.writeUInt16BE(0x0001, 0); // Binding Request
  b.writeUInt16BE(0, 2); // length
  b.writeUInt32BE(0x2112A442, 4); // magic cookie
  txId.copy(b, 8);
  return b;
}

// Parses a STUN Binding Success Response; returns {address, port} or null.
function parseBindingResponse(msg, txId) {
  if (msg.length < 20) return null;
  if (msg.readUInt16BE(0) !== 0x0101) return null;
  if (msg.readUInt32BE(4) !== 0x2112A442) return null;
  if (txId && !msg.subarray(8, 20).equals(txId)) return null;
  const len = msg.readUInt16BE(2);
  let off = 20;
  let mapped = null;
  while (off + 4 <= 20 + len && off + 4 <= msg.length) {
    const type = msg.readUInt16BE(off);
    const alen = msg.readUInt16BE(off + 2);
    const v = msg.subarray(off + 4, off + 4 + alen);
    if ((type === 0x0020 || type === 0x8020) && v.length >= 8 && v[1] === 0x01) {
      const port = v.readUInt16BE(2) ^ 0x2112;
      const a = v.readUInt32BE(4) ^ 0x2112A442;
      return { address: [a >>> 24, (a >>> 16) & 255, (a >>> 8) & 255, a & 255].join('.'), port };
    }
    if (type === 0x0001 && v.length >= 8 && v[1] === 0x01) {
      mapped = { address: [v[4], v[5], v[6], v[7]].join('.'), port: v.readUInt16BE(2) };
    }
    off += 4 + alen + ((4 - (alen % 4)) % 4);
  }
  return mapped;
}

function stunPublicAddress(stunUrl, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const target = parseStunUrl(stunUrl);
    if (!target) return resolve(null);
    const sock = dgram.createSocket('udp4');
    const txId = crypto.randomBytes(12);
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(retry);
      try { sock.close(); } catch (_) { /* ignore */ }
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    sock.on('error', () => finish(null));
    sock.on('message', (msg) => {
      const r = parseBindingResponse(msg, txId);
      if (r) finish(r);
    });
    const req = buildBindingRequest(txId);
    const send = () => sock.send(req, target.port, target.host, () => {});
    const retry = setInterval(send, 500);
    send();
  });
}

module.exports = {
  ipv4ToInt, inRange, isPrivateIPv4, isCgnatIPv4, isLoopback, cleanAddr,
  lanAddresses, parseStunUrl, buildBindingRequest, parseBindingResponse,
  stunPublicAddress,
};
