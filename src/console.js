const readline = require('readline');
const db = require('./db');
const M = require('./maintenance');
const SB = require('./serverBackup');

function resolveGuild(client, guildId) {
  if (guildId) {
    const g = client.guilds.cache.get(guildId);
    if (!g) throw new Error(`Bot is not in server ${guildId}`);
    return g;
  }
  const all = [...client.guilds.cache.values()];
  if (all.length === 1) return all[0];
  if (!all.length) throw new Error('Bot is not in any server yet.');
  throw new Error('Multiple servers active — pass <guild_id>. Run "servers" to list IDs.');
}

async function handleLine(client, raw) {
  const line = String(raw || '').trim();
  if (!line) return;
  const parts = line.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const sub = (parts[1] || '').toLowerCase();

  if (cmd === 'help' || cmd === '?') {
    console.log([
      'Console commands:',
      '  servers                                     List connected servers and IDs',
      '  backup list [guild_id]                      List saved server backups',
      '  backup create [guild_id] [label]            Create a manual full-server backup',
      '  backup restore <id> [guild_id] [--exact]    Restore backup (add --exact for full revert)',
      '  db list                                     List SQLite database backups',
      '  db backup                                   Create a SQLite database backup now',
    ].join('\n'));
    return;
  }

  if (cmd === 'servers') {
    const list = [...client.guilds.cache.values()];
    if (!list.length) return console.log('No connected servers.');
    for (const g of list) console.log(`  ${g.id}  ${g.name} (${g.memberCount} members)`);
    return;
  }

  if (cmd === 'db') {
    if (sub === 'list') {
      const list = M.listBackups();
      if (!list.length) return console.log('No database backups yet.');
      for (const b of list) console.log(`  ${b.name} (${Math.round(b.size / 1024)} KB)`);
      return;
    }
    if (sub === 'backup') {
      const name = await M.backupNow();
      console.log(`Database backup created: ${name}`);
      return;
    }
    console.log('Usage: db list | db backup');
    return;
  }

  if (cmd === 'backup') {
    if (sub === 'list') {
      const g = resolveGuild(client, parts[2]);
      const rows = SB.listServerBackups(g.id);
      if (!rows.length) return console.log(`No server backups for ${g.name} (${g.id}).`);
      console.log(`Backups for ${g.name} (${g.id}):`);
      for (const b of rows) {
        const dt = new Date(b.created_at).toISOString();
        console.log(`  #${b.id} [${b.type}] ${b.label || '(no label)'} — ${b.role_count} roles, ${b.channel_count} ch, ${b.message_count || 0} msgs, ${b.media_count || 0} files — ${dt}`);
      }
      return;
    }

    if (sub === 'create') {
      const maybeId = parts[2] && /^\d{15,20}$/.test(parts[2]) ? parts[2] : null;
      const g = resolveGuild(client, maybeId);
      const label = (maybeId ? parts.slice(3) : parts.slice(2)).join(' ').trim() || 'Console manual backup';
      console.log(`Creating backup for ${g.name} (${g.id})...`);
      const b = await SB.createServerBackup(g, { type: 'manual', label, createdBy: 'console' });
      console.log(`Backup #${b.id} created (${b.role_count} roles, ${b.channel_count} channels, ${b.message_count || 0} msgs, ${b.media_count || 0} files).`);
      return;
    }

    if (sub === 'restore') {
      const flags = new Set(parts.slice(2).filter((p) => p.startsWith('--')));
      const args = parts.slice(2).filter((p) => !p.startsWith('--'));
      const backupId = args[0];
      if (!backupId || !/^\d+$/.test(backupId)) {
        return console.log('Usage: backup restore <id> [guild_id] [--exact] [--no-safety] [--no-messages] [--no-emojis]');
      }
      let guildId = args[1] || null;
      if (!guildId) {
        const row = db.prepare('SELECT guild_id FROM server_backups WHERE id=?').get(Number(backupId));
        if (row?.guild_id) guildId = row.guild_id;
      }
      const g = resolveGuild(client, guildId);
      const clearExisting = flags.has('--exact');
      console.log(`Restoring backup #${backupId} to ${g.name} (${g.id}) [mode=${clearExisting ? 'exact' : 'safe'}]...`);
      const stats = await SB.restoreServerBackup(g, backupId, {
        clearExisting,
        safetyBackup: !flags.has('--no-safety'),
        restoreMessages: !flags.has('--no-messages'),
        restoreEmojis: !flags.has('--no-emojis'),
        actorId: 'console',
      });
      console.log(
        `Restore complete: ${stats.rolesCreated} roles created, ${stats.rolesUpdated} updated, ` +
        `${stats.channelsCreated} channels created, ${stats.channelsUpdated} updated, ` +
        `${stats.emojisCreated} emojis, ${stats.messagesRestored} msgs, ${stats.mediaRestored} files` +
        (stats.safetyBackupId ? ` (safety backup #${stats.safetyBackupId})` : ''),
      );
      return;
    }

    console.log('Usage: backup list [guild_id] | backup create [guild_id] [label] | backup restore <id> [guild_id] [--exact]');
    return;
  }

  console.log(`Unknown command "${line}". Type "help" for console commands.`);
}

function start(client) {
  if (!process.stdin || process.stdin.isTTY === false && process.stdin.destroyed) return null;
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    handleLine(client, line).catch((e) => console.error('Console command error:', e.message));
  });
  console.log('Console ready. Type "help" for commands (e.g. "backup list", "backup restore <id>").');
  return rl;
}

module.exports = { start, handleLine };
