'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { findTunnelUrl } = require('../lib/tunnel');
const { isLocalRequest } = require('../server');

test('finds the quick tunnel address in cloudflared output', () => {
  const log = '2026-12-16T23:00:00Z INF |  https://lucky-cat-word-123.trycloudflare.com  |\n';
  assert.equal(findTunnelUrl(log), 'https://lucky-cat-word-123.trycloudflare.com');
  assert.equal(findTunnelUrl('INF Requesting new quick Tunnel on trycloudflare.com...'), null);
});

test('requests through the tunnel are never local, even from 127.0.0.1', () => {
  const req = (headers) => ({ socket: { remoteAddress: '127.0.0.1' }, headers });
  assert.equal(isLocalRequest(req({})), true);
  assert.equal(isLocalRequest(req({ 'cf-connecting-ip': '1.2.3.4' })), false);
  assert.equal(isLocalRequest(req({ 'x-forwarded-for': '1.2.3.4' })), false);
});

test('a viewer through the tunnel keeps their real address (not "rede local")', () => {
  const { clientAddr } = require('../server');
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
  assert.equal(clientAddr(req('127.0.0.1', { 'cf-connecting-ip': '200.1.2.3' })), '200.1.2.3');
  assert.equal(clientAddr(req('127.0.0.1', { 'x-forwarded-for': '200.1.2.3, 10.0.0.1' })), '200.1.2.3');
  assert.equal(clientAddr(req('127.0.0.1')), '127.0.0.1');
  // Someone on the network cannot fake the header.
  assert.equal(clientAddr(req('192.168.0.5', { 'cf-connecting-ip': '8.8.8.8' })), '192.168.0.5');
});
