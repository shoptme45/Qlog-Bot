const fs = require('fs');
const path = require('path');
const { ChannelType, OverwriteType, PermissionFlagsBits, AttachmentBuilder } = require('discord.js');
const db = require('./db');
const config = require('./config');
const { isAllowedGuild, isValidSnowflake } = require('./access');
const { CATEGORIES, EVENTS, FORMATS } = require('./logger');
const { encBuf, decBuf, sealBuf, unsealBuf, isSealedBuf, isSafeDiscordCdnUrl, dirSize, sleep } = require('./util');

const BACKUP_ROOT = path.join('data', 'server-backups');
const MAX_SINGLE_FILE = 8 * 1024 * 1024;    // 8 MB per attachment/image
const MAX_BACKUP_MEDIA = 50 * 1024 * 1024;  // 50 MB total media budget per backup
const MAX_BASE64_IMAGE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MSGS_PER_CHANNEL = 50;
const BITFIELD_RE = /^\d{1,22}$/;
const activeGuildOps = new Set();

function toSafeBitfield(v) {
  const s = String(v ?? '0').trim();
  return BITFIELD_RE.test(s) ? BigInt(s) : 0n;
}

function decodeBase64Image(b64, maxBytes = MAX_BASE64_IMAGE_BYTES) {
  if (typeof b64 !== 'string' || !b64.trim()) return null;
  if (b64.length > Math.ceil(maxBytes * 1.4)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.length > 0 && buf.length <= maxBytes ? buf : null;
}

function isFileSealed(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const head = Buffer.alloc(6);
      const n = fs.readSync(fd, head, 0, 6, 0);
      return n === 6 && head.toString('ascii') === 'QLOGS1';
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

function decryptBackupBuffer(raw, guildId, privateKey = null) {
  if (isSealedBuf(raw)) {
    if (!privateKey) {
      const err = new Error('This backup is zero-knowledge sealed. Provide your offline private key to decrypt it.');
      err.code = 'SEALED_KEY_REQUIRED';
      throw err;
    }
    try {
      return unsealBuf(raw, privateKey, `guild:${guildId}`);
    } catch {
      const err = new Error('Invalid offline private key for this sealed backup.');
      err.code = 'SEALED_KEY_INVALID';
      throw err;
    }
  }
  try {
    return decBuf(raw, `guild:${guildId}`);
  } catch {
    return decBuf(raw);
  }
}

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
  if (!(await isSafeDiscordCdnUrl(url))) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'error' });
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
  if (activeGuildOps.has(guild.id)) {
    throw new Error('Another backup or restore operation is already running for this server');
  }
  activeGuildOps.add(guild.id);
  try {
    const dir = path.join(BACKUP_ROOT, guild.id);
    if (dirSize(dir) >= config.quotas.maxGuildBackupBytes) {
      pruneBackups(guild.id, 1);
      if (dirSize(dir) >= config.quotas.maxGuildBackupBytes) {
        throw new Error('Server backup storage quota exceeded. Delete old backups first.');
      }
    }
    fs.mkdirSync(dir, { recursive: true });
    const ts = Date.now();
    const stamp = new Date(ts).toISOString().replace(/[:.]/g, '-');
    const filePath = path.join(dir, `${type}-${stamp}.qbak`);
    const mediaDir = path.join(dir, `${type}-${stamp}_media`);

    const snap = await snapshotGuild(guild, { mediaDir, messagesPerChannel });
    const plainBuf = Buffer.from(JSON.stringify(snap, null, 2), 'utf8');
    const aad = `guild:${guild.id}`;
    const encData = config.backupPublicKey
      ? sealBuf(plainBuf, config.backupPublicKey, aad)
      : encBuf(plainBuf, aad);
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

    if (type === 'auto') {
      db.prepare('UPDATE guilds SET last_server_backup=? WHERE guild_id=?').run(ts, guild.id);
    }
    const cfg = getAutoConfig(guild.id);
    pruneBackups(guild.id, Math.max(cfg.keep, 1));

    const row = db.prepare('SELECT id, guild_id, type, label, created_at, created_by, role_count, category_count, channel_count, emoji_count, message_count, media_count, size_bytes, file_path FROM server_backups WHERE guild_id=? AND id=?').get(guild.id, id);
    return { ...row, file_path: undefined, sealed: isFileSealed(row.file_path) };
  } finally {
    activeGuildOps.delete(guild.id);
  }
}

function listServerBackups(guildId) {
  return db.prepare(
    'SELECT id, guild_id, type, label, created_at, created_by, role_count, category_count, channel_count, emoji_count, message_count, media_count, size_bytes, file_path FROM server_backups WHERE guild_id=? ORDER BY created_at DESC',
  ).all(guildId).map(({ file_path, ...r }) => ({ ...r, sealed: isFileSealed(file_path) }));
}

function readServerBackup(guildId, backupId, { privateKey = null } = {}) {
  const row = db.prepare('SELECT * FROM server_backups WHERE guild_id=? AND id=?').get(guildId, Number(backupId));
  if (!row || !fs.existsSync(row.file_path)) return null;
  const raw = fs.readFileSync(row.file_path);
  const plain = decryptBackupBuffer(raw, guildId, privateKey);
  const data = JSON.parse(plain.toString('utf8'));
  if (!isValidSnowflake(String(data?.server?.id || '')) || String(data.server.id) !== String(guildId)) return null;
  return { meta: row, data };
}

function deleteServerBackup(guildId, backupId) {
  const row = db.prepare('SELECT file_path, media_dir FROM server_backups WHERE guild_id=? AND id=?').get(guildId, Number(backupId));
  if (!row) return false;
  fs.rmSync(row.file_path, { force: true });
  if (row.media_dir) fs.rmSync(row.media_dir, { recursive: true, force: true });
  db.prepare('DELETE FROM server_backups WHERE guild_id=? AND id=?').run(guildId, Number(backupId));
  return true;
}

function sanitizeEmbed(e) {
  if (!e || typeof e !== 'object') return null;
  const out = {};
  if (typeof e.title === 'string') out.title = e.title.slice(0, 256);
  if (typeof e.description === 'string') out.description = e.description.slice(0, 4000);
  if (typeof e.color === 'number' && Number.isFinite(e.color)) out.color = e.color;
  if (Array.isArray(e.fields)) {
    out.fields = e.fields.slice(0, 25)
      .filter((f) => f && typeof f.name === 'string' && typeof f.value === 'string')
      .map((f) => ({ name: f.name.slice(0, 256), value: f.value.slice(0, 1024), inline: !!f.inline }));
  }
  return (out.title || out.description || out.fields?.length) ? out : null;
}

async function replayChannelMessages(ch, messages, mediaDir, stats, { allowRemoteUrls = false } = {}) {
  if (!messages?.length || !ch?.isTextBased?.()) return;
  let webhook = null;
  try {
    if (typeof ch.createWebhook === 'function') {
      webhook = await ch.createWebhook({ name: 'Qlog Restore', reason: 'Server backup message restore' }).catch(() => null);
    }
    for (const m of messages.slice(0, 200)) {
      if (!m || typeof m !== 'object') continue;
      const files = [];
      let totalBytes = 0;
      for (const a of (Array.isArray(m.attachments) ? m.attachments : []).slice(0, 10)) {
        if (!a || typeof a !== 'object') continue;
        let buf = null;
        if (a.file && mediaDir) {
          const p = path.join(mediaDir, path.basename(String(a.file)));
          if (fs.existsSync(p)) {
            try { buf = decBuf(fs.readFileSync(p)); } catch { buf = null; }
          }
        }
        if (!buf && allowRemoteUrls && a.url) {
          buf = await downloadBytes(a.url, MAX_SINGLE_FILE);
        }
        if (buf && files.length < 10 && totalBytes + buf.length <= 9.5 * 1024 * 1024) {
          files.push(new AttachmentBuilder(buf, { name: String(a.name || 'file').slice(0, 120) }));
          totalBytes += buf.length;
        }
      }

      const embeds = (Array.isArray(m.embeds) ? m.embeds : []).slice(0, 10).map(sanitizeEmbed).filter(Boolean);
      const allowedMentions = { parse: [] };
      const safeAvatar = allowRemoteUrls && m.authorAvatar && (await isSafeDiscordCdnUrl(m.authorAvatar)) ? m.authorAvatar : undefined;
      let sent = null;
      try {
        if (webhook) {
          sent = await webhook.send({
            username: String(m.authorName || 'User').slice(0, 80),
            avatarURL: safeAvatar,
            content: typeof m.content === 'string' ? m.content.slice(0, 2000) : undefined,
            embeds: embeds.length ? embeds : undefined,
            files: files.length ? files : undefined,
            allowedMentions,
          });
        } else {
          const tsSec = Math.floor((Number(m.createdTimestamp) || Date.now()) / 1000);
          const prefix = `**${String(m.authorName || 'User').slice(0, 80)}** · <t:${tsSec}:f>`;
          const rawBody = typeof m.content === 'string' && m.content ? `${prefix}\n${m.content}` : prefix;
          sent = await ch.send({
            content: rawBody.slice(0, 2000),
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

async function restoreSnapshot(guild, snap, { clearExisting = false, safetyBackup = true, restoreMessages = true, restoreEmojis = true, mediaDir = null, actorId = null, allowRemoteUrls = false } = {}) {
  if (!snap || typeof snap !== 'object' || !snap.server || typeof snap.server !== 'object') {
    throw new Error('Invalid backup snapshot');
  }
  if (!isValidSnowflake(String(snap.server.id || '')) || String(snap.server.id) !== String(guild.id)) {
    throw new Error('Access denied: snapshot server ID is missing or belongs to a different server');
  }

  let safetyBackupId = null;
  if (safetyBackup) {
    try {
      const sb = await createServerBackup(guild, { type: 'manual', label: 'Pre-restore safety backup', createdBy: actorId, messagesPerChannel: restoreMessages ? 25 : 0 });
      safetyBackupId = sb.id;
    } catch { /* proceed even if safety backup fails */ }
  }

  if (activeGuildOps.has(guild.id)) {
    throw new Error('Another backup or restore operation is already running for this server');
  }
  activeGuildOps.add(guild.id);
  try {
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
        name: String(snap.server.name || guild.name).slice(0, 100),
        verificationLevel: snap.server.verificationLevel,
        explicitContentFilter: snap.server.explicitContentFilter,
        defaultMessageNotifications: snap.server.defaultMessageNotifications,
        afkTimeout: snap.server.afkTimeout,
      };
      const iconBuf = decodeBase64Image(snap.server.iconData);
      const bannerBuf = decodeBase64Image(snap.server.bannerData);
      if (iconBuf) patch.icon = iconBuf;
      if (bannerBuf) patch.banner = bannerBuf;
      await guild.edit(patch);
      stats.settingsUpdated = true;
    } catch { stats.skipped++; }

    // 2. Restore & revert roles
    const roleByName = new Map();
    for (const r of guild.roles.cache.values()) roleByName.set(r.name, r);

    for (const r of (Array.isArray(snap.roles) ? snap.roles : []).slice(0, 250)) {
      if (!r || typeof r !== 'object') continue;
      if (r.isEveryone) {
        await guild.roles.everyone?.setPermissions(toSafeBitfield(r.permissions)).catch(() => { stats.skipped++; });
        continue;
      }
      if (r.managed || !r.name) continue;
      const roleName = String(r.name).slice(0, 100);
      const existing = roleByName.get(roleName);
      if (existing) {
        if (existing.editable) {
          try {
            await existing.edit({
              color: r.color,
              hoist: !!r.hoist,
              mentionable: !!r.mentionable,
              permissions: toSafeBitfield(r.permissions),
              reason: 'Server backup revert',
            });
            stats.rolesUpdated++;
          } catch { stats.skipped++; }
        }
        continue;
      }
      try {
        const created = await guild.roles.create({
          name: roleName,
          color: r.color,
          hoist: !!r.hoist,
          mentionable: !!r.mentionable,
          permissions: toSafeBitfield(r.permissions),
          reason: 'Server backup revert',
        });
        roleByName.set(created.name, created);
        stats.rolesCreated++;
      } catch { stats.skipped++; }
    }

    const mapOverwrites = (ows = []) => {
      const out = [];
      for (const ow of Array.isArray(ows) ? ows : []) {
        if (!ow || typeof ow !== 'object') continue;
        let targetId = null;
        if (ow.isEveryone) targetId = guild.id;
        else if (ow.type === OverwriteType.Role && ow.roleName) targetId = roleByName.get(String(ow.roleName))?.id || null;
        else if (ow.type === OverwriteType.Member && isValidSnowflake(String(ow.id || ''))) targetId = String(ow.id);
        if (!targetId) continue;
        out.push({ id: targetId, type: ow.type, allow: toSafeBitfield(ow.allow), deny: toSafeBitfield(ow.deny) });
      }
      return out;
    };

    // 3. Restore & revert categories
    const catByName = new Map();
    for (const c of guild.channels.cache.values()) {
      if (c.type === ChannelType.GuildCategory) catByName.set(c.name, c);
    }
    for (const cat of (Array.isArray(snap.categories) ? snap.categories : []).slice(0, 100)) {
      if (!cat || typeof cat !== 'object' || !cat.name) continue;
      const catName = String(cat.name).slice(0, 100);
      const existing = catByName.get(catName);
      if (existing) {
        await existing.permissionOverwrites?.set(mapOverwrites(cat.overwrites), 'Server backup revert').catch(() => { stats.skipped++; });
        continue;
      }
      try {
        const created = await guild.channels.create({
          name: catName,
          type: ChannelType.GuildCategory,
          position: Number(cat.position) || 0,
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
    for (const ch of (Array.isArray(snap.channels) ? snap.channels : []).slice(0, 500)) {
      if (!ch || typeof ch !== 'object' || !ch.name) continue;
      const chName = String(ch.name).slice(0, 100);
      const parentId = ch.parentName ? (catByName.get(String(ch.parentName))?.id || null) : null;
      const key = `${ch.type}:${chName}:${parentId || ''}`;
      const existing = existingMap.get(key);
      const overwrites = mapOverwrites(ch.overwrites);
      let targetChannel = existing || null;
      let wasCreated = false;

      if (existing) {
        try {
          const patch = {};
          if (ch.topic !== undefined && existing.topic !== ch.topic) patch.topic = ch.topic ? String(ch.topic).slice(0, 1024) : null;
          if (typeof existing.nsfw === 'boolean' && existing.nsfw !== !!ch.nsfw) patch.nsfw = !!ch.nsfw;
          if (typeof existing.rateLimitPerUser === 'number' && existing.rateLimitPerUser !== (ch.rateLimitPerUser ?? 0)) patch.rateLimitPerUser = Math.max(0, Math.min(21600, Number(ch.rateLimitPerUser) || 0));
          if (Object.keys(patch).length) await existing.edit(patch, 'Server backup revert');
          if (overwrites.length) await existing.permissionOverwrites?.set(overwrites, 'Server backup revert');
          chanIdByName.set(existing.name, existing.id);
          stats.channelsUpdated++;
        } catch { stats.skipped++; }
      } else {
        try {
          const opts = {
            name: chName,
            type: ch.type,
            parent: parentId || undefined,
            position: Number(ch.position) || 0,
            permissionOverwrites: overwrites,
            reason: 'Server backup revert',
          };
          if (ch.topic) opts.topic = String(ch.topic).slice(0, 1024);
          if (ch.nsfw) opts.nsfw = true;
          if (ch.rateLimitPerUser) opts.rateLimitPerUser = Math.max(0, Math.min(21600, Number(ch.rateLimitPerUser) || 0));
          if (ch.bitrate) opts.bitrate = Number(ch.bitrate);
          if (ch.userLimit) opts.userLimit = Number(ch.userLimit);
          targetChannel = await guild.channels.create(opts);
          chanIdByName.set(targetChannel.name, targetChannel.id);
          stats.channelsCreated++;
          wasCreated = true;
        } catch { stats.skipped++; }
      }

      if (restoreMessages && targetChannel && Array.isArray(ch.messages) && ch.messages.length) {
        let shouldReplay = wasCreated || clearExisting;
        if (!shouldReplay && targetChannel.messages?.fetch) {
          const curMsgs = await targetChannel.messages.fetch({ limit: 1 }).catch(() => null);
          if (curMsgs && curMsgs.size === 0) shouldReplay = true;
        }
        if (shouldReplay) {
          await replayChannelMessages(targetChannel, ch.messages, mediaDir, stats, { allowRemoteUrls });
        }
      }
    }

    // 5. Restore missing custom emojis (never fetch unvalidated external URLs during restore-json)
    if (restoreEmojis && guild.emojis?.create && Array.isArray(snap.emojis)) {
      const existingEmojis = new Set([...(guild.emojis.cache?.values?.() || [])].map((e) => e.name));
      for (const e of snap.emojis.slice(0, 250)) {
        if (!e || typeof e !== 'object' || !e.name) continue;
        const emojiName = String(e.name).replace(/[^\w]/g, '').slice(0, 32);
        if (!emojiName || existingEmojis.has(emojiName)) continue;
        let img = decodeBase64Image(e.data, 512 * 1024);
        if (!img && allowRemoteUrls && e.url) {
          img = await downloadBytes(e.url, 512 * 1024);
        }
        if (!img) continue;
        try {
          await guild.emojis.create({ attachment: img, name: emojiName, reason: 'Server backup revert' });
          existingEmojis.add(emojiName);
          stats.emojisCreated++;
        } catch { stats.skipped++; }
      }
    }

    // 6. Restore Qlog bot settings for this server (strict allowlists & caps)
    if (snap.botConfig && typeof snap.botConfig === 'object') {
      db.getGuild(guild.id);
      if (FORMATS.includes(snap.botConfig.format)) {
        db.prepare('UPDATE guilds SET format=? WHERE guild_id=?').run(snap.botConfig.format, guild.id);
      }
      if (Array.isArray(snap.botConfig.channels)) {
        db.prepare('DELETE FROM channels WHERE guild_id=?').run(guild.id);
        const ins = db.prepare('INSERT INTO channels(guild_id,category,channel_id,format,enabled) VALUES (?,?,?,?,?)');
        for (const c of snap.botConfig.channels) {
          if (!c || !CATEGORIES[c.category]) continue;
          if (c.format && !FORMATS.includes(c.format)) continue;
          const targetCh = (isValidSnowflake(String(c.channel_id || '')) && guild.channels.cache.has(c.channel_id))
            ? c.channel_id
            : (c.channelName ? chanIdByName.get(String(c.channelName)) : null);
          if (targetCh) ins.run(guild.id, c.category, targetCh, c.format ?? null, c.enabled ? 1 : 0);
        }
      }
      if (Array.isArray(snap.botConfig.ignores)) {
        db.prepare('DELETE FROM ignores WHERE guild_id=?').run(guild.id);
        const ins = db.prepare('INSERT OR IGNORE INTO ignores(guild_id,type,target_id) VALUES (?,?,?)');
        for (const ig of snap.botConfig.ignores.slice(0, 500)) {
          if (!ig || !['channel', 'user', 'role', 'content'].includes(ig.type)) continue;
          const targetId = String(ig.target_id || '').trim();
          if (!targetId || targetId.length > 100) continue;
          if (ig.type !== 'content' && !isValidSnowflake(targetId)) continue;
          ins.run(guild.id, ig.type, targetId);
        }
      }
      if (Array.isArray(snap.botConfig.automations)) {
        db.prepare('DELETE FROM automations WHERE guild_id=?').run(guild.id);
        const ins = db.prepare('INSERT INTO automations(guild_id,name,event,contains,action,arg) VALUES (?,?,?,?,?,?)');
        for (const a of snap.botConfig.automations.slice(0, config.limits.maxAutomations)) {
          if (!a || typeof a !== 'object') continue;
          const name = String(a.name || '').trim().slice(0, 60);
          if (!name) continue;
          if (a.event !== '*' && !EVENTS.includes(a.event)) continue;
          if (!['alert', 'flag', 'timeout'].includes(a.action)) continue;
          let arg = null;
          if (a.action === 'alert') {
            if (!isValidSnowflake(String(a.arg || '')) || !guild.channels.cache.has(a.arg)) continue;
            arg = a.arg;
          } else if (a.action === 'timeout') {
            arg = String(Math.min(40320, Math.max(1, Number(a.arg) || 10)));
          }
          ins.run(guild.id, name, a.event, a.contains ? String(a.contains).slice(0, 100) : null, a.action, arg);
        }
      }
      stats.botConfigRestored = true;
    }

    return stats;
  } finally {
    activeGuildOps.delete(guild.id);
  }
}

async function restoreServerBackup(guild, backupId, opts = {}) {
  const loaded = readServerBackup(guild.id, backupId, { privateKey: opts.privateKey || null });
  if (loaded) {
    return restoreSnapshot(guild, loaded.data, { ...opts, mediaDir: loaded.meta.media_dir || null, allowRemoteUrls: true });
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
  deleteServerBackup,
  restoreSnapshot,
  restoreServerBackup,
  runDueAutoBackups,
  startAutoBackups,
};
