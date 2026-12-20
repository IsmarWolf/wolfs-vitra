'use strict';
// Cloudflare quick tunnel: gives this PC a public https://….trycloudflare.com address
// that forwards to the local server. No Cloudflare account and no open port needed.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const DOWNLOAD = {
  win32: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
  linux: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64',
};

function binDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'Vitra');
}

// Finds cloudflared (installed, or downloaded before), else downloads it once.
async function ensureCloudflared(log = () => {}) {
  const file = path.join(binDir(), process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  if (fs.existsSync(file)) return file;
  const url = DOWNLOAD[process.platform];
  if (!url) throw new Error('Baixe o cloudflared em https://github.com/cloudflare/cloudflared/releases');
  log('Baixando o cloudflared (só na primeira vez, ~60 MB)…');
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download do cloudflared falhou (${r.status})`);
  fs.mkdirSync(binDir(), { recursive: true });
  const tmp = file + '.part';
  fs.writeFileSync(tmp, Buffer.from(await r.arrayBuffer()), { mode: 0o755 });
  fs.renameSync(tmp, file); // only a complete download gets the real name
  return file;
}

// The address cloudflared prints once the tunnel is up.
function findTunnelUrl(text) {
  const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
  return m ? m[0] : null;
}

// Starts the tunnel to http://localhost:port. Resolves { url, child }.
function startTunnel(bin, port, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${port}`], { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('o túnel não respondeu a tempo')); }, timeoutMs);
    const onData = (d) => {
      out += d;
      const url = findTunnelUrl(out);
      if (url) { clearTimeout(timer); out = ''; resolve({ url, child }); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`cloudflared saiu (código ${code})`)); });
  });
}

module.exports = { binDir, ensureCloudflared, startTunnel, findTunnelUrl };
