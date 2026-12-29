import { EmbedBuilder, MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { PermissionMode } from '../../db/schema.js';
import { getGuildSettings, updateGuildSettings, type GuildSettingsPatch } from '../../db/store.js';
import type { SlashCommandDefinition } from '../context.js';
import {
  formatPermissionModeLabel,
  requireAdminAccess,
  requireGuildContext,
} from '../permissions.js';

export const settingsCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('settings')
    .setDescription('View or configure A.B.E.L. settings for this server')
    .addSubcommand((sub) => sub.setName('view').setDescription('Show current guild settings'))
    .addSubcommand((sub) =>
      sub
        .setName('set')
        .setDescription('Update guild settings (Manage Server required)')
        .addRoleOption((opt) => opt.setName('dj_role').setDescription('Role granted DJ controls'))
        .addBooleanOption((opt) =>
          opt.setName('clear_dj_role').setDescription('Remove the configured DJ role'),
        )
        .addStringOption((opt) =>
          opt
            .setName('permission_mode')
            .setDescription('Who can use DJ-level playback/queue controls')
            .addChoices(
              { name: 'Open (everyone in VC when no DJ role is set)', value: 'open' },
              { name: 'Strict (DJ / Admin / sole listener + own tracks)', value: 'strict' },
              {
                name: 'Session DJ (playback starter / DJ / Admin + own tracks)',
                value: 'session_dj',
              },
            ),
        )
        .addIntegerOption((opt) =>
          opt
            .setName('default_volume')
            .setDescription('Default volume for new sessions (1–150)')
            .setMinValue(1)
            .setMaxValue(150),
        )
        .addIntegerOption((opt) =>
          opt
            .setName('idle_timeout_sec')
            .setDescription('Disconnect after queue stays idle for N seconds (15–3600)')
            .setMinValue(15)
            .setMaxValue(3600),
        )
        .addIntegerOption((opt) =>
          opt
            .setName('empty_vc_timeout_sec')
            .setDescription('Disconnect after VC stays empty for N seconds (10–1800)')
            .setMinValue(10)
            .setMaxValue(1800),
        )
        .addBooleanOption((opt) =>
          opt
            .setName('prefer_local')
            .setDescription('Prefer high-confidence Local DB matches for /play auto queries'),
        )
        .addBooleanOption((opt) =>
          opt
            .setName('normalize_audio')
            .setDescription('Apply ReplayGain track normalization when present on local files'),
        )
        .addBooleanOption((opt) =>
          opt
            .setName('announce_tracks')
            .setDescription('Post Now Playing controller message when each track starts'),
        )
        .addIntegerOption((opt) =>
          opt
            .setName('max_queue_size')
            .setDescription('Maximum queued tracks allowed per guild (10–1000)')
            .setMinValue(10)
            .setMaxValue(1000),
        ),
    ),

  async execute(interaction, ctx) {
    const { guildId, member } = requireGuildContext(interaction);
    const subcommand = interaction.options.getSubcommand();

    if (subcommand === 'view') {
      const s = getGuildSettings(ctx.db, guildId);
      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('A.B.E.L. Server Settings')
        .setDescription(
          [
            `Permission Mode: \`${formatPermissionModeLabel(s.permissionMode)}\``,
            `DJ Role: ${s.djRoleId ? `<@&${s.djRoleId}>` : '`None`'}`,
            `Default Volume: \`${s.defaultVolume}%\``,
            `Idle Disconnect: \`${s.idleTimeoutSec}s\` · Empty VC Disconnect: \`${s.emptyVcTimeoutSec}s\``,
            `Prefer Local Library: \`${s.preferLocal ? 'On' : 'Off'}\``,
            `ReplayGain Normalization: \`${s.normalizeAudio ? 'On' : 'Off'}\``,
            `Announce Tracks: \`${s.announceTracks ? 'On' : 'Off'}\``,
            `Max Queue Size: \`${s.maxQueueSize}\``,
          ].join('\n'),
        );

      await interaction.reply({ embeds: [embed] });
      return;
    }

    requireAdminAccess(member);

    const patch: GuildSettingsPatch = {};
    const djRole = interaction.options.getRole('dj_role');
    const clearDjRole = interaction.options.getBoolean('clear_dj_role');
    const permissionMode = interaction.options.getString(
      'permission_mode',
    ) as PermissionMode | null;
    const defaultVolume = interaction.options.getInteger('default_volume');
    const idleTimeoutSec = interaction.options.getInteger('idle_timeout_sec');
    const emptyVcTimeoutSec = interaction.options.getInteger('empty_vc_timeout_sec');
    const preferLocal = interaction.options.getBoolean('prefer_local');
    const normalizeAudio = interaction.options.getBoolean('normalize_audio');
    const announceTracks = interaction.options.getBoolean('announce_tracks');
    const maxQueueSize = interaction.options.getInteger('max_queue_size');

    if (clearDjRole) patch.djRoleId = null;
    else if (djRole) patch.djRoleId = djRole.id;
    if (permissionMode !== null) patch.permissionMode = permissionMode;
    if (defaultVolume !== null) patch.defaultVolume = defaultVolume;
    if (idleTimeoutSec !== null) patch.idleTimeoutSec = idleTimeoutSec;
    if (emptyVcTimeoutSec !== null) patch.emptyVcTimeoutSec = emptyVcTimeoutSec;
    if (preferLocal !== null) patch.preferLocal = preferLocal;
    if (normalizeAudio !== null) patch.normalizeAudio = normalizeAudio;
    if (announceTracks !== null) patch.announceTracks = announceTracks;
    if (maxQueueSize !== null) patch.maxQueueSize = maxQueueSize;

    if (Object.keys(patch).length === 0) {
      await interaction.reply({
        content: 'Provide at least one setting option to update.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const updated = updateGuildSettings(ctx.db, guildId, patch);
    if (patch.idleTimeoutSec !== undefined) {
      ctx.audio.get(guildId)?.refreshIdleTimerIfIdle();
    }
    await interaction.reply(
      `Updated server settings (Mode: \`${updated.permissionMode}\`, Vol: \`${updated.defaultVolume}%\`, Idle Disconnect: \`${updated.idleTimeoutSec}s\`, Prefer Local: \`${updated.preferLocal ? 'On' : 'Off'}\`, Queue Cap: \`${updated.maxQueueSize}\`).`,
    );
  },
};
