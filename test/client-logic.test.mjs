// Tests for code that runs in the browser (settings mapping, invite codes).
import test from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import {
  DEFAULT_SETTINGS, PRESETS, normalizeSettings, applyPreset, displayMediaOptions, trackConstraints,
  encodingFor, mergeSenderParameters, orderCodecs, diffSettings, degradationPreference, contentHint,
  estimateUploadMbps,
} from '../public/js/settings.mjs';
import vm from 'node:vm';
import { PcmAssembler, PcmRing, buildRows, appLabel, workletSource, WORKLET_NAME } from '../public/js/native-audio.mjs';

const require = createRequire(import.meta.url);
const Invite = require('../public/js/invite.js');

test('normalizeSettings clamps and fixes bad values', () => {
  const s = normalizeSettings({ fps: 999, resolution: '8k', bitrateKbps: -5, codec: 'h265', priority: 'x', jpegQuality: 7 });
  assert.equal(s.fps, 144);
  assert.equal(s.resolution, DEFAULT_SETTINGS.resolution);
  assert.equal(s.bitrateKbps, DEFAULT_SETTINGS.bitrateKbps);
  assert.equal(s.codec, 'auto');
  assert.equal(s.priority, 'balanced');
  assert.equal(s.jpegQuality, 0.95);
  assert.equal(normalizeSettings({ bitrateKbps: 0 }).bitrateKbps, 0, '0 means automatic');
  assert.equal(normalizeSettings({ fps: 0 }).fps, DEFAULT_SETTINGS.fps);
});

test('presets apply on top of current settings', () => {
  for (const name of Object.keys(PRESETS)) {
    const s = applyPreset({ ...DEFAULT_SETTINGS, jpegFps: 7 }, name);
    assert.equal(s.fps, PRESETS[name].fps);
    assert.equal(s.jpegFps, 7, 'unrelated settings kept');
  }
  assert.equal(applyPreset(DEFAULT_SETTINGS, 'jogos').priority, 'motion');
});

test('capture options follow the settings', () => {
  const s = normalizeSettings({ fps: 60, resolution: '720', audio: true, cursor: 'never' });
  const o = displayMediaOptions(s);
  assert.deepEqual(o.video.frameRate, { ideal: 60, max: 60 });
  assert.deepEqual(o.video.width, { max: 1280 });
  assert.deepEqual(o.video.height, { max: 720 });
  assert.equal(o.video.cursor, 'never');
  assert.equal(o.audio.echoCancellation, false);
  assert.equal(o.systemAudio, 'include');
  assert.equal(o.selfBrowserSurface, 'exclude');
  const src = displayMediaOptions(normalizeSettings({ resolution: 'source', audio: false }));
  assert.equal(src.video.width, undefined);
  assert.equal(src.audio, false);
  assert.equal(o.audio.restrictOwnAudio, true);
  const native = displayMediaOptions(s, { browserAudio: false });
  assert.equal(native.audio, false, 'sound comes from Vitra.exe, not from the browser');
  assert.equal(native.systemAudio, 'exclude');
  assert.equal(trackConstraints(s).cursor, undefined, 'cursor cannot change live');
});

test('encoder parameters: bitrate, fps and down-scaling', () => {
  const s = normalizeSettings({ fps: 45, bitrateKbps: 8000, resolution: '1080' });
  const e = encodingFor(s, { width: 3840, height: 2160 });
  assert.equal(e.maxBitrate, 8000000);
  assert.equal(e.maxFramerate, 45);
  assert.equal(e.scaleResolutionDownBy, 2, '4K screen scaled to 1080p');
  assert.equal(encodingFor(s, { width: 1920, height: 1080 }).scaleResolutionDownBy, 1);
  assert.equal(encodingFor(s, { width: 1280, height: 720 }).scaleResolutionDownBy, 1, 'never scales up');
  assert.equal(encodingFor(normalizeSettings({ bitrateKbps: 0 })).maxBitrate, undefined);

  const params = { transactionId: 'x', encodings: [{ rid: undefined, active: true, maxBitrate: 1 }], codecs: [] };
  const merged = mergeSenderParameters(params, normalizeSettings({ bitrateKbps: 0, priority: 'motion' }), null);
  assert.equal(merged.transactionId, 'x', 'keeps fields the browser requires');
  assert.equal('maxBitrate' in merged.encodings[0], false);
  assert.equal(merged.degradationPreference, 'maintain-framerate');
  assert.equal(degradationPreference(normalizeSettings({ priority: 'detail' })), 'maintain-resolution');
  assert.equal(contentHint(normalizeSettings({ priority: 'detail' })), 'detail');
});

test('codec order puts the chosen codec first and keeps the rest', () => {
  const codecs = [
    { mimeType: 'video/VP8' }, { mimeType: 'video/rtx' }, { mimeType: 'video/H264', sdpFmtpLine: 'a' },
    { mimeType: 'video/H264', sdpFmtpLine: 'b' }, { mimeType: 'video/AV1' }, { mimeType: 'video/red' },
  ];
  const o = orderCodecs(codecs, 'H264');
  assert.deepEqual(o.slice(0, 2).map((c) => c.sdpFmtpLine), ['a', 'b']);
  assert.equal(o.length, codecs.length);
  assert.deepEqual(orderCodecs(codecs, 'auto'), codecs);
  assert.deepEqual(orderCodecs(codecs, 'VP9'), codecs, 'unknown codec: unchanged');
});

test('which changes apply live and which reconnect', () => {
  const a = normalizeSettings({});
  assert.deepEqual(diffSettings(a, { ...a, fps: 60 }), { changed: ['fps'], needsRenegotiation: false, needsRecapture: false, live: true });
  assert.equal(diffSettings(a, { ...a, codec: 'VP9' }).needsRenegotiation, true);
  assert.equal(diffSettings(a, { ...a, audio: true }).needsRecapture, true);
  assert.equal(estimateUploadMbps(normalizeSettings({ bitrateKbps: 6000 }), 2), 12);
});

const SAMPLE_SDP = [
  'v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0 1',
  'a=extmap-allow-mixed', 'a=msid-semantic: WMS stream',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 97 102 103 104 105 106 107 108 109 127 125 39 40 45 46 98 99 100 101 112 113 116 117 118',
  'c=IN IP4 0.0.0.0', 'a=rtcp:9 IN IP4 0.0.0.0',
  'a=candidate:1467250027 1 udp 2122260223 7c1e8d2a-5b3f-4c8e-9a1d-2f6e4b8c0a11.local 54321 typ host generation 0 network-id 1',
  'a=candidate:3191617221 1 udp 1686052607 177.45.12.200 54321 typ srflx raddr 0.0.0.0 rport 0 generation 0 network-id 1',
  'a=candidate:3191617222 1 tcp 1518280447 7c1e8d2a-5b3f-4c8e-9a1d-2f6e4b8c0a11.local 9 typ host tcptype active generation 0',
  'a=ice-ufrag:abcd', 'a=ice-pwd:aaaaaaaaaaaaaaaaaaaaaaaa', 'a=ice-options:trickle',
  'a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00',
  'a=setup:actpass', 'a=mid:0', 'a=sendonly', 'a=rtcp-mux', 'a=rtcp-rsize',
  ...Array.from({ length: 25 }, (_, i) => `a=rtpmap:${96 + i} H264/90000\r\na=rtcp-fb:${96 + i} goog-remb\r\na=rtcp-fb:${96 + i} transport-cc\r\na=rtcp-fb:${96 + i} ccm fir\r\na=rtcp-fb:${96 + i} nack\r\na=rtcp-fb:${96 + i} nack pli\r\na=fmtp:${96 + i} level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f`),
].join('\r\n') + '\r\n';

test('invite codes survive the round trip and stay short enough to paste', async () => {
  const code = await Invite.encodeOffer(SAMPLE_SDP, { ice: [{ urls: 'stun:stun.l.google.com:19302' }] });
  assert.match(code, /^TELA1-[A-Za-z0-9_-]+$/);
  const back = await Invite.decode(code);
  assert.equal(back.kind, 'offer');
  assert.equal(back.ice[0].urls, 'stun:stun.l.google.com:19302');
  assert.ok(back.sdp.includes('typ srflx'));
  assert.ok(!back.sdp.includes('tcptype'), 'TCP candidates dropped');
  assert.ok(code.length < SAMPLE_SDP.length / 2, `compressed (${code.length} vs ${SAMPLE_SDP.length} chars)`);

  // Codes pasted with line breaks or spaces still work.
  const wrapped = code.replace(/(.{60})/g, '$1\n ');
  assert.equal((await Invite.decode(wrapped)).sdp, back.sdp);

  const ans = await Invite.encodeAnswer(SAMPLE_SDP);
  assert.equal((await Invite.decode(ans)).kind, 'answer');
});

test('invite codes: clear errors for wrong or broken codes', async () => {
  await assert.rejects(Invite.decode('oi tudo bem'), /não reconhecido/);
  const code = await Invite.encodeOffer(SAMPLE_SDP);
  await assert.rejects(Invite.decode(code.slice(0, code.length / 2)), /incompleto|corrompido|JSON/);
});

test('start bitrate hint goes on every video codec, not on RTX or audio', async () => {
  const { withStartBitrate } = await import('../public/js/settings.mjs');
  const sdp = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98', 'a=rtpmap:96 VP8/90000', 'a=rtpmap:97 rtx/90000', 'a=fmtp:97 apt=96',
    'a=rtpmap:98 H264/90000', 'a=fmtp:98 packetization-mode=1', ''].join('\r\n');
  const out = withStartBitrate(sdp, 15000);
  assert.match(out, /a=fmtp:96 x-google-start-bitrate=8000\r\n/);
  assert.match(out, /a=fmtp:98 packetization-mode=1;x-google-start-bitrate=8000/);
  assert.match(out, /a=fmtp:97 apt=96\r\n/);
  assert.match(out, /a=fmtp:111 minptime=10\r\n/);
  assert.equal(withStartBitrate(sdp, 0), sdp);
});

test('programs list: playing first, Discord suggested, ignored ones kept', () => {
  const rows = buildRows([
    { name: 'Spotify.exe', playing: false }, { name: 'chrome.exe', playing: true }, { name: 'Discord.exe', playing: true },
  ], ['game.exe']);
  assert.deepEqual(rows.map((r) => r.name), ['discord.exe', 'chrome.exe', 'spotify.exe', 'game.exe']);
  assert.equal(rows[0].suggested, true);
  assert.equal(rows[1].browser, true);
  assert.deepEqual([rows[3].ignored, rows[3].running], [true, false]);
  const empty = buildRows([], []);
  assert.deepEqual(empty.map((r) => [r.name, r.suggested, r.ignored]), [['discord.exe', true, false]]);
  assert.equal(buildRows([{ name: 'DiscordPTB.exe', playing: true }], []).length, 1, 'no second Discord row');
  assert.equal(appLabel('msedge.exe'), 'Microsoft Edge');
});

test('PCM chunks are joined into whole stereo frames', () => {
  const asm = new PcmAssembler();
  const bytes = new Uint8Array(new Int16Array([1, -2, 300, -400]).buffer);
  assert.equal(asm.push(bytes.subarray(0, 3)), null);
  assert.deepEqual([...asm.push(bytes.subarray(3, 7))], [1, -2]);
  assert.deepEqual([...asm.push(bytes.subarray(7))], [300, -400]);
});

test('audio ring: waits for a little sound, plays it, drops the oldest when full', () => {
  const ring = new PcmRing(4, 2);
  const l = new Float32Array(2);
  const r = new Float32Array(2);
  ring.write(new Int16Array([16384, -16384]));
  assert.equal(ring.read(l, r), 0, 'still filling');
  ring.write(new Int16Array([8192, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  assert.equal(ring.dropped, 2);
  assert.equal(ring.size, 4);
  assert.equal(ring.read(l, r), 2);
});

test('the AudioWorklet source runs by itself', () => {
  let registered;
  class AudioWorkletProcessor { constructor() { this.port = {}; } }
  vm.runInNewContext(workletSource(), { AudioWorkletProcessor, Float32Array, Math, registerProcessor: (name, cls) => { registered = { name, cls }; } });
  assert.equal(registered.name, WORKLET_NAME);
  const node = new registered.cls();
  node.port.onmessage({ data: new Int16Array(4096 * 2).fill(16384) });
  const out = [new Float32Array(128), new Float32Array(128)];
  assert.equal(node.process([], [out]), true);
  assert.equal(out[0][0], 0.5);
  assert.equal(out[1][127], 0.5);
});
