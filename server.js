#!/usr/bin/env node
'use strict';
// Vitra: screen sharing that runs on the PC that shares its screen.
// Serves the pages, relays WebRTC signaling, and opens the router port (UPnP).
// Usage: node server.js [--port 8787] [--key minhachave] [--upnp] [--no-open]

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, exec } = require('child_process');

const { handleUpgrade } = require('./lib/ws');
const { Hub } = require('./lib/hub');
const { loadConfig, savePort, saveIgnoreApps } = require('./lib/config');
const { AudioService, findHelper, sanitizeIgnore } = require('./lib/audio');
const net = require('./lib/netinfo');
const upnp = require('./lib/upnp');
const tunnel = require('./lib/tunnel');

// Inside Vitra.exe (Node single executable) the pages are embedded assets, and
// config.json lives next to the .exe.
let sea = null;
try { sea = require('node:sea'); if (!sea.isSea()) sea = null; } catch (_) { sea = null; }
const APP_DIR = sea ? path.dirname(process.execPath) : __dirname;

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json',
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Requests that came through a proxy or tunnel are never treated as local.
// The viewer's real address. Through the Cloudflare tunnel every request arrives from
// 127.0.0.1, so use the address the tunnel forwards (trusted only from loopback).
function clientAddr(req) {
  const remote = req.socket.remoteAddress;
  if (!net.isLoopback(remote)) return remote;
  const fwd = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || remote;
}

function isLocalRequest(req) {
  const h = req.headers;
  return net.isLoopback(req.socket.remoteAddress) && !h['x-forwarded-for'] && !h.forwarded && !h['cf-connecting-ip'];
}

// Simple brute-force guard for the invite key.
class AuthGuard {
  constructor({ maxFails = 8, windowMs = 10 * 60 * 1000 } = {}) {
    this.maxFails = maxFails;
    this.windowMs = windowMs;
    this.fails = new Map();
  }
  blocked(ip) {
    const f = this.fails.get(ip);
    if (!f) return false;
    if (Date.now() - f.first > this.windowMs) { this.fails.delete(ip); return false; }
    return f.count >= this.maxFails;
  }
  fail(ip) {
    const f = this.fails.get(ip);
    if (!f || Date.now() - f.first > this.windowMs) this.fails.set(ip, { count: 1, first: Date.now() });
    else f.count++;
  }
}

// One self-contained HTML file (styles and scripts inlined) that a friend can
// open from disk to join with an invite code, with no server involved.
function readPublic(rel) {
  if (sea) return Buffer.from(sea.getAsset(rel.split(path.sep).join('/')));
  return fs.readFileSync(path.join(PUBLIC_DIR, rel));
}

function buildStandaloneViewer() {
  const read = (rel) => readPublic(rel).toString('utf8');
  const script = (rel) => '<script>\n' + read(rel).replace(/<\/script/gi, '<\\/script') + '\n</script>';
  return read('index.html')
    .replace('<link rel="stylesheet" href="/css/app.css">', () => '<style>\n' + read('css/app.css') + '\n</style>')
    .replace('<script src="/js/invite.js"></script>', () => script('js/invite.js'))
    .replace('<script src="/js/viewer.js"></script>', () => script('js/viewer.js'));
}

function createServer(config, state = {}) {
  const hub = new Hub(config);
  const guard = new AuthGuard();
  state.ignoreApps = sanitizeIgnore(state.ignoreApps || config.ignoreApps);
  // Sound without some programs (Windows only; the helper is looked up the first time it is needed).
  const audio = state.audio = state.audio || new AudioService({
    helper: () => findHelper({ appDir: APP_DIR, binDir: tunnel.binDir(), sea }),
    log: (m) => console.log('  ' + m),
  });
  state.netStatus = state.netStatus || { lan: [], publicIp: null, upnp: 'off', cgnat: false, notes: [] };

  function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
    res.writeHead(status, {
      'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer', ...extra,
    });
    res.end(body);
  }

  function serveFile(res, rel, extra = {}) {
    const full = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!full.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Proibido');
    // The sound helper is embedded next to the pages in Vitra.exe, but it is not a page.
    if (path.relative(PUBLIC_DIR, full).split(path.sep)[0] === 'native') return send(res, 404, 'Não encontrado');
    let data;
    try {
      data = readPublic(path.relative(PUBLIC_DIR, full));
    } catch (_) {
      return send(res, 404, 'Não encontrado');
    }
    send(res, 200, data, MIME[path.extname(full)] || 'application/octet-stream', extra);
  }

  function info() {
    const p = config.port;
    return {
      port: p,
      savedPort: state.savedPort || p,
      portNote: state.portNote || null,
      key: config.key,
      lanUrls: state.netStatus.lan.map((a) => `http://${a.address}:${p}/#k=${config.key}`),
      publicUrl: state.netStatus.tunnelUrl ? `${state.netStatus.tunnelUrl}/#k=${config.key}`
        : state.netStatus.publicIp ? `http://${state.netStatus.publicIp}:${p}/#k=${config.key}` : null,
      publicIp: state.netStatus.publicIp,
      upnp: state.netStatus.upnp,
      cgnat: state.netStatus.cgnat,
      notes: state.netStatus.notes,
      iceServers: config.iceServers,
      audioNative: audio.support(),
      ignoreApps: state.ignoreApps,
      ...hub.publicState(),
    };
  }

  // /api/audio/apps    programs with sound now + the ignored list
  // /api/audio/ignore  ?set=a.exe,b.exe saves the ignored programs (also applies to a running stream)
  // /api/audio/stream  raw PCM (s16le 48000 Hz stereo) of the PC sound without the ignored programs
  async function audioApi(req, res, p, url) {
    const json = (o, status = 200) => send(res, status, JSON.stringify(o), 'application/json');
    if (p === '/api/audio/apps') {
      const sup = audio.support();
      if (!sup.supported) return json({ ...sup, apps: [], ignore: state.ignoreApps });
      try {
        return json({ ...sup, apps: await audio.listApps(), ignore: state.ignoreApps });
      } catch (e) {
        return json({ supported: true, reason: e.message, apps: [], ignore: state.ignoreApps });
      }
    }
    if (p === '/api/audio/ignore') {
      const raw = url.searchParams.get('set') || '';
      try {
        // Kept in config.json, so the choice is still there next time (tests run without a file).
        state.ignoreApps = config.configFile ? saveIgnoreApps(config.configFile, raw.split(',')) : sanitizeIgnore(raw.split(','));
      } catch (e) {
        return send(res, 500, 'Não deu para salvar: ' + e.message);
      }
      if (audio.active) audio.active.refresh();
      return json({ ignore: state.ignoreApps });
    }
    if (p === '/api/audio/stream') {
      let handle = null;
      let ended = false;
      const stop = () => { ended = true; if (handle) handle.close(); };
      const head = () => {
        if (res.headersSent) return;
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'X-Audio-Format': 's16le;48000;2',
        });
        res.flushHeaders();
      };
      res.on('close', stop);
      try {
        handle = await audio.open({
          getIgnore: () => state.ignoreApps,
          onChunk: (d) => { head(); if (!res.writableEnded) res.write(d); },
          onEnd: () => { head(); if (!res.writableEnded) res.end(); },
        });
      } catch (e) {
        if (!res.headersSent) send(res, 503, e.message);
        return;
      }
      if (ended) return handle.close();
      head();
      return;
    }
    return send(res, 404, 'Não encontrado');
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Método não permitido');

    if (p === '/' || p === '/index.html') return serveFile(res, 'index.html');
    if (p === '/assistir.html') {
      try {
        return send(res, 200, buildStandaloneViewer(), MIME['.html'], { 'Content-Disposition': 'attachment; filename="assistir.html"' });
      } catch (e) {
        return send(res, 500, 'Erro ao montar assistir.html');
      }
    }
    if (p === '/host' || p === '/host.html') {
      if (!isLocalRequest(req)) return send(res, 403, 'A página do anfitrião só abre neste PC.');
      return serveFile(res, 'host.html');
    }
    if (p === '/api/upnp') {
      if (!isLocalRequest(req) || !safeEqual(req.headers['x-host-key'], config.hostKey)) return send(res, 403, 'Proibido');
      if (!state.setUpnp) return send(res, 503, 'Indisponível');
      state.setUpnp(url.searchParams.get('on') === '1').catch(() => {});
      return send(res, 200, JSON.stringify(info()), 'application/json');
    }
    // Lets a second copy of the app see that this one is already running.
    if (p === '/api/ping') {
      if (!isLocalRequest(req)) return send(res, 403, 'Proibido');
      return send(res, 200, JSON.stringify({ app: 'vitra' }), 'application/json');
    }
    if (p === '/api/focus') {
      if (!isLocalRequest(req)) return send(res, 403, 'Proibido');
      if (state.onFocus) state.onFocus();
      return send(res, 200, 'ok');
    }
    if (p === '/api/port') {
      if (!isLocalRequest(req) || !safeEqual(req.headers['x-host-key'], config.hostKey)) return send(res, 403, 'Proibido');
      const n = Number(url.searchParams.get('p'));
      try {
        savePort(config.configFile, n);
      } catch (e) {
        return send(res, 400, e.message);
      }
      state.savedPort = n;
      return send(res, 200, JSON.stringify(info()), 'application/json');
    }
    if (p.startsWith('/api/audio/')) {
      if (!isLocalRequest(req) || !safeEqual(req.headers['x-host-key'], config.hostKey)) return send(res, 403, 'Proibido');
      return audioApi(req, res, p, url);
    }
    if (p === '/api/info') {
      if (!isLocalRequest(req) || !safeEqual(req.headers['x-host-key'], config.hostKey)) return send(res, 403, 'Proibido');
      return send(res, 200, JSON.stringify(info()), 'application/json');
    }
    if (p.startsWith('/js/') || p.startsWith('/css/') || p === '/favicon.svg') return serveFile(res, p.slice(1));
    return send(res, 404, 'Não encontrado');
  });

  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws') return socket.destroy();
    const ip = net.cleanAddr(clientAddr(req));
    const role = url.searchParams.get('role');

    if (role === 'host') {
      if (!isLocalRequest(req) || !safeEqual(url.searchParams.get('h'), config.hostKey)) {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const conn = handleUpgrade(req, socket);
      if (conn) hub.attachHost(conn);
      return;
    }
    if (role === 'viewer') {
      if (guard.blocked(ip)) { socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n'); return; }
      const conn = handleUpgrade(req, socket);
      if (!conn) return;
      if (!safeEqual(url.searchParams.get('k'), config.key)) {
        guard.fail(ip);
        conn.sendJSON({ t: 'error', code: 'bad-key', message: 'Link ou chave inválida' });
        conn.close(4002, 'bad key');
        return;
      }
      hub.attachViewer(conn, {
        name: url.searchParams.get('name') || '',
        addr: clientAddr(req),
        localAddr: req.socket.localAddress,
      });
      return;
    }
    socket.destroy();
  });

  return { server, hub, info, state };
}

// The URL only holds characters we generated (no spaces, quotes or &).
function openBrowser(url) {
  if (!/^http:\/\/localhost:\d+\/host#h=[a-z0-9]+(&dup=1)?$/.test(url)) return;
  if (process.platform === 'win32') exec(`start "" "${url}"`, { windowsHide: true }, () => {});
  else execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], () => {});
}

async function discoverNetwork(config, status) {
  status.lan = net.lanAddresses();
  const stun = (config.iceServers || []).map((s) => [].concat(s.urls)).flat().find((u) => /^stun:/i.test(u));
  const stunResult = stun ? await net.stunPublicAddress(stun) : null;
  if (stunResult) status.publicIp = stunResult.address;

}

// Asks the router to forward the port. Every note so far is about UPnP, so they reset here.
async function startUpnp(config, status, log) {
  status.notes = [];
  status.cgnat = false;
  status.upnp = 'trying';
  try {
    const gw = await upnp.findGateway();
    if (!gw) {
      status.upnp = 'not-found';
      status.notes.push('O roteador não respondeu ao UPnP. Abra a porta manualmente ou use o código de convite.');
      return null;
    }
    const ext = await upnp.getExternalIP(gw).catch(() => null);
    if (ext && (net.isCgnatIPv4(ext) || net.isPrivateIPv4(ext))) {
      status.cgnat = true;
      status.upnp = 'cgnat';
      status.notes.push(net.isCgnatIPv4(ext)
        ? `O roteador recebe o IP ${ext}, que é da operadora (CGNAT). Abrir porta não vai funcionar: use o código de convite.`
        : `O roteador recebe o IP ${ext}, de outro roteador antes dele (modem da operadora?). Abrir porta só neste não basta: use o código de convite ou coloque o modem em modo bridge.`);
      return null;
    }
    if (ext && status.publicIp && ext !== status.publicIp) {
      status.cgnat = true;
      status.notes.push(`O roteador diz ${ext}, mas a internet vê ${status.publicIp}. Provavelmente há CGNAT: prefira o código de convite.`);
    }
    if (!status.publicIp && ext) status.publicIp = ext;
    await upnp.addPortMapping(gw, { externalPort: config.port, internalPort: config.port });
    status.upnp = 'ok';
    log(`UPnP: porta ${config.port} aberta no roteador.`);
    return gw;
  } catch (e) {
    status.upnp = 'failed';
    status.notes.push(`UPnP falhou (${e.message}). Abra a porta TCP ${config.port} no roteador ou use o código de convite.`);
    return null;
  }
}

async function main() {
  let config;
  try {
    config = loadConfig(process.argv.slice(2), APP_DIR);
  } catch (e) {
    console.error('Erro:', e.message);
    process.exit(1);
  }
  if (config.help) {
    console.log('Uso: node server.js [--port 8787] [--no-tunnel] [--key chave] [--max-viewers 4] [--upnp] [--no-open] [--stun stun:host:porta] [--no-stun]');
    return;
  }
  const { server, state } = createServer(config);
  const wanted = config.port;
  let holder = null;
  try {
    ({ port: config.port, holder } = await listenFree(server, wanted, 20, config.tunnel ? '127.0.0.1' : '0.0.0.0'));
  } catch (e) {
    if (e.code === 'ALREADY_RUNNING') {
      console.log(`O Vitra já está aberto na porta ${e.port}. Mostrando a página dele no navegador.`);
      await fetch(`http://127.0.0.1:${e.port}/api/focus`).catch(() => {});
      setTimeout(() => process.exit(0), 3000);
      return;
    }
    console.error('Erro no servidor:', e.message);
    process.exit(1);
  }
  server.on('error', (e) => console.error('Erro no servidor:', e.message));
  state.savedPort = wanted;
  if (holder === 'old-app') state.portNote = `Uma cópia antiga deste app já está aberta na porta ${wanted}. Feche aquela janela do servidor; esta está usando a ${config.port}.`;
  else if (config.port !== wanted) state.portNote = `A porta ${wanted} estava ocupada por outro programa, então o app está usando a ${config.port}.`;
  {
    const hostUrl = `http://localhost:${config.port}/host#h=${config.hostKey}`;
    state.onFocus = () => openBrowser(hostUrl + '&dup=1');
    if (state.portNote) console.log('  ' + state.portNote);
    console.log('');
    console.log('  Vitra rodando.');
    console.log(`  Abra no seu PC (Chrome, Edge ou Firefox): ${hostUrl}`);
    console.log('  Os links para o seu amigo aparecem nessa página.');
    console.log('  Para parar: feche esta janela ou aperte Ctrl+C.');
    console.log('');
    if (config.openBrowser) openBrowser(hostUrl);

    const log = (m) => console.log('  ' + m);
    let gw = null;
    let renew = null;
    const closePort = async () => {
      clearInterval(renew);
      const g = gw;
      gw = null;
      if (g) {
        await Promise.race([
          upnp.deletePortMapping(g, { externalPort: config.port }).catch(() => {}),
          new Promise((r) => setTimeout(r, 1500)),
        ]);
        log(`UPnP: porta ${config.port} fechada no roteador.`);
      }
    };
    state.setUpnp = async (on) => {
      await closePort();
      const st = state.netStatus;
      if (!on) { st.upnp = 'off'; st.cgnat = false; st.notes = []; return; }
      gw = await startUpnp(config, st, log);
      for (const n of st.notes) log('Aviso: ' + n);
      if (gw) {
        renew = setInterval(() => {
          upnp.addPortMapping(gw, { externalPort: config.port, internalPort: config.port }).catch(() => {});
        }, 30 * 60 * 1000);
      }
    };

    let tunnelChild = null;
    if (config.tunnel) {
      state.netStatus.upnp = 'tunnel-trying';
      try {
        const bin = await tunnel.ensureCloudflared(log);
        const t = await tunnel.startTunnel(bin, config.port);
        tunnelChild = t.child;
        state.netStatus.tunnelUrl = t.url;
        state.netStatus.upnp = 'tunnel';
        log(`Link para os amigos: ${t.url}/#k=${config.key}`);
        t.child.on('exit', () => {
          state.netStatus.tunnelUrl = null;
          state.netStatus.upnp = 'off';
          state.netStatus.notes = ['O túnel da Cloudflare caiu. Feche e abra o Vitra de novo.'];
        });
      } catch (e) {
        state.netStatus.upnp = 'off';
        state.netStatus.notes = [`Não deu para criar o túnel da Cloudflare (${e.message}). Use o código de convite (abaixo).`];
        log('Aviso: ' + state.netStatus.notes[0]);
      }
    }
    if (!state.netStatus.tunnelUrl) {
      await discoverNetwork(config, state.netStatus);
      if (state.netStatus.publicIp) log(`IP público: ${state.netStatus.publicIp}`);
      if (config.upnp) await state.setUpnp(true);
    }

    const cleanup = async () => {
      if (tunnelChild) tunnelChild.kill();
      await closePort();
      process.exit(0);
    };
    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);
    process.on('SIGHUP', cleanup); // closing the console window on Windows
  }
}

// On Windows, listening on 127.0.0.1 does not clash with a program on 0.0.0.0, so also
// check whether something already answers on the port.
function answers(port) {
  return new Promise((resolve) => {
    const s = require('net').connect(port, '127.0.0.1');
    s.setTimeout(800, () => { s.destroy(); resolve(false); });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

function tryListen(server, port, host) {
  return new Promise(async (resolve, reject) => {
    if (await answers(port)) return reject(Object.assign(new Error('em uso'), { code: 'EADDRINUSE' }));
    const onErr = (e) => reject(e);
    server.once('error', onErr);
    server.listen(port, host, () => { server.off('error', onErr); resolve(server.address().port); });
  });
}

// Which program holds this port: 'app' (this app), 'old-app' (an older copy without /api/ping) or null.
async function whoHolds(port) {
  const get = (p) => fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(1500) });
  try {
    const r = await get('/api/ping');
    if (r.ok && (await r.json()).app === 'vitra') return 'app';
    if ((await (await get('/')).text()).includes('<title>Assistir tela</title>')) return 'old-app';
  } catch (_) { /* not an HTTP server we know */ }
  return null;
}

// Listens on `port`, or the next free one. If this app already holds one of the ports, fails with ALREADY_RUNNING.
// Returns { port, holder } where holder says who had the wanted port.
async function listenFree(server, port, tries = 20, host = '0.0.0.0') {
  let holder = null;
  for (let p = port; p < port + tries && p <= 65535; p++) {
    try {
      return { port: await tryListen(server, p, host), holder };
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      const who = await whoHolds(p);
      if (p === port) holder = who;
      if (who === 'app') throw Object.assign(new Error('já aberto'), { code: 'ALREADY_RUNNING', port: p });
    }
  }
  throw new Error(`As portas ${port} a ${port + tries - 1} estão todas ocupadas.`);
}

if (require.main === module) main();

module.exports = { createServer, AuthGuard, isLocalRequest, clientAddr, buildStandaloneViewer, listenFree, main };
