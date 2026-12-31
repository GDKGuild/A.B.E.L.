import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type ButtonInteraction,
  type Client,
  type TextBasedChannel,
} from 'discord.js';
import type { Logger } from 'pino';
import type { ControllerSnapshot, LoopMode } from '../audio/controller.js';
import { getGuildSettings } from '../db/store.js';
import { formatSourceBadge } from '../resolvers/types.js';
import type { CommandContext } from './context.js';
import { buildProgressBar, formatDuration, truncate } from './format.js';
import {
  hasDjAccess,
  requireDjAccess,
  requireGuildContext,
  requireSameVoiceChannel,
} from './permissions.js';

const ACCENT_COLOR = 0x5865f2;
const IDLE_COLOR = 0x4e5058;
const DEFAULT_LIVE_PROGRESS_INTERVAL_MS = 1_000;
const VOLUME_STEP = 10;

export const NP_BUTTON_PREFIX = 'np:';

type NpAction = 'prev' | 'toggle' | 'skip' | 'loop' | 'stop' | 'vol_down' | 'vol_up' | 'mute';

const VALID_NP_ACTIONS = new Set<string>([
  'prev',
  'toggle',
  'skip',
  'loop',
  'stop',
  'vol_down',
  'vol_up',
  'mute',
]);

function formatLoopLabel(mode: LoopMode): string {
  if (mode === 'track') return 'Track';
  if (mode === 'queue') return 'Queue';
  return 'Off';
}

export function buildNowPlayingEmbed(snapshot: ControllerSnapshot): EmbedBuilder {
  const track = snapshot.currentTrack;
  if (!track) {
    return new EmbedBuilder()
      .setColor(IDLE_COLOR)
      .setTitle('A.B.E.L. — Idle')
      .setDescription('Queue is empty. Use `/play` to queue a local, YouTube, or Spotify track.');
  }

  const progressLine = track.isLive
    ? '`[LIVE]`'
    : `\`[${formatDuration(snapshot.positionMs)} / ${formatDuration(track.durationMs)}]\` \`${buildProgressBar(snapshot.positionMs, track.durationMs)}\``;

  const artistAlbum = track.album ? `${track.artist} • ${track.album}` : track.artist;
  const sourceBadge = formatSourceBadge(track);
  const statusTag = snapshot.isPaused ? 'Paused' : 'Playing';
  const volumeTag = snapshot.isMuted ? `Muted (${snapshot.volume}%)` : `${snapshot.volume}%`;

  const embed = new EmbedBuilder()
    .setColor(ACCENT_COLOR)
    .setTitle(truncate(track.title, 250))
    .setDescription(
      [
        truncate(artistAlbum, 200),
        progressLine,
        `${statusTag} · \`${sourceBadge}\` · Vol \`${volumeTag}\` · Loop \`${formatLoopLabel(snapshot.loopMode)}\` · Queue \`${snapshot.queue.length}\``,
        `Requested by <@${track.requestedBy}>`,
      ].join('\n'),
    );

  if (track.displayUrl) {
    embed.setURL(track.displayUrl);
  }

  return embed;
}

export function buildNowPlayingButtons(
  snapshot: ControllerSnapshot,
  disabled = false,
): ActionRowBuilder<ButtonBuilder>[] {
  const noTrack = !snapshot.currentTrack || disabled;
  const guildId = snapshot.guildId;
  const loopEmoji = snapshot.loopMode === 'track' ? '🔂' : '🔁';

  const playbackRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${NP_BUTTON_PREFIX}${guildId}:prev`)
      .setEmoji('⏮️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(noTrack),
    new ButtonBuilder()
      .setCustomId(`${NP_BUTTON_PREFIX}${guildId}:toggle`)
      .setEmoji(snapshot.isPaused ? '▶️' : '⏸️')
      .setStyle(snapshot.isPaused ? ButtonStyle.Success : ButtonStyle.Primary)
      .setDisabled(noTrack),
    new ButtonBuilder()
      .setCustomId(`${NP_BUTTON_PREFIX}${guildId}:skip`)
      .setEmoji('⏭️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(noTrack),
    new ButtonBuilder()
      .setCustomId(`${NP_BUTTON_PREFIX}${guildId}:loop`)
      .setEmoji(loopEmoji)
      .setStyle(snapshot.loopMode === 'off' ? ButtonStyle.Secondary : ButtonStyle.Primary)
      .setDisabled(noTrack),
    new ButtonBuilder()
      .setCustomId(`${NP_BUTTON_PREFIX}${guildId}:stop`)
      .setEmoji('⏹️')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(noTrack),
  );

  const volumeRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${NP_BUTTON_PREFIX}${guildId}:vol_down`)
      .setEmoji('🔉')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(noTrack || (!snapshot.isMuted && snapshot.volume <= 1)),
    new ButtonBuilder()
      .setCustomId(`${NP_BUTTON_PREFIX}${guildId}:vol_up`)
      .setEmoji('🔊')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(noTrack || (!snapshot.isMuted && snapshot.volume >= 150)),
    new ButtonBuilder()
      .setCustomId(`${NP_BUTTON_PREFIX}${guildId}:mute`)
      .setEmoji('🔇')
      .setStyle(snapshot.isMuted ? ButtonStyle.Danger : ButtonStyle.Secondary)
      .setDisabled(noTrack),
  );

  return [playbackRow, volumeRow];
}

interface ActiveMessageRef {
  channelId: string;
  messageId: string;
}

export type SnapshotProvider = (guildId: string) => ControllerSnapshot | null;

export interface NowPlayingManagerOptions {
  liveProgressIntervalMs?: number;
  getSnapshot?: SnapshotProvider;
}

function isMessageGoneError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return code === 10008 || code === 10003;
  }
  return false;
}

export class NowPlayingManager {
  private readonly activeMessages = new Map<string, ActiveMessageRef>();
  private readonly consumedNavMessages = new Set<string>();
  private readonly progressTimers = new Map<string, NodeJS.Timeout>();
  private readonly ticksInFlight = new Set<string>();
  private readonly lastEditAt = new Map<string, number>();
  private readonly liveProgressIntervalMs: number;
  private getSnapshot: SnapshotProvider | null;

  public constructor(
    private readonly logger: Logger,
    options: NowPlayingManagerOptions = {},
  ) {
    this.liveProgressIntervalMs =
      options.liveProgressIntervalMs ?? DEFAULT_LIVE_PROGRESS_INTERVAL_MS;
    this.getSnapshot = options.getSnapshot ?? null;
  }

  public setSnapshotProvider(provider: SnapshotProvider): void {
    this.getSnapshot = provider;
  }

  private markNavMessageConsumed(messageId: string): void {
    this.consumedNavMessages.add(messageId);
    if (this.consumedNavMessages.size > 500) {
      const oldest = this.consumedNavMessages.values().next().value;
      if (oldest) this.consumedNavMessages.delete(oldest);
    }
  }

  private async fetchSendableChannel(
    client: Client,
    channelId: string,
  ): Promise<TextBasedChannel | null> {
    try {
      const channel = await client.channels.fetch(channelId);
      if (channel && channel.isTextBased() && 'send' in channel) {
        return channel;
      }
      return null;
    } catch (error: unknown) {
      this.logger.debug({ channelId, err: error }, 'Could not fetch text channel for Now Playing');
      return null;
    }
  }

  private stopProgressTicker(guildId: string): void {
    const timer = this.progressTimers.get(guildId);
    if (timer) {
      clearInterval(timer);
      this.progressTimers.delete(guildId);
    }
    this.ticksInFlight.delete(guildId);
  }

  private syncProgressTicker(client: Client, guildId: string, snapshot: ControllerSnapshot): void {
    const shouldTick =
      this.liveProgressIntervalMs > 0 &&
      this.getSnapshot !== null &&
      this.activeMessages.has(guildId) &&
      snapshot.state === 'PLAYING' &&
      Boolean(snapshot.currentTrack) &&
      !snapshot.currentTrack?.isLive;

    if (!shouldTick) {
      this.stopProgressTicker(guildId);
      return;
    }

    if (this.progressTimers.has(guildId)) {
      return;
    }

    const timer = setInterval(() => {
      void this.runProgressTick(client, guildId);
    }, this.liveProgressIntervalMs);
    timer.unref();
    this.progressTimers.set(guildId, timer);
  }

  private async runProgressTick(client: Client, guildId: string): Promise<void> {
    if (this.ticksInFlight.has(guildId)) return;
    const existing = this.activeMessages.get(guildId);
    if (!existing || !this.getSnapshot) {
      this.stopProgressTicker(guildId);
      return;
    }

    const minSpacingMs = Math.min(700, Math.floor(this.liveProgressIntervalMs * 0.7));
    const lastEdit = this.lastEditAt.get(guildId) ?? 0;
    if (Date.now() - lastEdit < minSpacingMs) {
      return;
    }

    const liveSnapshot = this.getSnapshot(guildId);
    if (
      !liveSnapshot ||
      !liveSnapshot.currentTrack ||
      liveSnapshot.state !== 'PLAYING' ||
      liveSnapshot.currentTrack.isLive
    ) {
      this.stopProgressTicker(guildId);
      return;
    }

    this.ticksInFlight.add(guildId);
    try {
      const channel = await this.fetchSendableChannel(client, existing.channelId);
      if (!channel) {
        this.stopProgressTicker(guildId);
        return;
      }
      const msg = await channel.messages.fetch(existing.messageId);
      // Only update the embed on timer ticks so button hover/click states stay uninterrupted.
      await msg.edit({ embeds: [buildNowPlayingEmbed(liveSnapshot)] });
      this.lastEditAt.set(guildId, Date.now());
    } catch (error: unknown) {
      if (isMessageGoneError(error)) {
        this.activeMessages.delete(guildId);
        this.stopProgressTicker(guildId);
        return;
      }
      this.logger.debug({ guildId, err: error }, 'Live Now Playing progress update skipped');
    } finally {
      this.ticksInFlight.delete(guildId);
    }
  }

  public async disableActiveMessage(client: Client, guildId: string): Promise<void> {
    this.stopProgressTicker(guildId);
    const existing = this.activeMessages.get(guildId);
    if (!existing) return;
    this.activeMessages.delete(guildId);

    const channel = await this.fetchSendableChannel(client, existing.channelId);
    if (!channel) return;
    try {
      const msg = await channel.messages.fetch(existing.messageId);
      const disabledRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${NP_BUTTON_PREFIX}${guildId}:ended`)
          .setEmoji('⏹️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true),
      );
      await msg.edit({ components: [disabledRow] });
      this.lastEditAt.set(guildId, Date.now());
    } catch (error: unknown) {
      this.logger.debug(
        { guildId, err: error },
        'Previous Now Playing message could not be edited',
      );
    }
  }

  public async publish(
    client: Client,
    guildId: string,
    textChannelId: string | null,
    snapshot: ControllerSnapshot,
  ): Promise<void> {
    if (!textChannelId) return;
    await this.disableActiveMessage(client, guildId);

    const channel = await this.fetchSendableChannel(client, textChannelId);
    if (!channel || !('send' in channel)) return;

    try {
      const sent = await channel.send({
        embeds: [buildNowPlayingEmbed(snapshot)],
        components: buildNowPlayingButtons(snapshot),
      });
      this.activeMessages.set(guildId, {
        channelId: textChannelId,
        messageId: sent.id,
      });
      this.lastEditAt.set(guildId, Date.now());
      this.syncProgressTicker(client, guildId, snapshot);
    } catch (error: unknown) {
      this.logger.warn(
        { guildId, textChannelId, err: error },
        'Failed to send Now Playing message',
      );
    }
  }

  public async refresh(
    client: Client,
    guildId: string,
    snapshot: ControllerSnapshot,
  ): Promise<void> {
    const existing = this.activeMessages.get(guildId);
    if (!existing) {
      this.stopProgressTicker(guildId);
      return;
    }

    const channel = await this.fetchSendableChannel(client, existing.channelId);
    if (!channel) {
      this.stopProgressTicker(guildId);
      return;
    }

    try {
      const msg = await channel.messages.fetch(existing.messageId);
      const isFinished = snapshot.state === 'IDLE' || snapshot.state === 'DISCONNECTED';
      await msg.edit({
        embeds: [buildNowPlayingEmbed(snapshot)],
        components: buildNowPlayingButtons(snapshot, isFinished),
      });
      this.lastEditAt.set(guildId, Date.now());
      if (isFinished) {
        this.activeMessages.delete(guildId);
        this.stopProgressTicker(guildId);
      } else {
        this.syncProgressTicker(client, guildId, snapshot);
      }
    } catch (error: unknown) {
      if (isMessageGoneError(error)) {
        this.activeMessages.delete(guildId);
        this.stopProgressTicker(guildId);
        return;
      }
      this.logger.debug({ guildId, err: error }, 'Failed to refresh Now Playing message');
    }
  }

  public async sendNotice(
    client: Client,
    textChannelId: string | null,
    content: string,
    autoDeleteMs = 20_000,
  ): Promise<void> {
    if (!textChannelId) return;
    const channel = await this.fetchSendableChannel(client, textChannelId);
    if (!channel || !('send' in channel)) return;
    try {
      const sent = await channel.send({ content: truncate(content, 1900) });
      if (autoDeleteMs > 0) {
        const timer = setTimeout(() => {
          void sent.delete().catch((deleteErr: unknown) => {
            this.logger.debug(
              { err: deleteErr },
              'Could not auto-delete temporary playback notice',
            );
          });
        }, autoDeleteMs);
        timer.unref();
      }
    } catch (error: unknown) {
      this.logger.debug({ textChannelId, err: error }, 'Failed to send guild playback notice');
    }
  }

  public shutdown(): void {
    for (const guildId of [...this.progressTimers.keys()]) {
      this.stopProgressTicker(guildId);
    }
    this.activeMessages.clear();
    this.lastEditAt.clear();
  }

  public async handleButton(interaction: ButtonInteraction, ctx: CommandContext): Promise<void> {
    const parts = interaction.customId.slice(NP_BUTTON_PREFIX.length).split(':');
    const targetGuildId = parts[0];
    const rawAction = parts[1];

    const { guildId, member } = requireGuildContext(interaction);
    if (
      !targetGuildId ||
      targetGuildId !== guildId ||
      !rawAction ||
      !VALID_NP_ACTIONS.has(rawAction)
    ) {
      await interaction.reply({
        content: 'This playback control is no longer valid.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const action = rawAction as NpAction;
    const controller = ctx.audio.get(guildId);
    const currentSnap = controller?.getSnapshot();
    if (!controller || !currentSnap?.currentTrack) {
      await interaction.reply({
        content: 'Nothing is currently playing.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const vc = requireSameVoiceChannel(interaction, controller);
    const settings = getGuildSettings(ctx.db, guildId);
    let stopCancelsOwnTrackOnly = false;

    if (action === 'stop') {
      const requestedCurrent = currentSnap.currentTrack.requestedBy === member.id;
      const ownsEntireQueue =
        requestedCurrent && currentSnap.queue.every((track) => track.requestedBy === member.id);
      const canStopAll = hasDjAccess(member, settings, {
        channel: vc,
        sessionDjUserId: currentSnap.sessionDjUserId,
        ownsTarget: ownsEntireQueue,
      });

      if (!canStopAll) {
        if (requestedCurrent && currentSnap.queue.length > 0) {
          stopCancelsOwnTrackOnly = true;
        } else {
          requireDjAccess(member, settings, 'stop playback for everyone', {
            channel: vc,
            sessionDjUserId: currentSnap.sessionDjUserId,
            ownsTarget: ownsEntireQueue,
          });
        }
      }
    }

    // Keep current track playing and notify ephemerally when no previous or next track exists.
    if (action === 'prev') {
      if (currentSnap.previousCount === 0) {
        await interaction.reply({
          content: 'There is no previous song.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (this.consumedNavMessages.has(interaction.message.id)) {
        await interaction.reply({
          content: 'Track change is already in progress.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      this.markNavMessageConsumed(interaction.message.id);
    }

    if (action === 'skip') {
      if (currentSnap.queue.length === 0) {
        await interaction.reply({
          content: 'There is no next song in the queue.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (this.consumedNavMessages.has(interaction.message.id)) {
        await interaction.reply({
          content: 'Track change is already in progress.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      this.markNavMessageConsumed(interaction.message.id);
    }

    // Acknowledge immediately so slow stream extraction or mutex waits never hit Discord's 3s deadline.
    await interaction.deferUpdate();

    switch (action) {
      case 'prev': {
        const switched = await controller.previous();
        if (!switched) {
          this.consumedNavMessages.delete(interaction.message.id);
          await interaction.followUp({
            content: 'There is no previous song.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        break;
      }
      case 'toggle': {
        const snap = controller.getSnapshot();
        if (snap.isPaused) {
          await controller.resume();
        } else {
          await controller.pause();
        }
        break;
      }
      case 'skip': {
        const skipped = await controller.skip(1, { keepPlayingIfEmpty: true });
        if (skipped.skippedCount === 0) {
          this.consumedNavMessages.delete(interaction.message.id);
          await interaction.followUp({
            content: 'There is no next song in the queue.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        break;
      }
      case 'loop':
        await controller.cycleLoopMode();
        break;
      case 'stop':
        if (stopCancelsOwnTrackOnly) {
          await controller.skip(1, { discard: true });
          await interaction.followUp({
            content: 'Canceled your track (other users still have songs queued).',
            flags: MessageFlags.Ephemeral,
          });
        } else {
          await controller.stop();
        }
        break;
      case 'vol_down':
        await controller.adjustVolume(-VOLUME_STEP);
        break;
      case 'vol_up':
        await controller.adjustVolume(VOLUME_STEP);
        break;
      case 'mute':
        await controller.toggleMute();
        break;
    }

    const updated = controller.getSnapshot();
    const isEnded = updated.state === 'IDLE' || updated.state === 'DISCONNECTED';

    // When prev/skip (or requester-only stop) switches to another track, publish() posts the new Now Playing card and disables this one.
    if ((action === 'skip' || action === 'prev' || stopCancelsOwnTrackOnly) && !isEnded) {
      const disabledRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${NP_BUTTON_PREFIX}${guildId}:ended`)
          .setEmoji(action === 'prev' ? '⏮️' : '⏭️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true),
      );
      await interaction.editReply({ components: [disabledRow] });
      this.lastEditAt.set(guildId, Date.now());
      return;
    }

    await interaction.editReply({
      embeds: [buildNowPlayingEmbed(updated)],
      components: buildNowPlayingButtons(updated, isEnded),
    });
    this.lastEditAt.set(guildId, Date.now());
  }
}
