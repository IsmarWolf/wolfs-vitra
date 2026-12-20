'use strict';
// "Ignore the sound of some programs": the server side (lib/audio.js and /api/audio/*).
// The real helper (native/vitra-audio.exe) only runs on Windows, so test/fake/vitra-audio-fake.js
// stands in for it here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AudioService, plan, parseApps, sanitizeIgnore, windowsBuild, findHelper } = require('../lib/audio');
const { startServer, sleep } = require('./helpers');

const FAKE = { cmd: process.execPath, args: [path.join(__dirname, 'fake', 'vitra-audio-fake.js')] };
const APPS = [
  { name: 'Discord.exe', pid: 100, pids: [100, 101], playing: true },
  { name: 'Spotify.exe', pid: 200, pids: [200], playing: true },
  { name: 'chrome.exe', pid: 300, pids: [300, 301], playing: false },
];
const windows = (o = {}) => new AudioService({ helper: FAKE, platform: 'win32', release: '10.0.19045', replanMs: 60, ...o });

function withEnv(vars) {
  const old = {};
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; if (vars[k] == null) delete process.env[k]; else process.env[k] = vars[k]; }
  return () => { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } };
}

const tmpLog = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vitra-audio-')), 'log.txt');
const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : []);

test('program names are cleaned up before use', () => {
  assert.deepEqual(sanitizeIgnore(['Discord.exe', ' discord.exe ', 'Spotify.EXE']), ['discord.exe', 'spotify.exe']);
  assert.deepEqual(sanitizeIgnore(['../x.exe', 'a;b.exe', 'notes.txt', '', 5, null]), [], 'no paths, odd characters or other files');
  assert.deepEqual(sanitizeIgnore('discord.exe'), [], 'only lists');
  assert.equal(sanitizeIgnore(Array.from({ length: 20 }, (_, i) => `p${i}.exe`)).length, 12);
});

test('windows version check', () => {
  assert.equal(windowsBuild('10.0.19045'), 19045);
  assert.equal(windowsBuild('10.0.22631'), 22631);
  assert.equal(windowsBuild('6.1.7601'), 0, 'Windows 7');
  assert.equal(windowsBuild('6.8.0-45-generic'), 0, 'Linux');
  assert.equal(new AudioService({ helper: FAKE, platform: 'linux' }).support().supported, false);
  assert.match(new AudioService({ helper: FAKE, platform: 'win32', release: '10.0.18363' }).support().reason, /2004/);
  assert.match(new AudioService({ helper: null, platform: 'win32', release: '10.0.19045' }).support().reason, /vitra-audio\.exe/);
  assert.equal(windows().support().supported, true);
});

test('capture plan: one ignored program is left out, several means "only the others"', () => {
  assert.deepEqual(plan(APPS, []).args, ['--exclude', 'self'], 'nothing ignored: the whole PC sound');
  assert.deepEqual(plan(APPS, ['steam.exe']).args, ['--exclude', 'self'], 'ignored program not playing: whole sound');
  assert.deepEqual(plan(APPS, ['discord.exe']).args, ['--exclude', '100'], 'Discord left out, root process tree');
  assert.deepEqual(plan(APPS, ['discord.exe', 'spotify.exe']).args, ['--include', '300']);
  const none = plan(APPS, ['discord.exe', 'spotify.exe', 'chrome.exe']);
  assert.equal(none.mode, 'silence');
  assert.equal(none.args, null);
});

test('program list from the helper is checked', () => {
  const apps = parseApps(JSON.stringify([...APPS, { name: 'evil"; rm', pid: 1 }, { name: 'x.exe', pid: -1 }, null]));
  assert.deepEqual(apps.map((a) => a.name), ['Discord.exe', 'Spotify.exe', 'chrome.exe']);
  assert.throws(() => parseApps('not json'), /inválida/);
});

test('helper is found next to the app, in native/, or from the environment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vitra-app-'));
  fs.writeFileSync(path.join(dir, 'vitra-audio.exe'), 'x');
  assert.equal(findHelper({ appDir: dir, env: {} }).cmd, path.join(dir, 'vitra-audio.exe'));
  assert.equal(findHelper({ env: { VITRA_AUDIO_HELPER: 'C:\\h.exe' } }).cmd, 'C:\\h.exe');
  // The built helper is part of the repository.
  assert.ok(findHelper({ appDir: os.tmpdir(), env: {} }).cmd.endsWith(path.join('native', 'vitra-audio.exe')));
});

test('stream: picks the capture, follows changes while live, stops the helper', async (t) => {
  const log = tmpLog();
  t.after(withEnv({ FAKE_APPS: JSON.stringify(APPS), FAKE_LOG: log, FAKE_FAIL: null }));
  const svc = windows();
  let ignore = [];
  let bytes = 0;
  let ended = null;
  const h = await svc.open({ getIgnore: () => ignore, onChunk: (d) => { bytes += d.length; }, onEnd: (e) => { ended = e; } });
  await sleep(150);
  assert.ok(bytes > 0, 'PCM arrives');
  assert.deepEqual(readLog(log), ['--exclude self']);

  ignore = ['discord.exe'];
  await h.refresh();
  await sleep(100);
  ignore = ['discord.exe', 'spotify.exe'];
  await sleep(200); // picked up by the periodic check, no refresh
  assert.deepEqual(readLog(log), ['--exclude self', '--exclude 100', '--include 300']);

  h.close();
  assert.equal(ended, null, 'closed on purpose: no error');
  assert.equal(svc.active, null);
  const after = bytes;
  await sleep(100);
  assert.equal(bytes, after, 'no more sound after close');
});

test('stream: helper that keeps failing ends the stream with a message', async (t) => {
  t.after(withEnv({ FAKE_APPS: '[]', FAKE_LOG: null, FAKE_FAIL: '1' }));
  const svc = windows();
  const ended = new Promise((resolve) => {
    svc.open({ getIgnore: () => ['discord.exe'], onChunk: () => {}, onEnd: resolve });
  });
  // getIgnore has an entry, but nothing is running: plan is the whole sound, which fails.
  const msg = await Promise.race([ended, sleep(3000).then(() => 'timeout')]);
  assert.match(msg, /parou/);
});

test('stream: if the program list cannot be read, nothing is sent', async () => {
  const svc = windows({ helper: { cmd: process.execPath, args: ['-e', 'process.exit(1)'] } });
  await assert.rejects(svc.open({ getIgnore: () => ['discord.exe'], onChunk: () => assert.fail('no sound expected') }), /listar/);
});

test('/api/audio/*: host only, saves the list, streams PCM', async (t) => {
  t.after(withEnv({ FAKE_APPS: JSON.stringify(APPS), FAKE_LOG: null, FAKE_FAIL: null }));
  const state = { audio: windows() };
  const s = await startServer({ ignoreApps: ['Discord.exe'] }, state);
  t.after(() => s.close());
  const key = { 'X-Host-Key': s.config.hostKey };

  assert.equal((await fetch(s.base + '/api/audio/apps')).status, 403, 'no host key');
  assert.equal((await fetch(s.base + '/api/audio/apps', { headers: { 'X-Host-Key': 'wrong' } })).status, 403);
  assert.equal((await fetch(s.base + '/api/audio/apps', { headers: { ...key, 'X-Forwarded-For': '1.2.3.4' } })).status, 403, 'not through a tunnel');

  const apps = await (await fetch(s.base + '/api/audio/apps', { headers: key })).json();
  assert.equal(apps.supported, true);
  assert.deepEqual(apps.apps.map((a) => a.name), ['Discord.exe', 'Spotify.exe', 'chrome.exe'], 'playing first');
  assert.deepEqual(apps.ignore, ['discord.exe'], 'from config');

  const set = await (await fetch(s.base + '/api/audio/ignore?set=' + encodeURIComponent('Spotify.exe,../bad.exe'), { headers: key })).json();
  assert.deepEqual(set.ignore, ['spotify.exe']);

  const ac = new AbortController();
  const r = await fetch(s.base + '/api/audio/stream', { headers: key, signal: ac.signal });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-audio-format'), 's16le;48000;2');
  const { value } = await r.body.getReader().read();
  assert.ok(value.length >= 4);
  assert.equal(Buffer.from(value).readInt16LE(0), 1000, 'fake helper "exclude" capture');
  ac.abort();
  await sleep(100);
  assert.equal(state.audio.active, null, 'friend page closed the stream: helper stopped');

  assert.equal((await fetch(s.base + '/native/vitra-audio.exe')).status, 404, 'helper is not served');
});

test('/api/audio/*: on a PC that cannot do it, the reason is given', async (t) => {
  const s = await startServer({}, { audio: new AudioService({ helper: FAKE, platform: 'linux' }) });
  t.after(() => s.close());
  const key = { 'X-Host-Key': s.config.hostKey };
  const apps = await (await fetch(s.base + '/api/audio/apps', { headers: key })).json();
  assert.equal(apps.supported, false);
  assert.match(apps.reason, /Windows/);
  const r = await fetch(s.base + '/api/audio/stream', { headers: key });
  assert.equal(r.status, 503);
});
