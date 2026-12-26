'use strict';
// Sound without chosen programs ("ignore Discord").
//
// A browser cannot leave one program out when it captures the PC sound, so on Windows
// this is done by the small native helper vitra-audio.exe (native/vitra-audio.cpp), which
// uses WASAPI process loopback (Windows 10 2004+). This module finds and runs that helper,
// decides which capture mode to use, and streams its raw PCM (s16le, 48000 Hz, stereo) to
// the host page, which plays it into the stream sent to the friends.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');

const FORMAT = { encoding: 's16le', sampleRate: 48000, channels: 2 };
const MIN_WINDOWS_BUILD = 19041; // Windows 10 version 2004
const NAME_RE = /^[A-Za-z0-9 _.()+\-]{1,80}\.exe$/i;
const MAX_IGNORED = 12;
const REPLAN_MS = 2500;

// Program names as the page and config.json give them: valid, lower case, no repeats.
function sanitizeIgnore(list) {
  const out = [];
  for (const n of Array.isArray(list) ? list : []) {
    if (typeof n !== 'string') continue;
    const name = n.trim().toLowerCase();
    if (NAME_RE.test(name) && !out.includes(name)) out.push(name);
    if (out.length >= MAX_IGNORED) break;
  }
  return out;
}

// Windows build number out of os.release() ("10.0.19045"); 0 when unknown.
function windowsBuild(release = os.release()) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(release));
  return m && Number(m[1]) >= 10 ? Number(m[3]) : 0;
}

// Capture mode for the programs that have an audio session right now.
// The helper's "exclude" mode takes one program, so with 2+ ignored programs running the
// capture is "include everything else" instead.
function plan(apps, ignore) {
  const ign = new Set(sanitizeIgnore(ignore));
  const hit = apps.filter((a) => ign.has(a.name.toLowerCase()));
  if (!hit.length) return { mode: 'all', args: ['--exclude', 'self'], key: 'all' };
  if (hit.length === 1) return { mode: 'exclude', args: ['--exclude', String(hit[0].pid)], key: `x${hit[0].pid}` };
  const rest = apps.filter((a) => !ign.has(a.name.toLowerCase()));
  if (!rest.length) return { mode: 'silence', args: null, key: 'silence' };
  const pids = rest.map((a) => a.pid).sort((a, b) => a - b);
  return { mode: 'include', args: ['--include', pids.join(',')], key: `i${pids.join(',')}` };
}

function parseApps(text) {
  let data;
  try { data = JSON.parse(text); } catch (_) { throw new Error('lista de programas inválida'); }
  if (!Array.isArray(data)) throw new Error('lista de programas inválida');
  return data
    .filter((a) => a && typeof a.name === 'string' && NAME_RE.test(a.name) && Number.isInteger(a.pid) && a.pid > 0)
    .map((a) => ({
      name: a.name,
      pid: a.pid,
      pids: Array.isArray(a.pids) ? a.pids.filter(Number.isInteger) : [a.pid],
      playing: !!a.playing,
    }));
}

// Where vitra-audio.exe is: next to Vitra.exe, in native/ of the source tree, in
// %LOCALAPPDATA%\Vitra, or embedded in Vitra.exe (then it is copied to %LOCALAPPDATA%\Vitra).
// Returns { cmd, args } or null.
function findHelper({ appDir, binDir, sea = null, env = process.env } = {}) {
  if (env.VITRA_AUDIO_HELPER) return { cmd: env.VITRA_AUDIO_HELPER, args: [] };
  const name = 'vitra-audio.exe';
  const candidates = [appDir && path.join(appDir, name), path.join(__dirname, '..', 'native', name), binDir && path.join(binDir, name)].filter(Boolean);
  for (const f of candidates) if (fs.existsSync(f)) return { cmd: f, args: [] };
  if (sea && binDir) {
    try {
      const data = Buffer.from(sea.getAsset('native/' + name));
      const file = path.join(binDir, name);
      let same = false;
      try { same = fs.statSync(file).size === data.length; } catch (_) { /* not there yet */ }
      if (!same) {
        fs.mkdirSync(binDir, { recursive: true });
        const tmp = file + '.part';
        fs.writeFileSync(tmp, data);
        fs.renameSync(tmp, file);
      }
      return { cmd: file, args: [] };
    } catch (_) { /* this build has no helper inside */ }
  }
  return null;
}

class AudioService {
  // helper: { cmd, args } | null | () => that. platform/release can be set for tests.
  constructor({ helper = null, platform = process.platform, release = os.release(), replanMs = REPLAN_MS, log = () => {} } = {}) {
    this._helper = helper;
    this.platform = platform;
    this.release = release;
    this.replanMs = replanMs;
    this.log = log;
    this.active = null;
  }

  helper() {
    if (typeof this._helper === 'function') this._helper = this._helper();
    return this._helper || null;
  }

  // { supported, reason } — the reason is shown to the person when not supported.
  support() {
    if (this.platform !== 'win32') return { supported: false, reason: 'Só funciona no Windows (usando o Vitra.exe).' };
    if (windowsBuild(this.release) < MIN_WINDOWS_BUILD) {
      return { supported: false, reason: 'Precisa do Windows 10 versão 2004 (de 2020) ou mais novo.' };
    }
    if (!this.helper()) return { supported: false, reason: 'Não achei o vitra-audio.exe junto do Vitra. Baixe o Vitra.exe completo de novo.' };
    return { supported: true, reason: '' };
  }

  // Programs with an audio session on the default output, playing ones first.
  listApps() {
    const h = this.helper();
    return new Promise((resolve, reject) => {
      if (!this.support().supported || !h) return reject(new Error(this.support().reason));
      execFile(h.cmd, [...h.args, '--list'], { timeout: 6000, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => {
        if (err) return reject(new Error('não deu para listar os programas'));
        try {
          const apps = parseApps(stdout);
          apps.sort((a, b) => Number(b.playing) - Number(a.playing) || a.name.localeCompare(b.name));
          resolve(apps);
        } catch (e) { reject(e); }
      });
    });
  }

  // Starts streaming the sound. getIgnore() gives the current list of ignored programs
  // (read again every few seconds, so changes apply while live); onChunk(Buffer) gets PCM;
  // onEnd(errorMessage|null) is called once when the stream ends. Only one stream runs at a time.
  // Resolves { close(), refresh() } once the first capture is set up.
  async open({ getIgnore, onChunk, onEnd = () => {} }) {
    if (!this.support().supported) throw new Error(this.support().reason);
    if (this.active) this.active.close();
    const h = this.helper();
    let child = null;
    let currentKey = null;
    let closed = false;
    let failures = 0;
    let busy = false;
    let timer = null;

    const finish = (msg) => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      if (child) { child.removeAllListeners('exit'); child.kill(); child = null; }
      if (this.active === handle) this.active = null;
      onEnd(msg || null);
    };

    const startChild = (p) => {
      if (child) { const old = child; child = null; old.removeAllListeners('exit'); old.kill(); }
      currentKey = p.key;
      if (!p.args) return; // nothing left to capture: the page plays silence
      const c = spawn(h.cmd, [...h.args, ...p.args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child = c;
      c.stdout.on('data', (d) => { failures = 0; if (!closed && child === c) onChunk(d); });
      c.stderr.on('data', (d) => this.log('vitra-audio: ' + String(d).trim()));
      c.on('error', (e) => { if (child === c) finish('não deu para abrir o vitra-audio.exe: ' + e.message); });
      c.on('exit', () => {
        if (child !== c || closed) return;
        child = null;
        currentKey = null; // try again on the next round
        if (++failures >= 3) finish('a captura do som parou');
      });
    };

    // The program list is only needed when something is ignored. If it cannot be read the
    // first time, fail instead of sending the sound of the programs that should be left out.
    const tick = async (firstRun = false) => {
      if (closed || busy) return;
      busy = true;
      try {
        const ignore = sanitizeIgnore(getIgnore());
        let apps = [];
        if (ignore.length) {
          try { apps = await this.listApps(); } catch (e) {
            if (firstRun) throw e;
            if (currentKey) return; // keep what runs
          }
        }
        if (closed) return;
        const p = plan(apps, ignore);
        if (p.key !== currentKey) startChild(p);
      } finally { busy = false; }
    };

    const handle = { close: () => finish(null), refresh: () => tick() };
    this.active = handle;
    try { await tick(true); } catch (e) { onEnd = () => {}; finish(null); throw e; }
    if (!closed) timer = setInterval(tick, this.replanMs);
    if (timer && timer.unref) timer.unref();
    return handle;
  }
}

module.exports = { AudioService, plan, parseApps, sanitizeIgnore, windowsBuild, findHelper, FORMAT, MIN_WINDOWS_BUILD, NAME_RE };
