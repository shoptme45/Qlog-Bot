const { AuditLogEvent } = require('discord.js');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { isAllowedGuild } = require('./access');
const { log } = require('./logger');

const BACKUP_DIR = path.join('data', 'backups');

const heartbeat = () => db.setMeta('last_seen', Date.now());

// After downtime: replay the audit log so bans/kicks/role+channel changes made while offline still get logged.
const WANTED = {
  [AuditLogEvent.MemberBanAdd]: ['moderation', 'ban', 'Ban', 'user'],
  [AuditLogEvent.MemberBanRemove]: ['moderation', 'unban', 'Unban', 'user'],
  [AuditLogEvent.MemberKick]: ['moderation', 'kick', 'Kick', 'user'],
  [AuditLogEvent.RoleCreate]: ['roles', 'role_create', 'Role Created', 'role'],
  [AuditLogEvent.RoleDelete]: ['roles', 'role_delete', 'Role Deleted', 'role'],
  [AuditLogEvent.ChannelCreate]: ['channels', 'channel_create', 'Channel Created', 'channel'],
  [AuditLogEvent.ChannelDelete]: ['channels', 'channel_delete', 'Channel Deleted', 'channel'],
};

function formatTarget(kind, id) {
  if (!id) return 'Unknown';
  if (kind === 'role') return `<@&${id}>`;
  if (kind === 'channel') return `<#${id}>`;
  return `<@${id}>`;
}

async function catchUpGuild(guild, last) {
  if (!guild || !guild.members.me?.permissions.has('ViewAuditLog')) return 0;
  let n = 0;
  try {
    const res = await guild.fetchAuditLogs({ limit: 100 });
    const entries = [...res.entries.values()].filter((e) => WANTED[e.action] && e.createdTimestamp > last).sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    for (const e of entries) {
      const [category, event, title, kind] = WANTED[e.action];
      const dupe = db.prepare('SELECT 1 FROM logs WHERE guild_id=? AND event=? AND ts>=? AND (user_id=? OR user_id IS NULL)').get(guild.id, event, e.createdTimestamp - 30000, e.targetId ?? null);
      if (dupe) continue;
      await log(guild, {
        category, event, title: `${title} (while offline)`, userId: kind === 'user' ? e.targetId : null, channelId: kind === 'channel' ? e.targetId : null, actorId: e.executorId,
        fields: [{ name: 'Target', value: formatTarget(kind, e.targetId), inline: true }, { name: 'By', value: e.executorId ? `<@${e.executorId}>` : 'Unknown', inline: true },
          { name: 'When', value: `<t:${Math.floor(e.createdTimestamp / 1000)}:R>`, inline: true }, ...(e.reason ? [{ name: 'Reason', value: e.reason }] : [])],
      });
      n++;
    }
  } catch (e) { console.error(`catch-up failed for ${guild.id}:`, e.message); }
  return n;
}

async function catchUp(client) {
  const last = Number(db.getMeta('last_seen') || 0);
  if (!last || Date.now() - last < 120e3) return 0;
  let total = 0;
  for (const guild of client.guilds.cache.values()) {
    if (!isAllowedGuild(guild.id)) continue;
    total += await catchUpGuild(guild, last);
  }
  if (total) console.log(`Caught up ${total} action(s) from while the bot was offline`);
  return total;
}

async function backupNow() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const name = `qlog-${new Date().toISOString().replace(/[:.]/g, '-')}.db`;
  await db.backup(path.join(BACKUP_DIR, name));
  const all = fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.db')).sort();
  for (const f of all.slice(0, Math.max(0, all.length - 7))) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
  db.setMeta('last_backup', Date.now());
  return name;
}
const listBackups = () => fs.existsSync(BACKUP_DIR)
  ? fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.db')).sort().reverse().map((f) => ({ name: f, size: fs.statSync(path.join(BACKUP_DIR, f)).size })) : [];

function start(client) {
  catchUp(client).finally(() => {
    heartbeat();
    setInterval(heartbeat, 60e3);
  });
  const maybeBackup = () => { if (Date.now() - Number(db.getMeta('last_backup') || 0) > 24 * 3600e3) backupNow().catch((e) => console.error('backup failed:', e.message)); };
  maybeBackup();
  setInterval(maybeBackup, 6 * 3600e3);
  const bye = () => { heartbeat(); process.exit(0); };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

module.exports = { start, catchUp, backupNow, listBackups, BACKUP_DIR };
