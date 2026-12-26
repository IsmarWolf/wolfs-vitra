'use strict';
// Runs the real host and viewer page scripts against the real server, in a
// fake browser (see test/fake/env.js). WebRTC media itself is simulated.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { fork } = require('child_process');
const { startServer, sleep } = require('./helpers');
const fs = require('fs');
const os = require('os');
const { AudioService } = require('../lib/audio');

function openPage(page, origin, hash, flags = '') {
  const child = fork(path.join(__dirname, 'fake', 'run-page.js'), [page, origin, hash, flags], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  let seq = 0;
  const pending = new Map();
  let readyResolve;
  const ready = new Promise((r) => { readyResolve = r; });
  child.on('message', (m) => {
    if (m.ready) readyResolve();
    else if (m.fatal) { readyResolve(); console.error(m.fatal); }
    else if (pending.has(m.seq)) { pending.get(m.seq)(m); pending.delete(m.seq); }
  });
  const call = (msg) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, (m) => (m.ok ? resolve(m.state) : reject(new Error(m.error))));
    child.send({ ...msg, seq: id });
  });
  const api = {
    ready,
    state: () => call({ cmd: 'state' }),
    click: (id) => call({ cmd: 'click', id }),
    set: (id, prop, value, event) => call({ cmd: 'set', id, prop, value, event }),
    // Polls until pred(state) is true.
    async until(pred, ms = 5000, what = 'condition') {
      const end = Date.now() + ms;
      let s;
      while (Date.now() < end) {
        s = await api.state();
        if (pred(s)) return s;
        await sleep(50);
      }
      throw new Error(`timeout waiting for ${what}; last state: ${JSON.stringify(s, null, 1).slice(0, 1500)}`);
    },
    close: () => child.kill(),
  };
  return api;
}

test('link flow: host shares, friend joins by link, settings apply live', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const host = openPage('host', s.base, `#h=${s.config.hostKey}`);
  t.after(() => host.close());
  await host.ready;
  await host.until((st) => st.serverWarnHidden && /http:\/\//.test(st.publicLink) === false, 3000, 'host connected');

  const viewer = openPage('viewer', s.base, `#k=${s.config.key}`);
  t.after(() => viewer.close());
  await viewer.ready;
  let vs = await viewer.state();
  assert.deepEqual(vs.overlays, ['ovJoin'], 'friend first sees the join screen');
  await viewer.set('name', 'value', 'Bia', 'input');
  vs = await viewer.click('btnJoin');
  vs = await viewer.until((st) => /escolher a tela/.test(st.waitText), 3000, 'waiting for host to pick a screen');

  // Host picks a screen.
  await host.click('btnStart');
  const hs = await host.until((st) => st.liveText === 'Compartilhando' && st.peers.some((p) => p.state === 'connected'), 4000, 'host connected to viewer');
  assert.match(hs.captureInfo, /Tela inteira: 2560×1440/);
  assert.equal(hs.viewerCount, '1');
  assert.match(hs.viewers[0], /Bia/);
  assert.match(hs.viewers[0], /rede local/);

  vs = await viewer.until((st) => st.videoHasStream && st.overlays.length === 0, 4000, 'viewer playing video');
  assert.equal(vs.videoHidden, false);

  // Encoder got the settings: default 1080p on a 1440p screen => scale 1.33.
  const enc = hs.peers.find((p) => p.state === 'connected').lastParams.encodings[0];
  assert.equal(enc.maxBitrate, 6000000);
  assert.equal(enc.maxFramerate, 30);
  assert.equal(enc.scaleResolutionDownBy, 1.33);

  // Viewer stats reach the host's list.
  const withStats = await host.until((st) => /FPS/.test(st.viewers[0] || ''), 4000, 'stats on host');
  assert.match(withStats.viewers[0], /ping \d+ ms/);
  assert.match(withStats.viewers[0], /atraso ~\d+ ms/);
  vs = await viewer.state();
  assert.match(vs.stats, /Caminho \| direto \(internet\)/);
  assert.match(vs.stats, /Atraso estimado \| ~\d+ ms/);
  assert.match(vs.quality, /^Atraso ~\d+ ms$/, 'delay badge on the video');

  // Change FPS live: applied to the encoder without reconnecting.
  const before = (await host.state()).peers.length;
  await host.set('fps', 'value', '60');
  const after = await host.until((st) => st.peers.some((p) => p.lastParams && p.lastParams.encodings[0].maxFramerate === 60), 3000, 'fps 60 applied');
  assert.equal(after.peers.length, before, 'no new connection for an FPS change');

  // Changing codec reconnects with that codec first.
  await host.set('codec', 'value', 'H264');
  const re = await host.until((st) => st.peers.length > before && st.peers[st.peers.length - 1].codecs[0] === 'video/H264', 3000, 'renegotiated with H264');
  assert.ok(re);
  await viewer.until((st) => st.videoHasStream && st.overlays.length === 0, 4000, 'viewer back after renegotiation');

  // Host stops: viewer is told.
  await host.click('btnStop');
  await viewer.until((st) => /pausado/.test(st.waitText) && st.overlays.includes('ovWait'), 3000, 'viewer sees pause');
});

test('backup mode: when the direct connection fails, the friend gets pictures through the PC', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const host = openPage('host', s.base, `#h=${s.config.hostKey}`);
  t.after(() => host.close());
  await host.ready;
  await host.click('btnStart');
  await host.until((st) => st.liveText === 'Compartilhando', 3000, 'host live');

  // The viewer's fake WebRTC always ends 'failed', like a network with no direct path.
  const viewer = openPage('viewer', s.base, `#k=${s.config.key}`, 'rtcfail');
  t.after(() => viewer.close());
  await viewer.ready;
  await viewer.click('btnJoin');
  const vs = await viewer.until((st) => st.canvasDraws > 3 && st.overlays.length === 0, 20000, 'backup frames drawn');
  assert.equal(vs.canvasHidden, false);
  assert.match(vs.title, /modo reserva/);
  assert.equal(vs.rtcAttempts, 2, 'tries the direct connection twice before backup mode');
  assert.match(vs.modeNote, /Modo reserva .*não conseguiram se ligar direto.*2 vezes/, 'viewer sees why');
  const hs = await host.until((st) => /modo reserva/.test(st.viewers[0] || ''), 3000, 'host lists backup viewer');
  assert.match(hs.viewers[0], /Modo reserva porque .*não conseguiram se ligar direto/, 'host sees why');
  assert.ok(s.hub.stats.framesIn > 3, 'host sent JPEG frames');
});

test('invite-code flow without the server link', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const host = openPage('host', s.base, `#h=${s.config.hostKey}`);
  t.after(() => host.close());
  await host.ready;
  await host.click('btnStart');
  await host.until((st) => st.liveText === 'Compartilhando', 3000, 'host live');
  await host.click('btnInvite');
  const hs = await host.until((st) => /^TELA1-/.test(st.inviteCode), 4000, 'invite code');

  // Friend opens the saved assistir.html (file://, no server).
  const viewer = openPage('viewer', 'file:///C:/Users/amigo/Downloads/assistir.html', '');
  t.after(() => viewer.close());
  await viewer.ready;
  let vs = await viewer.state();
  assert.deepEqual(vs.overlays, ['ovCode']);
  await viewer.set('offerCode', 'value', hs.inviteCode, 'input');
  await viewer.click('btnMakeAnswer');
  vs = await viewer.until((st) => /^RESP1-/.test(st.answerOut), 4000, 'answer code');

  await host.set('answerCode', 'value', vs.answerOut, 'input');
  await host.click('btnAnswer');
  const done = await host.until((st) => st.peers.some((p) => p.state === 'connected') && /por convite/.test(st.viewers[0] || ''), 4000, 'host connected by code');
  assert.match(done.viewers[0], /Convite 1/);
  await viewer.until((st) => st.videoHasStream && st.overlays.length === 0, 4000, 'friend sees the screen');
});

test('wrong link: friend gets a clear message', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const viewer = openPage('viewer', s.base, '#k=linkvelho123');
  t.after(() => viewer.close());
  await viewer.ready;
  await viewer.click('btnJoin');
  const vs = await viewer.until((st) => st.overlays.includes('ovError'), 3000, 'error shown');
  assert.match(vs.errText, /link está incompleto ou a chave mudou/);
});

test('interface: first-run state, presets, messages instead of pop-ups', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const host = openPage('host', s.base, `#h=${s.config.hostKey}`);
  t.after(() => host.close());
  await host.ready;
  let hs = await host.state();
  assert.equal(hs.emptyHidden, false, 'big start panel shown before sharing');
  assert.equal(hs.inviteDisabled, true, 'invite code needs a screen first');
  assert.ok(hs.presets.includes('Filmes e vídeos:true'), 'default settings match the video preset');
  assert.match(hs.summary, /^1080p · 30 FPS · 6,0 Mbps$/);

  await host.click('btnStart');
  hs = await host.until((st) => st.liveText === 'Compartilhando', 3000, 'live');
  assert.equal(hs.emptyHidden, true);
  assert.equal(hs.inviteDisabled, false);
  assert.match(hs.title, /Ao vivo/);

  // Moving a slider away from every preset shows "Personalizado".
  await host.set('fps', 'value', '48');
  hs = await host.until((st) => /^Personalizado: /.test(st.summary), 2000, 'custom summary');
  assert.ok(hs.presets.every((p) => p.endsWith(':false')));

  // A friend joining shows a short message.
  const viewer = openPage('viewer', s.base, `#k=${s.config.key}`);
  t.after(() => viewer.close());
  await viewer.ready;
  await viewer.set('name', 'value', 'Caio', 'input');
  await viewer.click('btnJoin');
  hs = await host.until((st) => st.toasts.some((x) => /Caio entrou/.test(x)), 3000, 'join message');

  // Wrong code pasted as an answer: message next to the box, no pop-up.
  await host.click('btnInvite');
  const withCode = await host.until((st) => /^TELA1-/.test(st.inviteCode), 4000, 'invite code');
  await host.set('answerCode', 'value', withCode.inviteCode, 'input');
  await host.click('btnAnswer');
  hs = await host.until((st) => /convite, não uma resposta/.test(st.answerErr), 3000, 'inline error');
  assert.ok(!hs.log.some((l) => l.startsWith('alert')), 'no alert boxes');

  // Viewer: stats button reflects its state.
  let vs = await viewer.until((st) => st.overlays.length === 0, 4000, 'viewer playing');
  await viewer.click('btnStats');
  vs = await viewer.state();
  assert.equal(vs.statsHidden, false);
  assert.equal(vs.statsPressed, 'true');
});

test('interface: invite-code page explains mistakes in place', async (t) => {
  const viewer = openPage('viewer', 'file:///C:/Users/amigo/Downloads/assistir.html', '');
  t.after(() => viewer.close());
  await viewer.ready;
  let vs = await viewer.state();
  assert.equal(vs.focused, 'offerCode', 'cursor starts in the code box');
  await viewer.click('btnMakeAnswer');
  vs = await viewer.state();
  assert.match(vs.offerErr, /Cole o código/);
  await viewer.set('offerCode', 'value', 'qualquer coisa', 'input');
  await viewer.click('btnMakeAnswer');
  vs = await viewer.until((st) => st.offerErr && !/Cole o código de convite primeiro/.test(st.offerErr), 3000, 'decode error');
  assert.ok(!vs.log.some((l) => l.startsWith('alert')), 'no alert boxes');
});

test('ignore Discord: the sound comes from Vitra.exe without it, and the choice is saved', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vitra-'));
  process.env.FAKE_APPS = JSON.stringify([{ name: 'Discord.exe', pid: 100, pids: [100], playing: true }]);
  process.env.FAKE_LOG = path.join(dir, 'calls.txt');
  const audio = new AudioService({
    helper: { cmd: process.execPath, args: [path.join(__dirname, 'fake', 'vitra-audio-fake.js')] },
    platform: 'win32', release: '10.0.19045', replanMs: 200,
  });
  const s = await startServer({ configFile: path.join(dir, 'config.json') }, { audio });
  t.after(async () => { await s.close(); delete process.env.FAKE_APPS; delete process.env.FAKE_LOG; fs.rmSync(dir, { recursive: true, force: true }); });
  const host = openPage('host', s.base, `#h=${s.config.hostKey}`);
  t.after(() => host.close());
  await host.ready;
  const listed = await host.until((st) => st.appRows.some((r) => /Discord/.test(r)), 4000, 'program list');
  assert.match(listed.appRows[0], /Discord \| tocando \| sugerido/);

  const viewer = openPage('viewer', s.base, `#k=${s.config.key}`);
  t.after(() => viewer.close());
  await viewer.ready;
  await viewer.click('btnJoin');
  await host.click('btnStart');
  let hs = await host.until((st) => st.peers.some((p) => p.state === 'connected'), 4000, 'connected without sound');
  assert.deepEqual(hs.senderKinds.at(-1), ['video']);

  // Tick "Discord": sound is turned on, without it, and without choosing the screen again.
  await host.set('app-discord.exe', 'checked', true);
  hs = await host.until((st) => st.audio.frames > 0 && st.senderKinds.at(-1).includes('audio'), 5000, 'native sound');
  assert.equal(hs.audioChecked, true);
  assert.match(hs.captureInfo, /com som \(sem 1 programa\)/);
  assert.match(hs.audioHint, /sem: Discord/);
  assert.equal(hs.log.filter((l) => l.startsWith('getDisplayMedia')).length, 1, 'no second screen picker');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).ignoreApps, ['discord.exe']);
  assert.equal(fs.readFileSync(path.join(dir, 'calls.txt'), 'utf8').split('\n')[0], '--exclude 100');

  // Switching screens keeps the same sound and does not ask the browser for its own.
  await host.click('btnSwitch');
  hs = await host.until((st) => st.log.filter((l) => l.startsWith('getDisplayMedia')).length === 2, 3000, 'second picker');
  assert.ok(!hs.log.some((l) => /^getDisplayMedia.* audio$/.test(l)));
  assert.equal(hs.audio.contexts, 1);

  // Untick: back to the browser's own sound (the screen picker opens again, asking for audio).
  await host.set('app-discord.exe', 'checked', false);
  hs = await host.until((st) => st.audio.closed === 1 && st.log.some((l) => /^getDisplayMedia.* audio$/.test(l))
    && st.senderKinds.at(-1).includes('audio'), 4000, 'browser sound back');
  assert.doesNotMatch(hs.captureInfo, /sem 1/);

  // Tick again, then stop: the helper stops too.
  await host.set('app-discord.exe', 'checked', true);
  await host.until((st) => st.audio.contexts === 2 && /sem 1 programa/.test(st.captureInfo), 4000, 'native sound again');
  await host.click('btnStop');
  await host.until((st) => st.audio.closed === 2, 3000, 'sound stopped');
  const end = Date.now() + 3000;
  while (audio.active && Date.now() < end) await sleep(50);
  assert.equal(audio.active, null, 'helper stopped');
});
