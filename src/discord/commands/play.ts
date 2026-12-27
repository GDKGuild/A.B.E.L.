import { GuildMember, SlashCommandBuilder } from 'discord.js';
import { listRecentLocalTracks, searchLocalTracksFts } from '../../db/fts.js';
import { AuthorizationError } from '../../errors.js';
import type { SourcePreference } from '../../resolvers/types.js';
import { looksLikeUrl } from '../../resolvers/urlGuard.js';
import type { SlashCommandDefinition } from '../context.js';
import { executeEnqueue, validateEnqueuePermissions } from '../enqueueHelper.js';
import { formatDuration, truncate } from '../format.js';

export const playCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a track or playlist from Local DB, YouTube, or Spotify')
    .addStringOption((option) =>
      option
        .setName('query')
        .setDescription('Track search, Local DB autocomplete pick, YouTube URL, or Spotify URL')
        .setRequired(true)
        .setAutocomplete(true),
    )
    .addStringOption((option) =>
      option
        .setName('source')
        .setDescription('Preferred source for plain text queries')
        .addChoices(
          { name: 'Auto (Local first, then YouTube)', value: 'auto' },
          { name: 'Local Library only', value: 'local' },
          { name: 'YouTube', value: 'youtube' },
          { name: 'Spotify', value: 'spotify' },
        ),
    )
    .addBooleanOption((option) =>
      option.setName('next').setDescription('Insert at the front of the queue'),
    ),

  async autocomplete(interaction, ctx) {
    const focused = interaction.options.getFocused().trim();
    // Skip local DB suggestions when user pastes a YouTube/Spotify URL or URI so Discord submits the raw link intact.
    if (looksLikeUrl(focused)) {
      try {
        if (focused.length <= 100) {
          await interaction.respond([
            { name: truncate(`Play link: ${focused}`, 100), value: focused },
          ]);
        } else {
          await interaction.respond([]);
        }
      } catch (error: unknown) {
        ctx.logger.debug(
          { err: error },
          'Autocomplete response expired before Discord received it',
        );
      }
      return;
    }

    const tracks = focused
      ? searchLocalTracksFts(ctx.sqlite, focused, 25).map((hit) => hit.track)
      : listRecentLocalTracks(ctx.sqlite, 25);

    const choices = tracks.map((track) => {
      const duration = formatDuration(track.durationMs);
      const label = truncate(`[Local] ${track.artist} — ${track.title} (${duration})`, 100);
      return {
        name: label,
        value: `local:${track.id}`,
      };
    });

    try {
      await interaction.respond(choices);
    } catch (error: unknown) {
      ctx.logger.debug({ err: error }, 'Autocomplete response expired before Discord received it');
    }
  },

  async execute(interaction, ctx) {
    if (!interaction.guild || !(interaction.member instanceof GuildMember)) {
      throw new AuthorizationError('A.B.E.L. commands can only be used inside a server.');
    }

    const query = interaction.options.getString('query', true);
    const source = (interaction.options.getString('source') ?? 'auto') as SourcePreference;
    const playNext = interaction.options.getBoolean('next') ?? false;

    const voiceChannel = validateEnqueuePermissions(
      {
        guild: interaction.guild,
        member: interaction.member,
        textChannelId: interaction.channelId,
        source,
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
        queries: [query],
        source,
        playNext,
      },
      voiceChannel,
      ctx,
    );

    await interaction.editReply({ content: summary });
  },
};
