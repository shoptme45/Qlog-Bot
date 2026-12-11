const readline = require('readline');
const db = require('./db');
const M = require('./maintenance');
const SB = require('./serverBackup');

function fmtBytes(n) {
  const b = Number(n || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

function fmtDate(ts) {
  return new Date(Number(ts || 0)).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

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
  const parts = [];
  for (const m of line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    parts.push(m[1] ?? m[2] ?? m[3]);
  }
  if (!parts.length) return;
  const cmd = parts[0].toLowerCase();
  const sub = (parts[1] || '').toLowerCase();

  if (cmd === 'help' || cmd === '?') {
    console.log([
      'Console commands:',
      '  servers                                                  List connected servers and IDs',
      '  backup list [guild_id]                                   List saved server backups (aligned table)',
      '  backup create [guild_id] [label]                         Create a manual full-server backup',
      '  backup restore <id> [guild_id] [--exact] [--key <key>]   Restore backup (--exact for full 1:1 revert)',
      '  backup delete <id> [guild_id]                            Delete a saved server backup',
      '  db list                                                  List SQLite database backups',
      '  db backup                                                Create a SQLite database backup now',
      '  key                                                      Show currently loaded ENCRYPTION_KEY from .env',
    ].join('\n'));
    return;
  }

  if (cmd === 'key' || (cmd === 'backup' && sub === 'key')) {
    const k = process.env.ENCRYPTION_KEY || '';
    console.log(`Current ENCRYPTION_KEY: ${JSON.stringify(k)} (length: ${k.length})`);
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
      const table = [
        ['ID', 'TYPE', 'ROLES', 'CH', 'MSGS', 'FILES', 'SIZE', 'DATE', 'LABEL'],
        ...rows.map((b) => [
          `#${b.id}`,
          String(b.type || 'manual'),
          String(b.role_count || 0),
          String(b.channel_count || 0),
          String(b.message_count || 0),
          String(b.media_count || 0),
          fmtBytes(b.size_bytes),
          fmtDate(b.created_at),
          b.label || '(no label)',
        ]),
      ];
      const widths = table[0].map((_, idx) => Math.max(...table.map((r) => r[idx].length)));
      for (let i = 0; i < table.length; i++) {
        const rowStr = table[i].map((cell, idx) => (idx === table[i].length - 1 ? cell : cell.padEnd(widths[idx]))).join('  ');
        console.log('  ' + rowStr);
        if (i === 0) console.log('  ' + widths.map((w) => '-'.repeat(w)).join('  '));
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

    if (sub === 'delete' || sub === 'rm') {
      const backupId = parts[2];
      if (!backupId || !/^\d+$/.test(backupId)) {
        return console.log('Usage: backup delete <id> [guild_id]');
      }
      let guildId = parts[3] || null;
      if (!guildId) {
        const row = db.prepare('SELECT guild_id FROM server_backups WHERE id=?').get(Number(backupId));
        if (row?.guild_id) guildId = row.guild_id;
      }
      const g = resolveGuild(client, guildId);
      const ok = SB.deleteServerBackup(g.id, backupId);
      console.log(ok ? `Deleted backup #${backupId} from ${g.name} (${g.id}).` : `Backup #${backupId} not found for ${g.name} (${g.id}).`);
      return;
    }

    if (sub === 'restore') {
      const rest = parts.slice(2);
      const flags = new Set();
      const args = [];
      let decryptKey = null;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--key' && rest[i + 1]) {
          decryptKey = rest[++i];
        } else if (rest[i].startsWith('--key=')) {
          decryptKey = rest[i].slice(6);
        } else if (rest[i].startsWith('--')) {
          flags.add(rest[i]);
        } else {
          args.push(rest[i]);
        }
      }
      const backupId = args[0];
      if (!backupId || !/^\d+$/.test(backupId)) {
        return console.log('Usage: backup restore <id> [guild_id] [--exact] [--no-safety] [--no-messages] [--no-emojis] [--key <old_key>]');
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
        decryptKey,
      });
      console.log(
        `Restore complete: ${stats.rolesCreated} roles created, ${stats.rolesUpdated} updated, ` +
        `${stats.channelsCreated} channels created, ${stats.channelsUpdated} updated, ` +
        `${stats.emojisCreated} emojis, ${stats.messagesRestored} msgs, ${stats.mediaRestored} files` +
        (stats.safetyBackupId ? ` (safety backup #${stats.safetyBackupId})` : ''),
      );
      return;
    }

    console.log('Usage: backup list [guild_id] | backup create [guild_id] [label] | backup restore <id> [guild_id] [--exact] | backup delete <id> [guild_id]');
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
  console.log('Console ready. Type "help" for commands (e.g. "backup list", "backup restore <id>", "backup delete <id>").');
  return rl;
}

module.exports = { start, handleLine };
