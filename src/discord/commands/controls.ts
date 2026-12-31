import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { LoopMode } from '../../audio/controller.js';
import { getGuildSettings } from '../../db/store.js';
import { PlaybackError } from '../../errors.js';
import type { SlashCommandDefinition } from '../context.js';
import { formatDuration, parseTimestampToMs } from '../format.js';
import { buildNowPlayingButtons, buildNowPlayingEmbed } from '../nowPlaying.js';
import {
  hasDjAccess,
  requireDjAccess,
  requireGuildContext,
  requireSameVoiceChannel,
} from '../permissions.js';

export const pauseCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder().setName('pause').setDescription('Pause current playback'),
  async execute(interaction, ctx) {
    const { guildId } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    requireSameVoiceChannel(interaction, controller);
    if (!controller || !controller.getSnapshot().currentTrack) {
      await interaction.reply({
        content: 'Nothing is currently playing.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.deferReply();
    const paused = await controller.pause();
    await interaction.editReply(paused ? 'Playback paused.' : 'Playback is already paused.');
  },
};

export const resumeCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder().setName('resume').setDescription('Resume paused playback'),
  async execute(interaction, ctx) {
    const { guildId } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    requireSameVoiceChannel(interaction, controller);
    const snap = controller?.getSnapshot();
    if (!controller || !snap || (!snap.currentTrack && snap.queue.length === 0)) {
      await interaction.reply({
        content: 'Nothing is currently playing.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.deferReply();
    const resumed = await controller.resume();
    await interaction.editReply(resumed ? 'Playback resumed.' : 'Playback is not paused.');
  },
};

export const skipCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('skip')
    .setDescription('Skip the current track (or multiple tracks)')
    .addIntegerOption((option) =>
      option
        .setName('count')
        .setDescription('Number of tracks to skip (default 1)')
        .setMinValue(1)
        .setMaxValue(50),
    ),
  async execute(interaction, ctx) {
    const { guildId, member } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    const vc = requireSameVoiceChannel(interaction, controller);
    const initial = controller?.getSnapshot();
    if (!controller || !initial || (!initial.currentTrack && initial.queue.length === 0)) {
      await interaction.reply({
        content: 'Nothing is currently playing.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const count = interaction.options.getInteger('count') ?? 1;
    if (count > 1) {
      const snap = controller.getSnapshot();
      const affected = [
        ...(snap.currentTrack ? [snap.currentTrack] : []),
        ...snap.queue.slice(0, count - 1),
      ];
      const ownsAll = affected.length > 0 && affected.every((t) => t.requestedBy === member.id);
      const settings = getGuildSettings(ctx.db, guildId);
      requireDjAccess(member, settings, 'skip multiple tracks', {
        channel: vc,
        sessionDjUserId: snap.sessionDjUserId,
        ownsTarget: ownsAll,
      });
    }

    await interaction.deferReply();
    const result = await controller.skip(count);
    if (!result.nextTrack) {
      await interaction.editReply(`Skipped ${result.skippedCount} track(s). Queue is now empty.`);
      return;
    }
    await interaction.editReply(
      `Skipped ${result.skippedCount} track(s). Next up: **${result.nextTrack.title}** — ${result.nextTrack.artist}`,
    );
  },
};

export const stopCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Stop playback, clear the queue, and disconnect'),
  async execute(interaction, ctx) {
    const { guildId, member } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    const vc = requireSameVoiceChannel(interaction, controller);
    if (!controller) {
      await interaction.reply({
        content: 'A.B.E.L. is not active in this server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const snap = controller.getSnapshot();
    const settings = getGuildSettings(ctx.db, guildId);
    const requestedCurrent = snap.currentTrack?.requestedBy === member.id;
    const ownsEntireQueue =
      (!snap.currentTrack || requestedCurrent) &&
      snap.queue.every((track) => track.requestedBy === member.id);

    const canStopAll = hasDjAccess(member, settings, {
      channel: vc,
      sessionDjUserId: snap.sessionDjUserId,
      ownsTarget: ownsEntireQueue,
    });

    if (!canStopAll) {
      // If the member requested the currently playing song while others have tracks queued,
      // cancel only their song instead of blocking them or wiping other users' tracks.
      if (requestedCurrent && snap.queue.length > 0) {
        await interaction.deferReply();
        const skipped = await controller.skip(1, { discard: true });
        const nextLine = skipped.nextTrack
          ? ` Next up: **${skipped.nextTrack.title}** — ${skipped.nextTrack.artist}`
          : '';
        await interaction.editReply(
          `Canceled your track (other users still have songs queued).${nextLine}`,
        );
        return;
      }

      requireDjAccess(member, settings, 'stop playback for everyone', {
        channel: vc,
        sessionDjUserId: snap.sessionDjUserId,
        ownsTarget: ownsEntireQueue,
      });
    }

    await interaction.deferReply();
    await controller.stop();
    await interaction.editReply('Stopped playback, cleared the queue, and disconnected.');
  },
};

export const seekCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('seek')
    .setDescription('Seek to a timestamp in the current track')
    .addStringOption((option) =>
      option
        .setName('timestamp')
        .setDescription('Target time in seconds or mm:ss / hh:mm:ss (e.g. 90 or 1:30)')
        .setRequired(true),
    ),
  async execute(interaction, ctx) {
    const { guildId } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    requireSameVoiceChannel(interaction, controller);
    if (!controller || !controller.getSnapshot().currentTrack) {
      await interaction.reply({
        content: 'Nothing is currently playing.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const raw = interaction.options.getString('timestamp', true);
    const targetMs = parseTimestampToMs(raw);
    if (targetMs === null) {
      throw new PlaybackError(
        `Invalid seek timestamp: ${raw}`,
        'Invalid timestamp format. Use seconds (`90`) or `mm:ss` (`1:30`).',
      );
    }

    await interaction.deferReply();
    await controller.seek(targetMs);
    await interaction.editReply(`Seeked to \`${formatDuration(targetMs)}\`.`);
  },
};

export const volumeCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Adjust live playback volume (1–150%)')
    .addIntegerOption((option) =>
      option
        .setName('level')
        .setDescription('Volume percentage (1 to 150)')
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(150),
    ),
  async execute(interaction, ctx) {
    const { guildId } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    requireSameVoiceChannel(interaction, controller);
    if (!controller) {
      await interaction.reply({
        content: 'A.B.E.L. is not active in this server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const level = interaction.options.getInteger('level', true);
    await interaction.deferReply();
    const applied = await controller.setVolume(level);
    await interaction.editReply(`Volume set to \`${applied}%\`.`);
  },
};

export const loopCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('loop')
    .setDescription('Set loop mode for playback')
    .addStringOption((option) =>
      option
        .setName('mode')
        .setDescription('Loop mode')
        .setRequired(true)
        .addChoices(
          { name: 'Off', value: 'off' },
          { name: 'Track', value: 'track' },
          { name: 'Queue', value: 'queue' },
        ),
    ),
  async execute(interaction, ctx) {
    const { guildId } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    requireSameVoiceChannel(interaction, controller);
    if (!controller) {
      await interaction.reply({
        content: 'A.B.E.L. is not active in this server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const mode = interaction.options.getString('mode', true) as LoopMode;
    await interaction.deferReply();
    await controller.setLoopMode(mode);
    await interaction.editReply(`Loop mode set to **${mode}**.`);
  },
};

export const shuffleCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('shuffle')
    .setDescription('Shuffle all upcoming tracks in the queue'),
  async execute(interaction, ctx) {
    const { guildId } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    requireSameVoiceChannel(interaction, controller);
    if (!controller || controller.getSnapshot().queue.length < 2) {
      await interaction.reply({
        content: 'Need at least 2 tracks in the queue to shuffle.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply();
    const count = await controller.shuffle();
    await interaction.editReply(`Shuffled **${count}** upcoming tracks.`);
  },
};

export const nowPlayingCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('nowplaying')
    .setDescription('Show the currently playing track and playback controls'),
  async execute(interaction, ctx) {
    const { guildId } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    if (!controller) {
      await interaction.reply({
        content: 'Nothing is currently playing.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const snapshot = controller.getSnapshot();
    await interaction.reply({
      embeds: [buildNowPlayingEmbed(snapshot)],
      components: buildNowPlayingButtons(snapshot, !snapshot.currentTrack),
    });
  },
};

export const controlCommands: SlashCommandDefinition[] = [
  pauseCommand,
  resumeCommand,
  skipCommand,
  stopCommand,
  seekCommand,
  volumeCommand,
  loopCommand,
  shuffleCommand,
  nowPlayingCommand,
];
