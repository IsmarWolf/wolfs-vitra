// Stream settings: defaults, presets, validation, and how each setting maps
// onto browser APIs (getDisplayMedia constraints and RTCRtpSender parameters).
// Pure functions so they can be tested in Node.

export const RESOLUTIONS = {
  source: null, // native size of the screen
  '2160': { width: 3840, height: 2160 },
  '1440': { width: 2560, height: 1440 },
  '1080': { width: 1920, height: 1080 },
  '720': { width: 1280, height: 720 },
  '540': { width: 960, height: 540 },
  '360': { width: 640, height: 360 },
};

export const DEFAULT_SETTINGS = Object.freeze({
  fps: 30,
  resolution: '1080',
  bitrateKbps: 6000, // 0 = let the browser decide
  codec: 'auto', // auto | H264 | VP8 | VP9 | AV1
  priority: 'balanced', // motion | detail | balanced
  cursor: 'always', // always | motion | never (browser support varies)
  audio: false,
  jpegQuality: 0.55, // backup mode only
  jpegMaxWidth: 960, // backup mode only
  jpegFps: 12, // backup mode only
});

export const PRESETS = {
  jogos: { label: 'Jogos', fps: 60, resolution: '1080', bitrateKbps: 10000, priority: 'motion', codec: 'auto' },
  texto: { label: 'Texto e código', fps: 15, resolution: 'source', bitrateKbps: 4000, priority: 'detail', codec: 'auto' },
  video: { label: 'Filmes e vídeos', fps: 30, resolution: '1080', bitrateKbps: 6000, priority: 'balanced', codec: 'auto', audio: true },
  fraca: { label: 'Internet fraca', fps: 20, resolution: '720', bitrateKbps: 1500, priority: 'balanced', codec: 'auto' },
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function normalizeSettings(input = {}) {
  const s = { ...DEFAULT_SETTINGS, ...input };
  s.fps = clamp(Math.round(Number(s.fps) || DEFAULT_SETTINGS.fps), 1, 144);
  if (!(s.resolution in RESOLUTIONS)) s.resolution = DEFAULT_SETTINGS.resolution;
  s.bitrateKbps = Number(s.bitrateKbps);
  if (!Number.isFinite(s.bitrateKbps) || s.bitrateKbps < 0) s.bitrateKbps = DEFAULT_SETTINGS.bitrateKbps;
  if (s.bitrateKbps !== 0) s.bitrateKbps = clamp(Math.round(s.bitrateKbps), 100, 50000);
  if (!['auto', 'H264', 'VP8', 'VP9', 'AV1'].includes(s.codec)) s.codec = 'auto';
  if (!['motion', 'detail', 'balanced'].includes(s.priority)) s.priority = 'balanced';
  if (!['always', 'motion', 'never'].includes(s.cursor)) s.cursor = 'always';
  s.audio = !!s.audio;
  s.jpegQuality = clamp(Number(s.jpegQuality) || DEFAULT_SETTINGS.jpegQuality, 0.1, 0.95);
  s.jpegMaxWidth = clamp(Math.round(Number(s.jpegMaxWidth) || DEFAULT_SETTINGS.jpegMaxWidth), 320, 3840);
  s.jpegFps = clamp(Math.round(Number(s.jpegFps) || DEFAULT_SETTINGS.jpegFps), 1, 30);
  return s;
}

export function applyPreset(settings, name) {
  const p = PRESETS[name];
  if (!p) return normalizeSettings(settings);
  const { label, ...values } = p;
  return normalizeSettings({ ...settings, ...values });
}

function videoConstraints(s) {
  const v = { frameRate: { ideal: s.fps, max: s.fps } };
  const r = RESOLUTIONS[s.resolution];
  if (r) {
    v.width = { max: r.width };
    v.height = { max: r.height };
  }
  v.cursor = s.cursor;
  return v;
}

// Options for navigator.mediaDevices.getDisplayMedia().
// browserAudio: false when the sound comes from Vitra.exe instead (some programs ignored),
// so the browser must not add its own sound on top.
// restrictOwnAudio (Chrome/Edge): this page's own sound is never captured. windowAudio
// (Chrome/Edge 141+): when one window is shared, its sound comes with it. Browsers that
// do not know these ignore them.
export function displayMediaOptions(s, { browserAudio = true } = {}) {
  const audio = s.audio && browserAudio;
  return {
    video: videoConstraints(s),
    audio: audio
      ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true }
      : false,
    systemAudio: audio ? 'include' : 'exclude',
    windowAudio: audio ? 'window' : 'exclude',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
    monitorTypeSurfaces: 'include',
  };
}

// Constraints for track.applyConstraints() when settings change live.
export function trackConstraints(s) {
  const { cursor, ...rest } = videoConstraints(s);
  return rest;
}

export function contentHint(s) {
  return s.priority === 'motion' ? 'motion' : s.priority === 'detail' ? 'detail' : '';
}

export function degradationPreference(s) {
  return s.priority === 'motion' ? 'maintain-framerate'
    : s.priority === 'detail' ? 'maintain-resolution' : 'balanced';
}

// Values for one RTCRtpEncodingParameters entry. `track` is the current
// capture size ({width,height}) so we can scale down if the browser ignored
// the resolution constraint.
export function encodingFor(s, track = null) {
  const e = { active: true, maxFramerate: s.fps, priority: 'high', networkPriority: 'high' };
  if (s.bitrateKbps > 0) e.maxBitrate = s.bitrateKbps * 1000;
  const r = RESOLUTIONS[s.resolution];
  let scale = 1;
  if (r && track && track.width && track.height) {
    scale = Math.max(1, track.width / r.width, track.height / r.height);
  }
  e.scaleResolutionDownBy = Math.round(scale * 100) / 100;
  return e;
}

// Merges our encoding into what sender.getParameters() returned.
export function mergeSenderParameters(params, s, track = null) {
  const p = { ...params };
  const enc = encodingFor(s, track);
  const list = (p.encodings && p.encodings.length) ? p.encodings : [{}];
  p.encodings = list.map((old, i) => (i === 0 ? { ...old, ...enc } : old));
  if (s.bitrateKbps <= 0) delete p.encodings[0].maxBitrate;
  p.degradationPreference = degradationPreference(s);
  return p;
}

// Puts the preferred codec first (keeps RTX/RED/FEC entries so recovery works).
export function orderCodecs(codecs, preferred) {
  if (!preferred || preferred === 'auto') return codecs.slice();
  const want = `video/${preferred}`.toLowerCase();
  const first = codecs.filter((c) => c.mimeType.toLowerCase() === want);
  if (!first.length) return codecs.slice();
  return [...first, ...codecs.filter((c) => c.mimeType.toLowerCase() !== want)];
}

// Which setting changes need a fresh connection (vs. applying live).
export function diffSettings(prev, next) {
  const changed = Object.keys(next).filter((k) => prev[k] !== next[k]);
  return {
    changed,
    needsRenegotiation: changed.includes('codec'),
    needsRecapture: changed.includes('audio') || changed.includes('cursor'),
    live: changed.some((k) => ['fps', 'resolution', 'bitrateKbps', 'priority'].includes(k)),
  };
}

// Rough bandwidth per viewer, to warn about upload limits.
export function estimateUploadMbps(s, viewers = 1) {
  const kbps = s.bitrateKbps > 0 ? s.bitrateKbps
    : ({ source: 8000, '2160': 16000, '1440': 10000, '1080': 6000, '720': 3000, '540': 1800, '360': 1000 }[s.resolution]);
  return Math.round(kbps * viewers / 100) / 10;
}

// Chrome/Edge start the bandwidth estimate around 300 kbps and take ~15 s to reach HD.
// x-google-start-bitrate (read from the remote description, ignored by other browsers)
// lets them start higher. Added to every video codec of the answer.
export function withStartBitrate(sdp, kbps) {
  if (!kbps || kbps <= 0) return sdp;
  const start = Math.round(Math.min(kbps, 8000));
  const lines = sdp.split('\r\n');
  let video = false;
  const out = [];
  const withFmtp = new Set(lines.map((l) => /^a=fmtp:(\d+) /.exec(l)).filter(Boolean).map((m) => m[1]));
  for (const l of lines) {
    if (l.startsWith('m=')) video = l.startsWith('m=video');
    const fm = video && /^a=fmtp:(\d+) (.*)$/.exec(l);
    if (fm && !/apt=/.test(fm[2]) && !/x-google-start-bitrate/.test(fm[2])) { out.push(`${l};x-google-start-bitrate=${start}`); continue; }
    out.push(l);
    const rm = video && /^a=rtpmap:(\d+) (VP8|VP9|H264|AV1)\//i.exec(l);
    if (rm && !withFmtp.has(rm[1])) out.push(`a=fmtp:${rm[1]} x-google-start-bitrate=${start}`);
  }
  return out.join('\r\n');
}
