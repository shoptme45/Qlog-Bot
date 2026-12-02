require('dotenv').config();

for (const k of ['DISCORD_TOKEN', 'ENCRYPTION_KEY']) {
  if (!process.env[k]) { console.error(`Missing ${k} in .env`); process.exit(1); }
}

const parseList = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const allowedGuildIds = parseList(process.env.GUILD_IDS || process.env.GUILD_ID);
const adminRoleIds = parseList(process.env.ADMIN_ROLE_ID || process.env.ADMIN_ROLE_IDS);

const H = 3600e3, D = 24 * H;

module.exports = {
  token: process.env.DISCORD_TOKEN,
  guildId: allowedGuildIds[0] || null,
  allowedGuildIds,
  adminRoleIds,
  clientId: process.env.CLIENT_ID || null,
  clientSecret: process.env.CLIENT_SECRET || null,
  baseUrl: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  port: Number(process.env.PORT || 3000),
  host: process.env.DASHBOARD_HOST || '127.0.0.1',
  maxAttachmentBytes: 10 * 1024 * 1024,
  limits: {
    messageRetention: 28 * D,
    searchDays: 365,
    maxAutomations: 50,
  },
};
