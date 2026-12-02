const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { EventEmitter } = require('events');
const db = require('./db');
const config = require('./config');
const { enc, dec, clip, sleep } = require('./util');

const bus = new EventEmitter();
bus.setMaxListeners(100);

const CATEGORIES = {
  messages: 'Messages & files', voice: 'Voice', members: 'Members', invites: 'Invites',
  moderation: 'Moderation', roles: 'Roles', channels: 'Channels',
  emojis: 'Emojis & stickers', server: 'Server settings', webhooks: 'Webhooks',
};
const COLORS = {
  messages: 0xe74c3c, voice: 0x3498db, members: 0x2ecc71, invites: 0x9b59b6, moderation: 0xc0392b,
  roles: 0xf1c40f, channels: 0x1abc9c, emojis: 0xe91e63, server: 0x95a5a6, webhooks: 0xe67e22,
};
const EVENTS = ['message_delete', 'message_edit', 'message_bulk_delete', 'member_join', 'member_leave', 'member_update',
  'voice_join', 'voice_leave', 'voice_move', 'voice_mod', 'ban', 'unban', 'kick', 'timeout', 'invite_create', 'invite_delete',
  'role_create', 'role_delete', 'role_update', 'channel_create', 'channel_delete', 'channel_update',
  'emoji_created', 'emoji_deleted', 'emoji_update', 'sticker_created', 'sticker_deleted', 'server_update', 'webhook_update'];
const FORMATS = ['qlog', 'embed', 'compact', 'json'];

function isIgnored(guild, { channelId, userId, content }) {
  const rows = db.prepare('SELECT type, target_id FROM ignores WHERE guild_id=?').all(guild.id);
  if (!rows.length) return false;
  const roles = userId ? guild.members.cache.get(userId)?.roles.cache : null;
  const text = content ? content.toLowerCase() : '';
  return rows.some((r) =>
    (r.type === 'channel' && r.target_id === channelId) ||
    (r.type === 'user' && r.target_id === userId) ||
    (r.type === 'role' && roles?.has(r.target_id)) ||
    (r.type === 'content' && text && text.includes(r.target_id.toLowerCase())));
}

const sanitizeMdLinks = (s) => String(s ?? '').replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, '[$1](<$2>)');

function build(o, fmt, files = []) {
  const allowedMentions = { parse: [] };
  const fields = o.fields || [];
  if (fmt === 'compact') {
    const f = fields.map((x) => `${x.name}: ${sanitizeMdLinks(x.value)}`).join(' • ');
    return { content: clip(`**${o.title}**${o.description ? ' — ' + sanitizeMdLinks(o.description) : ''}${f ? '\n' + f : ''}`, 1950), files, allowedMentions };
  }
  if (fmt === 'json') {
    const j = {
      event: o.event, category: o.category, actor: o.actorId ?? null, user: o.userId ?? null,
      channel: o.channelId ?? null, description: o.description ?? null,
      fields: Object.fromEntries(fields.map((x) => [x.name, x.value])), at: new Date().toISOString(),
    };
    return { content: '```json\n' + clip(JSON.stringify(j, null, 2), 1900) + '\n```', files, allowedMentions };
  }
  if (fmt === 'qlog' || fmt === 'quark') {
    const lines = [];
    if (o.description) lines.push(sanitizeMdLinks(o.description), '');
    for (const f of fields.slice(0, 20)) {
      const val = f.value != null && String(f.value) !== '' ? sanitizeMdLinks(f.value) : '—';
      lines.push(`**${f.name}:** ${val}`);
    }
    if (o.jumpUrl) lines.push(`[**Jump to context**](${o.jumpUrl})`);
    const accent = o.color ?? (o.category === 'messages' ? 0xf08c2e : COLORS[o.category]);
    const footerId = o.userId || o.ref || o.channelId || o.event;
    const e = new EmbedBuilder()
      .setTitle(clip(o.title, 256))
      .setColor(accent)
      .setDescription(clip(lines.join('\n') || '—', 4000))
      .setFooter({ text: `ID: ${footerId}` })
      .setTimestamp();
    const btns = [];
    const uid = o.userId || o.actorId;
    if (uid) {
      btns.push(new ButtonBuilder().setCustomId(`qlog:uid:${uid}`).setLabel('User ID').setStyle(ButtonStyle.Secondary));
    }
    if (config.baseUrl && /^https?:\/\//.test(config.baseUrl) && !/localhost|127\.0\.0\.1/.test(config.baseUrl)) {
      btns.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Dashboard').setURL(config.baseUrl));
    } else if (o.jumpUrl) {
      btns.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Jump to context').setURL(o.jumpUrl));
    }
    btns.push(new ButtonBuilder().setCustomId(`qlog:customise:${o.category}`).setLabel('Customise').setStyle(ButtonStyle.Primary));
    const payload = { embeds: [e], files, allowedMentions };
    if (btns.length) payload.components = [new ActionRowBuilder().addComponents(...btns)];
    return payload;
  }
  const e = new EmbedBuilder().setTitle(clip(o.title, 256)).setColor(o.color ?? COLORS[o.category]).setTimestamp();
  if (o.description) e.setDescription(clip(sanitizeMdLinks(o.description), 4000));
  if (fields.length) {
    e.addFields(fields.slice(0, 25).map((f) => ({
      name: clip(f.name, 256),
      value: clip(f.value != null && String(f.value) !== '' ? sanitizeMdLinks(f.value) : '—', 1024),
      inline: f.inline ?? false,
    })));
  }
  e.setFooter({ text: `${o.event}${o.userId ? ` • ID: ${o.userId}` : ''}` });
  const payload = { embeds: [e], files, allowedMentions };
  if (o.jumpUrl) {
    payload.components = [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Jump to context').setURL(o.jumpUrl))];
  }
  return payload;
}

const NO_RETRY = new Set([50013, 50001, 10003, 10004, 50007]); // missing perms / access / unknown channel
async function sendWithRetry(ch, payload) {
  let last;
  for (const wait of [0, 1000, 3000, 8000]) {
    if (wait) await sleep(wait);
    try { return await ch.send(payload); } catch (e) { last = e; if (NO_RETRY.has(e.code)) break; }
  }
  throw last;
}

const autoRate = new Map(); // guildId -> { start, count }
async function runAutomations(guild, o, text, sent) {
  const now = Date.now();
  let rl = autoRate.get(guild.id);
  if (!rl || now - rl.start > 10_000) { rl = { start: now, count: 0 }; autoRate.set(guild.id, rl); }
  if (rl.count >= 30) return;

  const rows = db.prepare('SELECT * FROM automations WHERE guild_id=? ORDER BY id').all(guild.id).slice(0, config.limits.maxAutomations);
  for (const r of rows) {
    if (rl.count >= 30) break;
    if (r.event !== '*' && r.event !== o.event) continue;
    if (r.contains && !text.toLowerCase().includes(r.contains.toLowerCase())) continue;
    rl.count++;
    try {
      if (r.action === 'alert') {
        const ch = guild.channels.cache.get(r.arg);
        await ch?.send({ content: `🔔 Automation **${r.name}** matched \`${o.event}\`: ${o.title}${sent ? `\n${sent.url}` : ''}`, allowedMentions: { parse: [] } });
      } else if (r.action === 'flag') {
        await sent?.react('🚩');
      } else if (r.action === 'timeout' && o.userId) {
        const m = await guild.members.fetch(o.userId).catch(() => null);
        if (m?.moderatable && !m.user?.bot) await m.timeout(Number(r.arg || 10) * 60e3, `Automation: ${r.name}`);
      }
    } catch (e) { console.error(`automation ${r.name} failed:`, e.message); }
  }
}

async function log(guild, o) {
  const ts = Date.now();
  const flat = [o.title, o.description, ...(o.fields || []).map((f) => `${f.name}: ${f.value}`)].filter(Boolean).join(' | ');
  const payload = {
    category: o.category, event: o.event, title: o.title, description: o.description ?? null, fields: o.fields || [],
    color: o.color ?? null, jumpUrl: o.jumpUrl ?? null, userId: o.userId ?? null, channelId: o.channelId ?? null,
    actorId: o.actorId ?? null,
  };
  const id = Number(db.prepare('INSERT INTO logs(guild_id,category,event,actor_id,user_id,channel_id,content,ts,status,payload,ref) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(guild.id, o.category, o.event, o.actorId ?? null, o.userId ?? null, o.channelId ?? null, enc(flat), ts, 'pending', enc(JSON.stringify(payload)), o.ref ?? null).lastInsertRowid);

  let status = 'skipped', error = null, sent = null;
  const row = db.prepare('SELECT * FROM channels WHERE guild_id=? AND category=?').get(guild.id, o.category);
  if (!row) error = 'No log channel set for this category';
  else if (!row.enabled) error = 'This log type is turned off';
  else {
    const ch = guild.channels.cache.get(row.channel_id) || await guild.channels.fetch(row.channel_id).catch(() => null);
    if (!ch?.isTextBased()) { status = 'failed'; error = 'Log channel not found'; }
    else {
      try { sent = await sendWithRetry(ch, build(o, row.format || db.getGuild(guild.id).format, o.files)); status = 'delivered'; }
      catch (e) { status = 'failed'; error = e.message; console.error('log delivery failed:', e.message); }
    }
  }
  db.prepare('UPDATE logs SET status=?, error=? WHERE id=?').run(status, error, id);
  bus.emit('log', { id, guildId: guild.id, ts, category: o.category, event: o.event, title: o.title, summary: clip(flat, 240), status, userId: o.userId ?? null });
  if (o.event !== 'test') await runAutomations(guild, o, flat, sent);
  return { id, status, error };
}

async function retryFailed(guild) {
  const rows = db.prepare("SELECT id, payload FROM logs WHERE guild_id=? AND status='failed' AND ts>? ORDER BY id").all(guild.id, Date.now() - 864e5);
  let delivered = 0;
  for (const r of rows) {
    const p = JSON.parse(dec(r.payload) || '{}');
    const row = db.prepare('SELECT * FROM channels WHERE guild_id=? AND category=?').get(guild.id, p.category);
    if (!row || !row.enabled) continue;
    const ch = guild.channels.cache.get(row.channel_id) || await guild.channels.fetch(row.channel_id).catch(() => null);
    if (!ch?.isTextBased()) continue;
    try {
      await sendWithRetry(ch, build(p, row.format || db.getGuild(guild.id).format));
      db.prepare("UPDATE logs SET status='delivered', error=NULL WHERE id=?").run(r.id);
      delivered++;
    } catch (e) { db.prepare('UPDATE logs SET error=? WHERE id=?').run(e.message, r.id); }
  }
  return { tried: rows.length, delivered };
}

async function sendTest(guild, categories) {
  const out = [];
  for (const c of categories) {
    out.push({ category: c, ...(await log(guild, {
      category: c, event: 'test', title: `Test log: ${CATEGORIES[c]}`,
      description: 'If you can read this, delivery to this channel works.',
    })) });
  }
  return out;
}

module.exports = { log, build, isIgnored, retryFailed, sendTest, bus, CATEGORIES, EVENTS, FORMATS };
