// NEXORA RP - !setup / !remove module
// Owner-only commands. Replace/merge this into your existing index.js.

const {
  ChannelType,
  PermissionFlagsBits
} = require('discord.js');

const SETUP_OWNER_ID = '1312960418288898062';

const NEXORA_LAYOUT = [
  ['Information', [
    ['text', '👋┆welcome'], ['text', '📜┆rules'], ['text', '📢┆announcements'],
    ['text', '🛠️┆game-updates'], ['text', '🌍┆global-zone'], ['text', 'ℹ️┆server-information']
  ]],
  ['Community', [
    ['text', '💬┆general-chat'], ['text', '📸┆media-sharing'], ['text', '💡┆suggestions'],
    ['text', '🎁┆giveaways'], ['text', '❓┆citizen-questions'],
    ['voice', '🌐┆global-vc'], ['voice', '💬┆general-vc'], ['voice', '🎵┆music-room']
  ]],
  ['Support', [
    ['text', '🎫┆create-ticket'], ['text', '🚨┆player-reports'], ['text', '🐛┆bug-reports']
  ]],
  ['Influencer', [
    ['text', 'ℹ️┆influencer-information'], ['text', '📝┆influencer-applications'],
    ['text', '🎬┆content-submission']
  ]],
  ['Influencer Mgmt', [
    ['text', '💬┆influencer-chat'], ['text', '📊┆influencer-data'],
    ['text', '🚨┆influencer-reports']
  ]],
  ['Staff', [
    ['text', '💬┆staff-chat'], ['text', '📢┆staff-announcements'],
    ['text', '📋┆staff-reports'], ['text', '📊┆staff-data'],
    ['voice', '🔵┆staff-vc'], ['voice', '🔴┆staff-meeting-vc']
  ]],
  ['Interviews', [
    ['text', '💬┆interview-chat'], ['text', '📋┆interview-reports'],
    ['text', '📢┆interview-updates'], ['voice', '🔊┆interview-room-1'],
    ['voice', '🔊┆interview-room-2'], ['voice', '🎙️┆interview-vc']
  ]],
  ['High Rank', [
    ['text', '💬┆high-rank-chat'], ['text', '💭┆high-rank-discussion'],
    ['text', '📋┆high-rank-reports'], ['voice', '⭐┆high-rank-vc']
  ]],
  ['Management', [
    ['text', '💬┆management-chat'], ['text', '💭┆management-discussion'],
    ['text', '📜┆management-logs'], ['voice', '👑┆management-vc'],
    ['voice', '💼┆manager-meeting-vc']
  ]]
];

const everyoneDenied = guild => [{
  id: guild.roles.everyone.id,
  deny: [PermissionFlagsBits.ViewChannel]
}];

async function nexoraSetup(guild) {
  let created = 0;

  for (const [categoryName, channels] of NEXORA_LAYOUT) {
    let category = guild.channels.cache.find(
      c => c.type === ChannelType.GuildCategory && c.name === categoryName
    );

    if (!category) {
      category = await guild.channels.create({
        name: categoryName,
        type: ChannelType.GuildCategory,
        permissionOverwrites: everyoneDenied(guild)
      });
      created++;
    } else {
      await category.permissionOverwrites.edit(guild.roles.everyone, {
        ViewChannel: false
      });
    }

    for (const [kind, channelName] of channels) {
      const type = kind === 'voice'
        ? ChannelType.GuildVoice
        : ChannelType.GuildText;

      const exists = guild.channels.cache.find(
        c => c.parentId === category.id &&
             c.type === type &&
             c.name === channelName
      );

      if (exists) {
        await exists.permissionOverwrites.edit(guild.roles.everyone, {
          ViewChannel: false
        });
        continue;
      }

      await guild.channels.create({
        name: channelName,
        type,
        parent: category.id,
        permissionOverwrites: everyoneDenied(guild)
      });

      created++;
    }
  }

  return created;
}

async function nexoraRemove(guild) {
  const categoryNames = new Set(NEXORA_LAYOUT.map(x => x[0]));
  const channelNames = new Set(
    NEXORA_LAYOUT.flatMap(x => x[1].map(x => x[1]))
  );

  const targets = [...guild.channels.cache.values()].filter(channel => {
    if (channel.type === ChannelType.GuildCategory) {
      return categoryNames.has(channel.name);
    }
    return channelNames.has(channel.name);
  });

  // Channels first, categories last.
  targets.sort((a, b) => {
    const aCat = a.type === ChannelType.GuildCategory ? 1 : 0;
    const bCat = b.type === ChannelType.GuildCategory ? 1 : 0;
    return aCat - bCat;
  });

  let removed = 0;

  for (const channel of targets) {
    try {
      await channel.delete('NEXORA RP !remove');
      removed++;
    } catch (error) {
      console.error(`Could not remove ${channel.name}:`, error);
    }
  }

  return removed;
}

function setupRemoveHandler(client) {
  client.on('messageCreate', async message => {
    if (message.author.bot || !message.guild) return;

    const command = message.content.trim().split(/\s+/)[0].toLowerCase();

    if (command !== '!setup' && command !== '!remove') return;

    if (message.author.id !== SETUP_OWNER_ID) {
      return message.reply('❌ You are not authorized to use this command.');
    }

    try {
      if (!message.guild.members.me.permissions.has(PermissionFlagsBits.ManageChannels)) {
        return message.reply('❌ I need the **Manage Channels** permission to do this.');
      }

      if (command === '!setup') {
        const count = await nexoraSetup(message.guild);

        return message.reply(
          `✅ **Nexora RP setup completed!**\n` +
          `Created **${count}** categories/channels.\n` +
          `🔒 **@everyone View Channel:** OFF`
        );
      }

      const count = await nexoraRemove(message.guild);

      return message.reply(
        `🗑️ **Nexora RP setup removed!**\nDeleted **${count}** categories/channels.`
      );
    } catch (error) {
      console.error('NEXORA SETUP/REMOVE ERROR:', error);
      return message.reply(
        '❌ Something went wrong. Check my **Manage Channels** permission and role position.'
      );
    }
  });
}

// IMPORTANT:
// After creating your Discord client, call:
// setupRemoveHandler(client);
//
// Example:
// const client = new Client({...});
// setupRemoveHandler(client);
