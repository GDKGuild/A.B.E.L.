import {
  GuildMember,
  PermissionsBitField,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type VoiceBasedChannel,
} from 'discord.js';
import type { GuildAudioController } from '../audio/controller.js';
import type { GuildSettingsRow, PermissionMode } from '../db/schema.js';
import { AuthorizationError } from '../errors.js';

export type GuildInteraction = ChatInputCommandInteraction | ButtonInteraction;

export interface DjAccessContext {
  channel?: VoiceBasedChannel | null;
  sessionDjUserId?: string | null;
  /** True when the action affects only tracks owned by this member. */
  ownsTarget?: boolean;
  /** True for host-level operations (like /library scan) that stay restricted even in 'open' mode. */
  hostRestricted?: boolean;
}

export function formatPermissionModeLabel(mode: PermissionMode): string {
  switch (mode) {
    case 'open':
      return 'Open (everyone in VC when no DJ role)';
    case 'strict':
      return 'Strict (DJ / Admin / sole listener / own tracks)';
    case 'session_dj':
      return 'Session DJ (session starter / DJ / Admin / own tracks)';
  }
}

export function requireGuildContext(interaction: GuildInteraction): {
  guildId: string;
  member: GuildMember;
} {
  if (!interaction.guildId || !interaction.guild) {
    throw new AuthorizationError('A.B.E.L. commands can only be used inside a server.');
  }
  if (!(interaction.member instanceof GuildMember)) {
    throw new AuthorizationError('Could not resolve your server membership.');
  }
  return { guildId: interaction.guildId, member: interaction.member };
}

export function requireUserVoiceChannel(interaction: GuildInteraction): VoiceBasedChannel {
  const { member } = requireGuildContext(interaction);
  const channel = member.voice.channel;
  if (!channel) {
    throw new AuthorizationError('Join a voice channel first.');
  }

  const me = interaction.guild?.members.me;
  if (me) {
    const perms = channel.permissionsFor(me);
    if (!perms?.has(PermissionsBitField.Flags.Connect)) {
      throw new AuthorizationError(`I do not have permission to connect to **${channel.name}**.`);
    }
    if (!perms.has(PermissionsBitField.Flags.Speak)) {
      throw new AuthorizationError(`I do not have permission to speak in **${channel.name}**.`);
    }
  }

  return channel;
}

export function requireSameVoiceChannel(
  interaction: GuildInteraction,
  controller: GuildAudioController | undefined,
): VoiceBasedChannel {
  const userChannel = requireUserVoiceChannel(interaction);
  const botChannelId = controller?.getVoiceChannelId();
  if (botChannelId && botChannelId !== userChannel.id) {
    throw new AuthorizationError('You must be in the same voice channel as A.B.E.L.');
  }
  return userChannel;
}

export function isAdmin(member: GuildMember): boolean {
  return (
    member.permissions.has(PermissionsBitField.Flags.Administrator) ||
    member.permissions.has(PermissionsBitField.Flags.ManageGuild)
  );
}

export function hasExplicitDjRole(member: GuildMember, settings: GuildSettingsRow): boolean {
  return Boolean(settings.djRoleId && member.roles.cache.has(settings.djRoleId));
}

/**
 * Counts human listeners in the voice channel other than `member` using `guild.voiceStates.cache`
 * directly so quick leave/rejoin cycles stay accurate without the privileged GuildMembers intent.
 */
export function isSoleHumanListener(member: GuildMember, channel: VoiceBasedChannel): boolean {
  if (member.voice.channelId !== channel.id) {
    return false;
  }

  const botId = channel.guild.members.me?.id;
  for (const state of channel.guild.voiceStates.cache.values()) {
    if (state.channelId !== channel.id) continue;
    if (state.id === member.id) continue;
    if (botId && state.id === botId) continue;
    if (state.member?.user.bot) continue;
    return false;
  }

  return true;
}

export function hasDjAccess(
  member: GuildMember,
  settings: GuildSettingsRow,
  ctx: DjAccessContext = {},
): boolean {
  if (isAdmin(member)) return true;
  if (hasExplicitDjRole(member, settings)) return true;

  if (ctx.hostRestricted) {
    return false;
  }

  if (settings.permissionMode === 'open' && !settings.djRoleId) {
    return true;
  }

  if (settings.permissionMode === 'session_dj' && ctx.sessionDjUserId === member.id) {
    return true;
  }

  if (ctx.ownsTarget) {
    return true;
  }

  if (ctx.channel && isSoleHumanListener(member, ctx.channel)) {
    return true;
  }

  return false;
}

export function requireDjAccess(
  member: GuildMember,
  settings: GuildSettingsRow,
  actionDescription: string,
  ctx: DjAccessContext = {},
): void {
  if (!hasDjAccess(member, settings, ctx)) {
    const allowedRoles = ctx.hostRestricted
      ? 'a DJ or server admin'
      : settings.permissionMode === 'session_dj'
        ? 'the Session DJ, a DJ role holder, server admin, or track requester'
        : 'a DJ, server admin, sole listener, or track requester';
    throw new AuthorizationError(`Only ${allowedRoles} can ${actionDescription}.`);
  }
}

export function requireAdminAccess(member: GuildMember): void {
  if (!isAdmin(member)) {
    throw new AuthorizationError('You need the **Manage Server** permission to do that.');
  }
}

export class CooldownLimiter {
  private readonly timestamps = new Map<string, number>();

  public checkAndRecord(scope: string, userId: string, cooldownMs: number): void {
    const key = `${scope}:${userId}`;
    const now = Date.now();
    const prev = this.timestamps.get(key);
    if (prev !== undefined && now - prev < cooldownMs) {
      const remainingSec = Math.ceil((cooldownMs - (now - prev)) / 1000);
      throw new AuthorizationError(
        `Please wait ${remainingSec}s before using \`/${scope}\` again.`,
      );
    }
    this.timestamps.set(key, now);

    // Prevent unbounded growth across long uptimes
    if (this.timestamps.size > 2_000) {
      for (const [entryKey, ts] of this.timestamps.entries()) {
        if (now - ts > 120_000) {
          this.timestamps.delete(entryKey);
        }
      }
    }
  }
}
