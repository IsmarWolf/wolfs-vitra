'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig, randomKey } = require('../lib/config');

test('config: UPnP is off unless asked for', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tela-'));
  assert.equal(loadConfig([], dir).upnp, false);
  assert.equal(loadConfig(['--upnp'], dir).upnp, true);
});

test('config: defaults, file, then command line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tela-'));
  let c = loadConfig([], dir);
  assert.equal(c.port, 8787);
  assert.equal(c.key.length, 10);
  assert.equal(c.hostKey.length, 16);
  assert.notEqual(loadConfig([], dir).key, c.key, 'new key every start by default');

  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 9000, key: 'minhachave', upnp: false }));
  c = loadConfig([], dir);
  assert.equal(c.port, 9000);
  assert.equal(c.key, 'minhachave');
  assert.equal(c.upnp, false);

  c = loadConfig(['--port', '9100', '--no-open', '--stun', 'stun:example.org:3478'], dir);
  assert.equal(c.port, 9100);
  assert.equal(c.openBrowser, false);
  assert.deepEqual(c.iceServers, [{ urls: 'stun:example.org:3478' }]);
  assert.deepEqual(loadConfig(['--no-stun'], dir).iceServers, []);

  assert.throws(() => loadConfig(['--port', '70000'], dir), /Porta/);
  assert.throws(() => loadConfig(['--key', 'abc'], dir), /6 caracteres/);
  fs.writeFileSync(path.join(dir, 'config.json'), '{ nope');
  assert.throws(() => loadConfig([], dir), /config.json/);
});

test('random keys avoid look-alike characters', () => {
  for (let i = 0; i < 200; i++) assert.match(randomKey(), /^[a-hjkmnp-z2-9]{10}$/);
});
