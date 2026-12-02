const { EventEmitter } = require('events');
const { AuditLogEvent, PermissionFlagsBits } = require('discord.js');
const voiceLib = require('@discordjs/voice');
const db = require('./db');
const { isAllowedGuild } = require('./access');
const { sleep } = require('./util');

const SILENT_OPUS_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);
const MIN_INTERVAL_SEC = 5;
const MAX_INTERVAL_SEC = 120;
const DEFAULT_INTERVAL_SEC = 20;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30000;
const HANDSHAKE_TIMEOUT_MS = 15000;
const AUDIT_DELAY_MS = 1200;
const AUDIT_FRESH_MS = 15000;
const SPEAKING_RESET_MS = 250;

function clampIntervalSec(value, fallback = DEFAULT_INTERVAL_SEC) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_INTERVAL_SEC, Math.min(MAX_INTERVAL_SEC, Math.round(n)));
}

function createVoiceManager(deps = {}) {
  const store = deps.db || db;
  const voice = deps.voice || voiceLib;
  const wait = deps.sleep || sleep;
  const auditDelayMs = deps.auditDelayMs ?? AUDIT_DELAY_MS;
  const auditFreshMs = deps.auditFreshMs ?? AUDIT_FRESH_MS;
  const handshakeTimeoutMs = deps.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  const reconnectBaseMs = deps.reconnectBaseMs ?? RECONNECT_BASE_MS;
  const reconnectMaxMs = deps.reconnectMaxMs ?? RECONNECT_MAX_MS;
  const speakingResetMs = deps.speakingResetMs ?? SPEAKING_RESET_MS;
  const nowFn = deps.now || Date.now;

  const { VoiceConnectionStatus, VoiceConnectionDisconnectReason } = voice;
  const bus = new EventEmitter();
  bus.setMaxListeners(100);
  const sessions = new Map(); // guildId -> session

  function getVoiceConfig(guildId) {
    const row = store.getGuild(guildId);
    return {
      channelId: row.voice_channel_id || null,
      silentFrames: row.voice_silent_frames !== 0,
      autoReconnect: row.voice_auto_reconnect !== 0,
      intervalSec: clampIntervalSec(row.voice_interval_sec, DEFAULT_INTERVAL_SEC),
      selfDeaf: row.voice_self_deaf !== 0,
      selfMute: !!row.voice_self_mute,
      active: !!row.voice_active,
    };
  }

  function getSession(guildId) {
    return sessions.get(guildId) || null;
  }

  function clearTimers(session) {
    if (!session) return;
    if (session.silentTimer) { clearInterval(session.silentTimer); session.silentTimer = null; }
    if (session.speakingResetTimer) { clearTimeout(session.speakingResetTimer); session.speakingResetTimer = null; }
    if (session.reconnectTimer) { clearTimeout(session.reconnectTimer); session.reconnectTimer = null; }
    if (session.handshakeTimer) { clearTimeout(session.handshakeTimer); session.handshakeTimer = null; }
  }

  function getVoiceStatus(guild, guildId = guild?.id) {
    const cfg = getVoiceConfig(guildId);
    const session = sessions.get(guildId);
    const activeChannelId = session?.channelId || cfg.channelId || null;
    const ch = activeChannelId && guild?.channels?.cache?.get(activeChannelId);
    return {
      config: cfg,
      state: {
        status: session?.status || 'disconnected',
        channelId: activeChannelId,
        channelName: ch ? ch.name : null,
        connectedAt: session?.connectedAt || null,
        framesSent: session?.framesSent || 0,
        lastFrameAt: session?.lastFrameAt || null,
        reconnectAttempts: session?.reconnectAttempts || 0,
        lastReconnectAt: session?.lastReconnectAt || null,
        lastCloseCode: session?.lastCloseCode ?? null,
        lastDisconnectReason: session?.lastDisconnectReason || null,
        lastError: session?.lastError || null,
        modDisconnected: !!session?.modDisconnected,
        wsPing: session?.connection?.ping?.ws ?? null,
      },
    };
  }

  function emitUpdate(guild, guildId = guild?.id) {
    if (!guildId) return;
    bus.emit('voice', { guildId, ...getVoiceStatus(guild, guildId) });
  }

  async function snapshotMemberDisconnectAudit(guild, session) {
    if (!guild?.members?.me?.permissions?.has?.(PermissionFlagsBits.ViewAuditLog)) return;
    try {
      const res = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberDisconnect, limit: 6 });
      for (const e of res.entries.values()) {
        session.auditSeen.set(e.id, Number(e.extra?.count ?? 1));
      }
    } catch { /* ignore audit fetch failure */ }
  }

  async function wasModDisconnected(guild, session, channelId) {
    if (!guild?.members?.me?.permissions?.has?.(PermissionFlagsBits.ViewAuditLog)) {
      return { kicked: false, executorId: null };
    }
    const botId = guild.client?.user?.id || null;
    try {
      const res = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberDisconnect, limit: 6 });
      const now = nowFn();
      for (const e of res.entries.values()) {
        if (botId && e.executorId === botId) continue;
        if (e.targetId && botId && e.targetId !== botId) continue;
        if (channelId && e.extra?.channel?.id && e.extra.channel.id !== channelId) continue;
        const count = Number(e.extra?.count ?? 1);
        const prev = session.auditSeen.get(e.id);
        const isFresh = now - e.createdTimestamp < auditFreshMs;
        const countGrew = prev !== undefined && count > prev;
        session.auditSeen.set(e.id, count);
        if ((prev === undefined && isFresh) || countGrew) {
          return { kicked: true, executorId: e.executorId || null };
        }
      }
    } catch { /* ignore audit fetch failure */ }
    return { kicked: false, executorId: null };
  }

  function sendSilentOpusFrame(guildId, guild = null) {
    const session = sessions.get(guildId);
    if (!session?.connection || session.connection.state?.status !== VoiceConnectionStatus.Ready) {
      throw new Error('Bot is not connected to a voice channel yet. Join a voice channel first.');
    }
    session.connection.playOpusPacket(SILENT_OPUS_FRAME);
    session.framesSent++;
    session.lastFrameAt = nowFn();
    if (session.speakingResetTimer) clearTimeout(session.speakingResetTimer);
    const conn = session.connection;
    session.speakingResetTimer = setTimeout(() => {
      session.speakingResetTimer = null;
      if (session.connection === conn && conn.state?.status === VoiceConnectionStatus.Ready) {
        try { conn.setSpeaking(false); } catch { /* ignore */ }
      }
    }, speakingResetMs);
    session.speakingResetTimer.unref?.();
    emitUpdate(guild || session.guild, guildId);
    return { ok: true, framesSent: session.framesSent, lastFrameAt: session.lastFrameAt };
  }

  function syncSilentLoop(guildId) {
    const session = sessions.get(guildId);
    if (!session) return;
    if (session.silentTimer) {
      clearInterval(session.silentTimer);
      session.silentTimer = null;
    }
    const cfg = getVoiceConfig(guildId);
    if (!cfg.silentFrames) return;
    if (!session.connection || session.connection.state?.status !== VoiceConnectionStatus.Ready) return;
    session.silentTimer = setInterval(() => {
      try { sendSilentOpusFrame(guildId); } catch { /* ignore if transitioning */ }
    }, cfg.intervalSec * 1000);
    session.silentTimer.unref?.();
  }

  function startHandshakeWatchdog(guild, session, connection) {
    if (session.handshakeTimer) clearTimeout(session.handshakeTimer);
    session.handshakeTimer = setTimeout(() => {
      session.handshakeTimer = null;
      if (session.connection !== connection || session.manualDisconnect || session.modDisconnected) return;
      const st = connection.state?.status;
      if (st === VoiceConnectionStatus.Signalling || st === VoiceConnectionStatus.Connecting) {
        scheduleReconnect(guild, session, 'Voice handshake timed out');
      }
    }, handshakeTimeoutMs);
    session.handshakeTimer.unref?.();
  }

  function destroyConnectionSafe(connection, adapterAvailable = false) {
    if (!connection || connection.state?.status === VoiceConnectionStatus.Destroyed) return;
    try { connection.destroy(adapterAvailable); } catch { /* ignore */ }
  }

  function scheduleReconnect(guild, session, reason) {
    if (!session || session.manualDisconnect || session.modDisconnected) return;
    const cfg = getVoiceConfig(guild.id);
    if (!cfg.autoReconnect) {
      session.status = 'disconnected';
      session.lastDisconnectReason = `${reason} (auto-reconnect disabled)`;
      emitUpdate(guild, guild.id);
      return;
    }
    const targetChannelId = session.channelId || cfg.channelId;
    if (!targetChannelId) return;
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer);

    session.reconnectAttempts++;
    const delay = Math.min(reconnectMaxMs, reconnectBaseMs * Math.pow(2, Math.min(session.reconnectAttempts - 1, 4)));
    session.status = 'reconnecting';
    session.lastDisconnectReason = reason;
    session.lastReconnectAt = nowFn();
    emitUpdate(guild, guild.id);

    session.reconnectTimer = setTimeout(async () => {
      session.reconnectTimer = null;
      if (session.manualDisconnect || session.modDisconnected) return;
      const latestCfg = getVoiceConfig(guild.id);
      if (!latestCfg.autoReconnect) return;

      const ch = guild.channels.cache.get(targetChannelId) || await guild.channels.fetch(targetChannelId).catch(() => null);
      if (!ch || !ch.isVoiceBased?.()) {
        session.status = 'disconnected';
        session.lastDisconnectReason = 'Voice channel no longer exists';
        store.prepare('UPDATE guilds SET voice_active=0 WHERE guild_id=?').run(guild.id);
        destroyConnectionSafe(session.connection, false);
        emitUpdate(guild, guild.id);
        return;
      }

      const conn = session.connection;
      if (conn && conn.state?.status !== VoiceConnectionStatus.Destroyed) {
        const rejoined = conn.rejoin({
          channelId: targetChannelId,
          selfDeaf: latestCfg.selfDeaf,
          selfMute: latestCfg.selfMute,
        });
        if (rejoined) {
          session.status = 'signalling';
          startHandshakeWatchdog(guild, session, conn);
          emitUpdate(guild, guild.id);
          return;
        }
      }

      try {
        await joinChannel(guild, targetChannelId, { isReconnect: true });
      } catch (e) {
        session.lastError = e.message;
        scheduleReconnect(guild, session, `Reconnect failed: ${e.message}`);
      }
    }, delay);
    session.reconnectTimer.unref?.();
  }

  async function handleDisconnected(guild, session, connection, state) {
    if (session.connection !== connection || session.manualDisconnect || session.handlingDisconnect) return;
    session.lastCloseCode = state.closeCode ?? null;

    if (state.reason === VoiceConnectionDisconnectReason.Manual) {
      clearTimers(session);
      session.status = 'disconnected';
      session.lastDisconnectReason = 'Disconnected manually';
      store.prepare('UPDATE guilds SET voice_active=0 WHERE guild_id=?').run(guild.id);
      emitUpdate(guild, guild.id);
      return;
    }

    if (state.reason === VoiceConnectionDisconnectReason.WebSocketClose && state.closeCode === 4014) {
      session.handlingDisconnect = true;
      try {
        await wait(auditDelayMs);
        if (session.manualDisconnect || session.connection !== connection) return;
        const curStatus = connection.state?.status;
        if (curStatus === VoiceConnectionStatus.Ready || curStatus === VoiceConnectionStatus.Connecting || curStatus === VoiceConnectionStatus.Signalling) {
          return;
        }

        const { kicked, executorId } = await wasModDisconnected(guild, session, session.channelId);
        if (kicked) {
          clearTimers(session);
          session.modDisconnected = true;
          session.status = 'disconnected';
          session.lastDisconnectReason = executorId
            ? `Disconnected by moderator (<@${executorId}>) via Audit Log`
            : 'Disconnected by moderator (Audit Log)';
          store.prepare('UPDATE guilds SET voice_active=0 WHERE guild_id=?').run(guild.id);
          const stillInVc = !!guild.members?.me?.voice?.channelId;
          destroyConnectionSafe(connection, stillInVc);
          emitUpdate(guild, guild.id);
          return;
        }

        const ch = guild.channels.cache.get(session.channelId) || await guild.channels.fetch(session.channelId).catch(() => null);
        if (!ch || !ch.isVoiceBased?.()) {
          clearTimers(session);
          session.status = 'disconnected';
          session.lastDisconnectReason = 'Voice channel no longer exists';
          store.prepare('UPDATE guilds SET voice_active=0 WHERE guild_id=?').run(guild.id);
          destroyConnectionSafe(connection, false);
          emitUpdate(guild, guild.id);
          return;
        }

        scheduleReconnect(guild, session, 'Voice server drop (close code 4014)');
      } finally {
        session.handlingDisconnect = false;
      }
      return;
    }

    // Other disconnect reasons (AdapterUnavailable, EndpointRemoved, non-4014 close)
    session.handlingDisconnect = true;
    try {
      await wait(Math.min(2500, auditDelayMs * 2));
      if (session.manualDisconnect || session.connection !== connection) return;
      const curStatus = connection.state?.status;
      if (curStatus === VoiceConnectionStatus.Ready || curStatus === VoiceConnectionStatus.Connecting || curStatus === VoiceConnectionStatus.Signalling) {
        return;
      }
      const label = state.reason === VoiceConnectionDisconnectReason.EndpointRemoved
        ? 'Voice server endpoint removed'
        : state.reason === VoiceConnectionDisconnectReason.AdapterUnavailable
          ? 'Voice gateway adapter unavailable'
          : 'Voice connection dropped';
      scheduleReconnect(guild, session, label);
    } finally {
      session.handlingDisconnect = false;
    }
  }

  function attachConnection(guild, session, connection) {
    connection.on('error', (err) => {
      if (session.connection !== connection) return;
      session.lastError = err?.message || String(err);
      emitUpdate(guild, guild.id);
    });

    connection.on('stateChange', (oldState, newState) => {
      if (session.connection !== connection) return;
      if (newState.status === VoiceConnectionStatus.Ready) {
        if (session.handshakeTimer) { clearTimeout(session.handshakeTimer); session.handshakeTimer = null; }
        if (session.reconnectTimer) { clearTimeout(session.reconnectTimer); session.reconnectTimer = null; }
        session.status = 'ready';
        session.reconnectAttempts = 0;
        session.connectedAt = nowFn();
        session.lastError = null;
        session.modDisconnected = false;
        syncSilentLoop(guild.id);
        emitUpdate(guild, guild.id);
        return;
      }

      if (newState.status === VoiceConnectionStatus.Connecting || newState.status === VoiceConnectionStatus.Signalling) {
        if (session.silentTimer) { clearInterval(session.silentTimer); session.silentTimer = null; }
        session.status = newState.status;
        startHandshakeWatchdog(guild, session, connection);
        emitUpdate(guild, guild.id);
        return;
      }

      if (newState.status === VoiceConnectionStatus.Disconnected) {
        if (session.silentTimer) { clearInterval(session.silentTimer); session.silentTimer = null; }
        if (session.handshakeTimer) { clearTimeout(session.handshakeTimer); session.handshakeTimer = null; }
        if (!session.manualDisconnect) {
          session.status = 'disconnected';
          emitUpdate(guild, guild.id);
          handleDisconnected(guild, session, connection, newState).catch((e) => {
            session.lastError = e.message;
            emitUpdate(guild, guild.id);
          });
        }
        return;
      }

      if (newState.status === VoiceConnectionStatus.Destroyed) {
        clearTimers(session);
        if (!session.modDisconnected && session.status !== 'reconnecting') {
          session.status = 'disconnected';
        }
        emitUpdate(guild, guild.id);
      }
    });
  }

  async function joinChannel(guild, channelId, opts = {}) {
    if (!guild || !channelId) throw new Error('Pick a voice channel first');
    const ch = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
    if (!ch || !ch.isVoiceBased?.()) throw new Error('That voice channel is not available');

    const me = guild.members?.me;
    const perms = me && ch.permissionsFor ? ch.permissionsFor(me) : null;
    if (perms && !perms.has(PermissionFlagsBits.Connect)) {
      throw new Error(`Missing Connect permission for #${ch.name}`);
    }

    if (opts.silentFrames !== undefined || opts.autoReconnect !== undefined || opts.intervalSec !== undefined || opts.selfDeaf !== undefined || opts.selfMute !== undefined) {
      setVoiceConfig(guild.id, {
        channelId,
        silentFrames: opts.silentFrames,
        autoReconnect: opts.autoReconnect,
        intervalSec: opts.intervalSec,
        selfDeaf: opts.selfDeaf,
        selfMute: opts.selfMute,
      });
    } else {
      store.getGuild(guild.id);
      store.prepare('UPDATE guilds SET voice_channel_id=? WHERE guild_id=?').run(channelId, guild.id);
    }
    store.prepare('UPDATE guilds SET voice_active=1 WHERE guild_id=?').run(guild.id);

    const cfg = getVoiceConfig(guild.id);
    let session = sessions.get(guild.id);
    if (!session) {
      session = {
        guildId: guild.id,
        guild,
        channelId,
        connection: null,
        status: 'connecting',
        silentTimer: null,
        speakingResetTimer: null,
        reconnectTimer: null,
        handshakeTimer: null,
        manualDisconnect: false,
        modDisconnected: false,
        handlingDisconnect: false,
        reconnectAttempts: 0,
        lastError: null,
        lastDisconnectReason: null,
        lastCloseCode: null,
        connectedAt: null,
        framesSent: 0,
        lastFrameAt: null,
        lastReconnectAt: null,
        auditSeen: new Map(),
      };
      sessions.set(guild.id, session);
    }

    const oldConn = session.connection;
    clearTimers(session);
    session.guild = guild;
    session.channelId = channelId;
    session.manualDisconnect = false;
    session.modDisconnected = false;
    session.handlingDisconnect = false;
    session.lastError = null;
    if (!opts.isReconnect) {
      session.reconnectAttempts = 0;
      session.lastDisconnectReason = null;
      session.lastCloseCode = null;
    }

    await snapshotMemberDisconnectAudit(guild, session);

    if (oldConn && oldConn.state?.status !== VoiceConnectionStatus.Destroyed) {
      session.connection = null;
      destroyConnectionSafe(oldConn, false);
    }

    const connection = voice.joinVoiceChannel({
      channelId,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: cfg.selfDeaf,
      selfMute: cfg.selfMute,
    });
    session.connection = connection;
    session.status = connection.state?.status || 'signalling';
    attachConnection(guild, session, connection);

    if (connection.state?.status === VoiceConnectionStatus.Ready) {
      session.status = 'ready';
      session.connectedAt = nowFn();
      syncSilentLoop(guild.id);
    } else {
      startHandshakeWatchdog(guild, session, connection);
    }

    emitUpdate(guild, guild.id);
    return getVoiceStatus(guild, guild.id);
  }

  function leaveChannel(guildId, guild = null) {
    store.getGuild(guildId);
    store.prepare('UPDATE guilds SET voice_active=0 WHERE guild_id=?').run(guildId);
    const session = sessions.get(guildId);
    if (!session) {
      return getVoiceStatus(guild, guildId);
    }
    session.manualDisconnect = true;
    session.modDisconnected = false;
    clearTimers(session);
    const conn = session.connection;
    session.connection = null;
    destroyConnectionSafe(conn, true);
    session.status = 'disconnected';
    session.lastDisconnectReason = 'Disconnected manually';
    emitUpdate(guild || session.guild, guildId);
    return getVoiceStatus(guild || session.guild, guildId);
  }

  function setVoiceConfig(guildId, patch = {}, guild = null) {
    const cur = getVoiceConfig(guildId);
    const nextChannelId = patch.channelId !== undefined ? (patch.channelId || null) : cur.channelId;
    const nextSilent = patch.silentFrames !== undefined ? (patch.silentFrames ? 1 : 0) : (cur.silentFrames ? 1 : 0);
    const nextReconnect = patch.autoReconnect !== undefined ? (patch.autoReconnect ? 1 : 0) : (cur.autoReconnect ? 1 : 0);
    const nextInterval = patch.intervalSec !== undefined ? clampIntervalSec(patch.intervalSec, cur.intervalSec) : cur.intervalSec;
    const nextDeaf = patch.selfDeaf !== undefined ? (patch.selfDeaf ? 1 : 0) : (cur.selfDeaf ? 1 : 0);
    const nextMute = patch.selfMute !== undefined ? (patch.selfMute ? 1 : 0) : (cur.selfMute ? 1 : 0);

    store.prepare(
      'UPDATE guilds SET voice_channel_id=?, voice_silent_frames=?, voice_auto_reconnect=?, voice_interval_sec=?, voice_self_deaf=?, voice_self_mute=? WHERE guild_id=?',
    ).run(nextChannelId, nextSilent, nextReconnect, nextInterval, nextDeaf, nextMute, guildId);

    const session = sessions.get(guildId);
    if (session) {
      if (patch.silentFrames !== undefined || patch.intervalSec !== undefined) {
        syncSilentLoop(guildId);
      }
      if ((patch.selfDeaf !== undefined || patch.selfMute !== undefined) && session.connection && session.connection.state?.status !== VoiceConnectionStatus.Destroyed) {
        try {
          session.connection.rejoin({
            channelId: session.channelId,
            selfDeaf: !!nextDeaf,
            selfMute: !!nextMute,
          });
        } catch { /* ignore */ }
      }
      emitUpdate(guild || session.guild, guildId);
    }
    return getVoiceConfig(guildId);
  }

  function cleanupGuild(guildId) {
    const session = sessions.get(guildId);
    if (!session) return;
    session.manualDisconnect = true;
    clearTimers(session);
    destroyConnectionSafe(session.connection, false);
    session.connection = null;
    sessions.delete(guildId);
  }

  async function restoreVoiceConnections(client) {
    for (const guild of client.guilds.cache.values()) {
      if (!isAllowedGuild(guild.id)) continue;
      const cfg = getVoiceConfig(guild.id);
      if (!cfg.active || !cfg.autoReconnect || !cfg.channelId) continue;
      try {
        await joinChannel(guild, cfg.channelId, { isReconnect: true });
      } catch (e) {
        console.warn(`Voice auto-restore skipped for ${guild.name}: ${e.message}`);
      }
    }
  }

  return {
    SILENT_OPUS_FRAME,
    MIN_INTERVAL_SEC,
    MAX_INTERVAL_SEC,
    DEFAULT_INTERVAL_SEC,
    bus,
    getVoiceConfig,
    setVoiceConfig,
    getVoiceStatus,
    getSession,
    joinChannel,
    leaveChannel,
    sendSilentOpusFrame,
    wasModDisconnected,
    cleanupGuild,
    restoreVoiceConnections,
  };
}

const defaultManager = createVoiceManager();

module.exports = {
  ...defaultManager,
  createVoiceManager,
};
