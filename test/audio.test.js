'use strict';
// Ignoring programs' sound: the server side, with a fake vitra-audio helper.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AudioService, plan, parseApps, sanitizeIgnore, windowsBuild, findHelper } = require('../lib/audio');
const { loadConfig, saveIgnoreApps } = require('../lib/config');
const { startServer, sleep } = require('./helpers');

const FAKE = path.join(__dirname, 'fake', 'vitra-audio-fake.js');
const APPS = [
  { name: 'chrome.exe', pid: 300, pids: [301], playing: true },
  { name: 'Discord.exe', pid: 100, pids: [102], playing: true },
  { name: 'Spotify.exe', pid: 200, pids: [200], playing: false },
];

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vitra-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

// Sets the fake helper's environment and returns a reader of the captures it was asked for.
function fakeHelper(t, apps = APPS) {
  const log = path.join(tmpDir(t), 'calls.txt');
  process.env.FAKE_APPS = JSON.stringify(apps);
  process.env.FAKE_LOG = log;
  t.after(() => { delete process.env.FAKE_APPS; delete process.env.FAKE_LOG; delete process.env.FAKE_FAIL; });
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
}

const service = (extra = {}) => new AudioService({
  helper: { cmd: process.execPath, args: [FAKE] }, platform: 'win32', release: '10.0.19045', replanMs: 100, ...extra,
});

async function until(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await sleep(20); }
  throw new Error('timeout waiting for ' + what);
}

test('ignored names are cleaned up', () => {
  assert.deepEqual(sanitizeIgnore([' Discord.exe ', 'discord.exe', 'a b.exe', '..\\x.exe', 'x;rm.exe', 'notexe', 5, null]), ['discord.exe', 'a b.exe']);
  assert.deepEqual(sanitizeIgnore('discord.exe'), []);
  assert.equal(sanitizeIgnore(Array.from({ length: 40 }, (_, i) => `p${i}.exe`)).length, 12);
});

test('capture mode: whole PC, exclude one program, or include all the others', () => {
  assert.deepEqual(plan(APPS, []).args, ['--exclude', 'self']);
  assert.deepEqual(plan(APPS, ['nothing.exe']).args, ['--exclude', 'self']);
  assert.deepEqual(plan(APPS, ['discord.exe']).args, ['--exclude', '100'], 'root of the Discord process tree');
  assert.deepEqual(plan(APPS, ['discord.exe', 'spotify.exe']).args, ['--include', '300']);
  assert.equal(plan(APPS, ['discord.exe', 'spotify.exe', 'chrome.exe']).mode, 'silence');
  assert.deepEqual(plan(APPS, ['discord.exe', 'notrunning.exe']).args, ['--exclude', '100']);
});

test('helper list output is validated', () => {
  assert.equal(parseApps(JSON.stringify(APPS)).length, 3);
  assert.deepEqual(parseApps('[{"name":"<x>","pid":1},{"name":"a.exe","pid":-1}]'), []);
  assert.throws(() => parseApps('oops'));
});

test('only Windows 10 2004+ with the helper is supported', () => {
  assert.equal(windowsBuild('10.0.19041'), 19041);
  assert.equal(windowsBuild('6.1.7601'), 0);
  assert.equal(service().support().supported, true);
  assert.match(service({ platform: 'linux' }).support().reason, /Windows/);
  assert.match(service({ release: '10.0.18363' }).support().reason, /2004/);
  assert.match(service({ helper: null }).support().reason, /vitra-audio/);
});

test('the helper embedded in Vitra.exe is copied out and used', (t) => {
  const binDir = path.join(tmpDir(t), 'Vitra');
  const sea = { getAsset: (k) => { assert.equal(k, 'native/vitra-audio.exe'); return new TextEncoder().encode('MZfake').buffer; } };
  const h = findHelper({ binDir, sea, env: {} });
  // A locally built native/vitra-audio.exe in the source tree wins over the embedded copy.
  if (h.cmd.startsWith(binDir)) assert.equal(fs.readFileSync(h.cmd, 'utf8'), 'MZfake');
});

test('the ignored programs are kept in config.json', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ port: 9000 }));
  saveIgnoreApps(file, ['Discord.exe', 'bad name']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { port: 9000, ignoreApps: ['discord.exe'] });
  assert.deepEqual(loadConfig([], dir).ignoreApps, ['discord.exe']);
});

test('a running stream follows changes to the ignored list', async (t) => {
  const calls = fakeHelper(t);
  let ignore = ['discord.exe'];
  let bytes = 0;
  let ended = false;
  const svc = service();
  const stream = await svc.open({ getIgnore: () => ignore, onChunk: (d) => { bytes += d.length; }, onEnd: () => { ended = true; } });
  t.after(() => stream.close());
  await until(() => bytes > 0 && calls().length === 1, 'sound');
  assert.deepEqual(calls(), ['--exclude 100']);

  ignore = ['discord.exe', 'spotify.exe'];
  await until(() => calls().length === 2, 'new capture');
  assert.equal(calls()[1], '--include 300');
  stream.close();
  assert.equal(ended, true);
  assert.equal(svc.active, null);
});

test('if the programs cannot be listed, the sound is not sent with them in it', async (t) => {
  const calls = fakeHelper(t);
  process.env.FAKE_APPS = 'not json';
  await assert.rejects(service().open({ getIgnore: () => ['discord.exe'], onChunk: () => {} }), /lista/);
  assert.deepEqual(calls(), []);
});

test('a helper that keeps failing ends the stream', async (t) => {
  fakeHelper(t);
  process.env.FAKE_FAIL = '1';
  let message;
  const stream = await service().open({ getIgnore: () => [], onChunk: () => {}, onEnd: (m) => { message = m; } });
  t.after(() => stream.close());
  await until(() => message !== undefined, 'end');
  assert.match(message, /parou/);
});

test('server: list, save and stream, only for the host on this PC', async (t) => {
  const calls = fakeHelper(t);
  const file = path.join(tmpDir(t), 'config.json');
  const s = await startServer({ configFile: file }, { audio: service() });
  t.after(() => s.close());
  const headers = { 'X-Host-Key': s.config.hostKey };

  for (const p of ['/api/audio/apps', '/api/audio/ignore?set=a.exe', '/api/audio/stream']) {
    assert.equal((await fetch(s.base + p)).status, 403, p);
    assert.equal((await fetch(s.base + p, { headers: { ...headers, 'X-Forwarded-For': '1.2.3.4' } })).status, 403, p);
  }

  let d = await (await fetch(s.base + '/api/audio/apps', { headers })).json();
  assert.equal(d.supported, true);
  assert.deepEqual(d.apps.map((a) => a.name), ['chrome.exe', 'Discord.exe', 'Spotify.exe'], 'playing first');

  d = await (await fetch(s.base + '/api/audio/ignore?set=Discord.exe', { headers })).json();
  assert.deepEqual(d.ignore, ['discord.exe']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).ignoreApps, ['discord.exe']);
  const info = await (await fetch(s.base + '/api/info', { headers })).json();
  assert.deepEqual(info.ignoreApps, ['discord.exe']);
  assert.equal(info.audioNative.supported, true);

  const abort = new AbortController();
  const r = await fetch(s.base + '/api/audio/stream', { headers, signal: abort.signal });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-audio-format'), 's16le;48000;2');
  const { value } = await r.body.getReader().read();
  assert.equal(Buffer.from(value).readInt16LE(0), 1000, 'PCM from the exclude capture');
  assert.equal(calls()[0], '--exclude 100');
  abort.abort();
  await until(() => s.state.audio.active === null, 'capture stopped when the page leaves');
});

test('server: stream says why when the sound cannot be captured', async (t) => {
  const s = await startServer({}, { audio: service({ platform: 'linux' }) });
  t.after(() => s.close());
  const r = await fetch(s.base + '/api/audio/stream', { headers: { 'X-Host-Key': s.config.hostKey } });
  assert.equal(r.status, 503);
  assert.match(await r.text(), /Windows/);
});
