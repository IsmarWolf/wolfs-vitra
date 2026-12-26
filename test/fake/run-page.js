'use strict';
// Child process: loads one real page script (host or viewer) inside the fake
// browser and obeys commands from the test over IPC.
const path = require('path');
const fs = require('fs');
const vm = require('vm');
const { pathToFileURL } = require('url');
const env = require('./env');

const [, , page, origin, hash, flags] = process.argv;
const PUB = path.join(__dirname, '..', '..', 'public');
const { document, log, rtc, audio } = env.install({
  htmlPath: path.join(PUB, page === 'host' ? 'host.html' : 'index.html'), origin, hash,
});
if (flags && flags.includes('rtcfail')) rtc.fail = true;

window.Invite = require(path.join(PUB, 'js', 'invite.js'));

function textTree(el, depth = 0) {
  if (!el || depth > 4) return '';
  return [el.textContent || '', ...(el.children || []).map((c) => textTree(c, depth + 1))].filter(Boolean).join(' | ');
}

function snapshot() {
  const $ = (id) => document.getElementById(id);
  const hidden = (id) => !$(id) || $(id).classList.contains('hidden');
  if (page === 'host') {
    return {
      liveText: $('liveText').textContent,
      viewerCount: $('viewerCount').textContent,
      viewers: $('viewers').children.map((r) => textTree(r)),
      publicLink: $('publicLink').value,
      captureInfo: $('captureInfo').textContent,
      inviteCode: $('inviteCode').value,
      inviteStatus: $('inviteStatus').textContent,
      serverWarnHidden: hidden('serverWarn'),
      emptyHidden: hidden('emptyState'),
      inviteDisabled: $('btnInvite').disabled,
      presets: $('presets').children.map((b) => `${b.textContent}:${b.getAttribute('aria-pressed')}`),
      summary: $('qualitySummary').textContent,
      uploadHint: $('uploadHint').textContent,
      toasts: $('toasts').children.map((t) => t.textContent),
      appRows: $('appsList').children.map((r) => textTree(r)),
      appsStatus: $('appsStatus').textContent,
      appsHint: $('appsHint').textContent,
      audio: { ...audio, tracks: audio.tracks.length },
      audioHint: $('recaptureHint').textContent,
      audioChecked: $('audio').checked,
      senderKinds: rtc.peers.map((p) => p.transceivers.map((t) => t.sender.track.kind)),
      answerErr: $('answerErr').textContent,
      title: document.title,
      peers: rtc.peers.map((p) => ({ state: p.connectionState, params: p.paramsSet.length, lastParams: p.paramsSet[p.paramsSet.length - 1], codecs: (p.transceivers[0] && p.transceivers[0].codecs || []).map((c) => c.mimeType), tracks: p.transceivers.map((t) => t.sender.track.kind) })),
      log: log.slice(),
    };
  }
  return {
    overlays: ['ovJoin', 'ovCode', 'ovWait', 'ovError'].filter((id) => !hidden(id)),
    waitText: $('waitText').textContent,
    errText: $('errText').textContent,
    title: $('title').textContent,
    stats: textTree($('stats')),
    quality: $('quality').textContent,
    videoHasStream: !!$('video').srcObject,
    videoHidden: hidden('video'),
    canvasHidden: hidden('canvas'),
    canvasDraws: $('canvas').draws || 0,
    modeNote: hidden('modeNote') ? '' : $('modeNote').textContent,
    rtcAttempts: rtc.attempts || 0,
    answerOut: $('answerOut').value,
    soundButton: !hidden('btnSound'),
    statsHidden: hidden('stats'),
    statsPressed: $('btnStats').getAttribute('aria-pressed'),
    offerErr: $('offerErr').textContent,
    focused: env.focused.id,
    peers: rtc.peers.map((p) => ({ state: p.connectionState })),
    log: log.slice(),
  };
}

process.on('message', async (m) => {
  try {
    const el = m.id ? document.getElementById(m.id) : null;
    if (m.cmd === 'click') el.dispatch('click');
    else if (m.cmd === 'set') { el[m.prop] = m.value; el.dispatch(m.event || 'change'); }
    else if (m.cmd === 'toggleApp') {
      // Checkbox of one row in "Sons que o amigo não ouve" (rows are made by the script, no id lookup).
      const row = document.getElementById('appsList').children.find((r) => r.children[0].children[0].id === 'app-' + m.name);
      const box = row.children[0].children[0];
      box.checked = m.value;
      box.dispatch('change');
    } else if (m.cmd === 'copyButton') document.querySelectorAll('[data-copy]').find((b) => b.dataset.copy === m.target).click();
    process.send({ seq: m.seq, ok: true, state: snapshot() });
  } catch (e) {
    process.send({ seq: m.seq, ok: false, error: e.stack });
  }
});

(async () => {
  if (page === 'host') await import(pathToFileURL(path.join(PUB, 'js', 'host.mjs')).href);
  else vm.runInThisContext(fs.readFileSync(path.join(PUB, 'js', 'viewer.js'), 'utf8'), { filename: 'viewer.js' });
  process.send({ ready: true });
})().catch((e) => { process.send({ fatal: e.stack }); });
