import { ButtonStyle } from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  BOT_GITHUB_URL,
  DEFAULT_BOT_INVITE_PERMISSIONS,
  buildAboutComponents,
  buildAboutEmbed,
  buildBotInviteUrl,
} from '../src/discord/commands/about.js';
import { DEFAULT_MESSAGE_PREFIXES } from '../src/discord/messageShortcuts.js';

describe('buildAboutEmbed', () => {
  it('renders acronym, local track count, default shortcuts, avatar, and version without repo link', () => {
    const embed = buildAboutEmbed({
      avatarUrl: 'https://cdn.discordapp.com/avatars/123/abc.png',
      localTrackCount: 1240,
      messageShortcutsEnabled: true,
      messagePrefixes: [...DEFAULT_MESSAGE_PREFIXES],
      version: '1.0.0',
    }).toJSON();

    expect(embed.title).toBe('A.B.E.L. — Audio Broadcast & Entertainment Library');
    expect(embed.thumbnail?.url).toBe('https://cdn.discordapp.com/avatars/123/abc.png');
    expect(embed.footer?.text).toBe('A.B.E.L. v1.0.0');

    const serialized = JSON.stringify(embed);
    expect(serialized).not.toContain('github.com');

    const sourcesField = embed.fields?.find((field) => field.name === 'Sources');
    expect(sourcesField?.value).toContain('`1,240` indexed tracks');

    const queueField = embed.fields?.find((field) => field.name === 'How to Queue');
    expect(queueField?.value).toContain('`/play`');
    expect(queueField?.value).toContain('`/random`');
    expect(queueField?.value).toContain('`m!p`, `!play`, `!abel`');
  });

  it('handles zero/singular local tracks, disabled shortcuts, and custom prefixes', () => {
    const emptyEmbed = buildAboutEmbed({
      avatarUrl: null,
      localTrackCount: 0,
      messageShortcutsEnabled: false,
      messagePrefixes: [],
      version: '1.0.0',
    }).toJSON();

    expect(emptyEmbed.thumbnail).toBeUndefined();
    expect(emptyEmbed.fields?.find((f) => f.name === 'Sources')?.value).toContain(
      'No local tracks indexed yet',
    );
    expect(emptyEmbed.fields?.find((f) => f.name === 'How to Queue')?.value).not.toContain(
      'Shortcuts',
    );

    const customEmbed = buildAboutEmbed({
      avatarUrl: null,
      localTrackCount: 1,
      messageShortcutsEnabled: true,
      messagePrefixes: ['?play', '?pnext', '?music'],
      version: '1.0.0',
    }).toJSON();

    expect(customEmbed.fields?.find((f) => f.name === 'Sources')?.value).toContain(
      '`1` indexed track',
    );
    const queueValue = customEmbed.fields?.find((f) => f.name === 'How to Queue')?.value ?? '';
    expect(queueValue).toContain('`?play`, `?music`');
    expect(queueValue).not.toContain('?pnext');
  });

  it('builds dynamic Invite and GitHub link buttons from the configured Discord client ID', () => {
    const inviteUrl = buildBotInviteUrl('123456789012345678');
    expect(inviteUrl).toBe(
      `https://discord.com/oauth2/authorize?client_id=123456789012345678&permissions=${DEFAULT_BOT_INVITE_PERMISSIONS}&integration_type=0&scope=bot+applications.commands`,
    );

    const rows = buildAboutComponents(inviteUrl);
    expect(rows).toHaveLength(1);
    const buttons = rows[0]?.toJSON().components ?? [];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toMatchObject({
      style: ButtonStyle.Link,
      label: 'Invite A.B.E.L.',
      url: inviteUrl,
    });
    expect(buttons[1]).toMatchObject({
      style: ButtonStyle.Link,
      label: 'GitHub',
      url: BOT_GITHUB_URL,
    });
  });
});
