// "Ignore the sound of some programs": the pure parts of the host page (public/js/native-audio.mjs).
import test from 'node:test';
import assert from 'node:assert';
import { PcmAssembler, PcmRing, buildRows, appLabel, workletSource, WORKLET_NAME } from '../public/js/native-audio.mjs';
import { displayMediaOptions, normalizeSettings } from '../public/js/settings.mjs';

test('network chunks are joined into whole stereo frames', () => {
  const asm = new PcmAssembler();
  const frame = (l, r) => { const b = Buffer.alloc(4); b.writeInt16LE(l, 0); b.writeInt16LE(r, 2); return b; };
  const all = Buffer.concat([frame(1, -1), frame(2, -2), frame(3, -3)]);
  assert.equal(asm.push(new Uint8Array(all.subarray(0, 3))), null, 'less than a frame');
  const a = asm.push(new Uint8Array(all.subarray(3, 9)));
  assert.deepEqual([...a], [1, -1, 2, -2]);
  const b = asm.push(new Uint8Array(all.subarray(9)));
  assert.deepEqual([...b], [3, -3]);
});

test('ring buffer: waits to fill, plays in order, drops old sound when too far behind', () => {
  const r = new PcmRing(6, 2);
  const L = new Float32Array(2);
  const R = new Float32Array(2);
  r.write(new Int16Array([16384, -16384]));
  assert.equal(r.read(L, R), 0, 'not primed yet: silence');
  r.write(new Int16Array([8192, -8192]));
  assert.equal(r.read(L, R), 2);
  assert.deepEqual([...L], [0.5, 0.25]);
  assert.deepEqual([...R], [-0.5, -0.25]);
  r.write(new Int16Array(Array.from({ length: 16 }, (_, i) => i * 100)));
  assert.equal(r.size, 6, 'kept only the newest');
  assert.equal(r.dropped, 2);
  assert.equal(r.read(new Float32Array(10), new Float32Array(10)), 6, 'ran dry');
  assert.equal(r.playing, false, 'refills before playing again');
  assert.match(workletSource(), new RegExp(`registerProcessor\\('${WORKLET_NAME}'`));
});

test('program list rows: playing first, Discord suggested, browsers marked', () => {
  const rows = buildRows([
    { name: 'chrome.exe', playing: false },
    { name: 'Spotify.exe', playing: true },
  ], ['steam.exe']);
  assert.deepEqual(rows.map((r) => r.name), ['spotify.exe', 'chrome.exe', 'steam.exe', 'discord.exe']);
  const by = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.equal(by['spotify.exe'].playing, true);
  assert.equal(by['chrome.exe'].browser, true);
  assert.equal(by['steam.exe'].ignored, true);
  assert.equal(by['steam.exe'].running, false);
  assert.equal(by['discord.exe'].suggested, true);
  assert.equal(by['discord.exe'].running, false);
  // Discord running: listed once, suggested, before other silent programs.
  const r2 = buildRows([{ name: 'chrome.exe', playing: false }, { name: 'Discord.exe', playing: false }], []);
  assert.deepEqual(r2.map((r) => r.name), ['discord.exe', 'chrome.exe']);
  assert.equal(appLabel('msedge.exe'), 'Microsoft Edge');
  assert.equal(appLabel('obs64.exe'), 'Obs64');
});

test('screen picker: no browser sound when Vitra.exe sends it instead', () => {
  const s = normalizeSettings({ audio: true });
  const withBrowser = displayMediaOptions(s);
  assert.equal(withBrowser.audio.restrictOwnAudio, true);
  assert.equal(withBrowser.systemAudio, 'include');
  const native = displayMediaOptions(s, { browserAudio: false });
  assert.equal(native.audio, false);
  assert.equal(native.systemAudio, 'exclude');
  assert.equal(native.windowAudio, 'exclude');
});
