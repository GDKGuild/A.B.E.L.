import { Client, Events, GatewayIntentBits, MessageFlags, type Interaction } from 'discord.js';
import type { Logger } from 'pino';
import { AbelError } from '../errors.js';
import { CONTEXT_COMMAND_MAP } from './commands/contextMenus.js';
import { COMMAND_MAP } from './commands/index.js';
import { QUEUE_BUTTON_PREFIX, handleQueueButton } from './commands/queue.js';
import type { CommandContext } from './context.js';
import { handleShortcutMessage } from './messageShortcuts.js';
import { NP_BUTTON_PREFIX } from './nowPlaying.js';

export async function sendInteractionError(
  interaction: Interaction,
  userMessage: string,
  logger: Logger,
): Promise<void> {
  if (!interaction.isRepliable()) return;
  try {
    const isCommandInteraction =
      interaction.isChatInputCommand() || interaction.isMessageContextMenuCommand();
    if (isCommandInteraction && interaction.deferred && !interaction.replied) {
      // Delete the public "thinking..." placeholder first so Discord honors Ephemeral on followUp.
      try {
        await interaction.deleteReply();
        await interaction.followUp({ content: userMessage, flags: MessageFlags.Ephemeral });
        return;
      } catch (ephemeralErr: unknown) {
        logger.debug(
          { interactionId: interaction.id, err: ephemeralErr },
          'Failed to replace deferred reply with ephemeral error; falling back to editReply',
        );
        await interaction.editReply({ content: userMessage, embeds: [], components: [] });
        return;
      }
    }
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp({ content: userMessage, flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ content: userMessage, flags: MessageFlags.Ephemeral });
    }
  } catch (replyError: unknown) {
    logger.debug(
      { interactionId: interaction.id, err: replyError },
      'Failed to deliver error reply to expired Discord interaction',
    );
  }
}

export function createDiscordClient(ctx: CommandContext): Client {
  const intents: GatewayIntentBits[] = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
  ];
  if (ctx.config.enableMessageShortcuts) {
    intents.push(GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent);
  }

  const client = new Client({ intents });

  client.once(Events.ClientReady, (readyClient) => {
    ctx.logger.info(
      {
        tag: readyClient.user.tag,
        guildCount: readyClient.guilds.cache.size,
        messageShortcuts: ctx.config.enableMessageShortcuts,
      },
      'A.B.E.L. connected to Discord Gateway',
    );
  });

  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    const botId = client.user?.id;
    if (!botId) return;
    ctx.audio.handleVoiceStateUpdate(oldState, newState, botId);
  });

  if (ctx.config.enableMessageShortcuts) {
    client.on(Events.MessageCreate, (message) => {
      const botId = client.user?.id;
      if (!botId) return;
      void handleShortcutMessage(message, botId, ctx);
    });
  }

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isAutocomplete()) {
        const command = COMMAND_MAP.get(interaction.commandName);
        if (command?.autocomplete) {
          await command.autocomplete(interaction, ctx);
        }
        return;
      }

      if (interaction.isChatInputCommand()) {
        const command = COMMAND_MAP.get(interaction.commandName);
        if (!command) {
          await interaction.reply({
            content: 'Unknown command.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        await command.execute(interaction, ctx);
        return;
      }

      if (interaction.isMessageContextMenuCommand()) {
        const command = CONTEXT_COMMAND_MAP.get(interaction.commandName);
        if (!command) {
          await interaction.reply({
            content: 'Unknown context command.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        await command.execute(interaction, ctx);
        return;
      }

      if (interaction.isButton()) {
        if (interaction.customId.startsWith(NP_BUTTON_PREFIX)) {
          await ctx.nowPlaying.handleButton(interaction, ctx);
          return;
        }
        if (interaction.customId.startsWith(QUEUE_BUTTON_PREFIX)) {
          await handleQueueButton(interaction, ctx);
        }
      }
    } catch (error: unknown) {
      if (error instanceof AbelError) {
        const logContext: Record<string, unknown> = {
          code: error.code,
          guildId: interaction.guildId,
          userId: interaction.user.id,
        };
        if (error.cause instanceof Error && error.cause.message !== error.message) {
          logContext.cause = error.cause.message;
        }
        ctx.logger.warn(logContext, error.message);
        ctx.logger.debug({ ...logContext, err: error }, 'Handled interaction error stack');
        await sendInteractionError(interaction, error.userMessage, ctx.logger);
        return;
      }

      ctx.logger.error(
        {
          guildId: interaction.guildId,
          userId: interaction.user.id,
          err: error,
        },
        'Unexpected error handling Discord interaction',
      );
      await sendInteractionError(
        interaction,
        'An unexpected error occurred while processing that command.',
        ctx.logger,
      );
    }
  });

  client.on(Events.Error, (error) => {
    ctx.logger.error({ err: error }, 'Discord client error');
  });

  client.on(Events.ShardError, (error, shardId) => {
    ctx.logger.error({ shardId, err: error }, 'Discord gateway shard error');
  });

  client.on(Events.ShardDisconnect, (closeEvent, shardId) => {
    ctx.logger.warn(
      { shardId, code: closeEvent.code, reason: closeEvent.reason },
      'Discord gateway shard disconnected',
    );
  });

  client.on(Events.ShardReconnecting, (shardId) => {
    ctx.logger.warn({ shardId }, 'Discord gateway shard reconnecting');
  });

  client.on(Events.ShardResume, (shardId, replayedEvents) => {
    ctx.logger.info({ shardId, replayedEvents }, 'Discord gateway shard resumed');
  });

  return client;
}
