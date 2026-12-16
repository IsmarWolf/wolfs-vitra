'use strict';
const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const http = require('http');
const net = require('../lib/netinfo');
const upnp = require('../lib/upnp');
const { rewriteSignal, hasMdns } = require('../lib/signal');

test('address classification', () => {
  assert.ok(net.isPrivateIPv4('192.168.0.10'));
  assert.ok(net.isPrivateIPv4('10.1.2.3'));
  assert.ok(net.isPrivateIPv4('172.20.0.1'));
  assert.ok(!net.isPrivateIPv4('172.32.0.1'));
  assert.ok(!net.isPrivateIPv4('177.55.10.20'));
  assert.ok(net.isCgnatIPv4('100.64.0.1'));
  assert.ok(net.isCgnatIPv4('100.127.255.254'));
  assert.ok(!net.isCgnatIPv4('100.128.0.1'));
  assert.ok(net.isLoopback('::ffff:127.0.0.1'));
  assert.ok(net.isLoopback('::1'));
  assert.ok(!net.isLoopback('192.168.0.2'));
  assert.deepEqual(net.parseStunUrl('stun:stun.l.google.com:19302'), { host: 'stun.l.google.com', port: 19302 });
  assert.deepEqual(net.parseStunUrl('stun:example.org'), { host: 'example.org', port: 3478 });
  assert.equal(net.parseStunUrl('http://x'), null);
});

test('STUN client learns the public address from a (mock) STUN server', async (t) => {
  const srv = dgram.createSocket('udp4');
  await new Promise((r) => srv.bind(0, '127.0.0.1', r));
  t.after(() => srv.close());
  srv.on('message', (msg, rinfo) => {
    // Reply like a real server would, with XOR-MAPPED-ADDRESS = 203.0.113.7:40000
    const res = Buffer.alloc(32);
    res.writeUInt16BE(0x0101, 0);
    res.writeUInt16BE(12, 2);
    msg.copy(res, 4, 4, 20); // cookie + transaction id
    res.writeUInt16BE(0x0020, 20);
    res.writeUInt16BE(8, 22);
    res[25] = 0x01;
    res.writeUInt16BE(40000 ^ 0x2112, 26);
    const ip = ((203 << 24) >>> 0) + (0 << 16) + (113 << 8) + 7;
    res.writeUInt32BE((ip ^ 0x2112A442) >>> 0, 28);
    srv.send(res, rinfo.port, rinfo.address);
  });
  const r = await net.stunPublicAddress(`stun:127.0.0.1:${srv.address().port}`, 2000);
  assert.deepEqual(r, { address: '203.0.113.7', port: 40000 });
});

test('STUN client gives up quietly when nothing answers', async () => {
  const r = await net.stunPublicAddress('stun:127.0.0.1:9', 600);
  assert.equal(r, null);
});

function mockRouter({ externalIp = '177.10.20.30', permanentOnly = false } = {}) {
  const calls = [];
  const httpSrv = http.createServer((req, res) => {
    if (req.url === '/desc.xml') {
      res.end(`<?xml version="1.0"?><root><device><deviceList><device><serviceList>
        <service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>
        <controlURL>/ctl/IPConn</controlURL></service></serviceList></device></deviceList></device></root>`);
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const action = /#(\w+)"/.exec(req.headers.soapaction)[1];
      calls.push({ action, body });
      if (action === 'GetExternalIPAddress') {
        res.end(`<s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>${externalIp}</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>`);
      } else if (action === 'AddPortMapping' && permanentOnly && !/<NewLeaseDuration>0</.test(body)) {
        res.statusCode = 500;
        res.end('<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>725</errorCode><errorDescription>OnlyPermanentLeasesSupported</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>');
      } else {
        res.end('<s:Envelope><s:Body/></s:Envelope>');
      }
    });
  });
  const ssdp = dgram.createSocket('udp4');
  return {
    calls,
    async start() {
      await new Promise((r) => httpSrv.listen(0, '127.0.0.1', r));
      await new Promise((r) => ssdp.bind(0, '127.0.0.1', r));
      const loc = `http://127.0.0.1:${httpSrv.address().port}/desc.xml`;
      ssdp.on('message', (msg, rinfo) => {
        if (!/M-SEARCH/.test(msg.toString())) return;
        ssdp.send(Buffer.from(`HTTP/1.1 200 OK\r\nST: urn:x\r\nLOCATION: ${loc}\r\n\r\n`), rinfo.port, rinfo.address);
      });
      return ssdp.address().port;
    },
    stop() { httpSrv.close(); ssdp.close(); },
  };
}

test('UPnP: finds the router, reads its IP, opens and closes the port', async (t) => {
  const router = mockRouter();
  const ssdpPort = await router.start();
  t.after(() => router.stop());
  const gw = await upnp.findGateway({ address: '127.0.0.1', port: ssdpPort, timeoutMs: 500 });
  assert.ok(gw, 'gateway found');
  assert.match(gw.controlUrl, /\/ctl\/IPConn$/);
  assert.equal(await upnp.getExternalIP(gw), '177.10.20.30');
  const client = await upnp.addPortMapping(gw, { externalPort: 8787, internalPort: 8787 });
  assert.equal(client, '127.0.0.1');
  const add = router.calls.find((c) => c.action === 'AddPortMapping');
  assert.match(add.body, /<NewExternalPort>8787<\/NewExternalPort>/);
  assert.match(add.body, /<NewProtocol>TCP<\/NewProtocol>/);
  assert.match(add.body, /<NewInternalClient>127\.0\.0\.1<\/NewInternalClient>/);
  await upnp.deletePortMapping(gw, { externalPort: 8787 });
  assert.ok(router.calls.some((c) => c.action === 'DeletePortMapping'));
});

test('UPnP: routers that only allow permanent leases still work', async (t) => {
  const router = mockRouter({ permanentOnly: true });
  const ssdpPort = await router.start();
  t.after(() => router.stop());
  const gw = await upnp.findGateway({ address: '127.0.0.1', port: ssdpPort, timeoutMs: 500 });
  await upnp.addPortMapping(gw, { externalPort: 8787, internalPort: 8787 });
  const adds = router.calls.filter((c) => c.action === 'AddPortMapping');
  assert.equal(adds.length, 2);
  assert.match(adds[1].body, /<NewLeaseDuration>0</);
});

test('UPnP: no router answering gives null, not an error', async () => {
  const gw = await upnp.findGateway({ address: '127.0.0.1', port: 9, timeoutMs: 300 });
  assert.equal(gw, null);
});

test('UPnP description parsing prefers WANIPConnection and honours URLBase', () => {
  const xml = `<root><URLBase>http://192.168.0.1:5000/</URLBase>
    <service><serviceType>urn:schemas-upnp-org:service:Layer3Forwarding:1</serviceType><controlURL>/l3f</controlURL></service>
    <service><serviceType>urn:schemas-upnp-org:service:WANPPPConnection:1</serviceType><controlURL>/ppp</controlURL></service>
    <service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:2</serviceType><controlURL>ctl/ip</controlURL></service></root>`;
  const gw = upnp.parseDescription(xml, 'http://192.168.0.1:1900/desc.xml');
  assert.equal(gw.serviceType, 'urn:schemas-upnp-org:service:WANIPConnection:2');
  assert.equal(gw.controlUrl, 'http://192.168.0.1:5000/ctl/ip');
  assert.equal(upnp.parseDescription('<root/>', 'http://x/'), null);
});

test('mDNS candidate rewriting', () => {
  const c = 'candidate:842163049 1 udp 1677729535 7c1e8d2a-5b3f-4c8e-9a1d-2f6e4b8c0a11.local 54321 typ host generation 0';
  assert.ok(hasMdns(c));
  const out = rewriteSignal({ candidate: { candidate: c, sdpMid: '0' } }, '192.168.0.42');
  assert.match(out.candidate.candidate, / 192\.168\.0\.42 54321 typ host/);
  assert.equal(out.candidate.sdpMid, '0');
  const sdp = `v=0\r\na=candidate:1 1 udp 1 7c1e8d2a-5b3f-4c8e-9a1d-2f6e4b8c0a11.local 5000 typ host\r\n`;
  assert.match(rewriteSignal({ sdp: { type: 'offer', sdp } }, '10.0.0.5').sdp.sdp, /10\.0\.0\.5 5000/);
  // Public (srflx) candidates are untouched.
  const srflx = 'candidate:2 1 udp 1 177.1.2.3 6000 typ srflx raddr 0.0.0.0 rport 0';
  assert.equal(rewriteSignal({ candidate: { candidate: srflx } }, '10.0.0.5').candidate.candidate, srflx);
});
