require('./config');
const crypto = require('crypto');
const key = crypto.createHash('sha256').update(process.env.ENCRYPTION_KEY).digest();

function encBuf(buf) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]);
}
function decBuf(buf, customSecret = null) {
  const k = customSecret ? crypto.createHash('sha256').update(String(customSecret)).digest() : key;
  const d = crypto.createDecipheriv('aes-256-gcm', k, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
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

module.exports = { encBuf, decBuf, enc, dec, clip, sleep, csv };
