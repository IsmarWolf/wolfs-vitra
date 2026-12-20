// Sound from Vitra.exe (WASAPI process loopback) instead of from the browser, so that some
// programs (Discord, ...) can be left out of what the friends hear.
// vitra-audio.exe -> Vitra server (/api/audio/stream, raw PCM s16le 48 kHz stereo) -> this
// page -> AudioWorklet -> MediaStream track -> WebRTC.
// The pure parts are exported so they can be tested in Node.

export const SAMPLE_RATE = 48000;
export const CHANNELS = 2;
const FRAME_BYTES = CHANNELS * 2;

// Programs suggested for "ignore", first match wins when listing.
export const SUGGESTED = ['discord.exe', 'discordptb.exe', 'discordcanary.exe'];
// Browsers: all of their tabs are one program, so ignoring one removes every tab's sound.
export const BROWSERS = ['chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'opera_gx.exe', 'vivaldi.exe', 'arc.exe'];

// "discord.exe" -> "Discord"
export function appLabel(name) {
  const base = String(name).replace(/\.exe$/i, '');
  const known = { msedge: 'Microsoft Edge', chrome: 'Google Chrome', firefox: 'Firefox', discord: 'Discord', discordptb: 'Discord PTB', discordcanary: 'Discord Canary', spotify: 'Spotify' };
  return known[base.toLowerCase()] || base.charAt(0).toUpperCase() + base.slice(1);
}

// Rows of the "programs" list. apps = what /api/audio/apps returned, ignore = saved names.
// Order: programs playing now, other programs with a sound session, ignored ones that are not
// running, and the Discord suggestion when Discord is not there at all.
export function buildRows(apps, ignore) {
  const ign = new Set((ignore || []).map((n) => n.toLowerCase()));
  const rows = [];
  const seen = new Set();
  const add = (name, playing, running) => {
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({
      name: key, label: appLabel(key), playing, running, ignored: ign.has(key),
      suggested: SUGGESTED.includes(key), browser: BROWSERS.includes(key),
    });
  };
  const sorted = [...(apps || [])].sort((a, b) => Number(b.playing) - Number(a.playing)
    || Number(SUGGESTED.includes(b.name.toLowerCase())) - Number(SUGGESTED.includes(a.name.toLowerCase())));
  for (const a of sorted) add(a.name, !!a.playing, true);
  for (const n of ign) add(n, false, false);
  if (!SUGGESTED.some((n) => seen.has(n))) add(SUGGESTED[0], false, false);
  return rows;
}

// Joins the network chunks into whole frames (4 bytes: left + right, 16 bit each).
export class PcmAssembler {
  constructor() { this.rest = new Uint8Array(0); }
  // Returns an Int16Array of whole frames, or null when there is not a whole frame yet.
  push(chunk) {
    let bytes = chunk;
    if (this.rest.length) {
      bytes = new Uint8Array(this.rest.length + chunk.length);
      bytes.set(this.rest, 0);
      bytes.set(chunk, this.rest.length);
    }
    const whole = bytes.length - (bytes.length % FRAME_BYTES);
    this.rest = bytes.slice(whole);
    if (!whole) return null;
    const out = new Int16Array(whole / 2);
    new Uint8Array(out.buffer).set(bytes.subarray(0, whole)); // little endian, like the PCM
    return out;
  }
}

// Ring buffer that feeds the audio output. Runs inside the AudioWorklet (its source is
// copied there with toString), so it must not use anything outside itself.
export class PcmRing {
  // maxFrames: most it keeps (older sound is dropped to stay close to live); primeFrames: how
  // much to hold before starting to play, so small network delays do not make cracks.
  constructor(maxFrames = 9600, primeFrames = 1920) {
    this.max = maxFrames;
    this.prime = primeFrames;
    this.l = new Float32Array(maxFrames);
    this.r = new Float32Array(maxFrames);
    this.start = 0;
    this.size = 0;
    this.playing = false;
    this.dropped = 0;
  }
  // pcm: Int16Array, interleaved left/right.
  write(pcm) {
    const frames = pcm.length >> 1;
    for (let i = 0; i < frames; i++) {
      if (this.size === this.max) { this.start = (this.start + 1) % this.max; this.size--; this.dropped++; }
      const at = (this.start + this.size) % this.max;
      this.l[at] = pcm[2 * i] / 32768;
      this.r[at] = pcm[2 * i + 1] / 32768;
      this.size++;
    }
  }
  // Fills outL/outR (Float32Array). Silence while filling up or after running dry.
  read(outL, outR) {
    const n = outL.length;
    if (!this.playing && this.size >= this.prime) this.playing = true;
    if (!this.playing) { outL.fill(0); if (outR) outR.fill(0); return 0; }
    const take = Math.min(n, this.size);
    for (let i = 0; i < take; i++) {
      const at = (this.start + i) % this.max;
      outL[i] = this.l[at];
      if (outR) outR[i] = this.r[at];
    }
    for (let i = take; i < n; i++) { outL[i] = 0; if (outR) outR[i] = 0; }
    this.start = (this.start + take) % this.max;
    this.size -= take;
    if (take < n) this.playing = false; // ran dry: refill before playing again
    return take;
  }
}

export const WORKLET_NAME = 'vitra-pcm';
export const workletSource = () => `
${PcmRing.toString()}
class VitraPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = new PcmRing();
    this.port.onmessage = (e) => this.ring.write(e.data);
  }
  process(inputs, outputs) {
    const out = outputs[0];
    this.ring.read(out[0], out[1] || null);
    return true;
  }
}
registerProcessor('${WORKLET_NAME}', VitraPcm);
`;

// Runs in the page: opens the stream and exposes the sound as a MediaStreamTrack.
export class NativeAudio {
  // env is for tests: { fetch, AudioContext, URL, Blob }.
  constructor({ hostKey, onEnd = () => {}, env = {} } = {}) {
    this.hostKey = hostKey;
    this.onEnd = onEnd;
    this.env = env;
    this.ctx = null;
    this.track = null;
    this.abort = null;
  }

  get active() { return !!this.track; }

  // Must run from a click (the browser only lets sound start then). Returns the track.
  async start() {
    if (this.track) return this.track;
    const AC = this.env.AudioContext || globalThis.AudioContext;
    const doFetch = this.env.fetch || globalThis.fetch.bind(globalThis);
    const URLc = this.env.URL || URL;
    const BlobC = this.env.Blob || Blob;
    const ctx = new AC({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    try {
      const url = URLc.createObjectURL(new BlobC([workletSource()], { type: 'text/javascript' }));
      await ctx.audioWorklet.addModule(url);
      URLc.revokeObjectURL && URLc.revokeObjectURL(url);
      const node = new (this.env.AudioWorkletNode || globalThis.AudioWorkletNode)(ctx, WORKLET_NAME, { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [CHANNELS] });
      const dest = ctx.createMediaStreamDestination();
      node.connect(dest);
      if (ctx.state === 'suspended') await ctx.resume();

      const abort = new AbortController();
      const resp = await doFetch('/api/audio/stream', { headers: { 'X-Host-Key': this.hostKey }, signal: abort.signal, cache: 'no-store' });
      if (!resp.ok) throw new Error((await resp.text().catch(() => '')) || `erro ${resp.status}`);
      this.ctx = ctx;
      this.abort = abort;
      this.track = dest.stream.getAudioTracks()[0];
      this.pump(resp.body.getReader(), node, abort);
      return this.track;
    } catch (e) {
      try { await ctx.close(); } catch (_) { /* already closed */ }
      throw e;
    }
  }

  async pump(reader, node, abort) {
    const asm = new PcmAssembler();
    let error = null;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const pcm = asm.push(value);
        if (pcm) node.port.postMessage(pcm, [pcm.buffer]);
      }
    } catch (e) {
      if (!abort.signal.aborted) error = e.message || 'erro de leitura';
    }
    if (!abort.signal.aborted && this.abort === abort) {
      this.release();
      this.onEnd(error);
    }
  }

  release() {
    if (this.abort) this.abort.abort();
    if (this.track) this.track.stop();
    if (this.ctx) this.ctx.close().catch(() => {});
    this.abort = null;
    this.ctx = null;
    this.track = null;
  }

  stop() { this.release(); }
}
