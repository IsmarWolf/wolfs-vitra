/* Invite codes for connecting without an open port.
 * The host's WebRTC offer (and later the friend's answer) is compressed and
 * turned into a text code that can be pasted into WhatsApp or similar.
 * Works in browsers and in Node 18+ (for tests). */
(function (root) {
  'use strict';

  var PREFIX_OFFER = 'TELA1-';
  var PREFIX_ANSWER = 'RESP1-';

  function toBase64Url(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromBase64Url(str) {
    var b = str.replace(/-/g, '+').replace(/_/g, '/');
    while (b.length % 4) b += '=';
    var bin = atob(b);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function pipeBytes(bytes, stream) {
    var blob = new Blob([bytes]);
    var buf = await new Response(blob.stream().pipeThrough(stream)).arrayBuffer();
    return new Uint8Array(buf);
  }

  // Lines that WebRTC does not need to connect; dropping them keeps codes short.
  function trimSdp(sdp) {
    return sdp.split(/\r?\n/).filter(function (l) {
      if (!l) return false;
      return !/^a=candidate:.* tcp /i.test(l); // TCP candidates are rarely useful here
    }).join('\r\n') + '\r\n';
  }

  async function encode(kind, obj) {
    var json = JSON.stringify(obj);
    var bytes = new TextEncoder().encode(json);
    var packed = await pipeBytes(bytes, new CompressionStream('deflate-raw'));
    return (kind === 'answer' ? PREFIX_ANSWER : PREFIX_OFFER) + toBase64Url(packed);
  }

  async function decode(code) {
    var c = String(code || '').replace(/\s+/g, '');
    var kind;
    if (c.indexOf(PREFIX_OFFER) === 0) kind = 'offer';
    else if (c.indexOf(PREFIX_ANSWER) === 0) kind = 'answer';
    else throw new Error('Código não reconhecido. Ele começa com TELA1- ou RESP1-.');
    var raw = fromBase64Url(c.slice(6));
    var bytes;
    try {
      bytes = await pipeBytes(raw, new DecompressionStream('deflate-raw'));
    } catch (e) {
      throw new Error('Código incompleto ou corrompido. Copie de novo, inteiro.');
    }
    var obj = JSON.parse(new TextDecoder().decode(bytes));
    obj.kind = kind;
    return obj;
  }

  var api = {
    encodeOffer: function (sdp, extra) { return encode('offer', Object.assign({ v: 1, sdp: trimSdp(sdp) }, extra || {})); },
    encodeAnswer: function (sdp) { return encode('answer', { v: 1, sdp: trimSdp(sdp) }); },
    decode: decode,
    trimSdp: trimSdp,
    toBase64Url: toBase64Url,
    fromBase64Url: fromBase64Url,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Invite = api;
})(typeof window !== 'undefined' ? window : globalThis);
