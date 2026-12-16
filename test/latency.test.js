'use strict';
// Measures the delay this PC's server adds in backup mode (frames relayed over
// WebSocket), and checks that one slow viewer cannot slow down the others.
// WebRTC video does not pass through the server, so it adds no delay there.
const test = require('node:test');
const assert = require('node:assert');
const { startServer, client, rawClient, sleep } = require('./helpers');

function pct(arr, p) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))];
}

test('backup-mode relay delay with a slow viewer present', async (t) => {
  const s = await startServer({ maxViewers: 6 });
  t.after(() => s.close());
  const host = client(`${s.wsBase}/ws?role=host&h=${s.config.hostKey}`);
  await host.type('host-welcome');

  const fast = [];
  for (let i = 0; i < 3; i++) {
    const v = client(`${s.wsBase}/ws?role=viewer&k=${s.config.key}`);
    await v.type('welcome');
    v.json({ t: 'mode', mode: 'jpeg' });
    fast.push(v);
  }
  // Slow viewer: connects, asks for backup mode, then stops reading entirely.
  const slow = await rawClient(s.port, `/ws?role=viewer&k=${s.config.key}`);
  const crypto = require('crypto');
  const mask = crypto.randomBytes(4);
  const payload = Buffer.from(JSON.stringify({ t: 'mode', mode: 'jpeg' }));
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  slow.write(Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), mask, body]));
  slow.pause();
  await host.next((m) => m.t === 'jpeg-viewers' && m.count === 4);

  const delays = fast.map(() => []);
  fast.forEach((v, i) => v.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') return;
    const sent = new DataView(ev.data).getFloat64(0);
    delays[i].push(performance.now() - sent);
  }));

  const FRAME = 120 * 1024; // a typical 960-wide JPEG
  const FPS = 30;
  const SECONDS = 3;
  for (let n = 0; n < FPS * SECONDS; n++) {
    const buf = Buffer.alloc(FRAME, n & 255);
    buf.writeDoubleBE(performance.now(), 0);
    host.send(buf);
    await sleep(1000 / FPS);
  }
  await sleep(300);

  const all = delays.flat();
  const received = delays.map((d) => d.length);
  t.diagnostic(`frames per fast viewer: ${received.join(', ')} of ${FPS * SECONDS}`);
  t.diagnostic(`relay delay ms: median ${pct(all, 50).toFixed(2)}, p95 ${pct(all, 95).toFixed(2)}, max ${Math.max(...all).toFixed(2)}`);
  t.diagnostic(`server: in ${s.hub.stats.framesIn}, out ${s.hub.stats.framesOut}, dropped for slow viewer ${s.hub.stats.framesDropped}`);

  for (const n of received) assert.ok(n >= FPS * SECONDS * 0.95, 'fast viewers get (almost) every frame');
  assert.ok(pct(all, 95) < 40, 'p95 relay delay under 40 ms on this machine');
  assert.ok(s.hub.stats.framesDropped > 0, 'slow viewer skipped frames instead of queueing');
  slow.destroy();
  host.close();
  fast.forEach((v) => v.close());
});
