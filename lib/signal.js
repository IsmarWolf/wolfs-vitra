'use strict';
// Pure helpers for WebRTC signaling.
//
// Chrome hides local IPs in ICE candidates behind random "xxxx.local" mDNS
// names. Many phones and networks cannot resolve those, so on the same LAN the
// connection can fail. The server knows each side's real LAN address, so it
// swaps the mDNS name for that address before relaying.

const MDNS_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.local\b/gi;

function hasMdns(s) {
  MDNS_RE.lastIndex = 0;
  return MDNS_RE.test(String(s || ''));
}

function replaceMdns(s, ip) {
  if (!ip) return s;
  return String(s).replace(MDNS_RE, ip);
}

// data is {sdp:{type,sdp}} or {candidate:{candidate,sdpMid,sdpMLineIndex}}.
function rewriteSignal(data, ip) {
  if (!data || !ip) return data;
  if (data.sdp && typeof data.sdp.sdp === 'string') {
    return { ...data, sdp: { ...data.sdp, sdp: replaceMdns(data.sdp.sdp, ip) } };
  }
  if (data.candidate && typeof data.candidate.candidate === 'string') {
    return { ...data, candidate: { ...data.candidate, candidate: replaceMdns(data.candidate.candidate, ip) } };
  }
  return data;
}

module.exports = { hasMdns, replaceMdns, rewriteSignal };
