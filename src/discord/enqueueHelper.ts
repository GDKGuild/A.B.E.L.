import {
  PermissionsBitField,
  type Guild,
  type GuildMember,
  type VoiceBasedChannel,
} from 'discord.js';
import { getGuildSettings } from '../db/store.js';
import { AuthorizationError } from '../errors.js';
import { formatSourceBadge, type SourcePreference, type TrackRef } from '../resolvers/types.js';
import type { CommandContext } from './context.js';
import { formatDuration } from './format.js';
import { requireDjAccess } from './permissions.js';

export interface EnqueueRequest {
  guild: Guild;
  member: GuildMember;
  textChannelId: string;
  queries: string[];
  source: SourcePreference;
  playNext: boolean;
}

export interface EnqueueTracksRequest {
  guild: Guild;
  member: GuildMember;
  textChannelId: string;
  tracks: TrackRef[];
  playNext: boolean;
  playlistTitle?: string;
  notices?: string[];
}

export function resolveMemberVoiceChannel(
  guild: Guild,
  member: GuildMember,
  ctx: CommandContext,
): VoiceBasedChannel {
  const channel = member.voice.channel;
  if (!channel) {
    throw new AuthorizationError('Join a voice channel first.');
  }

  const me = guild.members.me;
  if (me) {
    const perms = channel.permissionsFor(me);
    if (!perms?.has(PermissionsBitField.Flags.Connect)) {
      throw new AuthorizationError(`I do not have permission to connect to **${channel.name}**.`);
    }
    if (!perms.has(PermissionsBitField.Flags.Speak)) {
      throw new AuthorizationError(`I do not have permission to speak in **${channel.name}**.`);
    }
  }

  const existingController = ctx.audio.get(guild.id);
  const botChannelId = existingController?.getVoiceChannelId();
  if (botChannelId && botChannelId !== channel.id) {
    throw new AuthorizationError('You must be in the same voice channel as A.B.E.L.');
  }

  return channel;
}

export function validateEnqueuePermissions(
  req: Omit<EnqueueRequest, 'queries'>,
  ctx: CommandContext,
): VoiceBasedChannel {
  const voiceChannel = resolveMemberVoiceChannel(req.guild, req.member, ctx);
  const settings = getGuildSettings(ctx.db, req.guild.id);
  ctx.cooldowns.checkAndRecord('play', req.member.id, 3_000);

  const existingController = ctx.audio.get(req.guild.id);
  if (req.playNext && existingController) {
    const snap = existingController.getSnapshot();
    if (snap.queue.length > 0) {
      const ownsAllQueued = snap.queue.every((track) => track.requestedBy === req.member.id);
      requireDjAccess(req.member, settings, 'insert tracks at the front of the queue', {
        channel: voiceChannel,
        sessionDjUserId: snap.sessionDjUserId,
        ownsTarget: ownsAllQueued,
      });
    }
  }

  return voiceChannel;
}

export async function executeEnqueue(
  req: EnqueueRequest,
  voiceChannel: VoiceBasedChannel,
  ctx: CommandContext,
): Promise<string> {
  const settings = getGuildSettings(ctx.db, req.guild.id);

  // Resolve all requested inputs before touching voice state so invalid links never leave bot idle in VC.
  const batches = [];
  for (const query of req.queries) {
    const batch = await ctx.router.resolveQuery(query, req.member.id, {
      source: req.source,
      preferLocal: settings.preferLocal,
    });
    batches.push(batch);
  }

  const allTracks = batches.flatMap((b) => b.tracks);
  const singlePlaylistTitle = batches.length === 1 ? batches[0]?.playlistTitle : undefined;
  const notices = batches.map((b) => b.notice).filter((n): n is string => Boolean(n));

  return executeEnqueueTracks(
    {
      guild: req.guild,
      member: req.member,
      textChannelId: req.textChannelId,
      tracks: allTracks,
      playNext: req.playNext,
      playlistTitle: singlePlaylistTitle,
      notices,
    },
    voiceChannel,
    ctx,
  );
}

export async function executeEnqueueTracks(
  req: EnqueueTracksRequest,
  voiceChannel: VoiceBasedChannel,
  ctx: CommandContext,
): Promise<string> {
  const settings = getGuildSettings(ctx.db, req.guild.id);
  const controller = ctx.audio.getOrCreate(req.guild.id);

  await controller.connect(
    {
      channelId: voiceChannel.id,
      guildId: req.guild.id,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    },
    req.textChannelId,
  );

  const enqueueResult = await controller.enqueue(req.tracks, {
    playNext: req.playNext,
    textChannelId: req.textChannelId,
  });

  const lines: string[] = [];

  if (req.tracks.length === 1) {
    const track = req.tracks[0]!;
    const badge = formatSourceBadge(track);
    const dur = track.isLive ? 'LIVE' : formatDuration(track.durationMs);
    const titleDisplay = track.displayUrl
      ? `[${track.title}](<${track.displayUrl}>)`
      : `**${track.title}**`;
    const actionVerb = enqueueResult.startFailed
      ? 'Could not play'
      : enqueueResult.startedNow
        ? 'Now playing'
        : req.playNext
          ? 'Queued next'
          : `Queued (#${controller.getSnapshot().queue.length})`;
    lines.push(`${actionVerb}: ${titleDisplay} — ${track.artist} \`[${dur}]\` \`${badge}\``);
  } else {
    const header = req.playlistTitle
      ? `Queued **${enqueueResult.added}** track(s) from **${req.playlistTitle}**.`
      : `Queued **${enqueueResult.added}** track(s).`;
    lines.push(header);
  }

  if (enqueueResult.dropped > 0) {
    lines.push(
      `Note: ${enqueueResult.dropped} track(s) were skipped because the queue hit the guild cap (${settings.maxQueueSize}).`,
    );
  }

  for (const notice of req.notices ?? []) {
    lines.push(notice);
  }

  return lines.join('\n');
}
