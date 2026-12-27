import { GuildMember, SlashCommandBuilder } from 'discord.js';
import { AuthorizationError } from '../../errors.js';
import { resolveRandomTracks, type RandomSourceOption } from '../../resolvers/randomizer.js';
import type { SlashCommandDefinition } from '../context.js';
import { executeEnqueueTracks, validateEnqueuePermissions } from '../enqueueHelper.js';

export const randomCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('random')
    .setDescription('Queue random music from Local DB, YouTube, or Spotify')
    .addStringOption((option) =>
      option
        .setName('source')
        .setDescription('Choose a specific source or leave as Any')
        .addChoices(
          { name: 'Any (Local, YouTube, or Spotify)', value: 'any' },
          { name: 'Local Library', value: 'local' },
          { name: 'YouTube', value: 'youtube' },
          { name: 'Spotify', value: 'spotify' },
        ),
    )
    .addIntegerOption((option) =>
      option
        .setName('count')
        .setDescription('Number of random tracks to add (1–10, default 1)')
        .setMinValue(1)
        .setMaxValue(10),
    )
    .addBooleanOption((option) =>
      option.setName('next').setDescription('Insert at the front of the queue'),
    ),

  async execute(interaction, ctx) {
    if (!interaction.guild || !(interaction.member instanceof GuildMember)) {
      throw new AuthorizationError('A.B.E.L. commands can only be used inside a server.');
    }

    const source = (interaction.options.getString('source') ?? 'any') as RandomSourceOption;
    const count = interaction.options.getInteger('count') ?? 1;
    const playNext = interaction.options.getBoolean('next') ?? false;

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

    // Avoid picking tracks that are already playing or waiting in the guild queue.
    const existing = ctx.audio.get(interaction.guild.id)?.getSnapshot();
    const excludeLocalIds = new Set<number>();
    const excludeYoutubeIds = new Set<string>();
    const excludeSpotifyIds = new Set<string>();

    if (existing) {
      const seen = existing.currentTrack
        ? [existing.currentTrack, ...existing.queue]
        : existing.queue;
      for (const track of seen) {
        if (track.localTrackId !== null) excludeLocalIds.add(track.localTrackId);
        if (track.youtubeVideoId) excludeYoutubeIds.add(track.youtubeVideoId);
        if (track.spotifyTrackId) excludeSpotifyIds.add(track.spotifyTrackId);
      }
    }

    const tracks = await resolveRandomTracks(
      {
        sqlite: ctx.sqlite,
        router: ctx.router,
        youtube: ctx.youtube,
        spotify: ctx.spotify,
      },
      {
        source,
        count,
        requestedBy: interaction.user.id,
        excludeLocalIds,
        excludeYoutubeIds,
        excludeSpotifyIds,
      },
    );

    const summary = await executeEnqueueTracks(
      {
        guild: interaction.guild,
        member: interaction.member,
        textChannelId: interaction.channelId,
        tracks,
        playNext,
      },
      voiceChannel,
      ctx,
    );

    await interaction.editReply({ content: summary });
  },
};
