# Qlog

A multi-server Discord logging & backup bot and web dashboard with all features unlocked (no subscription plans), strict per-server isolation by Server ID, and role-based edit permissions.

## Setup
1. https://discord.com/developers/applications → New Application → **Bot**. Copy the token.
2. Bot → **Privileged Gateway Intents**: enable **Server Members** and **Message Content**, and make sure **Requires OAuth2 Code Grant** is **OFF**.
3. Invite the bot (replace `CLIENT_ID`):
   `https://discord.com/oauth2/authorize?client_id=CLIENT_ID&scope=bot%20applications.commands&permissions=1099511745696`
4. OAuth2 → copy the **Client ID** and **Client Secret**, and add this redirect: `http://localhost:3000/auth/callback`
5. `cp .env.example .env` and fill it in (leave `GUILD_ID=` blank to manage multiple servers).
6. `npm install && npm start` (Node 22.5+, uses built-in `node:sqlite`), then open http://localhost:3000 and log in with Discord.

## Multi-Server & Access Control
- **Manage multiple servers**: Leave `GUILD_ID=` empty in `.env` and invite the bot to any server you want. Use the **Servers** page or sidebar switcher to switch servers—Discord OAuth (`identify guilds`) only checks your shared servers for fast, scalable lookups.
- **Server ID isolation**: Every API request, log search, attachment download, CSV export, live SSE stream, and slash command is strictly verified against the requested `serverId` (`guild_id`).
- **Edit permissions**: Only the **server owner** or a member with the **configured admin role** for that server can edit settings. Members with **Manage Server** who aren't the owner or admin role get read-only view access.
- **Admin role management**: Only the **server owner** can configure the server's admin role (via **Settings → Admin role** or `/adminrole set`).

## Features (All Unlocked)
- **Qlog card format** (`qlog`), classic **Embed**, **Compact**, and **JSON** log formats with 1-click **User ID** and **Customise** buttons.
- **28-day deleted message & file retention**, **365-day searchable history**, **CSV export**, **voice moderator attribution**, and up to **50 automations per server** (configurable in `src/config.js`).
- **Reliable delivery**: Logs are saved before sending, failed sends retry automatically, offline audit-log actions are replayed on restart, and daily SQLite backups keep the latest 7 snapshots.
- **Encryption at rest**: Messages and recovered attachments are AES-256-GCM encrypted in `data/attachments/<guildId>/<messageId>/`.
