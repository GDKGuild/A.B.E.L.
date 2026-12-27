import {
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  GuildMember,
  type Message,
  type MessageContextMenuCommandInteraction,
} from 'discord.js';
import { AuthorizationError, ResolverError } from '../../errors.js';
import { extractPlayableUrlsFromText } from '../../resolvers/urlGuard.js';
import type { CommandContext } from '../context.js';
import { executeEnqueue, validateEnqueuePermissions } from '../enqueueHelper.js';

const MAX_URLS_PER_MESSAGE = 10;

export interface MessageContextCommandDefinition {
  data: ContextMenuCommandBuilder;
  execute: (
    interaction: MessageContextMenuCommandInteraction,
    ctx: CommandContext,
  ) => Promise<void>;
}

export function extractQueriesFromMessage(message: Pick<Message, 'content' | 'embeds'>): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  const addUrls = (raw: string | null | undefined): void => {
    if (!raw) return;
    for (const url of extractPlayableUrlsFromText(raw)) {
      if (!seen.has(url) && candidates.length < MAX_URLS_PER_MESSAGE) {
        seen.add(url);
        candidates.push(url);
      }
    }
  };

  addUrls(message.content);
  for (const embed of message.embeds) {
    addUrls(embed.url);
    addUrls(embed.description);
    addUrls(embed.title);
  }

  return candidates;
}

function makeQueueContextCommand(name: string, playNext: boolean): MessageContextCommandDefinition {
  return {
    data: new ContextMenuCommandBuilder().setName(name).setType(ApplicationCommandType.Message),

    async execute(interaction, ctx) {
      if (!interaction.guild || !(interaction.member instanceof GuildMember)) {
        throw new AuthorizationError('A.B.E.L. commands can only be used inside a server.');
      }

      const urls = extractQueriesFromMessage(interaction.targetMessage);
      const fallbackText = interaction.targetMessage.content.trim();
      const queries =
        urls.length > 0
          ? urls
          : fallbackText.length > 0 && fallbackText.length <= 200
            ? [fallbackText]
            : [];

      if (queries.length === 0) {
        throw new ResolverError(
          'Context menu target message contained no YouTube/Spotify link or searchable text',
          'No YouTube/Spotify link or short song title was found in that message.',
        );
      }

      const voiceChannel = validateEnqueuePermissions(
        {
          guild: interaction.guild,
          member: interaction.member,
          textChannelId: interaction.channelId,
          source: 'auto',
          playNext,
        },
        ctx,
      );

      await interaction.deferReply();

      const summary = await executeEnqueue(
        {
          guild: interaction.guild,
          member: interaction.member,
          textChannelId: interaction.channelId,
          queries,
          source: 'auto',
          playNext,
        },
        voiceChannel,
        ctx,
      );

      await interaction.editReply({ content: summary });
    },
  };
}

export const playMessageContextCommand = makeQueueContextCommand('Play in A.B.E.L.', false);
export const playNextMessageContextCommand = makeQueueContextCommand('Play Next in A.B.E.L.', true);

export const ALL_CONTEXT_COMMANDS: MessageContextCommandDefinition[] = [
  playMessageContextCommand,
  playNextMessageContextCommand,
];

export const CONTEXT_COMMAND_MAP = new Map<string, MessageContextCommandDefinition>(
  ALL_CONTEXT_COMMANDS.map((cmd) => [cmd.data.name, cmd]),
);
