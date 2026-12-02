const fs = require('fs');

fs.mkdirSync('data/attachments', { recursive: true });
fs.mkdirSync('data/server-backups', { recursive: true });

let db;
try {
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = fs.existsSync('data/quark.db') && !fs.existsSync('data/qlog.db') ? 'data/quark.db' : 'data/qlog.db';
  db = new DatabaseSync(dbPath);
  db.dbPath = dbPath;
} catch {
  const Database = require('better-sqlite3');
  const dbPath = fs.existsSync('data/quark.db') && !fs.existsSync('data/qlog.db') ? 'data/quark.db' : 'data/qlog.db';
  db = new Database(dbPath);
  db.dbPath = dbPath;
}

db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
CREATE TABLE IF NOT EXISTS guilds(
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
CREATE TABLE IF NOT EXISTS channels(guild_id TEXT, category TEXT, channel_id TEXT, format TEXT, enabled INTEGER DEFAULT 1, PRIMARY KEY(guild_id, category));
CREATE TABLE IF NOT EXISTS ignores(guild_id TEXT, type TEXT, target_id TEXT, PRIMARY KEY(guild_id, type, target_id));
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT, author_id TEXT, content TEXT, attachments TEXT, stickers TEXT, created_at INTEGER, ignored INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS idx_msg_created ON messages(created_at);
CREATE INDEX IF NOT EXISTS idx_msg_guild ON messages(guild_id, created_at);
CREATE TABLE IF NOT EXISTS edits(message_id TEXT, content TEXT, ts INTEGER);
CREATE INDEX IF NOT EXISTS idx_edits_msg ON edits(message_id, ts);
CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT, category TEXT, event TEXT, actor_id TEXT, user_id TEXT, channel_id TEXT, content TEXT, ts INTEGER, status TEXT DEFAULT 'delivered', error TEXT, payload TEXT, ref TEXT);
CREATE INDEX IF NOT EXISTS idx_logs ON logs(guild_id, ts);
CREATE INDEX IF NOT EXISTS idx_logs_guild_id ON logs(guild_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_logs_guild_status ON logs(guild_id, status, ts);
CREATE TABLE IF NOT EXISTS automations(id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT, name TEXT, event TEXT, contains TEXT, action TEXT, arg TEXT);
CREATE INDEX IF NOT EXISTS idx_auto_guild ON automations(guild_id);
CREATE TABLE IF NOT EXISTS server_backups(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'manual',
  label TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT,
  role_count INTEGER DEFAULT 0,
  category_count INTEGER DEFAULT 0,
  channel_count INTEGER DEFAULT 0,
  emoji_count INTEGER DEFAULT 0,
  message_count INTEGER DEFAULT 0,
  media_count INTEGER DEFAULT 0,
  media_dir TEXT,
  file_path TEXT NOT NULL,
  size_bytes INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_srv_backups_guild ON server_backups(guild_id, created_at DESC);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
`);

const addCol = (t, c, def) => { try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`); } catch { /* already there */ } };
addCol('guilds', 'admin_role_id', 'TEXT');
addCol('guilds', 'auto_backup_enabled', 'INTEGER DEFAULT 1');
addCol('guilds', 'auto_backup_hours', 'INTEGER DEFAULT 24');
addCol('guilds', 'auto_backup_keep', 'INTEGER DEFAULT 7');
addCol('guilds', 'last_server_backup', 'INTEGER DEFAULT 0');
addCol('guilds', 'voice_channel_id', 'TEXT');
addCol('guilds', 'voice_silent_frames', 'INTEGER DEFAULT 1');
addCol('guilds', 'voice_auto_reconnect', 'INTEGER DEFAULT 1');
addCol('guilds', 'voice_interval_sec', 'INTEGER DEFAULT 20');
addCol('guilds', 'voice_self_deaf', 'INTEGER DEFAULT 1');
addCol('guilds', 'voice_self_mute', 'INTEGER DEFAULT 0');
addCol('guilds', 'voice_active', 'INTEGER DEFAULT 0');
addCol('channels', 'format', 'TEXT');
addCol('channels', 'enabled', 'INTEGER DEFAULT 1');
addCol('logs', 'status', "TEXT DEFAULT 'delivered'");
addCol('logs', 'error', 'TEXT');
addCol('logs', 'payload', 'TEXT');
addCol('logs', 'ref', 'TEXT');
addCol('messages', 'ignored', 'INTEGER DEFAULT 0');
addCol('messages', 'deleted', 'INTEGER DEFAULT 0');
addCol('server_backups', 'message_count', 'INTEGER DEFAULT 0');
addCol('server_backups', 'media_count', 'INTEGER DEFAULT 0');
addCol('server_backups', 'media_dir', 'TEXT');
const dropCol = (t, c) => { try { db.exec(`ALTER TABLE ${t} DROP COLUMN ${c}`); } catch { /* already removed */ } };
dropCol('server_backups', 'gdrive_file_id');
dropCol('server_backups', 'gdrive_synced_at');

if (typeof db.backup !== 'function') {
  db.backup = async (dest) => {
    fs.rmSync(dest, { force: true });
    const escaped = String(dest).replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  };
}

db.getMeta = (k) => db.prepare('SELECT value FROM meta WHERE key=?').get(k)?.value;
db.setMeta = (k, v) => db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));

db.getGuild = (id) => {
  db.prepare('INSERT OR IGNORE INTO guilds(guild_id) VALUES (?)').run(id);
  return db.prepare('SELECT * FROM guilds WHERE guild_id=?').get(id);
};

module.exports = db;
