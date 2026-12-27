import {
  GuildMember,
  PermissionsBitField,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type VoiceBasedChannel,
} from 'discord.js';
import type { GuildAudioController } from '../audio/controller.js';
import type { GuildSettingsRow } from '../db/schema.js';
import { AuthorizationError } from '../errors.js';

export type GuildInteraction = ChatInputCommandInteraction | ButtonInteraction;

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

export function hasDjAccess(
  member: GuildMember,
  channel: VoiceBasedChannel | null,
  settings: GuildSettingsRow,
): boolean {
  if (isAdmin(member)) return true;
  if (settings.djRoleId && member.roles.cache.has(settings.djRoleId)) {
    return true;
  }
  if (channel) {
    const humanListeners = channel.members.filter((m) => !m.user.bot);
    if (humanListeners.size <= 1 && humanListeners.has(member.id)) {
      return true;
    }
  }
  return false;
}

export function requireDjAccess(
  member: GuildMember,
  channel: VoiceBasedChannel | null,
  settings: GuildSettingsRow,
  actionDescription: string,
): void {
  if (!hasDjAccess(member, channel, settings)) {
    throw new AuthorizationError(
      `Only a DJ, server admin, or sole listener can ${actionDescription}.`,
    );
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
