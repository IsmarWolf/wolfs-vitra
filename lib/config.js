'use strict';
// Settings for the server. Order: defaults < config.json < command line.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sanitizeIgnore } = require('./audio');

const DEFAULTS = {
  port: 8787,
  // Secret in the invite link. Empty = a new random one every start.
  key: '',
  maxViewers: 4,
  upnp: false, // off by default: the invite code needs no open port
  tunnel: true, // Cloudflare quick tunnel: a public https link without opening ports
  openBrowser: true,
  // Programs whose sound is left out of the shared sound (Windows), e.g. ["discord.exe"].
  ignoreApps: [],
  // Only used to discover public IPs (NAT traversal). Video never passes here.
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alike characters

function randomKey(len = 10) {
  const bytes = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[bytes[i] % ALPHABET.length];
  return s;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--port' || a === '-p') out.port = Number(next());
    else if (a === '--key') out.key = String(next());
    else if (a === '--max-viewers') out.maxViewers = Number(next());
    else if (a === '--no-upnp') out.upnp = false;
    else if (a === '--upnp') out.upnp = true;
    else if (a === '--no-tunnel') out.tunnel = false;
    else if (a === '--no-open') out.openBrowser = false;
    else if (a === '--stun') out.iceServers = [{ urls: String(next()) }];
    else if (a === '--no-stun') out.iceServers = [];
    else if (a === '--config') out.configPath = String(next());
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function loadConfig(argv = [], baseDir = path.join(__dirname, '..')) {
  const args = parseArgs(argv);
  const file = args.configPath || path.join(baseDir, 'config.json');
  let fromFile = {};
  if (fs.existsSync(file)) {
    try {
      fromFile = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error(`config.json inválido: ${e.message}`);
    }
  }
  const cfg = { ...DEFAULTS, ...fromFile, ...args };
  delete cfg.configPath;
  cfg.configFile = file;
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) throw new Error('Porta inválida');
  if (!Number.isInteger(cfg.maxViewers) || cfg.maxViewers < 1) cfg.maxViewers = DEFAULTS.maxViewers;
  if (!Array.isArray(cfg.iceServers)) cfg.iceServers = DEFAULTS.iceServers;
  cfg.ignoreApps = sanitizeIgnore(cfg.ignoreApps);
  cfg.key = cfg.key ? String(cfg.key) : randomKey();
  if (cfg.key.length < 6) throw new Error('A chave precisa ter pelo menos 6 caracteres');
  cfg.hostKey = randomKey(16);
  return cfg;
}

// Saves the port chosen in the page into config.json, keeping its other options.
function savePort(file, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Porta inválida');
  let cur = {};
  if (fs.existsSync(file)) cur = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...cur, port }, null, 2) + '\n');
}

// Saves the programs whose sound is ignored, keeping the other options of config.json.
function saveIgnoreApps(file, names) {
  const list = sanitizeIgnore(names);
  let cur = {};
  if (fs.existsSync(file)) cur = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...cur, ignoreApps: list }, null, 2) + '\n');
  return list;
}

module.exports = { DEFAULTS, loadConfig, parseArgs, randomKey, savePort, saveIgnoreApps };
