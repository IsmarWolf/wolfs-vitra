'use strict';
// Tiny UPnP IGD client: asks the home router to forward a TCP port to this PC.
// Works only if the router has UPnP enabled. No dependencies.

const dgram = require('dgram');
const http = require('http');

const SEARCH_TARGETS = [
  'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];

function discover({ timeoutMs = 2500, address = '239.255.255.250', port = 1900 } = {}) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Set();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { sock.close(); } catch (_) { /* ignore */ }
      resolve([...found]);
    };
    sock.on('error', finish);
    sock.on('message', (msg) => {
      const m = /^location:\s*(\S+)/im.exec(msg.toString());
      if (m) found.add(m[1]);
    });
    sock.bind(0, async () => {
      // With WSL/VPN adapters Windows may send multicast out the wrong one: use the default-route adapter.
      const lan = await localAddressFor('8.8.8.8');
      if (lan && !done) try { sock.setMulticastInterface(lan); } catch (_) { /* keep OS default */ }
      if (done) return;
      for (const st of SEARCH_TARGETS) {
        const req = Buffer.from(
          'M-SEARCH * HTTP/1.1\r\n' +
          `HOST: ${address}:${port}\r\n` +
          'MAN: "ssdp:discover"\r\n' +
          'MX: 2\r\n' +
          `ST: ${st}\r\n\r\n`
        );
        sock.send(req, port, address, () => {});
      }
    });
    setTimeout(finish, timeoutMs);
  });
}

function httpRequest(url, { method = 'GET', headers = {}, body = null, timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search,
      method, headers, timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// Finds the WAN connection service in an IGD description document.
function parseDescription(xml, location) {
  const services = [];
  const re = /<service>([\s\S]*?)<\/service>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const block = m[1];
    const type = (/<serviceType>\s*([^<]+?)\s*<\/serviceType>/i.exec(block) || [])[1];
    const ctrl = (/<controlURL>\s*([^<]+?)\s*<\/controlURL>/i.exec(block) || [])[1];
    if (type && ctrl) services.push({ type, ctrl });
  }
  const wan = services.find((s) => /WANIPConnection/i.test(s.type)) ||
    services.find((s) => /WANPPPConnection/i.test(s.type));
  if (!wan) return null;
  const base = (/<URLBase>\s*([^<]+?)\s*<\/URLBase>/i.exec(xml) || [])[1] || location;
  return { serviceType: wan.type, controlUrl: new URL(wan.ctrl, base).toString() };
}

function soapBody(serviceType, action, args) {
  const inner = Object.entries(args)
    .map(([k, v]) => `<${k}>${String(v).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</${k}>`)
    .join('');
  return '<?xml version="1.0"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    `<u:${action} xmlns:u="${serviceType}">${inner}</u:${action}>` +
    '</s:Body></s:Envelope>';
}

async function soap(gw, action, args = {}) {
  const body = soapBody(gw.serviceType, action, args);
  const res = await httpRequest(gw.controlUrl, {
    method: 'POST', body,
    headers: {
      'Content-Type': 'text/xml; charset="utf-8"',
      'Content-Length': Buffer.byteLength(body),
      SOAPAction: `"${gw.serviceType}#${action}"`,
    },
  });
  if (res.status !== 200) {
    const code = (/<errorCode>(\d+)<\/errorCode>/i.exec(res.body) || [])[1];
    const desc = (/<errorDescription>([^<]*)<\/errorDescription>/i.exec(res.body) || [])[1];
    throw new Error(`UPnP ${action} failed (${res.status}${code ? ' ' + code : ''}${desc ? ' ' + desc : ''})`);
  }
  return res.body;
}

// The LAN IP this PC uses to reach the router (needed as NewInternalClient).
function localAddressFor(host) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.on('error', () => { try { s.close(); } catch (_) { /* ignore */ } resolve(null); });
    s.connect(1900, host, () => {
      const a = s.address().address;
      s.close();
      resolve(a);
    });
  });
}

async function findGateway(opts = {}) {
  const locations = await discover(opts);
  for (const loc of locations) {
    try {
      const res = await httpRequest(loc);
      const gw = parseDescription(res.body, loc);
      if (gw) return { ...gw, location: loc };
    } catch (_) { /* try next */ }
  }
  return null;
}

async function getExternalIP(gw) {
  const body = await soap(gw, 'GetExternalIPAddress');
  return (/<NewExternalIPAddress>\s*([^<]*?)\s*<\/NewExternalIPAddress>/i.exec(body) || [])[1] || null;
}

async function addPortMapping(gw, { externalPort, internalPort, protocol = 'TCP', description = 'Compartilhamento de tela', leaseSeconds = 3600, internalClient }) {
  const client = internalClient || await localAddressFor(new URL(gw.controlUrl).hostname);
  const args = {
    NewRemoteHost: '',
    NewExternalPort: externalPort,
    NewProtocol: protocol,
    NewInternalPort: internalPort,
    NewInternalClient: client,
    NewEnabled: 1,
    NewPortMappingDescription: description,
    NewLeaseDuration: leaseSeconds,
  };
  try {
    await soap(gw, 'AddPortMapping', args);
  } catch (e) {
    // Some routers only accept permanent leases (error 725).
    if (/725/.test(e.message) && leaseSeconds !== 0) {
      await soap(gw, 'AddPortMapping', { ...args, NewLeaseDuration: 0 });
    } else throw e;
  }
  return client;
}

async function deletePortMapping(gw, { externalPort, protocol = 'TCP' }) {
  await soap(gw, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: externalPort, NewProtocol: protocol });
}

module.exports = {
  discover, parseDescription, soapBody, findGateway, getExternalIP,
  addPortMapping, deletePortMapping, localAddressFor,
};
