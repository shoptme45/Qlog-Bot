const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PermissionFlagsBits } = require('discord.js');
const db = require('./db');
const config = require('./config');
const { checkServerAccess, getAccessibleGuilds, getAdminRoleIds, setAdminRoleIds } = require('./access');
const L = require('./logger');
const M = require('./maintenance');
const SB = require('./serverBackup');
const V = require('./voice');
const { dec, decBuf, csv, clip } = require('./util');

const { CATEGORIES } = L;
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
function humanize(g, s) {
  if (s == null) return s;
  return String(s)
    .replace(/<@!?(\d+)>/g, (_, id) => {
      const m = g.members?.cache?.get(id);
      const u = m?.user || g.client?.users?.cache?.get(id);
      return '@' + (m?.displayName || u?.globalName || u?.username || id);
    })
    .replace(/<#(\d+)>/g, (_, id) => '#' + (g.channels?.cache?.get(id)?.name || id))
    .replace(/<@&(\d+)>/g, (_, id) => '@' + (g.roles?.cache?.get(id)?.name || id))
    .replace(/<a?:([a-zA-Z0-9_]+):\d+>/g, ':$1:')
    .replace(/<t:(\d+)(?::[tTdDfFR])?>/g, (_, sec) => new Date(Number(sec) * 1000).toLocaleString());
}
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => { console.error('api error:', e); res.status(500).json({ error: e.message }); });

function dirSize(dir) {
  let n = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    n += f.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return n;
}

function guildFilesBytes(guildId) {
  const guildDir = path.join('data', 'attachments', guildId);
  let total = dirSize(guildDir);
  const rows = db.prepare('SELECT id FROM messages WHERE guild_id=? AND ignored=0').all(guildId);
  for (const { id } of rows) {
    const legacy = path.join('data', 'attachments', id);
    if (fs.existsSync(legacy)) total += dirSize(legacy);
  }
  return total;
}

function healthReport(client, g) {
  const me = g.members?.me;
  const rows = db.prepare('SELECT * FROM channels WHERE guild_id=?').all(g.id);
  const byCat = Object.fromEntries(rows.map((r) => [r.category, r]));
  const channels = {};
  for (const cat of Object.keys(CATEGORIES)) {
    const r = byCat[cat];
    if (!r) { channels[cat] = { state: 'unset', detail: 'No channel chosen' }; continue; }
    if (!r.enabled) { channels[cat] = { state: 'off', detail: 'Turned off' }; continue; }
    const ch = g.channels.cache.get(r.channel_id);
    if (!ch?.isTextBased()) { channels[cat] = { state: 'missing', detail: 'Channel was deleted. Pick a new one' }; continue; }
    const p = me ? ch.permissionsFor(me) : null;
    const need = ['ViewChannel', 'SendMessages', 'EmbedLinks', 'AttachFiles'].filter((x) => !p?.has(PermissionFlagsBits[x]));
    if (need.length) { channels[cat] = { state: 'noperm', detail: `Missing ${need.join(', ')}` }; continue; }
    const last = db.prepare('SELECT status, error FROM logs WHERE guild_id=? AND category=? ORDER BY id DESC LIMIT 1').get(g.id, cat);
    channels[cat] = last?.status === 'failed' ? { state: 'failing', detail: last.error || 'Last delivery failed' } : { state: 'ok', detail: 'Delivering' };
  }
  const day = Date.now() - 864e5;
  const pending = db.prepare("SELECT COUNT(*) c FROM logs WHERE guild_id=? AND status='pending' AND ts>?").get(g.id, Date.now() - 120e3).c;
  const failed = db.prepare("SELECT COUNT(*) c FROM logs WHERE guild_id=? AND status='failed' AND ts>?").get(g.id, day).c;
  const missingPerms = ['ViewAuditLog', 'ManageGuild', 'ModerateMembers'].filter((x) => !me?.permissions.has(PermissionFlagsBits[x]));
  const broken = Object.values(channels).filter((c) => ['missing', 'noperm', 'failing'].includes(c.state)).length;
  const set = Object.values(channels).filter((c) => c.state !== 'unset').length;
  let dbOk = true;
  try { db.prepare('SELECT 1').get(); } catch { dbOk = false; }
  const checks = [
    { label: 'Gateway connected', status: client.ws.status === 0 ? 'ok' : 'bad', detail: client.ws.status === 0 ? `${Math.round(client.ws.ping)} ms` : 'Reconnecting' },
    { label: 'Bot permissions', status: missingPerms.length ? 'warn' : 'ok', detail: missingPerms.length ? `Missing ${missingPerms.join(', ')}` : 'All set' },
    { label: 'Log channels reachable', status: broken ? 'warn' : set ? 'ok' : 'warn', detail: broken ? `${broken} need a fix` : set ? `${set} of ${Object.keys(CATEGORIES).length} set up` : 'No log channels chosen yet' },
    { label: 'Delivery queue', status: failed ? 'bad' : 'ok', detail: `${pending} pending · ${failed} failed (24h)` },
    { label: 'Database and encryption', status: dbOk ? 'ok' : 'bad', detail: dbOk ? 'OK' : 'Database error' },
  ];
  return { checks, channels, failed, pending };
}

function createApp(client) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  let baseHost = null;
  try { baseHost = new URL(config.baseUrl).host; } catch {}
  app.use((req, res, next) => {
    if (baseHost && req.headers.host && req.headers.host !== baseHost && ['localhost', '127.0.0.1'].includes(req.hostname)) {
      return res.redirect(302, `${config.baseUrl}${req.originalUrl}`);
    }
    res.set({
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https://cdn.discordapp.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-store',
    });
    next();
  });
  app.use(express.json({ limit: '25mb' }));

  const sessions = new Map();
  const states = new Map();
  const secure = config.baseUrl.startsWith('https');
  const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((s) => s.trim().split('=')).filter((a) => a[0]).map(([k, ...v]) => {
    try { return [k, decodeURIComponent(v.join('='))]; } catch { return [k, v.join('=')]; }
  }));
  const setCookie = (res, name, val, maxAge) => res.append('Set-Cookie', `${name}=${encodeURIComponent(val)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
  const pruneMap = (map) => { const now = Date.now(); for (const [k, v] of map) if ((typeof v === 'number' ? v : v.exp) < now) map.delete(k); };
  app.locals.sessions = sessions;

  const inviteUrl = config.clientId
    ? `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(config.clientId)}&scope=bot%20applications.commands&permissions=1099511745696`
    : null;

  // ---------- Discord login ----------
  const redirectUri = `${config.baseUrl}/auth/callback`;
  app.get('/auth/login', (req, res) => {
    pruneMap(states);
    const state = crypto.randomBytes(16).toString('hex');
    states.set(state, Date.now() + 10 * 60e3);
    setCookie(res, 'st', state, 600);
    res.redirect(`https://discord.com/api/oauth2/authorize?${new URLSearchParams({ client_id: config.clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'identify guilds', state })}`);
  });
  app.get('/auth/callback', ah(async (req, res) => {
    pruneMap(sessions);
    const { code, state, error } = req.query;
    if (error) {
      console.warn('OAuth callback error from Discord:', error);
      return res.status(400).send(`Discord canceled login (${error}). <a href="/">Go back</a>`);
    }
    if (!code) return res.status(400).send('Missing Discord authorization code. <a href="/">Go back</a>');
    const cookieSt = cookies(req).st;
    const stateExp = state ? states.get(state) : 0;
    if (!state || !(stateExp > Date.now())) {
      console.warn('OAuth state missing or expired:', { hasState: !!state, stateKnown: !!stateExp, hasCookie: !!cookieSt });
      return res.status(400).send('Login expired (start from the dashboard Log in button and do not restart the bot mid-login). <a href="/">Go back</a>');
    }
    if (cookieSt && cookieSt !== state) {
      console.warn('OAuth state cookie mismatch');
      return res.status(400).send('Login session mismatch. <a href="/">Go back and try again</a>');
    }
    states.delete(state);
    const tok = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, grant_type: 'authorization_code', code: String(code), redirect_uri: redirectUri }),
    }).then((r) => r.json());
    if (!tok.access_token) {
      console.warn('OAuth token exchange failed:', tok);
      return res.status(400).send(`Discord login failed (${tok.error_description || tok.error || 'check CLIENT_ID / CLIENT_SECRET in .env'}). <a href="/">Go back</a>`);
    }
    const [u, uGuilds] = await Promise.all([
      fetch('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${tok.access_token}` } }).then((r) => r.json()),
      fetch('https://discord.com/api/users/@me/guilds', { headers: { Authorization: `Bearer ${tok.access_token}` } }).then((r) => r.ok ? r.json() : []).catch(() => []),
    ]);
    const userGuildIds = Array.isArray(uGuilds) && uGuilds.length ? new Set(uGuilds.map((x) => x.id)) : null;
    const accessible = u?.id ? await getAccessibleGuilds(client, u.id, userGuildIds) : [];
    if (!accessible.length) {
      console.warn(`OAuth user ${u?.id} (${u?.username}) has no accessible guilds. Bot is in ${client.guilds.cache.size} guild(s).`);
      return res.status(403).send('This dashboard is private. Your account does not have access to any server the bot is currently in.');
    }
    const sid = crypto.randomBytes(32).toString('hex');
    sessions.set(sid, { user: { id: u.id, name: u.global_name || u.username, avatar: u.avatar }, userGuildIds, exp: Date.now() + 7 * 864e5 });
    setCookie(res, 'sid', sid, 7 * 86400);
    res.redirect('/');
  }));
  app.get('/auth/logout', (req, res) => { sessions.delete(cookies(req).sid); setCookie(res, 'sid', '', 0); res.redirect('/'); });

  // ---------- API (strictly scoped by server ID + live owner/admin-role check) ----------
  const api = express.Router();
  api.use(ah(async (req, res, next) => {
    const s = sessions.get(cookies(req).sid);
    if (!s || s.exp < Date.now()) { sessions.delete(cookies(req).sid); return bad(res, 'auth', 401); }
    const isMutating = !['GET', 'HEAD'].includes(req.method);
    if (isMutating && req.get('x-dash') !== '1') return bad(res, 'Bad request', 403);
    req.session = s;

    if (req.path === '/guilds' && req.method === 'GET') {
      req.accessibleGuilds = await getAccessibleGuilds(client, s.user.id, s.userGuildIds);
      return next();
    }

    let serverId = String(req.get('x-guild-id') || req.query.guildId || req.body?.guildId || '').trim();
    if (!serverId) {
      const accessible = await getAccessibleGuilds(client, s.user.id, s.userGuildIds);
      if (!accessible.length) return bad(res, 'You do not have access to any configured server', 403);
      serverId = (config.guildId && accessible.find((x) => x.id === config.guildId)?.id) || accessible[0].id;
    }

    const access = await checkServerAccess(client, s.user.id, serverId, { requireEdit: isMutating, fresh: isMutating });
    if (!access.allowed) return bad(res, access.reason, access.code);

    req.g = access.guild;
    req.access = access;
    next();
  }));

  api.get('/guilds', (req, res) => res.json({ user: req.session.user, guilds: req.accessibleGuilds, inviteUrl }));

  api.get('/me', ah(async (req, res) => {
    const g = req.g;
    const guilds = await getAccessibleGuilds(client, req.session.user.id, req.session.userGuildIds);
    res.json({
      user: req.session.user,
      isOwner: req.access.isOwner,
      access: {
        isOwner: req.access.isOwner,
        hasAdminRole: req.access.hasAdminRole,
        canEdit: req.access.canEdit,
        role: req.access.role,
        adminRoleIds: req.access.adminRoleIds,
      },
      guild: { id: g.id, name: g.name, memberCount: g.memberCount, icon: g.icon },
      guilds,
      inviteUrl,
      bot: { tag: client.user?.tag || 'Qlog', ping: Math.max(0, Math.round(client.ws?.ping || 0)), uptimeSec: Math.round(process.uptime()), node: process.version, serverCount: client.guilds.cache.size },
    });
  }));

  api.get('/config', (req, res) => {
    const g = req.g, row = db.getGuild(g.id);
    const channels = Object.fromEntries(db.prepare('SELECT * FROM channels WHERE guild_id=?').all(g.id)
      .map((r) => [r.category, { channelId: r.channel_id, format: r.format, enabled: !!r.enabled }]));
    res.json({
      categories: Object.entries(CATEGORIES).map(([key, name]) => ({ key, name })),
      events: L.EVENTS, formats: L.FORMATS, channels, format: row.format,
      adminRoleIds: getAdminRoleIds(g.id),
      limits: config.limits,
      guild: {
        channels: [...g.channels.cache.filter((c) => c.isTextBased() && !c.isThread()).values()].sort((a, b) => a.rawPosition - b.rawPosition || 0).map((c) => ({ id: c.id, name: c.name })),
        voiceChannels: [...g.channels.cache.filter((c) => c.isVoiceBased?.()).values()].sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0)).map((c) => ({ id: c.id, name: c.name })),
        roles: [...g.roles.cache.filter((r) => r.id !== g.id && !r.managed).values()].sort((a, b) => b.position - a.position).map((r) => ({ id: r.id, name: r.name })),
      },
    });
  });

  api.get('/health', (req, res) => res.json(healthReport(client, req.g)));

  api.get('/overview', (req, res) => {
    const g = req.g, now = Date.now();
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const count = (sql, ...a) => db.prepare(sql).get(g.id, ...a).c;
    const spark = [];
    for (let i = 11; i >= 0; i--) spark.push(count("SELECT COUNT(*) c FROM logs WHERE guild_id=? AND event!='test' AND ts>=? AND ts<?", now - (i + 1) * 3600e3, now - i * 3600e3));
    const ok = count("SELECT COUNT(*) c FROM logs WHERE guild_id=? AND status='delivered' AND event!='test' AND ts>?", now - 864e5);
    const fail = count("SELECT COUNT(*) c FROM logs WHERE guild_id=? AND status='failed' AND event!='test' AND ts>?", now - 864e5);
    const recent = db.prepare("SELECT id, ts, category, event, status, content FROM logs WHERE guild_id=? AND event!='test' ORDER BY id DESC LIMIT 8").all(g.id)
      .map((r) => ({ id: r.id, ts: r.ts, category: r.category, event: r.event, status: r.status, title: clip(humanize(g, dec(r.content)).split(' | ')[0], 120) }));
    res.json({
      eventsToday: count("SELECT COUNT(*) c FROM logs WHERE guild_id=? AND event!='test' AND ts>=?", start.getTime()),
      messagesStored: count('SELECT COUNT(*) c FROM messages WHERE guild_id=? AND ignored=0'),
      deliveredPct: ok + fail ? Math.round((ok / (ok + fail)) * 100) : 100,
      retentionMs: config.limits.messageRetention, spark, recent,
    });
  });

  api.post('/test', ah(async (req, res) => {
    const cat = req.body?.category;
    if (cat && !CATEGORIES[cat]) return bad(res, 'Unknown log type');
    const cats = cat ? [cat] : db.prepare('SELECT category FROM channels WHERE guild_id=? AND enabled=1').all(req.g.id).map((r) => r.category);
    if (!cats.length) return bad(res, 'Choose a log channel first');
    res.json({ results: await L.sendTest(req.g, cats) });
  }));
  api.post('/retry', ah(async (req, res) => res.json(await L.retryFailed(req.g))));

  // ----- channels & formats -----
  const upsertChannel = (gid, cat, channelId, format, enabled) => db.prepare(
    'INSERT INTO channels(guild_id,category,channel_id,format,enabled) VALUES (?,?,?,?,?) ON CONFLICT(guild_id,category) DO UPDATE SET channel_id=excluded.channel_id, format=excluded.format, enabled=excluded.enabled',
  ).run(gid, cat, channelId, format, enabled);
  const validChannel = (g, id) => { const c = g.channels.cache.get(id); return !!c && c.isTextBased(); };

  api.put('/channels/:cat', (req, res) => {
    const g = req.g, cat = req.params.cat, b = req.body || {};
    if (!CATEGORIES[cat]) return bad(res, 'Unknown log type');
    const cur = db.prepare('SELECT * FROM channels WHERE guild_id=? AND category=?').get(g.id, cat);
    const channelId = 'channelId' in b ? b.channelId : cur?.channel_id;
    const format = 'format' in b ? b.format : cur?.format ?? null;
    const enabled = 'enabled' in b ? (b.enabled ? 1 : 0) : (cur?.enabled ?? 1);
    if (format && !L.FORMATS.includes(format)) return bad(res, 'Unknown format');
    if (!channelId) { db.prepare('DELETE FROM channels WHERE guild_id=? AND category=?').run(g.id, cat); return res.json({ ok: true }); }
    if (!validChannel(g, channelId)) return bad(res, 'That channel is not available');
    upsertChannel(g.id, cat, channelId, format || null, enabled);
    res.json({ ok: true });
  });
  api.post('/channels-all', (req, res) => {
    const id = req.body?.channelId;
    if (!validChannel(req.g, id)) return bad(res, 'That channel is not available');
    for (const cat of Object.keys(CATEGORIES)) {
      const cur = db.prepare('SELECT * FROM channels WHERE guild_id=? AND category=?').get(req.g.id, cat);
      upsertChannel(req.g.id, cat, id, cur?.format ?? null, cur?.enabled ?? 1);
    }
    res.json({ ok: true });
  });
  api.put('/format', (req, res) => {
    const f = req.body?.format;
    if (!L.FORMATS.includes(f)) return bad(res, 'Unknown format');
    db.getGuild(req.g.id);
    db.prepare('UPDATE guilds SET format=? WHERE guild_id=?').run(f, req.g.id);
    res.json({ ok: true });
  });

  // ----- admin role (server owner only) -----
  api.put('/admin-role', (req, res) => {
    if (!req.access.isOwner) return bad(res, 'Only the server owner can change the admin role', 403);
    const g = req.g;
    const raw = req.body?.roleIds !== undefined ? req.body.roleIds : (req.body?.roleId ? [req.body.roleId] : []);
    const list = (Array.isArray(raw) ? raw : [raw]).map((x) => String(x || '').trim()).filter(Boolean);
    for (const rid of list) {
      const role = g.roles.cache.get(rid);
      if (!role || role.id === g.id || role.managed) return bad(res, 'Unknown or invalid role for this server');
    }
    const adminRoleIds = setAdminRoleIds(g.id, list);
    res.json({ ok: true, adminRoleIds });
  });

  // ----- ignore rules -----
  const label = (g, r) => {
    if (r.type === 'channel') return `#${g.channels.cache.get(r.target_id)?.name ?? r.target_id}`;
    if (r.type === 'role') return `@${g.roles.cache.get(r.target_id)?.name ?? r.target_id}`;
    if (r.type === 'user') return g.members.cache.get(r.target_id)?.displayName ?? r.target_id;
    return r.target_id;
  };
  const ignoreList = (g) => db.prepare('SELECT type, target_id FROM ignores WHERE guild_id=?').all(g.id).map((r) => ({ type: r.type, target: r.target_id, label: label(g, r) }));
  api.get('/ignores', (req, res) => res.json({ ignores: ignoreList(req.g) }));
  api.post('/ignores', ah(async (req, res) => {
    const g = req.g;
    const type = req.body?.type;
    let target = String(req.body?.target ?? '').trim();
    if (!['channel', 'user', 'role', 'content'].includes(type) || !target || target.length > 100) return bad(res, 'Invalid rule');
    if (type === 'channel' && !g.channels.cache.has(target)) return bad(res, 'Unknown channel');
    if (type === 'role' && !g.roles.cache.has(target)) return bad(res, 'Unknown role');
    if (type === 'user' && !/^\d{15,20}$/.test(target)) {
      const found = (await g.members.search({ query: target.replace(/^@/, ''), limit: 1 }).catch(() => null))?.first();
      if (!found) return bad(res, 'No member found with that name');
      target = found.id;
    }
    db.prepare('INSERT OR IGNORE INTO ignores VALUES (?,?,?)').run(g.id, type, target);
    res.json({ ignores: ignoreList(g) });
  }));
  api.delete('/ignores', (req, res) => {
    const type = String(req.query.type || ''), target = String(req.query.target || '');
    if (!type || !target) return bad(res, 'Invalid rule');
    db.prepare('DELETE FROM ignores WHERE guild_id=? AND type=? AND target_id=?').run(req.g.id, type, target);
    res.json({ ignores: ignoreList(req.g) });
  });

  // ----- logs -----
  api.get('/logs', (req, res) => {
    const g = req.g, q = req.query;
    const days = Math.max(1, Math.min(Number(q.days) || 7, config.limits.searchDays));
    let sql = 'SELECT * FROM logs WHERE guild_id=? AND ts>=?';
    const args = [g.id, Date.now() - days * 864e5];
    if (q.category && CATEGORIES[q.category]) { sql += ' AND category=?'; args.push(q.category); }
    if (q.status && ['delivered', 'failed', 'skipped'].includes(q.status)) { sql += ' AND status=?'; args.push(q.status); }
    if (q.user && /^\d+$/.test(q.user)) { sql += ' AND (user_id=? OR actor_id=?)'; args.push(q.user, q.user); }
    if (q.before && /^\d+$/.test(q.before)) { sql += ' AND id<?'; args.push(Number(q.before)); }
    sql += ' ORDER BY id DESC LIMIT 4000';
    const text = String(q.q || '').toLowerCase();
    const out = [];
    for (const r of db.prepare(sql).all(...args)) {
      const content = dec(r.content);
      if (text && !content.toLowerCase().includes(text)) continue;
      out.push({ id: r.id, ts: r.ts, category: r.category, event: r.event, status: r.status, userId: r.user_id, summary: clip(humanize(g, content), 240) });
      if (out.length >= 40) break;
    }
    res.json({ logs: out, searchDays: config.limits.searchDays });
  });

  api.get('/logs/:id', (req, res) => {
    const r = db.prepare('SELECT * FROM logs WHERE guild_id=? AND id=?').get(req.g.id, Number(req.params.id));
    if (!r) return bad(res, 'Not found', 404);
    const rawPayload = JSON.parse(dec(r.payload) || 'null') || { title: dec(r.content), fields: [] };
    const payload = {
      ...rawPayload,
      title: humanize(req.g, rawPayload.title),
      description: rawPayload.description ? humanize(req.g, rawPayload.description) : rawPayload.description,
      fields: (rawPayload.fields || []).map((f) => ({ ...f, value: humanize(req.g, f.value) })),
    };
    let edits = [], files = [];
    if (r.ref) {
      const m = db.prepare('SELECT attachments FROM messages WHERE id=? AND guild_id=?').get(r.ref, req.g.id);
      if (m) {
        edits = db.prepare('SELECT content, ts FROM edits WHERE message_id=? ORDER BY ts').all(r.ref).map((e) => ({ ts: e.ts, content: humanize(req.g, dec(e.content)) }));
        if (m.attachments) files = JSON.parse(dec(m.attachments) || '[]').map((a, i) => ({ index: i, name: a.name, size: a.size, recovered: !!(a.path && fs.existsSync(a.path)) }));
      }
    }
    res.json({ id: r.id, ts: r.ts, status: r.status, error: r.error, category: r.category, event: r.event, payload, edits, files });
  });

  api.get('/logs/:id/files/:n', (req, res) => {
    const r = db.prepare('SELECT ref FROM logs WHERE guild_id=? AND id=?').get(req.g.id, Number(req.params.id));
    const m = r?.ref && db.prepare('SELECT attachments FROM messages WHERE id=? AND guild_id=?').get(r.ref, req.g.id);
    const a = m && JSON.parse(dec(m.attachments) || '[]')[Number(req.params.n)];
    if (!a?.path || !fs.existsSync(a.path)) return bad(res, 'File not available', 404);
    res.set({ 'Content-Disposition': `attachment; filename="${encodeURIComponent(a.name)}"`, 'Content-Type': 'application/octet-stream' });
    res.send(decBuf(fs.readFileSync(a.path)));
  });

  api.get('/export', (req, res) => {
    const rows = db.prepare('SELECT * FROM logs WHERE guild_id=? AND ts>=? ORDER BY ts DESC LIMIT 50000').all(req.g.id, Date.now() - config.limits.searchDays * 864e5);
    const out = ['time,category,event,status,actor_id,user_id,channel_id,content',
      ...rows.map((r) => [new Date(r.ts).toISOString(), r.category, r.event, r.status, r.actor_id, r.user_id, r.channel_id, humanize(req.g, dec(r.content))].map(csv).join(','))].join('\n');
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="logs.csv"' }).send(out);
  });

  // ----- automations -----
  const autoList = (g) => db.prepare('SELECT * FROM automations WHERE guild_id=? ORDER BY id').all(g.id);
  api.get('/automations', (req, res) => res.json({ automations: autoList(req.g), limit: config.limits.maxAutomations }));
  api.post('/automations', (req, res) => {
    const g = req.g, b = req.body || {};
    if (!b.name || String(b.name).length > 60) return bad(res, 'Give it a name');
    if (b.event !== '*' && !L.EVENTS.includes(b.event)) return bad(res, 'Pick an event');
    if (!['alert', 'flag', 'timeout'].includes(b.action)) return bad(res, 'Pick an action');
    if (db.prepare('SELECT COUNT(*) c FROM automations WHERE guild_id=?').get(g.id).c >= config.limits.maxAutomations) return bad(res, `Up to ${config.limits.maxAutomations} automations allowed per server`, 403);
    let arg = null;
    if (b.action === 'alert') { if (!validChannel(g, b.channelId)) return bad(res, 'Pick an alert channel'); arg = b.channelId; }
    if (b.action === 'timeout') arg = String(Math.min(40320, Math.max(1, Number(b.minutes) || 10)));
    db.prepare('INSERT INTO automations(guild_id,name,event,contains,action,arg) VALUES (?,?,?,?,?,?)').run(g.id, String(b.name), b.event, b.contains ? String(b.contains).slice(0, 100) : null, b.action, arg);
    res.json({ automations: autoList(g), limit: config.limits.maxAutomations });
  });
  api.delete('/automations/:id', (req, res) => {
    db.prepare('DELETE FROM automations WHERE guild_id=? AND id=?').run(req.g.id, Number(req.params.id));
    res.json({ automations: autoList(req.g), limit: config.limits.maxAutomations });
  });

  // ----- full-server backups (manual & auto, strictly per server ID) -----
  api.get('/server-backups', (req, res) => {
    res.json({ backups: SB.listServerBackups(req.g.id), auto: SB.getAutoConfig(req.g.id) });
  });
  api.post('/server-backups', ah(async (req, res) => {
    const messagesPerChannel = req.body?.messagesPerChannel !== undefined ? Number(req.body.messagesPerChannel) : 50;
    const backup = await SB.createServerBackup(req.g, { type: 'manual', label: req.body?.label || null, createdBy: req.session.user.id, messagesPerChannel });
    await M.backupNow().catch(() => {});
    res.json({ backup, backups: SB.listServerBackups(req.g.id), auto: SB.getAutoConfig(req.g.id) });
  }));
  api.put('/server-backups/auto', (req, res) => {
    const auto = SB.setAutoConfig(req.g.id, {
      enabled: req.body?.enabled,
      intervalHours: req.body?.intervalHours,
      keep: req.body?.keep,
    });
    res.json({ ok: true, auto });
  });
  api.get('/server-backups/:id/download', (req, res) => {
    if (!req.access.canEdit) return bad(res, 'Only the server owner or configured admin role can download server backups', 403);
    const loaded = SB.readServerBackup(req.g.id, req.params.id);
    if (!loaded) return bad(res, 'Backup not found', 404);
    const fname = `server-backup-${req.g.id}-${loaded.meta.id}.json`;
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${fname}"` }).send(JSON.stringify(loaded.data, null, 2));
  });
  api.delete('/server-backups/:id', (req, res) => {
    const ok = SB.deleteServerBackup(req.g.id, req.params.id);
    if (!ok) return bad(res, 'Backup not found', 404);
    res.json({ ok: true, backups: SB.listServerBackups(req.g.id) });
  });
  api.post('/server-backups/:id/restore', ah(async (req, res) => {
    const stats = await SB.restoreServerBackup(req.g, req.params.id, {
      clearExisting: !!req.body?.clearExisting,
      safetyBackup: req.body?.safetyBackup !== false,
      restoreMessages: req.body?.restoreMessages !== false,
      restoreEmojis: req.body?.restoreEmojis !== false,
      actorId: req.session.user.id,
    });
    res.json({ ok: true, stats, backups: SB.listServerBackups(req.g.id) });
  }));
  api.post('/server-backups/restore-json', ah(async (req, res) => {
    const snap = req.body?.snapshot;
    if (!snap || typeof snap !== 'object' || !snap.server) return bad(res, 'Invalid backup JSON file');
    if (snap.server.id && String(snap.server.id) !== String(req.g.id)) return bad(res, 'Access denied: this backup belongs to a different server', 403);
    const stats = await SB.restoreSnapshot(req.g, snap, {
      clearExisting: !!req.body?.clearExisting,
      safetyBackup: req.body?.safetyBackup !== false,
      restoreMessages: req.body?.restoreMessages !== false,
      restoreEmojis: req.body?.restoreEmojis !== false,
      actorId: req.session.user.id,
    });
    res.json({ ok: true, stats, backups: SB.listServerBackups(req.g.id) });
  }));

  // ----- voice keep-alive & auto-reconnect -----
  const validVoiceChannel = (g, id) => { const c = g.channels.cache.get(id); return !!c && !!c.isVoiceBased?.(); };
  const voicePayload = (g) => {
    const st = V.getVoiceStatus(g, g.id);
    return {
      config: st.config,
      state: { ...st.state, lastDisconnectReason: humanize(g, st.state.lastDisconnectReason) },
      voiceChannels: [...g.channels.cache.filter((c) => c.isVoiceBased?.()).values()]
        .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
        .map((c) => ({ id: c.id, name: c.name })),
    };
  };

  api.get('/voice', (req, res) => res.json(voicePayload(req.g)));
  api.put('/voice/settings', (req, res) => {
    const g = req.g, b = req.body || {};
    const patch = {};
    if ('channelId' in b) {
      if (b.channelId && !validVoiceChannel(g, b.channelId)) return bad(res, 'That voice channel is not available');
      patch.channelId = b.channelId || null;
    }
    if ('silentFrames' in b) patch.silentFrames = !!b.silentFrames;
    if ('autoReconnect' in b) patch.autoReconnect = !!b.autoReconnect;
    if ('intervalSec' in b) {
      const sec = Number(b.intervalSec);
      if (!Number.isFinite(sec) || sec < V.MIN_INTERVAL_SEC || sec > V.MAX_INTERVAL_SEC) {
        return bad(res, `Interval must be between ${V.MIN_INTERVAL_SEC} and ${V.MAX_INTERVAL_SEC} seconds`);
      }
      patch.intervalSec = sec;
    }
    if ('selfDeaf' in b) patch.selfDeaf = !!b.selfDeaf;
    if ('selfMute' in b) patch.selfMute = !!b.selfMute;
    V.setVoiceConfig(g.id, patch, g);
    res.json(voicePayload(g));
  });
  api.post('/voice/join', ah(async (req, res) => {
    const g = req.g, b = req.body || {};
    const cfg = V.getVoiceConfig(g.id);
    const channelId = b.channelId || cfg.channelId;
    if (!channelId || !validVoiceChannel(g, channelId)) return bad(res, 'Pick an available voice channel first');
    await V.joinChannel(g, channelId);
    res.json(voicePayload(g));
  }));
  api.post('/voice/leave', (req, res) => {
    V.leaveChannel(req.g.id, req.g);
    res.json(voicePayload(req.g));
  });
  api.post('/voice/silent-frame', (req, res) => {
    try {
      const sent = V.sendSilentOpusFrame(req.g.id, req.g);
      res.json({ ...sent, ...voicePayload(req.g) });
    } catch (e) {
      return bad(res, e.message);
    }
  });

  // ----- storage & DB backups -----
  api.get('/storage', (req, res) => {
    const c = (sql) => db.prepare(sql).get(req.g.id).c;
    res.json({
      messages: c('SELECT COUNT(*) c FROM messages WHERE guild_id=? AND ignored=0'), logs: c('SELECT COUNT(*) c FROM logs WHERE guild_id=?'),
      filesBytes: guildFilesBytes(req.g.id), dbBytes: db.dbPath && fs.existsSync(db.dbPath) ? fs.statSync(db.dbPath).size : 0,
      lastBackup: Number(db.getMeta('last_backup') || 0) || null, backups: M.listBackups(),
    });
  });
  api.post('/backup', ah(async (req, res) => res.json({ name: await M.backupNow() })));

  api.get('/stream', (req, res) => {
    const guildId = req.g.id;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    const send = (e) => { if (e.guildId === guildId) res.write(`data: ${JSON.stringify({ ...e, title: humanize(req.g, e.title), summary: humanize(req.g, e.summary) })}\n\n`); };
    const sendVoice = (e) => {
      if (e.guildId === guildId) {
        res.write(`event: voice\ndata: ${JSON.stringify({ ...e, state: { ...e.state, lastDisconnectReason: humanize(req.g, e.state?.lastDisconnectReason) } })}\n\n`);
      }
    };
    L.bus.on('log', send);
    V.bus.on('voice', sendVoice);
    const hb = setInterval(() => res.write(': hb\n\n'), 25000);
    req.on('close', () => { L.bus.off('log', send); V.bus.off('voice', sendVoice); clearInterval(hb); });
  });

  app.get(['/privacy', '/privacy-policy'], (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'privacy.html')));
  app.get(['/terms', '/terms-of-service'], (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'terms.html')));
  app.use('/api', api);
  app.use(express.static(path.join(__dirname, '..', 'public')));
  return app;
}

function start(client) {
  if (!config.clientId || !config.clientSecret) {
    console.warn('Dashboard disabled: set CLIENT_ID and CLIENT_SECRET in .env to turn it on.');
    return null;
  }
  const server = createApp(client).listen(config.port, config.host, () => console.log(`Dashboard: ${config.baseUrl}`));
  server.on('error', (e) => console.error('Dashboard failed to start:', e.message));
  return server;
}

module.exports = { start, createApp };
