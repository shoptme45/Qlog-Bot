const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { encBuf, decBuf } = require('./util');

const MAGIC = Buffer.from('QLOGG2\0\1', 'binary'); // 8-byte header for server-bound double-encrypted backup
const tokenCache = { accessToken: null, expiresAt: 0 };
const guildFolderCache = new Map(); // guildId -> Drive folderId

function getOuterSecret() {
  return config.gdriveBackup.key || `${process.env.ENCRYPTION_KEY}::qlog-gdrive-layer2`;
}

function deriveOuterKey(salt) {
  return crypto.scryptSync(getOuterSecret(), salt, 32, { N: 16384, r: 8, p: 1 });
}

/**
 * Layer 2 ChaCha20-Poly1305 encryption cryptographically bound to `guildId` via AAD.
 * Even if a file is copied between server folders in Google Drive, another server ID cannot decrypt it.
 */
function outerEncrypt(innerCipherBuf, guildId) {
  if (!guildId) throw new Error('Server ID is required for double encryption');
  const salt = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(12);
  const key = deriveOuterKey(salt);
  const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(`guild:${guildId}`, 'utf8'));
  const data = Buffer.concat([cipher.update(innerCipherBuf), cipher.final()]);
  return Buffer.concat([MAGIC, salt, nonce, cipher.getAuthTag(), data]);
}

function outerDecrypt(doubleBuf, guildId) {
  if (!guildId) throw new Error('Server ID is required to decrypt backup');
  if (!Buffer.isBuffer(doubleBuf) || doubleBuf.length < 8 + 16 + 12 + 16) {
    throw new Error('Invalid double-encrypted backup file');
  }
  if (!doubleBuf.subarray(0, 8).equals(MAGIC)) {
    throw new Error('Unrecognized Qlog Google Drive backup header');
  }
  const salt = doubleBuf.subarray(8, 24);
  const nonce = doubleBuf.subarray(24, 36);
  const tag = doubleBuf.subarray(36, 52);
  const data = doubleBuf.subarray(52);
  const key = deriveOuterKey(salt);
  const decipher = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(`guild:${guildId}`, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function doubleEncryptPlain(plainBuf, guildId) {
  return outerEncrypt(encBuf(plainBuf), guildId);
}

function doubleDecryptPlain(doubleBuf, guildId) {
  return decBuf(outerDecrypt(doubleBuf, guildId));
}

function isConfigured() {
  const g = config.gdriveBackup;
  return !!(g.clientId && g.clientSecret && g.refreshToken && g.folderId);
}

function statusInfo() {
  const g = config.gdriveBackup;
  return {
    configured: isConfigured(),
    folderId: g.folderId || null,
    hasSeparateKey: !!g.key,
  };
}

async function getAccessToken() {
  if (tokenCache.accessToken && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.accessToken;
  }
  const g = config.gdriveBackup;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: g.clientId,
      client_secret: g.clientSecret,
      refresh_token: g.refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`Google OAuth error: ${json.error_description || json.error || res.status}`);
  }
  tokenCache.accessToken = json.access_token;
  tokenCache.expiresAt = Date.now() + (Number(json.expires_in) || 3500) * 1000;
  return tokenCache.accessToken;
}

async function driveJson(url, opts = {}) {
  const token = await getAccessToken();
  const res = await fetch(url, {
    ...opts,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(opts.headers || {}),
    },
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    throw new Error(`Google Drive API ${res.status}: ${json?.error?.message || text.slice(0, 140)}`);
  }
  return json;
}

async function testConnection() {
  if (!isConfigured()) throw new Error('Set GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET, GDRIVE_REFRESH_TOKEN, and GDRIVE_FOLDER_ID in .env');
  const g = config.gdriveBackup;
  const folder = await driveJson(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(g.folderId)}?fields=id,name,mimeType`);
  if (folder.mimeType !== 'application/vnd.google-apps.folder') {
    throw new Error('GDRIVE_FOLDER_ID is not a Google Drive folder');
  }
  return { folderId: folder.id, folderName: folder.name, hasSeparateKey: !!g.key };
}

/**
 * Ensures an isolated per-server subfolder `guild_<guildId>` exists inside GDRIVE_FOLDER_ID.
 */
async function ensureGuildFolder(guildId) {
  if (guildFolderCache.has(guildId)) return guildFolderCache.get(guildId);
  const parentId = config.gdriveBackup.folderId;
  const folderName = `guild_${guildId}`;
  const q = `name='${folderName}' and '${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const list = await driveJson(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)`);
  if (list?.files?.length) {
    guildFolderCache.set(guildId, list.files[0].id);
    return list.files[0].id;
  }
  const created = await driveJson('https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId],
      appProperties: { qlogGuildId: String(guildId) },
    }),
  });
  guildFolderCache.set(guildId, created.id);
  return created.id;
}

async function uploadMultipart(parentFolderId, name, buf, appProperties = {}) {
  const token = await getAccessToken();
  const boundary = 'qlog_boundary_' + crypto.randomBytes(12).toString('hex');
  const meta = JSON.stringify({
    name,
    parents: [parentFolderId],
    mimeType: 'application/octet-stream',
    appProperties,
  });
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--`, 'utf8');
  const body = Buffer.concat([head, buf, tail]);

  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.id) {
    throw new Error(`Google Drive upload failed (${res.status}): ${json?.error?.message || 'unknown error'}`);
  }
  return json;
}

/**
 * Double-encrypts an already AES-256-GCM encrypted backup (.qbak + optional _media/*.enc)
 * with server-bound ChaCha20-Poly1305 (AAD = guild:<guildId>) and uploads to Google Drive
 * inside that server's isolated folder `guild_<guildId>`.
 */
async function uploadBackupToGDrive(guildId, backupId, filePath, mediaDir = null) {
  if (!isConfigured()) return null;
  if (!fs.existsSync(filePath)) throw new Error('Local backup file not found');

  const guildFolderId = await ensureGuildFolder(guildId);
  const baseName = path.basename(filePath).replace(/\.qbak$/, '');
  const innerMain = fs.readFileSync(filePath);
  const doubleMain = outerEncrypt(innerMain, guildId);
  const uploaded = await uploadMultipart(guildFolderId, `${baseName}.qbak2`, doubleMain, {
    qlogGuildId: String(guildId),
    qlogBackupId: String(backupId),
    qlogKind: 'snapshot',
  });

  let mediaUploaded = 0;
  if (mediaDir && fs.existsSync(mediaDir)) {
    const files = fs.readdirSync(mediaDir).filter((n) => fs.statSync(path.join(mediaDir, n)).isFile());
    if (files.length) {
      const mediaFolder = await driveJson('https://www.googleapis.com/drive/v3/files?fields=id', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `${baseName}_media`,
          mimeType: 'application/vnd.google-apps.folder',
          parents: [guildFolderId],
          appProperties: { qlogGuildId: String(guildId), qlogBackupId: String(backupId), qlogKind: 'media_dir' },
        }),
      });
      for (const name of files) {
        try {
          const innerMedia = fs.readFileSync(path.join(mediaDir, name));
          const doubleMedia = outerEncrypt(innerMedia, guildId);
          await uploadMultipart(mediaFolder.id, `${name}2`, doubleMedia, {
            qlogGuildId: String(guildId),
            qlogBackupId: String(backupId),
            qlogKind: 'media',
          });
          mediaUploaded++;
        } catch (e) {
          console.error(`Google Drive media upload skipped (${name}):`, e.message);
        }
      }
    }
  }

  return { fileId: uploaded.id, mediaUploaded, syncedAt: Date.now() };
}

/**
 * Downloads a backup from Google Drive ONLY if its metadata & ChaCha20-Poly1305 AAD
 * strictly match the requested `guildId`.
 */
async function downloadBackupFromGDrive(guildId, fileId) {
  if (!isConfigured() || !fileId) throw new Error('Google Drive backup not configured');
  const meta = await driveJson(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,appProperties`);
  if (meta?.appProperties?.qlogGuildId && meta.appProperties.qlogGuildId !== String(guildId)) {
    throw new Error('Access denied: this backup belongs to a different server ID');
  }
  const token = await getAccessToken();
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Google Drive download failed (${res.status})`);
  const doubleBuf = Buffer.from(await res.arrayBuffer());
  const plain = doubleDecryptPlain(doubleBuf, guildId);
  const snap = JSON.parse(plain.toString('utf8'));
  if (snap?.server?.id && String(snap.server.id) !== String(guildId)) {
    throw new Error('Access denied: backup snapshot server ID mismatch');
  }
  return snap;
}

async function deleteFile(guildId, fileId) {
  if (!isConfigured() || !fileId) return false;
  try {
    const meta = await driveJson(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,appProperties`);
    if (meta?.appProperties?.qlogGuildId && meta.appProperties.qlogGuildId !== String(guildId)) return false;
    await driveJson(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
    return true;
  } catch { return false; }
}

module.exports = {
  outerEncrypt,
  outerDecrypt,
  doubleEncryptPlain,
  doubleDecryptPlain,
  isConfigured,
  statusInfo,
  testConnection,
  uploadBackupToGDrive,
  downloadBackupFromGDrive,
  deleteFile,
};
