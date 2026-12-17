'use strict';
// The "room": one host (the PC sharing its screen) and several viewers.
// It relays WebRTC signaling between them and, as a fallback, fans out JPEG
// frames over the WebSocket when a direct WebRTC connection is not possible.

const crypto = require('crypto');
const { rewriteSignal } = require('./signal');
const { isPrivateIPv4, isLoopback, cleanAddr } = require('./netinfo');

const JPEG_BACKLOG_LIMIT = 256 * 1024; // drop frames for viewers this far behind

class Hub {
  constructor(config) {
    this.config = config;
    this.host = null;
    this.viewers = new Map(); // id -> {conn, name, mode, addr, localAddr, lan}
    this.settings = null;
    this.lastJpeg = null; // so a viewer switching to backup mode sees a picture at once
    this.stats = { framesIn: 0, framesOut: 0, framesDropped: 0 };
  }

  publicState() {
    return {
      hostOnline: !!this.host,
      viewers: this.viewers.size,
      maxViewers: this.config.maxViewers,
    };
  }

  attachHost(conn) {
    if (this.host) {
      this.host.sendJSON({ t: 'replaced' });
      this.host.close(4001, 'replaced');
    }
    this.host = conn;
    conn.sendJSON({
      t: 'host-welcome',
      iceServers: this.config.iceServers,
      viewers: [...this.viewers.entries()].map(([id, v]) => this._viewerInfo(id, v)),
    });
    for (const v of this.viewers.values()) v.conn.sendJSON({ t: 'host-online' });
    this._sendJpegCount();

    conn.on('message', (msg, binary) => {
      if (binary) return this._relayJpeg(msg);
      let m;
      try { m = JSON.parse(msg); } catch (_) { return; }
      this._fromHost(m);
    });
    conn.on('close', () => {
      if (this.host !== conn) return;
      this.host = null;
      this.lastJpeg = null;
      for (const v of this.viewers.values()) v.conn.sendJSON({ t: 'host-offline' });
    });
  }

  attachViewer(conn, { name = '', addr = '', localAddr = '' } = {}) {
    if (this.viewers.size >= this.config.maxViewers) {
      conn.sendJSON({ t: 'error', code: 'full', message: 'Sala cheia' });
      conn.close(4003, 'full');
      return null;
    }
    const id = crypto.randomBytes(4).toString('hex');
    const a = cleanAddr(addr);
    const lan = isPrivateIPv4(a) || isLoopback(a);
    const v = {
      conn, name: String(name).slice(0, 40) || 'Visitante', mode: 'rtc',
      addr: a, localAddr: cleanAddr(localAddr), lan, joinedAt: Date.now(),
    };
    this.viewers.set(id, v);
    conn.sendJSON({
      t: 'welcome', id, hostOnline: !!this.host,
      settings: this.settings, iceServers: this.config.iceServers,
    });
    if (this.host) this.host.sendJSON({ t: 'viewer-join', ...this._viewerInfo(id, v) });

    conn.on('message', (msg, binary) => {
      if (binary) return;
      let m;
      try { m = JSON.parse(msg); } catch (_) { return; }
      this._fromViewer(id, v, m);
    });
    conn.on('close', () => {
      this.viewers.delete(id);
      if (this.host) this.host.sendJSON({ t: 'viewer-leave', id });
      this._sendJpegCount();
    });
    return id;
  }

  _viewerInfo(id, v) {
    return { id, name: v.name, mode: v.mode, reason: v.reason || '', lan: v.lan, addr: v.addr };
  }

  _fromHost(m) {
    if (m.t === 'signal') {
      const v = this.viewers.get(m.id);
      if (!v) return;
      // Host candidates point at this PC: for LAN viewers use the PC's LAN IP.
      const data = v.lan ? rewriteSignal(m.data, v.localAddr) : m.data;
      v.conn.sendJSON({ t: 'signal', data });
    } else if (m.t === 'settings') {
      this.settings = m.settings || null;
      for (const v of this.viewers.values()) v.conn.sendJSON({ t: 'settings', settings: this.settings });
    } else if (m.t === 'kick') {
      const v = this.viewers.get(m.id);
      if (v) { v.conn.sendJSON({ t: 'error', code: 'kicked', message: 'Removido pelo anfitrião' }); v.conn.close(4004, 'kicked'); }
    } else if (m.t === 'stopped') {
      this.lastJpeg = null;
      for (const v of this.viewers.values()) v.conn.sendJSON({ t: 'stopped' });
    } else if (m.t === 'ping') {
      this.host.sendJSON({ t: 'pong', ts: m.ts });
    }
  }

  _fromViewer(id, v, m) {
    if (m.t === 'signal') {
      if (!this.host) return;
      const data = v.lan ? rewriteSignal(m.data, v.addr) : m.data;
      this.host.sendJSON({ t: 'signal', id, data });
    } else if (m.t === 'mode') {
      v.mode = m.mode === 'jpeg' ? 'jpeg' : 'rtc';
      v.reason = v.mode === 'jpeg' ? String(m.reason || '').slice(0, 200) : '';
      if (this.host) this.host.sendJSON({ t: 'viewer-mode', id, mode: v.mode, reason: v.reason });
      if (v.mode === 'jpeg' && this.lastJpeg && this.host) v.conn.send(this.lastJpeg);
      this._sendJpegCount();
    } else if (m.t === 'stats') {
      if (this.host) this.host.sendJSON({ t: 'viewer-stats', id, stats: m.stats });
    } else if (m.t === 'want-offer') {
      if (this.host) this.host.sendJSON({ t: 'viewer-join', ...this._viewerInfo(id, v) });
    } else if (m.t === 'ping') {
      v.conn.sendJSON({ t: 'pong', ts: m.ts });
    }
  }

  _sendJpegCount() {
    if (!this.host) return;
    let n = 0;
    for (const v of this.viewers.values()) if (v.mode === 'jpeg') n++;
    this.host.sendJSON({ t: 'jpeg-viewers', count: n });
  }

  // Latest-frame-wins: a viewer that cannot keep up skips frames instead of
  // building a queue, so delay stays low on slow connections.
  _relayJpeg(buf) {
    this.stats.framesIn++;
    this.lastJpeg = buf;
    for (const v of this.viewers.values()) {
      if (v.mode !== 'jpeg') continue;
      if (v.conn.bufferedAmount > JPEG_BACKLOG_LIMIT) { this.stats.framesDropped++; continue; }
      v.conn.send(buf);
      this.stats.framesOut++;
    }
  }
}

module.exports = { Hub, JPEG_BACKLOG_LIMIT };
