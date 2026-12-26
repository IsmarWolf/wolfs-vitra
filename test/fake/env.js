'use strict';
// A small fake browser so the real page scripts (host.mjs, viewer.js) can run
// in Node against the real server. WebRTC media is simulated: two fake peer
// connections report "connected" once offer and answer are exchanged.
// This checks the pages' logic and protocol, not real video quality.

const fs = require('fs');

const log = [];

class ClassList {
  constructor() { this.s = new Set(); }
  add(...c) { c.forEach((x) => this.s.add(x)); }
  remove(...c) { c.forEach((x) => this.s.delete(x)); }
  toggle(c, force) { const on = force === undefined ? !this.s.has(c) : !!force; if (on) this.s.add(c); else this.s.delete(c); return on; }
  contains(c) { return this.s.has(c); }
}

class El {
  constructor(tag, id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.classList = new ClassList();
    this.children = [];
    this.listeners = {};
    this._text = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.dataset = {};
    this.style = {};
    this.width = 0;
    this.height = 0;
    this.srcObject = null;
    this.muted = false;
    this.videoWidth = 1920;
    this.videoHeight = 1080;
  }
  // Like the real DOM: setting text removes child elements.
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text; }
  set className(v) { this.classList = new ClassList(); String(v).split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c)); }
  set innerHTML(html) {
    this.children = [];
    const tags = String(html).match(/<(b|span|div|p)\b/g) || [];
    for (const t of tags) this.children.push(new El(t.slice(1)));
    this._html = html;
  }
  get innerHTML() { return this._html || ''; }
  append(...els) { this.children.push(...els); }
  appendChild(el) { this.children.push(el); return el; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  dispatch(type, ev = {}) {
    if (type === 'click' && this.onclick) this.onclick(ev);
    for (const fn of this.listeners[type] || []) fn({ target: this, ...ev });
  }
  click() { this.dispatch('click'); }
  select() {}
  play() { return Promise.resolve(); }
  requestFullscreen() { return Promise.resolve(); }
  getContext() { return { drawImage: () => { this.draws = (this.draws || 0) + 1; } }; }
  toBlob(cb, type) { cb(new Blob([Buffer.alloc(1000)], { type })); }
  setAttribute(k, v) { (this.attrs ||= {})[k] = String(v); }
  getAttribute(k) { return this.attrs && k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { if (this.attrs) delete this.attrs[k]; }
  focus() { focused.id = this.id; }
}
const focused = { id: null };

function findIn(elements, id) {
  for (const e of elements) {
    if (e.id === id) return e;
    const found = findIn(e.children || [], id);
    if (found) return found;
  }
  return null;
}

function makeDocument(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const byId = new Map();
  const all = [];
  const re = /<(\w+)([^>]*?)\bid="([^"]+)"([^>]*)>/g;
  let m;
  while ((m = re.exec(html))) {
    const el = new El(m[1], m[3]);
    const attrs = m[2] + m[4];
    const cls = /class="([^"]*)"/.exec(attrs);
    if (cls) el.className = cls[1];
    const val = /value="([^"]*)"/.exec(attrs);
    if (val) el.value = val[1];
    if (/\bchecked\b/.test(attrs)) el.checked = true;
    byId.set(m[3], el);
    all.push(el);
  }
  const copyRe = /<button[^>]*\bdata-copy="([^"]+)"[^>]*>/g;
  const copyButtons = [];
  while ((m = copyRe.exec(html))) { const b = new El('button'); b.dataset.copy = m[1]; b.textContent = 'Copiar'; copyButtons.push(b); }
  const doc = {
    body: new El('body'),
    listeners: {},
    // Also finds elements the page created (e.g. the checkboxes of the programs list).
    getElementById: (id) => byId.get(id) || findIn(all, id),
    createElement: (t) => new El(t),
    querySelectorAll: (sel) => (sel === '[data-copy]' ? copyButtons : []),
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    execCommand() {},
    fullscreenElement: null,
  };
  return doc;
}

// ---- fake media ----
class FakeTrack {
  constructor(kind, settings = {}) {
    this.kind = kind;
    this.readyState = 'live';
    this.contentHint = '';
    this.settings = { width: 2560, height: 1440, frameRate: 30, displaySurface: 'monitor', ...settings };
    this.listeners = {};
    this.constraints = [];
  }
  getSettings() { return { ...this.settings }; }
  applyConstraints(c) { this.constraints.push(c); if (c.frameRate) this.settings.frameRate = c.frameRate.max; return Promise.resolve(); }
  stop() { this.readyState = 'ended'; }
  clone() { const t = new FakeTrack(this.kind, this.settings); t.parent = this; return t; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
}

class FakeStream {
  constructor(tracks = []) { this.tracks = tracks; }
  addTrack(t) { if (!this.tracks.includes(t)) this.tracks.push(t); }
  removeTrack(t) { this.tracks = this.tracks.filter((x) => x !== t); }
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter((t) => t.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); }
}

const rtc = { fail: false, peers: [] };
// Sound made by the page itself (Vitra.exe sound): contexts opened, PCM frames received.
const audio = { contexts: 0, closed: 0, frames: 0, tracks: [] };

class FakeAudioContext {
  constructor(opts) {
    this.opts = opts;
    this.state = 'running';
    audio.contexts++;
    this.audioWorklet = { addModule: async (url) => { audio.moduleUrl = url; } };
  }
  createMediaStreamDestination() {
    const track = new FakeTrack('audio');
    audio.tracks.push(track);
    return { stream: new FakeStream([track]) };
  }
  async resume() {}
  async close() { audio.closed++; }
}
class FakeAudioWorkletNode {
  constructor(ctx, name) { this.name = name; this.port = { postMessage: (pcm) => { audio.frames += pcm.length >> 1; } }; }
  connect() {}
}

class FakePC {
  constructor(cfg) {
    this.cfg = cfg;
    this.transceivers = [];
    this.connectionState = 'new';
    this.iceGatheringState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this.listeners = {};
    this.paramsSet = [];
    rtc.peers.push(this);
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  _emit(type, ev = {}) {
    if (this['on' + type]) this['on' + type](ev);
    for (const fn of this.listeners[type] || []) fn(ev);
  }
  addTransceiver(track, init) {
    const pc = this;
    const sender = {
      track,
      getParameters: () => ({ transactionId: 't', encodings: [{ active: true }], codecs: [] }),
      setParameters: (p) => { pc.paramsSet.push(p); return Promise.resolve(); },
      replaceTrack: (t) => { sender.track = t; return Promise.resolve(); },
    };
    const tx = { sender, init, setCodecPreferences: (c) => { tx.codecs = c; } };
    this.transceivers.push(tx);
    return tx;
  }
  getSenders() { return this.transceivers.map((t) => t.sender); }
  async createOffer() {
    const kinds = this.transceivers.map((t) => t.sender.track.kind).join(',');
    return { type: 'offer', sdp: `v=0\r\nfake-offer kinds=${kinds}\r\na=candidate:1 1 udp 1 0b3f6c1e-1111-4222-8333-944444444444.local 5000 typ host\r\n` };
  }
  async createAnswer() { return { type: 'answer', sdp: 'v=0\r\nfake-answer\r\n' }; }
  async setLocalDescription(d) {
    this.localDescription = d;
    setTimeout(() => {
      this._emit('icecandidate', { candidate: { toJSON: () => ({ candidate: 'candidate:1 1 udp 1 0b3f6c1e-1111-4222-8333-944444444444.local 5001 typ host', sdpMid: '0', sdpMLineIndex: 0 }) } });
      this.iceGatheringState = 'complete';
      this._emit('icegatheringstatechange');
      this._emit('icecandidate', { candidate: null });
    }, 5);
    this._maybeConnect();
  }
  async setRemoteDescription(d) {
    if (!d || !d.sdp) throw new Error('bad description');
    this.remoteDescription = d;
    if (d.type === 'offer') {
      const kinds = (/kinds=([\w,]+)/.exec(d.sdp) || [])[1] || 'video';
      const stream = new FakeStream(kinds.split(',').map((k) => new FakeTrack(k)));
      for (const t of stream.getTracks()) {
        setTimeout(() => this._emit('track', { track: t, streams: [stream], receiver: { jitterBufferTarget: 100, playoutDelayHint: 1 } }), 1);
      }
    }
    this._maybeConnect();
  }
  async addIceCandidate(c) { (this.candidates ||= []).push(c); }
  _maybeConnect() {
    if (!this.localDescription || !this.remoteDescription) return;
    rtc.attempts = (rtc.attempts || 0) + (rtc.fail ? 1 : 0);
    setTimeout(() => {
      if (this.connectionState === 'closed') return;
      // Like a real browser when ICE finds no path: the connection ends up 'failed'.
      if (rtc.fail) { this.connectionState = 'failed'; this._emit('connectionstatechange'); }
    }, 50);
    if (rtc.fail) return;
    setTimeout(() => {
      if (this.connectionState === 'closed') return;
      this.connectionState = 'connected';
      this._emit('connectionstatechange');
    }, 10);
  }
  close() { this.connectionState = 'closed'; }
  async getStats() {
    const now = performance.now();
    this.sent = (this.sent || 0) + 750000;
    const reports = [
      { type: 'inbound-rtp', kind: 'video', timestamp: now, bytesReceived: this.sent, framesPerSecond: 30, frameWidth: 1920, frameHeight: 1080, jitterBufferDelay: 0.6, jitterBufferEmittedCount: 30, totalDecodeTime: 0.09, framesDecoded: 30, packetsLost: 0 },
      { type: 'outbound-rtp', kind: 'video', timestamp: now, bytesSent: this.sent, framesPerSecond: 30, frameWidth: 1920, frameHeight: 1080 },
      { type: 'candidate-pair', nominated: true, state: 'succeeded', currentRoundTripTime: 0.024, localCandidateId: 'L', remoteCandidateId: 'R' },
      { id: 'L', type: 'local-candidate', candidateType: 'srflx' },
      { id: 'R', type: 'remote-candidate', candidateType: 'srflx' },
    ];
    return { forEach: (fn) => reports.forEach(fn) };
  }
}
FakePC.prototype.onicecandidate = null;

class FakeProcessor {
  constructor({ track }) {
    this.readable = {
      getReader: () => ({
        read: () => new Promise((resolve) => setTimeout(() => {
          if (track.readyState === 'ended') resolve({ done: true });
          else resolve({ done: false, value: { displayWidth: 2560, displayHeight: 1440, close() {} } });
        }, 33)),
        cancel: () => Promise.resolve(),
      }),
    };
  }
}

class FakeOffscreenCanvas {
  constructor(w, h) { this.width = w; this.height = h; }
  getContext() { return { drawImage: () => {} }; }
  async convertToBlob({ type }) { return new Blob([Buffer.alloc(this.width * this.height / 40)], { type }); }
}

function install({ htmlPath, origin, hash }) {
  const u = new URL(origin);
  const document = makeDocument(htmlPath);
  const store = new Map();
  const g = globalThis;
  g.window = g;
  g.document = document;
  g.location = { protocol: u.protocol, host: u.host, hash, reload: () => log.push('reload') };
  g.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  g.alert = (m) => log.push('alert: ' + m);
  Object.defineProperty(g, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getDisplayMedia: async (opts) => {
          log.push('getDisplayMedia ' + JSON.stringify(opts.video.frameRate) + (opts.audio ? ' audio' : ''));
          const tracks = [new FakeTrack('video')];
          if (opts.audio) tracks.push(new FakeTrack('audio'));
          return new FakeStream(tracks);
        },
      },
      clipboard: { writeText: async () => {} },
    },
  });
  g.RTCPeerConnection = FakePC;
  g.RTCRtpSender = { getCapabilities: () => ({ codecs: [{ mimeType: 'video/VP8' }, { mimeType: 'video/H264' }, { mimeType: 'video/rtx' }] }) };
  g.MediaStream = FakeStream;
  g.AudioContext = FakeAudioContext;
  g.AudioWorkletNode = FakeAudioWorkletNode;
  g.MediaStreamTrackProcessor = FakeProcessor;
  g.OffscreenCanvas = FakeOffscreenCanvas;
  g.createImageBitmap = async (blob) => ({ width: 960, height: 540, close() {}, size: blob.size });
  const realFetch = g.fetch;
  g.fetch = (url, opts) => realFetch(new URL(url, origin), opts);
  return { document, log, rtc, audio };
}

module.exports = { install, FakeTrack, FakeStream, log, rtc, audio, focused };
