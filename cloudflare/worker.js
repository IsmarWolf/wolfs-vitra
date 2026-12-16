// Cloudflare mode: serves the same pages (from ../public) and does the signaling
// that server.js does on the PC, so nobody has to open a router port.
// One Durable Object per room runs the very same Hub (lib/hub.js). Video stays P2P.
import { DurableObject } from 'cloudflare:workers';
import { Hub } from '../lib/hub.js';

const KEY_RE = /^[a-z0-9]{6,64}$/;
const DEFAULT_ICE = [{ urls: 'stun:stun.cloudflare.com:3478' }, { urls: 'stun:stun.l.google.com:19302' }];

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

// STUN always; TURN only if configured (see LEIA-ME-CLOUDFLARE.md).
async function iceServers(env) {
  if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) {
    try {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }),
      });
      if (r.ok) return [].concat((await r.json()).iceServers);
    } catch (_) { /* fall through to STUN only */ }
  }
  if (env.ICE_SERVERS) {
    try { return JSON.parse(env.ICE_SERVERS); } catch (_) { /* ignore bad JSON */ }
  }
  return DEFAULT_ICE;
}

// Same file the PC server offers: the viewer with everything inlined, for invite codes.
async function standaloneViewer(env, origin) {
  const get = async (p) => (await env.ASSETS.fetch(new Request(origin + p))).text();
  const [html, css, invite, viewer] = await Promise.all(['/', '/css/app.css', '/js/invite.js', '/js/viewer.js'].map(get));
  const script = (s) => '<script>\n' + s.replace(/<\/script/gi, '<\\/script') + '\n</script>';
  return html
    .replace('<link rel="stylesheet" href="/css/app.css">', () => '<style>\n' + css + '\n</style>')
    .replace('<script src="/js/invite.js"></script>', () => script(invite))
    .replace('<script src="/js/viewer.js"></script>', () => script(viewer));
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/assistir.html') {
      return new Response(await standaloneViewer(env, url.origin), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': 'attachment; filename="assistir.html"' },
      });
    }
    if (url.pathname === '/ws' || url.pathname === '/api/info') {
      const k = url.searchParams.get('k') || '';
      if (!KEY_RE.test(k)) return url.pathname === '/ws' ? new Response('Sala inválida', { status: 400 }) : json({ error: 'sala' }, 400);
      return env.ROOM.get(env.ROOM.idFromName(k)).fetch(req);
    }
    return env.ASSETS.fetch(req);
  },
};

// Makes a Worker WebSocket look like lib/ws.js's connection, which is what Hub expects.
function wrap(ws) {
  const handlers = { message: [], close: [] };
  let closed = false;
  const fire = (ev, ...a) => handlers[ev].forEach((f) => f(...a));
  ws.addEventListener('message', (e) => (typeof e.data === 'string' ? fire('message', e.data, false) : fire('message', e.data, true)));
  const onEnd = () => { if (!closed) { closed = true; fire('close'); } };
  ws.addEventListener('close', onEnd);
  ws.addEventListener('error', onEnd);
  return {
    bufferedAmount: 0, // shortcut: Workers don't expose it, so JPEG backup frames are never skipped for slow viewers.
    on(ev, f) { if (handlers[ev]) handlers[ev].push(f); },
    send(d) { try { ws.send(d); } catch (_) { onEnd(); } },
    sendJSON(o) { this.send(JSON.stringify(o)); },
    close(code = 1000, reason = '') { try { ws.close(code, reason); } catch (_) { /* already closed */ } onEnd(); },
  };
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.hub = new Hub({ maxViewers: Number(env.MAX_VIEWERS) || 4, iceServers: DEFAULT_ICE });
  }

  async fetch(req) {
    const url = new URL(req.url);
    const h = url.searchParams.get('h') || req.headers.get('X-Host-Key') || '';
    const role = url.searchParams.get('role');
    // The first host to use a room owns it; its key is kept so a reload or a new tab still works.
    const owner = await this.ctx.storage.get('hostKey');
    const isHost = KEY_RE.test(h) && (owner === undefined || owner === h);

    if (url.pathname === '/api/info') {
      if (!isHost) return json({ error: 'proibido' }, 403);
      const k = url.searchParams.get('k');
      return json({
        port: 443, key: k, lanUrls: [], publicUrl: `${url.origin}/#k=${k}`, publicIp: null,
        upnp: 'cloud', cgnat: false, notes: [], iceServers: this.hub.config.iceServers, ...this.hub.publicState(),
      });
    }
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Esperava WebSocket', { status: 426 });
    if (role !== 'host' && role !== 'viewer') return new Response('Papel inválido', { status: 400 });
    if (role === 'host' && !isHost) return new Response('Proibido', { status: 403 });

    this.hub.config.iceServers = await iceServers(this.env); // fresh TURN credentials per connection
    if (role === 'host' && owner === undefined) await this.ctx.storage.put('hostKey', h);

    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const conn = wrap(server);
    if (role === 'host') this.hub.attachHost(conn);
    else this.hub.attachViewer(conn, { name: url.searchParams.get('name') || '', addr: req.headers.get('CF-Connecting-IP') || '' });
    return new Response(null, { status: 101, webSocket: client });
  }
}
