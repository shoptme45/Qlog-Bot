const fs = require('fs');
const path = require('path');
const { ChannelType, OverwriteType } = require('discord.js');
const db = require('./db');
const { isAllowedGuild } = require('./access');
const { encBuf, decBuf } = require('./util');

const BACKUP_ROOT = path.join('data', 'server-backups');

function getAutoConfig(guildId) {
  const row = db.getGuild(guildId);
  return {
    enabled: row.auto_backup_enabled !== 0,
    intervalHours: Math.max(1, Math.min(720, Number(row.auto_backup_hours) || 24)),
    keep: Math.max(1, Math.min(50, Number(row.auto_backup_keep) || 7)),
    lastAutoBackup: Number(row.last_server_backup || 0) || null,
  };
}

function setAutoConfig(guildId, { enabled, intervalHours, keep }) {
  const cur = getAutoConfig(guildId);
  const nextEnabled = enabled !== undefined ? (enabled ? 1 : 0) : (cur.enabled ? 1 : 0);
  const nextHours = intervalHours !== undefined ? Math.max(1, Math.min(720, Math.round(Number(intervalHours) || 24))) : cur.intervalHours;
  const nextKeep = keep !== undefined ? Math.max(1, Math.min(50, Math.round(Number(keep) || 7))) : cur.keep;
  db.prepare('UPDATE guilds SET auto_backup_enabled=?, auto_backup_hours=?, auto_backup_keep=? WHERE guild_id=?')
    .run(nextEnabled, nextHours, nextKeep, guildId);
  return getAutoConfig(guildId);
}

function snapshotGuild(guild) {
  const rolesById = new Map();
  const roles = [...guild.roles.cache.values()]
    .sort((a, b) => a.position - b.position)
    .map((r) => {
      rolesById.set(r.id, r);
      return {
        id: r.id,
        name: r.name,
        isEveryone: r.id === guild.id,
        managed: !!r.managed,
        color: r.color,
        hoist: !!r.hoist,
        mentionable: !!r.mentionable,
        position: r.position,
        permissions: r.permissions?.bitfield != null ? String(r.permissions.bitfield) : '0',
      };
    });

  const serializeOverwrites = (ch) => {
    const cache = ch.permissionOverwrites?.cache;
    if (!cache) return [];
    return [...cache.values()].map((ow) => ({
      id: ow.id,
      type: ow.type,
      roleName: ow.type === OverwriteType.Role ? (rolesById.get(ow.id)?.name ?? null) : null,
      isEveryone: ow.id === guild.id,
      allow: ow.allow?.bitfield != null ? String(ow.allow.bitfield) : '0',
      deny: ow.deny?.bitfield != null ? String(ow.deny.bitfield) : '0',
    }));
  };

  const allChannels = [...guild.channels.cache.values()].filter((c) => !c.isThread?.());
  const categories = allChannels
    .filter((c) => c.type === ChannelType.GuildCategory)
    .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
    .map((c) => ({
      id: c.id,
      name: c.name,
      position: c.rawPosition ?? 0,
      overwrites: serializeOverwrites(c),
    }));

  const catNameById = new Map(categories.map((c) => [c.id, c.name]));
  const channels = allChannels
    .filter((c) => c.type !== ChannelType.GuildCategory)
    .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
    .map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      parentId: c.parentId ?? null,
      parentName: c.parentId ? (catNameById.get(c.parentId) ?? null) : null,
      position: c.rawPosition ?? 0,
      topic: c.topic ?? null,
      nsfw: !!c.nsfw,
      rateLimitPerUser: c.rateLimitPerUser ?? 0,
      bitrate: c.bitrate ?? null,
      userLimit: c.userLimit ?? null,
      overwrites: serializeOverwrites(c),
    }));

  const emojis = guild.emojis?.cache
    ? [...guild.emojis.cache.values()].map((e) => ({ id: e.id, name: e.name, animated: !!e.animated, url: e.imageURL?.() ?? null }))
    : [];

  const gRow = db.getGuild(guild.id);
  const chanNameById = new Map(allChannels.map((c) => [c.id, c.name]));
  const botConfig = {
    format: gRow.format,
    adminRoleId: gRow.admin_role_id ?? null,
    channels: db.prepare('SELECT category, channel_id, format, enabled FROM channels WHERE guild_id=?').all(guild.id)
      .map((r) => ({ ...r, channelName: chanNameById.get(r.channel_id) ?? null })),
    ignores: db.prepare('SELECT type, target_id FROM ignores WHERE guild_id=?').all(guild.id),
    automations: db.prepare('SELECT name, event, contains, action, arg FROM automations WHERE guild_id=? ORDER BY id').all(guild.id),
  };

  return {
    version: 1,
    createdAt: new Date().toISOString(),
    server: {
      id: guild.id,
      name: guild.name,
      description: guild.description ?? null,
      verificationLevel: guild.verificationLevel ?? 0,
      explicitContentFilter: guild.explicitContentFilter ?? 0,
      defaultMessageNotifications: guild.defaultMessageNotifications ?? 0,
      afkTimeout: guild.afkTimeout ?? 300,
      afkChannelName: guild.afkChannelId ? (guild.channels.cache.get(guild.afkChannelId)?.name ?? null) : null,
      systemChannelName: guild.systemChannelId ? (guild.channels.cache.get(guild.systemChannelId)?.name ?? null) : null,
      preferredLocale: guild.preferredLocale ?? 'en-US',
      iconURL: guild.iconURL?.({ size: 512 }) ?? null,
      bannerURL: guild.bannerURL?.({ size: 1024 }) ?? null,
    },
    roles,
    categories,
    channels,
    emojis,
    botConfig,
  };
}

function pruneBackups(guildId, keep) {
  const rows = db.prepare('SELECT id, file_path FROM server_backups WHERE guild_id=? ORDER BY created_at DESC').all(guildId);
  for (const r of rows.slice(keep)) {
    fs.rmSync(r.file_path, { force: true });
    db.prepare('DELETE FROM server_backups WHERE guild_id=? AND id=?').run(guildId, r.id);
  }
}

async function createServerBackup(guild, { type = 'manual', label = null, createdBy = null } = {}) {
  const snap = snapshotGuild(guild);
  const dir = path.join(BACKUP_ROOT, guild.id);
  fs.mkdirSync(dir, { recursive: true });
  const ts = Date.now();
  const stamp = new Date(ts).toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(dir, `${type}-${stamp}.qbak`);
  const encData = encBuf(Buffer.from(JSON.stringify(snap, null, 2), 'utf8'));
  fs.writeFileSync(filePath, encData);

  const cleanLabel = label ? String(label).trim().slice(0, 80) : null;
  const roleCount = snap.roles.filter((r) => !r.isEveryone && !r.managed).length;
  const id = Number(db.prepare(
    'INSERT INTO server_backups(guild_id,type,label,created_at,created_by,role_count,category_count,channel_count,emoji_count,file_path,size_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  ).run(guild.id, type, cleanLabel, ts, createdBy, roleCount, snap.categories.length, snap.channels.length, snap.emojis.length, filePath, encData.length).lastInsertRowid);

  if (type === 'auto') {
    db.prepare('UPDATE guilds SET last_server_backup=? WHERE guild_id=?').run(ts, guild.id);
  }
  const cfg = getAutoConfig(guild.id);
  pruneBackups(guild.id, Math.max(cfg.keep, 1));

  return db.prepare('SELECT id, guild_id, type, label, created_at, created_by, role_count, category_count, channel_count, emoji_count, size_bytes FROM server_backups WHERE guild_id=? AND id=?').get(guild.id, id);
}

function listServerBackups(guildId) {
  return db.prepare(
    'SELECT id, guild_id, type, label, created_at, created_by, role_count, category_count, channel_count, emoji_count, size_bytes FROM server_backups WHERE guild_id=? ORDER BY created_at DESC',
  ).all(guildId);
}

function readServerBackup(guildId, backupId) {
  const row = db.prepare('SELECT * FROM server_backups WHERE guild_id=? AND id=?').get(guildId, Number(backupId));
  if (!row || !fs.existsSync(row.file_path)) return null;
  const json = decBuf(fs.readFileSync(row.file_path)).toString('utf8');
  return { meta: row, data: JSON.parse(json) };
}

function deleteServerBackup(guildId, backupId) {
  const row = db.prepare('SELECT file_path FROM server_backups WHERE guild_id=? AND id=?').get(guildId, Number(backupId));
  if (!row) return false;
  fs.rmSync(row.file_path, { force: true });
  db.prepare('DELETE FROM server_backups WHERE guild_id=? AND id=?').run(guildId, Number(backupId));
  return true;
}

async function restoreSnapshot(guild, snap, { clearExisting = false, safetyBackup = true, actorId = null } = {}) {
  if (!snap || typeof snap !== 'object' || !snap.server) throw new Error('Invalid backup snapshot');

  let safetyBackupId = null;
  if (safetyBackup) {
    try {
      const sb = await createServerBackup(guild, { type: 'manual', label: 'Pre-restore safety backup', createdBy: actorId });
      safetyBackupId = sb.id;
    } catch { /* proceed even if safety backup fails */ }
  }

  const stats = {
    safetyBackupId,
    rolesCreated: 0,
    rolesUpdated: 0,
    categoriesCreated: 0,
    channelsCreated: 0,
    channelsUpdated: 0,
    settingsUpdated: false,
    botConfigRestored: false,
    skipped: 0,
  };

  if (clearExisting) {
    for (const ch of [...guild.channels.cache.values()]) {
      await ch.delete('Server backup revert').catch(() => { stats.skipped++; });
    }
    for (const r of [...guild.roles.cache.values()]) {
      if (r.id === guild.id || r.managed || !r.editable) continue;
      await r.delete('Server backup revert').catch(() => { stats.skipped++; });
    }
  }

  // 1. Restore server settings
  try {
    await guild.edit({
      name: snap.server.name,
      verificationLevel: snap.server.verificationLevel,
      explicitContentFilter: snap.server.explicitContentFilter,
      defaultMessageNotifications: snap.server.defaultMessageNotifications,
      afkTimeout: snap.server.afkTimeout,
    });
    stats.settingsUpdated = true;
  } catch { stats.skipped++; }

  // 2. Restore & revert roles
  const roleByName = new Map();
  for (const r of guild.roles.cache.values()) roleByName.set(r.name, r);

  for (const r of snap.roles || []) {
    if (r.isEveryone) {
      await guild.roles.everyone?.setPermissions(BigInt(r.permissions || '0')).catch(() => { stats.skipped++; });
      continue;
    }
    if (r.managed) continue;
    const existing = roleByName.get(r.name);
    if (existing) {
      if (existing.editable) {
        try {
          await existing.edit({
            color: r.color,
            hoist: r.hoist,
            mentionable: r.mentionable,
            permissions: BigInt(r.permissions || '0'),
            reason: 'Server backup revert',
          });
          stats.rolesUpdated++;
        } catch { stats.skipped++; }
      }
      continue;
    }
    try {
      const created = await guild.roles.create({
        name: r.name,
        color: r.color,
        hoist: r.hoist,
        mentionable: r.mentionable,
        permissions: BigInt(r.permissions || '0'),
        reason: 'Server backup revert',
      });
      roleByName.set(created.name, created);
      stats.rolesCreated++;
    } catch { stats.skipped++; }
  }

  const mapOverwrites = (ows = []) => {
    const out = [];
    for (const ow of ows) {
      let targetId = null;
      if (ow.isEveryone) targetId = guild.id;
      else if (ow.type === OverwriteType.Role && ow.roleName) targetId = roleByName.get(ow.roleName)?.id || null;
      else if (ow.type === OverwriteType.Member) targetId = ow.id;
      if (!targetId) continue;
      out.push({ id: targetId, type: ow.type, allow: BigInt(ow.allow || '0'), deny: BigInt(ow.deny || '0') });
    }
    return out;
  };

  // 3. Restore & revert categories
  const catByName = new Map();
  for (const c of guild.channels.cache.values()) {
    if (c.type === ChannelType.GuildCategory) catByName.set(c.name, c);
  }
  for (const cat of snap.categories || []) {
    const existing = catByName.get(cat.name);
    if (existing) {
      await existing.permissionOverwrites?.set(mapOverwrites(cat.overwrites), 'Server backup revert').catch(() => { stats.skipped++; });
      continue;
    }
    try {
      const created = await guild.channels.create({
        name: cat.name,
        type: ChannelType.GuildCategory,
        position: cat.position,
        permissionOverwrites: mapOverwrites(cat.overwrites),
        reason: 'Server backup revert',
      });
      catByName.set(created.name, created);
      stats.categoriesCreated++;
    } catch { stats.skipped++; }
  }

  // 4. Restore & revert channels
  const existingMap = new Map();
  const chanIdByName = new Map();
  for (const c of guild.channels.cache.values()) {
    if (c.type === ChannelType.GuildCategory) continue;
    existingMap.set(`${c.type}:${c.name}:${c.parentId || ''}`, c);
    chanIdByName.set(c.name, c.id);
  }
  for (const ch of snap.channels || []) {
    const parentId = ch.parentName ? (catByName.get(ch.parentName)?.id || null) : null;
    const key = `${ch.type}:${ch.name}:${parentId || ''}`;
    const existing = existingMap.get(key);
    const overwrites = mapOverwrites(ch.overwrites);
    if (existing) {
      try {
        const patch = {};
        if (ch.topic !== undefined && existing.topic !== ch.topic) patch.topic = ch.topic;
        if (typeof existing.nsfw === 'boolean' && existing.nsfw !== !!ch.nsfw) patch.nsfw = !!ch.nsfw;
        if (typeof existing.rateLimitPerUser === 'number' && existing.rateLimitPerUser !== (ch.rateLimitPerUser ?? 0)) patch.rateLimitPerUser = ch.rateLimitPerUser ?? 0;
        if (Object.keys(patch).length) await existing.edit(patch, 'Server backup revert');
        if (overwrites.length) await existing.permissionOverwrites?.set(overwrites, 'Server backup revert');
        chanIdByName.set(existing.name, existing.id);
        stats.channelsUpdated++;
      } catch { stats.skipped++; }
      continue;
    }
    try {
      const opts = {
        name: ch.name,
        type: ch.type,
        parent: parentId || undefined,
        position: ch.position,
        permissionOverwrites: overwrites,
        reason: 'Server backup revert',
      };
      if (ch.topic) opts.topic = ch.topic;
      if (ch.nsfw) opts.nsfw = true;
      if (ch.rateLimitPerUser) opts.rateLimitPerUser = ch.rateLimitPerUser;
      if (ch.bitrate) opts.bitrate = ch.bitrate;
      if (ch.userLimit) opts.userLimit = ch.userLimit;
      const created = await guild.channels.create(opts);
      chanIdByName.set(created.name, created.id);
      stats.channelsCreated++;
    } catch { stats.skipped++; }
  }

  // 5. Restore Qlog bot settings for this server
  if (snap.botConfig) {
    db.getGuild(guild.id);
    if (snap.botConfig.format) {
      db.prepare('UPDATE guilds SET format=? WHERE guild_id=?').run(snap.botConfig.format, guild.id);
    }
    if (Array.isArray(snap.botConfig.channels)) {
      db.prepare('DELETE FROM channels WHERE guild_id=?').run(guild.id);
      const ins = db.prepare('INSERT INTO channels(guild_id,category,channel_id,format,enabled) VALUES (?,?,?,?,?)');
      for (const c of snap.botConfig.channels) {
        const targetCh = guild.channels.cache.has(c.channel_id) ? c.channel_id : (c.channelName ? chanIdByName.get(c.channelName) : null);
        if (targetCh) ins.run(guild.id, c.category, targetCh, c.format ?? null, c.enabled ? 1 : 0);
      }
    }
    if (Array.isArray(snap.botConfig.ignores)) {
      db.prepare('DELETE FROM ignores WHERE guild_id=?').run(guild.id);
      const ins = db.prepare('INSERT OR IGNORE INTO ignores(guild_id,type,target_id) VALUES (?,?,?)');
      for (const ig of snap.botConfig.ignores) ins.run(guild.id, ig.type, ig.target_id);
    }
    if (Array.isArray(snap.botConfig.automations)) {
      db.prepare('DELETE FROM automations WHERE guild_id=?').run(guild.id);
      const ins = db.prepare('INSERT INTO automations(guild_id,name,event,contains,action,arg) VALUES (?,?,?,?,?,?)');
      for (const a of snap.botConfig.automations) ins.run(guild.id, a.name, a.event, a.contains ?? null, a.action, a.arg ?? null);
    }
    stats.botConfigRestored = true;
  }

  return stats;
}

async function restoreServerBackup(guild, backupId, opts = {}) {
  const loaded = readServerBackup(guild.id, backupId);
  if (!loaded) throw new Error('Backup not found for this server');
  return restoreSnapshot(guild, loaded.data, opts);
}

async function runDueAutoBackups(client) {
  let ran = 0;
  for (const guild of client.guilds.cache.values()) {
    if (!isAllowedGuild(guild.id)) continue;
    const cfg = getAutoConfig(guild.id);
    if (!cfg.enabled) continue;
    const due = Date.now() - (cfg.lastAutoBackup || 0) >= cfg.intervalHours * 3600e3;
    if (!due) continue;
    try {
      await createServerBackup(guild, { type: 'auto', label: 'Scheduled auto backup' });
      ran++;
    } catch (e) {
      console.error(`auto server backup failed for ${guild.id}:`, e.message);
    }
  }
  return ran;
}

function startAutoBackups(client) {
  runDueAutoBackups(client).catch((e) => console.error('initial auto server backup failed:', e.message));
  return setInterval(() => {
    runDueAutoBackups(client).catch((e) => console.error('auto server backup failed:', e.message));
  }, 15 * 60 * 1000);
}

module.exports = {
  getAutoConfig,
  setAutoConfig,
  snapshotGuild,
  createServerBackup,
  listServerBackups,
  readServerBackup,
  deleteServerBackup,
  restoreSnapshot,
  restoreServerBackup,
  runDueAutoBackups,
  startAutoBackups,
};
