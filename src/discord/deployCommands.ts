import 'dotenv/config';
import { REST, Routes } from 'discord.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { ALL_CONTEXT_COMMANDS } from './commands/contextMenus.js';
import { ALL_COMMANDS } from './commands/index.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const rest = new REST({ version: '10' }).setToken(config.discordToken);
  const payload = [
    ...ALL_COMMANDS.map((cmd) => cmd.data.toJSON()),
    ...ALL_CONTEXT_COMMANDS.map((cmd) => cmd.data.toJSON()),
  ];

  if (config.devGuildId) {
    logger.info(
      { guildId: config.devGuildId, count: payload.length },
      'Registering slash commands to development guild',
    );
    await rest.put(Routes.applicationGuildCommands(config.discordClientId, config.devGuildId), {
      body: payload,
    });
  } else {
    logger.info({ count: payload.length }, 'Registering slash commands globally');
    await rest.put(Routes.applicationCommands(config.discordClientId), {
      body: payload,
    });
  }

  logger.info('Slash command registration complete');
}

main().catch((error: unknown) => {
  console.error('Failed to deploy Discord commands:', error);
  process.exit(1);
});
