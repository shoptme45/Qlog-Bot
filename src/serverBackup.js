const fs = require('fs');
const path = require('path');
const { ChannelType, OverwriteType, PermissionFlagsBits, AttachmentBuilder } = require('discord.js');
const db = require('./db');
const { isAllowedGuild } = require('./access');
const { encBuf, decBuf, sleep } = require('./util');
const GD = require('./gdriveBackup');

const BACKUP_ROOT = path.join('data', 'server-backups');
const MAX_SINGLE_FILE = 8 * 1024 * 1024;    // 8 MB per attachment/image
const MAX_BACKUP_MEDIA = 50 * 1024 * 1024;  // 50 MB total media budget per backup
const DEFAULT_MSGS_PER_CHANNEL = 50;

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

async function downloadBytes(url, maxBytes = MAX_SINGLE_FILE) {
  if (!url) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length') || 0);
    if (len && len > maxBytes) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length <= maxBytes ? buf : null;
  } catch { return null; }
}

async function fetchChannelMessages(ch, limit) {
  if (!limit || limit <= 0 || !ch.messages?.fetch) return [];
  const collected = [];
  let before;
  while (collected.length < limit) {
    const batchSize = Math.min(100, limit - collected.length);
    const batch = await ch.messages.fetch({ limit: batchSize, ...(before ? { before } : {}) }).catch(() => null);
    if (!batch || !batch.size) break;
    const arr = [...batch.values()];
    collected.push(...arr);
    before = arr[arr.length - 1].id;
    if (arr.length < batchSize) break;
  }
  return collected.sort((a, b) => (a.createdTimestamp || 0) - (b.createdTimestamp || 0));
}

function dirSize(dir) {
  let n = 0;
  if (!dir || !fs.existsSync(dir)) return 0;
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    n += f.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return n;
}

async function snapshotGuild(guild, { mediaDir = null, messagesPerChannel = DEFAULT_MSGS_PER_CHANNEL, maxMediaBytes = MAX_BACKUP_MEDIA } = {}) {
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
  const rawChannels = allChannels
    .filter((c) => c.type !== ChannelType.GuildCategory)
    .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0));

  const me = guild.members?.me;
  let totalMessages = 0;
  let totalMedia = 0;
  let mediaBytesUsed = 0;
  let mediaIndex = 0;
  const msgCap = Math.max(0, Math.min(200, Math.round(Number(messagesPerChannel) || 0)));

  const channels = [];
  for (const c of rawChannels) {
    const entry = {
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
      messages: [],
    };

    const canRead = msgCap > 0 && c.isTextBased?.() && (!me || (
      c.permissionsFor?.(me)?.has(PermissionFlagsBits.ViewChannel) &&
      c.permissionsFor?.(me)?.has(PermissionFlagsBits.ReadMessageHistory)
    ));

    if (canRead) {
      const fetched = await fetchChannelMessages(c, msgCap);
      for (const m of fetched) {
        const atts = [];
        for (const a of m.attachments?.values?.() || []) {
          const item = { name: a.name || 'file', size: a.size || 0, contentType: a.contentType || null, url: a.url || null, file: null };
          if (mediaDir && a.url && (a.size || 0) <= MAX_SINGLE_FILE && mediaBytesUsed + (a.size || 0) <= maxMediaBytes) {
            const buf = await downloadBytes(a.url, MAX_SINGLE_FILE);
            if (buf && mediaBytesUsed + buf.length <= maxMediaBytes) {
              fs.mkdirSync(mediaDir, { recursive: true });
              const safeName = `${mediaIndex++}_${item.name.replace(/[^\w.\-]/g, '_')}.enc`;
              fs.writeFileSync(path.join(mediaDir, safeName), encBuf(buf));
              item.file = safeName;
              item.size = buf.length;
              mediaBytesUsed += buf.length;
              totalMedia++;
            }
          }
          atts.push(item);
        }

        const embeds = (m.embeds || []).slice(0, 10).map((e) => (typeof e.toJSON === 'function' ? e.toJSON() : e));
        if (!m.content && !atts.length && !embeds.length) continue;

        entry.messages.push({
          id: m.id,
          authorId: m.author?.id ?? null,
          authorName: m.member?.displayName || m.author?.globalName || m.author?.username || 'Unknown',
          authorAvatar: m.author?.displayAvatarURL?.({ size: 128 }) ?? null,
          bot: !!m.author?.bot,
          content: m.content || '',
          embeds,
          attachments: atts,
          pinned: !!m.pinned,
          createdTimestamp: m.createdTimestamp || Date.now(),
        });
        totalMessages++;
      }
    }
    channels.push(entry);
  }

  // Server icon, banner, and splash image bytes
  const iconURL = guild.iconURL?.({ size: 512, extension: 'png' }) ?? guild.iconURL?.({ size: 512 }) ?? null;
  const bannerURL = guild.bannerURL?.({ size: 1024, extension: 'png' }) ?? guild.bannerURL?.({ size: 1024 }) ?? null;
  const splashURL = guild.splashURL?.({ size: 1024, extension: 'png' }) ?? null;
  const [iconBuf, bannerBuf, splashBuf] = await Promise.all([
    downloadBytes(iconURL, 4 * 1024 * 1024),
    downloadBytes(bannerURL, 6 * 1024 * 1024),
    downloadBytes(splashURL, 6 * 1024 * 1024),
  ]);

  // Custom emojis (with real image data)
  const emojis = [];
  if (guild.emojis?.cache) {
    for (const e of guild.emojis.cache.values()) {
      const url = e.imageURL?.() ?? null;
      const buf = await downloadBytes(url, 512 * 1024);
      emojis.push({
        id: e.id,
        name: e.name,
        animated: !!e.animated,
        url,
        data: buf ? buf.toString('base64') : null,
      });
    }
  }

  // Custom stickers (with image URLs)
  const stickers = guild.stickers?.cache
    ? [...guild.stickers.cache.values()].map((s) => ({
      id: s.id, name: s.name, description: s.description ?? null, tags: s.tags ?? null, url: s.url ?? null,
    }))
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
    version: 2,
    createdAt: new Date().toISOString(),
    stats: { messages: totalMessages, media: totalMedia },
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
      iconURL,
      iconData: iconBuf ? iconBuf.toString('base64') : null,
      bannerURL,
      bannerData: bannerBuf ? bannerBuf.toString('base64') : null,
      splashURL,
      splashData: splashBuf ? splashBuf.toString('base64') : null,
    },
    roles,
    categories,
    channels,
    emojis,
    stickers,
    botConfig,
  };
}

function pruneBackups(guildId, keep) {
  const rows = db.prepare('SELECT id, file_path, media_dir FROM server_backups WHERE guild_id=? ORDER BY created_at DESC').all(guildId);
  for (const r of rows.slice(keep)) {
    fs.rmSync(r.file_path, { force: true });
    if (r.media_dir) fs.rmSync(r.media_dir, { recursive: true, force: true });
    db.prepare('DELETE FROM server_backups WHERE guild_id=? AND id=?').run(guildId, r.id);
  }
}

async function createServerBackup(guild, { type = 'manual', label = null, createdBy = null, messagesPerChannel = DEFAULT_MSGS_PER_CHANNEL } = {}) {
  const dir = path.join(BACKUP_ROOT, guild.id);
  fs.mkdirSync(dir, { recursive: true });
  const ts = Date.now();
  const stamp = new Date(ts).toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(dir, `${type}-${stamp}.qbak`);
  const mediaDir = path.join(dir, `${type}-${stamp}_media`);

  const snap = await snapshotGuild(guild, { mediaDir, messagesPerChannel });
  const encData = encBuf(Buffer.from(JSON.stringify(snap, null, 2), 'utf8'));
  fs.writeFileSync(filePath, encData);

  const hasMedia = fs.existsSync(mediaDir) && fs.readdirSync(mediaDir).length > 0;
  const totalSize = encData.length + (hasMedia ? dirSize(mediaDir) : 0);
  const cleanLabel = label ? String(label).trim().slice(0, 80) : null;
  const roleCount = snap.roles.filter((r) => !r.isEveryone && !r.managed).length;
  const msgCount = snap.stats?.messages || 0;
  const mediaCount = snap.stats?.media || 0;

  const id = Number(db.prepare(
    'INSERT INTO server_backups(guild_id,type,label,created_at,created_by,role_count,category_count,channel_count,emoji_count,message_count,media_count,media_dir,file_path,size_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(guild.id, type, cleanLabel, ts, createdBy, roleCount, snap.categories.length, snap.channels.length, snap.emojis.length, msgCount, mediaCount, hasMedia ? mediaDir : null, filePath, totalSize).lastInsertRowid);

  if (GD.isConfigured()) {
    try {
      const gd = await GD.uploadBackupToGDrive(guild.id, id, filePath, hasMedia ? mediaDir : null);
      if (gd) db.prepare('UPDATE server_backups SET gdrive_file_id=?, gdrive_synced_at=? WHERE guild_id=? AND id=?').run(gd.fileId, gd.syncedAt, guild.id, id);
    } catch (e) {
      console.error(`Google Drive backup sync failed for #${id}:`, e.message);
    }
  }

  if (type === 'auto') {
    db.prepare('UPDATE guilds SET last_server_backup=? WHERE guild_id=?').run(ts, guild.id);
  }
  const cfg = getAutoConfig(guild.id);
  pruneBackups(guild.id, Math.max(cfg.keep, 1));

  return db.prepare('SELECT id, guild_id, type, label, created_at, created_by, role_count, category_count, channel_count, emoji_count, message_count, media_count, size_bytes, gdrive_file_id, gdrive_synced_at FROM server_backups WHERE guild_id=? AND id=?').get(guild.id, id);
}

function listServerBackups(guildId) {
  return db.prepare(
    'SELECT id, guild_id, type, label, created_at, created_by, role_count, category_count, channel_count, emoji_count, message_count, media_count, size_bytes, gdrive_file_id, gdrive_synced_at FROM server_backups WHERE guild_id=? ORDER BY created_at DESC',
  ).all(guildId);
}

function readServerBackup(guildId, backupId) {
  const row = db.prepare('SELECT * FROM server_backups WHERE guild_id=? AND id=?').get(guildId, Number(backupId));
  if (!row || !fs.existsSync(row.file_path)) return null;
  const data = JSON.parse(decBuf(fs.readFileSync(row.file_path)).toString('utf8'));
  if (data?.server?.id && String(data.server.id) !== String(guildId)) return null;
  return { meta: row, data };
}

async function syncBackupToGDrive(guildId, backupId) {
  if (!GD.isConfigured()) throw new Error('Google Drive backup is not configured in .env');
  const row = db.prepare('SELECT * FROM server_backups WHERE guild_id=? AND id=?').get(guildId, Number(backupId));
  if (!row) throw new Error('Backup not found for this server');
  const gd = await GD.uploadBackupToGDrive(guildId, row.id, row.file_path, row.media_dir);
  db.prepare('UPDATE server_backups SET gdrive_file_id=?, gdrive_synced_at=? WHERE guild_id=? AND id=?').run(gd.fileId, gd.syncedAt, guildId, row.id);
  return gd;
}

function deleteServerBackup(guildId, backupId) {
  const row = db.prepare('SELECT file_path, media_dir, gdrive_file_id FROM server_backups WHERE guild_id=? AND id=?').get(guildId, Number(backupId));
  if (!row) return false;
  fs.rmSync(row.file_path, { force: true });
  if (row.media_dir) fs.rmSync(row.media_dir, { recursive: true, force: true });
  if (row.gdrive_file_id && GD.isConfigured()) {
    GD.deleteFile(guildId, row.gdrive_file_id).catch(() => {});
  }
  db.prepare('DELETE FROM server_backups WHERE guild_id=? AND id=?').run(guildId, Number(backupId));
  return true;
}

async function replayChannelMessages(ch, messages, mediaDir, stats) {
  if (!messages?.length || !ch?.isTextBased?.()) return;
  let webhook = null;
  try {
    if (typeof ch.createWebhook === 'function') {
      webhook = await ch.createWebhook({ name: 'Qlog Restore', reason: 'Server backup message restore' }).catch(() => null);
    }
    for (const m of messages) {
      const files = [];
      let totalBytes = 0;
      for (const a of m.attachments || []) {
        let buf = null;
        if (a.file && mediaDir) {
          const p = path.join(mediaDir, path.basename(a.file));
          if (fs.existsSync(p)) {
            try { buf = decBuf(fs.readFileSync(p)); } catch { buf = null; }
          }
        }
        if (!buf && a.url) {
          buf = await downloadBytes(a.url, MAX_SINGLE_FILE);
        }
        if (buf && files.length < 10 && totalBytes + buf.length <= 9.5 * 1024 * 1024) {
          files.push(new AttachmentBuilder(buf, { name: a.name || 'file' }));
          totalBytes += buf.length;
        }
      }

      const embeds = (m.embeds || []).slice(0, 10);
      const allowedMentions = { parse: [] };
      let sent = null;
      try {
        if (webhook) {
          sent = await webhook.send({
            username: String(m.authorName || 'User').slice(0, 80),
            avatarURL: m.authorAvatar || undefined,
            content: m.content || undefined,
            embeds: embeds.length ? embeds : undefined,
            files: files.length ? files : undefined,
            allowedMentions,
          });
        } else {
          const tsSec = Math.floor((m.createdTimestamp || Date.now()) / 1000);
          const prefix = `**${m.authorName || 'User'}** · <t:${tsSec}:f>`;
          const body = m.content ? `${prefix}\n${m.content}` : prefix;
          sent = await ch.send({
            content: body.slice(0, 2000),
            embeds: embeds.length ? embeds : undefined,
            files: files.length ? files : undefined,
            allowedMentions,
          });
        }
        stats.messagesRestored++;
        stats.mediaRestored += files.length;
        if (m.pinned && sent?.pin) await sent.pin().catch(() => {});
        await sleep(350);
      } catch {
        stats.skipped++;
      }
    }
  } finally {
    if (webhook?.delete) await webhook.delete('Finished backup restore').catch(() => {});
  }
}

async function restoreSnapshot(guild, snap, { clearExisting = false, safetyBackup = true, restoreMessages = true, restoreEmojis = true, mediaDir = null, actorId = null } = {}) {
  if (!snap || typeof snap !== 'object' || !snap.server) throw new Error('Invalid backup snapshot');
  if (snap.server.id && String(snap.server.id) !== String(guild.id)) {
    throw new Error('Access denied: this backup belongs to a different server');
  }

  let safetyBackupId = null;
  if (safetyBackup) {
    try {
      const sb = await createServerBackup(guild, { type: 'manual', label: 'Pre-restore safety backup', createdBy: actorId, messagesPerChannel: restoreMessages ? 25 : 0 });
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
    emojisCreated: 0,
    messagesRestored: 0,
    mediaRestored: 0,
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

  // 1. Restore server settings + icon + banner
  try {
    const patch = {
      name: snap.server.name,
      verificationLevel: snap.server.verificationLevel,
      explicitContentFilter: snap.server.explicitContentFilter,
      defaultMessageNotifications: snap.server.defaultMessageNotifications,
      afkTimeout: snap.server.afkTimeout,
    };
    if (snap.server.iconData) patch.icon = Buffer.from(snap.server.iconData, 'base64');
    if (snap.server.bannerData) patch.banner = Buffer.from(snap.server.bannerData, 'base64');
    await guild.edit(patch);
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

  // 4. Restore & revert channels + replay text & images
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
    let targetChannel = existing || null;
    let wasCreated = false;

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
    } else {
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
        targetChannel = await guild.channels.create(opts);
        chanIdByName.set(targetChannel.name, targetChannel.id);
        stats.channelsCreated++;
        wasCreated = true;
      } catch { stats.skipped++; }
    }

    // Replay saved text messages & images when channel was recreated OR in exact revert mode (or if empty)
    if (restoreMessages && targetChannel && ch.messages?.length) {
      let shouldReplay = wasCreated || clearExisting;
      if (!shouldReplay && targetChannel.messages?.fetch) {
        const curMsgs = await targetChannel.messages.fetch({ limit: 1 }).catch(() => null);
        if (curMsgs && curMsgs.size === 0) shouldReplay = true;
      }
      if (shouldReplay) {
        await replayChannelMessages(targetChannel, ch.messages, mediaDir, stats);
      }
    }
  }

  // 5. Restore missing custom emojis
  if (restoreEmojis && guild.emojis?.create && Array.isArray(snap.emojis)) {
    const existingEmojis = new Set([...(guild.emojis.cache?.values?.() || [])].map((e) => e.name));
    for (const e of snap.emojis) {
      if (!e.name || existingEmojis.has(e.name)) continue;
      const img = e.data ? Buffer.from(e.data, 'base64') : e.url;
      if (!img) continue;
      try {
        await guild.emojis.create({ attachment: img, name: e.name, reason: 'Server backup revert' });
        existingEmojis.add(e.name);
        stats.emojisCreated++;
      } catch { stats.skipped++; }
    }
  }

  // 6. Restore Qlog bot settings for this server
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
  if (loaded) return restoreSnapshot(guild, loaded.data, { ...opts, mediaDir: loaded.meta.media_dir || null });
  const row = db.prepare('SELECT gdrive_file_id FROM server_backups WHERE guild_id=? AND id=?').get(guild.id, Number(backupId));
  if (row?.gdrive_file_id && GD.isConfigured()) {
    const snap = await GD.downloadBackupFromGDrive(guild.id, row.gdrive_file_id);
    return restoreSnapshot(guild, snap, { ...opts, mediaDir: null });
  }
  throw new Error('Backup not found for this server');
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
      await createServerBackup(guild, { type: 'auto', label: 'Scheduled auto backup', messagesPerChannel: DEFAULT_MSGS_PER_CHANNEL });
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
  syncBackupToGDrive,
  deleteServerBackup,
  restoreSnapshot,
  restoreServerBackup,
  runDueAutoBackups,
  startAutoBackups,
};
