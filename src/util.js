require('./config');
const crypto = require('crypto');
const dns = require('dns').promises;
const fs = require('fs');
const net = require('net');
const path = require('path');

const key = crypto.createHash('sha256').update(process.env.ENCRYPTION_KEY).digest();
const SEAL_MAGIC = Buffer.from('QLOGS1', 'ascii');
const DISCORD_CDN_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

function encBuf(buf, aad = '') {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(Buffer.from(aad, 'utf8'));
  const data = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]);
}

function decBuf(buf, aad = '') {
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  if (aad) d.setAAD(Buffer.from(aad, 'utf8'));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
}

function parsePublicKey(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Missing backup public key');
  if (raw.includes('-----BEGIN')) return crypto.createPublicKey(raw);
  return crypto.createPublicKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'spki' });
}

function parsePrivateKey(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Missing backup private key');
  if (raw.includes('-----BEGIN')) return crypto.createPrivateKey(raw);
  return crypto.createPrivateKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'pkcs8' });
}

function generateBackupKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  return {
    publicKey: publicKey.toString('base64'),
    privateKey: privateKey.toString('base64'),
  };
}

function isSealedBuf(buf) {
  return Buffer.isBuffer(buf) && buf.length > 36 && buf.subarray(0, 6).equals(SEAL_MAGIC);
}

/**
 * Hybrid-encrypts `buf` using an ephemeral X25519 key + HKDF-SHA256 + AES-256-GCM
 * so the hosting server (which only holds BACKUP_PUBLIC_KEY) cannot decrypt it.
 */
function sealBuf(buf, recipientPubInput, aadStr = '') {
  const recipientPub = parsePublicKey(recipientPubInput);
  const eph = crypto.generateKeyPairSync('x25519');
  const ephPubDer = eph.publicKey.export({ type: 'spki', format: 'der' });
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: recipientPub });
  const aesKey = Buffer.from(crypto.hkdfSync('sha256', shared, ephPubDer, Buffer.from(`qlog-seal-v1:${aadStr}`, 'utf8'), 32));
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  if (aadStr) c.setAAD(Buffer.from(aadStr, 'utf8'));
  const data = Buffer.concat([c.update(buf), c.final()]);
  const hdr = Buffer.alloc(8);
  SEAL_MAGIC.copy(hdr, 0);
  hdr.writeUInt16BE(ephPubDer.length, 6);
  return Buffer.concat([hdr, ephPubDer, iv, c.getAuthTag(), data]);
}

function unsealBuf(buf, recipientPrivInput, aadStr = '') {
  if (!isSealedBuf(buf)) throw new Error('Backup is not sealed');
  const recipientPriv = parsePrivateKey(recipientPrivInput);
  const pubLen = buf.readUInt16BE(6);
  const pubEnd = 8 + pubLen;
  if (pubLen < 16 || buf.length < pubEnd + 28) throw new Error('Corrupted sealed backup');
  const ephPubDer = buf.subarray(8, pubEnd);
  const ephPub = crypto.createPublicKey({ key: ephPubDer, format: 'der', type: 'spki' });
  const shared = crypto.diffieHellman({ privateKey: recipientPriv, publicKey: ephPub });
  const aesKey = Buffer.from(crypto.hkdfSync('sha256', shared, ephPubDer, Buffer.from(`qlog-seal-v1:${aadStr}`, 'utf8'), 32));
  const iv = buf.subarray(pubEnd, pubEnd + 12);
  const tag = buf.subarray(pubEnd + 12, pubEnd + 28);
  const ciphertext = buf.subarray(pubEnd + 28);
  const d = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
  if (aadStr) d.setAAD(Buffer.from(aadStr, 'utf8'));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ciphertext), d.final()]);
}

function isPrivateIp(ip) {
  if (!net.isIP(ip)) return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  const norm = ip.toLowerCase();
  if (norm === '::' || norm === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(norm)) return true; // fc00::/7 unique-local
  if (/^fe[89ab][0-9a-f]:/.test(norm)) return true; // fe80::/10 link-local
  if (norm.startsWith('::ffff:')) {
    const rest = norm.slice(7);
    if (net.isIPv4(rest)) return isPrivateIp(rest);
    const m = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/); // hex form, e.g. ::ffff:7f00:1
    if (!m) return true;
    const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16);
    return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return false;
}

async function isSafeDiscordCdnUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '')); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (!DISCORD_CDN_HOSTS.has(host)) return false;
  if (u.port && u.port !== '443') return false;
  try {
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs.length) return false;
    return addrs.every((a) => !isPrivateIp(a.address));
  } catch {
    return false;
  }
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (!ba.length || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const enc = (s) => encBuf(Buffer.from(String(s ?? ''), 'utf8')).toString('base64');
const dec = (s) => {
  if (!s) return '';
  try { return decBuf(Buffer.from(s, 'base64')).toString('utf8'); } catch { return '[unreadable]'; }
};
const clip = (s, n) => {
  s = s == null ? '' : String(s);
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const csv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

function dirSize(dir) {
  let n = 0;
  if (!dir || !fs.existsSync(dir)) return 0;
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    n += f.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return n;
}

module.exports = {
  encBuf, decBuf, enc, dec,
  generateBackupKeypair, isSealedBuf, sealBuf, unsealBuf,
  isPrivateIp, isSafeDiscordCdnUrl, timingSafeEqualStr, dirSize,
  clip, sleep, csv,
};
