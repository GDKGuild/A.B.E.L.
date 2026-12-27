import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import pkg from '../../../package.json' with { type: 'json' };
import { getLocalTrackCount } from '../../db/store.js';
import type { SlashCommandDefinition } from '../context.js';

export const DEFAULT_BOT_INVITE_PERMISSIONS = '274881137664';
export const BOT_GITHUB_URL = 'https://github.com/GDKGuild/A.B.E.L.';

const PREFERRED_DISPLAY_PREFIXES = ['m!p', '!play', '!abel'];
const NEXT_PREFIX_PATTERN = /(?:pnext|pn)$/i;

export function buildBotInviteUrl(clientId: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    permissions: DEFAULT_BOT_INVITE_PERMISSIONS,
    integration_type: '0',
    scope: 'bot applications.commands',
  });
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

export interface AboutEmbedInput {
  avatarUrl: string | null;
  localTrackCount: number;
  messageShortcutsEnabled: boolean;
  messagePrefixes: string[];
  version?: string;
}

function selectDisplayPrefixes(prefixes: string[]): string[] {
  const preferred = PREFERRED_DISPLAY_PREFIXES.filter((candidate) => prefixes.includes(candidate));
  if (preferred.length > 0) {
    return preferred;
  }

  const primary = prefixes.filter((prefix) => !NEXT_PREFIX_PATTERN.test(prefix));
  const pool = primary.length > 0 ? primary : prefixes;
  return pool.slice(0, 3);
}

function formatLocalTrackCount(count: number): string {
  if (count <= 0) {
    return 'No local tracks indexed yet';
  }
  const formatted = count.toLocaleString('en-US');
  return `\`${formatted}\` indexed ${count === 1 ? 'track' : 'tracks'}`;
}

export function buildAboutEmbed(input: AboutEmbedInput): EmbedBuilder {
  const version = input.version ?? pkg.version;
  const queueLines = [
    '• `/play` — Local autocomplete, search queries, or YouTube/Spotify links',
    '• `/random` — Queue random tracks from any or a specific source',
    '• **App Menu** — Right-click a message → **Apps → Play in A.B.E.L.**',
  ];

  if (input.messageShortcutsEnabled) {
    const samplePrefixes = selectDisplayPrefixes(input.messagePrefixes);
    const prefixPart =
      samplePrefixes.length > 0
        ? `Prefix (${samplePrefixes.map((p) => `\`${p}\``).join(', ')}), `
        : '';
    queueLines.push(`• **Shortcuts** — ${prefixPart}\`@mention\`, or reply with \`@mention\``);
  }

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('A.B.E.L. — Audio Broadcast & Entertainment Library')
    .setDescription(
      'Self-hosted Discord music bot streaming from your local library, YouTube, and Spotify in one unified queue.',
    )
    .addFields(
      {
        name: 'Sources',
        value: [
          `• **Local Library** — ${formatLocalTrackCount(input.localTrackCount)}`,
          '• **YouTube** — Direct links, playlists, and search',
          '• **Spotify** — Track, album, and playlist links (local-first with YouTube fallback)',
        ].join('\n'),
      },
      {
        name: 'How to Queue',
        value: queueLines.join('\n'),
      },
      {
        name: 'Playback & Queue',
        value:
          '`/nowplaying`, `/queue`, `/pause`, `/resume`, `/skip`, `/loop`, `/shuffle`, `/volume`, `/playlist`',
      },
    )
    .setFooter({ text: `A.B.E.L. v${version}` });

  if (input.avatarUrl) {
    embed.setThumbnail(input.avatarUrl);
  }

  return embed;
}

export function buildAboutComponents(
  inviteUrl: string,
  githubUrl: string = BOT_GITHUB_URL,
): ActionRowBuilder<ButtonBuilder>[] {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setLabel('Invite A.B.E.L.').setStyle(ButtonStyle.Link).setURL(inviteUrl),
    new ButtonBuilder().setLabel('GitHub').setStyle(ButtonStyle.Link).setURL(githubUrl),
  );
  return [row];
}

export const aboutCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('about')
    .setDescription('Show information about A.B.E.L., its sources, and how to queue music'),

  async execute(interaction, ctx) {
    const localTrackCount = getLocalTrackCount(ctx.sqlite);
    const avatarUrl = interaction.client.user?.displayAvatarURL({ size: 256 }) ?? null;

    const embed = buildAboutEmbed({
      avatarUrl,
      localTrackCount,
      messageShortcutsEnabled: ctx.config.enableMessageShortcuts,
      messagePrefixes: ctx.config.messagePrefixes,
    });

    await interaction.reply({
      embeds: [embed],
      components: buildAboutComponents(buildBotInviteUrl(ctx.config.discordClientId)),
      flags: MessageFlags.Ephemeral,
    });
  },
};
