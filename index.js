const {
  Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, ChannelType,
  PermissionFlagsBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder,
  ButtonStyle, ActivityType, StringSelectMenuBuilder, Partials, AttachmentBuilder
} = require('discord.js');
const Database = require('better-sqlite3');
const path = require('node:path');

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
// Trusted bot owner configured by the user.
const TRUSTED_OWNER_ID = '1312960418288898062';
const adminRoleAllowed = member => !!member?.roles?.cache?.some(role => role.name.toLowerCase() === 'administration');
// Moderator access is based on the server's role hierarchy: the Moderator role
// and any role positioned above it are trusted for staff-only commands.
function hasModeratorOrAbove(member, guild) {
  if (!member || !guild) return false;
  const moderatorRole = guild.roles.cache.find(role => role.name.trim().toLowerCase() === 'moderator');
  if (!moderatorRole) return false;
  return member.roles.cache.some(role => role.id === moderatorRole.id || role.position > moderatorRole.position);
}
const canConfigureSafety = (interaction, guild) => interaction.user.id === TRUSTED_OWNER_ID || interaction.user.id === guild?.ownerId || !!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) || !!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) || adminRoleAllowed(interaction.member);

if (!TOKEN || !CLIENT_ID) {
  console.error('Missing DISCORD_TOKEN or CLIENT_ID.');
  process.exit(1);
}
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildInvites, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildPresences, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.MessageContent], partials: [Partials.Message, Partials.Channel, Partials.Reaction], allowedMentions: { parse: ['users', 'roles'], repliedUser: false } });
const db = new Database('nexora-rp.sqlite');
db.exec(`CREATE TABLE IF NOT EXISTS chilly_config (guild TEXT NOT NULL, key TEXT NOT NULL, value TEXT, PRIMARY KEY(guild,key))`);
db.exec(`CREATE TABLE IF NOT EXISTS ticket_buttons (guild TEXT NOT NULL, ticket_key TEXT NOT NULL, label TEXT NOT NULL, emoji TEXT, staff_role TEXT NOT NULL, log_channel TEXT NOT NULL, PRIMARY KEY(guild,ticket_key))`);
// Preserve the legacy single-button ticket setup for existing servers and panels.
db.exec(`INSERT OR IGNORE INTO ticket_buttons(guild,ticket_key,label,emoji,staff_role,log_channel) SELECT c.guild,'default','Create Ticket','🎫',r.value,c.value FROM chilly_config c JOIN chilly_config r ON r.guild=c.guild AND r.key='ticket_role' WHERE c.key='ticket_channel'`);
db.exec(`CREATE TABLE IF NOT EXISTS leveling_xp (guild TEXT NOT NULL, user TEXT NOT NULL, xp INTEGER NOT NULL DEFAULT 0, last_message INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(guild,user))`);
db.exec(`CREATE TABLE IF NOT EXISTS leveling_rewards (guild TEXT NOT NULL, level INTEGER NOT NULL, role TEXT NOT NULL, PRIMARY KEY(guild,level))`);
db.exec(`CREATE TABLE IF NOT EXISTS staff_attendance (guild TEXT NOT NULL, country TEXT NOT NULL, user TEXT NOT NULL, day TEXT NOT NULL, first_checkin INTEGER NOT NULL, PRIMARY KEY(guild,country,user,day))`);
db.exec(`CREATE TABLE IF NOT EXISTS staff_activity_events (id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT NOT NULL, user TEXT NOT NULL, action TEXT NOT NULL, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_staff_activity_period ON staff_activity_events(guild,user,created);
CREATE TABLE IF NOT EXISTS staff_online_totals (guild TEXT NOT NULL, user TEXT NOT NULL, status TEXT NOT NULL, seconds INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(guild,user,status));
CREATE TABLE IF NOT EXISTS staff_online_sessions (guild TEXT NOT NULL, user TEXT NOT NULL, status TEXT NOT NULL, started INTEGER NOT NULL, PRIMARY KEY(guild,user));`);
db.exec(`CREATE TABLE IF NOT EXISTS antiabuse_words (guild TEXT NOT NULL, word TEXT NOT NULL, PRIMARY KEY(guild,word))`);
db.exec(`CREATE TABLE IF NOT EXISTS antiabuse_offences (guild TEXT NOT NULL, user TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, last_offence INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(guild,user))`);
db.exec(`CREATE TABLE IF NOT EXISTS whitelist (guild TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, added_by TEXT, created INTEGER, PRIMARY KEY (guild, kind, target))`);
db.exec(`CREATE TABLE IF NOT EXISTS fictional_members (guild TEXT NOT NULL, name TEXT NOT NULL, created INTEGER DEFAULT (strftime('%s','now')), PRIMARY KEY(guild,name))`);
db.exec(`
CREATE TABLE IF NOT EXISTS users (
 guild TEXT, user TEXT, coins INTEGER DEFAULT 0,
 daily INTEGER DEFAULT 0, worked INTEGER DEFAULT 0,
 PRIMARY KEY(guild,user)
);
CREATE TABLE IF NOT EXISTS warnings (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 guild TEXT, user TEXT, moderator TEXT, reason TEXT, created INTEGER
);
CREATE TABLE IF NOT EXISTS inventory (
 guild TEXT, user TEXT, item TEXT, quantity INTEGER DEFAULT 0,
 PRIMARY KEY(guild,user,item)
);
CREATE TABLE IF NOT EXISTS giveaways (
 id TEXT PRIMARY KEY, guild TEXT, channel TEXT, message TEXT,
 prize TEXT, winners INTEGER, ends INTEGER, ended INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS entries (
 giveaway TEXT, user TEXT, PRIMARY KEY(giveaway,user)
);
CREATE TABLE IF NOT EXISTS autoreactions (guild TEXT NOT NULL, trigger TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY(guild,trigger));
CREATE TABLE IF NOT EXISTS reaction_roles (
 guild TEXT NOT NULL, channel TEXT NOT NULL, message TEXT NOT NULL, emoji_key TEXT NOT NULL, emoji_input TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY(guild,message,emoji_key)
);
CREATE TABLE IF NOT EXISTS guild_settings (
 guild TEXT PRIMARY KEY, log_channel TEXT, antinuke INTEGER DEFAULT 0, antiraid INTEGER DEFAULT 0, antilink INTEGER DEFAULT 0, antispam INTEGER DEFAULT 0, antiabuse INTEGER DEFAULT 0
);
`);
// Persistent invite attribution and active-member counts.
db.exec(`CREATE TABLE IF NOT EXISTS invite_tracking (guild TEXT NOT NULL, member TEXT NOT NULL, inviter TEXT, invite_code TEXT, joined_at INTEGER NOT NULL, left_at INTEGER, active INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(guild,member)); CREATE INDEX IF NOT EXISTS idx_invite_tracking_inviter ON invite_tracking(guild,inviter,active);`);
// Global OWO-style economy: one wallet and inventory per Discord user across every server.
db.exec(`
CREATE TABLE IF NOT EXISTS global_users (
 user TEXT PRIMARY KEY, coins INTEGER NOT NULL DEFAULT 0,
 daily INTEGER NOT NULL DEFAULT 0, worked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS global_inventory (
 user TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(user,item)
);
`);
// Import existing server-specific balances/items once. Coins and item quantities are summed;
// cooldown timestamps use MAX so switching servers cannot bypass a cooldown.
if (!db.prepare("SELECT 1 FROM chilly_config WHERE guild='__global_economy__' AND key='migration_v1'").get()) {
 db.transaction(() => {
  db.prepare(`INSERT INTO global_users(user,coins,daily,worked)
   SELECT user, SUM(COALESCE(coins,0)), MAX(COALESCE(daily,0)), MAX(COALESCE(worked,0))
   FROM users WHERE user IS NOT NULL GROUP BY user
   ON CONFLICT(user) DO NOTHING`).run();
  db.prepare(`INSERT INTO global_inventory(user,item,quantity)
   SELECT user,item,SUM(COALESCE(quantity,0)) FROM inventory
   WHERE user IS NOT NULL AND item IS NOT NULL GROUP BY user,item
   ON CONFLICT(user,item) DO NOTHING`).run();
  db.prepare("INSERT INTO chilly_config(guild,key,value) VALUES('__global_economy__','migration_v1','done')").run();
 })();
}


// Migration for older SQLite databases. Keep existing rows; add columns only when missing.
function ensureColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(col => col.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
ensureColumn('users', 'guild', 'TEXT');
ensureColumn('users', 'user', 'TEXT');
ensureColumn('users', 'coins', 'INTEGER DEFAULT 0');
ensureColumn('users', 'daily', 'INTEGER DEFAULT 0');
ensureColumn('users', 'worked', 'INTEGER DEFAULT 0');
ensureColumn('warnings', 'guild', 'TEXT');
ensureColumn('warnings', 'user', 'TEXT');
ensureColumn('warnings', 'moderator', 'TEXT');
ensureColumn('warnings', 'reason', 'TEXT');
ensureColumn('warnings', 'created', 'INTEGER');
ensureColumn('inventory', 'guild', 'TEXT');
ensureColumn('inventory', 'user', 'TEXT');
ensureColumn('inventory', 'item', 'TEXT');
ensureColumn('inventory', 'quantity', 'INTEGER DEFAULT 0');
ensureColumn('giveaways', 'guild', 'TEXT');
ensureColumn('giveaways', 'channel', 'TEXT');
ensureColumn('giveaways', 'message', 'TEXT');
ensureColumn('giveaways', 'prize', 'TEXT');
ensureColumn('giveaways', 'winners', 'INTEGER');
ensureColumn('giveaways', 'ends', 'INTEGER');
ensureColumn('giveaways', 'ended', 'INTEGER DEFAULT 0');
ensureColumn('entries', 'giveaway', 'TEXT');
ensureColumn('entries', 'user', 'TEXT');

const commands = [
 new SlashCommandBuilder().setName('ticket-setup').setDescription('Configure custom ticket buttons and panels')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addSubcommand(sub=>sub.setName('add-button').setDescription('Add a custom ticket button')
   .addStringOption(o=>o.setName('key').setDescription('Unique short key, e.g. support').setMaxLength(30).setRequired(true))
   .addStringOption(o=>o.setName('name').setDescription('Text shown on the ticket button').setMaxLength(80).setRequired(true))
   .addRoleOption(o=>o.setName('staff-role').setDescription('Staff role for this ticket type').setRequired(true))
   .addChannelOption(o=>o.setName('log-channel').setDescription('Log channel for this ticket type').addChannelTypes(ChannelType.GuildText).setRequired(true))
   .addStringOption(o=>o.setName('emoji').setDescription('Optional button emoji').setMaxLength(100).setRequired(false)))
  .addSubcommand(sub=>sub.setName('remove-button').setDescription('Remove a ticket button')
   .addStringOption(o=>o.setName('key').setDescription('Button key to remove').setMaxLength(30).setRequired(true)))
  .addSubcommand(sub=>sub.setName('list-buttons').setDescription('List configured ticket buttons'))
  .addSubcommand(sub=>sub.setName('panel').setDescription('Post a panel with all configured ticket buttons')
   .addChannelOption(o=>o.setName('channel').setDescription('Panel channel').addChannelTypes(ChannelType.GuildText).setRequired(true))
   .addStringOption(o=>o.setName('title').setDescription('Panel title').setMaxLength(200).setRequired(true))
   .addStringOption(o=>o.setName('description').setDescription('Panel description').setMaxLength(1000).setRequired(true))),
 new SlashCommandBuilder().setName('welcome-setup').setDescription('Configure welcome messages for this server')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addChannelOption(o=>o.setName('channel').setDescription('Welcome channel').addChannelTypes(ChannelType.GuildText).setRequired(true))
  .addStringOption(o=>o.setName('message').setDescription('Use {user} and {server} placeholders').setMaxLength(1000).setRequired(true)),
 new SlashCommandBuilder().setName('jail-setup').setDescription('Set the jail role for this server')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
  .addRoleOption(o=>o.setName('role').setDescription('Jail role').setRequired(true)),
 new SlashCommandBuilder().setName('jail').setDescription('Jail a member')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addUserOption(o=>o.setName('user').setDescription('Member to jail').setRequired(true))
  .addStringOption(o=>o.setName('reason').setDescription('Reason')),
 new SlashCommandBuilder().setName('unjail').setDescription('Release a jailed member')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addUserOption(o=>o.setName('user').setDescription('Member to release').setRequired(true)),
 new SlashCommandBuilder().setName('ping').setDescription('Check bot latency'),
 new SlashCommandBuilder().setName('about-me').setDescription('Learn about NEXORA RP'),
 new SlashCommandBuilder().setName('help').setDescription('Show all commands'),
 new SlashCommandBuilder().setName('say').setDescription('Send a message in this channel or an optional selected channel')
  .addStringOption(o=>o.setName('message').setDescription('Message to send').setMaxLength(2000).setRequired(true))
  .addChannelOption(o=>o.setName('channel').setDescription('Optional destination channel').addChannelTypes(ChannelType.GuildText).setRequired(false))
 ,
 new SlashCommandBuilder().setName('announce').setDescription('Send an announcement to a selected text or announcement channel')
  .addStringOption(o=>o.setName('message').setDescription('Announcement message').setMaxLength(2000).setRequired(true))
  .addChannelOption(o=>o.setName('channel').setDescription('Choose any text or announcement channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true)),
 new SlashCommandBuilder().setName('whitelist').setDescription('Manage security whitelist entries')
  .addSubcommand(sub=>sub.setName('add_user').setDescription('Add user to whitelist')
   .addUserOption(o=>o.setName('user').setDescription('User to whitelist').setRequired(true)))
  .addSubcommand(sub=>sub.setName('add_channel').setDescription('Add channel to whitelist')
   .addChannelOption(o=>o.setName('channel').setDescription('Channel to whitelist').addChannelTypes(ChannelType.GuildText,ChannelType.GuildAnnouncement).setRequired(true)))
  .addSubcommand(sub=>sub.setName('add_role').setDescription('Add role to whitelist')
   .addRoleOption(o=>o.setName('role').setDescription('Role to whitelist').setRequired(true)))
  .addSubcommand(sub=>sub.setName('remove_channel').setDescription('Remove channel from whitelist')
   .addChannelOption(o=>o.setName('channel').setDescription('Channel to remove').addChannelTypes(ChannelType.GuildText,ChannelType.GuildAnnouncement).setRequired(true)))
  .addSubcommand(sub=>sub.setName('remove_role').setDescription('Remove role from whitelist')
   .addRoleOption(o=>o.setName('role').setDescription('Role to remove').setRequired(true)))
  .addSubcommand(sub=>sub.setName('remove_user').setDescription('Remove user from whitelist')
   .addUserOption(o=>o.setName('user').setDescription('User to remove').setRequired(true)))
  .addSubcommand(sub=>sub.setName('view_channels').setDescription('Show whitelisted channels'))
  .addSubcommand(sub=>sub.setName('view_roles').setDescription('Show whitelisted roles'))
  .addSubcommand(sub=>sub.setName('view_users').setDescription('Show whitelisted users')),
 new SlashCommandBuilder().setName('money').setDescription('Add coins to a member (server owner only)')
  .addUserOption(o=>o.setName('user').setDescription('Member receiving coins').setRequired(true))
  .addIntegerOption(o=>o.setName('amount').setDescription('Coins to add').setMinValue(1).setMaxValue(1000000000).setRequired(true)),
 new SlashCommandBuilder().setName('balance').setDescription('Check coin balance')
  .addUserOption(o=>o.setName('user').setDescription('Member')),
 new SlashCommandBuilder().setName('daily').setDescription('Claim daily coins'),
 new SlashCommandBuilder().setName('work').setDescription('Earn coins by working'),
 new SlashCommandBuilder().setName('slots').setDescription('Bet NexCoins on the slot machine')
  .addIntegerOption(o=>o.setName('bet').setDescription('Coins to bet').setMinValue(1).setMaxValue(1000000).setRequired(true)),
 new SlashCommandBuilder().setName('pay').setDescription('Pay NexCoins to a member')
  .addUserOption(o=>o.setName('user').setDescription('Recipient').setRequired(true))
  .addIntegerOption(o=>o.setName('amount').setDescription('Amount').setMinValue(1).setRequired(true)),
 new SlashCommandBuilder().setName('leaderboard').setDescription('Richest members'),
 new SlashCommandBuilder().setName('shop').setDescription('View the coin shop'),
 new SlashCommandBuilder().setName('buy').setDescription('Buy an item')
  .addStringOption(o=>o.setName('item').setDescription('Item').setRequired(true)
   .addChoices(
    {name:'Cookie - 100 coins',value:'Cookie'},
    {name:'Coffee - 250 coins',value:'Coffee'},
    {name:'Golden Crown - 1000 coins',value:'Golden Crown'}
   )),
 new SlashCommandBuilder().setName('inventory').setDescription('View inventory')
  .addUserOption(o=>o.setName('user').setDescription('Member')),
 new SlashCommandBuilder().setName('warn').setDescription('⚠️ Warn a member')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addUserOption(o=>o.setName('user').setDescription('Member').setRequired(true))
  .addStringOption(o=>o.setName('reason').setDescription('Reason').setRequired(true)),
 new SlashCommandBuilder().setName('warnings').setDescription('📋 View member warnings')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addUserOption(o=>o.setName('user').setDescription('Member').setRequired(true)),
 new SlashCommandBuilder().setName('clear').setDescription('🧹 Delete recent messages')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
  .addIntegerOption(o=>o.setName('amount').setDescription('1 to 100').setMinValue(1).setMaxValue(100).setRequired(true)),
 new SlashCommandBuilder().setName('timeout').setDescription('🔇 Timeout a member')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addUserOption(o=>o.setName('user').setDescription('Member').setRequired(true))
  .addIntegerOption(o=>o.setName('minutes').setDescription('Minutes').setMinValue(1).setMaxValue(40320).setRequired(true))
  .addStringOption(o=>o.setName('reason').setDescription('Reason')),
 new SlashCommandBuilder().setName('untimeout').setDescription('🔊 Remove a timeout')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addUserOption(o=>o.setName('user').setDescription('Member').setRequired(true)),
 new SlashCommandBuilder().setName('kick').setDescription('👢 Kick a member')
  .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
  .addUserOption(o=>o.setName('user').setDescription('Member').setRequired(true))
  .addStringOption(o=>o.setName('reason').setDescription('Reason')),
 new SlashCommandBuilder().setName('ban').setDescription('🔨 Ban a member')
  .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
  .addUserOption(o=>o.setName('user').setDescription('Member').setRequired(true))
  .addStringOption(o=>o.setName('reason').setDescription('Reason')),
 new SlashCommandBuilder().setName('unban').setDescription('🔓 Unban by user ID')
  .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
  .addStringOption(o=>o.setName('userid').setDescription('User ID').setRequired(true)),
 new SlashCommandBuilder().setName('8ball').setDescription('Ask the magic 8-ball')
  .addStringOption(o=>o.setName('question').setDescription('Question').setRequired(true)),
 new SlashCommandBuilder().setName('coinflip').setDescription('Flip a coin'),
 new SlashCommandBuilder().setName('dice').setDescription('Roll a dice'),
 new SlashCommandBuilder().setName('rps').setDescription('Challenge a real member to RPS for NexCoins')
  .addUserOption(o=>o.setName('opponent').setDescription('Member to challenge').setRequired(true))
  .addIntegerOption(o=>o.setName('bet').setDescription('Coins each player bets').setMinValue(1).setMaxValue(1000000).setRequired(true)),
 new SlashCommandBuilder().setName('joke').setDescription('Get a clean joke'),
 new SlashCommandBuilder().setName('ship').setDescription('Compatibility score')
  .addUserOption(o=>o.setName('user1').setDescription('First member').setRequired(true))
  .addUserOption(o=>o.setName('user2').setDescription('Second member').setRequired(true)),
 new SlashCommandBuilder().setName('avatar').setDescription('Show avatar')
  .addUserOption(o=>o.setName('user').setDescription('Member')),
 new SlashCommandBuilder().setName('userinfo').setDescription('Show user information')
  .addUserOption(o=>o.setName('user').setDescription('Member')),
 new SlashCommandBuilder().setName('serverinfo').setDescription('Show server information'),
 new SlashCommandBuilder().setName('servericon').setDescription('Download a server icon using its invite link')
  .addStringOption(o=>o.setName('invite').setDescription('Discord server invite link').setRequired(true)),
 new SlashCommandBuilder().setName('server-copy').setDescription('Copy roles, permissions, categories and channels from another server')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addStringOption(o=>o.setName('source-server-id').setDescription('Server ID of the source server (NEXORA must be in it)').setMinLength(17).setMaxLength(20).setRequired(true)),
 new SlashCommandBuilder().setName('poll').setDescription('Create yes/no poll')
  .addStringOption(o=>o.setName('question').setDescription('Question').setRequired(true)),
 new SlashCommandBuilder().setName('calculator').setDescription('Calculate two numbers')
  .addNumberOption(o=>o.setName('a').setDescription('First number').setRequired(true))
  .addStringOption(o=>o.setName('operator').setDescription('Operation').setRequired(true)
   .addChoices({name:'Add',value:'+'},{name:'Subtract',value:'-'},{name:'Multiply',value:'*'},{name:'Divide',value:'/'}))
  .addNumberOption(o=>o.setName('b').setDescription('Second number').setRequired(true)),
 new SlashCommandBuilder().setName('remind').setDescription('Set a reminder')
  .addIntegerOption(o=>o.setName('seconds').setDescription('10 to 86400 seconds').setMinValue(10).setMaxValue(86400).setRequired(true))
  .addStringOption(o=>o.setName('message').setDescription('Reminder').setRequired(true)),
 new SlashCommandBuilder().setName('gstart').setDescription('Start a giveaway')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addStringOption(o=>o.setName('prize').setDescription('Prize').setRequired(true))
  .addStringOption(o=>o.setName('duration').setDescription('Duration, e.g. 1m, 1h, 1d').setMaxLength(10).setRequired(true))
  .addIntegerOption(o=>o.setName('winners').setDescription('Winner count').setMinValue(1).setMaxValue(20).setRequired(true)),
 new SlashCommandBuilder().setName('gend').setDescription('End giveaway early')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addStringOption(o=>o.setName('id').setDescription('Giveaway ID').setRequired(true)),
 new SlashCommandBuilder().setName('greroll').setDescription('Pick new winners')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addStringOption(o=>o.setName('id').setDescription('Giveaway ID').setRequired(true)),
 new SlashCommandBuilder().setName('steal').setDescription('Add an emoji or sticker from a replied message to this server')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageEmojisAndStickers)
  .addStringOption(o=>o.setName('message_id').setDescription('ID of the message containing the emoji or sticker').setRequired(true)),
 new SlashCommandBuilder().setName('reaction-role').setDescription('Give a role when members react to a message')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
  .addStringOption(o=>o.setName('message_id').setDescription('ID of the embed/message to add the reaction to').setRequired(true))
  .addStringOption(o=>o.setName('emoji').setDescription('Unicode emoji or custom emoji from this server').setRequired(true))
  .addRoleOption(o=>o.setName('role').setDescription('Role to give/remove when reacting').setRequired(true)),
 new SlashCommandBuilder().setName('autoreact').setDescription('Manage automatic message reactions')
  .addSubcommand(sub=>sub.setName('add').setDescription('Add an automatic reaction for a trigger')
   .addStringOption(o=>o.setName('trigger').setDescription('Exact word or phrase to match').setMaxLength(100).setRequired(true))
   .addStringOption(o=>o.setName('emoji').setDescription('Emoji to react with').setRequired(true)))
  .addSubcommand(sub=>sub.setName('remove').setDescription('Remove an automatic reaction')
   .addStringOption(o=>o.setName('trigger').setDescription('Trigger to remove').setMaxLength(100).setRequired(true)))
  .addSubcommand(sub=>sub.setName('list').setDescription('List automatic reactions'))
  .addSubcommand(sub=>sub.setName('reset').setDescription('Remove all automatic reactions')),
 new SlashCommandBuilder().setName('auto-role').setDescription('Set the role automatically given to new members')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
  .addRoleOption(o=>o.setName('role').setDescription('Role to give new members').setRequired(true)),
 new SlashCommandBuilder().setName('role-all').setDescription('Give a role to all existing humans or bots')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
  .addRoleOption(o=>o.setName('role').setDescription('Role to assign').setRequired(true))
  .addStringOption(o=>o.setName('type').setDescription('Choose which members receive the role').setRequired(true)
   .addChoices({name:'Bot only',value:'bot'},{name:'Human only',value:'human'})),
 new SlashCommandBuilder().setName('roleicon').setDescription('Set or change a role icon using an emoji')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
  .addRoleOption(o=>o.setName('role').setDescription('Role whose icon should change').setRequired(true))
  .addStringOption(o=>o.setName('emoji').setDescription('Unicode emoji or custom server emoji').setMaxLength(100).setRequired(true)),
 new SlashCommandBuilder().setName('setinvitelog').setDescription('Set the channel for invite join/leave logs')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addChannelOption(o=>o.setName('channel').setDescription('Invite log channel').addChannelTypes(ChannelType.GuildText).setRequired(true)),
 new SlashCommandBuilder().setName('invites').setDescription('Check a member’s invite statistics')
  .addUserOption(o=>o.setName('user').setDescription('Member to check').setRequired(false)),
 new SlashCommandBuilder().setName('inviter').setDescription('See who invited a member')
  .addUserOption(o=>o.setName('user').setDescription('Member to check').setRequired(true)),
 new SlashCommandBuilder().setName('invite-leaderboard').setDescription('Show the top server inviters'),
 new SlashCommandBuilder().setName('role-colour').setDescription('Change a role colour using a colour name or hex code')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
  .addRoleOption(o=>o.setName('role').setDescription('Role whose colour should change').setRequired(true))
  .addStringOption(o=>o.setName('colour').setDescription('Colour name (Red, Blue, etc.) or hex code (#FF0000)').setRequired(true)),
 new SlashCommandBuilder().setName('setlogs').setDescription('Set moderation and server log channel')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addChannelOption(o=>o.setName('channel').setDescription('Log channel').addChannelTypes(ChannelType.GuildText).setRequired(true)),
 new SlashCommandBuilder().setName('levelup-setup').setDescription('Configure level-up announcements for this server')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addChannelOption(o=>o.setName('channel').setDescription('Announcement channel (omit to use the current channel; use off to disable via message option)').addChannelTypes(ChannelType.GuildText).setRequired(false))
  .addStringOption(o=>o.setName('message').setDescription('Message tags: {user}, {level}, {xp}').setMaxLength(1000).setRequired(false)),
 new SlashCommandBuilder().setName('anti-abuse').setDescription('Configure abusive-word filtering and escalating punishments')
  .addSubcommand(sub=>sub.setName('setup').setDescription('Enable anti-abuse and choose its moderation log channel')
   .addChannelOption(o=>o.setName('logs_channel').setDescription('Channel for anti-abuse actions').addChannelTypes(ChannelType.GuildText).setRequired(true)))
  .addSubcommand(sub=>sub.setName('add-word').setDescription('Add a blocked word')
   .addStringOption(o=>o.setName('word').setDescription('Word or phrase to block').setMaxLength(80).setRequired(true)))
  .addSubcommand(sub=>sub.setName('remove-word').setDescription('Remove a blocked word')
   .addStringOption(o=>o.setName('word').setDescription('Word or phrase to unblock').setMaxLength(80).setRequired(true)))
  .addSubcommand(sub=>sub.setName('list').setDescription('List configured blocked words')),
 new SlashCommandBuilder().setName('translation').setDescription('Configure automatic language detection and translation logs')
  .addSubcommand(sub=>sub.setName('setup').setDescription('Enable automatic translation logs')
   .addChannelOption(o=>o.setName('logs_channel').setDescription('Channel where translations will be logged').addChannelTypes(ChannelType.GuildText).setRequired(true))
   .addStringOption(o=>o.setName('target_language').setDescription('Target language code (default: en)').setMaxLength(10).setRequired(false)))
  .addSubcommand(sub=>sub.setName('disable').setDescription('Disable automatic translation logs')),
 new SlashCommandBuilder().setName('staff-stats').setDescription('View staff activity and tracked online time')
  .addUserOption(o=>o.setName('member').setDescription('Staff member to check (defaults to you)').setRequired(false))
  .addStringOption(o=>o.setName('period').setDescription('Activity reporting period').setRequired(false).addChoices(
   {name:'Last 7 days',value:'7'},{name:'Last 30 days',value:'30'},{name:'All time',value:'all'})),
 new SlashCommandBuilder().setName('attendance').setDescription('Staff attendance management')
  .addSubcommand(sub=>sub.setName('setup').setDescription('Configure one attendance panel and daily logs for all staff')
   .addRoleOption(o=>o.setName('staff_role').setDescription('Role containing all staff members').setRequired(true))
   .addChannelOption(o=>o.setName('panel_channel').setDescription('Channel where the attendance embed and button will be posted').addChannelTypes(ChannelType.GuildText).setRequired(true))
   .addChannelOption(o=>o.setName('logs_channel').setDescription('Channel where daily present/absent logs will be posted').addChannelTypes(ChannelType.GuildText).setRequired(true)))
  .addSubcommand(sub=>sub.setName('report').setDescription('Show weekly or monthly attendance report')
   .addStringOption(o=>o.setName('period').setDescription('Report period').setRequired(true).addChoices({name:'Weekly',value:'weekly'},{name:'Monthly',value:'monthly'})))
  .addSubcommand(sub=>sub.setName('status').setDescription('Show who is present and absent today')),
 new SlashCommandBuilder().setName('levelrole').setDescription('Configure level-based role rewards')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
  .addSubcommand(sub=>sub.setName('add').setDescription('Give a role at a specific level')
   .addIntegerOption(o=>o.setName('level').setDescription('Required level').setMinValue(1).setMaxValue(1000).setRequired(true))
   .addRoleOption(o=>o.setName('role').setDescription('Reward role').setRequired(true)))
  .addSubcommand(sub=>sub.setName('remove').setDescription('Remove a level reward')
   .addIntegerOption(o=>o.setName('level').setDescription('Level reward to remove').setMinValue(1).setMaxValue(1000).setRequired(true)))
  .addSubcommand(sub=>sub.setName('list').setDescription('List configured level rewards')),
 new SlashCommandBuilder().setName('level').setDescription('View your or another member’s level')
  .addUserOption(o=>o.setName('member').setDescription('Member to check').setRequired(false)),
 new SlashCommandBuilder().setName('level-leaderboard').setDescription('Show this server’s top levels'),
 new SlashCommandBuilder().setName('security').setDescription('Enable or disable NEXORA security protections')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addStringOption(o=>o.setName('feature').setDescription('Protection feature').setRequired(true).addChoices(
   {name:'Anti-nuke alerts',value:'antinuke'},{name:'Anti-raid alerts',value:'antiraid'},
   {name:'Anti-link',value:'antilink'},{name:'Anti-spam',value:'antispam'},{name:'Anti-abuse',value:'antiabuse'}))
  .addBooleanOption(o=>o.setName('enabled').setDescription('Enable or disable').setRequired(true))
].map(c=>c.toJSON());

function xpForNextLevel(level) { return (level * 100) + 75; }
function levelFromXp(total) {
 let level=0, remaining=Math.max(0,total);
 while(remaining>=xpForNextLevel(level) && level<1000) { remaining-=xpForNextLevel(level); level++; }
 return {level, progress:remaining, required:xpForNextLevel(level)};
}
function getLevelRow(guildId,userId) {
 db.prepare('INSERT OR IGNORE INTO leveling_xp(guild,user,xp,last_message) VALUES(?,?,0,0)').run(guildId,userId);
 return db.prepare('SELECT * FROM leveling_xp WHERE guild=? AND user=?').get(guildId,userId);
}
function account(g,u) {
 db.prepare('INSERT OR IGNORE INTO global_users(user) VALUES(?)').run(u);
 return db.prepare('SELECT * FROM global_users WHERE user=?').get(u);
}
function money(n) { return `${CUSTOM_EMOJI.gem} ${n.toLocaleString('en-US')} NexCoins`; }
function choose(a,n) {
 const x=[...a], r=[];
 while(x.length&&r.length<n) r.push(x.splice(Math.floor(Math.random()*x.length),1)[0]);
 return r;
}
async function endGiveaway(id, reroll=false) {
 const g=db.prepare('SELECT * FROM giveaways WHERE id=?').get(id);
 if(!g) return {error:'Giveaway not found.'};
 if(g.ended&&!reroll) return {error:'Giveaway already ended.'};
 const entries=db.prepare('SELECT user FROM entries WHERE giveaway=?').all(id).map(x=>x.user);
 const winners=choose(entries,g.winners);
 if(!reroll) db.prepare('UPDATE giveaways SET ended=1 WHERE id=?').run(id);
 if(!reroll) {
  const ch=await client.channels.fetch(g.channel).catch(()=>null);
  if(ch) {
   if(g.message) {
    const m=await ch.messages.fetch(g.message).catch(()=>null);
    if(m) await m.edit({
     embeds:[new EmbedBuilder().setTitle(`${CUSTOM_EMOJI.gift} Giveaway Ended`)
      .setDescription('Prize: '+g.prize+'\nWinners: '+(winners.map(x=>'<@'+x+'>').join(', ')||'No entries')+'\nID: '+id)],
     components:[]
    }).catch(()=>{});
   }
   if(winners.length) {
    await ch.send({
     content:CUSTOM_EMOJI.star+' '+NEXORA_EMOJI.gift+' Congratulations '+winners.map(x=>'<@'+x+'>').join(', ')+'! You won **'+g.prize+'**!\n'+NEXORA_EMOJI.gift+' Open a ticket to claim the reward!',
     allowedMentions:{users:winners}
    }).catch(()=>{});
   } else {
    await ch.send(CUSTOM_EMOJI.warning+' Giveaway ended with no entries.').catch(()=>{});
   }
  }
 } else {
  const ch=await client.channels.fetch(g.channel).catch(()=>null);
  if(ch && winners.length) await ch.send({
   content:CUSTOM_EMOJI.star+' '+NEXORA_EMOJI.gift+' New giveaway winner(s): '+winners.map(x=>'<@'+x+'>').join(', ')+'! Prize: **'+g.prize+'**.\n'+NEXORA_EMOJI.gift+' Open a ticket to claim the reward!',
   allowedMentions:{users:winners}
  }).catch(()=>{});
 }
 // DM every winner and explicitly mention them in the message.
 for(const winnerId of winners) {
  const user=await client.users.fetch(winnerId).catch(()=>null);
  if(user) await user.send({
   content:CUSTOM_EMOJI.trophy+' You Won the giveaway! <@'+winnerId+'>\n'+NEXORA_EMOJI.gift+' Prize: **'+g.prize+'**\n'+NEXORA_EMOJI.gift+' Open a ticket to claim the reward!',
   allowedMentions:{users:[winnerId]}
  }).catch(()=>{});
 }
 return {winners};
}
function settings(guildId) {
 db.prepare('INSERT OR IGNORE INTO guild_settings(guild) VALUES(?)').run(guildId);
 return db.prepare('SELECT * FROM guild_settings WHERE guild=?').get(guildId);
}
async function logAction(guild, embed) {
 try {
  const cfg=settings(guild.id);
  if(!cfg.log_channel) return;
  const channel=await guild.channels.fetch(cfg.log_channel).catch(()=>null);
  if(channel && channel.isTextBased()) await channel.send({embeds:[embed]}).catch(()=>{});
 } catch(e) { console.error('Log delivery error:',e); }
}
function auditEmbed(title, color, fields) {
 return new EmbedBuilder().setColor(color).setTitle(title).addFields(fields).setTimestamp();
}

// Custom emojis uploaded to the user's Discord application/server.
const CUSTOM_EMOJI = {
  shield_purple: '<:3694:1568843774304714873>',
  shield_pink: '<:3691:1568843771498471444>',
  shield_cyan: '<:3692:1568843768818569357>',
  link: '<:3693:1568843765525913650>',
  shield_violet: '<:3690:1568843761386135614>',
  member: '<:3689:1568843757380698232>',
  shield_yellow: '<:3688:1568843754171926872>',
  shield_red: '<:3687:1568843750422085693>',
  crown: '<:3686:1568843746748010497>',
  crown_gold: '<:3685:1568843743098966158>',
  star: '<:3683:1568843733351403560>',
  success: '<:3682:1568843729287258123>',
  trophy: '<:3681:1568843725591814194>',
  diamond: '<:3680:1568843721955614870>',
  hand: '<:3679:1568843718432137286>',
  gem: '<:3678:1568843714103742635>',
  shield_green: '<:3677:1568843708915257355>',
  question: '<:3659:1568843705111154708>',
  plus: '<:3658:1568843702024142948>',
  check_circle: '<:3657:1568843698702258187>',
  warning: '<:3656:1568843695229247639>',
  chart: '<:3655:1568843691588849784>',
  card: '<:3654:1568843687679758417>',
  close: '<:3653:1568843683514687530>',
  lock: '<:3675:1568843679073042544>',
  chat: '<:3674:1568843675339984946>',
  chart_alt: '<:3673:1568843672370282516>',
  code: '<:3672:1568843669023236176>',
  lock_red: '<:3671:1568843665626103838>',
  member_add: '<:3670:1568843663151341770>',
  dot: '<:3669:1568843659963662456>',
  member_alert: '<:3668:1568843657577107516>',
  shield: '<:3667:1568843654410534984>',
  bars: '<:3666:1568843650702770237>',
  clock: '<:3665:1568843646332309565>',
  brush: '<:3664:1568843643459211304>',
  speaker: '<:3663:1568843640808153138>',
  sliders: '<:3661:1568843635028529312>',
  cross: '<:3660:1568843631857635418>',
  bot: '<:3648:1568843040259579965>',
  sliders_alt: '<:3647:1568843037860167752>',
  gift: '<:3646:1568843035549372426>',
  stack: '<:3645:1568843032726339674>',
  webhook: '<:3644:1568843030662877235>',
  shield_outline: '<:3643:1568843028209205338>',
  tiktok: '<:3642:1568843025994490017>',
  server: '<:3641:1568843023465324564>',
  discord: '<:3640:1568843021167104163>',
  settings: '<:3639:1568843018897723402>',
  bars_light: '<:3638:1568843015890411582>',
  square: '<:3637:1568843012803530762>',
  toggle_on: '<:3636:1568843010253394022>',
  toggle_off: '<:3634:1568843005186805772>',
  wrench: '<:3633:1568843003064488007>',
  flag: '<:3631:1568842999779768795>',
  music: '<:3630:1568842993606074459>'
};

// Shared NEXORA moderation embed style.
const NEXORA_EMOJI = {
 dm: '✉️',
 arrow: '📝',
 moderator: '<:3667:1568843654410534984>',
 member: '<:3689:1568843757380698232>',
 dot: '<:3669:1568843659963662456>',
 gift: '<:3646:1568843035549372426>',
 success: '<:3682:1568843729287258123>',
 rejected: '<:3660:1568843631857635418>',
 admin: '<:3667:1568843654410534984>',
 bot: '<:3648:1568843040259579965>',
 warn: '<:3656:1568843695229247639>',
 warnings: '<:3668:1568843657577107516>',
 clear: '<:3664:1568843643459211304>',
 timeout: '<:3671:1568843665626103838>',
 untimeout: '<:3675:1568843679073042544>',
 kick: '<:3668:1568843657577107516>',
 ban: '<:3687:1568843750422085693>',
 unban: '<:3677:1568843708915257355>',
 shield: '<:3687:1568843750422085693>',
 clock: '<:3665:1568843646332309565>'
};
function moderationEmbed({title, targetLabel='Member', targetName, targetId, moderator, reason, duration, dmDone, avatar}) {
 const lines = [
  `${NEXORA_EMOJI.member} **${targetLabel}:** ${targetName}${targetId ? ` (\`${targetId}\`)` : ''}`,
  `${NEXORA_EMOJI.moderator} **Moderator:** ${moderator}`
 ];
 if (duration) lines.push('', `${NEXORA_EMOJI.clock} **Duration:** ${duration}`);
 if (dmDone !== undefined) lines.push('', `${NEXORA_EMOJI.dm} **DM Done?** ${dmDone ? NEXORA_EMOJI.success : NEXORA_EMOJI.rejected}`);
 lines.push('', `${NEXORA_EMOJI.arrow} **Reason:** ${reason || 'No reason provided'}`);
 const embed = new EmbedBuilder()
  .setColor(0x36CFC7)
  .setTitle(title)
  .setDescription(lines.join('\n'))
  .setFooter({text:'NEXORA Moderation'});
 if (avatar) embed.setThumbnail(avatar);
 return embed;
}
const recentMessages = new Map();
const recentJoins = new Map();
const actionCounts = new Map();
const linkPattern = /https?:\/\/|discord\.gg\//i;
const istParts = (time=Date.now()) => { const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(time)); return Object.fromEntries(parts.map(p=>[p.type,p.value])); };
const istDay = (time=Date.now()) => { const p=istParts(time); return `${p.year}-${p.month}-${p.day}`; };
const attendanceIsOpen = (time=Date.now()) => { const p=istParts(time); const mins=Number(p.hour)*60+Number(p.minute); return mins>=7*60 && mins<22*60; };
async function publishAttendanceOpening(guild, day) {
 const roleId=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(guild.id,'attendance_staff_role')?.value;
 const channelId=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(guild.id,'attendance_panel_channel')?.value;
 if(!roleId||!channelId) return;
 const sentDay=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(guild.id,'attendance_open_announcement_day')?.value;
 if(sentDay===day) return;
 const channel=await guild.channels.fetch(channelId).catch(()=>null);
 if(!channel?.isTextBased() || typeof channel.send!=='function') throw new Error('Attendance panel channel is unavailable or not text-based.');
 // Remove only the previous daily attendance ping authored by this bot.
 const oldMessageId=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(guild.id,'attendance_open_announcement_message')?.value;
 if(oldMessageId) {
  const oldMessage=await channel.messages.fetch(oldMessageId).catch(()=>null);
  if(oldMessage && oldMessage.author?.id===client.user.id) await oldMessage.delete();
 }
 const content=`**Hey <@&${roleId}>**

Please mark your attendance daily by coming to this channel between 7:00 AM and 10:00 PM (IST).

Don't forget to click the Mark Present button before 10:00 PM. ✅

📌 Attendance closes at 10:00 PM.

Thank you!`;
 const message=await channel.send({content,allowedMentions:{parse:[],roles:[roleId],users:[],repliedUser:false}});
 db.prepare('INSERT INTO chilly_config(guild,key,value) VALUES(?,?,?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value').run(guild.id,'attendance_open_announcement_message',message.id);
 db.prepare('INSERT INTO chilly_config(guild,key,value) VALUES(?,?,?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value').run(guild.id,'attendance_open_announcement_day',day);
}
async function publishDailyAttendance(guild, day) {
 const roleId=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(guild.id,'attendance_staff_role')?.value;
 const channelId=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(guild.id,'attendance_logs_channel')?.value;
 if(!roleId||!channelId) return;
 await guild.members.fetch();
 const staff=guild.members.cache.filter(m=>m.roles.cache.has(roleId)&&!m.user.bot);
 const present=new Set(db.prepare('SELECT user FROM staff_attendance WHERE guild=? AND country=? AND day=?').all(guild.id,'all',day).map(x=>x.user));
 const yes=[...staff.values()].filter(m=>present.has(m.id));
 const no=[...staff.values()].filter(m=>!present.has(m.id));
 const chunks=(members)=>{ const lines=members.map(m=>m.toString()); const out=[]; let part=''; for(const line of lines){ if((part+'\n'+line).length>1000){out.push(part);part=line;}else part+=(part?'\n':'')+line;} if(part)out.push(part); return out; };
 const embed=new EmbedBuilder().setColor(0x77DDE7).setTitle('📊 NEXORA RP — Daily Staff Attendance')
  .setDescription('Attendance date: **'+day+' (IST)**\n👥 Total staff: **'+staff.size+'**\n🟢 Present: **'+yes.length+'**\n🔴 Absent: **'+no.length+'**')
  .setFooter({text:'NEXORA RP • Daily attendance log'});
 const fields=[...chunks(yes).map((v,i)=>({name:i?'🟢 Present Staff (continued)':'🟢 Present Staff',value:v})),...chunks(no).map((v,i)=>({name:i?'🔴 Absent Staff (continued)':'🔴 Absent Staff',value:v}))];
 const channel=await guild.channels.fetch(channelId).catch(()=>null);
 if(channel?.isTextBased()) {
  if(!fields.length) embed.addFields({name:'Attendance',value:'No staff members found.'});
  else embed.addFields(...fields.slice(0,25));
  await channel.send({embeds:[embed],allowedMentions:{parse:[]}});
 }
}
async function checkAttendanceDayRollover() {
 const now=Date.now(), today=istDay(now), parts=istParts(now);
 const minutes=Number(parts.hour)*60+Number(parts.minute);
 for(const guild of client.guilds.cache.values()) {
  if(minutes>=7*60 && minutes<22*60) {
   try { await publishAttendanceOpening(guild,today); }
   catch(error) { console.error('Daily attendance opening ping failed:',guild.id,error.message); }
  }
  if(minutes<22*60) continue;
  const channelId=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(guild.id,'attendance_logs_channel')?.value;
  if(!channelId) continue;
  const key='attendance_last_report_all';
  const last=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(guild.id,key)?.value;
  if(last===today) continue;
  try {
   await publishDailyAttendance(guild,today);
   db.prepare('INSERT INTO chilly_config(guild,key,value) VALUES(?,?,?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value').run(guild.id,key,today);
  } catch(error) { console.error('Daily attendance report failed:',guild.id,error.message); }
 }
}

// Discord invite-use snapshots for automatic inviter attribution.
const inviteSnapshots = new Map();
async function refreshGuildInvites(guild) {
 try {
  const invites=await guild.invites.fetch();
  inviteSnapshots.set(guild.id,new Map(invites.map(inv=>[inv.code,{uses:inv.uses||0,inviter:inv.inviter?.id||null}])));
  return invites;
 } catch(error) {
  console.warn(`Invite fetch unavailable for ${guild.name}; grant Manage Server to the bot:`,error.message);
  return null;
 }
}
async function attributeInvite(member) {
 const before=inviteSnapshots.get(member.guild.id);
 const invites=await refreshGuildInvites(member.guild);
 if(!invites||!before) return {inviter:null,code:null};
 const used=[...invites.values()].filter(inv=>(inv.uses||0)>(before.get(inv.code)?.uses||0));
 const match=used.length===1?used[0]:null;
 return {inviter:match?.inviter?.id||null,code:match?.code||null};
}
async function sendInviteLog(guild,embed) {
 const channelId=db.prepare("SELECT value FROM chilly_config WHERE guild=? AND key='invite_log_channel'").get(guild.id)?.value;
 if(!channelId) return;
 const channel=await guild.channels.fetch(channelId).catch(()=>null);
 if(channel?.isTextBased()) await channel.send({embeds:[embed],allowedMentions:{parse:[]}}).catch(err=>console.error('Invite log send failed:',err.message));
}

function recordStaffActivity(guildId,userId,action) {
 db.prepare('INSERT INTO staff_activity_events(guild,user,action,created) VALUES(?,?,?,?)').run(guildId,userId,action,Date.now());
}
function staffStatus(status) {
 return ['online','idle','dnd'].includes(status) ? status : 'offline';
}
function updateStaffPresence(guildId,userId,nextStatus,now=Date.now()) {
 const current=db.prepare('SELECT status,started FROM staff_online_sessions WHERE guild=? AND user=?').get(guildId,userId);
 if(current) {
  const seconds=Math.max(0,Math.floor((now-current.started)/1000));
  db.prepare('INSERT INTO staff_online_totals(guild,user,status,seconds) VALUES(?,?,?,?) ON CONFLICT(guild,user,status) DO UPDATE SET seconds=seconds+excluded.seconds')
   .run(guildId,userId,current.status,seconds);
  db.prepare('DELETE FROM staff_online_sessions WHERE guild=? AND user=?').run(guildId,userId);
 }
 if(nextStatus!=='offline') db.prepare('INSERT OR REPLACE INTO staff_online_sessions(guild,user,status,started) VALUES(?,?,?,?)').run(guildId,userId,nextStatus,now);
}
function formatDuration(seconds) {
 const h=Math.floor(seconds/3600), m=Math.floor((seconds%3600)/60);
 return `${h}h ${m}m`;
}
client.once('ready', async()=>{
 console.log('NEXORA RP online as '+client.user.tag);
 for(const guild of client.guilds.cache.values()) await refreshGuildInvites(guild);
 setInterval(()=>checkAttendanceDayRollover().catch(error=>console.error('Attendance rollover:',error.message)),60000);
 client.user.setPresence({
  activities:[
   {name:'Made by Spidyyy — Nexora Rp',type:ActivityType.Playing}
  ],
  status:'online'
 });
 try {
  // `commands` are already JSON payloads (serialized at declaration).
  const payload = commands;
  const names = payload.map(command => command.name);
  const duplicates = names.filter((name, index) => names.indexOf(name) !== index);
  if (duplicates.length) throw new Error('Duplicate slash command names: ' + [...new Set(duplicates)].join(', '));
  if (payload.length > 100) throw new Error(`Discord allows at most 100 global commands; found ${payload.length}.`);

  const rest = new REST({ version: '10' }).setToken(TOKEN);
  const guilds = [...client.guilds.cache.values()];
  if (!guilds.length) {
   console.error('SLASH COMMAND SYNC FAILED: bot is not in any server cache. Check bot invite and DISCORD_TOKEN.');
  }
  // Keep commands GLOBAL only. Registering the same commands as both guild and
  // global commands makes Discord show each command twice in a server.
  // Clear any guild-scoped copies created by earlier versions, then publish globals.
  for (const guild of guilds) {
   try {
    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, guild.id), { body: [] });
    console.log(`🧹 Cleared old guild-specific slash commands from ${guild.name} (${guild.id}).`);
   } catch (error) {
    console.error(`<:3660:1568843631857635418> Could not clear guild-specific commands for ${guild.name} (${guild.id}):`, JSON.stringify(error?.rawError || {message:error?.message, code:error?.code}, null, 2));
   }
  }
  try {
   await rest.put(Routes.applicationCommands(CLIENT_ID), { body: payload });
   console.log(`<:3682:1568843729287258123> Synced ${payload.length} global slash commands (global commands may take a little time to refresh in Discord).`);
  } catch (error) {
   console.error('<:3660:1568843631857635418> Global slash-command sync failed. Full Discord API details:', JSON.stringify(error?.rawError || {message:error?.message, code:error?.code}, null, 2));
  }
 } catch (e) {
  console.error('<:3660:1568843631857635418> Slash-command registration failed before sending to Discord:', e);
 }
 for(const g of db.prepare('SELECT id,ends FROM giveaways WHERE ended=0').all()) {
  setTimeout(()=>endGiveaway(g.id).catch(console.error),Math.max(0,g.ends*1000-Date.now()));
 }
});
function normalizeReactionEmoji(input) {
 const value = String(input || '').trim();
 const custom = value.match(/^<a?:([A-Za-z0-9_~]+):(\d+)>$/) || value.match(/^([A-Za-z0-9_~]+):(\d+)$/);
 if (custom) return { key: custom[2], reactValue: `${custom[1]}:${custom[2]}` };
 if (/^\d{15,22}$/.test(value)) return { key: value, reactValue: value };
 return { key: value, reactValue: value };
}

async function applyReactionRole(reaction, user, addRole) {
 try {
  if (user?.bot || !reaction?.message?.guild) return;
  if (reaction.partial) await reaction.fetch();
  const message = reaction.message;
  if (message.partial) await message.fetch();
  const emojiKey = reaction.emoji.id || reaction.emoji.name;
  const mapping = db.prepare('SELECT role FROM reaction_roles WHERE guild=? AND channel=? AND message=? AND emoji_key=?')
   .get(message.guild.id, message.channelId, message.id, emojiKey);
  if (!mapping) return;
  const member = await message.guild.members.fetch(user.id).catch(()=>null);
  if (!member) return;
  const role = await message.guild.roles.fetch(mapping.role).catch(()=>null);
  if (!role || role.managed || role.position >= message.guild.members.me.roles.highest.position) return;
  if (addRole) await member.roles.add(role, 'NEXORA reaction role').catch(()=>{});
  else await member.roles.remove(role, 'NEXORA reaction role reaction removed').catch(()=>{});
 } catch (error) {
  console.error('Reaction-role event failed:', error?.message || error);
 }
}

client.on('messageReactionAdd', (reaction, user) => applyReactionRole(reaction, user, true));
client.on('messageReactionRemove', (reaction, user) => applyReactionRole(reaction, user, false));

const GIVEAWAY_EMOJI_ID = '1568843733351403560'; // Custom star emoji (3683)
async function handleGiveawayReaction(reaction, user, add) {
 try {
  if (!user || user.bot) return;
  if (reaction.partial) await reaction.fetch();
  const message = reaction.message;
  if (message.partial) await message.fetch();
  if (!message.guild) return;
  if (reaction.emoji.id !== GIVEAWAY_EMOJI_ID) return;
  const g = db.prepare('SELECT * FROM giveaways WHERE message=? AND guild=?').get(message.id, message.guild.id);
  if (!g || g.ended || g.ends * 1000 <= Date.now()) return;
  if (add) db.prepare('INSERT OR IGNORE INTO entries(giveaway,user) VALUES(?,?)').run(g.id,user.id);
  else db.prepare('DELETE FROM entries WHERE giveaway=? AND user=?').run(g.id,user.id);
 } catch (error) {
  console.error('Giveaway reaction handler error:', error);
 }
}
client.on('messageReactionAdd', (reaction, user) => handleGiveawayReaction(reaction, user, true));
client.on('messageReactionRemove', (reaction, user) => handleGiveawayReaction(reaction, user, false));


async function stealFromSourceMessage(guild, sourceMessage) {
 if(!guild.members.me?.permissions.has(PermissionFlagsBits.ManageEmojisAndStickers)) {
  return {ok:false,message:'I need **Manage Expressions** (Manage Emojis and Stickers) permission.'};
 }
 const customEmojiMatch = sourceMessage.content?.match(/<a?:([A-Za-z0-9_]{2,32}):(\d{17,20})>/);
 if(customEmojiMatch) {
  const [, rawName, id] = customEmojiMatch;
  const animated = sourceMessage.content.includes(`<a:${rawName}:${id}>`);
  const ext = animated ? 'gif' : 'png';
  const url = `https://cdn.discordapp.com/emojis/${id}.${ext}?quality=lossless`;
  const name = rawName.slice(0,32);
  const created = await guild.emojis.create({ attachment:url, name, reason:'Emoji added using NEXORA /steal' });
  return {ok:true,message:`<:3682:1568843729287258123> Added emoji ${created} (**${created.name}**) to this server.`};
 }
 const sticker = sourceMessage.stickers?.first();
 if(sticker) {
  const safeName = (sticker.name || 'stolen_sticker').toLowerCase().replace(/[^a-z0-9_]/g,'_').slice(0,30) || 'stolen_sticker';
  const tags = (sticker.tags || sticker.name || 'sticker').slice(0,200);
  const created = await guild.stickers.create({ file:sticker.url, name:safeName, tags, reason:'Sticker added using NEXORA /steal' });
  return {ok:true,message:`<:3682:1568843729287258123> Added sticker **${created.name}** to this server.`};
 }
 return {ok:false,message:'<:3660:1568843631857635418> I could not find a custom emoji or sticker in that message. Unicode emojis cannot be added as server emojis.'};
}

client.on('interactionCreate', async i=>{
 try {
  if(i.isButton() && i.customId==='nexora_attendance:all') {
   const roleId=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(i.guildId,'attendance_staff_role')?.value;
   if(!roleId) return i.reply({content:'Attendance is not configured yet.',ephemeral:true});
   const member=await i.guild.members.fetch(i.user.id).catch(()=>null);
   if(!member?.roles.cache.has(roleId)) return i.reply({content:'Only members with the configured staff role can mark attendance.',ephemeral:true});
   if(!attendanceIsOpen()) return i.reply({content:'⏰ Attendance is closed. It is open daily from **7:00 AM to 10:00 PM IST**.',ephemeral:true});
   const day=istDay();
   const result=db.prepare('INSERT OR IGNORE INTO staff_attendance(guild,country,user,day,first_checkin) VALUES(?,?,?,?,?)').run(i.guildId,'all',i.user.id,day,Date.now());
   return i.reply({content:result.changes?'✅ Your attendance has been marked **PRESENT** for today.':'You have already marked attendance today.',ephemeral:true});
  }
  if(i.isButton() && i.customId==='chilly_servercopy_cancel') return i.update({content:'Server copy cancelled.',components:[]});
  if(i.isButton() && i.customId.startsWith('chilly_servercopy_confirm:')) {
   const sourceId=i.customId.split(':')[1];
   const dest=i.guild;
   if(!dest) return i.reply({content:'Use this button inside the destination server.',ephemeral:true});
   const allowed=i.user.id===dest.ownerId || !!i.memberPermissions?.has(PermissionFlagsBits.Administrator) || !!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
   if(!allowed) return i.reply({content:'<:3671:1568843665626103838> Only the destination server owner, Administrator, or Manage Server members can confirm this copy.',ephemeral:true});
   if(sourceId===dest.id) return i.reply({content:'Source and destination servers cannot be the same.',ephemeral:true});
   await i.deferReply({ephemeral:true});
   const source=await client.guilds.fetch(sourceId).catch(()=>null);
   if(!source) return i.editReply('<:3660:1568843631857635418> NEXORA must be a member of the source server, and the source server ID must be correct.');
   const botMember=await dest.members.fetchMe().catch(()=>null);
   if(!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)||!botMember?.permissions.has(PermissionFlagsBits.ManageChannels)) return i.editReply('<:3660:1568843631857635418> NEXORA needs **Manage Roles** and **Manage Channels** permissions in this destination server.');
   const sourceRoles=await source.roles.fetch();
   const sourceChannels=await source.channels.fetch();
   const roleMap=new Map([[source.id,dest.id]]);
   let rolesCreated=0, channelsCreated=0, skipped=0;
   // Create roles from lowest to highest, excluding @everyone and integration/bot-managed roles.
   const roles=[...sourceRoles.values()].filter(r=>r.id!==source.id&&!r.managed).sort((a,b)=>a.position-b.position);
   for(const role of roles) {
    try {
     const made=await dest.roles.create({name:role.name,color:role.color,hoist:role.hoist,mentionable:role.mentionable,permissions:role.permissions.bitfield,reason:`Server structure copied from ${source.name} using NEXORA`});
     roleMap.set(role.id,made.id); rolesCreated++;
    } catch(err) { skipped++; console.warn('Server-copy role skipped:',role.name,err.message); }
   }
   // Reproduce role order after creation; Discord may adjust positions around managed roles.
   for(const role of roles) {
    const mapped=roleMap.get(role.id); if(!mapped) continue;
    try { const sourceRole=sourceRoles.get(role.id); await dest.roles.cache.get(mapped)?.setPosition(Math.max(1,sourceRole.position),{reason:'Preserve source role order'}); } catch {}
   }
   const mapOverwrites=async(channel)=>{
    const out=[];
    for(const ow of channel.permissionOverwrites.cache.values()) {
     let id=null;
     if(ow.type===0) id=roleMap.get(ow.id)||null;
     else {
      const member=await dest.members.fetch(ow.id).catch(()=>null);
      if(member) id=member.id;
     }
     if(!id) continue;
     out.push({id,type:ow.type,allow:ow.allow.bitfield,deny:ow.deny.bitfield});
    }
    return out;
   };
   const channels=[...sourceChannels.values()].filter(ch=>!ch.isThread()).sort((a,b)=>{
    if(a.type===ChannelType.GuildCategory&&b.type!==ChannelType.GuildCategory) return -1;
    if(b.type===ChannelType.GuildCategory&&a.type!==ChannelType.GuildCategory) return 1;
    if((a.parent?.position??-1)!==(b.parent?.position??-1)) return (a.parent?.position??-1)-(b.parent?.position??-1);
    return a.position-b.position;
   });
   const channelMap=new Map();
   for(const ch of channels.filter(x=>x.type===ChannelType.GuildCategory)) {
    try {
     const overwrites=await mapOverwrites(ch);
     const made=await dest.channels.create({name:ch.name,type:ChannelType.GuildCategory,permissionOverwrites:overwrites,reason:`Server structure copied from ${source.name} using NEXORA`});
     channelMap.set(ch.id,made.id); channelsCreated++;
    } catch(err) { skipped++; console.warn('Server-copy category skipped:',ch.name,err.message); }
   }
   const supported=new Set([ChannelType.GuildText,ChannelType.GuildAnnouncement,ChannelType.GuildVoice,ChannelType.GuildStageVoice,ChannelType.GuildForum,ChannelType.GuildMedia]);
   for(const ch of channels.filter(x=>x.type!==ChannelType.GuildCategory)) {
    if(!supported.has(ch.type)) { skipped++; continue; }
    try {
     const overwrites=await mapOverwrites(ch);
     const options={name:ch.name,type:ch.type,permissionOverwrites:overwrites,reason:`Server structure copied from ${source.name} using NEXORA`};
     const parentId=ch.parentId?channelMap.get(ch.parentId):null; if(parentId) options.parent=parentId;
     if(ch.topic!==null&&ch.topic!==undefined) options.topic=ch.topic;
     if('nsfw' in ch) options.nsfw=ch.nsfw;
     if(ch.rateLimitPerUser!==undefined) options.rateLimitPerUser=ch.rateLimitPerUser;
     if(ch.type===ChannelType.GuildVoice||ch.type===ChannelType.GuildStageVoice) {
      if(ch.bitrate) options.bitrate=Math.min(ch.bitrate,dest.maximumBitrate||ch.bitrate);
      if(ch.userLimit!==undefined) options.userLimit=ch.userLimit;
      if(ch.rtcRegion) options.rtcRegion=ch.rtcRegion;
     }
     if(ch.defaultAutoArchiveDuration) options.defaultAutoArchiveDuration=ch.defaultAutoArchiveDuration;
     const made=await dest.channels.create(options);
     channelMap.set(ch.id,made.id); channelsCreated++;
    } catch(err) { skipped++; console.warn('Server-copy channel skipped:',ch.name,err.message); }
   }
   return i.editReply(`<:3682:1568843729287258123> **Server copy finished!**\nSource: **${source.name}**\nDestination: **${dest.name}**\n• Roles created: **${rolesCreated}**\n• Categories and channels created: **${channelsCreated}**\n• Skipped (unsupported types, missing member overwrites, or Discord limits): **${skipped}**\n\nExisting destination roles and channels were not deleted.`);
  }
  if(i.isButton()&&(i.customId==='chilly_ticket_open'||i.customId.startsWith('chilly_ticket_open:'))) {
   const ticketKey=i.customId==='chilly_ticket_open'?'default':i.customId.slice('chilly_ticket_open:'.length);
   const config=db.prepare('SELECT * FROM ticket_buttons WHERE guild=? AND ticket_key=?').get(i.guild.id,ticketKey);
   if(!config) return i.reply({content:'This ticket button is no longer configured.',ephemeral:true});
   const existing=i.guild.channels.cache.find(ch=>ch.type===ChannelType.GuildText && ch.topic?.startsWith(`chilly-ticket:${i.user.id}:${ticketKey}:`));
   if(existing) return i.reply({content:`You already have this ticket: ${existing}`,ephemeral:true});
   const perms=[{id:i.guild.roles.everyone.id,deny:[PermissionFlagsBits.ViewChannel]},{id:i.user.id,allow:[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages,PermissionFlagsBits.ReadMessageHistory]},{id:config.staff_role,allow:[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory],deny:[PermissionFlagsBits.SendMessages]}];
   const ch=await i.guild.channels.create({name:`${ticketKey}-${i.user.username}`.toLowerCase().replace(/[^a-z0-9-]/g,'').slice(0,90),type:ChannelType.GuildText,topic:`chilly-ticket:${i.user.id}:${ticketKey}:${config.staff_role}:`,permissionOverwrites:perms});
   const row=new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('chilly_ticket_claim').setLabel('Claim Ticket').setEmoji({name:'3670',id:'1568843663151341770'}).setStyle(ButtonStyle.Success),new ButtonBuilder().setCustomId('chilly_ticket_close').setLabel('Close Ticket').setEmoji('<:3675:1568843679073042544>').setStyle(ButtonStyle.Danger));
   await ch.send({content:`🎫 ${i.user} <@&${config.staff_role}>`,embeds:[new EmbedBuilder().setColor(0x77DDE7).setTitle(`${config.label} Ticket`).setDescription('Please describe your issue. A staff member must claim this ticket before messaging. Only the claiming staff member can chat and close it.')],components:[row]});
   return i.reply({content:`Ticket created: ${ch}`,ephemeral:true});
  }
  if(i.isButton()&&i.customId==='chilly_ticket_claim') {
   const topic=i.channel?.topic||'';
   const match=topic.match(/^chilly-ticket:(\d+):([^:]+):(\d+):?(\d*)$/);
   if(!match) return i.reply({content:'This is not a valid NEXORA ticket.',ephemeral:true});
   const [,openerId,ticketKey,roleId,claimerId]=match;
   const isStaff=!!i.memberPermissions?.has(PermissionFlagsBits.Administrator)||!!i.member.roles.cache.has(roleId);
   if(!isStaff) return i.reply({content:'Only this ticket type’s assigned staff members can claim it.',ephemeral:true});
   if(claimerId) return i.reply({content:`This ticket has already been claimed by <@${claimerId}>.`,ephemeral:true});
   await i.channel.permissionOverwrites.edit(i.user.id,{ViewChannel:true,SendMessages:true,ReadMessageHistory:true});
   await i.channel.permissionOverwrites.edit(roleId,{ViewChannel:true,ReadMessageHistory:true,SendMessages:false});
   await i.channel.setTopic(`chilly-ticket:${openerId}:${ticketKey}:${roleId}:${i.user.id}`);
   if(hasModeratorOrAbove(i.member,i.guild)) recordStaffActivity(i.guildId,i.user.id,'ticket_claim');
   const row=new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('chilly_ticket_claim').setLabel('Claimed').setEmoji('<:3682:1568843729287258123>').setStyle(ButtonStyle.Success).setDisabled(true),new ButtonBuilder().setCustomId('chilly_ticket_close').setLabel('Close Ticket').setEmoji('<:3675:1568843679073042544>').setStyle(ButtonStyle.Danger));
   await i.update({components:[row]});
   await i.channel.send(`<:3682:1568843729287258123> This ticket has been claimed by ${i.user}. Only this staff member can message and close the ticket.`);
   return;
  }
  if(i.isButton()&&i.customId==='chilly_ticket_close') {
   const match=(i.channel?.topic||'').match(/^chilly-ticket:(\d+):([^:]+):(\d+):(\d+)$/);
   if(!match) return i.reply({content:'This is not a valid or claimed NEXORA ticket.',ephemeral:true});
   const [,openerId,ticketKey,roleId,claimerId]=match;
   const isAdmin=!!i.memberPermissions?.has(PermissionFlagsBits.Administrator);
   if(i.user.id!==claimerId&&!isAdmin) return i.reply({content:'Only the staff member who claimed this ticket or a Server Administrator can close it.',ephemeral:true});
   const config=db.prepare('SELECT log_channel FROM ticket_buttons WHERE guild=? AND ticket_key=?').get(i.guild.id,ticketKey);
   await i.reply({content:'<:3675:1568843679073042544> Closing ticket…',ephemeral:true});
   try {
    const messages=await i.channel.messages.fetch({limit:100});
    const transcript=[...messages.values()].reverse().map(m=>`[${new Date(m.createdTimestamp).toISOString()}] ${m.author.tag}: ${m.cleanContent}`).join('\n');
    const log=i.guild.channels.cache.get(config?.log_channel);
    if(log) await log.send({content:`<:3675:1568843679073042544> Ticket **${ticketKey}** closed by ${i.user} (claimed by <@${claimerId}>; opened by <@${openerId}>).`,files:[new AttachmentBuilder(Buffer.from(transcript||'No messages.'),{name:`ticket-${ticketKey}-${openerId}.txt`})]});
   } catch(err) { console.error('Ticket transcript/log error:',err); }
   setTimeout(()=>i.channel.delete(`Ticket closed by ${i.user.tag}; opened by ${openerId}`).catch(()=>{}),1500);
   return;
  }
  if(i.isButton()&&i.customId.startsWith('chilly_rps:')) {
   const [,gameId,choice]=i.customId.split(':'); const game=rpsGames.get(gameId);
   if(!game) return i.reply({content:'This RPS game is no longer active.',ephemeral:true});
   if(![game.challenger,game.opponent].includes(i.user.id)) return i.reply({content:'You are not part of this RPS game.',ephemeral:true});
   game.picks[i.user.id]=choice;
   await i.reply({content:'Your choice is locked in: **'+choice+'**.',ephemeral:true});
   if(game.picks[game.challenger]&&game.picks[game.opponent]) {
    const a=game.picks[game.challenger], b=game.picks[game.opponent];
    const win=(a==='rock'&&b==='scissors')||(a==='paper'&&b==='rock')||(a==='scissors'&&b==='paper');
    if(a===b) {
     db.transaction(()=>{db.prepare('UPDATE global_users SET coins=coins+? WHERE user=?').run(game.bet,game.challenger);db.prepare('UPDATE global_users SET coins=coins+? WHERE user=?').run(game.bet,game.opponent);})();
    } else if(win) db.prepare('UPDATE global_users SET coins=coins+? WHERE user=?').run(game.bet*2,game.challenger);
    else db.prepare('UPDATE global_users SET coins=coins+? WHERE user=?').run(game.bet*2,game.opponent);
    const result=a===b?'It is a tie! Both bets were refunded.':'Winner: <@'+(win?game.challenger:game.opponent)+'> wins **'+money(game.bet*2)+'**!';
    const channel=await client.channels.fetch(game.channel).catch(()=>null);
    if(channel) await channel.send({content:'✊ **RPS Result**\n<@'+game.challenger+'> chose **'+a+'**\n<@'+game.opponent+'> chose **'+b+'**\n'+result}).catch(()=>{});
    rpsGames.delete(gameId);
   }
   return;
  }
  if(i.isButton()&&i.customId.startsWith('chilly_enter:')) {
   const id=i.customId.split(':')[1];
   const g=db.prepare('SELECT * FROM giveaways WHERE id=?').get(id);
   if(!g||g.ended||g.ends*1000<Date.now()) return i.reply({content:'Giveaway ended.',ephemeral:true});
   const r=db.prepare('INSERT OR IGNORE INTO entries(giveaway,user) VALUES(?,?)').run(id,i.user.id);

   return i.reply({content:r.changes?'You entered! Good luck!':'You already entered.',ephemeral:true});
  }
  if(i.isStringSelectMenu() && i.customId==='chilly_help_category') {
   const pages = {
    antinuke:{title:'AntiNuke',body:'`/security` — Configure NEXORA security protections. Whitelist management: `/whitelist add_user`, `/whitelist add_channel`, `/whitelist add_role`, `/whitelist remove_user`, `/whitelist remove_channel`, `/whitelist remove_role`, `/whitelist view_users`, `/whitelist view_channels`, `/whitelist view_roles`.'},
    credits:{title:`${CUSTOM_EMOJI.gem} Credits`,body:`${CUSTOM_EMOJI.gem} \`/balance\` · ${CUSTOM_EMOJI.trophy} \`/daily\` · ${CUSTOM_EMOJI.hand} \`/work\` · ${CUSTOM_EMOJI.star} \`/slots\` · ${CUSTOM_EMOJI.hand} \`/pay\` · ${CUSTOM_EMOJI.chart} \`/leaderboard\` · ${CUSTOM_EMOJI.crown_gold} \`/shop\` · ${CUSTOM_EMOJI.plus} \`/buy\` · ${CUSTOM_EMOJI.stack} \`/inventory\` · ${CUSTOM_EMOJI.shield_purple} \`/money\``},
    giveawaycog:{title:`${CUSTOM_EMOJI.gift} Giveaways`,body:`${CUSTOM_EMOJI.gift} \`/gstart\` · ${CUSTOM_EMOJI.clock} \`/gend\` · ${CUSTOM_EMOJI.star} \`/greroll\``},
    jail:{title:'Jail',body:'`/jail-setup` · `/jail` · `/unjail`'},
    logs:{title:'Logs',body:'`/setlogs` — Configure the server log channel.'},
    misc:{title:'Misc',body:'`/ping` · `/help` · `/say` · `/8ball` · `/coinflip` · `/dice` · `/rps` · `/joke` · `/ship` · `/poll` · `/remind`'},
    moderation:{title:`${CUSTOM_EMOJI.shield} Moderation`,body:`${CUSTOM_EMOJI.warning} \`/warn\` · ${CUSTOM_EMOJI.member_alert} \`/warnings\` · ${CUSTOM_EMOJI.brush} \`/clear\` · ${CUSTOM_EMOJI.lock_red} \`/timeout\` · ${CUSTOM_EMOJI.lock} \`/untimeout\` · ${CUSTOM_EMOJI.member} \`/kick\` · ${CUSTOM_EMOJI.shield_red} \`/ban\` · ${CUSTOM_EMOJI.shield_green} \`/unban\`. Each command requires its relevant Discord permission.`},
    tickets:{title:'Tickets',body:'`/ticket-setup` — Customize panel channel, title, description and support role. Use the Create Ticket button to open private tickets.'},
    utility:{title:'Utility',body:'`/avatar` · `/userinfo` · `/serverinfo` · `/calculator` · `/roleicon`'},
    invites:{title:'Invite Tracker',body:'`/invites` — View your or another member’s invite totals. `/inviter` — Check who invited a member. `/invite-leaderboard` — View the top inviters.'},
    welcomer:{title:'Welcomer',body:'`/welcome-setup` — Set the welcome channel and message. Placeholders: `{user}` and `{server}`.'}
   };
   const staffHelpPages = new Set(['antinuke','jail','logs','moderation','tickets','welcomer']);
   const canSeeStaffHelp = i.user.id === TRUSTED_OWNER_ID || i.guild?.ownerId === i.user.id || hasModeratorOrAbove(i.member, i.guild);
   if (staffHelpPages.has(i.values[0]) && !canSeeStaffHelp) {
    return i.reply({content:'⛔ Staff command help is visible only to the Moderator role and higher.',ephemeral:true});
   }
   const page=pages[i.values[0]]||pages.misc;
   return i.update({embeds:[new EmbedBuilder().setColor(0x77DDE7).setAuthor({name:'NEXORA • Help Center',iconURL:client.user.displayAvatarURL()}).setTitle(page.title).setDescription(page.body).setFooter({text:'NEXORA Bot • Select another category below'})]});
  }
  if(!i.isChatInputCommand()) return;
  const c=i.commandName, u=i.user, g=i.guild;
  const target=i.options.getUser('user', false);
  if(c==='about-me') {
   const aboutEmbed=new EmbedBuilder()
    .setColor(0xA78BFA)
    .setTitle('🌆 NEXORA RP | COMING SOON')
    .setDescription('✨ Step into a world where stories come alive, choices shape destinies, and every journey becomes an unforgettable experience.\n\n🎭 Create your own story. Meet new people. Build your legacy. Explore a world full of endless possibilities.\n\n🚀 Something extraordinary is on the horizon. Get ready to experience roleplay like never before.\n\n**A New World. A New Beginning. A New Legacy.**\n💜 **Welcome to NEXORA RP.**')
    .setFooter({text:'NEXORA RP • A New Beginning'});
   return i.reply({embeds:[aboutEmbed],ephemeral:true});
  }
  if(c==='anti-abuse' || c==='translation') {
   if(!g) return i.reply({content:'This command can only be used in a server.',ephemeral:true});
   if(!canConfigureSafety(i,g)) return i.reply({content:'⛔ Only the bot owner, server owner, Manage Server / Administrator members, or the Administration role can configure this feature.',ephemeral:true});
   const sub=i.options.getSubcommand();
   if(c==='anti-abuse') {
    if(sub==='setup') {
     const channel=i.options.getChannel('logs_channel',true);
     db.prepare("INSERT INTO chilly_config(guild,key,value) VALUES(?,'antiabuse_enabled','1') ON CONFLICT(guild,key) DO UPDATE SET value='1'").run(g.id);
     db.prepare("INSERT INTO chilly_config(guild,key,value) VALUES(?,'antiabuse_logs_channel',?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value").run(g.id,channel.id);
     return i.reply({content:`✅ Anti-Abuse enabled. Logs: ${channel}. Add blocked words with \`/anti-abuse add-word\`. First offence is a warning; later offences trigger escalating timeouts.`,ephemeral:true});
    }
    if(sub==='add-word') {
     const word=i.options.getString('word',true).trim().toLowerCase();
     if(word.length<2) return i.reply({content:'Please enter at least 2 characters.',ephemeral:true});
     db.prepare('INSERT OR IGNORE INTO antiabuse_words(guild,word) VALUES(?,?)').run(g.id,word);
     return i.reply({content:`✅ Added \`${word}\` to the blocked-word list.`,ephemeral:true});
    }
    if(sub==='remove-word') {
     const word=i.options.getString('word',true).trim().toLowerCase();
     const result=db.prepare('DELETE FROM antiabuse_words WHERE guild=? AND word=?').run(g.id,word);
     return i.reply({content:result.changes?`✅ Removed \`${word}\` from the blocked-word list.`:'That word was not in the list.',ephemeral:true});
    }
    const words=db.prepare('SELECT word FROM antiabuse_words WHERE guild=? ORDER BY word').all(g.id).map(x=>x.word);
    return i.reply({content:words.length?'**Blocked words:**\n'+words.map(w=>'• `'+w+'`').join('\n'):'No blocked words configured. Use `/anti-abuse add-word` to add some.',ephemeral:true});
   }
   if(sub==='disable') {
    db.prepare("INSERT INTO chilly_config(guild,key,value) VALUES(?,'translation_enabled','0') ON CONFLICT(guild,key) DO UPDATE SET value='0'").run(g.id);
    return i.reply({content:'✅ Automatic translation logging disabled.',ephemeral:true});
   }
   const channel=i.options.getChannel('logs_channel',true), lang=(i.options.getString('target_language')||'en').trim().toLowerCase();
   if(!/^[a-z]{2,3}(-[a-z0-9]+)?$/.test(lang)) return i.reply({content:'Please use a valid language code such as `en`, `hi`, `es`, or `fr`.',ephemeral:true});
   for(const [key,value] of [['translation_enabled','1'],['translation_logs_channel',channel.id],['translation_target_language',lang]]) db.prepare('INSERT INTO chilly_config(guild,key,value) VALUES(?,?,?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value').run(g.id,key,value);
   return i.reply({content:`✅ Automatic translation logging enabled. Logs: ${channel}. Target language: \`${lang}\`.`,ephemeral:true});
  }
  if(c==='levelup-setup') {
   if(!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild) && !isTrustedOwner && !isGuildOwner) return i.reply({content:'<:3671:1568843665626103838> You need Manage Server permission.',ephemeral:true});
   const channel=i.options.getChannel('channel');
   const message=i.options.getString('message');
   if(!channel) return i.reply({content:'⚠️ Level-up is disabled until you select a channel. Run `/levelup-setup` and choose a channel to enable leveling.',ephemeral:true});
   db.prepare("INSERT INTO chilly_config(guild,key,value) VALUES(?, 'levelup_channel', ?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value").run(g.id,channel.id);
   if(message) db.prepare("INSERT INTO chilly_config(guild,key,value) VALUES(?, 'levelup_message', ?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value").run(g.id,message);
   if(!channel&&!message) return i.reply({content:'ℹ️ Provide a channel and/or message to update the level-up setup. Use `{user}`, `{level}`, and `{xp}` in the message.',ephemeral:true});
   return i.reply({content:`<:3682:1568843729287258123> Level-up setup updated.${channel?`
Channel: ${channel}`:''}${message?`
Message: ${message}`:''}`,ephemeral:true});
  }
  if(c==='levelrole') {
   if(!i.memberPermissions?.has(PermissionFlagsBits.ManageRoles) && !isTrustedOwner && !isGuildOwner) return i.reply({content:'<:3671:1568843665626103838> You need Manage Roles permission.',ephemeral:true});
   const sub=i.options.getSubcommand();
   if(sub==='add') {
    const level=i.options.getInteger('level',true), role=i.options.getRole('role',true);
    if(role.id===g.id||role.managed||role.position>=g.members.me.roles.highest.position) return i.reply({content:'<:3660:1568843631857635418> I cannot assign that role. Move NEXORA’s highest role above the reward role.',ephemeral:true});
    db.prepare('INSERT INTO leveling_rewards(guild,level,role) VALUES(?,?,?) ON CONFLICT(guild,level) DO UPDATE SET role=excluded.role').run(g.id,level,role.id);
    return i.reply({content:`<:3682:1568843729287258123> ${role} will be awarded when a member reaches **Level ${level}**.`,ephemeral:true});
   }
   if(sub==='remove') { const level=i.options.getInteger('level',true); const r=db.prepare('DELETE FROM leveling_rewards WHERE guild=? AND level=?').run(g.id,level); return i.reply({content:r.changes?`<:3682:1568843729287258123> Removed the Level ${level} reward.`:'No reward was configured for that level.',ephemeral:true}); }
   const rows=db.prepare('SELECT level,role FROM leveling_rewards WHERE guild=? ORDER BY level').all(g.id);
   return i.reply({content:rows.length?rows.map(r=>`**Level ${r.level}:** <@&${r.role}>`).join('\n'):'No level rewards configured yet.',ephemeral:true});
  }
  if(c==='level') {
   const member=i.options.getUser('member')||u, row=getLevelRow(g.id,member.id), info=levelFromXp(row.xp);
   const rank=db.prepare('SELECT COUNT(*)+1 AS rank FROM leveling_xp WHERE guild=? AND xp>?').get(g.id,row.xp).rank;
   const embed=new EmbedBuilder().setColor(0x77DDE7).setTitle(`<:3681:1568843725591814194> ${member.username} • Level ${info.level}`).setDescription(`**XP:** ${row.xp.toLocaleString()} total\n**Progress:** ${info.progress} / ${info.required} XP\n**Server Rank:** #${rank}`).setThumbnail(member.displayAvatarURL());
   return i.reply({embeds:[embed]});
  }
  if(c==='level-leaderboard') {
   const rows=db.prepare('SELECT user,xp FROM leveling_xp WHERE guild=? ORDER BY xp DESC LIMIT 10').all(g.id);
   if(!rows.length) return i.reply({content:'No one has earned XP yet.',ephemeral:true});
   const lines=rows.map((r,index)=>{const lv=levelFromXp(r.xp).level;return `**${index+1}.** <@${r.user}> — Level **${lv}** (${r.xp.toLocaleString()} XP)`;});
   return i.reply({embeds:[new EmbedBuilder().setColor(0x77DDE7).setTitle('<:3681:1568843725591814194> Level Leaderboard').setDescription(lines.join('\n'))]});
  }
  if(c==='servericon') {
   const raw=i.options.getString('invite',true).trim();
   const match=raw.match(/(?:https?:\/\/)?(?:www\.)?(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)([A-Za-z0-9-]+)/i) || (/^[A-Za-z0-9-]+$/.test(raw)?[raw,raw]:null);
   if(!match) return i.reply({content:'Please provide a valid Discord invite link or invite code.',ephemeral:true});
   await i.deferReply();
   try {
    const code=match[1];
    const metaRes=await fetch(`https://discord.com/api/v10/invites/${encodeURIComponent(code)}?with_counts=true`);
    if(!metaRes.ok) return i.editReply('<:3660:1568843631857635418> I could not read that invite. It may be invalid, expired, or unavailable.');
    const meta=await metaRes.json();
    if(!meta.guild?.id || !meta.guild?.icon) return i.editReply('<:3660:1568843631857635418> This invite did not provide a server icon.');
    const hash=meta.guild.icon;
    const ext=hash.startsWith('a_')?'gif':'png';
    const iconUrl=`https://cdn.discordapp.com/icons/${meta.guild.id}/${hash}.${ext}?size=1024`;
    const iconRes=await fetch(iconUrl);
    if(!iconRes.ok) return i.editReply('<:3660:1568843631857635418> I found the server, but could not download its icon.');
    const file=new AttachmentBuilder(Buffer.from(await iconRes.arrayBuffer()),{name:`${meta.guild.id}-icon.${ext}`});
    const embed=new EmbedBuilder().setColor(0x77DDE7).setTitle(meta.guild.name||'Server Icon').setDescription(`Server ID: \`${meta.guild.id}\`\nIcon Hash: \`${hash}\``).setImage(`attachment://${meta.guild.id}-icon.${ext}`);
    return i.editReply({embeds:[embed],files:[file]});
   } catch(error) { console.error('/servericon failed:',error); return i.editReply('<:3660:1568843631857635418> Something went wrong while fetching that server icon.'); }
  }
  if(!g&&!['ping','help'].includes(c)) return i.reply({content:'Use this command in a server.',ephemeral:true});
  const isTrustedOwner = u.id === TRUSTED_OWNER_ID;
  const isGuildOwner = g && u.id === g.ownerId;
  const isModeratorStaff = isTrustedOwner || isGuildOwner || hasModeratorOrAbove(i.member, g);
  const staffOnlyCommands = new Set([
   'ticket-setup','welcome-setup','jail-setup','jail','unjail','staff-stats',
   'announce','say','whitelist','server-copy','attendance',
   'warn','warnings','clear','timeout','untimeout','kick','ban','unban',
   'security','anti-abuse','translation','setlogs','setinvitelog',
   'levelup-setup','levelrole','steal','reaction-role','autoreact',
   'auto-role','role-all','roleicon','role-colour',
   'gstart','gend','greroll'
  ]);
  if (staffOnlyCommands.has(c) && !isModeratorStaff) {
   return i.reply({content:'⛔ This is a staff-only command. You need the **Moderator** role or a role positioned above it.',ephemeral:true});
  }
  if(c==='steal') {
   if(!g) return i.reply({content:'Use /steal inside a server.',ephemeral:true});
   if(!i.memberPermissions?.has(PermissionFlagsBits.ManageEmojisAndStickers) && !isTrustedOwner && u.id!==g.ownerId) return i.reply({content:'<:3671:1568843665626103838> You need Manage Expressions permission to use /steal.',ephemeral:true});
   const messageId=i.options.getString('message_id',true).trim();
   if(!/^\d{17,20}$/.test(messageId)) return i.reply({content:'Please provide a valid Discord message ID.',ephemeral:true});
   await i.deferReply({ephemeral:true});
   try { const source=await i.channel.messages.fetch(messageId); const result=await stealFromSourceMessage(g,source); return i.editReply(result.message); }
   catch(error) { console.error('/steal failed:',error); return i.editReply('<:3660:1568843631857635418> I could not fetch or add that emoji/sticker. Make sure the message is in this channel and I have Read Message History and Manage Expressions permissions. The server may also have reached its emoji/sticker limit.'); }
  }
  const hasAdminAccess = isTrustedOwner || isGuildOwner || !!i.memberPermissions?.has(PermissionFlagsBits.Administrator) || !!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
  if(c==='attendance') {
   const canManageAttendance=isTrustedOwner || isGuildOwner || !!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
   if(!canManageAttendance) return i.reply({content:'⛔ Only the bot owner, server owner, or members with Manage Server permission can manage attendance.',ephemeral:true});
   const sub=i.options.getSubcommand();
   if(sub==='setup') {
    const role=i.options.getRole('staff_role',true), panel=i.options.getChannel('panel_channel',true), logs=i.options.getChannel('logs_channel',true);
    for(const [key,value] of [['attendance_staff_role',role.id],['attendance_panel_channel',panel.id],['attendance_logs_channel',logs.id],['attendance_last_report_all',''],['attendance_open_announcement_day',''],['attendance_open_announcement_message','']])
     db.prepare('INSERT INTO chilly_config(guild,key,value) VALUES(?,?,?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value').run(g.id,key,value);
    const embed=new EmbedBuilder().setColor(0x77DDE7).setTitle('📋 NEXORA RP — Staff Attendance')
     .setDescription(`All staff members with the configured role can mark their attendance here.\n\n🟢 Press **Mark Present** once during each daily attendance cycle.\n🔴 Staff who do not check in will be listed as absent in the daily log.\n\nAttendance opens daily at **7:00 AM IST** and closes at **10:00 PM IST**. The same day's present/absent report is posted in the configured logs channel at **10:00 PM IST**.`)
     .setFooter({text:'NEXORA RP • Staff Attendance'});
    const row=new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('nexora_attendance:all').setLabel('Mark Present').setEmoji('✅').setStyle(ButtonStyle.Success));
    await panel.send({embeds:[embed],components:[row]});
    return i.reply({content:'✅ One attendance panel has been posted for all staff. Daily attendance opens at 7:00 AM IST, closes at 10:00 PM IST, and the same-day result is posted at 10:00 PM IST in the selected logs channel.',ephemeral:true});
   }
   const roleId=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(g.id,'attendance_staff_role')?.value;
   if(!roleId) return i.reply({content:'Run `/attendance setup` first.',ephemeral:true});
   await g.members.fetch();
   const staff=g.members.cache.filter(m=>m.roles.cache.has(roleId)&&!m.user.bot);
   if(sub==='status') {
    const day=istDay();
    const present=new Set(db.prepare('SELECT user FROM staff_attendance WHERE guild=? AND country=? AND day=?').all(g.id,'all',day).map(x=>x.user));
    const yes=[...staff.values()].filter(m=>present.has(m.id)), no=[...staff.values()].filter(m=>!present.has(m.id));
    const embed=new EmbedBuilder().setColor(0x77DDE7).setTitle('📊 NEXORA RP — Today’s Staff Attendance')
     .setDescription('🟢 Present: **'+yes.length+'**\n🔴 Absent: **'+no.length+'**')
     .addFields({name:'🟢 Present Staff',value:yes.map(m=>m.toString()).join('\n').slice(0,1024)||'Nobody yet'},{name:'🔴 Absent Staff',value:no.map(m=>m.toString()).join('\n').slice(0,1024)||'Nobody'})
     .setFooter({text:'IST date: '+day});
    return i.reply({embeds:[embed],ephemeral:true});
   }
   if(sub==='report') {
    const period=i.options.getString('period',true), since=Date.now()-(period==='weekly'?7:30)*86400000;
    const rows=db.prepare('SELECT user,COUNT(*) AS days FROM staff_attendance WHERE guild=? AND country=? AND first_checkin>=? GROUP BY user').all(g.id,'all',since);
    const total=rows.reduce((n,r)=>n+r.days,0), checked=rows.length;
    const top=rows.sort((a,b)=>b.days-a.days).slice(0,10).map(r=>'<@'+r.user+'>: '+r.days+' day(s)').join('\n');
    const embed=new EmbedBuilder().setColor(0x77DDE7).setTitle('📈 NEXORA RP — '+(period==='weekly'?'Weekly':'Monthly')+' Staff Attendance Report')
     .setDescription('Staff members: **'+staff.size+'**\nStaff checked in during period: **'+checked+'**\nNo check-in during period: **'+Math.max(0,staff.size-checked)+'**\nTotal check-ins: **'+total+'**\n\n**Top attendance**\n'+(top||'No attendance records yet'))
     .setFooter({text:'Monthly = last 30 days • Weekly = last 7 days • IST'});
    return i.reply({embeds:[embed],ephemeral:true});
   }
  }


  if(c==='staff-stats') {
   if(!isModeratorStaff) return i.reply({content:'⛔ Staff activity reports are restricted to the Moderator role and above.',ephemeral:true});
   const target=i.options.getUser('member')||u, period=i.options.getString('period')||'7';
   const member=await g.members.fetch(target.id).catch(()=>null);
   if(!member || !hasModeratorOrAbove(member,g)) return i.reply({content:'That member does not have the Moderator role or a role above it.',ephemeral:true});
   const since=period==='all'?0:Date.now()-Number(period)*86400000;
   const events=db.prepare('SELECT action,COUNT(*) AS total FROM staff_activity_events WHERE guild=? AND user=? AND created>=? GROUP BY action').all(g.id,target.id,since);
   const counts=Object.fromEntries(events.map(x=>[x.action,x.total]));
   const onlineRows=db.prepare('SELECT status,seconds FROM staff_online_totals WHERE guild=? AND user=?').all(g.id,target.id);
   const live=db.prepare('SELECT status,started FROM staff_online_sessions WHERE guild=? AND user=?').get(g.id,target.id);
   const online=Object.fromEntries(onlineRows.map(x=>[x.status,x.seconds]));
   if(live) online[live.status]=(online[live.status]||0)+Math.max(0,Math.floor((Date.now()-live.started)/1000));
   const sinceLabel=period==='all'?'all time':`last ${period} days`;
   const embed=new EmbedBuilder().setColor(0x77DDE7).setTitle(`📊 Staff Activity • ${target.username}`)
    .setDescription(`**Period:** ${sinceLabel}\n**Messages:** ${(counts.message||0).toLocaleString()}\n**Tickets claimed:** ${(counts.ticket_claim||0).toLocaleString()}\n**Warnings:** ${(counts.warn||0).toLocaleString()}\n**Timeouts / Untimeouts:** ${((counts.timeout||0)+(counts.untimeout||0)).toLocaleString()}\n**Kicks:** ${(counts.kick||0).toLocaleString()}\n**Bans / Unbans:** ${((counts.ban||0)+(counts.unban||0)).toLocaleString()}\n\n**Tracked presence time (since feature enabled)**\n🟢 Online: **${formatDuration(online.online||0)}**\n🌙 Idle: **${formatDuration(online.idle||0)}**\n⛔ DND: **${formatDuration(online.dnd||0)}**`)
    .setThumbnail(target.displayAvatarURL()).setFooter({text:'Presence tracking begins when this feature is installed; offline time is not counted.'}).setTimestamp();
   return i.reply({embeds:[embed],ephemeral:true});
  }

  const moderationPermissions = {
   warn: PermissionFlagsBits.ModerateMembers,
   warnings: PermissionFlagsBits.ModerateMembers,
   clear: PermissionFlagsBits.ManageMessages,
   timeout: PermissionFlagsBits.ModerateMembers,
   untimeout: PermissionFlagsBits.ModerateMembers,
   kick: PermissionFlagsBits.KickMembers,
   ban: PermissionFlagsBits.BanMembers,
   unban: PermissionFlagsBits.BanMembers
  };
  if(moderationPermissions[c] && !isGuildOwner && !i.memberPermissions?.has(PermissionFlagsBits.Administrator) && !i.memberPermissions?.has(moderationPermissions[c])) {
   return i.reply({content:`<:3671:1568843665626103838> You need the appropriate Discord permission to use /${c}.`,ephemeral:true});
  }
  if(c==='announce') {
   if(!hasAdminAccess) return i.reply({content:'<:3671:1568843665626103838> /announce is limited to the bot owner, server owner, or members with Manage Server / Administrator permission.',ephemeral:true});
   const channel=i.options.getChannel('channel',true);
   const message=i.options.getString('message',true);
   if(![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) return i.reply({content:'Please select a regular text channel or an announcement channel.',ephemeral:true});
   const botMember=g.members.me;
   const permissions=channel.permissionsFor(botMember);
   if(!permissions?.has(PermissionFlagsBits.ViewChannel) || !permissions?.has(PermissionFlagsBits.SendMessages)) return i.reply({content:'<:3660:1568843631857635418> I need **View Channel** and **Send Messages** permissions in that channel.',ephemeral:true});
   await channel.send({content:message,allowedMentions:{parse:['everyone','roles','users']}});
   return i.reply({content:`<:3682:1568843729287258123> Announcement sent in ${channel}.`,ephemeral:true});
  }
  if(c==='say') {
   if(!hasAdminAccess) return i.reply({content:'<:3671:1568843665626103838> /say is limited to the bot owner, server owner, or members with Manage Server / Administrator permission.',ephemeral:true});
   const channel=i.options.getChannel('channel') || i.channel;
   const message=i.options.getString('message');
   if(!channel || !channel.isTextBased() || !channel.send) return i.reply({content:'Please use this command in a text channel or select a text channel.',ephemeral:true});
   const botMember = g.members.me;
   if(!botMember || !channel.permissionsFor(botMember)?.has(PermissionFlagsBits.SendMessages)) return i.reply({content:'I cannot send messages in that channel. Check my permissions.',ephemeral:true});
   await channel.send({content:message, allowedMentions:{parse:['users','roles'],repliedUser:false}});
   return i.reply({content:'<:3682:1568843729287258123> Message sent in '+channel+'.',ephemeral:true});
  }
  if(c==='whitelist') {
   if(!hasAdminAccess) return i.reply({content:'<:3671:1568843665626103838> Whitelist commands are limited to the bot owner, server owner, or members with Manage Server / Administrator permission.',ephemeral:true});
   const sub=i.options.getSubcommand();
   const viewKinds={view_users:'user',view_channels:'channel',view_roles:'role'};
   if(viewKinds[sub]) {
    const kind=viewKinds[sub];
    const rows=db.prepare('SELECT kind,target FROM whitelist WHERE guild=? AND kind=? ORDER BY created ASC').all(g.id,kind);
    const label={user:'Users',channel:'Channels',role:'Roles'}[kind];
    const list=rows.map(r=>r.kind==='user'?`<@${r.target}> — \`${r.target}\``:r.kind==='role'?`<@&${r.target}> — \`${r.target}\``:`<#${r.target}> — \`${r.target}\``);
    return i.reply({content:`**Whitelist • ${label}**\\n${list.length?list.join('\\n').slice(0,1850):'No entries yet.'}`,ephemeral:true});
   }
   const actions={
    add_user:{kind:'user',action:'add'},add_channel:{kind:'channel',action:'add'},add_role:{kind:'role',action:'add'},
    remove_user:{kind:'user',action:'remove'},remove_channel:{kind:'channel',action:'remove'},remove_role:{kind:'role',action:'remove'}
   };
   const config=actions[sub];
   if(!config) return i.reply({content:'Unknown whitelist action.',ephemeral:true});
   let target;
   if(config.kind==='user') target=i.options.getUser('user',true).id;
   if(config.kind==='channel') target=i.options.getChannel('channel',true).id;
   if(config.kind==='role') target=i.options.getRole('role',true).id;
   if(config.action==='add') {
    const result=db.prepare('INSERT OR IGNORE INTO whitelist (guild,kind,target,added_by,created) VALUES (?,?,?,?,?)').run(g.id,config.kind,target,u.id,Date.now());
    return i.reply({content:result.changes?'<:3682:1568843729287258123> Added to whitelist.':'ℹ️ This item is already whitelisted.',ephemeral:true});
   }
   const result=db.prepare('DELETE FROM whitelist WHERE guild=? AND kind=? AND target=?').run(g.id,config.kind,target);
   return i.reply({content:result.changes?'<:3682:1568843729287258123> Removed from whitelist.':'ℹ️ This item was not in the whitelist.',ephemeral:true});
  }
  if(c==='money') {
   if(u.id!==g.ownerId && u.id!==TRUSTED_OWNER_ID) return i.reply({content:'<:3671:1568843665626103838> Only the server owner or NEXORA bot owner can use /money.',ephemeral:true});
   const to=i.options.getUser('user');
   const amount=i.options.getInteger('amount');
   if(to.bot) return i.reply({content:'You cannot add coins to a bot.',ephemeral:true});
   account(g.id,to.id);
   db.prepare('UPDATE global_users SET coins=coins+? WHERE user=?').run(amount,to.id);
   const updated=account(g.id,to.id);
   return i.reply(CUSTOM_EMOJI.plus+' Added **'+money(amount)+'** to <@'+to.id+'>. New balance: **'+money(updated.coins)+'**.');
  }
  if(c==='server-copy') {
   const allowed=u.id===g.ownerId || !!i.memberPermissions?.has(PermissionFlagsBits.Administrator) || !!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
   if(!allowed) return i.reply({content:'<:3671:1568843665626103838> Only the server owner, Administrator, or Manage Server members can use /server-copy.',ephemeral:true});
   const sourceId=i.options.getString('source-server-id',true).trim();
   if(!/^\d{17,20}$/.test(sourceId)) return i.reply({content:'Please provide a valid source server ID.',ephemeral:true});
   if(sourceId===g.id) return i.reply({content:'Source and destination servers cannot be the same.',ephemeral:true});
   const source=await client.guilds.fetch(sourceId).catch(()=>null);
   if(!source) return i.reply({content:'<:3660:1568843631857635418> NEXORA must be a member of the source server. Check the server ID and invite NEXORA to that server first.',ephemeral:true});
   const [roles,channels]=await Promise.all([source.roles.fetch(),source.channels.fetch()]);
   const roleCount=[...roles.values()].filter(r=>r.id!==source.id&&!r.managed).length;
   const channelList=[...channels.values()].filter(ch=>!ch.isThread());
   const categoryCount=channelList.filter(ch=>ch.type===ChannelType.GuildCategory).length;
   const channelCount=channelList.length-categoryCount;
   const row=new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`chilly_servercopy_confirm:${source.id}`).setLabel('Confirm Copy').setEmoji('📋').setStyle(ButtonStyle.Danger),new ButtonBuilder().setCustomId('chilly_servercopy_cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary));
   return i.reply({content:`**Server copy preview**\nSource: **${source.name}** (\`${source.id}\`)\nDestination: **${g.name}**\n• Roles (excluding @everyone and managed roles): **${roleCount}**\n• Categories: **${categoryCount}**\n• Channels: **${channelCount}**\n• Role permissions and channel permission overwrites: **Included**\n\nNEXORA will create these in the destination without deleting existing roles or channels. Member-specific overwrites are copied only for members already in the destination server. Confirm to continue.`,components:[row],ephemeral:true});
  }
  if(c==='ticket-setup') {
   if(!i.memberPermissions?.has(PermissionFlagsBits.Administrator)) return i.reply({content:'<:3671:1568843665626103838> Only members with Administrator permission can configure tickets.',ephemeral:true});
   const sub=i.options.getSubcommand();
   if(sub==='add-button') {
    const key=i.options.getString('key').toLowerCase().replace(/[^a-z0-9_-]/g,'-');
    const label=i.options.getString('name'), role=i.options.getRole('staff-role'), log=i.options.getChannel('log-channel'), emoji=i.options.getString('emoji');
    db.prepare('INSERT INTO ticket_buttons(guild,ticket_key,label,emoji,staff_role,log_channel) VALUES(?,?,?,?,?,?) ON CONFLICT(guild,ticket_key) DO UPDATE SET label=excluded.label,emoji=excluded.emoji,staff_role=excluded.staff_role,log_channel=excluded.log_channel').run(g.id,key,label,emoji,role.id,log.id);
    return i.reply({content:`<:3682:1568843729287258123> Ticket button **${label}** saved. Key: \`${key}\`
Staff: <@&${role.id}>
Logs: <#${log.id}>`,ephemeral:true});
   }
   if(sub==='remove-button') {
    const key=i.options.getString('key').toLowerCase(); const result=db.prepare('DELETE FROM ticket_buttons WHERE guild=? AND ticket_key=?').run(g.id,key);
    return i.reply({content:result.changes?'<:3682:1568843729287258123> Ticket button removed.':'No button found with that key.',ephemeral:true});
   }
   if(sub==='list-buttons') {
    const rows=db.prepare('SELECT * FROM ticket_buttons WHERE guild=? ORDER BY ticket_key').all(g.id);
    return i.reply({content:rows.length?rows.map(x=>`• **${x.label}** (\`${x.ticket_key}\`) — Staff: <@&${x.staff_role}> — Logs: <#${x.log_channel}>`).join('\n'):'No ticket buttons configured yet.',ephemeral:true});
   }
   if(sub==='panel') {
    const buttons=db.prepare('SELECT * FROM ticket_buttons WHERE guild=? ORDER BY ticket_key').all(g.id);
    if(!buttons.length) return i.reply({content:'Add at least one button first using `/ticket-setup add-button`.',ephemeral:true});
    if(buttons.length>25) return i.reply({content:'Discord panels support up to 25 ticket buttons. Remove some buttons first.',ephemeral:true});
    const rows=[];
    for(let n=0;n<buttons.length;n+=5) rows.push(new ActionRowBuilder().addComponents(buttons.slice(n,n+5).map(b=>{const btn=new ButtonBuilder().setCustomId(`chilly_ticket_open:${b.ticket_key}`).setLabel(b.label).setStyle(ButtonStyle.Primary); if(b.emoji) btn.setEmoji(b.emoji); return btn;})));
    const channel=i.options.getChannel('channel');
    await channel.send({embeds:[new EmbedBuilder().setColor(0x77DDE7).setTitle(i.options.getString('title')).setDescription(i.options.getString('description'))],components:rows});
    return i.reply({content:`<:3682:1568843729287258123> Ticket panel posted in ${channel} with ${buttons.length} custom button(s).`,ephemeral:true});
   }
  }
  if(c==='welcome-setup') {
   if(!hasAdminAccess) return i.reply({content:'<:3671:1568843665626103838> Manage Server required.',ephemeral:true});
   for(const [k,v] of Object.entries({welcome_channel:i.options.getChannel('channel').id,welcome_message:i.options.getString('message')})) db.prepare('INSERT INTO chilly_config(guild,key,value) VALUES(?,?,?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value').run(g.id,k,v);
   return i.reply({content:'<:3682:1568843729287258123> Welcome message configured for this server.',ephemeral:true});
  }
  if(c==='jail-setup') {
   if(!hasAdminAccess) return i.reply({content:'<:3671:1568843665626103838> Manage Server required.',ephemeral:true});
   const role=i.options.getRole('role'); db.prepare('INSERT INTO chilly_config(guild,key,value) VALUES(?,?,?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value').run(g.id,'jail_role',role.id);
   return i.reply({content:'<:3682:1568843729287258123> Jail role saved. Make sure the bot role is above it.',ephemeral:true});
  }
  if(c==='jail'||c==='unjail') {
   if(!i.memberPermissions?.has(PermissionFlagsBits.ModerateMembers) && !isGuildOwner && !isTrustedOwner && !i.memberPermissions?.has(PermissionFlagsBits.Administrator)) return i.reply({content:'<:3671:1568843665626103838> Moderate Members permission required.',ephemeral:true});
   const user=i.options.getUser('user'), member=await g.members.fetch(user.id).catch(()=>null), roleId=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(g.id,'jail_role')?.value;
   if(!member||!roleId) return i.reply({content:'Set a jail role first with /jail-setup.',ephemeral:true});
   const role=g.roles.cache.get(roleId); if(!role) return i.reply({content:'Saved jail role no longer exists. Run /jail-setup again.',ephemeral:true});
   if(c==='jail') { await member.roles.add(role, i.options.getString('reason')||'Jailed by moderator'); return i.reply('<:3675:1568843679073042544> '+user.tag+' has been jailed.'); }
   await member.roles.remove(role,'Released from jail'); return i.reply('<:3671:1568843665626103838> '+user.tag+' has been released.');
  }
  if(c==='ping') return i.reply('🏓 Pong! '+client.ws.ping+'ms');
  if(c==='help') {
   const categoryEmoji = { bot:{id:'1568843040259579965',name:'3648'}, shield:{id:'1568843654410534984',name:'3667'}, settings:{id:'1568843018897723402',name:'3639'}, gem:{id:'1568843721955614870',name:'3680'}, gift:{id:'1568843035549372426',name:'3646'}, member:{id:'1568843757380698232',name:'3689'}, chart:{id:'1568843691588849784',name:'3655'}, chat:{id:'1568843675339984946',name:'3674'}, wrench:{id:'1568843003064488007',name:'3633'}, server:{id:'1568843023465324564',name:'3641'}, crown:{id:'1568843746748010497',name:'3686'}, lock:{id:'1568843679073042544',name:'3675'}, member_add:{id:'1568843663151341770',name:'3670'} };
   const helpOptions = [
    {label:'Credits',description:'NexCoins and economy',value:'credits',emoji:categoryEmoji.gem},
    {label:'Giveaways',description:'Join and view giveaways',value:'giveawaycog',emoji:categoryEmoji.gift},
    {label:'Invite Tracker',description:'Track member invites',value:'invites',emoji:categoryEmoji.member_add},
    {label:'Misc',description:'General and fun commands',value:'misc',emoji:categoryEmoji.chat},
    {label:'Utility',description:'Useful member tools',value:'utility',emoji:categoryEmoji.wrench}
   ];
   const canSeeStaffHelp = isTrustedOwner || g?.ownerId === u.id || hasModeratorOrAbove(i.member, g);
   if (canSeeStaffHelp) helpOptions.push(
    {label:'AntiNuke',description:'Security and whitelist tools',value:'antinuke',emoji:categoryEmoji.shield},
    {label:'Jail',description:'Jail management tools',value:'jail',emoji:categoryEmoji.lock},
    {label:'Logs',description:'Server log configuration',value:'logs',emoji:categoryEmoji.chart},
    {label:'Moderation',description:'Moderator-only commands',value:'moderation',emoji:categoryEmoji.shield},
    {label:'Tickets',description:'Ticket configuration',value:'tickets',emoji:categoryEmoji.gift},
    {label:'Welcomer',description:'Welcome message configuration',value:'welcomer',emoji:categoryEmoji.member}
   );
   const menu=new StringSelectMenuBuilder().setCustomId('chilly_help_category').setPlaceholder('Select category').addOptions(...helpOptions);
   return i.reply({embeds:[new EmbedBuilder().setColor(0x77DDE7).setAuthor({name:'NEXORA • Help Center',iconURL:client.user.displayAvatarURL()}).setTitle(`${CUSTOM_EMOJI.bot} NEXORA Help`).setDescription(`${CUSTOM_EMOJI.dot} Browse all available NEXORA commands by category.\n\n${CUSTOM_EMOJI.settings} **Categories**\n${CUSTOM_EMOJI.chat} Select a category below to view its commands.`).setFooter({text:'NEXORA Bot • Powered by Spidyyy'})],components:[new ActionRowBuilder().addComponents(menu)]});
  }
  if(c==='balance') {
   const who=target||u, a=account(g.id,who.id);
   return i.reply(CUSTOM_EMOJI.gem+' **'+who.username+'** has **'+money(a.coins)+'**.');
  }
  if(c==='slots') {
   const bet=i.options.getInteger('bet'), a=account(g.id,u.id);
   if(a.coins<bet) return i.reply({content:CUSTOM_EMOJI.warning+' Not enough NexCoins for that bet.',ephemeral:true});
   const symbols=[CUSTOM_EMOJI.star,CUSTOM_EMOJI.gem,CUSTOM_EMOJI.diamond,CUSTOM_EMOJI.trophy,CUSTOM_EMOJI.crown_gold]; const roll=[0,1,2].map(()=>symbols[Math.floor(Math.random()*symbols.length)]);
   let multiplier=roll[0]===roll[1]&&roll[1]===roll[2]? (roll[0]===CUSTOM_EMOJI.star?5:3) : (roll[0]===roll[1]||roll[1]===roll[2]||roll[0]===roll[2]?1:0);
   const delta=multiplier?bet*multiplier: -bet;
   db.prepare('UPDATE global_users SET coins=coins+? WHERE user=?').run(delta,u.id);
   return i.reply(CUSTOM_EMOJI.star+' **NEXORA Slots**\n'+roll.join(' | ')+'\n'+(multiplier?CUSTOM_EMOJI.success+' You won **'+money(bet*multiplier)+'**!':CUSTOM_EMOJI.close+' You lost **'+money(bet)+'**.')+'\n'+CUSTOM_EMOJI.gem+' Balance: **'+money(account(g.id,u.id).coins)+'**');
  }
  if(c==='daily'||c==='work') {
   const a=account(g.id,u.id), now=Math.floor(Date.now()/1000);
   const col=c==='daily'?'daily':'worked', cd=c==='daily'?86400:3600;
   const amount=c==='daily'?500:Math.floor(Math.random()*201)+100;
   if(now-a[col]<cd) return i.reply({content:CUSTOM_EMOJI.clock+' Try again in '+Math.ceil((cd-(now-a[col]))/60)+' minutes.',ephemeral:true});
   db.prepare('UPDATE global_users SET coins=coins+?, '+col+'=? WHERE user=?').run(amount,now,u.id);
   return i.reply(CUSTOM_EMOJI.trophy+' You earned **'+money(amount)+'**!');
  }
  if(c==='pay') {
   const to=i.options.getUser('user'), amount=i.options.getInteger('amount');
   if(to.bot||to.id===u.id) return i.reply({content:CUSTOM_EMOJI.warning+' Choose another non-bot member.',ephemeral:true});
   const a=account(g.id,u.id); account(g.id,to.id);
   if(a.coins<amount) return i.reply({content:CUSTOM_EMOJI.warning+' Not enough NexCoins.',ephemeral:true});
   db.transaction(()=>{
    db.prepare('UPDATE global_users SET coins=coins-? WHERE user=?').run(amount,u.id);
    db.prepare('UPDATE global_users SET coins=coins+? WHERE user=?').run(amount,to.id);
   })();
   return i.reply(CUSTOM_EMOJI.hand+' **<@'+u.id+'>** sent **'+money(amount)+'** to **<@'+to.id+'>**!');
  }
  if(c==='leaderboard') {
   const rows=db.prepare('SELECT user,coins FROM global_users ORDER BY coins DESC LIMIT 10').all();
   return i.reply({embeds:[new EmbedBuilder().setTitle('<:3681:1568843725591814194> Coin Leaderboard')
    .setDescription(rows.map((r,n)=>(n+1)+'. <@'+r.user+'> — '+money(r.coins)).join('\n')||'No users yet.') ]});
  }
  if(c==='shop') return i.reply(CUSTOM_EMOJI.crown_gold+' **NEXORA Shop**\n'+CUSTOM_EMOJI.gem+' Cookie: 100 NexCoins\n'+CUSTOM_EMOJI.star+' Coffee: 250 NexCoins\n'+CUSTOM_EMOJI.crown_gold+' Golden Crown: 1000 NexCoins\n'+CUSTOM_EMOJI.plus+' Use `/buy`.');
  if(c==='buy') {
   const item=i.options.getString('item'), price={'Cookie':100,'Coffee':250,'Golden Crown':1000}[item], a=account(g.id,u.id);
   if(a.coins<price) return i.reply({content:CUSTOM_EMOJI.warning+' Not enough NexCoins.',ephemeral:true});
   db.transaction(()=>{
    db.prepare('UPDATE global_users SET coins=coins-? WHERE user=?').run(price,u.id);
    db.prepare('INSERT INTO global_inventory(user,item,quantity) VALUES(?,?,1) ON CONFLICT(user,item) DO UPDATE SET quantity=quantity+1').run(u.id,item);
   })();
   return i.reply(CUSTOM_EMOJI.success+' Purchased **'+item+'**!');
  }
  if(c==='inventory') {
   const who=target||u, rows=db.prepare('SELECT item,quantity FROM global_inventory WHERE user=?').all(who.id);
   return i.reply(CUSTOM_EMOJI.stack+' **'+who.username+'**: '+(rows.map(x=>x.item+' × '+x.quantity).join(', ')||'Empty')); 
  }
  if(c==='setlogs') {
   if(!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    return i.reply({content:'You need Manage Server permission to set the log channel.',ephemeral:true});
   }
   const channel=i.options.getChannel('channel');
   if(!channel || !channel.isTextBased()) {
    return i.reply({content:'Please select a text channel.',ephemeral:true});
   }
   const botPerms=channel.permissionsFor(client.user);
   if(!botPerms?.has(PermissionFlagsBits.ViewChannel) || !botPerms?.has(PermissionFlagsBits.SendMessages) || !botPerms?.has(PermissionFlagsBits.EmbedLinks)) {
    return i.reply({content:'I need View Channel, Send Messages, and Embed Links permissions in that channel.',ephemeral:true});
   }
   settings(g.id);
   db.prepare('UPDATE guild_settings SET log_channel=? WHERE guild=?').run(channel.id,g.id);
   return i.reply({content:'<:3682:1568843729287258123> Moderation and server logs will be sent to '+channel+'.',ephemeral:true});
  }
  if(c==='security') {
   if(!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    return i.reply({content:'You need Manage Server permission to change security settings.',ephemeral:true});
   }
   const feature=i.options.getString('feature');
   const enabled=i.options.getBoolean('enabled');
   const allowedFeatures=['antinuke','antiraid','antilink','antispam','antiabuse'];
   if(!allowedFeatures.includes(feature) || typeof enabled!=='boolean') {
    return i.reply({content:'Invalid security feature or setting.',ephemeral:true});
   }
   settings(g.id);
   db.prepare(`UPDATE guild_settings SET ${feature}=? WHERE guild=?`).run(enabled?1:0,g.id);
   const names={antinuke:'Anti-nuke alerts',antiraid:'Anti-raid alerts',antilink:'Anti-link',antispam:'Anti-spam',antiabuse:'Anti-abuse'};
   return i.reply({embeds:[new EmbedBuilder().setColor(enabled?0x2ECC71:0xE74C3C).setTitle('🛡️ NEXORA Security Settings').setDescription(`${enabled?'<:3682:1568843729287258123> Enabled':'<:3660:1568843631857635418> Disabled'} **${names[feature]}**.`).setFooter({text:'NEXORA Security'}).setTimestamp()],ephemeral:true});
  }
  if(c==='warn') {
   const to=i.options.getUser('user'), reason=i.options.getString('reason')||'No reason provided';
   if(to.id===TRUSTED_OWNER_ID) return i.reply({content:'<:3667:1568843654410534984> This user is protected. NEXORA cannot warn this account.',ephemeral:true});
   let dmDone=false;
   try { await to.send({embeds:[moderationEmbed({title:`${NEXORA_EMOJI.warn} You have been warned!`,targetName:`${to.tag}`,targetId:to.id,moderator:`${u.tag}`,reason,avatar:to.displayAvatarURL()})]}); dmDone=true; } catch {}
   db.prepare('INSERT INTO warnings(guild,user,moderator,reason,created) VALUES(?,?,?,?,?)').run(g.id,to.id,u.id,reason,Date.now());
   const embed=moderationEmbed({title:`${NEXORA_EMOJI.warn} User has been warned!`,targetName:`<@${to.id}>`,targetId:to.id,moderator:`<@${u.id}>`,reason,dmDone,avatar:to.displayAvatarURL()});
   await logAction(g,embed);
   return i.reply({embeds:[embed]});
  }
  if(c==='warnings') {
   const to=i.options.getUser('user');
   const rows=db.prepare('SELECT reason,moderator,created FROM warnings WHERE guild=? AND user=? ORDER BY id DESC LIMIT 10').all(g.id,to.id);
   return i.reply({embeds:[new EmbedBuilder().setTitle(`${NEXORA_EMOJI.warnings} Warnings: ${to.username}`).setColor(0xF1C40F).setFooter({text:'NEXORA Moderation'})
    .setDescription(rows.map((x,n)=>`${NEXORA_EMOJI.warn} ${n+1}. ${x.reason} — <@${x.moderator}>`).join('\n')||`${NEXORA_EMOJI.success} No warnings found.`)]});
  }
  if(c==='clear') {
   const n=i.options.getInteger('amount'), deleted=await i.channel.bulkDelete(n,true);
   return i.reply({content:`${NEXORA_EMOJI.clear} **Messages cleared:** ${deleted.size}`,ephemeral:true});
  }
  if(c==='timeout'||c==='untimeout') {
   const to=i.options.getUser('user');
   if(to.id===TRUSTED_OWNER_ID) return i.reply({content:'<:3667:1568843654410534984> This user is protected. NEXORA cannot mute or unmute this account.',ephemeral:true});
   const m=await g.members.fetch(to.id);
   if(to.id===u.id) return i.reply({content:'You cannot moderate yourself.',ephemeral:true});
   if(c==='timeout') {
    const mins=i.options.getInteger('minutes'), reason=i.options.getString('reason')||'No reason provided';
    let dmDone=false;
    try { await to.send({embeds:[moderationEmbed({title:`${NEXORA_EMOJI.timeout} You have been timed out!`,targetName:to.tag,targetId:to.id,moderator:u.tag,reason,duration:`${mins} minute(s)`,avatar:to.displayAvatarURL()})]}); dmDone=true; } catch {}
    await m.timeout(mins*60000,reason);
    const embed=moderationEmbed({title:`${NEXORA_EMOJI.timeout} User has been timed out!`,targetName:`<@${to.id}>`,targetId:to.id,moderator:`<@${u.id}>`,reason,duration:`${mins} minute(s)`,dmDone,avatar:to.displayAvatarURL()});
    await logAction(g,embed);
    return i.reply({embeds:[embed]});
   }
   const reason='Timeout removed';
   let dmDone=false;
   try { await to.send({embeds:[moderationEmbed({title:`${NEXORA_EMOJI.untimeout} Your timeout has been removed!`,targetName:to.tag,targetId:to.id,moderator:u.tag,reason,avatar:to.displayAvatarURL()})]}); dmDone=true; } catch {}
   await m.timeout(null,reason);
   const embed=moderationEmbed({title:`${NEXORA_EMOJI.untimeout} User has been unmuted!`,targetName:`<@${to.id}>`,targetId:to.id,moderator:`<@${u.id}>`,reason,dmDone,avatar:to.displayAvatarURL()});
   await logAction(g,embed);
   return i.reply({embeds:[embed]});
  }
  if(c==='kick'||c==='ban') {
   const to=i.options.getUser('user'), reason=i.options.getString('reason')||'No reason provided';
   if(to.id===TRUSTED_OWNER_ID) return i.reply({content:'<:3667:1568843654410534984> This user is protected. NEXORA cannot kick or ban this account.',ephemeral:true});
   const m=await g.members.fetch(to.id);
   if(to.id===u.id) return i.reply({content:'You cannot moderate yourself.',ephemeral:true});
   let dmDone=false;
   try { await to.send({embeds:[moderationEmbed({title:c==='kick'?`${NEXORA_EMOJI.kick} You have been kicked!`:`${NEXORA_EMOJI.ban} You have been banned!`,targetName:to.tag,targetId:to.id,moderator:u.tag,reason,avatar:to.displayAvatarURL()})]}); dmDone=true; } catch {}
   if(c==='kick') await m.kick(reason); else await m.ban({reason});
   const embed=moderationEmbed({title:c==='kick'?`${NEXORA_EMOJI.kick} User has been kicked!`:`${NEXORA_EMOJI.ban} User has been banned!`,targetName:`<@${to.id}>`,targetId:to.id,moderator:`<@${u.id}>`,reason,dmDone,avatar:to.displayAvatarURL()});
   await logAction(g,embed);
   return i.reply({embeds:[embed]});
  }
  if(c==='unban') {
   const id=i.options.getString('userid'), reason='Unban command used';
   let to=null;
   try { to=await client.users.fetch(id); } catch {}
   await g.members.unban(id,reason);
   let dmDone=false;
   if(to) { try { await to.send({embeds:[moderationEmbed({title:`${NEXORA_EMOJI.unban} You have been unbanned!`,targetName:to.tag,targetId:to.id,moderator:u.tag,reason,avatar:to.displayAvatarURL()})]}); dmDone=true; } catch {} }
   const embed=moderationEmbed({title:`${NEXORA_EMOJI.unban} User has been unbanned!`,targetLabel:'User',targetName:to ? to.tag : `\`${id}\``,targetId:id,moderator:`<@${u.id}>`,reason,dmDone,avatar:to?.displayAvatarURL()});
   await logAction(g,embed);
   return i.reply({embeds:[embed]});
  }
  if(c==='8ball') return i.reply('🎱 '+choose(['Definitely!','Yes!','Ask again later.','Probably not.','No way!'],1)[0]);
  if(c==='coinflip') return i.reply('🪙 '+(Math.random()<0.5?'Heads':'Tails')+'!');
  if(c==='dice') return i.reply('🎲 You rolled '+(1+Math.floor(Math.random()*6))+'!');
  if(c==='rps') {
   const opponent=i.options.getUser('opponent'), bet=i.options.getInteger('bet');
   if(!opponent||opponent.bot||opponent.id===u.id) return i.reply({content:'Choose another real server member (not yourself or a bot).',ephemeral:true});
   const opponentMember=await g.members.fetch(opponent.id).catch(()=>null);
   if(!opponentMember) return i.reply({content:'The opponent must be a member of this server.',ephemeral:true});
   const a=account(g.id,u.id), b=account(g.id,opponent.id);
   if(a.coins<bet||b.coins<bet) return i.reply({content:'Both players must have at least **'+money(bet)+'** to play.',ephemeral:true});
   db.transaction(()=>{db.prepare('UPDATE global_users SET coins=coins-? WHERE user=?').run(bet,u.id);db.prepare('UPDATE global_users SET coins=coins-? WHERE user=?').run(bet,opponent.id);})();
   const gameId=Date.now().toString(36)+Math.random().toString(36).slice(2,6);
   rpsGames.set(gameId,{guild:g.id,channel:i.channelId,challenger:u.id,opponent:opponent.id,bet,picks:{}});
   const row=new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('chilly_rps:'+gameId+':rock').setLabel('🪨 Rock').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('chilly_rps:'+gameId+':paper').setLabel('📄 Paper').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('chilly_rps:'+gameId+':scissors').setLabel('✂️ Scissors').setStyle(ButtonStyle.Primary));
   return i.reply({content:'✊ **RPS Coin Duel**\n<@'+u.id+'> challenged <@'+opponent.id+'>. Both players have wagered **'+money(bet)+'**.\nBoth players: choose your move below. Each player can choose once.',components:[row]});
  }
  if(c==='joke') return i.reply(choose(['Why did the computer get cold? It left its Windows open!','Why was the math book sad? Too many problems!','What do you call a sleeping dinosaur? A dino-snore!'],1)[0]);
  if(c==='ship') {
   const a=i.options.getUser('user1'), b=i.options.getUser('user2');
   return i.reply('💞 '+a.username+' + '+b.username+': **'+Math.floor(Math.random()*101)+'%** compatibility!');
  }
  if(c==='avatar') {
   const who=target||u;
   return i.reply({embeds:[new EmbedBuilder().setTitle(who.username+"'s Avatar").setImage(who.displayAvatarURL({size:1024}))]});
  }
  if(c==='userinfo') {
   const who=target||u, m=await g.members.fetch(who.id).catch(()=>null);
   const e=new EmbedBuilder().setTitle('👤 '+who.username).setThumbnail(who.displayAvatarURL())
    .addFields({name:'User ID',value:who.id},{name:'Account created',value:'<t:'+Math.floor(who.createdTimestamp/1000)+':F>'});
   if(m&&m.joinedTimestamp) e.addFields({name:'Joined server',value:'<t:'+Math.floor(m.joinedTimestamp/1000)+':F>'});
   return i.reply({embeds:[e]});
  }
  if(c==='serverinfo') return i.reply({embeds:[new EmbedBuilder().setTitle('🏠 '+g.name)
   .addFields({name:'Members',value:String(g.memberCount),inline:true},{name:'Server ID',value:g.id})]});
  if(c==='poll') {
   const m=await i.reply({content:'<:3655:1568843691588849784> **Poll:** '+i.options.getString('question')+'\nReact <:3682:1568843729287258123> for Yes or <:3660:1568843631857635418> for No.',fetchReply:true});
   await m.react('<:3682:1568843729287258123>'); await m.react('<:3660:1568843631857635418>'); return;
  }
  if(c==='calculator') {
   const a=i.options.getNumber('a'), b=i.options.getNumber('b'), op=i.options.getString('operator');
   if(op==='/'&&b===0) return i.reply({content:'Cannot divide by zero.',ephemeral:true});
   const r=op==='+'?a+b:op==='-'?a-b:op==='*'?a*b:a/b;
   return i.reply('🧮 `'+a+' '+op+' '+b+' = '+r+'`');
  }
  if(c==='remind') {
   const seconds=i.options.getInteger('seconds'), msg=i.options.getString('message');
   await i.reply({content:'⏰ Reminder set for '+seconds+' seconds.',ephemeral:true});
   setTimeout(()=>i.followUp({content:'⏰ <@'+u.id+'> Reminder: '+msg,allowedMentions:{users:[u.id]}}).catch(()=>{}),seconds*1000);
   return;
  }
  if(c==='autoreact') {
   if(!g) return i.reply({content:'Use this command inside a server.',ephemeral:true});
   if(!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return i.reply({content:'<:3671:1568843665626103838> You need Manage Server permission to use /autoreact.',ephemeral:true});
   const sub=i.options.getSubcommand();
   if(sub==='add') {
    const trigger=i.options.getString('trigger',true).trim().toLowerCase();
    const emoji=i.options.getString('emoji',true).trim();
    const parsed=normalizeReactionEmoji(emoji);
    try { await i.guild.emojis.resolve(parsed.key) || null; } catch {}
    db.prepare('INSERT INTO autoreactions(guild,trigger,emoji) VALUES(?,?,?) ON CONFLICT(guild,trigger) DO UPDATE SET emoji=excluded.emoji').run(g.id,trigger,emoji);
    return i.reply({content:`<:3682:1568843729287258123> Auto-reaction added: **${trigger}** → ${emoji}`,ephemeral:true});
   }
   if(sub==='remove') {
    const trigger=i.options.getString('trigger',true).trim().toLowerCase();
    const result=db.prepare('DELETE FROM autoreactions WHERE guild=? AND trigger=?').run(g.id,trigger);
    return i.reply({content:result.changes?'<:3682:1568843729287258123> Auto-reaction removed.':'No matching trigger was found.',ephemeral:true});
   }
   if(sub==='list') {
    const rows=db.prepare('SELECT trigger,emoji FROM autoreactions WHERE guild=? ORDER BY trigger').all(g.id);
    return i.reply({content:rows.length?rows.map(x=>`• **${x.trigger}** → ${x.emoji}`).join('\n'):'No auto-reactions configured.',ephemeral:true});
   }
   if(sub==='reset') {
    const result=db.prepare('DELETE FROM autoreactions WHERE guild=?').run(g.id);
    return i.reply({content:`<:3682:1568843729287258123> Removed ${result.changes} auto-reaction(s).`,ephemeral:true});
   }
  }
  if(c==='auto-role') {
   if(!g) return i.reply({content:'Use this command inside a server.',ephemeral:true});
   const role=i.options.getRole('role',true);
   if(role.id===g.id || role.managed || role.position>=g.members.me.roles.highest.position) return i.reply({content:'<:3671:1568843665626103838> Move my bot role above the selected role and choose a normal role.',ephemeral:true});
   db.prepare('INSERT INTO chilly_config(guild,key,value) VALUES(?,?,?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value').run(g.id,'autorole',role.id);
   return i.reply({content:`<:3682:1568843729287258123> New members will automatically receive ${role}.`,ephemeral:true});
  }
  if(c==='role-all') {
   if(!g) return i.reply({content:'Use this command inside a server.',ephemeral:true});
   const role=i.options.getRole('role',true), type=i.options.getString('type',true);
   if(role.id===g.id || role.managed || role.position>=g.members.me.roles.highest.position) return i.reply({content:'<:3671:1568843665626103838> Move my bot role above the selected role and choose a normal role.',ephemeral:true});
   if(!g.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) return i.reply({content:'I need Manage Roles permission.',ephemeral:true});
   await i.deferReply({ephemeral:true});
   let members;
   try { members=await g.members.fetch(); } catch { return i.editReply('<:3660:1568843631857635418> I could not fetch server members. Check the Server Members Intent and permissions.'); }
   const targets=members.filter(m=>type==='bot'?m.user.bot:!m.user.bot && !m.user.system && !m.user.bot);
   let added=0, failed=0;
   for(const member of targets.values()) {
    if(member.roles.cache.has(role.id) || member.id===g.members.me.id) continue;
    try { await member.roles.add(role,'Bulk role assignment by NEXORA'); added++; }
    catch { failed++; }
   }
   return i.editReply(`<:3682:1568843729287258123> Finished. Added ${role} to **${added}** ${type==='bot'?'bot':'human'} member(s).${failed?` Failed: **${failed}**.`:''}`);
  }
  if(c==='setinvitelog') {
   if(!g) return i.reply({content:'This command can only be used inside a server.',ephemeral:true});
   if(!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild) && !isGuildOwner && !isTrustedOwner) return i.reply({content:'You need Manage Server permission.',ephemeral:true});
   const channel=i.options.getChannel('channel',true);
   db.prepare("INSERT INTO chilly_config(guild,key,value) VALUES(?,'invite_log_channel',?) ON CONFLICT(guild,key) DO UPDATE SET value=excluded.value").run(g.id,channel.id);
   return i.reply({content:`✅ Invite join/leave logs will be sent to ${channel}.`,ephemeral:true});
  }
  if(c==='invites') {
   if(!g) return i.reply({content:'Use this command inside a server.',ephemeral:true});
   const member=i.options.getUser('user')||u;
   const row=db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN active=1 THEN 1 ELSE 0 END) AS active FROM invite_tracking WHERE guild=? AND inviter=?').get(g.id,member.id);
   const total=row.total||0, active=row.active||0;
   return i.reply({embeds:[new EmbedBuilder().setColor(0x77DDE7).setTitle('📨 Invite Statistics').setDescription(`**Member:** ${member}\n**Total tracked joins:** ${total}\n**Currently in server:** ${active}\n**Left:** ${total-active}`).setThumbnail(member.displayAvatarURL())]});
  }
  if(c==='inviter') {
   if(!g) return i.reply({content:'Use this command inside a server.',ephemeral:true});
   const member=i.options.getUser('user',true);
   const row=db.prepare('SELECT inviter,active FROM invite_tracking WHERE guild=? AND member=?').get(g.id,member.id);
   if(!row) return i.reply({content:`No invite record is available for ${member}.`,ephemeral:true});
   return i.reply({content:`**Member:** ${member}\n**Invited by:** ${row.inviter?`<@${row.inviter}>`:'Unknown / not attributable'}\n**Status:** ${row.active?'Currently in server':'Has left the server'}`});
  }
  if(c==='invite-leaderboard') {
   if(!g) return i.reply({content:'Use this command inside a server.',ephemeral:true});
   const rows=db.prepare("SELECT inviter,COUNT(*) AS total,SUM(CASE WHEN active=1 THEN 1 ELSE 0 END) AS active FROM invite_tracking WHERE guild=? AND inviter IS NOT NULL GROUP BY inviter ORDER BY total DESC LIMIT 10").all(g.id);
   if(!rows.length) return i.reply({content:'No tracked invites yet.',ephemeral:true});
   const lines=rows.map((r,index)=>`**${index+1}.** <@${r.inviter}> — **${r.total}** joins (${r.active||0} still here)`);
   return i.reply({embeds:[new EmbedBuilder().setColor(0x77DDE7).setTitle('🏆 Invite Leaderboard').setDescription(lines.join('\n'))]});
  }
  if(c==='roleicon') {
   if(!g) return i.reply({content:'This command can only be used inside a server.',ephemeral:true});
   if(!i.memberPermissions?.has(PermissionFlagsBits.ManageRoles) && !isGuildOwner && !isTrustedOwner && !i.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return i.reply({content:'⛔ Manage Roles permission required.',ephemeral:true});
   }
   const role=i.options.getRole('role',true);
   const emojiInput=i.options.getString('emoji',true).trim();
   if(role.id===g.id || role.managed) return i.reply({content:'⛔ I cannot change the icon of @everyone or an integration-managed role.',ephemeral:true});
   const botMember=g.members.me;
   if(!botMember?.permissions.has(PermissionFlagsBits.ManageRoles) || role.position>=botMember.roles.highest.position) {
    return i.reply({content:'⛔ I need Manage Roles permission and my highest role must be above the selected role.',ephemeral:true});
   }
   // Discord role icons require the server to have the ROLE_ICONS feature.
   if(!g.features.includes('ROLE_ICONS')) {
    return i.reply({content:'This server does not currently have Discord Role Icons enabled. The server must meet Discord’s role-icon requirements before this command can work.',ephemeral:true});
   }
   try {
    const custom=emojiInput.match(/^<a?:([A-Za-z0-9_]{2,32}):(\\d{17,20})>$/);
    if(custom) {
     const emojiId=custom[2];
     const emoji=await g.emojis.fetch(emojiId).catch(()=>null);
     if(!emoji) return i.reply({content:'Please use a custom emoji that belongs to this server.',ephemeral:true});
     const ext=emoji.animated?'gif':'png';
     const response=await fetch(`https://cdn.discordapp.com/emojis/${emojiId}.${ext}?quality=lossless`);
     if(!response.ok) return i.reply({content:'I could not download that custom emoji. Try another emoji.',ephemeral:true});
     const image=Buffer.from(await response.arrayBuffer());
     await role.edit({icon:image,unicodeEmoji:null,reason:`Role icon changed by ${u.tag}`});
    } else {
     // Treat the supplied value as a Unicode emoji; Discord validates the value.
     if(!emojiInput || emojiInput.length>100 || /<a?:|:\\d{17,20}>/.test(emojiInput)) {
      return i.reply({content:'Enter one Unicode emoji or select a custom emoji from this server.',ephemeral:true});
     }
     await role.edit({unicodeEmoji:emojiInput,icon:null,reason:`Role icon changed by ${u.tag}`});
    }
    return i.reply({content:`✅ Updated the icon for ${role} to ${emojiInput}.`,ephemeral:true});
   } catch(error) {
    console.error('/roleicon failed:',error);
    return i.reply({content:'❌ I could not update that role icon. Check the server’s Role Icons eligibility, my Manage Roles permission, and role hierarchy.',ephemeral:true});
   }
  }
  if(c==='role-colour') {
   if(!g) return i.reply({content:'This command can only be used inside a server.',ephemeral:true});
   if(!i.memberPermissions?.has(PermissionFlagsBits.ManageRoles) && !isGuildOwner && !isTrustedOwner && !i.memberPermissions?.has(PermissionFlagsBits.Administrator)) return i.reply({content:'<:3671:1568843665626103838> Manage Roles permission required.',ephemeral:true});
   const role=i.options.getRole('role', true);
   const input=i.options.getString('colour', true).trim().toLowerCase();
   const namedColours={red:'#FF0000',blue:'#0000FF',green:'#00FF00',yellow:'#FFFF00',orange:'#FFA500',purple:'#800080',pink:'#FFC0CB',black:'#000000',white:'#FFFFFF',cyan:'#00FFFF',magenta:'#FF00FF',teal:'#008080',gold:'#FFD700',grey:'#808080',gray:'#808080',brown:'#A52A2A',navy:'#000080'};
   const hex=namedColours[input] || (input.startsWith('#')?input:'#'+input);
   if(!/^#[0-9a-f]{6}$/i.test(hex)) return i.reply({content:'Invalid colour. Use a colour name (Red, Blue, Green, etc.) or a 6-digit hex code like `#FF0000`.',ephemeral:true});
   if(role.id===g.id || role.managed) return i.reply({content:'<:3671:1568843665626103838> I cannot change the colour of @everyone or an integration-managed role.',ephemeral:true});
   const botMember=g.members.me;
   if(!botMember?.permissions.has(PermissionFlagsBits.ManageRoles) || role.position>=botMember.roles.highest.position) return i.reply({content:'<:3671:1568843665626103838> I need Manage Roles permission and my highest role must be above the selected role.',ephemeral:true});
   try {
    await role.setColor(hex, `Role colour changed by ${u.tag}`);
    return i.reply({content:`<:3682:1568843729287258123> Changed ${role} colour to **${hex.toUpperCase()}**.`,ephemeral:true});
   } catch(error) {
    console.error('role-colour failed:', error);
    return i.reply({content:'<:3660:1568843631857635418> I could not change that role colour. Check my Manage Roles permission and role hierarchy.',ephemeral:true});
   }
  }
  if(c==='reaction-role') {
   if(!g) return i.reply({content:'This command can only be used inside a server.',ephemeral:true});
   await i.deferReply({ephemeral:true});
   const messageId=i.options.getString('message_id', true).trim();
   const emojiInput=i.options.getString('emoji', true).trim();
   const role=i.options.getRole('role', true);
   if(!/^\d{15,22}$/.test(messageId)) return i.editReply('Please provide a valid Discord message ID.');
   if(role.id===g.id || role.managed || role.position >= g.members.me.roles.highest.position) return i.editReply('I cannot assign that role. Move my bot role above the selected role and choose a non-managed role.');
   const parsed=normalizeReactionEmoji(emojiInput);
   if(!parsed.reactValue) return i.editReply('Please provide a valid emoji.');
   let message=null;
   for(const channel of g.channels.cache.values()) {
    if(!channel.isTextBased() || !channel.messages) continue;
    message=await channel.messages.fetch(messageId).catch(()=>null);
    if(message) break;
   }
   if(!message) return i.editReply('I could not find that message in this server. Check the message ID and make sure I can view its channel.');
   try {
    await message.react(parsed.reactValue);
   } catch (error) {
    return i.editReply('I could not add that emoji reaction. Check the emoji is valid and I have Add Reactions / Read Message History permissions.');
   }
   const emojiKey=parsed.key;
   db.prepare('INSERT INTO reaction_roles(guild,channel,message,emoji_key,emoji_input,role) VALUES(?,?,?,?,?,?) ON CONFLICT(guild,message,emoji_key) DO UPDATE SET channel=excluded.channel,emoji_input=excluded.emoji_input,role=excluded.role')
    .run(g.id,message.channelId,message.id,emojiKey,emojiInput,role.id);
   return i.editReply(`Reaction role set! React with ${emojiInput} on [this message](https://discord.com/channels/${g.id}/${message.channelId}/${message.id}) to get ${role}. Removing the reaction removes the role. Make sure my bot role is above ${role}.`);
  }
  if(c==='gstart') {
   const prize=i.options.getString('prize'), duration=i.options.getString('duration').trim().toLowerCase(), winners=i.options.getInteger('winners');
   const match=duration.match(/^([1-9]\d*)(m|h|d)$/);
   if(!match) return i.reply({content:'Invalid duration. Use formats like `1m`, `1h`, or `1d`.',ephemeral:true});
   const amount=Number(match[1]), unit=match[2];
   const durationMs=amount*(unit==='m'?60000:unit==='h'?3600000:86400000);
   if(!Number.isSafeInteger(durationMs) || durationMs<60000 || durationMs>30*86400000)
    return i.reply({content:'Duration must be between `1m` and `30d`.',ephemeral:true});
   const id='CH-'+Date.now().toString(36).toUpperCase(), ends=Math.floor((Date.now()+durationMs)/1000);
   db.prepare('INSERT INTO giveaways(id,guild,channel,prize,winners,ends) VALUES(?,?,?,?,?,?)').run(id,g.id,i.channelId,prize,winners,ends);
   const embed=new EmbedBuilder().setColor(0x36CFC7).setTitle(`${NEXORA_EMOJI.gift} ${prize} ${NEXORA_EMOJI.gift}`)
    .setDescription(`${NEXORA_EMOJI.dot} **Winners:** ${winners}\n${NEXORA_EMOJI.dot} **Ends:** <t:${ends}:R> (<t:${ends}:f>)\n${NEXORA_EMOJI.dot} **Hosted by:** <@${u.id}>\n${NEXORA_EMOJI.dot} **Giveaway ID:** \`${id}\`\n\nReact with ${CUSTOM_EMOJI.star} to enter!`)
    .setFooter({text:'React to participate'}).setTimestamp(new Date(ends*1000));
   const msg=await i.reply({embeds:[embed],fetchReply:true});
   db.prepare('UPDATE giveaways SET message=? WHERE id=?').run(msg.id,id);
   try { await msg.react(`<:3683:${GIVEAWAY_EMOJI_ID}>`); }
   catch(error) {
    console.error('Could not add giveaway entry reaction:', error);
    await msg.reply('I could not add the entry emoji. Please check that I can use external emojis and add reactions.');
   }
   setTimeout(()=>endGiveaway(id).catch(console.error),durationMs);
   return;
  }
  if(c==='gend') {
   const r=await endGiveaway(i.options.getString('id'));
   return i.reply(r.error?{content:r.error,ephemeral:true}:{content:'Giveaway ended.'});
  }
  if(c==='greroll') {
   const r=await endGiveaway(i.options.getString('id'),true);
   if(r.error) return i.reply({content:r.error,ephemeral:true});
   return i.reply(r.winners.length?CUSTOM_EMOJI.star+' New winner(s): '+r.winners.map(x=>'<@'+x+'>').join(', '):'No entries to reroll.');
  }
 } catch(e) {
  console.error('Command error:',e);
  const p={content:'Command failed. Check bot permissions and hosting logs.',ephemeral:true};
  if(i.deferred||i.replied) await i.followUp(p).catch(()=>{});
  else await i.reply(p).catch(()=>{});
 }
});
// Server event logging and configurable protective filters.
client.on('messageDelete', async message => {
 if(!message.guild || message.author?.bot) return;
 const e=auditEmbed('🗑️ Message Deleted',0x95A5A6,[
  {name:'Author',value:message.author?`${message.author.tag} (${message.author.id})`:'Unknown'},
  {name:'Channel',value:`<#${message.channelId}>`},
  {name:'Content',value:(message.content||'[No cached text]').slice(0,1000)}
 ]);
 await logAction(message.guild,e);
});
client.on('channelCreate', async channel => {
 if(!channel.guild) return;
 const e=auditEmbed('📁 Channel Created',0x2ECC71,[{name:'Channel',value:`${channel.name} (${channel.id})`},{name:'Type',value:String(channel.type)}]);
 await logAction(channel.guild,e);
});
client.on('channelDelete', async channel => {
 if(!channel.guild) return;
 const cfg=settings(channel.guild.id);
 const e=auditEmbed('🗑️ Channel Deleted',0xE74C3C,[{name:'Channel',value:`${channel.name} (${channel.id})`}]);
 await logAction(channel.guild,e);
 if(cfg.antinuke) await logAction(channel.guild,auditEmbed('<:3667:1568843654410534984> Anti-nuke Alert',0xE74C3C,[{name:'Event',value:'A channel was deleted.'},{name:'Channel',value:channel.name},{name:'Action',value:'Alert only; no automatic punishment was applied.'}]));
});
client.on('roleDelete', async role => {
 const cfg=settings(role.guild.id);
 await logAction(role.guild,auditEmbed('🗑️ Role Deleted',0xE74C3C,[{name:'Role',value:`${role.name} (${role.id})`}]));
 if(cfg.antinuke) await logAction(role.guild,auditEmbed('<:3667:1568843654410534984> Anti-nuke Alert',0xE74C3C,[{name:'Event',value:'A role was deleted.'},{name:'Role',value:role.name},{name:'Action',value:'Alert only; check Audit Log and secure staff permissions.'}]));
});
client.on('guildBanAdd', async ban => {
 const e=auditEmbed(`${NEXORA_EMOJI.ban} Member Banned`,0xE74C3C,[{name:'Member',value:`${ban.user.tag} (${ban.user.id})`},{name:'Reason',value:ban.reason||'Not provided'}]);
 await logAction(ban.guild,e);
});
client.on('guildMemberRemove', async member => {
 try {
  const tracked=db.prepare('SELECT inviter,invite_code FROM invite_tracking WHERE guild=? AND member=? AND active=1').get(member.guild.id,member.id);
  if(tracked) {
   db.prepare('UPDATE invite_tracking SET active=0,left_at=? WHERE guild=? AND member=?').run(Date.now(),member.guild.id,member.id);
   const active=tracked.inviter?db.prepare('SELECT COUNT(*) AS n FROM invite_tracking WHERE guild=? AND inviter=? AND active=1').get(member.guild.id,tracked.inviter).n:0;
   await sendInviteLog(member.guild,new EmbedBuilder().setColor(0xE67E22).setTitle('📤 Member Left').setDescription(`**Member:** ${member.user} (${member.user.tag})\n**Invited by:** ${tracked.inviter?`<@${tracked.inviter}>`:'Unknown / not attributable'}\n**Invite code:** ${tracked.invite_code||'Unavailable'}\n**Inviter active joins:** ${tracked.inviter?active:'—'}`).setTimestamp());
  }
 } catch(error) { console.error('Invite leave tracking failed:',error.message); }
 try {
  const logs=await member.guild.fetchAuditLogs({type:20,limit:5});
  const entry=logs.entries.find(x=>x.target?.id===member.id && Date.now()-x.createdTimestamp<10000);
  if(entry) await logAction(member.guild,auditEmbed(`${NEXORA_EMOJI.kick} Member Kicked`,0xE67E22,[{name:'Member',value:`${member.user.tag} (${member.id})`},{name:'Moderator',value:entry.executor?`${entry.executor.tag} (${entry.executor.id})`:'Unknown'},{name:'Reason',value:entry.reason||'Not provided'}]));
 } catch(e) { console.error('Kick audit lookup failed:',e); }
 const cfg=settings(member.guild.id);
 if(cfg.antiraid) {
  const now=Date.now(), list=(recentJoins.get(member.guild.id)||[]).filter(t=>now-t<60000);
  if(list.length>=8) await logAction(member.guild,auditEmbed('🚨 Anti-raid Alert',0xE74C3C,[{name:'Event',value:'High member join/leave activity detected.'},{name:'Action',value:'Alert only; review verification and invite settings.'}]));
 }
});
client.on('guildMemberAdd', async member => {
 try {
  const {inviter,code}=await attributeInvite(member);
  db.prepare('INSERT INTO invite_tracking(guild,member,inviter,invite_code,joined_at,left_at,active) VALUES(?,?,?,?,?,NULL,1) ON CONFLICT(guild,member) DO UPDATE SET inviter=excluded.inviter,invite_code=excluded.invite_code,joined_at=excluded.joined_at,left_at=NULL,active=1').run(member.guild.id,member.id,inviter,code,Date.now());
  const active=inviter?db.prepare('SELECT COUNT(*) AS n FROM invite_tracking WHERE guild=? AND inviter=? AND active=1').get(member.guild.id,inviter).n:0;
  await sendInviteLog(member.guild,new EmbedBuilder().setColor(0x2ECC71).setTitle('📥 New Member Joined').setDescription(`**Member:** ${member} (${member.user.tag})\n**Invited by:** ${inviter?`<@${inviter}>`:'Unknown / not attributable'}\n**Invite code:** ${code||'Unavailable'}\n**Inviter active joins:** ${inviter?active:'—'}`).setThumbnail(member.user.displayAvatarURL()).setTimestamp());
 } catch(error) { console.error('Invite join tracking failed:',error.message); }
 try {
  const roleId=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(member.guild.id,'autorole')?.value;
  if(roleId) { const role=await member.guild.roles.fetch(roleId).catch(()=>null); const botMember=member.guild.members.me; if(role && !role.managed && role.position<botMember.roles.highest.position && botMember.permissions.has(PermissionFlagsBits.ManageRoles)) await member.roles.add(role,'Configured NEXORA auto-role'); }
 } catch(error) { console.error('Auto-role failed:',error.message); }
 const cfg=settings(member.guild.id);
 if(!cfg.antiraid) return;
 const now=Date.now(), list=(recentJoins.get(member.guild.id)||[]).filter(t=>now-t<30000);
 list.push(now); recentJoins.set(member.guild.id,list);
 if(list.length>=6 && list.length%3===0) {
  await logAction(member.guild,auditEmbed('🚨 Anti-raid Alert',0xE74C3C,[{name:'Detection',value:`${list.length} members joined within 30 seconds.`},{name:'Latest join',value:`${member.user.tag} (${member.id})`},{name:'Action',value:'Alert only. Consider enabling verification or temporarily pausing invites.'}]));
 }
});
client.on('inviteCreate', invite => {
 const cache=inviteSnapshots.get(invite.guild.id)||new Map();
 cache.set(invite.code,{uses:invite.uses||0,inviter:invite.inviter?.id||null});
 inviteSnapshots.set(invite.guild.id,cache);
});
client.on('inviteDelete', invite => { const cache=inviteSnapshots.get(invite.guild.id); if(cache) cache.delete(invite.code); });
client.on('guildMemberUpdate', async (oldMember,newMember) => {
 const was=oldMember.communicationDisabledUntilTimestamp, now=newMember.communicationDisabledUntilTimestamp;
 if(was!==now) {
  const e=auditEmbed(now?`${NEXORA_EMOJI.timeout} Member Timed Out`:`${NEXORA_EMOJI.untimeout} Member Timeout Removed`,now?0xE67E22:0x2ECC71,[{name:'Member',value:`${newMember.user.tag} (${newMember.id})`},{name:'Until',value:now?`<t:${Math.floor(now/1000)}:F>`:'Timeout cleared'}]);
  await logAction(newMember.guild,e);
 }
});
client.on('guildMemberAdd', async member => {
 try { const chId=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(member.guild.id,'welcome_channel')?.value; const tpl=db.prepare('SELECT value FROM chilly_config WHERE guild=? AND key=?').get(member.guild.id,'welcome_message')?.value; const ch=chId?await member.guild.channels.fetch(chId).catch(()=>null):null; if(ch&&tpl) await ch.send({content:tpl.replaceAll('{user}',`<@${member.id}>`).replaceAll('{server}',member.guild.name),allowedMentions:{users:[member.id]}}); } catch(e) { console.error('Welcome message:',e.message); }
});
const rpsGames = new Map();


// Owner-only private server layout commands (!setup / !remove).
const SERVER_LAYOUT_OWNER_ID = '1312960418288898062';
const SERVER_LAYOUT = [
 { name:'Information', channels:[
  ['👋┆welcome','text'],['📜┆rules','text'],['📢┆announcements','text'],['🛠️┆game-updates','text'],['🌍┆global-zone','text'],['ℹ️┆server-information','text']
 ]},
 { name:'Community', channels:[
  ['💬┆general-chat','text'],['📸┆media-sharing','text'],['💡┆suggestions','text'],['🎁┆giveaways','text'],['❓┆citizen-questions','text'],['🌐┆global-vc','voice'],['💬┆general-vc','voice'],['🎵┆music-room','voice']
 ]},
 { name:'Support', channels:[
  ['🎫┆create-ticket','text'],['🚨┆player-reports','text'],['🐛┆bug-reports','text']
 ]},
 { name:'Influencer', channels:[
  ['ℹ️┆influencer-information','text'],['📝┆influencer-applications','text'],['🎬┆content-submission','text']
 ]},
 { name:'Influencer Mgmt', channels:[
  ['💬┆influencer-chat','text'],['📊┆influencer-data','text'],['🚨┆influencer-reports','text']
 ]},
 { name:'Staff', channels:[
  ['💬┆staff-chat','text'],['📢┆staff-announcements','text'],['📋┆staff-reports','text'],['📊┆staff-data','text'],['🔵┆staff-vc','voice'],['🔴┆staff-meeting-vc','voice']
 ]},
 { name:'Interviews', channels:[
  ['💬┆interview-chat','text'],['📋┆interview-reports','text'],['📢┆interview-updates','text'],['🔊┆interview-room-1','voice'],['🔊┆interview-room-2','voice'],['🎙️┆interview-vc','voice']
 ]},
 { name:'High rank', channels:[
  ['💬┆high-rank-chat','text'],['💭┆high-rank-discussion','text'],['📋┆high-rank-reports','text'],['⭐┆high-rank-vc','voice']
 ]},
 { name:'Management', channels:[
  ['💬┆management-chat','text'],['💭┆management-discussion','text'],['📜┆management-logs','text'],['👑┆management-vc','voice'],['💼┆manager-meeting-vc','voice']
 ]}
];
db.exec(`CREATE TABLE IF NOT EXISTS layout_managed_channels (
 guild TEXT NOT NULL, channel TEXT NOT NULL, PRIMARY KEY(guild,channel)
)`);
const pendingLayoutRemoval = new Map();

client.on('presenceUpdate', (oldPresence,newPresence) => {
 const member=newPresence?.member || oldPresence?.member;
 if(!member?.guild || member.user.bot) return;
 const roleId=db.prepare("SELECT value FROM chilly_config WHERE guild=? AND key='attendance_staff_role'").get(member.guild.id)?.value;
 if(!roleId || !member.roles.cache.has(roleId)) return;
 updateStaffPresence(member.guild.id,member.id,staffStatus(newPresence?.status));
});

client.on('messageCreate', async message => {
 if(message.author.bot) return;
 if(message.guild) {
  const member=message.member;
  if(member && hasModeratorOrAbove(member,message.guild)) recordStaffActivity(message.guild.id,message.author.id,'message');
 }

 if(message.guild && message.author.id===SERVER_LAYOUT_OWNER_ID) {
  const command=message.content.trim().toLowerCase();
  if(command==='!setup') {
   const me=message.guild.members.me || await message.guild.members.fetchMe().catch(()=>null);
   if(!me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
    await message.reply('❌ I need the **Manage Channels** permission to create the server layout.');
    return;
   }
   await message.reply('⏳ Setting up the NexoraRP categories and channels. Everyone will have **View Channel disabled** at category level.');
   let categoriesCreated=0, channelsCreated=0, alreadyPresent=0, failed=0;
   const everyoneOverwrite={id:message.guild.roles.everyone.id,deny:[PermissionFlagsBits.ViewChannel]};
   for(const group of SERVER_LAYOUT) {
    try {
     let category=message.guild.channels.cache.find(c=>c.type===ChannelType.GuildCategory && c.name===group.name);
     if(!category) {
      category=await message.guild.channels.create({
       name:group.name,type:ChannelType.GuildCategory,
       permissionOverwrites:[everyoneOverwrite],
       reason:`NexoraRP private layout created by ${message.author.id}`
      });
      categoriesCreated++;
      db.prepare('INSERT OR IGNORE INTO layout_managed_channels(guild,channel) VALUES(?,?)').run(message.guild.id,category.id);
     } else {
      // Ensure @everyone cannot view an existing matching category either.
      await category.permissionOverwrites.edit(message.guild.roles.everyone,{ViewChannel:false}).catch(()=>{});
     }
     for(const [channelName,kind] of group.channels) {
      const type=kind==='voice'?ChannelType.GuildVoice:ChannelType.GuildText;
      const existing=message.guild.channels.cache.find(c=>c.parentId===category.id && c.name===channelName && c.type===type);
      if(existing) { alreadyPresent++; continue; }
      try {
       const created=await message.guild.channels.create({
        name:channelName,type,parent:category.id,
        reason:`NexoraRP private layout created by ${message.author.id}`
       });
       channelsCreated++;
       db.prepare('INSERT OR IGNORE INTO layout_managed_channels(guild,channel) VALUES(?,?)').run(message.guild.id,created.id);
      } catch(error) { failed++; console.error('Layout channel creation failed:',channelName,error.message); }
     }
    } catch(error) { failed++; console.error('Layout category creation failed:',group.name,error.message); }
   }
   await message.channel.send(`✅ **NexoraRP layout setup finished.**\nCategories created: **${categoriesCreated}**\nChannels created: **${channelsCreated}**\nAlready present: **${alreadyPresent}**\nFailed: **${failed}**\n\n🔒 @everyone cannot view the configured categories. Give access by adding the relevant role to each category's permissions.`);
   return;
  }
  if(command==='!remove') {
   pendingLayoutRemoval.set(message.guild.id,{user:message.author.id,expires:Date.now()+60000});
   await message.reply('⚠️ **Confirm layout removal:** this will delete only the categories/channels created and tracked by `!setup` (not your other server channels). To proceed, type `!remove confirm` within 60 seconds.');
   return;
  }
  if(command==='!remove confirm') {
   const pending=pendingLayoutRemoval.get(message.guild.id);
   if(!pending || pending.user!==message.author.id || pending.expires<Date.now()) {
    pendingLayoutRemoval.delete(message.guild.id);
    await message.reply('No active removal confirmation. Run `!remove` first.');
    return;
   }
   pendingLayoutRemoval.delete(message.guild.id);
   const me=message.guild.members.me || await message.guild.members.fetchMe().catch(()=>null);
   if(!me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
    await message.reply('❌ I need the **Manage Channels** permission to remove the layout.');
    return;
   }
   await message.reply('⏳ Finding and removing the NexoraRP layout, including channels that existed before the tracking system...');

   // Fetch the complete channel list. The old version only deleted IDs stored by
   // !setup, so channels that already existed were never included in the database.
   const allChannels=await message.guild.channels.fetch();
   const trackedIds=db.prepare('SELECT channel FROM layout_managed_channels WHERE guild=?').all(message.guild.id).map(row=>row.channel);
   const trackedSet=new Set(trackedIds);
   const configuredCategoryNames=new Set(SERVER_LAYOUT.map(group=>group.name));
   const categoryIds=new Set();

   // Include every exact-name category from the configured layout, even if it
   // was created manually or by an older version of !setup.
   for(const channel of allChannels.values()) {
    if(channel.type===ChannelType.GuildCategory && configuredCategoryNames.has(channel.name)) categoryIds.add(channel.id);
   }
   // Also include previously tracked categories, including ones renamed later.
   for(const id of trackedSet) {
    const channel=allChannels.get(id);
    if(channel?.type===ChannelType.GuildCategory) categoryIds.add(id);
   }

   // Remove all children under those layout categories, plus any individually
   // tracked channels. Unrelated categories/channels elsewhere are untouched.
   const targets=new Set(trackedSet);
   for(const channel of allChannels.values()) {
    if(channel.parentId && categoryIds.has(channel.parentId)) targets.add(channel.id);
   }
   for(const id of categoryIds) targets.add(id);

   const ordered=[...targets].sort((a,b)=>{
    const ca=allChannels.get(a), cb=allChannels.get(b);
    return (ca?.type===ChannelType.GuildCategory?1:0)-(cb?.type===ChannelType.GuildCategory?1:0);
   });
   let deleted=0, missing=0, failed=0;
   for(const id of ordered) {
    let channel=allChannels.get(id);
    if(!channel) channel=await message.guild.channels.fetch(id).catch(()=>null);
    if(!channel) {
     missing++;
     db.prepare('DELETE FROM layout_managed_channels WHERE guild=? AND channel=?').run(message.guild.id,id);
     continue;
    }
    try {
     await channel.delete(`NexoraRP layout removal confirmed by ${message.author.id}`);
     deleted++;
     db.prepare('DELETE FROM layout_managed_channels WHERE guild=? AND channel=?').run(message.guild.id,id);
    } catch(error) {
     failed++;
     console.error('NexoraRP layout deletion failed:',channel.name,id,error.message);
    }
   }
   await message.channel.send(`✅ **NexoraRP layout removal finished.**\n• Deleted: **${deleted}**\n• Already missing: **${missing}**\n• Failed: **${failed}**\n\nOnly channels inside the configured NexoraRP categories and channels previously tracked by \`!setup\` were targeted. Check the bot's **Manage Channels** permission and role position if any deletions failed.`);
   return;
  }
 }
 if(message.guild && !message.webhookId && message.content.trim().length >= 2 && db.prepare("SELECT 1 FROM chilly_config WHERE guild=? AND key='levelup_channel' AND value IS NOT NULL AND value<>''").get(message.guild.id)) {
  const now=Date.now(), row=getLevelRow(message.guild.id,message.author.id);
  if(now-row.last_message>=60000) {
   const gain=15+Math.floor(Math.random()*11), before=levelFromXp(row.xp), total=row.xp+gain, after=levelFromXp(total);
   db.prepare('UPDATE leveling_xp SET xp=?,last_message=? WHERE guild=? AND user=?').run(total,now,message.guild.id,message.author.id);
   if(after.level>before.level) {
    const reward=db.prepare('SELECT role FROM leveling_rewards WHERE guild=? AND level=?').get(message.guild.id,after.level);
    let rewardText='';
    if(reward) {
     try {
      const role=await message.guild.roles.fetch(reward.role);
      if(role && !role.managed && role.position<message.guild.members.me.roles.highest.position) { await message.member.roles.add(role,'Level reward'); rewardText=` You earned ${role}!`; }
     } catch(error) { console.error('Level reward assignment failed:',error.message); }
    }
    const channelId=db.prepare("SELECT value FROM chilly_config WHERE guild=? AND key='levelup_channel'").get(message.guild.id)?.value;
    const channel=channelId?await message.guild.channels.fetch(channelId).catch(()=>null):message.channel;
    const template=db.prepare("SELECT value FROM chilly_config WHERE guild=? AND key='levelup_message'").get(message.guild.id)?.value || '🎉 {user} reached **Level {level}**!';
    const content=template.replaceAll('{user}',`<@${message.author.id}>`).replaceAll('{level}',String(after.level)).replaceAll('{xp}',String(total))+rewardText;
    if(channel?.isTextBased()) await channel.send({content,allowedMentions:{users:[message.author.id]}}).catch(()=>{});
   }
  }
 }
 if(message.guild && message.content) {
  const lower=message.content.toLowerCase();
  const matches=db.prepare('SELECT trigger,emoji FROM autoreactions WHERE guild=?').all(message.guild.id).filter(row=>lower.includes(row.trigger));
  for(const row of matches.slice(0,3)) { try { const parsed=normalizeReactionEmoji(row.emoji); await message.react(parsed.reactValue); } catch(error) { console.error('Auto-reaction failed:',error.message); } }
 }
 if(!message.guild) return;
 // Anti-Abuse: delete blocked content, warn once, then escalate timeout durations.
 if(db.prepare("SELECT value FROM chilly_config WHERE guild=? AND key='antiabuse_enabled'").get(message.guild.id)?.value==='1' && message.content) {
  const exempt=message.author.id===TRUSTED_OWNER_ID || message.author.id===message.guild.ownerId || message.member.permissions.has(PermissionFlagsBits.Administrator) || message.member.permissions.has(PermissionFlagsBits.ManageMessages) || adminRoleAllowed(message.member);
  if(!exempt) {
   const words=db.prepare('SELECT word FROM antiabuse_words WHERE guild=?').all(message.guild.id).map(x=>x.word);
   const normalized=message.content.toLowerCase();
   const found=words.find(word=>new RegExp('(^|[^\\p{L}\\p{N}_])'+word.replace(/[.*+?^${}()|[\\]\\]/g,'\\$&')+'($|[^\\p{L}\\p{N}_])','iu').test(normalized));
   if(found) {
    await message.delete().catch(()=>{});
    const now=Date.now(), prior=db.prepare('SELECT count,last_offence FROM antiabuse_offences WHERE guild=? AND user=?').get(message.guild.id,message.author.id);
    const count=prior && now-prior.last_offence<=7*86400000 ? prior.count+1 : 1;
    db.prepare('INSERT INTO antiabuse_offences(guild,user,count,last_offence) VALUES(?,?,?,?) ON CONFLICT(guild,user) DO UPDATE SET count=excluded.count,last_offence=excluded.last_offence').run(message.guild.id,message.author.id,count,now);
    const durations=[0,5,10,30,60,1440], minutes=durations[Math.min(count,5)];
    let action='Warning issued';
    if(count===1) {
     db.prepare('INSERT INTO warnings(guild,user,moderator,reason,created) VALUES(?,?,?,?,?)').run(message.guild.id,message.author.id,client.user.id,'Anti-Abuse: blocked word',Math.floor(now/1000));
     await message.channel.send({content:`⚠️ ${message.author}, please keep the chat respectful. This is your first Anti-Abuse warning.`,allowedMentions:{users:[message.author.id]}}).then(m=>setTimeout(()=>m.delete().catch(()=>{}),8000)).catch(()=>{});
    } else {
     const timeoutMs=minutes*60000;
     try { await message.member.timeout(timeoutMs,`Anti-Abuse offence ${count}: blocked word`); action=`${minutes>=60?minutes/60+' hour'+(minutes===60?'':'s'):minutes+' minutes'} timeout`; }
     catch(error) { action=`Timeout failed (check bot Moderate Members permission and role position): ${error.message}`; }
    }
    const logId=db.prepare("SELECT value FROM chilly_config WHERE guild=? AND key='antiabuse_logs_channel'").get(message.guild.id)?.value;
    const logChannel=logId?await message.guild.channels.fetch(logId).catch(()=>null):null;
    if(logChannel?.isTextBased()) await logChannel.send({embeds:[new EmbedBuilder().setColor(0xE67E22).setTitle('🛡️ Anti-Abuse Action').addFields({name:'Member',value:`${message.author.tag} (${message.author.id})`},{name:'Offence',value:String(count),inline:true},{name:'Action',value:action,inline:true},{name:'Channel',value:`${message.channel}`},{name:'Detected word',value:'||'+found+'||'}).setTimestamp(new Date(now))]}).catch(()=>{});
    return;
   }
  }
 }
 // Auto language detection + translation logs. Requires the configured translation log channel.
 if(db.prepare("SELECT value FROM chilly_config WHERE guild=? AND key='translation_enabled'").get(message.guild.id)?.value==='1' && message.content && message.content.trim().length>=8) {
  const target=db.prepare("SELECT value FROM chilly_config WHERE guild=? AND key='translation_target_language'").get(message.guild.id)?.value||'en';
  const logId=db.prepare("SELECT value FROM chilly_config WHERE guild=? AND key='translation_logs_channel'").get(message.guild.id)?.value;
  try {
   const params=new URLSearchParams({client:'gtx',sl:'auto',tl:target,dt:'t',q:message.content.slice(0,1800)});
   const response=await fetch('https://translate.googleapis.com/translate_a/single?'+params.toString(),{signal:AbortSignal.timeout(7000)});
   if(response.ok) {
    const data=await response.json(), translated=(data[0]||[]).map(part=>part?.[0]||'').join('').trim(), detected=data[2]||'unknown';
    if(translated && detected!=='unknown' && detected.toLowerCase()!==target.toLowerCase() && translated.toLowerCase()!==message.content.trim().toLowerCase()) {
     const channel=logId?await message.guild.channels.fetch(logId).catch(()=>null):null;
     if(channel?.isTextBased()) await channel.send({embeds:[new EmbedBuilder().setColor(0x3498DB).setTitle('🌐 Translation Log').addFields({name:'Member',value:`${message.author.tag} (${message.author.id})`},{name:'Source',value:String(detected),inline:true},{name:'Translated to',value:target,inline:true},{name:'Channel',value:`${message.channel}`},{name:'Original message',value:message.content.slice(0,1000)},{name:'Translation',value:translated.slice(0,1000)}).setTimestamp()]}).catch(()=>{});
    }
   }
  } catch(error) { console.error('Auto-translation failed:',error.message); }
 }
 const cfg=settings(message.guild.id);
 if(cfg.antilink && linkPattern.test(message.content) && !message.member.permissions.has(PermissionFlagsBits.ManageMessages)) {
  await message.delete().catch(()=>{});
  await message.channel.send({content:`${message.author}, links are disabled in this server.`,allowedMentions:{users:[message.author.id]}}).then(m=>setTimeout(()=>m.delete().catch(()=>{}),5000)).catch(()=>{});
  await logAction(message.guild,auditEmbed('<:3693:1568843765525913650> Link Blocked',0xF1C40F,[{name:'Member',value:`${message.author.tag} (${message.author.id})`},{name:'Channel',value:`${message.channel}`},{name:'Content',value:message.content.slice(0,900)}]));
  return;
 }
 if(cfg.antispam) {
  const key=`${message.guild.id}:${message.author.id}`, now=Date.now();
  const arr=(recentMessages.get(key)||[]).filter(t=>now-t<7000); arr.push(now); recentMessages.set(key,arr);
  if(arr.length>=6 && !message.member.permissions.has(PermissionFlagsBits.ManageMessages)) {
   await message.delete().catch(()=>{});
   await logAction(message.guild,auditEmbed('🚫 Anti-spam Triggered',0xE67E22,[{name:'Member',value:`${message.author.tag} (${message.author.id})`},{name:'Channel',value:`${message.channel}`},{name:'Detection',value:'6 messages within 7 seconds.'}]));
   recentMessages.set(key,[]);
  }
 }
});

// DM a welcome embed to the member who added NEXORA to a server.
client.on('guildCreate', async guild => {
 try {
  // Discord records the person who added the bot in the server audit log.
  const audit = await guild.fetchAuditLogs({ type: 28, limit: 8 }).catch(() => null); // AuditLogEvent.BotAdd
  const entry = audit?.entries.find(e =>
   e.target?.id === client.user.id && Date.now() - e.createdTimestamp < 120000
  );
  // If audit-log access is unavailable, the server owner is the safest fallback recipient.
  const recipient = entry?.executor || await guild.fetchOwner().then(m => m.user).catch(() => null);
  if (!recipient || recipient.bot) return;

  const embed = new EmbedBuilder()
   .setColor(0x2878E8)
   .setTitle('Welcome 👋')
   .setDescription(
    `Hi, I'm **${client.user.username}**! Thanks for adding me to your server.\n\n` +
    `I can help with your server's **leveling, global economy, moderation, security, giveaways, tickets, welcome messages, autoroles, reaction roles, and utility commands**.\n\n` +
    `Use **/help** to explore my commands and get started!`
   )
   .addFields({ name: 'Need help?', value: '[Join the NEXORA Support Server](https://discord.gg/TFVrsdNWGx)' })
   .setFooter({ text: `${guild.name} • Thanks for choosing NEXORA!` })
   .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
   new ButtonBuilder()
    .setLabel('Join Support Server')
    .setStyle(ButtonStyle.Link)
    .setURL('https://discord.gg/TFVrsdNWGx')
  );
  await recipient.send({ embeds: [embed], components: [row] });
 } catch (error) {
  console.error(`Could not send NEXORA welcome DM for ${guild.id}:`, error.message);
 }
});

client.login(TOKEN);
