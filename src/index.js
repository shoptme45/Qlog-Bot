const config = require('./config');
const { Client, GatewayIntentBits: I, Partials, Events } = require('discord.js');
const db = require('./db');
const { isAllowedGuild } = require('./access');
const events = require('./events');
const commands = require('./commands');
const maintenance = require('./maintenance');
const serverBackup = require('./serverBackup');
const dashboard = require('./server');
const voice = require('./voice');

const client = new Client({
  intents: [I.Guilds, I.GuildMembers, I.GuildMessages, I.MessageContent, I.GuildVoiceStates,
    I.GuildModeration, I.GuildInvites, I.GuildExpressions, I.GuildWebhooks],
  partials: [Partials.Message, Partials.Channel, Partials.GuildMember],
});

async function initGuild(guild) {
  db.getGuild(guild.id);
  await events.refreshInvites(guild);
}

events.register(client, { onGuildJoin: initGuild });
client.on(Events.InteractionCreate, commands.handle);

client.once(Events.ClientReady, async () => {
  console.log(`Logged in as ${client.user.tag}`);
  await client.application.commands.set(commands.defs).catch((e) => console.error('global command sync failed:', e.message));

  const active = [];
  for (const g of client.guilds.cache.values()) {
    if (!isAllowedGuild(g.id)) {
      await g.leave().catch(() => {});
      continue;
    }
    await initGuild(g);
    // Older versions registered commands per server; they show up as duplicates beside the global ones.
    const stale = await g.commands.fetch().catch(() => null);
    if (stale?.size) {
      await g.commands.set([]).then(() => console.log(`Removed ${stale.size} stale server-specific command(s) in ${g.name}`)).catch(() => {});
    }
    active.push(g);
  }
  if (!active.length) {
    console.warn('Bot is not in any server yet — invite it first.');
  }
  events.purge();
  maintenance.start(client);
  serverBackup.startAutoBackups(client);
  dashboard.start(client);
  voice.restoreVoiceConnections(client).catch((e) => console.error('voice restore failed:', e.message));
  setInterval(events.purge, 15 * 60 * 1000);
  console.log(`Ready in ${active.length} server(s): ${active.map((g) => g.name).join(', ') || 'none'}`);
});

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
client.login(config.token);
