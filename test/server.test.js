'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startServer, client, rawClient, maskedFrame, sleep } = require('./helpers');

test('serves pages; host page and info only for this PC', async (t) => {
  const s = await startServer();
  t.after(() => s.close());

  let r = await fetch(s.base + '/');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Entrar<\/button>/);

  r = await fetch(s.base + '/host');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Compartilhar tela/);

  // Through a proxy or tunnel the request is not treated as local.
  r = await fetch(s.base + '/host', { headers: { 'X-Forwarded-For': '203.0.113.9' } });
  assert.equal(r.status, 403);

  r = await fetch(s.base + '/api/info');
  assert.equal(r.status, 403, 'info needs the host key');
  r = await fetch(s.base + '/api/info', { headers: { 'X-Host-Key': s.config.hostKey } });
  assert.equal(r.status, 200);
  const info = await r.json();
  assert.equal(info.key, s.config.key);
  assert.equal(info.hostOnline, false);

  r = await fetch(s.base + '/js/settings.mjs');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);

  r = await fetch(s.base + '/js/..%2f..%2fserver.js');
  assert.ok([403, 404].includes(r.status), 'no path traversal');
  r = await fetch(s.base + '/config.json');
  assert.equal(r.status, 404);
});

test('assistir.html is one self-contained file', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const r = await fetch(s.base + '/assistir.html');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /assistir\.html/);
  const html = await r.text();
  assert.doesNotMatch(html, /src="\/js\//);
  assert.doesNotMatch(html, /href="\/css\//);
  assert.match(html, /encodeAnswer/);
  assert.match(html, /RTCPeerConnection/);
  // Every <script> opened is closed exactly once (inlined code must not break out).
  assert.equal((html.match(/<script>/g) || []).length, (html.match(/<\/script>/g) || []).length);
});

test('viewer with wrong key is refused; host needs host key', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const bad = client(`${s.wsBase}/ws?role=viewer&k=errada`);
  const m = await bad.type('error');
  assert.equal(m.code, 'bad-key');
  await bad.closed;

  const badHost = new WebSocket(`${s.wsBase}/ws?role=host&h=nope`);
  const ev = await new Promise((r) => { badHost.onerror = () => r('error'); badHost.onopen = () => r('open'); });
  assert.equal(ev, 'error');
});

test('too many wrong keys from one address are blocked for a while', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  for (let i = 0; i < 8; i++) {
    const c = client(`${s.wsBase}/ws?role=viewer&k=errada${i}`);
    await c.closed;
  }
  const blocked = new WebSocket(`${s.wsBase}/ws?role=viewer&k=${s.config.key}`);
  const ev = await new Promise((r) => { blocked.onerror = () => r('error'); blocked.onopen = () => r('open'); });
  assert.equal(ev, 'error', 'even the right key is refused while blocked');
});

test('signaling flows between host and viewer, with settings and kick', async (t) => {
  const s = await startServer();
  t.after(() => s.close());

  const host = client(`${s.wsBase}/ws?role=host&h=${s.config.hostKey}`);
  const hw = await host.type('host-welcome');
  assert.deepEqual(hw.iceServers, s.config.iceServers);
  assert.equal(hw.viewers.length, 0);
  await host.type('jpeg-viewers');

  host.json({ t: 'settings', settings: { fps: 60, live: true } });
  await sleep(20);

  const viewer = client(`${s.wsBase}/ws?role=viewer&k=${s.config.key}&name=Ana`);
  const welcome = await viewer.type('welcome');
  assert.equal(welcome.hostOnline, true);
  assert.equal(welcome.settings.fps, 60);

  const join = await host.type('viewer-join');
  assert.equal(join.name, 'Ana');
  assert.equal(join.lan, true);

  host.json({ t: 'signal', id: join.id, data: { sdp: { type: 'offer', sdp: 'v=0\r\n' } } });
  const offer = await viewer.type('signal');
  assert.equal(offer.data.sdp.type, 'offer');

  viewer.json({ t: 'signal', data: { candidate: { candidate: 'candidate:1 1 udp 2122260223 0b3f6c1e-1111-4222-8333-944444444444.local 50000 typ host', sdpMid: '0', sdpMLineIndex: 0 } } });
  const cand = await host.type('signal');
  assert.equal(cand.id, join.id);
  // LAN viewer: mDNS name replaced with the address the server saw.
  assert.match(cand.data.candidate.candidate, /127\.0\.0\.1 50000 typ host/);

  viewer.json({ t: 'stats', stats: { fps: 59 } });
  const st = await host.type('viewer-stats');
  assert.equal(st.stats.fps, 59);

  host.json({ t: 'settings', settings: { fps: 30, live: true } });
  const upd = await viewer.type('settings');
  assert.equal(upd.settings.fps, 30);

  host.json({ t: 'kick', id: join.id });
  const kicked = await viewer.type('error');
  assert.equal(kicked.code, 'kicked');
  await viewer.closed;
  const left = await host.type('viewer-leave');
  assert.equal(left.id, join.id);
  host.close();
});

test('viewers are told when the host leaves and comes back', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const viewer = client(`${s.wsBase}/ws?role=viewer&k=${s.config.key}`);
  const w = await viewer.type('welcome');
  assert.equal(w.hostOnline, false);

  const host = client(`${s.wsBase}/ws?role=host&h=${s.config.hostKey}`);
  const hw = await host.type('host-welcome');
  assert.equal(hw.viewers.length, 1, 'host learns about viewers already waiting');
  await viewer.type('host-online');
  host.close();
  await viewer.type('host-offline');
  viewer.close();
});

test('room limit', async (t) => {
  const s = await startServer({ maxViewers: 2 });
  t.after(() => s.close());
  const a = client(`${s.wsBase}/ws?role=viewer&k=${s.config.key}`);
  const b = client(`${s.wsBase}/ws?role=viewer&k=${s.config.key}`);
  await a.type('welcome');
  await b.type('welcome');
  const c = client(`${s.wsBase}/ws?role=viewer&k=${s.config.key}`);
  const e = await c.type('error');
  assert.equal(e.code, 'full');
  a.close(); b.close();
});

test('backup mode: frames reach backup viewers only; new backup viewer gets the last frame', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const host = client(`${s.wsBase}/ws?role=host&h=${s.config.hostKey}`);
  await host.type('host-welcome');
  const rtc = client(`${s.wsBase}/ws?role=viewer&k=${s.config.key}`);
  const jpg = client(`${s.wsBase}/ws?role=viewer&k=${s.config.key}`);
  await rtc.type('welcome');
  await jpg.type('welcome');
  jpg.json({ t: 'mode', mode: 'jpeg' });
  const cnt = await host.next((m) => m.t === 'jpeg-viewers' && m.count === 1);
  assert.equal(cnt.count, 1);

  const frame = Buffer.alloc(5000, 7);
  host.send(frame);
  const got = await jpg.next((m) => m.binary);
  assert.equal(got.binary.length, 5000);
  await sleep(50);
  assert.equal(rtc.queue.filter((m) => m.binary).length, 0, 'WebRTC viewer gets no JPEG');

  const late = client(`${s.wsBase}/ws?role=viewer&k=${s.config.key}`);
  await late.type('welcome');
  late.json({ t: 'mode', mode: 'jpeg' });
  const first = await late.next((m) => m.binary);
  assert.equal(first.binary.length, 5000, 'late viewer sees the latest picture at once');
  host.close(); rtc.close(); jpg.close(); late.close();
});

test('WebSocket layer: fragmented and large messages, ping', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const host = client(`${s.wsBase}/ws?role=host&h=${s.config.hostKey}`);
  await host.type('host-welcome');

  const sock = await rawClient(s.port, `/ws?role=viewer&k=${s.config.key}`);
  // Send a JSON message in two fragments.
  const msg = Buffer.from(JSON.stringify({ t: 'stats', stats: { fps: 42, pad: 'x'.repeat(300) } }));
  sock.write(maskedFrame(0x1, msg.subarray(0, 100), false));
  sock.write(maskedFrame(0x0, msg.subarray(100), true));
  const st = await host.type('viewer-stats');
  assert.equal(st.stats.fps, 42);

  // Ping gets a pong.
  const pong = new Promise((r) => sock.on('data', (d) => { if (d.includes(Buffer.from([0x8a]))) r(true); }));
  sock.write(maskedFrame(0x9, Buffer.from('hi')));
  assert.equal(await pong, true);
  sock.destroy();

  // Large binary (2 MB) from host is relayed intact.
  const jpg = client(`${s.wsBase}/ws?role=viewer&k=${s.config.key}`);
  await jpg.type('welcome');
  jpg.json({ t: 'mode', mode: 'jpeg' });
  await host.next((m) => m.t === 'jpeg-viewers' && m.count === 1);
  const big = Buffer.alloc(2 * 1024 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = i & 255;
  host.send(big);
  const got = await jpg.next((m) => m.binary, 5000);
  assert.ok(got.binary.equals(big));
  host.close(); jpg.close();
});
