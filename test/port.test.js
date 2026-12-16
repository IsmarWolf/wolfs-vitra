'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { listenFree, createServer } = require('../server');
const { savePort } = require('../lib/config');

const listen = (s, p) => new Promise((r) => s.listen(p, '0.0.0.0', () => r(s.address().port)));

test('busy port by another program: uses the next free one', async () => {
  const other = http.createServer((q, r) => r.end('outro'));
  const busy = await listen(other, 0);
  const s = http.createServer();
  const { port: got, holder } = await listenFree(s, busy);
  assert.equal(holder, null);
  assert.notEqual(got, busy);
  assert.ok(got > busy);
  s.close(); other.close();
});

test('busy port by our own app: ALREADY_RUNNING', async () => {
  const cfg = { port: 0, key: 'chave-teste', hostKey: 'hk', maxViewers: 1, iceServers: [] };
  const old = createServer(cfg).server;
  const busy = await listen(old, 0);
  const s = http.createServer();
  await assert.rejects(listenFree(s, busy), (e) => e.code === 'ALREADY_RUNNING');
  old.close();
});

test('savePort keeps other options', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-')), 'config.json');
  fs.writeFileSync(f, JSON.stringify({ key: 'abcdefg' }));
  savePort(f, 9001);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { key: 'abcdefg', port: 9001 });
  assert.throws(() => savePort(f, 70000), /Porta/);
});
