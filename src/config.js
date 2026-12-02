require('dotenv').config();

for (const k of ['DISCORD_TOKEN', 'ENCRYPTION_KEY']) {
  if (!process.env[k]) { console.error(`Missing ${k} in .env`); process.exit(1); }
}
if (String(process.env.ENCRYPTION_KEY).length < 24) {
  console.warn('WARNING: ENCRYPTION_KEY is shorter than 24 characters. Use a long random string (32+ chars) for strong encryption.');
}

const parseList = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const parseTrustProxy = (v) => {
  if (v === undefined || v === '') return 1;
  if (v === 'true') return true;
  if (v === 'false') return false;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 1;
};
const allowedGuildIds = parseList(process.env.GUILD_IDS || process.env.GUILD_ID);
const adminRoleIds = parseList(process.env.ADMIN_ROLE_ID || process.env.ADMIN_ROLE_IDS);
const operatorUserIds = parseList(process.env.OPERATOR_USER_IDS || process.env.OPERATOR_USER_ID);
const allowedUserIds = parseList(process.env.ALLOWED_USER_IDS || process.env.ALLOWED_USER_ID);

const H = 3600e3, D = 24 * H;

module.exports = {
  token: process.env.DISCORD_TOKEN,
  guildId: allowedGuildIds[0] || null,
  allowedGuildIds,
  adminRoleIds,
  operatorUserIds,
  allowedUserIds,
  clientId: process.env.CLIENT_ID || null,
  clientSecret: process.env.CLIENT_SECRET || null,
  baseUrl: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  port: Number(process.env.PORT || 3000),
  host: process.env.DASHBOARD_HOST || '127.0.0.1',
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  backupPublicKey: (process.env.BACKUP_PUBLIC_KEY || '').trim() || null,
  maxAttachmentBytes: 10 * 1024 * 1024,
  limits: {
    messageRetention: 28 * D,
    searchDays: 365,
    maxAutomations: 50,
  },
  quotas: {
    maxGuildBackupBytes: Math.max(50 * 1024 * 1024, Number(process.env.MAX_GUILD_BACKUP_MB || 500) * 1024 * 1024),
    maxGuildAttachmentBytes: Math.max(50 * 1024 * 1024, Number(process.env.MAX_GUILD_ATTACHMENT_MB || 500) * 1024 * 1024),
  },
};
