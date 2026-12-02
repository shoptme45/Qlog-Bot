'use strict';

process.env.DISCORD_TOKEN = process.env.DISCORD_TOKEN || 'test-token';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key-32-bytes-min';
process.env.GUILD_ID = '';
process.env.GUILD_IDS = '';

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const http = require('http');
const { DatabaseSync } = require('node:sqlite');
const { AuditLogEvent, ChannelType, Collection, Events, PermissionFlagsBits } = require('discord.js');

const voiceSingleton = require('../src/voice');
const { createVoiceManager } = voiceSingleton;
const db = require('../src/db');
const events = require('../src/events');
const commands = require('../src/commands');
const config = require('../src/config');
const { createApp } = require('../src/server');

function createTestDb() {
  const mem = new DatabaseSync(':memory:');
  mem.exec(`
    CREATE TABLE guilds(
      guild_id TEXT PRIMARY KEY,
      format TEXT DEFAULT 'qlog',
      admin_role_id TEXT,
      auto_backup_enabled INTEGER DEFAULT 1,
      auto_backup_hours INTEGER DEFAULT 24,
      auto_backup_keep INTEGER DEFAULT 7,
      last_server_backup INTEGER DEFAULT 0,
      voice_channel_id TEXT,
      voice_silent_frames INTEGER DEFAULT 1,
      voice_auto_reconnect INTEGER DEFAULT 1,
      voice_interval_sec INTEGER DEFAULT 20,
      voice_self_deaf INTEGER DEFAULT 1,
      voice_self_mute INTEGER DEFAULT 0,
      voice_active INTEGER DEFAULT 0
    );
  `);
  mem.getGuild = (id) => {
    mem.prepare('INSERT OR IGNORE INTO guilds(guild_id) VALUES (?)').run(id);
    return mem.prepare('SELECT * FROM guilds WHERE guild_id=?').get(id);
  };
  return mem;
}

function createMockVoiceLib() {
  const VoiceConnectionStatus = {
    Connecting: 'connecting',
    Destroyed: 'destroyed',
    Disconnected: 'disconnected',
    Ready: 'ready',
    Signalling: 'signalling',
  };
  const VoiceConnectionDisconnectReason = {
    WebSocketClose: 0,
    AdapterUnavailable: 1,
    EndpointRemoved: 2,
    Manual: 3,
  };
  const connections = [];

  class MockConnection extends EventEmitter {
    constructor(joinConfig) {
      super();
      this.joinConfig = { ...joinConfig };
      this.state = { status: VoiceConnectionStatus.Signalling };
      this.playedPackets = [];
      this.speakingCalls = [];
      this.rejoinCalls = [];
      this.destroyCalls = [];
      this.ping = { ws: 42, udp: 18 };
    }
    setStatus(nextState) {
      const prev = this.state;
      this.state = nextState;
      this.emit('stateChange', prev, nextState);
    }
    playOpusPacket(buf) {
      this.playedPackets.push(Buffer.from(buf));
      return true;
    }
    setSpeaking(val) {
      this.speakingCalls.push(val);
      return true;
    }
    rejoin(cfg) {
      if (this.state.status === VoiceConnectionStatus.Destroyed) return false;
      this.rejoinCalls.push(cfg);
      this.setStatus({ status: VoiceConnectionStatus.Signalling });
      return true;
    }
    destroy(adapterAvailable = true) {
      if (this.state.status === VoiceConnectionStatus.Destroyed) return;
      this.destroyCalls.push(adapterAvailable);
      this.setStatus({ status: VoiceConnectionStatus.Destroyed });
    }
  }

  return {
    VoiceConnectionStatus,
    VoiceConnectionDisconnectReason,
    connections,
    joinVoiceChannel(opts) {
      const conn = new MockConnection(opts);
      connections.push(conn);
      return conn;
    },
  };
}

function createMockGuild({
  guildId = '111111111111111111',
  botId = '999999999999999999',
  ownerId = '222222222222222222',
  voiceChannelId = '333333333333333333',
  hasConnect = true,
  hasAuditLog = true,
  auditEntries = [],
} = {}) {
  const voiceChannels = new Map();
  if (voiceChannelId) {
    voiceChannels.set(voiceChannelId, {
      id: voiceChannelId,
      name: 'Lounge',
      type: ChannelType.GuildVoice,
      rawPosition: 0,
      isVoiceBased: () => true,
      isTextBased: () => false,
      permissionsFor: () => ({
        has: (perm) => (perm === PermissionFlagsBits.Connect ? hasConnect : true),
      }),
    });
  }
  const textChannelId = '444444444444444444';
  const textChannel = {
    id: textChannelId,
    name: 'voice-logs',
    type: ChannelType.GuildText,
    rawPosition: 1,
    isVoiceBased: () => false,
    isTextBased: () => true,
    isThread: () => false,
    sent: [],
    permissionsFor: () => ({ has: () => true }),
    async send(payload) { this.sent.push(payload); return { id: '555555555555555555', url: 'https://discord.com/channels/1/2/3' }; },
  };
  const allChannels = new Collection([...voiceChannels, [textChannelId, textChannel]]);

  const guild = {
    id: guildId,
    name: 'Test Guild',
    ownerId,
    memberCount: 10,
    icon: null,
    voiceAdapterCreator: () => ({ sendPayload: () => true, destroy: () => {} }),
    channels: {
      cache: allChannels,
      async fetch(id) { return allChannels.get(id) || null; },
    },
    roles: { cache: new Collection([[guildId, { id: guildId, name: '@everyone', managed: false, position: 0 }]]) },
    members: {
      cache: new Collection([
        [ownerId, { id: ownerId, displayName: 'Owner', roles: { cache: new Collection() }, permissions: { has: () => true }, voice: { channelId: voiceChannelId } }],
      ]),
      me: {
        id: botId,
        permissions: { has: (p) => (p === PermissionFlagsBits.ViewAuditLog ? hasAuditLog : true) },
        voice: { channelId: null },
      },
      async fetch({ user }) { return guild.members.cache.get(user) || null; },
    },
    client: { user: { id: botId, tag: 'Qlog#0001' }, guilds: { cache: new Map() }, ws: { status: 0, ping: 25 } },
    async fetchAuditLogs() {
      return { entries: new Map(auditEntries.map((e) => [e.id, e])) };
    },
    _setAuditEntries(next) { auditEntries = next; },
    _textChannel: textChannel,
  };
  guild.client.guilds.cache.set(guildId, guild);
  return guild;
}

const TEST_GUILD_IDS = ['888000000000000001', '888000000000000002', '888000000000000003'];
after(() => {
  for (const gid of TEST_GUILD_IDS) {
    voiceSingleton.cleanupGuild(gid);
    db.prepare('DELETE FROM logs WHERE guild_id=?').run(gid);
    db.prepare('DELETE FROM channels WHERE guild_id=?').run(gid);
    db.prepare('DELETE FROM guilds WHERE guild_id=?').run(gid);
  }
});

describe('Voice Manager — Silent Opus Frames & Auto-Reconnect', () => {
  let memDb, mockVoice, mgr, guild;

  beforeEach(() => {
    memDb = createTestDb();
    mockVoice = createMockVoiceLib();
    mgr = createVoiceManager({
      db: memDb,
      voice: mockVoice,
      sleep: async () => {},
      auditDelayMs: 5,
      auditFreshMs: 15000,
      handshakeTimeoutMs: 5000,
      reconnectBaseMs: 20,
      reconnectMaxMs: 60,
      speakingResetMs: 15,
    });
    guild = createMockGuild();
  });

  it('sends valid 3-byte silent Opus frames on demand and resets speaking state', async () => {
    await mgr.joinChannel(guild, '333333333333333333');
    const conn = mockVoice.connections[0];
    assert.throws(() => mgr.sendSilentOpusFrame(guild.id, guild), /not connected/i);

    conn.setStatus({ status: 'ready' });
    const res = mgr.sendSilentOpusFrame(guild.id, guild);
    assert.equal(res.ok, true);
    assert.equal(res.framesSent, 1);
    assert.equal(conn.playedPackets.length, 1);
    assert.deepEqual(conn.playedPackets[0], Buffer.from([0xf8, 0xff, 0xfe]));

    await new Promise((r) => setTimeout(r, 30));
    assert.ok(conn.speakingCalls.includes(false));
    mgr.cleanupGuild(guild.id);
  });

  it('clamps intervalSec between 5 and 120 and respects toggle off', async () => {
    const c1 = mgr.setVoiceConfig(guild.id, { intervalSec: 1, silentFrames: true });
    assert.equal(c1.intervalSec, 5);
    const c2 = mgr.setVoiceConfig(guild.id, { intervalSec: 999 });
    assert.equal(c2.intervalSec, 120);
    const c3 = mgr.setVoiceConfig(guild.id, { intervalSec: 'invalid' });
    assert.equal(c3.intervalSec, 120);

    await mgr.joinChannel(guild, '333333333333333333');
    mockVoice.connections[0].setStatus({ status: 'ready' });
    assert.ok(mgr.getSession(guild.id).silentTimer);

    mgr.setVoiceConfig(guild.id, { silentFrames: false });
    assert.equal(mgr.getSession(guild.id).silentTimer, null);
    mgr.cleanupGuild(guild.id);
  });

  it('skips auto-reconnect on close code 4014 when Audit Log shows moderator disconnected the bot (targetId match)', async () => {
    await mgr.joinChannel(guild, '333333333333333333');
    const conn = mockVoice.connections[0];
    conn.setStatus({ status: 'ready' });

    guild._setAuditEntries([
      {
        id: 'audit-1',
        action: AuditLogEvent.MemberDisconnect,
        executorId: '777777777777777777',
        targetId: guild.client.user.id,
        createdTimestamp: Date.now(),
        extra: { count: 1, channel: { id: '333333333333333333' } },
      },
    ]);

    conn.setStatus({ status: 'disconnected', reason: 0, closeCode: 4014 });
    await new Promise((r) => setTimeout(r, 40));

    const st = mgr.getVoiceStatus(guild, guild.id);
    assert.equal(st.state.status, 'disconnected');
    assert.equal(st.state.modDisconnected, true);
    assert.equal(conn.rejoinCalls.length, 0);
    assert.equal(mockVoice.connections.length, 1);
    assert.equal(memDb.getGuild(guild.id).voice_active, 0);
    mgr.cleanupGuild(guild.id);
  });

  it('skips auto-reconnect on close code 4014 when aggregated Audit Log entry count increments', async () => {
    guild._setAuditEntries([
      {
        id: 'audit-agg-1',
        action: AuditLogEvent.MemberDisconnect,
        executorId: '777777777777777777',
        targetId: null,
        createdTimestamp: Date.now() - 120_000,
        extra: { count: 2 },
      },
    ]);

    await mgr.joinChannel(guild, '333333333333333333');
    const conn = mockVoice.connections[0];
    conn.setStatus({ status: 'ready' });

    guild._setAuditEntries([
      {
        id: 'audit-agg-1',
        action: AuditLogEvent.MemberDisconnect,
        executorId: '777777777777777777',
        targetId: null,
        createdTimestamp: Date.now() - 120_000,
        extra: { count: 3 },
      },
    ]);

    conn.setStatus({ status: 'disconnected', reason: 0, closeCode: 4014 });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(mgr.getVoiceStatus(guild, guild.id).state.modDisconnected, true);
    assert.equal(conn.rejoinCalls.length, 0);
    mgr.cleanupGuild(guild.id);
  });

  it('auto-reconnects on close code 4014 when Audit Log has no moderator disconnect (voice server/network drop)', async () => {
    guild._setAuditEntries([
      {
        id: 'audit-other',
        action: AuditLogEvent.MemberDisconnect,
        executorId: '777777777777777777',
        targetId: '666666666666666666',
        createdTimestamp: Date.now(),
        extra: { count: 1 },
      },
    ]);

    await mgr.joinChannel(guild, '333333333333333333');
    const conn = mockVoice.connections[0];
    conn.setStatus({ status: 'ready' });

    conn.setStatus({ status: 'disconnected', reason: 0, closeCode: 4014 });
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(conn.rejoinCalls.length, 1);
    assert.equal(conn.rejoinCalls[0].channelId, '333333333333333333');

    conn.setStatus({ status: 'ready' });
    assert.equal(mgr.getVoiceStatus(guild, guild.id).state.reconnectAttempts, 0);
    assert.equal(mgr.getVoiceStatus(guild, guild.id).state.status, 'ready');
    mgr.cleanupGuild(guild.id);
  });

  it('auto-reconnects on EndpointRemoved and AdapterUnavailable drops', async () => {
    await mgr.joinChannel(guild, '333333333333333333');
    const conn = mockVoice.connections[0];
    conn.setStatus({ status: 'ready' });

    conn.setStatus({ status: 'disconnected', reason: mockVoice.VoiceConnectionDisconnectReason.EndpointRemoved });
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(conn.rejoinCalls.length, 1);
    assert.match(mgr.getVoiceStatus(guild, guild.id).state.lastDisconnectReason, /endpoint removed/i);
    mgr.cleanupGuild(guild.id);
  });

  it('skips auto-reconnect on close code 4014 when autoReconnect is disabled or channel deleted', async () => {
    await mgr.joinChannel(guild, '333333333333333333', { autoReconnect: false });
    const conn = mockVoice.connections[0];
    conn.setStatus({ status: 'ready' });

    conn.setStatus({ status: 'disconnected', reason: 0, closeCode: 4014 });
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(conn.rejoinCalls.length, 0);
    assert.equal(mgr.getVoiceStatus(guild, guild.id).state.status, 'disconnected');

    mgr.setVoiceConfig(guild.id, { autoReconnect: true });
    await mgr.joinChannel(guild, '333333333333333333');
    const conn2 = mockVoice.connections[1];
    conn2.setStatus({ status: 'ready' });
    guild.channels.cache.delete('333333333333333333');

    conn2.setStatus({ status: 'disconnected', reason: 0, closeCode: 4014 });
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(conn2.rejoinCalls.length, 0);
    assert.match(mgr.getVoiceStatus(guild, guild.id).state.lastDisconnectReason, /no longer exists/i);
    mgr.cleanupGuild(guild.id);
  });

  it('does not reconnect after manual leaveChannel()', async () => {
    await mgr.joinChannel(guild, '333333333333333333');
    const conn = mockVoice.connections[0];
    conn.setStatus({ status: 'ready' });

    mgr.leaveChannel(guild.id, guild);
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(conn.rejoinCalls.length, 0);
    assert.equal(mgr.getVoiceStatus(guild, guild.id).state.status, 'disconnected');
    assert.equal(memDb.getGuild(guild.id).voice_active, 0);
    mgr.cleanupGuild(guild.id);
  });

  it('rejects joining a channel when Connect permission is missing and restores active guilds on startup', async () => {
    const noPermGuild = createMockGuild({ hasConnect: false });
    await assert.rejects(() => mgr.joinChannel(noPermGuild, '333333333333333333'), /Missing Connect permission/);

    memDb.getGuild(guild.id);
    memDb.prepare('UPDATE guilds SET voice_channel_id=?, voice_active=1, voice_auto_reconnect=1 WHERE guild_id=?')
      .run('333333333333333333', guild.id);
    await mgr.restoreVoiceConnections(guild.client);
    assert.equal(mockVoice.connections.length, 1);
    assert.equal(mockVoice.connections[0].joinConfig.channelId, '333333333333333333');
    mgr.cleanupGuild(guild.id);
  });

  it('schedules reconnect when voice handshake times out', async () => {
    const fastMgr = createVoiceManager({
      db: memDb,
      voice: mockVoice,
      sleep: async () => {},
      handshakeTimeoutMs: 25,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
    });
    await fastMgr.joinChannel(guild, '333333333333333333');
    const conn = mockVoice.connections[0];
    assert.equal(conn.state.status, 'signalling');

    await new Promise((r) => setTimeout(r, 70));
    assert.ok(conn.rejoinCalls.length >= 1, 'handshake timeout triggered rejoin');
    fastMgr.cleanupGuild(guild.id);
  });
});

describe('VoiceStateUpdate Log Exclusion', () => {
  it('excludes the bot own VoiceStateUpdate events from the Voice Log channel while keeping member events', async () => {
    const gid = TEST_GUILD_IDS[0];
    const mockClient = new EventEmitter();
    mockClient.user = { id: '999999999999999999', tag: 'Qlog#0001' };

    const guild = createMockGuild({ guildId: gid, botId: '999999999999999999' });
    db.getGuild(gid);
    db.prepare('INSERT OR REPLACE INTO channels(guild_id, category, channel_id, enabled) VALUES (?,?,?,1)')
      .run(gid, 'voice', guild._textChannel.id);

    events.register(mockClient);

    mockClient.emit(Events.VoiceStateUpdate, { guild, id: '999999999999999999', channelId: null }, { guild, id: '999999999999999999', channelId: '333333333333333333' });
    mockClient.emit(Events.VoiceStateUpdate, { guild, id: '999999999999999999', channelId: '333333333333333333' }, { guild, id: '999999999999999999', channelId: null });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(guild._textChannel.sent.length, 0);

    mockClient.emit(Events.VoiceStateUpdate, { guild, id: '222222222222222222', channelId: null }, { guild, id: '222222222222222222', channelId: '333333333333333333' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(guild._textChannel.sent.length, 1);
  });
});

describe('/voice Slash Command & Interactive Panel', () => {
  it('defines /voice command with subcommands and builds interactive button panel', () => {
    const voiceDef = commands.defs.find((d) => d.name === 'voice');
    assert.ok(voiceDef, '/voice command definition exists');
    const subs = voiceDef.options.map((o) => o.name);
    assert.deepEqual(subs, ['panel', 'join', 'leave', 'silent', 'reconnect', 'status']);

    const gid = TEST_GUILD_IDS[1];
    const guild = createMockGuild({ guildId: gid });
    const panel = commands.buildVoicePanel(guild);
    assert.equal(panel.embeds.length, 1);
    assert.equal(panel.components.length, 2);
    const ids = panel.components.flatMap((r) => r.components.map((b) => b.data.custom_id));
    assert.deepEqual(ids, [
      'qlog:voice:toggle_silent',
      'qlog:voice:send_silent',
      'qlog:voice:toggle_reconnect',
      'qlog:voice:join_user',
      'qlog:voice:leave',
      'qlog:voice:refresh',
    ]);
  });

  it('handles /voice silent, /voice reconnect, and button interactions with access checks', async () => {
    const gid = TEST_GUILD_IDS[1];
    const guild = createMockGuild({ guildId: gid, ownerId: '222222222222222222' });
    const replies = [];
    const mkInteraction = ({ userId = '222222222222222222', sub, booleans = {}, ints = {}, customId } = {}) => ({
      guild,
      guildId: gid,
      client: guild.client,
      user: { id: userId },
      member: guild.members.cache.get(userId) || { id: userId, roles: { cache: new Map() }, permissions: { has: () => false } },
      commandName: 'voice',
      isChatInputCommand: () => !customId,
      isButton: () => !!customId,
      customId,
      options: {
        getSubcommand: () => sub,
        getBoolean: (k) => (k in booleans ? booleans[k] : null),
        getInteger: (k) => (k in ints ? ints[k] : null),
        getChannel: () => null,
      },
      async reply(p) { replies.push({ type: 'reply', p }); },
      async update(p) { replies.push({ type: 'update', p }); },
    });

    await commands.handle(mkInteraction({ userId: '666666666666666666', sub: 'reconnect', booleans: { enabled: false } }));
    assert.match(replies.at(-1).p.content, /🔒/);

    await commands.handle(mkInteraction({ sub: 'reconnect', booleans: { enabled: false } }));
    assert.match(replies.at(-1).p.content, /Auto-reconnect is now \*\*OFF\*\*/);

    await commands.handle(mkInteraction({ customId: 'qlog:voice:toggle_silent' }));
    const btnLabels = replies.at(-1).p.components[0].components.map((b) => b.data.label);
    assert.ok(btnLabels.includes('Silent Frames: OFF'));

    await commands.handle(mkInteraction({ customId: 'qlog:voice:send_silent' }));
    assert.match(replies.at(-1).p.content, /not connected/i);
  });
});

describe('Dashboard Voice API Routes & Legal Pages', () => {
  it('serves GET /api/voice, PUT /api/voice/settings, POST /api/voice/silent-frame, /api/config, and /privacy /terms', async () => {
    const gid = TEST_GUILD_IDS[2];
    const guild = createMockGuild({ guildId: gid, ownerId: '222222222222222222' });
    const app = createApp(guild.client);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const sid = 'test-session-id';
    app.locals.sessions.set(sid, {
      user: { id: '222222222222222222', name: 'Owner', avatar: null },
      userGuildIds: new Set([gid]),
      exp: Date.now() + 60_000,
    });

    const baseHost = (() => { try { return new URL(config.baseUrl).host; } catch { return null; } })();
    const reqRaw = (method, urlPath, body) => new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          ...(baseHost ? { Host: baseHost } : {}),
          Cookie: `sid=${sid}`,
          'X-Guild-Id': gid,
          'X-Dash': '1',
          Connection: 'close',
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      }, (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode, raw }));
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
    const reqJson = async (method, urlPath, body) => {
      const r = await reqRaw(method, urlPath, body);
      return { status: r.status, body: JSON.parse(r.raw || '{}') };
    };

    try {
      const cfgRes = await reqJson('GET', '/api/config');
      assert.equal(cfgRes.status, 200);
      assert.equal(cfgRes.body.guild.voiceChannels.length, 1);

      const getRes = await reqJson('GET', '/api/voice');
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body.voiceChannels.length, 1);

      const badInt = await reqJson('PUT', '/api/voice/settings', { intervalSec: 2 });
      assert.equal(badInt.status, 400);

      const badChan = await reqJson('PUT', '/api/voice/settings', { channelId: '444444444444444444' });
      assert.equal(badChan.status, 400);

      const okPut = await reqJson('PUT', '/api/voice/settings', {
        channelId: '333333333333333333',
        silentFrames: true,
        intervalSec: 30,
        autoReconnect: true,
      });
      assert.equal(okPut.status, 200);
      assert.equal(okPut.body.config.intervalSec, 30);
      assert.equal(okPut.body.config.channelId, '333333333333333333');

      const notReadyFrame = await reqJson('POST', '/api/voice/silent-frame', {});
      assert.equal(notReadyFrame.status, 400);
      assert.match(notReadyFrame.body.error, /not connected/i);

      const leaveRes = await reqJson('POST', '/api/voice/leave', {});
      assert.equal(leaveRes.status, 200);
      assert.equal(leaveRes.body.state.status, 'disconnected');

      const privacyRes = await reqRaw('GET', '/privacy');
      assert.equal(privacyRes.status, 200);
      assert.match(privacyRes.raw, /Privacy Policy/);

      const termsRes = await reqRaw('GET', '/terms');
      assert.equal(termsRes.status, 200);
      assert.match(termsRes.raw, /Terms of Service/);

      // View-only member (ManageGuild without owner/admin role) can GET /api/voice but is blocked from mutating
      const viewerId = '555555555555555555';
      guild.members.cache.set(viewerId, {
        id: viewerId,
        displayName: 'Viewer',
        roles: { cache: new Collection() },
        permissions: { has: (p) => p === PermissionFlagsBits.ManageGuild },
      });
      const viewerSid = 'viewer-session-id';
      app.locals.sessions.set(viewerSid, {
        user: { id: viewerId, name: 'Viewer', avatar: null },
        userGuildIds: new Set([gid]),
        exp: Date.now() + 60_000,
      });
      const viewerReq = (method, urlPath, body) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          path: urlPath,
          method,
          headers: {
            ...(baseHost ? { Host: baseHost } : {}),
            Cookie: `sid=${viewerSid}`,
            'X-Guild-Id': gid,
            'X-Dash': '1',
            Connection: 'close',
            ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          },
        }, (res) => {
          let raw = '';
          res.on('data', (c) => { raw += c; });
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw || '{}') }));
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
      });
      assert.equal((await viewerReq('GET', '/api/voice')).status, 200);
      assert.equal((await viewerReq('PUT', '/api/voice/settings', { silentFrames: false })).status, 403);
      assert.equal((await viewerReq('POST', '/api/voice/silent-frame', {})).status, 403);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
