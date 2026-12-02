const { PermissionFlagsBits } = require('discord.js');
const db = require('./db');
const config = require('./config');

const SNOWFLAKE_RE = /^\d{15,20}$/;
const MEMBER_TTL_MS = 30_000;
const MAX_MEMBER_STAMP = 5000;
const memberStamp = new Map(); // `${guildId}:${userId}` -> timestamp

function isValidSnowflake(id) {
  return typeof id === 'string' && SNOWFLAKE_RE.test(id);
}

function isAllowedUser(userId) {
  if (!isValidSnowflake(userId)) return false;
  if (!config.allowedUserIds.length) return true;
  return config.allowedUserIds.includes(userId);
}

function isOperator(userId) {
  return isValidSnowflake(userId) && config.operatorUserIds.includes(userId);
}

function isAllowedGuild(guildId) {
  if (!isValidSnowflake(guildId)) return false;
  if (!config.allowedGuildIds.length) return true;
  return config.allowedGuildIds.includes(guildId);
}

function getAdminRoleIds(guildId) {
  if (!isValidSnowflake(guildId)) return [];
  const row = db.getGuild(guildId);
  if (row.admin_role_id && row.admin_role_id.trim()) {
    return row.admin_role_id.split(',').map((s) => s.trim()).filter(isValidSnowflake);
  }
  return config.adminRoleIds.filter(isValidSnowflake);
}

function setAdminRoleIds(guildId, roleIds) {
  db.getGuild(guildId);
  const clean = (Array.isArray(roleIds) ? roleIds : [roleIds])
    .map((s) => String(s || '').trim())
    .filter(isValidSnowflake);
  const val = clean.length ? [...new Set(clean)].join(',') : null;
  db.prepare('UPDATE guilds SET admin_role_id=? WHERE guild_id=?').run(val, guildId);
  return getAdminRoleIds(guildId);
}

async function resolveMember(guild, userId, fresh = false) {
  if (!guild || !isValidSnowflake(userId)) return null;
  const key = `${guild.id}:${userId}`;
  const cached = guild.members.cache.get(userId);
  const last = memberStamp.get(key) || 0;
  if (!fresh && cached && Date.now() - last < MEMBER_TTL_MS) return cached;
  const fetched = await guild.members.fetch({ user: userId, force: fresh }).catch(() => null);
  if (fetched) {
    if (memberStamp.size >= MAX_MEMBER_STAMP) {
      const cutoff = Date.now() - MEMBER_TTL_MS;
      for (const [k, ts] of memberStamp) {
        if (ts < cutoff) memberStamp.delete(k);
        if (memberStamp.size < MAX_MEMBER_STAMP) break;
      }
      while (memberStamp.size >= MAX_MEMBER_STAMP) {
        memberStamp.delete(memberStamp.keys().next().value);
      }
    }
    memberStamp.set(key, Date.now());
  } else {
    memberStamp.delete(key);
  }
  return fetched;
}

/**
 * Enforces strict server-ID isolation and role-based permissions:
 * - A user can ONLY view or change data for a specific server ID they belong to and are authorized for.
 * - Only the server owner OR a member holding the configured admin role(s) for that server can view logs/backups or edit settings.
 * - Manage Server without the owner/admin role does NOT grant read access to deleted messages or attachments.
 * - Owner-only actions (e.g. changing the admin role) require the server owner.
 */
async function checkServerAccess(client, userId, serverId, { requireEdit = false, requireOwner = false, fresh = false } = {}) {
  if (!isValidSnowflake(userId)) {
    return { allowed: false, code: 401, reason: 'Invalid user session' };
  }
  if (!isAllowedUser(userId)) {
    return { allowed: false, code: 403, reason: 'Your account is not authorized to access this dashboard' };
  }
  if (!isValidSnowflake(serverId)) {
    return { allowed: false, code: 400, reason: 'Invalid server ID' };
  }
  if (!isAllowedGuild(serverId)) {
    return { allowed: false, code: 403, reason: 'This server is not enabled for this bot' };
  }
  const guild = client.guilds.cache.get(serverId);
  if (!guild) {
    return { allowed: false, code: 404, reason: 'Server not found or bot is not in this server' };
  }

  const isOwner = guild.ownerId === userId;
  const member = await resolveMember(guild, userId, fresh);
  if (!isOwner && !member) {
    return { allowed: false, code: 403, reason: 'You are not a member of this server' };
  }

  const adminRoleIds = getAdminRoleIds(guild.id);
  const hasAdminRole = !!member && adminRoleIds.some((rid) => member.roles.cache.has(rid));

  const canEdit = isOwner || hasAdminRole;
  const canView = canEdit;
  const role = isOwner ? 'owner' : hasAdminRole ? 'admin' : 'none';

  if (!canView) {
    return { allowed: false, code: 403, reason: 'Only the server owner or configured admin role can access this server' };
  }
  if (requireOwner && !isOwner) {
    return { allowed: false, code: 403, reason: 'Only the server owner can perform this action' };
  }
  if (requireEdit && !canEdit) {
    return { allowed: false, code: 403, reason: 'Only the server owner or a user with the configured admin role can edit settings' };
  }

  return { allowed: true, guild, member, isOwner, hasAdminRole, canView, canEdit, adminRoleIds, role };
}

/**
 * Returns only the servers this user can access.
 * When `candidateGuildIds` (from Discord OAuth2 `guilds` scope) is provided,
 * only the intersection with the bot's guilds is checked — scaling cleanly to many servers.
 */
async function getAccessibleGuilds(client, userId, candidateGuildIds = null) {
  const candidates = [];
  if (candidateGuildIds && candidateGuildIds.size) {
    for (const gid of candidateGuildIds) {
      if (!isAllowedGuild(gid)) continue;
      const g = client.guilds.cache.get(gid);
      if (g) candidates.push(g);
    }
  } else {
    for (const g of client.guilds.cache.values()) {
      if (isAllowedGuild(g.id)) candidates.push(g);
    }
  }

  const results = await Promise.all(candidates.map((g) => checkServerAccess(client, userId, g.id)));
  const out = [];
  for (let i = 0; i < candidates.length; i++) {
    const g = candidates[i], res = results[i];
    if (res.allowed) {
      out.push({
        id: g.id,
        name: g.name,
        icon: g.icon,
        memberCount: g.memberCount,
        isOwner: res.isOwner,
        hasAdminRole: res.hasAdminRole,
        canEdit: res.canEdit,
        role: res.role,
      });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = {
  isValidSnowflake,
  isAllowedGuild,
  isAllowedUser,
  isOperator,
  getAdminRoleIds,
  setAdminRoleIds,
  checkServerAccess,
  getAccessibleGuilds,
};
