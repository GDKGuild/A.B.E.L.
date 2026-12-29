import { EmbedBuilder, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { searchLocalTracksFts } from '../../db/fts.js';
import { getGuildSettings, getLibraryStats, getLocalTrackById } from '../../db/store.js';
import type { SlashCommandDefinition } from '../context.js';
import { formatBytes, formatDuration, truncate } from '../format.js';
import { requireDjAccess, requireGuildContext } from '../permissions.js';

export const libraryCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('library')
    .setDescription('Search, inspect, and scan the local music database')
    .addSubcommand((sub) =>
      sub
        .setName('search')
        .setDescription('Search indexed local tracks')
        .addStringOption((opt) =>
          opt.setName('query').setDescription('Title, artist, album, or genre').setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('scan')
        .setDescription('Scan configured local music folders into the database')
        .addBooleanOption((opt) =>
          opt
            .setName('full')
            .setDescription('Re-read tags for all files (ignore unchanged fast-skip)'),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName('stats').setDescription('Show local music library statistics'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('info')
        .setDescription('Inspect indexed metadata for a local track ID')
        .addIntegerOption((opt) =>
          opt.setName('track_id').setDescription('Local track ID').setRequired(true).setMinValue(1),
        ),
    ),

  async execute(interaction, ctx) {
    const { guildId, member } = requireGuildContext(interaction);
    const subcommand = interaction.options.getSubcommand();

    if (subcommand === 'search') {
      const query = interaction.options.getString('query', true);
      const hits = searchLocalTracksFts(ctx.sqlite, query, 15);
      if (hits.length === 0) {
        await interaction.reply({
          content: `No local tracks found matching "${query}".`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const lines = hits.map(({ track }) => {
        const codec = track.codec ? ` \`${track.codec}\`` : '';
        return `\`#${track.id}\` **${truncate(track.title, 48)}** — ${truncate(track.artist, 32)} \`[${formatDuration(track.durationMs)}]\`${codec}`;
      });

      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(`Local Library Search: "${truncate(query, 80)}"`)
        .setDescription(lines.join('\n'))
        .setFooter({ text: 'Tip: Use /play autocomplete to pick local tracks directly.' });

      await interaction.reply({ embeds: [embed] });
      return;
    }

    if (subcommand === 'scan') {
      const settings = getGuildSettings(ctx.db, guildId);
      requireDjAccess(member, settings, 'trigger a library scan', { hostRestricted: true });
      ctx.cooldowns.checkAndRecord('library-scan', interaction.user.id, 60_000);

      const full = interaction.options.getBoolean('full') ?? false;
      await interaction.deferReply();

      const report = await ctx.scanner.scan({ full });
      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(
          full ? 'Local Library Full Scan Complete' : 'Local Library Incremental Scan Complete',
        )
        .setDescription(
          [
            `Added: \`${report.added}\` · Updated: \`${report.updated}\` · Removed: \`${report.removed}\``,
            `Skipped (unchanged): \`${report.skipped}\` · Parse Errors: \`${report.errors}\``,
            `Total Indexed: \`${report.totalTracks}\` · Elapsed: \`${(report.durationMs / 1000).toFixed(2)}s\``,
          ].join('\n'),
        );

      await interaction.editReply({ embeds: [embed] });
      return;
    }

    if (subcommand === 'stats') {
      const stats = getLibraryStats(ctx.sqlite);
      const codecSummary =
        stats.codecs.length > 0
          ? stats.codecs.map((c) => `\`${c.codec}\`: ${c.count}`).join(' · ')
          : 'None indexed';

      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('Local Music Library Stats')
        .setDescription(
          [
            `Tracks: \`${stats.totalTracks}\``,
            `Total Duration: \`${formatDuration(stats.totalDurationMs)}\``,
            `Disk Footprint: \`${formatBytes(stats.totalBytes)}\``,
            `Codecs: ${codecSummary}`,
            `Configured Roots: \`${ctx.scanner.getAllowedRoots().length}\``,
          ].join('\n'),
        );

      await interaction.reply({ embeds: [embed] });
      return;
    }

    if (subcommand === 'info') {
      const trackId = interaction.options.getInteger('track_id', true);
      const track = getLocalTrackById(ctx.db, trackId);
      if (!track) {
        await interaction.reply({
          content: `Local track \`#${trackId}\` was not found.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const details = [
        `Artist: **${track.artist}**`,
        `Album: ${track.album ?? '—'}${track.year ? ` (${track.year})` : ''}`,
        `Duration: \`${formatDuration(track.durationMs)}\` · Codec: \`${track.codec ?? 'Unknown'}\``,
        `Bitrate: \`${track.bitrate ? `${Math.round(track.bitrate / 1000)} kbps` : '—'}\` · Sample Rate: \`${track.sampleRate ? `${track.sampleRate} Hz` : '—'}\``,
        `ISRC: \`${track.isrc ?? '—'}\` · ReplayGain: \`${track.replaygainTrackDb !== null ? `${track.replaygainTrackDb.toFixed(2)} dB` : '—'}\``,
      ];

      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(`#${track.id} — ${truncate(track.title, 200)}`)
        .setDescription(details.join('\n'));

      await interaction.reply({ embeds: [embed] });
    }
  },
};
