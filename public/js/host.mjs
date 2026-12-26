// Host page: captures the screen and sends it to each viewer over WebRTC.
import {
  DEFAULT_SETTINGS, PRESETS, normalizeSettings, applyPreset, displayMediaOptions,
  trackConstraints, contentHint, mergeSenderParameters, orderCodecs, diffSettings,
  estimateUploadMbps, withStartBitrate,
} from './settings.mjs';
import { NativeAudio, buildRows, appLabel } from './native-audio.mjs';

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

// Firefox can capture the screen but: no audio with it, encoder tops out at 60 FPS and
// it holds video near 5 Mbps by itself; H.264 there is a slow software encoder.
const IS_FIREFOX = /firefox\//i.test((typeof navigator !== 'undefined' && navigator.userAgent) || '');
const MAX_FPS = IS_FIREFOX ? 60 : 144;
const forBrowser = (s) => (s.fps > MAX_FPS ? { ...s, fps: MAX_FPS } : s);
let settings = forBrowser(normalizeSettings(JSON.parse(localStorage.getItem(STORAGE) || '{}')));
// Codec used for "Automático". Measured on 1080p with motion at 144 FPS asked:
// Edge with VP8 (software) gave 22-32 FPS at under 1 Mbps; H.264 (graphics card) 50 FPS
// at 7+ Mbps. Firefox is the other way round: H.264 9-11 FPS, VP8 59 FPS.
// (mediaCapabilities.encodingInfo says "not power efficient" even with the GPU in use.)
let autoCodec = 'VP8';
function detectAutoCodec() {
  let h264 = false;
  try { h264 = RTCRtpSender.getCapabilities('video').codecs.some((c) => /h264/i.test(c.mimeType)); } catch (_) { /* old browser */ }
  if (!IS_FIREFOX && h264) autoCodec = 'H264';
  const auto = document.querySelector && document.querySelector('#codec option[value="auto"]');
  if (auto) auto.textContent = autoCodec === 'H264' ? 'Automático (H.264, usa a placa de vídeo)' : 'Automático (VP8)';
}
const codecToUse = () => (settings.codec === 'auto' ? autoCodec : settings.codec);
let stream = null;
// Sound from Vitra.exe (needs Windows 10 2004+): lets some programs be left out of the sound.
// Used when sound is on and either programs are ignored, or the browser (Firefox) cannot give the PC sound.
let nativeInfo = { supported: false, reason: 'Procurando…' };
let ignoreApps = [];
const nativeAudio = new NativeAudio({ hostKey, onEnd: (err) => nativeEnded(err) });
const wantNative = () => nativeInfo.supported && settings.audio && (IS_FIREFOX || ignoreApps.length > 0);
const stopTracks = (st) => st.getTracks().forEach((t) => { if (!nativeAudio.active || t !== nativeAudio.track) t.stop(); });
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
    case 'viewer-join': {
      const isNew = !peers.has(m.id);
      addViewer(m);
      if (isNew) toast(`${m.name || 'Visitante'} entrou${m.lan ? ' (rede local)' : ''}.`, 'ok');
      break;
    }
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
        p.info.reason = m.reason || '';
        if (m.mode === 'jpeg') toast(`${p.info.name || 'Visitante'} entrou no modo reserva: ${m.reason || 'a conexão direta falhou'}.`, 'warn');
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
    s = await navigator.mediaDevices.getDisplayMedia(displayMediaOptions(settings, { browserAudio: !wantNative() }));
  } catch (e) {
    if (e.name === 'NotAllowedError') toast('Nenhuma tela foi escolhida.');
    else toast('Não foi possível capturar a tela: ' + e.message, 'bad');
    return;
  }
  if (settings.audio && !s.getAudioTracks().length && (IS_FIREFOX || wantNative())) {
    const a = await extraAudioTrack();
    if (a) s.addTrack(a);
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
    stopTracks(old);
  } else {
    if (old) stopTracks(old);
    for (const id of peers.keys()) {
      const p = peers.get(id);
      if (p.kind === 'ws' && p.info.mode !== 'jpeg') startPeer(id);
      else if (p.kind === 'code') closePeer(id);
    }
  }
  setLive(true);
  updateCaptureInfo();
  updateAudioHint();
  updateJpegLoop();
  sendSettings();
}

// Firefox: the PC sound does not come with the screen, so take it from an audio input
// (Stereo Mix / a virtual cable for the PC sound, or a microphone). Firefox asks which one.
async function micAudio() {
  try {
    const m = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    const t = m.getAudioTracks()[0];
    toast(`Som: ${t.label || 'entrada de áudio'}.`, 'ok');
    return t;
  } catch (e) {
    toast('O som não foi ligado: ' + (e.name === 'NotAllowedError' ? 'você não permitiu a entrada de áudio.' : e.message), 'warn');
    return null;
  }
}

// Sound that does not come with the screen picker: from Vitra.exe (some programs left out, or
// Firefox), else in Firefox from an audio input. Returns a track or null.
async function extraAudioTrack() {
  if (wantNative()) {
    try {
      const t = await nativeAudio.start();
      const n = ignoreApps.length;
      toast(n ? `Som do PC sem ${n === 1 ? appLabel(ignoreApps[0]) : n + ' programas'}.` : 'Som do PC ligado.', 'ok');
      return t;
    } catch (e) {
      toast('O som sem os programas ignorados não funcionou: ' + e.message, 'warn');
      if (!IS_FIREFOX) return null;
    }
  }
  return IS_FIREFOX ? micAudio() : null;
}

// The native sound stopped by itself (helper closed, stream cut).
function nativeEnded(err) {
  toast('O som do PC parou' + (err ? ` (${err})` : '') + '. Desligue e ligue "Compartilhar o som do PC" para tentar de novo.', 'warn');
  if (stream) {
    stream.getAudioTracks().forEach((t) => stream.removeTrack(t));
    reconnectPeers();
    updateCaptureInfo();
  }
  updateAudioHint();
}

// Renegotiates every connection (a track was added or removed).
function reconnectPeers() {
  for (const [id, p] of peers) {
    if (p.kind === 'ws' && p.info.mode !== 'jpeg') startPeer(id);
    else if (p.kind === 'code') closePeer(id);
  }
}

// Changes the sound while live without choosing the screen again (Vitra.exe sound, or the Firefox input).
async function swapAudioSource(on) {
  const old = stream.getAudioTracks();
  old.forEach((t) => { stream.removeTrack(t); if (t !== nativeAudio.track) t.stop(); });
  if (!on || !wantNative()) nativeAudio.stop();
  const add = on ? await extraAudioTrack() : null;
  if (add) stream.addTrack(add);
  if (old.length || add) reconnectPeers();
  updateCaptureInfo();
  updateAudioHint();
}

// Turns sound on/off (or changes where it comes from) while live. Vitra.exe sound and Firefox:
// swap the track, no new screen picker. Chrome/Edge with the browser's own sound: it comes with
// the screen, so the picker opens again.
async function setAudioLive(on) {
  if (IS_FIREFOX || (on && wantNative())) return swapAudioSource(on);
  if (nativeAudio.active) {
    await swapAudioSource(false); // drop the Vitra.exe sound first
    if (!on) return undefined;
  }
  return startCapture();
}

function updateAudioHint() {
  const hint = $('recaptureHint');
  const has = stream && stream.getAudioTracks().length > 0;
  hint.classList.remove('warn-text');
  if (nativeAudio.active && has) {
    hint.textContent = ignoreApps.length
      ? `O Vitra manda o som do PC sem: ${ignoreApps.map(appLabel).join(', ')}. Não importa qual tela você escolheu.`
      : 'O Vitra manda o som do PC inteiro, sem precisar de Mixagem estéreo.';
  } else if (IS_FIREFOX && nativeInfo.supported) {
    hint.textContent = 'Ao ligar, o Vitra pega o som do PC sozinho (não precisa de Mixagem estéreo) e deixa de fora os programas marcados em "Sons que o amigo não ouve".';
  } else if (IS_FIREFOX) {
    hint.textContent = 'O Firefox não captura o som do PC junto com a tela. Ao ligar, ele pergunta qual entrada de som usar. '
      + 'Para mandar o som do PC escolha "Mixagem estéreo". Se ela não aparecer, ative no Windows: Configurações > Sistema > Som > '
      + 'Mais configurações de som > Gravação > clique com o botão direito > Mostrar dispositivos desabilitados > Mixagem estéreo > Habilitar. '
      + 'Sem ela, um cabo virtual (VB-Audio Cable) também serve. Escolher o microfone manda a sua voz. '
      + 'No Chrome ou no Edge o som do PC vai junto com a tela, sem nada disso.';
  } else if (settings.audio && stream && !has) {
    hint.textContent = 'O som não veio. Clique em Trocar tela e, na janela de escolha, marque "Compartilhar áudio do sistema" (Tela inteira) '
      + 'ou "Compartilhar áudio da aba" (Aba). Janelas soltas não têm som no Chrome/Edge.';
    hint.classList.add('warn-text');
  } else {
    hint.textContent = 'Mudar o som ou o cursor abre a escolha da tela de novo (o navegador exige).';
  }
}

function stopCapture() {
  stopJpegTrack();
  if (stream) stream.getTracks().forEach((t) => t.stop());
  nativeAudio.stop();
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
  const audio = stream.getAudioTracks().length ? (nativeAudio.active && ignoreApps.length ? ', com som (sem ' + ignoreApps.length + ' programa' + (ignoreApps.length > 1 ? 's' : '') + ')' : ', com som') : '';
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
    if (caps && vtx.setCodecPreferences) vtx.setCodecPreferences(orderCodecs(caps.codecs, codecToUse()));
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
      // Start near the chosen quality instead of ~300 kbps (Chrome/Edge; others ignore it).
      const kbps = settings.bitrateKbps || estimateUploadMbps(settings) * 1000;
      await p.pc.setRemoteDescription({ type: 'answer', sdp: withStartBitrate(data.sdp.sdp, kbps / 2) });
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
  settings = forBrowser(normalizeSettings(next));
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
    for (const [id, p] of peers) {
      if (p.kind === 'ws' && p.info.mode !== 'jpeg') startPeer(id);
      else if (p.kind === 'code') toast(`${p.name} entrou por convite: o novo codec vale num próximo convite.`, 'warn');
    }
  }
  sendSettings();
  // Sound and cursor are fixed when the screen is chosen: choose again right away
  // (this runs from the click, so the browser lets the picker open).
  if (stream && prev.audio !== settings.audio) await setAudioLive(settings.audio);
  else if (stream && prev.cursor !== settings.cursor) await startCapture();
  updateAudioHint();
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

  $('btnAppsRefresh').onclick = refreshApps;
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
    if (p.info.mode === 'jpeg') main.append(el('div', 'viewer-stats warn-text', `Modo reserva porque ${p.info.reason || 'a conexão direta falhou'}. Ele vê menos FPS e sem som; pode tentar de novo pelo botão "Conexão direta".`));
    const kick = el('button', 'btn ghost sm', 'Remover');
    kick.type = 'button';
    if (kick.setAttribute) kick.setAttribute('aria-label', `Remover ${name}`);
    kick.onclick = () => { if (p.kind === 'ws') wsSend({ t: 'kick', id }); closePeer(id); toast(`${name} foi removido.`); };
    row.append(avatar, main, kick);
    box.appendChild(row);
  }
  fillForm();
}

// ---------- programs whose sound is left out ----------
let appsData = [];
let loadedNative = false;
let shownRows = '';
let appsTimer = null;

function renderApps() {
  const list = $('appsList');
  $('btnAppsRefresh').classList.toggle('hidden', !nativeInfo.supported);
  if (!nativeInfo.supported) {
    shownRows = '';
    $('appsStatus').textContent = nativeInfo.reason || '';
    $('appsHint').textContent = 'Sem isso, o som do PC vai inteiro (ou só o da aba, se você compartilhar uma aba com áudio).';
    return;
  }
  const rows = buildRows(appsData, ignoreApps);
  $('appsStatus').textContent = rows.some((r) => r.playing)
    ? 'Programas com som neste PC ("tocando" = fazendo som agora):'
    : 'Nenhum programa está tocando som agora. Os que você marcar ficam valendo para quando tocarem.';
  // Redraw only when something changed, so the keyboard focus is not lost every few seconds.
  const now = JSON.stringify(rows);
  if (now !== shownRows) list.textContent = '';
  for (const r of now !== shownRows ? rows : []) {
    const row = el('div', 'app-row');
    const label = el('label');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = r.ignored;
    box.id = 'app-' + r.name;
    box.addEventListener('change', () => setIgnored(r.name, box.checked));
    label.appendChild(box);
    label.appendChild(el('span', '', r.label));
    row.appendChild(label);
    if (r.playing) row.appendChild(el('span', 'tag on', 'tocando'));
    else if (!r.running) row.appendChild(el('span', 'tag', 'não está aberto'));
    if (r.suggested) row.appendChild(el('span', 'tag hint', 'sugerido'));
    if (r.browser) row.appendChild(el('span', 'tag warn', 'todas as abas'));
    list.appendChild(row);
  }
  shownRows = now;
  const hasBrowser = rows.some((r) => r.browser && r.ignored);
  $('appsHint').textContent = hasBrowser
    ? 'Atenção: um navegador marcado tira o som de todas as abas e sites dele.'
    : (settings.audio ? '' : 'Ao marcar um programa, o som do PC é ligado (você pode desligar em Qualidade → Ajustes avançados).');
}

async function refreshApps() {
  if (!nativeInfo.supported) return;
  try {
    const r = await fetch('/api/audio/apps', { headers: { 'X-Host-Key': hostKey } });
    if (!r.ok) throw new Error(String(r.status));
    const d = await r.json();
    appsData = d.apps || [];
    if (!d.supported) { nativeInfo = { supported: false, reason: d.reason }; }
    else if (d.reason) $('appsStatus').textContent = d.reason;
  } catch (_) { /* keep the last list */ }
  renderApps();
}

async function setIgnored(name, on) {
  const before = wantNative();
  const list = ignoreApps.filter((n) => n !== name);
  if (on) list.push(name);
  ignoreApps = list;
  try {
    const r = await fetch(`/api/audio/ignore?set=${encodeURIComponent(list.join(','))}`, { headers: { 'X-Host-Key': hostKey } });
    if (!r.ok) throw new Error(await r.text());
    ignoreApps = (await r.json()).ignore || list;
  } catch (e) {
    toast('Não deu para guardar a escolha: ' + e.message, 'warn');
  }
  if (on && !settings.audio) { await updateSettings({ ...settings, audio: true }); } // turning sound on reconnects by itself
  else if (stream && settings.audio) {
    const now = wantNative();
    if (now && !nativeAudio.active) await swapAudioSource(true); // browser sound -> Vitra.exe sound
    else if (!now && before && nativeAudio.active) await setAudioLive(true); // list emptied: back to the browser's sound
    else updateCaptureInfo();
  }
  updateAudioHint();
  renderApps();
}

function startAppsPolling() {
  clearInterval(appsTimer);
  refreshApps();
  // Only while the page is in front: listing programs starts a small process each time.
  appsTimer = setInterval(() => { if (!document.hidden && nativeInfo.supported) refreshApps(); }, 4000);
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
    const first = !loadedNative;
    loadedNative = true;
    nativeInfo = info.audioNative || { supported: false, reason: CLOUD ? 'Só funciona com o Vitra.exe aberto neste PC (não no modo nuvem).' : 'Só funciona no Windows, com o Vitra.exe.' };
    ignoreApps = info.ignoreApps || ignoreApps;
    if (first) { renderApps(); if (nativeInfo.supported) startAppsPolling(); updateAudioHint(); }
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
  $('fps').max = String(MAX_FPS);
  if (IS_FIREFOX) {
    $('cursorField').classList.add('hidden'); // Firefox ignores the cursor option
    $('browserNote').textContent = 'No Firefox: até 60 FPS e cerca de 5 Mbps (limites do próprio Firefox), e o som vem de uma entrada de áudio. '
      + 'Para 144 FPS, mais qualidade e o som do PC junto com a tela, use Chrome ou Edge.';
    $('browserNote').classList.remove('hidden');
    const h264 = document.querySelector && document.querySelector('#codec option[value="H264"]');
    if (h264) h264.textContent = 'H.264 (lento no Firefox)';
  }
  detectAutoCodec();
  updateAudioHint();
  renderApps();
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
