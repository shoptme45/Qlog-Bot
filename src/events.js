const { Events, AuditLogEvent, AttachmentBuilder } = require('discord.js');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const config = require('./config');
const { isAllowedGuild } = require('./access');
const { log, isIgnored } = require('./logger');
const { enc, dec, encBuf, decBuf, isSafeDiscordCdnUrl, dirSize, sleep } = require('./util');
const voice = require('./voice');

const ATT_DIR = path.join('data', 'attachments');
const MAX_MAP_SIZE = 5000;
const voiceJoins = new Map();
const voiceAuditSeen = new Map(); // `${guildId}:${type}:${entryId}` -> last count
const msgDeleteAuditSeen = new Map(); // `${guildId}:${entryId}` -> last count
const inviteCache = new Map();
const U = (id) => (id ? `<@${id}>` : 'Unknown');
const T = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;

function nameOf(guild, id) {
  return id ? `<@${id}>` : 'Unknown';
}

function chanOf(guild, id) {
  return id ? `<#${id}>` : 'Unknown';
}

function setBounded(map, key, val) {
  if (map.size >= MAX_MAP_SIZE && !map.has(key)) {
    map.delete(map.keys().next().value);
  }
  map.set(key, val);
}

async function auditVoice(guild, type, channelId = null) {
  if (!guild.members.me?.permissions.has('ViewAuditLog')) return null;
  try {
    const res = await guild.fetchAuditLogs({ type, limit: 6 });
    const now = Date.now();
    for (const e of res.entries.values()) {
      if (channelId && e.extra?.channel?.id && e.extra.channel.id !== channelId) continue;
      const key = `${guild.id}:${type}:${e.id}`;
      const count = Number(e.extra?.count ?? 1);
      const prev = voiceAuditSeen.get(key);
      const isFresh = now - e.createdTimestamp < 12000;
      const countGrew = prev !== undefined && count > prev;
      if ((prev === undefined && isFresh) || countGrew) {
        setBounded(voiceAuditSeen, key, count);
        return e;
      }
      if (prev === undefined) setBounded(voiceAuditSeen, key, count);
    }
    return null;
  } catch { return null; }
}

async function auditMessageDelete(guild, authorId, channelId) {
  if (!guild.members.me?.permissions.has('ViewAuditLog')) return null;
  try {
    const res = await guild.fetchAuditLogs({ type: AuditLogEvent.MessageDelete, limit: 6 });
    const now = Date.now();
    for (const e of res.entries.values()) {
      if (authorId && e.targetId !== authorId) continue;
      if (channelId && e.extra?.channel?.id && e.extra.channel.id !== channelId) continue;
      const key = `${guild.id}:${e.id}`;
      const count = Number(e.extra?.count ?? 1);
      const prev = msgDeleteAuditSeen.get(key);
      const isFresh = now - e.createdTimestamp < 8000;
      const countGrew = prev !== undefined && count > prev;
      setBounded(msgDeleteAuditSeen, key, count);
      if ((prev === undefined && isFresh) || countGrew) return e;
    }
    return null;
  } catch { return null; }
}

// ---------- helpers ----------
async function audit(guild, type, targetId, windowMs = 10000) {
  if (!guild.members.me?.permissions.has('ViewAuditLog')) return null;
  try {
    const res = await guild.fetchAuditLogs({ type, limit: 8 });
    return res.entries.find((e) => (!targetId || e.targetId === targetId) && Date.now() - e.createdTimestamp < windowMs) || null;
  } catch { return null; }
}

async function saveAttachments(msg) {
  const out = [];
  let i = 0;
  const guildRoot = path.join(ATT_DIR, msg.guildId);
  let usedBytes = dirSize(guildRoot);
  for (const a of msg.attachments.values()) {
    const entry = { name: a.name, size: a.size, type: a.contentType, path: null };
    if (a.size <= config.maxAttachmentBytes && usedBytes + a.size <= config.quotas.maxGuildAttachmentBytes && (await isSafeDiscordCdnUrl(a.url))) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        const r = await fetch(a.url, { signal: ctrl.signal, redirect: 'error' });
        clearTimeout(timer);
        if (r.ok) {
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length <= config.maxAttachmentBytes && usedBytes + buf.length <= config.quotas.maxGuildAttachmentBytes) {
            const dir = path.join(guildRoot, msg.id);
            await fs.promises.mkdir(dir, { recursive: true });
            const p = path.join(dir, `${i}_${a.name.replace(/[^\w.\-]/g, '_')}`);
            await fs.promises.writeFile(p, encBuf(buf));
            entry.path = p;
            usedBytes += buf.length;
          }
        }
      } catch { /* keep metadata only */ }
    }
    out.push(entry);
    i++;
  }
  return out;
}

async function storeMessage(m) {
  const atts = await saveAttachments(m);
  db.prepare('INSERT OR REPLACE INTO messages(id,guild_id,channel_id,author_id,content,attachments,stickers,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(m.id, m.guildId, m.channelId, m.author.id, enc(m.content || ''), enc(JSON.stringify(atts)),
      JSON.stringify([...m.stickers.values()].map((s) => s.name)), m.createdTimestamp);
}

function filesFor(row) {
  const files = [];
  let total = 0;
  for (const a of JSON.parse(dec(row.attachments) || '[]')) {
    if (!a.path || !fs.existsSync(a.path)) continue;
    if (files.length >= 10 || total + a.size > 9.5 * 1024 * 1024) break;
    total += a.size;
    files.push(new AttachmentBuilder(decBuf(fs.readFileSync(a.path)), { name: a.name }));
  }
  return files;
}

function markDeleted(id) {
  db.prepare('UPDATE messages SET deleted=1 WHERE id=?').run(id); // files stay until retention purge so the dashboard can recover them
}

function forgetMessage(guildId, id) {
  if (guildId) fs.rmSync(path.join(ATT_DIR, guildId, id), { recursive: true, force: true });
  fs.rmSync(path.join(ATT_DIR, id), { recursive: true, force: true });
  db.prepare('DELETE FROM messages WHERE id=?').run(id);
  db.prepare('DELETE FROM edits WHERE message_id=?').run(id);
}

async function refreshInvites(guild) {
  try {
    const inv = await guild.invites.fetch();
    inviteCache.set(guild.id, new Map(inv.map((i) => [i.code, { uses: i.uses, inviter: i.inviter?.id }])));
    return inv;
  } catch { return null; }
}

const modFields = (userId, e, reason) => [
  { name: 'User', value: U(userId), inline: true },
  { name: 'Moderator', value: e?.executorId ? U(e.executorId) : 'Unknown', inline: true },
  { name: 'Reason', value: reason || e?.reason || 'No reason given' },
];

function diffList(pairs) {
  return pairs.filter(([, a, b]) => a !== b).map(([k, a, b]) => `**${k}:** ${a ?? '—'} → ${b ?? '—'}`);
}

// ---------- purge (retention, across all servers) ----------
function purge() {
  const cutoff = Date.now() - config.limits.messageRetention;
  for (const { id, guild_id: gid } of db.prepare('SELECT id, guild_id FROM messages WHERE created_at < ?').all(cutoff)) {
    if (gid) fs.rmSync(path.join(ATT_DIR, gid, id), { recursive: true, force: true });
    fs.rmSync(path.join(ATT_DIR, id), { recursive: true, force: true });
  }
  db.prepare('DELETE FROM messages WHERE created_at < ?').run(cutoff);
  db.prepare('DELETE FROM edits WHERE message_id NOT IN (SELECT id FROM messages)').run();
  db.prepare('DELETE FROM logs WHERE ts < ?').run(Date.now() - config.limits.searchDays * 86400e3);
}

// ---------- registration ----------
function register(client, { onGuildJoin } = {}) {
  const ours = (g) => !!g && isAllowedGuild(g.id);

  client.on(Events.GuildCreate, async (g) => {
    if (!ours(g)) { g.leave().catch(() => {}); return; }
    if (onGuildJoin) await onGuildJoin(g).catch(() => {});
  });

  client.on(Events.GuildDelete, (g) => {
    inviteCache.delete(g.id);
    voice.cleanupGuild(g.id);
    const prefix = `${g.id}:`;
    for (const k of voiceJoins.keys()) if (k.startsWith(prefix)) voiceJoins.delete(k);
    for (const k of voiceAuditSeen.keys()) if (k.startsWith(prefix)) voiceAuditSeen.delete(k);
    for (const k of msgDeleteAuditSeen.keys()) if (k.startsWith(prefix)) msgDeleteAuditSeen.delete(k);
  });

  // ----- messages -----
  client.on(Events.MessageCreate, async (m) => {
    if (!ours(m.guild) || !m.author || m.author.id === client.user.id) return;
    if (isIgnored(m.guild, { channelId: m.channelId, userId: m.author.id, content: m.content })) {
      db.prepare("INSERT OR REPLACE INTO messages(id,guild_id,channel_id,author_id,content,attachments,stickers,created_at,ignored) VALUES (?,?,?,?,?,?,?,?,1)")
        .run(m.id, m.guildId, m.channelId, m.author.id, '', '', '[]', m.createdTimestamp);
      return;
    }
    try { await storeMessage(m); } catch (e) { console.error('store failed:', e.message); }
  });

  client.on(Events.MessageUpdate, async (o, n) => {
    try {
      if (n.partial) n = await n.fetch();
      if (!ours(n.guild) || !n.author || n.author.id === client.user.id) return;
      if (isIgnored(n.guild, { channelId: n.channelId, userId: n.author.id, content: n.content })) return;
      const row = db.prepare('SELECT content, ignored FROM messages WHERE id=? AND guild_id=?').get(n.id, n.guild.id);
      if (row?.ignored) return;
      const before = row ? dec(row.content) : (o.content ?? null);
      if (isIgnored(n.guild, { content: `${before ?? ''} ${n.content ?? ''}` })) return;
      if (before === n.content) return;
      db.prepare('INSERT INTO edits(message_id,content,ts) VALUES (?,?,?)').run(n.id, enc(before ?? ''), Date.now());
      if (row) db.prepare('UPDATE messages SET content=? WHERE id=? AND guild_id=?').run(enc(n.content || ''), n.id, n.guild.id);
      else await storeMessage(n);
      await log(n.guild, {
        category: 'messages', event: 'message_edit', title: 'Message Edited', userId: n.author.id, channelId: n.channelId, ref: n.id,
        jumpUrl: n.url,
        fields: [
          { name: 'Before', value: before ?? '*unknown (not cached)*' },
          { name: 'After', value: n.content || '*empty*' },
          { name: 'Author', value: nameOf(n.guild, n.author.id, n.member, n.author), inline: true },
          { name: 'Channel', value: `<#${n.channelId}>`, inline: true },
        ],
      });
    } catch (e) { console.error('messageUpdate:', e.message); }
  });

  client.on(Events.MessageDelete, async (m) => {
    try {
      const guild = client.guilds.cache.get(m.guildId);
      if (!ours(guild)) return;
      const row = db.prepare('SELECT * FROM messages WHERE id=? AND guild_id=?').get(m.id, guild.id);
      const authorId = row?.author_id || m.author?.id;
      const channelId = row?.channel_id || m.channelId;
      if (authorId === client.user.id) return;
      if (row?.ignored) { forgetMessage(guild.id, m.id); return; }

      const content = row ? dec(row.content) : m.content;
      if (isIgnored(guild, { channelId, userId: authorId, content })) { if (row) forgetMessage(guild.id, m.id); return; }
      const edits = row ? db.prepare('SELECT COUNT(*) c FROM edits WHERE message_id=?').get(m.id).c : 0;
      const stickers = row ? JSON.parse(row.stickers || '[]') : [];
      const e = authorId ? await auditMessageDelete(guild, authorId, channelId) : null;
      const deleter = e?.executorId || null;

      const fields = [
        { name: 'Message author', value: nameOf(guild, authorId, m.member, m.author), inline: true },
        { name: 'Channel', value: `<#${channelId}>`, inline: true },
      ];
      if (deleter) fields.push({ name: 'Deleted by', value: nameOf(guild, deleter, null, e?.executor), inline: true });
      if (edits) fields.push({ name: 'Edits', value: `${edits} (see edit logs)`, inline: true });
      if (stickers.length) fields.push({ name: 'Stickers', value: stickers.join(', ') });
      await log(guild, {
        category: 'messages', event: 'message_delete', title: 'Message Deleted',
        description: content || (row ? '*no text content*' : '*Message not cached — content unavailable.*'),
        userId: authorId, actorId: deleter, channelId, fields, files: row ? filesFor(row) : [], ref: row ? m.id : null,
        jumpUrl: `https://discord.com/channels/${guild.id}/${channelId}/${m.id}`,
      });
      if (row) markDeleted(m.id);
    } catch (e) { console.error('messageDelete:', e.message); }
  });

  client.on(Events.MessageBulkDelete, async (msgs, channel) => {
    try {
      const guild = channel.guild;
      if (!ours(guild)) return;
      if (isIgnored(guild, { channelId: channel.id })) return;
      const lines = [];
      for (const [id, m] of [...msgs.entries()].sort((a, b) => (BigInt(a[0]) < BigInt(b[0]) ? -1 : 1))) {
        const row = db.prepare('SELECT * FROM messages WHERE id=? AND guild_id=?').get(id, guild.id);
        if (row?.ignored) { forgetMessage(guild.id, id); continue; }
        const authorId = row?.author_id || m.author?.id;
        const content = row ? dec(row.content) : (m.content ?? null);
        if (isIgnored(guild, { userId: authorId, content })) { if (row) forgetMessage(guild.id, id); continue; }
        const when = new Date(Number((BigInt(id) >> 22n) + 1420070400000n)).toISOString();
        lines.push(`[${when}] ${authorId || '?'}: ${content ?? '(not cached)'}`);
        if (row) markDeleted(id);
      }
      if (!lines.length) return;
      const e = await audit(guild, AuditLogEvent.MessageBulkDelete, null, 8000);
      const fields = [
        { name: 'Channel', value: `<#${channel.id}>`, inline: true },
        { name: 'Messages', value: String(lines.length), inline: true },
      ];
      if (e?.executorId) fields.push({ name: 'Deleted by', value: U(e.executorId), inline: true });
      await log(guild, {
        category: 'messages', event: 'message_bulk_delete', title: 'Bulk Delete', channelId: channel.id, actorId: e?.executorId,
        fields,
        files: [new AttachmentBuilder(Buffer.from(lines.join('\n') || 'empty'), { name: 'bulk-delete.txt' })],
      });
    } catch (e) { console.error('bulkDelete:', e.message); }
  });

  // ----- members -----
  client.on(Events.GuildMemberAdd, async (member) => {
    const g = member.guild;
    if (!ours(g)) return;
    const before = inviteCache.get(g.id) || new Map();
    const inv = await refreshInvites(g);
    const used = inv?.find((i) => i.uses > (before.get(i.code)?.uses ?? 0));
    await log(g, {
      category: 'members', event: 'member_join', title: 'Member Joined', userId: member.id,
      description: `${member} (${member.user.tag})`,
      fields: [
        { name: 'Account created', value: T(member.user.createdTimestamp), inline: true },
        { name: 'Invite', value: used ? `\`${used.code}\` by ${U(used.inviter?.id)}` : 'Unknown / vanity', inline: true },
      ],
    });
  });

  client.on(Events.GuildMemberRemove, async (member) => {
    const g = member.guild;
    if (!ours(g)) return;
    await sleep(1000);
    const e = await audit(g, AuditLogEvent.MemberKick, member.id);
    if (e) {
      await log(g, { category: 'moderation', event: 'kick', title: 'Kick', userId: member.id, actorId: e.executorId, fields: modFields(member.id, e) });
    }
    const roles = member.roles?.cache?.filter((r) => r.id !== g.id).map((r) => `<@&${r.id}>`).join(' ');
    await log(g, {
      category: 'members', event: 'member_leave', title: 'Member Left', userId: member.id,
      description: `${member.user?.tag ?? member.id}`,
      fields: [
        { name: 'Joined', value: member.joinedTimestamp ? T(member.joinedTimestamp) : 'Unknown', inline: true },
        { name: 'Roles', value: roles || 'None / unknown', inline: true },
      ],
    });
  });

  client.on(Events.GuildMemberUpdate, async (o, n) => {
    const g = n.guild;
    if (!ours(g) || o.partial) return;
    if (o.nickname !== n.nickname) {
      await log(g, {
        category: 'members', event: 'member_update', title: 'Nickname Changed', userId: n.id,
        fields: [{ name: 'Member', value: U(n.id), inline: true }, { name: 'Before', value: o.nickname || '*none*', inline: true }, { name: 'After', value: n.nickname || '*none*', inline: true }],
      });
    }
    const added = n.roles.cache.filter((r) => !o.roles.cache.has(r.id));
    const removed = o.roles.cache.filter((r) => !n.roles.cache.has(r.id));
    if (added.size || removed.size) {
      const e = await audit(g, AuditLogEvent.MemberRoleUpdate, n.id);
      const fields = [{ name: 'Member', value: U(n.id), inline: true }, { name: 'Changed by', value: e?.executorId ? U(e.executorId) : 'Unknown', inline: true }];
      if (added.size) fields.push({ name: 'Added', value: added.map((r) => `<@&${r.id}>`).join(' ') });
      if (removed.size) fields.push({ name: 'Removed', value: removed.map((r) => `<@&${r.id}>`).join(' ') });
      await log(g, { category: 'members', event: 'member_update', title: 'Member Roles Updated', userId: n.id, actorId: e?.executorId, fields });
    }
    if (o.communicationDisabledUntilTimestamp !== n.communicationDisabledUntilTimestamp) {
      const e = await audit(g, AuditLogEvent.MemberUpdate, n.id);
      const until = n.communicationDisabledUntilTimestamp;
      const active = until && until > Date.now();
      await log(g, {
        category: 'moderation', event: 'timeout', title: active ? 'Timeout' : 'Timeout Removed', userId: n.id, actorId: e?.executorId,
        fields: [...modFields(n.id, e), ...(active ? [{ name: 'Ends', value: T(until), inline: true }] : [])],
      });
    }
  });

  client.on(Events.GuildBanAdd, async (ban) => {
    if (!ours(ban.guild)) return;
    await sleep(1000);
    const e = await audit(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id);
    await log(ban.guild, { category: 'moderation', event: 'ban', title: 'Ban', userId: ban.user.id, actorId: e?.executorId, fields: modFields(ban.user.id, e, ban.reason) });
  });
  client.on(Events.GuildBanRemove, async (ban) => {
    if (!ours(ban.guild)) return;
    await sleep(1000);
    const e = await audit(ban.guild, AuditLogEvent.MemberBanRemove, ban.user.id);
    await log(ban.guild, { category: 'moderation', event: 'unban', title: 'Unban', userId: ban.user.id, actorId: e?.executorId, fields: modFields(ban.user.id, e) });
  });

  // ----- invites -----
  client.on(Events.InviteCreate, async (i) => {
    if (!ours(i.guild)) return;
    await refreshInvites(i.guild);
    await log(i.guild, {
      category: 'invites', event: 'invite_create', title: 'Invite Created', userId: i.inviter?.id, channelId: i.channelId,
      fields: [{ name: 'Code', value: `\`${i.code}\``, inline: true }, { name: 'Creator', value: U(i.inviter?.id), inline: true },
        { name: 'Max uses', value: String(i.maxUses || '∞'), inline: true }, { name: 'Expires', value: i.expiresTimestamp ? T(i.expiresTimestamp) : 'Never', inline: true }],
    });
  });
  client.on(Events.InviteDelete, async (i) => {
    if (!ours(i.guild)) return;
    const cached = inviteCache.get(i.guild.id)?.get(i.code);
    const e = await audit(i.guild, AuditLogEvent.InviteDelete, null);
    const fields = [{ name: 'Code', value: `\`${i.code}\``, inline: true }];
    if (i.channelId) fields.push({ name: 'Channel', value: `<#${i.channelId}>`, inline: true });
    if (cached?.inviter) fields.push({ name: 'Creator', value: U(cached.inviter), inline: true });
    if (e?.executorId) fields.push({ name: 'Deleted by', value: U(e.executorId), inline: true });
    await log(i.guild, { category: 'invites', event: 'invite_delete', title: 'Invite Deleted', channelId: i.channelId, actorId: e?.executorId, fields });
    await refreshInvites(i.guild);
  });

  // ----- voice -----
  client.on(Events.VoiceStateUpdate, async (o, n) => {
    const g = n.guild || o.guild;
    if (!ours(g)) return;
    const id = n.id || o.id;
    const key = `${g.id}:${id}`;
    const botId = client.user?.id || g.members?.me?.id;
    if (botId && id === botId) {
      voiceJoins.delete(key);
      return;
    }
    const memberLabel = nameOf(g, id, n.member || o.member);
    const base = { category: 'voice', userId: id };
    if (!o.channelId && n.channelId) {
      voiceJoins.set(key, Date.now());
      await log(g, {
        ...base, event: 'voice_join', title: 'Joined Voice Channel', channelId: n.channelId,
        fields: [
          { name: 'Member', value: memberLabel, inline: true },
          { name: 'Channel', value: chanOf(g, n.channelId, n.channel), inline: true },
        ],
      });
    } else if (o.channelId && !n.channelId) {
      const start = voiceJoins.get(key); voiceJoins.delete(key);
      const dur = start ? `${Math.max(1, Math.round((Date.now() - start) / 60000))} min` : 'unknown';
      await sleep(1000);
      const by = await auditVoice(g, AuditLogEvent.MemberDisconnect);
      const byLabel = by?.executorId ? nameOf(g, by.executorId, null, by.executor) : null;
      const fields = [
        { name: 'Member', value: memberLabel, inline: true },
        { name: 'Channel', value: chanOf(g, o.channelId, o.channel), inline: true },
        { name: 'Time in voice', value: dur, inline: true },
      ];
      if (byLabel) fields.push({ name: 'Disconnected by', value: byLabel, inline: true });
      await log(g, {
        ...base, event: 'voice_leave', title: byLabel ? 'Disconnected from Voice' : 'Left Voice Channel',
        actorId: by?.executorId ?? null, channelId: o.channelId, fields,
      });
    } else if (o.channelId !== n.channelId) {
      await sleep(1000);
      const by = await auditVoice(g, AuditLogEvent.MemberMove, n.channelId);
      const byLabel = by?.executorId ? nameOf(g, by.executorId, null, by.executor) : null;
      await log(g, {
        ...base, event: 'voice_move', title: byLabel ? 'Moved Voice Channel' : 'Switched Voice Channel',
        actorId: by?.executorId ?? null, channelId: n.channelId,
        fields: [
          { name: 'Member', value: memberLabel, inline: true },
          { name: 'From', value: chanOf(g, o.channelId, o.channel), inline: true },
          { name: 'To', value: chanOf(g, n.channelId, n.channel), inline: true },
          { name: 'Moved by', value: byLabel || 'Self', inline: true },
        ],
      });
    } else if (o.serverMute !== n.serverMute || o.serverDeaf !== n.serverDeaf) {
      const what = o.serverMute !== n.serverMute ? (n.serverMute ? 'Server Muted' : 'Server Unmuted') : (n.serverDeaf ? 'Server Deafened' : 'Server Undeafened');
      await sleep(1000);
      const by = await audit(g, AuditLogEvent.MemberUpdate, id, 8000);
      const fields = [{ name: 'Member', value: memberLabel, inline: true }];
      if (n.channelId) fields.push({ name: 'Channel', value: chanOf(g, n.channelId, n.channel), inline: true });
      if (by?.executorId) fields.push({ name: 'Moderator', value: nameOf(g, by.executorId, null, by.executor), inline: true });
      await log(g, { ...base, event: 'voice_mod', title: what, actorId: by?.executorId ?? null, channelId: n.channelId, fields });
    }
  });

  // ----- roles -----
  client.on(Events.GuildRoleCreate, async (r) => {
    if (!ours(r.guild)) return;
    const e = await audit(r.guild, AuditLogEvent.RoleCreate, r.id);
    await log(r.guild, { category: 'roles', event: 'role_create', title: 'Role Created', actorId: e?.executorId, description: `<@&${r.id}> (${r.name})`, fields: [{ name: 'Created by', value: U(e?.executorId) }] });
  });
  client.on(Events.GuildRoleDelete, async (r) => {
    if (!ours(r.guild)) return;
    const e = await audit(r.guild, AuditLogEvent.RoleDelete, r.id);
    await log(r.guild, { category: 'roles', event: 'role_delete', title: 'Role Deleted', actorId: e?.executorId, description: r.name, fields: [{ name: 'Deleted by', value: U(e?.executorId) }] });
  });
  client.on(Events.GuildRoleUpdate, async (o, n) => {
    if (!ours(n.guild)) return;
    const d = diffList([['Name', o.name, n.name], ['Color', o.hexColor, n.hexColor], ['Hoisted', o.hoist, n.hoist], ['Mentionable', o.mentionable, n.mentionable]]);
    const gained = n.permissions.toArray().filter((p) => !o.permissions.has(p));
    const lost = o.permissions.toArray().filter((p) => !n.permissions.has(p));
    if (gained.length) d.push(`**Permissions added:** ${gained.join(', ')}`);
    if (lost.length) d.push(`**Permissions removed:** ${lost.join(', ')}`);
    if (!d.length) return;
    const e = await audit(n.guild, AuditLogEvent.RoleUpdate, n.id);
    await log(n.guild, { category: 'roles', event: 'role_update', title: 'Role Updated', actorId: e?.executorId, description: `<@&${n.id}>\n${d.join('\n')}`, fields: [{ name: 'Changed by', value: U(e?.executorId) }] });
  });

  // ----- channels -----
  client.on(Events.ChannelCreate, async (c) => {
    if (!ours(c.guild)) return;
    const e = await audit(c.guild, AuditLogEvent.ChannelCreate, c.id);
    await log(c.guild, { category: 'channels', event: 'channel_create', title: 'Channel Created', actorId: e?.executorId, channelId: c.id, description: `<#${c.id}> (${c.name})`, fields: [{ name: 'Created by', value: U(e?.executorId) }] });
  });
  client.on(Events.ChannelDelete, async (c) => {
    if (!ours(c.guild)) return;
    const e = await audit(c.guild, AuditLogEvent.ChannelDelete, c.id);
    await log(c.guild, { category: 'channels', event: 'channel_delete', title: 'Channel Deleted', actorId: e?.executorId, description: `#${c.name}`, fields: [{ name: 'Deleted by', value: U(e?.executorId) }] });
  });
  client.on(Events.ChannelUpdate, async (o, n) => {
    if (!n.guild || !ours(n.guild)) return;
    const d = diffList([['Name', o.name, n.name], ['Topic', o.topic, n.topic], ['NSFW', o.nsfw, n.nsfw], ['Slowmode', o.rateLimitPerUser, n.rateLimitPerUser], ['Category', o.parentId && `<#${o.parentId}>`, n.parentId && `<#${n.parentId}>`]]);
    if (o.permissionOverwrites?.cache.size !== n.permissionOverwrites?.cache.size) d.push('**Permission overwrites changed**');
    if (!d.length) return;
    const e = await audit(n.guild, AuditLogEvent.ChannelUpdate, n.id);
    await log(n.guild, { category: 'channels', event: 'channel_update', title: 'Channel Updated', actorId: e?.executorId, channelId: n.id, description: `<#${n.id}>\n${d.join('\n')}`, fields: [{ name: 'Changed by', value: U(e?.executorId) }] });
  });

  // ----- emojis & stickers -----
  const emoji = (ev, title, action) => client.on(ev, async (x) => {
    if (!ours(x.guild)) return;
    const e = await audit(x.guild, action, x.id);
    await log(x.guild, { category: 'emojis', event: title.toLowerCase().replace(/\W+/g, '_'), title, actorId: e?.executorId, description: `${x.name} (${x.id})`, fields: [{ name: 'By', value: U(e?.executorId) }] });
  });
  emoji(Events.GuildEmojiCreate, 'Emoji Created', AuditLogEvent.EmojiCreate);
  emoji(Events.GuildEmojiDelete, 'Emoji Deleted', AuditLogEvent.EmojiDelete);
  emoji(Events.GuildStickerCreate, 'Sticker Created', AuditLogEvent.StickerCreate);
  emoji(Events.GuildStickerDelete, 'Sticker Deleted', AuditLogEvent.StickerDelete);
  client.on(Events.GuildEmojiUpdate, async (o, n) => {
    if (!ours(n.guild) || o.name === n.name) return;
    const e = await audit(n.guild, AuditLogEvent.EmojiUpdate, n.id);
    await log(n.guild, {
      category: 'emojis', event: 'emoji_update', title: 'Emoji Renamed', actorId: e?.executorId,
      fields: [
        { name: 'Before', value: o.name, inline: true },
        { name: 'After', value: n.name, inline: true },
        { name: 'Changed by', value: U(e?.executorId), inline: true },
      ],
    });
  });

  // ----- server & webhooks -----
  client.on(Events.GuildUpdate, async (o, n) => {
    if (!ours(n)) return;
    const d = diffList([['Name', o.name, n.name], ['Description', o.description, n.description], ['Verification', o.verificationLevel, n.verificationLevel],
      ['AFK channel', o.afkChannelId, n.afkChannelId], ['Vanity', o.vanityURLCode, n.vanityURLCode], ['Icon changed', o.icon, n.icon]]);
    if (!d.length) return;
    const e = await audit(n, AuditLogEvent.GuildUpdate, null);
    await log(n, { category: 'server', event: 'server_update', title: 'Server Updated', actorId: e?.executorId, description: d.join('\n'), fields: [{ name: 'Changed by', value: U(e?.executorId) }] });
  });
  client.on(Events.WebhooksUpdate, async (ch) => {
    if (!ours(ch.guild)) return;
    await sleep(1000);
    for (const type of [AuditLogEvent.WebhookCreate, AuditLogEvent.WebhookUpdate, AuditLogEvent.WebhookDelete]) {
      const e = await audit(ch.guild, type, null, 6000);
      if (e) {
        await log(ch.guild, { category: 'webhooks', event: 'webhook_update', title: `Webhook ${AuditLogEvent[type].replace('Webhook', '')}d`, actorId: e.executorId, channelId: ch.id, fields: [{ name: 'Channel', value: `<#${ch.id}>`, inline: true }, { name: 'By', value: U(e.executorId), inline: true }] });
        return;
      }
    }
  });
}

module.exports = { register, purge, refreshInvites };
