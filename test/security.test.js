'use strict';

process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || 'test-token';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key-32-bytes-min';
process.env.GUILD_ID = '';
process.env.GUILD_IDS = '';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { ChannelType, Collection, PermissionFlagsBits } = require('discord.js');

const config = require('../src/config');
const db = require('../src/db');
const util = require('../src/util');
const { checkServerAccess, isOperator, isAllowedUser } = require('../src/access');
const L = require('../src/logger');
const SB = require('../src/serverBackup');
const commands = require('../src/commands');
const { createApp } = require('../src/server');

const TEST_GIDS = ['888000000000000001', '888000000000000002', '888000000000000003'];
const OWNER_ID = '777000000000000001';
const ADMIN_ID = '777000000000000002';
const MANAGE_ONLY_ID = '777000000000000003';
const OUTSIDER_ID = '777000000000000004';
const ADMIN_ROLE_ID = '666000000000000001';

function mkMember(id, { roles = [], manageGuild = false } = {}) {
  const roleCache = new Collection(roles.map((r) => [r, { id: r }]));
  return {
    id,
    displayName: `User_${id.slice(-3)}`,
    user: { id, tag: `User_${id.slice(-3)}#0001`, bot: false },
    roles: { cache: roleCache },
    permissions: {
      has: (bit) => (manageGuild && bit === PermissionFlagsBits.ManageGuild),
    },
  };
}

function createMockGuild({ guildId, ownerId = OWNER_ID } = {}) {
  const sentMessages = [];
  const textChannel = {
    id: `${guildId.slice(0, 10)}11111111`,
    name: 'logs',
    type: ChannelType.GuildText,
    rawPosition: 0,
    isTextBased: () => true,
    isThread: () => false,
    isVoiceBased: () => false,
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => new Collection() },
    async send(payload) {
      const m = { id: `${Date.now()}`, url: 'https://discord.com/channels/1/2/3', payload, async react() {} };
      sentMessages.push(payload);
      return m;
    },
  };

  const members = new Collection([
    [ownerId, mkMember(ownerId, { manageGuild: true })],
    [ADMIN_ID, mkMember(ADMIN_ID, { roles: [ADMIN_ROLE_ID] })],
    [MANAGE_ONLY_ID, mkMember(MANAGE_ONLY_ID, { manageGuild: true })],
  ]);

  const roles = new Collection([
    [guildId, { id: guildId, name: '@everyone', position: 0, managed: false, permissions: { bitfield: 0n }, editable: false, setPermissions: async () => {} }],
    [ADMIN_ROLE_ID, { id: ADMIN_ROLE_ID, name: 'QlogAdmin', position: 1, managed: false, permissions: { bitfield: 0n }, editable: true }],
  ]);

  const channels = new Collection([[textChannel.id, textChannel]]);

  const client = new EventEmitter();
  client.user = { id: '999000000000000001', tag: 'Qlog#0001' };
  client.ws = { status: 0, ping: 25 };
  client.guilds = { cache: new Collection() };

  const guild = {
    id: guildId,
    name: `Test Guild ${guildId.slice(-3)}`,
    ownerId,
    memberCount: 25,
    icon: null,
    client,
    members: {
      cache: members,
      me: { id: client.user.id, permissions: { has: () => true } },
      fetch: async ({ user }) => members.get(user) || null,
    },
    channels: {
      cache: channels,
      fetch: async (id) => channels.get(id) || null,
      create: async (opts) => {
        const created = { ...textChannel, id: `${Date.now()}99`, name: opts.name };
        channels.set(created.id, created);
        return created;
      },
    },
    roles: {
      cache: roles,
      everyone: roles.get(guildId),
      create: async (opts) => {
        const created = { id: `${Date.now()}88`, name: opts.name, editable: true };
        roles.set(created.id, created);
        return created;
      },
    },
    emojis: { cache: new Collection(), create: async () => {} },
    edit: async () => {},
    _textChannel: textChannel,
    _sentMessages: sentMessages,
  };

  client.guilds.cache.set(guildId, guild);
  return guild;
}

function httpReq(port, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body != null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(raw ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {}),
        ...headers,
      },
    }, (res) => {
      let buf = '';
      res.on('data', (d) => { buf += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text: buf, json });
      });
    });
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}

after(() => {
  for (const gid of TEST_GIDS) {
    fs.rmSync(path.join('data', 'server-backups', gid), { recursive: true, force: true });
    fs.rmSync(path.join('data', 'attachments', gid), { recursive: true, force: true });
    db.prepare('DELETE FROM server_backups WHERE guild_id=?').run(gid);
    db.prepare('DELETE FROM channels WHERE guild_id=?').run(gid);
    db.prepare('DELETE FROM ignores WHERE guild_id=?').run(gid);
    db.prepare('DELETE FROM automations WHERE guild_id=?').run(gid);
    db.prepare('DELETE FROM logs WHERE guild_id=?').run(gid);
    db.prepare('DELETE FROM guilds WHERE guild_id=?').run(gid);
  }
});

describe('Zero-Knowledge Hybrid Sealing & SSRF Guards', () => {
  it('seals and unseals data with X25519 + AAD so host ENCRYPTION_KEY alone cannot decrypt', async () => {
    const { publicKey, privateKey } = util.generateBackupKeypair();
    const other = util.generateBackupKeypair();
    const secret = Buffer.from(JSON.stringify({ secretMessage: 'private-guild-data' }), 'utf8');

    const sealed = util.sealBuf(secret, publicKey, `guild:${TEST_GIDS[0]}`);
    assert.equal(util.isSealedBuf(sealed), true);

    assert.throws(() => util.decBuf(sealed), /Unsupported|unable|authenticate/i);
    assert.throws(() => util.unsealBuf(sealed, other.privateKey, `guild:${TEST_GIDS[0]}`));
    assert.throws(() => util.unsealBuf(sealed, privateKey, `guild:${TEST_GIDS[1]}`));

    const decrypted = util.unsealBuf(sealed, privateKey, `guild:${TEST_GIDS[0]}`);
    assert.deepEqual(decrypted, secret);
  });

  it('seals .qbak backups when BACKUP_PUBLIC_KEY is set and requires offline private key to read', async () => {
    const guild = createMockGuild({ guildId: TEST_GIDS[0] });
    const { publicKey, privateKey } = util.generateBackupKeypair();
    const prevKey = config.backupPublicKey;
    config.backupPublicKey = publicKey;
    try {
      const meta = await SB.createServerBackup(guild, { type: 'manual', label: 'zk-test', messagesPerChannel: 0 });
      assert.equal(meta.sealed, true);

      assert.throws(() => SB.readServerBackup(guild.id, meta.id), (e) => e.code === 'SEALED_KEY_REQUIRED');
      assert.throws(() => SB.readServerBackup(guild.id, meta.id, { privateKey: 'invalid-key' }), (e) => e.code === 'SEALED_KEY_INVALID');

      const loaded = SB.readServerBackup(guild.id, meta.id, { privateKey });
      assert.equal(loaded.data.server.id, guild.id);
    } finally {
      config.backupPublicKey = prevKey;
    }
  });

  it('blocks private IPs and non-Discord CDN URLs against SSRF', async () => {
    assert.equal(util.isPrivateIp('127.0.0.1'), true);
    assert.equal(util.isPrivateIp('10.1.2.3'), true);
    assert.equal(util.isPrivateIp('169.254.169.254'), true);
    assert.equal(util.isPrivateIp('172.16.5.4'), true);
    assert.equal(util.isPrivateIp('192.168.1.10'), true);
    assert.equal(util.isPrivateIp('::1'), true);
    assert.equal(util.isPrivateIp('::ffff:127.0.0.1'), true);
    assert.equal(util.isPrivateIp('104.16.0.1'), false);

    assert.equal(await util.isSafeDiscordCdnUrl('http://127.0.0.1:3000/secret'), false);
    assert.equal(await util.isSafeDiscordCdnUrl('https://169.254.169.254/latest/meta-data/'), false);
    assert.equal(await util.isSafeDiscordCdnUrl('https://evil.example/payload.png'), false);
    assert.equal(await util.isSafeDiscordCdnUrl('file:///etc/passwd'), false);
  });
});

describe('Strict Multi-Tenant RBAC, Operator Isolation & CSRF', () => {
  it('blocks ManageGuild-only members from reading logs/backups and isolates host DB ops to operators', async () => {
    const guild = createMockGuild({ guildId: TEST_GIDS[1] });
    db.getGuild(guild.id);
    db.prepare('UPDATE guilds SET admin_role_id=? WHERE guild_id=?').run(ADMIN_ROLE_ID, guild.id);

    const rManage = await checkServerAccess(guild.client, MANAGE_ONLY_ID, guild.id);
    assert.equal(rManage.allowed, false);
    assert.equal(rManage.code, 403);

    const rAdmin = await checkServerAccess(guild.client, ADMIN_ID, guild.id, { requireEdit: true });
    assert.equal(rAdmin.allowed, true);
    assert.equal(rAdmin.role, 'admin');

    const rOutsider = await checkServerAccess(guild.client, OUTSIDER_ID, guild.id);
    assert.equal(rOutsider.allowed, false);
    assert.equal(rOutsider.code, 403);

    const app = createApp(guild.client);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    try {
      app.locals.sessions.set('sid-manage', { user: { id: MANAGE_ONLY_ID, name: 'Mod' }, userGuildIds: new Set([guild.id]), exp: Date.now() + 60_000 });
      app.locals.sessions.set('sid-owner', { user: { id: OWNER_ID, name: 'Owner' }, userGuildIds: new Set([guild.id]), exp: Date.now() + 60_000 });

      const baseHost = (() => { try { return new URL(config.baseUrl).host; } catch { return 'localhost:3000'; } })();
      const hManage = { Host: baseHost, Cookie: 'sid=sid-manage', 'X-Guild-Id': guild.id };
      const hOwner = { Host: baseHost, Cookie: 'sid=sid-owner', 'X-Guild-Id': guild.id, 'X-Dash': '1' };

      assert.equal((await httpReq(port, 'GET', '/api/logs', { headers: hManage })).status, 403);
      assert.equal((await httpReq(port, 'GET', '/api/export', { headers: hManage })).status, 403);
      assert.equal((await httpReq(port, 'GET', '/api/server-backups', { headers: hManage })).status, 403);

      const stNonOp = await httpReq(port, 'GET', '/api/storage', { headers: hOwner });
      assert.equal(stNonOp.status, 200);
      assert.equal('dbBytes' in stNonOp.json, false);
      assert.equal('backups' in stNonOp.json, false);

      assert.equal((await httpReq(port, 'POST', '/api/backup', { headers: hOwner })).status, 403);

      const prevOps = [...config.operatorUserIds];
      config.operatorUserIds.push(OWNER_ID);
      try {
        assert.equal(isOperator(OWNER_ID), true);
        const stOp = await httpReq(port, 'GET', '/api/storage', { headers: hOwner });
        assert.equal(stOp.status, 200);
        assert.equal(stOp.json.isOperator, true);
        assert.equal('dbBytes' in stOp.json, true);
      } finally {
        config.operatorUserIds.splice(0, config.operatorUserIds.length, ...prevOps);
      }

      // Healthcheck exposes no guild or user info
      const hz = await httpReq(port, 'GET', '/healthz', { headers: { Host: baseHost } });
      assert.equal(hz.status, 200);
      assert.equal(hz.json.ok, true);
      assert.equal('guilds' in hz.json, false);
    } finally {
      server.close();
    }
  });

  it('enforces OAuth state cookie binding, POST logout, CSRF headers/Origin, and restore-json validation', async () => {
    const guild = createMockGuild({ guildId: TEST_GIDS[2] });
    const app = createApp(guild.client);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const baseHost = (() => { try { return new URL(config.baseUrl).host; } catch { return 'localhost:3000'; } })();

    try {
      // Login sets st cookie, callback without st cookie is rejected
      const loginRes = await httpReq(port, 'GET', '/auth/login', { headers: { Host: baseHost } });
      assert.equal(loginRes.status, 302);
      const loc = new URL(loginRes.headers.location);
      const state = loc.searchParams.get('state');
      const cbNoCookie = await httpReq(port, 'GET', `/auth/callback?code=abc&state=${state}`, { headers: { Host: baseHost } });
      assert.equal(cbNoCookie.status, 400);
      assert.match(cbNoCookie.text, /mismatch/i);

      // Session + CSRF checks
      app.locals.sessions.set('sid-csrf', { user: { id: OWNER_ID, name: 'Owner' }, userGuildIds: new Set([guild.id]), exp: Date.now() + 60_000 });
      const hBase = { Host: baseHost, Cookie: 'sid=sid-csrf', 'X-Guild-Id': guild.id };

      // Missing X-Dash
      assert.equal((await httpReq(port, 'PUT', '/api/format', { headers: hBase, body: { format: 'embed' } })).status, 403);
      // Mismatched Origin
      assert.equal((await httpReq(port, 'PUT', '/api/format', {
        headers: { ...hBase, 'X-Dash': '1', Origin: 'https://attacker.example' },
        body: { format: 'embed' },
      })).status, 403);

      // Missing snap.server.id or wrong guildId rejected
      assert.equal((await httpReq(port, 'POST', '/api/server-backups/restore-json', {
        headers: { ...hBase, 'X-Dash': '1' },
        body: { snapshot: { server: { name: 'Spoof' } } },
      })).status, 403);
      assert.equal((await httpReq(port, 'POST', '/api/server-backups/restore-json', {
        headers: { ...hBase, 'X-Dash': '1' },
        body: { snapshot: { server: { id: TEST_GIDS[0], name: 'Other' } } },
      })).status, 403);

      // Valid restore-json validates botConfig & ignores remote URLs
      const okRestore = await httpReq(port, 'POST', '/api/server-backups/restore-json', {
        headers: { ...hBase, 'X-Dash': '1' },
        body: {
          safetyBackup: false,
          restoreMessages: false,
          restoreEmojis: true,
          snapshot: {
            server: { id: guild.id, name: 'Valid' },
            emojis: [{ name: 'bad', url: 'http://127.0.0.1:8080/ssrf.png' }],
            botConfig: {
              format: 'invalid_format',
              automations: [
                { name: 'bad-action', event: '*', action: 'exec_shell' },
                { name: 'valid-flag', event: 'message_delete', action: 'flag', contains: 'hello' },
              ],
            },
          },
        },
      });
      assert.equal(okRestore.status, 200);
      assert.equal(okRestore.json.stats.emojisCreated, 0);
      const autos = db.prepare('SELECT * FROM automations WHERE guild_id=?').all(guild.id);
      assert.equal(autos.length, 1);
      assert.equal(autos[0].name, 'valid-flag');

      // GET /auth/logout must NOT revoke session; POST /auth/logout with X-Dash does
      await httpReq(port, 'GET', '/auth/logout', { headers: hBase });
      assert.equal((await httpReq(port, 'GET', '/api/me', { headers: hBase })).status, 200);

      const postOut = await httpReq(port, 'POST', '/auth/logout', { headers: { Host: baseHost, Cookie: 'sid=sid-csrf', 'X-Dash': '1' } });
      assert.equal(postOut.status, 200);
      assert.equal((await httpReq(port, 'GET', '/api/me', { headers: hBase })).status, 401);
    } finally {
      server.close();
    }
  });

  it('enforces ALLOWED_USER_IDS allowlist when configured', () => {
    const prev = [...config.allowedUserIds];
    config.allowedUserIds.splice(0, config.allowedUserIds.length, OWNER_ID);
    try {
      assert.equal(isAllowedUser(OWNER_ID), true);
      assert.equal(isAllowedUser(ADMIN_ID), false);
    } finally {
      config.allowedUserIds.splice(0, config.allowedUserIds.length, ...prev);
    }
  });
});

describe('Core Functional Logging, Markdown Sanitization & Slash Commands', () => {
  it('logs events, sanitizes masked Markdown links, and enforces command permissions', async () => {
    const guild = createMockGuild({ guildId: TEST_GIDS[0] });
    db.getGuild(guild.id);
    db.prepare('INSERT OR REPLACE INTO channels(guild_id, category, channel_id, enabled) VALUES (?,?,?,1)')
      .run(guild.id, 'messages', guild._textChannel.id);

    const res = await L.log(guild, {
      category: 'messages',
      event: 'message_delete',
      title: 'Message Deleted',
      description: 'Check [this safe link](https://phish.example/steal)',
      userId: OWNER_ID,
      channelId: guild._textChannel.id,
    });
    assert.equal(res.status, 'delivered');
    const embedDesc = guild._sentMessages.at(-1).embeds[0].data.description;
    assert.match(embedDesc, /\[this safe link\]\(<https:\/\/phish\.example\/steal>\)/);

    const replies = [];
    const mkSlash = (userId, cmd, sub) => ({
      guild,
      guildId: guild.id,
      client: guild.client,
      user: { id: userId },
      member: guild.members.cache.get(userId),
      commandName: cmd,
      isChatInputCommand: () => true,
      isButton: () => false,
      options: {
        getSubcommand: () => sub,
        getChannel: () => guild._textChannel,
      },
      async reply(p) { replies.push(p); },
    });

    await commands.handle(mkSlash(MANAGE_ONLY_ID, 'logging', 'setup'));
    assert.match(replies.at(-1).content, /🔒/);

    await commands.handle(mkSlash(OWNER_ID, 'logging', 'setup'));
    assert.match(replies.at(-1).content, /All logs now go to/);
  });
});

describe('Hardening Edge Cases: IPv6 SSRF, Rate Limits, Generic Errors & Local Backup Round-Trip', () => {
  it('blocks link-local, unique-local and hex IPv4-mapped IPv6 addresses', () => {
    for (const ip of ['fe80::1', 'febf::1', 'fc00::1', 'fd12:3456::1', '::ffff:7f00:1', '::ffff:a00:1', '::ffff:a9fe:a9fe']) {
      assert.equal(util.isPrivateIp(ip), true, `${ip} must be treated as private`);
    }
    for (const ip of ['2606:4700::1111', '::ffff:808:808', '8.8.8.8']) {
      assert.equal(util.isPrivateIp(ip), false, `${ip} must be treated as public`);
    }
  });

  it('rate-limits /auth/login with 429 and never leaks internal error text on 500', async () => {
    const guild = createMockGuild({ guildId: TEST_GIDS[1] });
    const app = createApp(guild.client);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const baseHost = (() => { try { return new URL(config.baseUrl).host; } catch { return 'localhost:3000'; } })();
    const origList = SB.listServerBackups;
    try {
      let last = null;
      for (let i = 0; i < 40; i++) {
        last = await httpReq(port, 'GET', '/auth/login', { headers: { Host: baseHost } });
        if (last.status === 429) break;
      }
      assert.equal(last.status, 429);

      app.locals.sessions.set('sid-500', { user: { id: OWNER_ID, name: 'Owner' }, userGuildIds: new Set([guild.id]), exp: Date.now() + 60_000 });
      SB.listServerBackups = () => { throw new Error('SECRET-INTERNAL-PATH /srv/qlog/data/db.sqlite'); };
      const origErr = console.error;
      console.error = () => {};
      let r;
      try {
        r = await httpReq(port, 'GET', '/api/server-backups', { headers: { Host: baseHost, Cookie: 'sid=sid-500', 'X-Guild-Id': guild.id } });
      } finally {
        console.error = origErr;
      }
      assert.equal(r.status, 500);
      assert.equal(r.json.error, 'Internal server error');
      assert.doesNotMatch(r.text, /SECRET-INTERNAL-PATH|db\.sqlite|\bat .*\.js:\d+/);

      // Malformed JSON bodies get a generic 400, not a stack trace
      const rawBad = await new Promise((resolve, reject) => {
        const body = '{"broken":';
        const req = http.request({
          hostname: '127.0.0.1', port, path: '/api/format', method: 'PUT',
          headers: { Host: baseHost, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, text: t })); });
        req.on('error', reject);
        req.end(body);
      });
      assert.equal(rawBad.status, 400);
      assert.doesNotMatch(rawBad.text, /SyntaxError|node_modules|\bat .*\.js:\d+/);
    } finally {
      SB.listServerBackups = origList;
      server.close();
    }
  });

  it('creates, lists, reads and deletes unsealed local backups, bound to the owning guild', async () => {
    const guild = createMockGuild({ guildId: TEST_GIDS[2] });
    const prevKey = config.backupPublicKey;
    config.backupPublicKey = null;
    try {
      const meta = await SB.createServerBackup(guild, { type: 'manual', label: 'local-roundtrip', messagesPerChannel: 0 });
      assert.equal(meta.sealed, false);

      const listed = SB.listServerBackups(guild.id);
      assert.ok(listed.some((b) => b.id === meta.id && b.sealed === false));
      assert.equal(listed.every((b) => b.file_path === undefined), true, 'file paths must not leak to the API');

      const loaded = SB.readServerBackup(guild.id, meta.id);
      assert.equal(loaded.data.server.id, guild.id);

      // A different guild can never read this backup by id
      assert.equal(SB.readServerBackup(TEST_GIDS[0], meta.id), null);

      assert.equal(SB.deleteServerBackup(guild.id, meta.id), true);
      assert.equal(SB.readServerBackup(guild.id, meta.id), null);
    } finally {
      config.backupPublicKey = prevKey;
    }
  });

  it('serves /invite as a redirect to the Discord authorize link for the Developer Portal custom URL', async () => {
    const prevId = config.clientId;
    config.clientId = '123456789012345678';
    const guild = createMockGuild({ guildId: TEST_GIDS[1] });
    const app = createApp(guild.client);
    config.clientId = prevId;
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const { port } = server.address();
      const baseHost = (() => { try { return new URL(config.baseUrl).host; } catch { return 'localhost:3000'; } })();
      const r = await httpReq(port, 'GET', '/invite', { headers: { Host: baseHost } });
      assert.equal(r.status, 302);
      assert.match(r.headers.location, /^https:\/\/discord\.com\/oauth2\/authorize\?client_id=123456789012345678&scope=bot%20applications\.commands&permissions=\d+$/);
    } finally {
      server.close();
    }
  });

});
