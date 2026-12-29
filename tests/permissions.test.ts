import { PermissionsBitField, type GuildMember, type VoiceBasedChannel } from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { GuildSettingsRow, PermissionMode } from '../src/db/schema.js';
import { DEFAULT_GUILD_SETTINGS } from '../src/db/store.js';
import { hasDjAccess, isSoleHumanListener, requireDjAccess } from '../src/discord/permissions.js';
import { AuthorizationError } from '../src/errors.js';

function makeSettings(overrides: Partial<GuildSettingsRow> = {}): GuildSettingsRow {
  return {
    guildId: '111111111111111111',
    ...DEFAULT_GUILD_SETTINGS,
    updatedAt: 0,
    ...overrides,
  };
}

function makeMember(options: {
  id: string;
  admin?: boolean;
  roleIds?: string[];
  voiceChannelId?: string | null;
}): GuildMember {
  const perms = options.admin
    ? new PermissionsBitField(PermissionsBitField.Flags.ManageGuild)
    : new PermissionsBitField(0n);
  const roleSet = new Set(options.roleIds ?? []);
  return {
    id: options.id,
    permissions: perms,
    roles: {
      cache: {
        has: (roleId: string) => roleSet.has(roleId),
      },
    },
    voice: {
      channelId: options.voiceChannelId ?? null,
    },
  } as unknown as GuildMember;
}

function makeVoiceChannel(options: {
  channelId: string;
  botId: string;
  voiceStates: Array<{
    id: string;
    channelId: string | null;
    isBot?: boolean;
    uncachedMember?: boolean;
  }>;
}): VoiceBasedChannel {
  const cache = new Map(
    options.voiceStates.map((vs) => [
      vs.id,
      {
        id: vs.id,
        channelId: vs.channelId,
        member: vs.uncachedMember ? null : { user: { bot: Boolean(vs.isBot) } },
      },
    ]),
  );

  return {
    id: options.channelId,
    guild: {
      members: {
        me: { id: options.botId },
      },
      voiceStates: {
        cache,
      },
    },
  } as unknown as VoiceBasedChannel;
}

describe('3-mode permissions, requester ownership, and voice-state sole-listener check', () => {
  const botId = '900000000000000001';
  const vcId = '222222222222222222';
  const aliceId = '100000000000000001';
  const bobId = '200000000000000002';

  const sharedVc = makeVoiceChannel({
    channelId: vcId,
    botId,
    voiceStates: [
      { id: botId, channelId: vcId, isBot: true },
      { id: aliceId, channelId: vcId },
      { id: bobId, channelId: vcId },
    ],
  });

  const alice = makeMember({ id: aliceId, voiceChannelId: vcId });
  const bob = makeMember({ id: bobId, voiceChannelId: vcId });
  const admin = makeMember({ id: '300000000000000003', admin: true, voiceChannelId: vcId });
  const dj = makeMember({ id: '400000000000000004', roleIds: ['dj-role'], voiceChannelId: vcId });

  it('open mode allows regular VC members when no DJ role is configured, but keeps hostRestricted and DJ-role guilds gated', () => {
    const openNoRole = makeSettings({ permissionMode: 'open', djRoleId: null });
    expect(hasDjAccess(alice, openNoRole, { channel: sharedVc })).toBe(true);
    // /library scan stays restricted even in open mode.
    expect(hasDjAccess(alice, openNoRole, { hostRestricted: true })).toBe(false);
    expect(hasDjAccess(admin, openNoRole, { hostRestricted: true })).toBe(true);

    // Once a DJ role is explicitly configured, open mode respects it while still honoring track ownership.
    const openWithRole = makeSettings({ permissionMode: 'open', djRoleId: 'dj-role' });
    expect(hasDjAccess(alice, openWithRole, { channel: sharedVc })).toBe(false);
    expect(hasDjAccess(alice, openWithRole, { channel: sharedVc, ownsTarget: true })).toBe(true);
    expect(hasDjAccess(dj, openWithRole, { channel: sharedVc })).toBe(true);
  });

  it('strict mode blocks regular members in a shared VC unless they own the target tracks or are DJ/Admin', () => {
    const strict = makeSettings({ permissionMode: 'strict', djRoleId: null });
    expect(hasDjAccess(bob, strict, { channel: sharedVc, ownsTarget: false })).toBe(false);
    expect(hasDjAccess(alice, strict, { channel: sharedVc, ownsTarget: true })).toBe(true);
    expect(hasDjAccess(admin, strict, { channel: sharedVc })).toBe(true);

    expect(() =>
      requireDjAccess(bob, strict, 'stop playback for everyone', { channel: sharedVc }),
    ).toThrow(AuthorizationError);
  });

  it('session_dj mode grants DJ access to the playback starter even in a shared VC', () => {
    const sessionDj: PermissionMode = 'session_dj';
    const settings = makeSettings({ permissionMode: sessionDj, djRoleId: null });

    expect(hasDjAccess(alice, settings, { channel: sharedVc, sessionDjUserId: aliceId })).toBe(
      true,
    );
    expect(hasDjAccess(bob, settings, { channel: sharedVc, sessionDjUserId: aliceId })).toBe(false);
    // Bob can still manage tracks he personally requested.
    expect(
      hasDjAccess(bob, settings, {
        channel: sharedVc,
        sessionDjUserId: aliceId,
        ownsTarget: true,
      }),
    ).toBe(true);
  });

  it('detects sole listener reliably from voiceStates.cache after leave/rejoin without GuildMembers cache', () => {
    // Even if member cache is missing (uncachedMember: true) on a quick leave/rejoin,
    // voiceStates.cache accurately recognizes Alice as the sole human listener.
    const soloVcAfterRejoin = makeVoiceChannel({
      channelId: vcId,
      botId,
      voiceStates: [
        { id: botId, channelId: vcId, isBot: true, uncachedMember: true },
        { id: aliceId, channelId: vcId, uncachedMember: true },
        { id: bobId, channelId: 'other-vc' },
      ],
    });

    expect(isSoleHumanListener(alice, soloVcAfterRejoin)).toBe(true);
    expect(
      hasDjAccess(alice, makeSettings({ permissionMode: 'strict' }), {
        channel: soloVcAfterRejoin,
      }),
    ).toBe(true);
    expect(isSoleHumanListener(alice, sharedVc)).toBe(false);
  });
});
