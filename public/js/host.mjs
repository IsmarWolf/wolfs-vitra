// Host page: captures the screen and sends it to each viewer over WebRTC.
import {
  DEFAULT_SETTINGS, PRESETS, normalizeSettings, applyPreset, displayMediaOptions,
  trackConstraints, contentHint, mergeSenderParameters, orderCodecs, diffSettings,
  estimateUploadMbps,
} from './settings.mjs';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

// Short messages at the bottom of the page (instead of alert boxes).
function toast(text, kind = '') {
  const t = el('div', 'toast' + (kind ? ' ' + kind : ''), text);
  $('toasts').appendChild(t);
  setTimeout(() => { if (t.remove) t.remove(); }, kind === 'bad' ? 7000 : 3500);
}

function pageWarn(title, text) {
  $('pageWarnTitle').textContent = title;
  $('pageWarnText').textContent = text;
  $('pageWarn').classList.remove('hidden');
}
// Cloud mode: the page comes from the Cloudflare Worker, not from this PC. The room and
// host keys are made here and kept, so the friend's link survives a reload.
const CLOUD = !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
if (CLOUD && !new URLSearchParams(location.hash.slice(1)).get('h')) {
  const rnd = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
  const saved = JSON.parse(localStorage.getItem('tela.cloud.v1') || 'null') || { h: rnd(24), k: rnd(16) };
  localStorage.setItem('tela.cloud.v1', JSON.stringify(saved));
  history.replaceState(null, '', `#h=${saved.h}&k=${saved.k}`);
}
const hostKey = new URLSearchParams(location.hash.slice(1)).get('h') || '';
const roomKey = new URLSearchParams(location.hash.slice(1)).get('k') || ''; // only in cloud mode
const STORAGE = 'tela.settings.v1';

let settings = normalizeSettings(JSON.parse(localStorage.getItem(STORAGE) || '{}'));
let stream = null;
let ws = null;
let iceServers = [];
let jpegViewers = 0;
const peers = new Map(); // id -> { pc, videoSender, kind:'ws'|'code', name, info, stats, pending:[] }

// ---------- server connection ----------
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?role=host&h=${encodeURIComponent(hostKey)}&k=${encodeURIComponent(roomKey)}`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { $('serverWarn').classList.add('hidden'); sendSettings(); };
  ws.onclose = () => {
    $('serverWarn').classList.remove('hidden');
    for (const [id, p] of peers) if (p.kind === 'ws') closePeer(id);
    setTimeout(connect, 1500);
  };
  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    onServerMessage(m);
  };
}

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function onServerMessage(m) {
  switch (m.t) {
    case 'host-welcome':
      iceServers = m.iceServers || [];
      for (const v of m.viewers || []) addViewer(v);
      break;
    case 'viewer-join':
      addViewer(m);
      toast(`${m.name || 'Visitante'} entrou${m.lan ? ' (rede local)' : ''}.`, 'ok');
      break;
    case 'viewer-leave': {
      const p = peers.get(m.id);
      if (p) toast(`${p.info.name || 'Visitante'} saiu.`);
      closePeer(m.id);
      break;
    }
    case 'viewer-mode': {
      const p = peers.get(m.id);
      if (p) {
        p.info.mode = m.mode;
        if (m.mode === 'jpeg' && p.pc) { p.pc.close(); p.pc = null; }
        if (m.mode === 'rtc' && !p.pc && stream) startPeer(m.id);
      }
      renderViewers();
      break;
    }
    case 'viewer-stats': {
      const p = peers.get(m.id);
      if (p) { p.stats = m.stats; renderViewers(); }
      break;
    }
    case 'signal': onSignal(m.id, m.data); break;
    case 'jpeg-viewers': jpegViewers = m.count; updateJpegLoop(); break;
    case 'replaced':
      if (stream) stopCapture();
      pageWarn('Esta aba parou.', 'A página de compartilhar foi aberta em outra aba ou janela. Use a mais recente.');
      break;
    default: break;
  }
}

// ---------- capture ----------
async function startCapture() {
  let s;
  try {
    s = await navigator.mediaDevices.getDisplayMedia(displayMediaOptions(settings));
  } catch (e) {
    if (e.name === 'NotAllowedError') toast('Nenhuma tela foi escolhida.');
    else toast('Não foi possível capturar a tela: ' + e.message, 'bad');
    return;
  }
  const hadAudio = stream ? stream.getAudioTracks().length > 0 : null;
  const old = stream;
  stopJpegTrack();
  stream = s;
  const vt = stream.getVideoTracks()[0];
  vt.contentHint = contentHint(settings);
  vt.addEventListener('ended', () => { if (stream === s) stopCapture(); });
  $('preview').srcObject = $('showPreview').checked ? stream : null;

  const hasAudio = stream.getAudioTracks().length > 0;
  if (old && hadAudio === hasAudio) {
    // Same kind of tracks: swap without reconnecting anyone.
    for (const p of peers.values()) await swapTracks(p);
    old.getTracks().forEach((t) => t.stop());
  } else {
    if (old) old.getTracks().forEach((t) => t.stop());
    for (const id of peers.keys()) {
      const p = peers.get(id);
      if (p.kind === 'ws' && p.info.mode !== 'jpeg') startPeer(id);
      else if (p.kind === 'code') closePeer(id);
    }
  }
  setLive(true);
  updateCaptureInfo();
  updateJpegLoop();
  sendSettings();
}

function stopCapture() {
  stopJpegTrack();
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  $('preview').srcObject = null;
  for (const [id, p] of peers) {
    if (p.kind === 'code') closePeer(id);
    else if (p.pc) { p.pc.close(); p.pc = null; }
  }
  wsSend({ t: 'stopped' });
  setLive(false);
  updateCaptureInfo();
  updateJpegLoop();
  renderViewers();
}

async function swapTracks(p) {
  if (!p.pc) return;
  for (const sender of p.pc.getSenders()) {
    if (!sender.track) continue;
    const t = sender.track.kind === 'video' ? stream.getVideoTracks()[0] : stream.getAudioTracks()[0];
    if (t) await sender.replaceTrack(t);
  }
  await applyEncoding(p);
}

function setLive(on) {
  $('liveStatus').classList.toggle('live', on);
  $('liveText').textContent = on ? 'Compartilhando' : 'Parado';
  $('emptyState').classList.toggle('hidden', on);
  $('liveBadge').classList.toggle('hidden', !on);
  $('btnStart').classList.toggle('hidden', on);
  $('btnSwitch').classList.toggle('hidden', !on);
  $('btnStop').classList.toggle('hidden', !on);
  $('inviteCard').classList.toggle('ready', on);
  $('btnInvite').disabled = !on;
  $('inviteStatus').textContent = on ? '' : 'Comece a compartilhar para criar um convite.';
  document.title = on ? '● Ao vivo · Compartilhar tela' : 'Compartilhar tela';
  updateLiveMeta();
}

function updateLiveMeta() {
  const n = peers.size;
  $('liveMeta').textContent = stream && n ? ` · ${n} assistindo` : '';
}

function updateCaptureInfo() {
  if (!stream) { $('captureInfo').textContent = 'Nada sendo compartilhado.'; return; }
  const st = stream.getVideoTracks()[0].getSettings();
  const kind = { monitor: 'Tela inteira', window: 'Janela', browser: 'Aba' }[st.displaySurface] || 'Captura';
  const audio = stream.getAudioTracks().length ? ', com som' : '';
  $('captureInfo').textContent = `${kind}: ${st.width}×${st.height} a ${Math.round(st.frameRate || settings.fps)} FPS${audio}`;
}

// ---------- WebRTC ----------
function addViewer(v) {
  if (!peers.has(v.id)) peers.set(v.id, { kind: 'ws', info: v, pc: null, pending: [], stats: null, name: v.name });
  else peers.get(v.id).info = v;
  if (stream && v.mode !== 'jpeg') startPeer(v.id);
  renderViewers();
}

function newPeerConnection() {
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  const vt = stream.getVideoTracks()[0];
  const vtx = pc.addTransceiver(vt, { direction: 'sendonly', streams: [stream] });
  const at = stream.getAudioTracks()[0];
  if (at) pc.addTransceiver(at, { direction: 'sendonly', streams: [stream] });
  try {
    const caps = RTCRtpSender.getCapabilities('video');
    if (caps && vtx.setCodecPreferences) vtx.setCodecPreferences(orderCodecs(caps.codecs, settings.codec));
  } catch (e) { console.warn('codec preference', e); }
  return { pc, videoSender: vtx.sender };
}

async function startPeer(id) {
  const p = peers.get(id);
  if (!p || !stream) return;
  if (p.pc) p.pc.close();
  const { pc, videoSender } = newPeerConnection();
  p.pc = pc;
  p.videoSender = videoSender;
  p.pending = [];
  pc.onicecandidate = (e) => {
    if (e.candidate) wsSend({ t: 'signal', id, data: { candidate: e.candidate.toJSON() } });
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') applyEncoding(p);
    renderViewers();
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  wsSend({ t: 'signal', id, data: { sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } } });
  applyEncoding(p);
  renderViewers();
}

async function onSignal(id, data) {
  const p = peers.get(id);
  if (!p || !p.pc || !data) return;
  try {
    if (data.sdp && data.sdp.type === 'answer') {
      await p.pc.setRemoteDescription(data.sdp);
      for (const c of p.pending.splice(0)) await p.pc.addIceCandidate(c).catch(() => {});
    } else if (data.candidate) {
      if (p.pc.remoteDescription) await p.pc.addIceCandidate(data.candidate).catch(() => {});
      else p.pending.push(data.candidate);
    }
  } catch (e) {
    console.warn('signal', e);
  }
}

async function applyEncoding(p) {
  if (!p.videoSender || !stream) return;
  try {
    const st = stream.getVideoTracks()[0].getSettings();
    const params = mergeSenderParameters(p.videoSender.getParameters(), settings, st);
    await p.videoSender.setParameters(params);
  } catch (e) {
    console.warn('setParameters', e);
  }
}

function closePeer(id) {
  const p = peers.get(id);
  if (p && p.pc) p.pc.close();
  peers.delete(id);
  renderViewers();
}

// ---------- invite codes (no open port needed) ----------
let codePeerSeq = 0;
let pendingCodePeer = null;

function waitForIceGathering(pc, ms = 5000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
    });
  });
}

async function createInvite() {
  if (!stream) { toast('Primeiro escolha a tela para compartilhar.', 'warn'); return; }
  if (pendingCodePeer) closePeer(pendingCodePeer);
  const id = 'code-' + (++codePeerSeq);
  const { pc, videoSender } = newPeerConnection();
  const p = { kind: 'code', pc, videoSender, pending: [], stats: null, name: `Convite ${codePeerSeq}`, info: { id, mode: 'rtc', name: `Convite ${codePeerSeq}` } };
  peers.set(id, p);
  pendingCodePeer = id;
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') { applyEncoding(p); pollCodePeerStats(id); }
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') { /* keep row so user sees it */ }
    renderViewers();
  };
  $('inviteStatus').textContent = 'Preparando…';
  await pc.setLocalDescription(await pc.createOffer());
  await waitForIceGathering(pc);
  const code = await window.Invite.encodeOffer(pc.localDescription.sdp, { ice: iceServers });
  $('inviteCode').value = code;
  $('inviteStatus').textContent = 'Pronto. Copie e mande para o seu amigo.';
  applyEncoding(p);
  renderViewers();
}

async function acceptAnswer() {
  const code = $('answerCode').value.trim();
  if (!code) return;
  const p = pendingCodePeer && peers.get(pendingCodePeer);
  $('answerErr').textContent = '';
  if (!p) { $('answerErr').textContent = 'Crie um convite primeiro.'; return; }
  try {
    const obj = await window.Invite.decode(code);
    if (obj.kind !== 'answer') throw new Error('Este é um código de convite, não uma resposta. Cole o código que começa com RESP1-.');
    await p.pc.setRemoteDescription({ type: 'answer', sdp: obj.sdp });
    $('inviteStatus').textContent = 'Conectando…';
    $('answerCode').value = '';
    $('inviteCode').value = '';
    pendingCodePeer = null;
  } catch (e) {
    $('answerErr').textContent = e.message;
  }
}

// Invite-code viewers have no server link, so the host reads their stats itself.
function pollCodePeerStats(id) {
  let lastBytes = 0;
  let lastTs = 0;
  const timer = setInterval(async () => {
    const p = peers.get(id);
    if (!p || !p.pc || p.pc.connectionState === 'closed') { clearInterval(timer); return; }
    const rep = await p.pc.getStats();
    let out = null;
    let rtt = null;
    rep.forEach((r) => {
      if (r.type === 'outbound-rtp' && r.kind === 'video') out = r;
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') rtt = r.currentRoundTripTime;
    });
    if (out) {
      const kbps = lastTs ? Math.round((out.bytesSent - lastBytes) * 8 / (out.timestamp - lastTs)) : 0;
      lastBytes = out.bytesSent; lastTs = out.timestamp;
      p.stats = { fps: out.framesPerSecond || 0, kbps, rttMs: rtt != null ? Math.round(rtt * 1000) : null, w: out.frameWidth, h: out.frameHeight };
      renderViewers();
    }
  }, 1000);
}

// ---------- backup mode: JPEG frames through this PC's server ----------
let jpegRunning = false;
let jpegToken = 0;
let jpegTrack = null; // clone used by the backup loop; stopping it ends the loop

function stopJpegTrack() {
  if (jpegTrack) { jpegTrack.stop(); jpegTrack = null; }
}

function updateJpegLoop() {
  const want = !!stream && jpegViewers > 0;
  if (want && !jpegRunning) runJpegLoop();
  if (!want) { jpegRunning = false; jpegToken++; stopJpegTrack(); }
}

function canSendJpeg() {
  return ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 512 * 1024;
}

function jpegSize(w, h) {
  const scale = Math.min(1, settings.jpegMaxWidth / w);
  return [Math.max(2, Math.round(w * scale)), Math.max(2, Math.round(h * scale))];
}

// Preferred path (Chrome/Edge): frames arrive as they are captured, with no
// timers involved, so it keeps working when this tab is in the background.
async function runJpegLoopFrames(token) {
  const track = stream.getVideoTracks()[0].clone();
  jpegTrack = track;
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  const canvas = new OffscreenCanvas(2, 2);
  const ctx = canvas.getContext('2d', { alpha: false });
  let last = 0;
  let busy = false;
  const capturedStream = stream;
  try {
    while (jpegRunning && token === jpegToken && stream === capturedStream) {
      const { value: frame, done } = await reader.read();
      if (done) break;
      const now = performance.now();
      if (busy || now - last < 1000 / settings.jpegFps - 2 || !canSendJpeg()) { frame.close(); continue; }
      last = now;
      busy = true;
      const [w, h] = jpegSize(frame.displayWidth, frame.displayHeight);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      ctx.drawImage(frame, 0, 0, w, h);
      frame.close();
      canvas.convertToBlob({ type: 'image/jpeg', quality: settings.jpegQuality })
        .then((b) => b.arrayBuffer())
        .then((buf) => { if (token === jpegToken && canSendJpeg()) ws.send(buf); })
        .catch(() => {})
        .finally(() => { busy = false; });
    }
  } finally {
    reader.cancel().catch(() => {});
    track.stop();
    if (jpegTrack === track) jpegTrack = null;
  }
}

// Fallback path for browsers without MediaStreamTrackProcessor.
async function runJpegLoopTimer(token) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  const capturedStream = stream;
  video.srcObject = new MediaStream(stream.getVideoTracks());
  await video.play().catch(() => {});
  while (jpegRunning && token === jpegToken && stream === capturedStream) {
    const started = performance.now();
    if (video.videoWidth && canSendJpeg()) {
      const [w, h] = jpegSize(video.videoWidth, video.videoHeight);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      ctx.drawImage(video, 0, 0, w, h);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', settings.jpegQuality));
      if (blob && token === jpegToken && canSendJpeg()) ws.send(await blob.arrayBuffer());
    }
    const wait = Math.max(0, 1000 / settings.jpegFps - (performance.now() - started));
    await new Promise((r) => setTimeout(r, wait));
  }
  video.srcObject = null;
}

async function runJpegLoop() {
  jpegRunning = true;
  const token = ++jpegToken;
  try {
    if (typeof MediaStreamTrackProcessor === 'function' && typeof OffscreenCanvas === 'function') await runJpegLoopFrames(token);
    else await runJpegLoopTimer(token);
  } catch (e) {
    console.warn('backup mode', e);
  }
  if (token === jpegToken) {
    jpegRunning = false;
    // The capture changed (new screen chosen): start again on the new one.
    setTimeout(updateJpegLoop, 300);
  }
}

// ---------- settings UI ----------
function sendSettings() {
  const st = stream ? stream.getVideoTracks()[0].getSettings() : null;
  wsSend({ t: 'settings', settings: { ...settings, live: !!stream, width: st && st.width, height: st && st.height } });
}

const RES_LABEL = { source: 'Resolução original', 2160: '4K', 1440: '1440p', 1080: '1080p', 720: '720p', 540: '540p', 360: '360p' };
const PRESET_KEYS = ['fps', 'resolution', 'bitrateKbps', 'priority', 'codec'];
const presetButtons = [];

function bitrateText(kbps) {
  return kbps === 0 ? 'automática' : `${(kbps / 1000).toFixed(kbps < 10000 ? 1 : 0).replace('.', ',')} Mbps`;
}

function matchesPreset(s, values) {
  return PRESET_KEYS.every((k) => !(k in values) || values[k] === s[k]);
}

function fillLabels(s) {
  $('fpsVal').textContent = `${s.fps} FPS`;
  $('bitrateVal').textContent = s.bitrateKbps === 0 ? 'Automática' : bitrateText(s.bitrateKbps);
  $('jpegFpsVal').textContent = `${s.jpegFps} FPS`;
  $('jpegQualityVal').textContent = Math.round(s.jpegQuality * 100) + '%';
  const n = Math.max(1, [...peers.values()].filter((p) => p.info.mode !== 'jpeg').length);

  $('uploadHint').textContent = `Usa cerca de ${String(estimateUploadMbps(s, n)).replace('.', ',')} Mbps do seu upload com ${n} pessoa${n > 1 ? 's' : ''} assistindo.`;
  let any = false;
  for (const { b, values } of presetButtons) {
    const on = !any && matchesPreset(s, values);
    if (on) any = true;
    if (b.setAttribute) b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  const custom = any ? '' : 'Personalizado: ';
  $('qualitySummary').textContent = `${custom}${RES_LABEL[s.resolution] || s.resolution} · ${s.fps} FPS · ${bitrateText(s.bitrateKbps)}`;
}

function fillForm() {
  $('fps').value = settings.fps;
  $('resolution').value = settings.resolution;
  $('priority').value = settings.priority;
  $('bitrate').value = settings.bitrateKbps;
  $('codec').value = settings.codec;
  $('cursor').value = settings.cursor;
  $('audio').checked = settings.audio;
  $('jpegFps').value = settings.jpegFps;
  $('jpegQuality').value = settings.jpegQuality;
  $('jpegMaxWidth').value = String(settings.jpegMaxWidth);
  fillLabels(settings);
}

async function updateSettings(next) {
  const prev = settings;
  settings = normalizeSettings(next);
  localStorage.setItem(STORAGE, JSON.stringify(settings));
  fillForm();
  const d = diffSettings(prev, settings);
  if (stream && d.live) {
    const vt = stream.getVideoTracks()[0];
    vt.contentHint = contentHint(settings);
    await vt.applyConstraints(trackConstraints(settings)).catch((e) => console.warn('applyConstraints', e));
    for (const p of peers.values()) await applyEncoding(p);
    updateCaptureInfo();
  }
  if (stream && d.needsRenegotiation) {
    for (const [id, p] of peers) if (p.kind === 'ws' && p.info.mode !== 'jpeg') startPeer(id);
  }
  if (stream && prev.audio !== settings.audio) toast('Para mudar o som, clique em Trocar tela e escolha de novo.');
  sendSettings();
}

async function copyFrom(id, button) {
  const box = $(id);
  if (!box.value || /^(Procurando|IP público|Não foi)/.test(box.value)) return;
  box.select();
  try { await navigator.clipboard.writeText(box.value); } catch { document.execCommand('copy'); }
  const old = button.textContent;
  button.textContent = 'Copiado';
  setTimeout(() => { button.textContent = old; }, 1400);
  toast(id === 'publicLink' ? 'Link copiado. Agora é só mandar para o seu amigo.' : 'Código copiado.', 'ok');
}

function bindForm() {
  const presets = $('presets');
  const addPreset = (label, values, apply) => {
    const b = el('button', '', label);
    b.type = 'button';
    b.onclick = () => updateSettings(apply());
    presets.appendChild(b);
    presetButtons.push({ b, values });
  };
  for (const [name, p] of Object.entries(PRESETS)) addPreset(p.label, p, () => applyPreset(settings, name));
  $('btnReset').onclick = () => { updateSettings({ ...DEFAULT_SETTINGS, audio: settings.audio }); toast('Ajustes voltaram ao padrão.'); };

  // While dragging, show the value the slider would set; apply on release.
  const num = (id, key) => {
    $(id).addEventListener('input', () => fillLabels({ ...settings, [key]: Number($(id).value) }));
    $(id).addEventListener('change', () => updateSettings({ ...settings, [key]: Number($(id).value) }));
  };
  num('fps', 'fps');
  num('bitrate', 'bitrateKbps');
  num('jpegFps', 'jpegFps');
  num('jpegQuality', 'jpegQuality');
  for (const [id, key] of [['resolution', 'resolution'], ['priority', 'priority'], ['codec', 'codec'], ['cursor', 'cursor']]) {
    $(id).addEventListener('change', () => updateSettings({ ...settings, [key]: $(id).value }));
  }
  $('jpegMaxWidth').addEventListener('change', () => updateSettings({ ...settings, jpegMaxWidth: Number($('jpegMaxWidth').value) }));
  $('audio').addEventListener('change', () => updateSettings({ ...settings, audio: $('audio').checked }));
  $('showPreview').addEventListener('change', () => { $('preview').srcObject = $('showPreview').checked ? stream : null; });

  $('btnStart').onclick = startCapture;
  $('btnSwitch').onclick = startCapture;
  $('btnStop').onclick = stopCapture;
  $('btnInvite').onclick = createInvite;
  $('upnp').addEventListener('change', async () => {
    const on = $('upnp').checked;
    try {
      const r = await fetch(`/api/upnp?on=${on ? 1 : 0}`, { headers: { 'X-Host-Key': hostKey } });
      if (!r.ok) throw new Error(String(r.status));
      toast(on ? 'Tentando abrir a porta no roteador…' : 'Porta do roteador fechada.');
    } catch (_) {
      $('upnp').checked = !on;
      toast('Não foi possível mudar o UPnP.');
    }
    setTimeout(loadInfo, 300);
  });
  $('btnPort').onclick = async () => {
    try {
      const r = await fetch(`/api/port?p=${encodeURIComponent($('port').value)}`, { headers: { 'X-Host-Key': hostKey } });
      if (!r.ok) throw new Error(await r.text());
      toast('Porta salva. Vale quando você abrir o app de novo.');
    } catch (e) {
      toast('Não foi possível salvar a porta: ' + e.message);
    }
    loadInfo();
  };
  if (new URLSearchParams(location.hash.slice(1)).get('dup')) {
    toast('O app já estava aberto, então esta é a página dele. Não foi aberta uma segunda cópia.');
    history.replaceState(null, '', location.pathname + `#h=${hostKey}`);
  }
  $('btnAnswer').onclick = acceptAnswer;
  $('btnUseCode').onclick = () => {
    $('codeDetails').open = true;
    if ($('codeDetails').scrollIntoView) $('codeDetails').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  for (const b of document.querySelectorAll('[data-copy]')) b.onclick = () => copyFrom(b.dataset.copy, b);
  if (navigator.share) {
    $('btnShare').classList.remove('hidden');
    $('btnShare').onclick = () => {
      const url = $('publicLink').value;
      if (/^https?:/.test(url)) navigator.share({ title: 'Assistir minha tela', url }).catch(() => {});
    };
  }
}

// ---------- viewers list ----------
// [text, tone] for the badge next to each name.
function connectionLabel(p) {
  if (p.info.mode === 'jpeg') return ['modo reserva', 'warn'];
  if (!p.pc) return stream ? ['aguardando', ''] : ['esperando você começar', ''];
  return {
    new: ['conectando', ''], connecting: ['conectando', ''], connected: ['conectado', 'ok'],
    disconnected: ['instável', 'warn'], failed: ['falhou', 'bad'], closed: ['desconectado', 'bad'],
  }[p.pc.connectionState] || [p.pc.connectionState, ''];
}

function statsLine(s) {
  if (!s) return '';
  return [
    s.fps != null ? `${Math.round(s.fps)} FPS` : '',
    s.kbps ? `${(s.kbps / 1000).toFixed(1).replace('.', ',')} Mbps` : '',
    s.rttMs != null ? `ping ${s.rttMs} ms` : '',
    s.latencyMs != null ? `atraso ~${s.latencyMs} ms` : '',
    s.path || '',
  ].filter(Boolean).join(' · ');
}

function renderViewers() {
  const box = $('viewers');
  $('viewerCount').textContent = String(peers.size);
  updateLiveMeta();
  box.textContent = '';
  if (!peers.size) {
    box.appendChild(el('p', 'empty-list', stream
      ? 'Ninguém ainda. Mande o link e seu amigo aparece aqui.'
      : 'Ninguém ainda. Quando seu amigo abrir o link, ele aparece aqui.'));
    fillForm();
    return;
  }
  for (const [id, p] of peers) {
    const name = p.info.name || p.name || 'Visitante';
    const row = el('div', 'viewer-row');
    const avatar = el('span', 'avatar', name.trim().charAt(0).toUpperCase() || 'V');
    if (avatar.setAttribute) avatar.setAttribute('aria-hidden', 'true');
    const main = el('div', 'viewer-main');
    const line = el('div', 'viewer-line');
    const [label, tone] = connectionLabel(p);
    line.append(
      el('b', '', name),
      el('span', 'tag', p.kind === 'code' ? 'por convite' : p.info.lan ? 'rede local' : 'internet'),
      el('span', 'tag' + (tone ? ' ' + tone : ''), label),
    );
    main.append(line, el('div', 'viewer-stats', statsLine(p.stats)));
    const kick = el('button', 'btn ghost sm', 'Remover');
    kick.type = 'button';
    if (kick.setAttribute) kick.setAttribute('aria-label', `Remover ${name}`);
    kick.onclick = () => { if (p.kind === 'ws') wsSend({ t: 'kick', id }); closePeer(id); toast(`${name} foi removido.`); };
    row.append(avatar, main, kick);
    box.appendChild(row);
  }
  fillForm();
}

// ---------- invite links and network status ----------
async function loadInfo() {
  try {
    const r = await fetch(`/api/info?k=${encodeURIComponent(roomKey)}`, { headers: { 'X-Host-Key': hostKey } });
    if (!r.ok) throw new Error(String(r.status));
    const info = await r.json();
    // 'cloud' (Worker) and 'tunnel' (Cloudflare tunnel from this PC): the link always works.
    const online = info.upnp === 'cloud' || info.upnp === 'tunnel';
    $('publicLink').value = info.upnp === 'tunnel-trying' ? 'Criando o seu link…'
      : info.publicUrl || 'IP público não encontrado. Use o código de convite abaixo.';
    const notes = $('netNotes');
    notes.textContent = '';
    const add = (cls, text) => notes.appendChild(el('li', cls, text));
    if (info.publicUrl && !online) add('ok', 'Seu IP público foi encontrado.');
    if (info.upnp === 'cloud') add('ok', 'Pela nuvem: funciona sem abrir porta. O vídeo vai direto do seu PC.');
    if (info.upnp === 'off') add('warn', `Porta ${info.port} fechada: o link só abre de fora se você abrir essa porta no roteador (ou ligar o UPnP em Ajustes avançados). Sem isso, use o código de convite.`);
    if (info.upnp === 'ok') add('ok', `Porta ${info.port} aberta no roteador automaticamente.`);
    else if (info.upnp === 'trying') add('', 'Tentando abrir a porta no roteador…');
    if (info.portNote) add('warn', info.portNote);
    for (const n of info.notes || []) add(info.cgnat ? 'bad' : 'warn', n);
    if (info.upnp === 'ok' || info.upnp === 'trying') add('', 'Para testar, abra o link no celular usando 4G ou 5G, com o Wi-Fi desligado.');
    const blocked = !online && info.upnp !== 'tunnel-trying' && (info.cgnat || !info.publicUrl || ['off', 'not-found', 'failed', 'cgnat'].includes(info.upnp));
    $('btnUseCode').classList.toggle('hidden', !blocked);

    $('portField').classList.toggle('hidden', online);
    if (document.activeElement !== $('port')) $('port').value = info.savedPort || info.port;
    $('portHint').textContent = `Em uso agora: ${info.port}.` + (info.savedPort && info.savedPort !== info.port ? ` A ${info.savedPort} vale quando você abrir o app de novo (se estiver livre).` : ' Se estiver ocupada, o app usa a próxima livre.');
    $('upnp').checked = !['off', 'cloud', 'tunnel', 'tunnel-trying'].includes(info.upnp);
    $('upnpField').classList.toggle('hidden', online);
    $('lanDetails').classList.toggle('hidden', online || !(info.lanUrls || []).length);
    // Cloud links always work: hide the network notes and the manual-code fallback.
    $('netNotes').classList.toggle('hidden', online);
    $('codeDetails').classList.toggle('hidden', online);

    const lan = $('lanLinks');
    lan.textContent = '';
    for (const u of info.lanUrls || []) {
      const i = el('input');
      i.type = 'text'; i.readOnly = true; i.value = u;
      if (i.setAttribute) i.setAttribute('aria-label', 'Link na rede local');
      const row = el('div', 'copyrow');
      row.style.marginBottom = '8px';
      row.appendChild(i);
      lan.appendChild(row);
    }
    if (!(info.lanUrls || []).length) lan.appendChild(el('p', 'small muted', 'Nenhuma rede local encontrada.'));
    if (!iceServers.length) iceServers = info.iceServers || [];
    if (info.upnp === 'trying' || info.upnp === 'tunnel-trying') setTimeout(loadInfo, 1500);
  } catch (e) {
    $('publicLink').value = 'Não foi possível ler as informações do servidor.';
    setTimeout(loadInfo, 3000);
  }
}

// ---------- start ----------
if (!hostKey) {
  document.body.textContent = '';
  const box = el('div', 'banner warn');
  box.appendChild(el('p', '', 'Abra esta página pelo link que aparece na janela do servidor. Ele tem a chave do anfitrião.'));
  document.body.appendChild(box);
} else {
  bindForm();
  setLive(false);
  fillForm();
  renderViewers();
  connect();
  loadInfo();
  setInterval(() => { if (stream) updateCaptureInfo(); }, 3000);
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    $('btnStart').disabled = true;
    pageWarn('Este navegador não consegue compartilhar a tela.', 'Abra este link no Chrome ou no Edge do computador.');
  }
  // Closing the tab ends the stream for everyone, so ask first.
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', (e) => { if (stream && peers.size) { e.preventDefault(); e.returnValue = ''; } });
  }
}
