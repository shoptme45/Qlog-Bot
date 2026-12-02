const {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType, EmbedBuilder, AttachmentBuilder, MessageFlags,
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');
const db = require('./db');
const config = require('./config');
const { checkServerAccess, isAllowedGuild, getAdminRoleIds, setAdminRoleIds } = require('./access');
const SB = require('./serverBackup');
const voice = require('./voice');
const { CATEGORIES } = require('./logger');
const { dec, clip, csv } = require('./util');

const MANAGE = PermissionFlagsBits.ManageGuild;
const catChoices = Object.entries(CATEGORIES).map(([value, name]) => ({ name, value }));
const textCh = (o, req = true) => o.setName('channel').setDescription('Text channel').addChannelTypes(ChannelType.GuildText).setRequired(req);
const voiceCh = (o, req = true) => o.setName('channel').setDescription('Voice or Stage channel').addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice).setRequired(req);
const EVENTS = ['*', 'message_delete', 'message_edit', 'member_join', 'member_leave', 'voice_join', 'ban', 'kick', 'timeout', 'role_update'];

const defs = [
  new SlashCommandBuilder().setName('logging').setDescription('Configure log channels').setDefaultMemberPermissions(MANAGE)
    .addSubcommand((s) => s.setName('setup').setDescription('Send every log type to one channel').addChannelOption((o) => textCh(o)))
    .addSubcommand((s) => s.setName('set').setDescription('Send one log type to a channel')
      .addStringOption((o) => o.setName('category').setDescription('Log type').setRequired(true).addChoices(...catChoices))
      .addChannelOption((o) => textCh(o)))
    .addSubcommand((s) => s.setName('off').setDescription('Stop one log type')
      .addStringOption((o) => o.setName('category').setDescription('Log type').setRequired(true).addChoices(...catChoices)))
    .addSubcommand((s) => s.setName('status').setDescription('Show current log channels')),

  new SlashCommandBuilder().setName('format').setDescription('Choose how logs look').setDefaultMemberPermissions(MANAGE)
    .addStringOption((o) => o.setName('style').setDescription('Log format').setRequired(true)
      .addChoices(
        { name: 'Qlog (stacked card + buttons)', value: 'qlog' },
        { name: 'Embed (classic fields)', value: 'embed' },
        { name: 'Compact (plain text)', value: 'compact' },
        { name: 'JSON (for other bots)', value: 'json' },
      )),

  new SlashCommandBuilder().setName('ignore').setDescription('Ignore channels/users/roles (toggle)').setDefaultMemberPermissions(MANAGE)
    .addSubcommand((s) => s.setName('channel').setDescription('Toggle ignoring a channel').addChannelOption((o) => o.setName('target').setDescription('Channel').setRequired(true)))
    .addSubcommand((s) => s.setName('user').setDescription('Toggle ignoring a user').addUserOption((o) => o.setName('target').setDescription('User').setRequired(true)))
    .addSubcommand((s) => s.setName('role').setDescription('Toggle ignoring a role').addRoleOption((o) => o.setName('target').setDescription('Role').setRequired(true)))
    .addSubcommand((s) => s.setName('list').setDescription('Show ignore rules')),

  new SlashCommandBuilder().setName('search').setDescription('Search log history').setDefaultMemberPermissions(MANAGE)
    .addStringOption((o) => o.setName('text').setDescription('Text to look for'))
    .addUserOption((o) => o.setName('user').setDescription('Filter by member'))
    .addChannelOption((o) => o.setName('channel').setDescription('Filter by channel'))
    .addIntegerOption((o) => o.setName('days').setDescription('How far back (up to 365 days)').setMinValue(1).setMaxValue(365)),

  new SlashCommandBuilder().setName('export').setDescription('Export log history as CSV').setDefaultMemberPermissions(MANAGE),

  new SlashCommandBuilder().setName('automation').setDescription('Act when a log matches').setDefaultMemberPermissions(MANAGE)
    .addSubcommand((s) => s.setName('add').setDescription('Create an automation')
      .addStringOption((o) => o.setName('name').setDescription('Name').setRequired(true))
      .addStringOption((o) => o.setName('event').setDescription('Trigger event').setRequired(true).addChoices(...EVENTS.map((e) => ({ name: e === '*' ? 'any event' : e, value: e }))))
      .addStringOption((o) => o.setName('action').setDescription('What to do').setRequired(true)
        .addChoices({ name: 'alert a channel', value: 'alert' }, { name: 'flag the log (🚩)', value: 'flag' }, { name: 'time the user out', value: 'timeout' }))
      .addStringOption((o) => o.setName('contains').setDescription('Only if the log contains this text'))
      .addChannelOption((o) => o.setName('channel').setDescription('Alert channel (for alert)').addChannelTypes(ChannelType.GuildText))
      .addIntegerOption((o) => o.setName('minutes').setDescription('Timeout length (for timeout)').setMinValue(1).setMaxValue(40320)))
    .addSubcommand((s) => s.setName('list').setDescription('List automations'))
    .addSubcommand((s) => s.setName('remove').setDescription('Remove an automation').addIntegerOption((o) => o.setName('id').setDescription('Automation ID').setRequired(true))),

  new SlashCommandBuilder().setName('backup').setDescription('Manual & automatic full-server backups').setDefaultMemberPermissions(MANAGE)
    .addSubcommand((s) => s.setName('create').setDescription('Take a manual full-server backup (structure, text & images)')
      .addStringOption((o) => o.setName('label').setDescription('Optional label (e.g. before-reorg)'))
      .addIntegerOption((o) => o.setName('messages_per_channel').setDescription('Messages & images per channel (0–200, default 50)').setMinValue(0).setMaxValue(200)))
    .addSubcommand((s) => s.setName('list').setDescription('List saved backups and auto-backup schedule'))
    .addSubcommand((s) => s.setName('auto').setDescription('Configure automatic server backups')
      .addBooleanOption((o) => o.setName('enabled').setDescription('Turn automatic backups on or off').setRequired(true))
      .addIntegerOption((o) => o.setName('interval_hours').setDescription('Hours between auto backups (1–720)').setMinValue(1).setMaxValue(720))
      .addIntegerOption((o) => o.setName('keep').setDescription('Max backups to keep (1–50)').setMinValue(1).setMaxValue(50)))
    .addSubcommand((s) => s.setName('delete').setDescription('Delete a saved server backup')
      .addIntegerOption((o) => o.setName('id').setDescription('Backup ID').setRequired(true)))
    .addSubcommand((s) => s.setName('restore').setDescription('Restore roles, channels & settings from a backup (owner or admin role)')
      .addIntegerOption((o) => o.setName('id').setDescription('Backup ID').setRequired(true))
      .addBooleanOption((o) => o.setName('clear_existing').setDescription('Delete existing channels/roles before restoring (default: false)'))
      .addBooleanOption((o) => o.setName('restore_messages').setDescription('Replay saved messages & images into channels (default: true)'))),

  new SlashCommandBuilder().setName('adminrole').setDescription('Configure which role can edit bot settings (server owner only)')
    .addSubcommand((s) => s.setName('set').setDescription('Set the admin role allowed to edit settings')
      .addRoleOption((o) => o.setName('role').setDescription('Admin role').setRequired(true)))
    .addSubcommand((s) => s.setName('clear').setDescription('Clear the admin role (only server owner can edit)'))
    .addSubcommand((s) => s.setName('show').setDescription('Show the current admin role')),

  new SlashCommandBuilder().setName('voice').setDescription('Voice keep-alive (silent Opus frames) & auto-reconnect').setDefaultMemberPermissions(MANAGE)
    .addSubcommand((s) => s.setName('panel').setDescription('Open the interactive voice control panel with buttons')
      .addBooleanOption((o) => o.setName('public').setDescription('Post visibly in this channel instead of privately (default: false)')))
    .addSubcommand((s) => s.setName('join').setDescription('Join a voice channel with silent Opus frames & auto-reconnect')
      .addChannelOption((o) => voiceCh(o, true)))
    .addSubcommand((s) => s.setName('leave').setDescription('Leave the current voice channel'))
    .addSubcommand((s) => s.setName('silent').setDescription('Toggle or send Silent Opus Frames (beat idle timeout)')
      .addBooleanOption((o) => o.setName('enabled').setDescription('Turn automatic silent Opus frames on or off'))
      .addIntegerOption((o) => o.setName('interval_sec').setDescription('Seconds between silent frames (5–120)').setMinValue(5).setMaxValue(120))
      .addBooleanOption((o) => o.setName('send_now').setDescription('Send a silent Opus frame immediately')))
    .addSubcommand((s) => s.setName('reconnect').setDescription('Toggle auto-reconnect on voice server drops (skips mod disconnects)')
      .addBooleanOption((o) => o.setName('enabled').setDescription('Turn auto-reconnect on or off').setRequired(true)))
    .addSubcommand((s) => s.setName('status').setDescription('Show current voice status and interactive controls')),
].map((d) => d.toJSON());

const eph = { flags: MessageFlags.Ephemeral };

function buildVoicePanel(guild, voiceMgr = voice) {
  const { config: cfg, state: st } = voiceMgr.getVoiceStatus(guild, guild.id);
  let statusText = '🔴 Disconnected';
  let color = 0x8a8f98;
  if (st.status === 'ready') {
    statusText = '🟢 Connected';
    color = 0x22a06b;
  } else if (st.status === 'reconnecting') {
    statusText = `🟡 Reconnecting (attempt #${st.reconnectAttempts})`;
    color = 0xd9a21b;
  } else if (st.status === 'connecting' || st.status === 'signalling') {
    statusText = '🟡 Connecting…';
    color = 0xd9a21b;
  } else if (st.modDisconnected) {
    statusText = '🛡️ Stopped (Moderator Disconnected)';
    color = 0xc0392b;
  }

  const framesDetail = st.lastFrameAt
    ? `${st.framesSent} sent (last <t:${Math.floor(st.lastFrameAt / 1000)}:R>)`
    : `${st.framesSent} sent`;

  const fields = [
    { name: 'Connection', value: statusText, inline: true },
    { name: 'Voice Channel', value: st.channelId ? `<#${st.channelId}>` : 'Not set', inline: true },
    { name: 'Silent Opus Frames', value: cfg.silentFrames ? `ON · every ${cfg.intervalSec}s` : 'OFF', inline: true },
    { name: 'Auto-Reconnect', value: cfg.autoReconnect ? 'ON (skips 4014 mod kicks)' : 'OFF', inline: true },
    { name: 'Frames Dispatched', value: framesDetail, inline: true },
    { name: 'Audio Flags', value: `${cfg.selfDeaf ? 'Deafened' : 'Undeafened'} · ${cfg.selfMute ? 'Muted' : 'Unmuted'}`, inline: true },
  ];
  if (st.lastDisconnectReason) fields.push({ name: 'Last Event', value: clip(st.lastDisconnectReason, 200) });
  if (st.lastError) fields.push({ name: 'Last Error', value: clip(st.lastError, 200) });

  const embed = new EmbedBuilder()
    .setTitle('Voice Keep-Alive & Auto-Reconnect')
    .setDescription('Prevents idle voice kicks with silent Opus frames and recovers from voice server drops while respecting moderator disconnects in Audit Logs.')
    .setColor(color)
    .addFields(fields)
    .setTimestamp();

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('qlog:voice:toggle_silent')
      .setLabel(`Silent Frames: ${cfg.silentFrames ? 'ON' : 'OFF'}`)
      .setStyle(cfg.silentFrames ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('qlog:voice:send_silent')
      .setLabel('Send Silent Frame')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(st.status !== 'ready'),
    new ButtonBuilder()
      .setCustomId('qlog:voice:toggle_reconnect')
      .setLabel(`Auto-Reconnect: ${cfg.autoReconnect ? 'ON' : 'OFF'}`)
      .setStyle(cfg.autoReconnect ? ButtonStyle.Success : ButtonStyle.Secondary),
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('qlog:voice:join_user')
      .setLabel('Join My VC')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('qlog:voice:leave')
      .setLabel('Disconnect')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(st.status === 'disconnected'),
    new ButtonBuilder()
      .setCustomId('qlog:voice:refresh')
      .setLabel('Refresh')
      .setStyle(ButtonStyle.Secondary),
  );

  return { embeds: [embed], components: [row1, row2], allowedMentions: { parse: [] } };
}

function requiredAccess(i) {
  const cmd = i.commandName;
  const sub = i.options.getSubcommand(false);
  if (cmd === 'adminrole' && sub !== 'show') return { requireOwner: true };
  if (cmd === 'backup' && sub !== 'list') return { requireEdit: true };
  if (cmd === 'format') return { requireEdit: true };
  if (cmd === 'logging' && sub !== 'status') return { requireEdit: true };
  if (cmd === 'ignore' && sub !== 'list') return { requireEdit: true };
  if (cmd === 'automation' && sub !== 'list') return { requireEdit: true };
  if (cmd === 'voice' && !['status', 'panel'].includes(sub)) return { requireEdit: true };
  return { requireEdit: false, requireOwner: false };
}

const handlers = {
  async logging(i) {
    const sub = i.options.getSubcommand();
    if (sub === 'setup') {
      const ch = i.options.getChannel('channel');
      const st = db.prepare('INSERT INTO channels(guild_id,category,channel_id,enabled) VALUES (?,?,?,1) ON CONFLICT(guild_id,category) DO UPDATE SET channel_id=excluded.channel_id, enabled=1');
      for (const c of Object.keys(CATEGORIES)) st.run(i.guildId, c, ch.id);
      return i.reply({ content: `✅ All logs now go to ${ch}.`, ...eph });
    }
    if (sub === 'set') {
      const c = i.options.getString('category'), ch = i.options.getChannel('channel');
      db.prepare('INSERT INTO channels(guild_id,category,channel_id,enabled) VALUES (?,?,?,1) ON CONFLICT(guild_id,category) DO UPDATE SET channel_id=excluded.channel_id, enabled=1').run(i.guildId, c, ch.id);
      return i.reply({ content: `✅ **${CATEGORIES[c]}** logs → ${ch}`, ...eph });
    }
    if (sub === 'off') {
      const c = i.options.getString('category');
      db.prepare('DELETE FROM channels WHERE guild_id=? AND category=?').run(i.guildId, c);
      return i.reply({ content: `🛑 **${CATEGORIES[c]}** posting is off (events are still stored for /search).`, ...eph });
    }
    const rows = db.prepare('SELECT category, channel_id, enabled FROM channels WHERE guild_id=?').all(i.guildId);
    const map = Object.fromEntries(rows.map((r) => [r.category, r]));
    return i.reply({
      content: Object.entries(CATEGORIES).map(([k, n]) => {
        const r = map[k];
        if (!r) return `**${n}:** off`;
        return `**${n}:** <#${r.channel_id}>${r.enabled ? '' : ' (paused)'}`;
      }).join('\n'),
      ...eph,
    });
  },

  async format(i) {
    const s = i.options.getString('style');
    db.getGuild(i.guildId);
    db.prepare('UPDATE guilds SET format=? WHERE guild_id=?').run(s, i.guildId);
    return i.reply({ content: `✅ Log format set to **${s}**.`, ...eph });
  },

  async ignore(i) {
    const sub = i.options.getSubcommand();
    if (sub === 'list') {
      const rows = db.prepare('SELECT type, target_id FROM ignores WHERE guild_id=?').all(i.guildId);
      const m = {
        channel: (id) => `<#${id}>`,
        user: (id) => `<@${id}>`,
        role: (id) => `<@&${id}>`,
        content: (txt) => `\`${txt}\``,
      };
      return i.reply({
        content: rows.length ? rows.map((r) => `${r.type}: ${(m[r.type] || ((v) => v))(r.target_id)}`).join('\n') : 'No ignore rules.',
        ...eph,
        allowedMentions: { parse: [] },
      });
    }
    const t = i.options.get('target');
    const id = t.value;
    const has = db.prepare('SELECT 1 FROM ignores WHERE guild_id=? AND type=? AND target_id=?').get(i.guildId, sub, id);
    if (has) db.prepare('DELETE FROM ignores WHERE guild_id=? AND type=? AND target_id=?').run(i.guildId, sub, id);
    else db.prepare('INSERT INTO ignores VALUES (?,?,?)').run(i.guildId, sub, id);
    return i.reply({ content: has ? `✅ No longer ignoring that ${sub}.` : `✅ Now ignoring that ${sub}.`, ...eph });
  },

  async search(i) {
    const days = Math.max(1, Math.min(i.options.getInteger('days') ?? 7, config.limits.searchDays));
    const text = i.options.getString('text')?.toLowerCase();
    const user = i.options.getUser('user'), ch = i.options.getChannel('channel');
    let sql = 'SELECT * FROM logs WHERE guild_id=? AND ts>=?';
    const args = [i.guildId, Date.now() - days * 86400e3];
    if (user) { sql += ' AND (user_id=? OR actor_id=?)'; args.push(user.id, user.id); }
    if (ch) { sql += ' AND channel_id=?'; args.push(ch.id); }
    sql += ' ORDER BY ts DESC LIMIT 5000';
    const rows = db.prepare(sql).all(...args).map((r) => ({ ...r, content: dec(r.content) }))
      .filter((r) => !text || r.content.toLowerCase().includes(text)).slice(0, 10);
    if (!rows.length) return i.reply({ content: `No matches in the last ${days} day(s).`, ...eph });
    const body = rows.map((r) => `<t:${Math.floor(r.ts / 1000)}:R> **${r.event}** — ${clip(r.content.replace(/\n/g, ' '), 160)}`).join('\n');
    return i.reply({ embeds: [new EmbedBuilder().setTitle(`Search results (last ${days}d)`).setDescription(clip(body, 4000))], ...eph, allowedMentions: { parse: [] } });
  },

  async export(i) {
    await i.deferReply(eph);
    const rows = db.prepare('SELECT * FROM logs WHERE guild_id=? AND ts>=? ORDER BY ts DESC LIMIT 50000').all(i.guildId, Date.now() - config.limits.searchDays * 86400e3);
    const out = ['time,category,event,status,actor_id,user_id,channel_id,content',
      ...rows.map((r) => [new Date(r.ts).toISOString(), r.category, r.event, r.status, r.actor_id, r.user_id, r.channel_id, dec(r.content)].map(csv).join(','))].join('\n');
    return i.editReply({ content: `Exported ${rows.length} log entries.`, files: [new AttachmentBuilder(Buffer.from(out), { name: 'logs.csv' })] });
  },

  async automation(i) {
    const sub = i.options.getSubcommand();
    if (sub === 'list') {
      const rows = db.prepare('SELECT * FROM automations WHERE guild_id=? ORDER BY id').all(i.guildId);
      return i.reply({ content: rows.length ? rows.map((r) => `**#${r.id}** ${r.name} — on \`${r.event}\`${r.contains ? ` containing "${r.contains}"` : ''} → ${r.action}${r.arg ? ` (${r.action === 'alert' ? `<#${r.arg}>` : r.arg + ' min'})` : ''}`).join('\n') : 'No automations.', ...eph });
    }
    if (sub === 'remove') {
      const r = db.prepare('DELETE FROM automations WHERE guild_id=? AND id=?').run(i.guildId, i.options.getInteger('id'));
      return i.reply({ content: r.changes ? '✅ Removed.' : 'No automation with that ID.', ...eph });
    }
    const count = db.prepare('SELECT COUNT(*) c FROM automations WHERE guild_id=?').get(i.guildId).c;
    if (count >= config.limits.maxAutomations) return i.reply({ content: `You can have up to ${config.limits.maxAutomations} automations per server.`, ...eph });
    const name = String(i.options.getString('name') || '').trim().slice(0, 60);
    if (!name) return i.reply({ content: 'Give the automation a name.', ...eph });
    const contains = i.options.getString('contains');
    const action = i.options.getString('action');
    let arg = null;
    if (action === 'alert') { arg = i.options.getChannel('channel')?.id; if (!arg) return i.reply({ content: 'Pick a `channel` for alert.', ...eph }); }
    if (action === 'timeout') arg = String(Math.min(40320, Math.max(1, i.options.getInteger('minutes') ?? 10)));
    db.prepare('INSERT INTO automations(guild_id,name,event,contains,action,arg) VALUES (?,?,?,?,?,?)')
      .run(i.guildId, name, i.options.getString('event'), contains ? String(contains).slice(0, 100) : null, action, arg);
    return i.reply({ content: '✅ Automation created.', ...eph });
  },

  async backup(i) {
    const sub = i.options.getSubcommand();
    if (sub === 'create') {
      await i.deferReply(eph);
      const mpc = i.options.getInteger('messages_per_channel');
      const b = await SB.createServerBackup(i.guild, { type: 'manual', label: i.options.getString('label'), createdBy: i.user.id, messagesPerChannel: mpc ?? 50 });
      return i.editReply({ content: `✅ Server backup **#${b.id}** created (${b.role_count} roles, ${b.category_count} categories, ${b.channel_count} channels, ${b.emoji_count} emojis, ${b.message_count || 0} messages, ${b.media_count || 0} images/files).` });
    }
    if (sub === 'list') {
      const cfg = SB.getAutoConfig(i.guildId);
      const list = SB.listServerBackups(i.guildId);
      const head = `**Auto backup:** ${cfg.enabled ? `ON (every ${cfg.intervalHours}h, keeping latest ${cfg.keep})` : 'OFF'}`;
      const body = list.length
        ? list.slice(0, 15).map((b) => `**#${b.id}** [${b.type}] <t:${Math.floor(b.created_at / 1000)}:R>${b.label ? ` — ${b.label}` : ''} (${b.role_count} roles, ${b.channel_count} channels, ${b.message_count || 0} msgs, ${b.media_count || 0} files)`).join('\n')
        : 'No server backups yet. Run `/backup create` or wait for the next auto backup.';
      return i.reply({ content: `${head}\n\n${body}`, ...eph });
    }
    if (sub === 'auto') {
      const cfg = SB.setAutoConfig(i.guildId, {
        enabled: i.options.getBoolean('enabled'),
        intervalHours: i.options.getInteger('interval_hours') ?? undefined,
        keep: i.options.getInteger('keep') ?? undefined,
      });
      return i.reply({ content: `✅ Auto backup is now **${cfg.enabled ? 'ON' : 'OFF'}** (every ${cfg.intervalHours}h, keeping latest ${cfg.keep}).`, ...eph });
    }
    if (sub === 'delete') {
      const ok = SB.deleteServerBackup(i.guildId, i.options.getInteger('id'));
      return i.reply({ content: ok ? '✅ Backup deleted.' : 'No backup with that ID for this server.', ...eph });
    }
    if (sub === 'restore') {
      await i.deferReply(eph);
      const stats = await SB.restoreServerBackup(i.guild, i.options.getInteger('id'), {
        clearExisting: !!i.options.getBoolean('clear_existing'),
        restoreMessages: i.options.getBoolean('restore_messages') !== false,
        actorId: i.user.id,
      });
      return i.editReply({ content: `✅ Restore finished: ${stats.rolesCreated} role(s), ${stats.categoriesCreated} categor(y/ies), ${stats.channelsCreated} channel(s), ${stats.emojisCreated} emoji(s), ${stats.messagesRestored} message(s), ${stats.mediaRestored} image(s)/file(s) restored${stats.skipped ? ` (${stats.skipped} skipped)` : ''}.` });
    }
  },

  async adminrole(i) {
    const sub = i.options.getSubcommand();
    if (sub === 'set') {
      const role = i.options.getRole('role');
      if (role.id === i.guildId) return i.reply({ content: 'Cannot use `@everyone` as the admin role.', ...eph });
      setAdminRoleIds(i.guildId, [role.id]);
      return i.reply({ content: `✅ Admin role set to <@&${role.id}>. Members with this role and the server owner can edit settings.`, ...eph, allowedMentions: { parse: [] } });
    }
    if (sub === 'clear') {
      setAdminRoleIds(i.guildId, []);
      return i.reply({ content: '✅ Admin role cleared. Only the server owner can edit settings now.', ...eph });
    }
    const ids = getAdminRoleIds(i.guildId);
    return i.reply({
      content: ids.length
        ? `Current admin role(s): ${ids.map((id) => `<@&${id}>`).join(', ')}`
        : 'No admin role set — only the server owner can edit settings.',
      ...eph,
      allowedMentions: { parse: [] },
    });
  },

  async voice(i) {
    const sub = i.options.getSubcommand();
    if (sub === 'panel' || sub === 'status') {
      const isPublic = sub === 'panel' && !!i.options.getBoolean('public');
      return i.reply({ ...buildVoicePanel(i.guild), ...(isPublic ? {} : eph) });
    }
    if (sub === 'join') {
      const ch = i.options.getChannel('channel');
      await i.deferReply(eph);
      await voice.joinChannel(i.guild, ch.id);
      return i.editReply({ content: `✅ Connecting to <#${ch.id}>.`, ...buildVoicePanel(i.guild) });
    }
    if (sub === 'leave') {
      voice.leaveChannel(i.guildId, i.guild);
      return i.reply({ content: '🛑 Left the voice channel.', ...buildVoicePanel(i.guild), ...eph });
    }
    if (sub === 'silent') {
      const enabled = i.options.getBoolean('enabled');
      const intervalSec = i.options.getInteger('interval_sec');
      const sendNow = i.options.getBoolean('send_now');
      const cur = voice.getVoiceConfig(i.guildId);
      if (enabled === null && intervalSec === null && !sendNow) {
        voice.setVoiceConfig(i.guildId, { silentFrames: !cur.silentFrames }, i.guild);
      } else if (enabled !== null || intervalSec !== null) {
        voice.setVoiceConfig(i.guildId, {
          ...(enabled !== null ? { silentFrames: enabled } : {}),
          ...(intervalSec !== null ? { intervalSec } : {}),
        }, i.guild);
      }
      if (sendNow) {
        voice.sendSilentOpusFrame(i.guildId, i.guild);
      }
      const next = voice.getVoiceConfig(i.guildId);
      const summary = sendNow
        ? `✅ Sent a silent Opus frame. Auto silent frames: **${next.silentFrames ? `ON (${next.intervalSec}s)` : 'OFF'}**.`
        : `✅ Silent Opus frames: **${next.silentFrames ? `ON (every ${next.intervalSec}s)` : 'OFF'}**.`;
      return i.reply({ content: summary, ...buildVoicePanel(i.guild), ...eph });
    }
    if (sub === 'reconnect') {
      const enabled = i.options.getBoolean('enabled');
      voice.setVoiceConfig(i.guildId, { autoReconnect: enabled }, i.guild);
      return i.reply({
        content: `✅ Auto-reconnect is now **${enabled ? 'ON' : 'OFF'}** (skips 4014 moderator disconnects via Audit Log).`,
        ...buildVoicePanel(i.guild),
        ...eph,
      });
    }
  },
};

async function handleButton(i) {
  if (!i.guild || !isAllowedGuild(i.guildId)) return;
  const [, action, value] = String(i.customId || '').split(':');
  if (action === 'uid' && value) {
    return i.reply({ content: value, ...eph });
  }
  if (action === 'customise' && value) {
    const access = await checkServerAccess(i.client, i.user.id, i.guildId, { requireEdit: true, fresh: true });
    if (!access.allowed) return i.reply({ content: `🔒 ${access.reason}.`, ...eph });
    const row = db.prepare('SELECT channel_id, format, enabled FROM channels WHERE guild_id=? AND category=?').get(i.guildId, value);
    const gRow = db.getGuild(i.guildId);
    const catName = CATEGORIES[value] || value;
    const fmt = row?.format || gRow.format || 'qlog';
    const ch = row?.channel_id ? `<#${row.channel_id}>` : 'Not set';
    return i.reply({
      content: `**${catName}**\nChannel: ${ch} (${row?.enabled === 0 ? 'paused' : 'on'})\nFormat: **${fmt}**\n\nChange with \`/logging set\`, \`/format\`, or the dashboard: ${config.baseUrl}/#/logging/channels`,
      ...eph,
    });
  }
  if (action === 'voice' && value) {
    const isRefresh = value === 'refresh';
    const access = await checkServerAccess(i.client, i.user.id, i.guildId, { requireEdit: !isRefresh, fresh: !isRefresh });
    if (!access.allowed) return i.reply({ content: `🔒 ${access.reason}.`, ...eph });

    if (value === 'refresh') {
      return i.update(buildVoicePanel(i.guild));
    }
    if (value === 'toggle_silent') {
      const cfg = voice.getVoiceConfig(i.guildId);
      voice.setVoiceConfig(i.guildId, { silentFrames: !cfg.silentFrames }, i.guild);
      return i.update(buildVoicePanel(i.guild));
    }
    if (value === 'toggle_reconnect') {
      const cfg = voice.getVoiceConfig(i.guildId);
      voice.setVoiceConfig(i.guildId, { autoReconnect: !cfg.autoReconnect }, i.guild);
      return i.update(buildVoicePanel(i.guild));
    }
    if (value === 'send_silent') {
      try {
        voice.sendSilentOpusFrame(i.guildId, i.guild);
        return i.update(buildVoicePanel(i.guild));
      } catch (e) {
        return i.reply({ content: `⚠️ ${e.message}`, ...eph });
      }
    }
    if (value === 'join_user') {
      const targetChId = i.member?.voice?.channelId || voice.getVoiceConfig(i.guildId).channelId;
      if (!targetChId) {
        return i.reply({ content: '⚠️ Join a voice channel first or use `/voice join`.', ...eph });
      }
      await i.deferUpdate();
      try {
        await voice.joinChannel(i.guild, targetChId);
        return i.editReply(buildVoicePanel(i.guild));
      } catch (e) {
        return i.followUp({ content: `⚠️ ${e.message}`, ...eph });
      }
    }
    if (value === 'leave') {
      voice.leaveChannel(i.guildId, i.guild);
      return i.update(buildVoicePanel(i.guild));
    }
  }
}

async function handle(i) {
  if (i.isButton?.() && String(i.customId || '').startsWith('qlog:')) {
    try { await handleButton(i); } catch (e) { console.error('button failed:', e); }
    return;
  }
  if (!i.isChatInputCommand() || !i.guild) return;
  const req = requiredAccess(i);
  const access = await checkServerAccess(i.client, i.user.id, i.guildId, { ...req, fresh: !!(req.requireEdit || req.requireOwner) });
  if (!access.allowed) {
    return i.reply({ content: `🔒 ${access.reason}.`, ...eph });
  }
  try { await handlers[i.commandName]?.(i); }
  catch (e) {
    console.error(`/${i.commandName} failed:`, e);
    const msg = { content: `⚠️ ${e.message || 'Something went wrong.'}`, ...eph };
    (i.replied || i.deferred ? i.followUp(msg) : i.reply(msg)).catch(() => {});
  }
}

module.exports = { defs, handle, buildVoicePanel };
