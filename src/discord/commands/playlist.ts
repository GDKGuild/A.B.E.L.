import crypto from 'node:crypto';
import { EmbedBuilder, MessageFlags, SlashCommandBuilder } from 'discord.js';
import {
  deletePlaylist,
  findSavedLocalTrack,
  getGuildSettings,
  getLocalTrackById,
  listPlaylists,
  loadPlaylist,
  savePlaylist,
  type NewPlaylistItemInput,
} from '../../db/store.js';
import { AuthorizationError } from '../../errors.js';
import { localRowToTrackRef } from '../../resolvers/router.js';
import type { TrackRef } from '../../resolvers/types.js';
import type { AbelDb } from '../../db/client.js';
import type { SlashCommandDefinition } from '../context.js';
import { joinLinesWithin } from '../format.js';
import {
  hasExplicitDjRole,
  isAdmin,
  requireGuildContext,
  requireSameVoiceChannel,
} from '../permissions.js';

const MAX_EMBED_DESCRIPTION = 4_096;

function trackRefToPlaylistItem(db: AbelDb, track: TrackRef): NewPlaylistItemInput | null {
  if (track.origin === 'local' && track.localTrackId !== null) {
    return {
      sourceType: 'local',
      sourceId: String(track.localTrackId),
      sourcePath: getLocalTrackById(db, track.localTrackId)?.filePath ?? null,
      title: track.title,
      artist: track.artist,
      durationMs: track.durationMs,
    };
  }
  if (track.origin === 'spotify' && track.spotifyTrackId) {
    return {
      sourceType: 'spotify',
      sourceId: track.spotifyTrackId,
      title: track.title,
      artist: track.artist,
      durationMs: track.durationMs,
    };
  }
  if (track.youtubeVideoId) {
    return {
      sourceType: 'youtube',
      sourceId: track.youtubeVideoId,
      title: track.title,
      artist: track.artist,
      durationMs: track.durationMs,
    };
  }
  return null;
}

export const playlistCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('playlist')
    .setDescription('Save, load, list, or delete server playlists')
    .addSubcommand((sub) =>
      sub
        .setName('save')
        .setDescription('Save the current track and queue as a reusable playlist')
        .addStringOption((opt) =>
          opt.setName('name').setDescription('Playlist name').setRequired(true).setMaxLength(64),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('load')
        .setDescription('Enqueue all tracks from a saved playlist')
        .addStringOption((opt) =>
          opt.setName('name').setDescription('Playlist name').setRequired(true).setMaxLength(64),
        )
        .addBooleanOption((opt) =>
          opt.setName('shuffle').setDescription('Shuffle tracks before adding to the queue'),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName('list').setDescription('List saved playlists in this server'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('delete')
        .setDescription('Delete a saved playlist')
        .addStringOption((opt) =>
          opt.setName('name').setDescription('Playlist name').setRequired(true).setMaxLength(64),
        ),
    ),

  async execute(interaction, ctx) {
    const { guildId, member } = requireGuildContext(interaction);
    const subcommand = interaction.options.getSubcommand();
    const settings = getGuildSettings(ctx.db, guildId);

    if (subcommand === 'save') {
      const name = interaction.options.getString('name', true).trim();
      const controller = ctx.audio.get(guildId);
      const snapshot = controller?.getSnapshot();
      const allTracks: TrackRef[] = [];
      if (snapshot?.currentTrack) allTracks.push(snapshot.currentTrack);
      if (snapshot?.queue.length) allTracks.push(...snapshot.queue);

      if (allTracks.length === 0) {
        await interaction.reply({
          content: 'Nothing is playing or queued to save.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const existing = loadPlaylist(ctx.db, guildId, name);
      if (
        existing &&
        existing.playlist.ownerUserId !== member.id &&
        !isAdmin(member) &&
        !hasExplicitDjRole(member, settings)
      ) {
        throw new AuthorizationError(
          `Playlist **${existing.playlist.name}** belongs to another user. Only the owner or a DJ/Admin can overwrite it.`,
        );
      }

      const items = allTracks
        .map((track) => trackRefToPlaylistItem(ctx.db, track))
        .filter((item): item is NewPlaylistItemInput => item !== null);

      const saved = savePlaylist(ctx.db, ctx.sqlite, guildId, name, member.id, items);
      await interaction.reply(`Saved playlist **${name}** with **${saved.itemCount}** track(s).`);
      return;
    }

    if (subcommand === 'load') {
      const name = interaction.options.getString('name', true).trim();
      const shouldShuffle = interaction.options.getBoolean('shuffle') ?? false;
      const existingController = ctx.audio.get(guildId);
      const voiceChannel = requireSameVoiceChannel(interaction, existingController);

      const loaded = loadPlaylist(ctx.db, guildId, name);
      if (!loaded) {
        await interaction.reply({
          content: `Playlist **${name}** was not found.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const tracks: TrackRef[] = [];
      let missingLocal = 0;

      for (const item of loaded.items) {
        if (item.sourceType === 'local') {
          const row = findSavedLocalTrack(ctx.db, item);
          if (!row) {
            missingLocal += 1;
            continue;
          }
          tracks.push(localRowToTrackRef(row, interaction.user.id));
        } else if (item.sourceType === 'youtube') {
          tracks.push({
            uid: crypto.randomUUID(),
            origin: 'youtube',
            playbackSource: 'youtube',
            title: item.title,
            artist: item.artist,
            album: null,
            durationMs: item.durationMs,
            isLive: false,
            requestedBy: interaction.user.id,
            displayUrl: `https://www.youtube.com/watch?v=${item.sourceId}`,
            localTrackId: null,
            localCodec: null,
            replaygainTrackDb: null,
            youtubeVideoId: item.sourceId,
            spotifyTrackId: null,
            spotifyIsrc: null,
            matchMethod: null,
          });
        } else {
          tracks.push({
            uid: crypto.randomUUID(),
            origin: 'spotify',
            playbackSource: 'pending_spotify',
            title: item.title,
            artist: item.artist,
            album: null,
            durationMs: item.durationMs,
            isLive: false,
            requestedBy: interaction.user.id,
            displayUrl: `https://open.spotify.com/track/${item.sourceId}`,
            localTrackId: null,
            localCodec: null,
            replaygainTrackDb: null,
            youtubeVideoId: null,
            spotifyTrackId: item.sourceId,
            spotifyIsrc: null,
            matchMethod: null,
          });
        }
      }

      if (tracks.length === 0) {
        await interaction.reply({
          content: `Playlist **${loaded.playlist.name}** has no playable tracks remaining.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (shouldShuffle) {
        for (let i = tracks.length - 1; i > 0; i -= 1) {
          const j = Math.floor(Math.random() * (i + 1));
          const tmp = tracks[i]!;
          tracks[i] = tracks[j]!;
          tracks[j] = tmp;
        }
      }

      await interaction.deferReply();

      const controller = ctx.audio.getOrCreate(guildId);
      await controller.connect(
        {
          channelId: voiceChannel.id,
          guildId,
          adapterCreator: voiceChannel.guild.voiceAdapterCreator,
        },
        interaction.channelId,
      );

      const res = await controller.enqueue(tracks, { textChannelId: interaction.channelId });
      const notes: string[] = [
        `Loaded **${res.added}** track(s) from playlist **${loaded.playlist.name}**.`,
      ];
      if (missingLocal > 0) {
        notes.push(`Skipped ${missingLocal} local track(s) that are no longer indexed.`);
      }
      if (res.dropped > 0) {
        notes.push(`Skipped ${res.dropped} track(s) due to queue size limit.`);
      }

      await interaction.editReply(notes.join('\n'));
      return;
    }

    if (subcommand === 'list') {
      const playlists = listPlaylists(ctx.sqlite, guildId);
      if (playlists.length === 0) {
        await interaction.reply({
          content:
            'No playlists saved in this server yet. Use `/playlist save` while music is queued.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const lines = playlists.map(
        (p) => `• **${p.name}** — \`${p.trackCount}\` track(s) · Owner: <@${p.ownerUserId}>`,
      );
      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(`Saved Playlists (${playlists.length})`)
        .setDescription(joinLinesWithin(lines, MAX_EMBED_DESCRIPTION));

      await interaction.reply({ embeds: [embed] });
      return;
    }

    if (subcommand === 'delete') {
      const name = interaction.options.getString('name', true).trim();
      const existing = loadPlaylist(ctx.db, guildId, name);
      if (!existing) {
        await interaction.reply({
          content: `Playlist **${name}** was not found.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (
        existing.playlist.ownerUserId !== member.id &&
        !isAdmin(member) &&
        !hasExplicitDjRole(member, settings)
      ) {
        throw new AuthorizationError(
          'Only the playlist owner or a DJ/Admin can delete this playlist.',
        );
      }

      deletePlaylist(ctx.db, guildId, name);
      await interaction.reply(`Deleted playlist **${existing.playlist.name}**.`);
    }
  },
};
