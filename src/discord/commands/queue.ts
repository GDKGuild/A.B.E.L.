import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
} from 'discord.js';
import type { ControllerSnapshot } from '../../audio/controller.js';
import { getGuildSettings, getPlayHistory } from '../../db/store.js';
import { formatSourceBadge } from '../../resolvers/types.js';
import type { CommandContext, SlashCommandDefinition } from '../context.js';
import { formatDuration, truncate } from '../format.js';
import {
  hasDjAccess,
  requireDjAccess,
  requireGuildContext,
  requireSameVoiceChannel,
} from '../permissions.js';

const PAGE_SIZE = 10;
export const QUEUE_BUTTON_PREFIX = 'q:';

function buildQueuePagePayload(
  snapshot: ControllerSnapshot,
  requestedPage: number,
): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const totalPages = Math.max(1, Math.ceil(snapshot.queue.length / PAGE_SIZE));
  const page = Math.max(1, Math.min(totalPages, requestedPage));
  const start = (page - 1) * PAGE_SIZE;
  const slice = snapshot.queue.slice(start, start + PAGE_SIZE);

  const totalQueueMs = snapshot.queue.reduce(
    (sum, track) => sum + (track.isLive ? 0 : track.durationMs),
    0,
  );

  const lines: string[] = [];
  if (snapshot.currentTrack) {
    const cur = snapshot.currentTrack;
    const dur = cur.isLive ? 'LIVE' : formatDuration(cur.durationMs);
    lines.push(
      `**Now Playing:** ${truncate(cur.title, 60)} — ${truncate(cur.artist, 40)} \`[${dur}]\` \`${formatSourceBadge(cur)}\``,
    );
    lines.push('');
  }

  if (slice.length === 0) {
    lines.push('_No upcoming tracks queued._');
  } else {
    for (let i = 0; i < slice.length; i += 1) {
      const track = slice[i]!;
      const pos = start + i + 1;
      const dur = track.isLive ? 'LIVE' : formatDuration(track.durationMs);
      lines.push(
        `\`${String(pos).padStart(2, ' ')}.\` ${truncate(track.title, 52)} — ${truncate(track.artist, 30)} \`[${dur}]\` \`${formatSourceBadge(track)}\``,
      );
    }
  }

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`Queue — Page ${page}/${totalPages}`)
    .setDescription(lines.join('\n'))
    .setFooter({
      text: `${snapshot.queue.length} upcoming · Est. remaining ${formatDuration(totalQueueMs)} · Loop: ${snapshot.loopMode}`,
    });

  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  if (totalPages > 1) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${QUEUE_BUTTON_PREFIX}${snapshot.guildId}:${page - 1}`)
          .setEmoji('◀️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page <= 1),
        new ButtonBuilder()
          .setCustomId(`${QUEUE_BUTTON_PREFIX}${snapshot.guildId}:${page + 1}`)
          .setEmoji('▶️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page >= totalPages),
      ),
    );
  }

  return { embeds: [embed], components };
}

export async function handleQueueButton(
  interaction: ButtonInteraction,
  ctx: CommandContext,
): Promise<void> {
  const parts = interaction.customId.slice(QUEUE_BUTTON_PREFIX.length).split(':');
  const targetGuildId = parts[0];
  const page = Number.parseInt(parts[1] ?? '1', 10);

  const { guildId } = requireGuildContext(interaction);
  if (!targetGuildId || targetGuildId !== guildId || Number.isNaN(page)) {
    await interaction.reply({
      content: 'Invalid queue page button.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const controller = ctx.audio.get(guildId);
  if (!controller) {
    await interaction.update({ content: 'Queue is empty.', embeds: [], components: [] });
    return;
  }

  const payload = buildQueuePagePayload(controller.getSnapshot(), page);
  await interaction.update(payload);
}

export const queueCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('queue')
    .setDescription('View the current playback queue')
    .addIntegerOption((option) =>
      option.setName('page').setDescription('Page number').setMinValue(1),
    ),
  async execute(interaction, ctx) {
    const { guildId } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    if (!controller) {
      await interaction.reply({ content: 'Queue is empty.', flags: MessageFlags.Ephemeral });
      return;
    }

    const page = interaction.options.getInteger('page') ?? 1;
    const payload = buildQueuePagePayload(controller.getSnapshot(), page);
    await interaction.reply(payload);
  },
};

export const removeCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('remove')
    .setDescription('Remove a track from the queue by position')
    .addIntegerOption((option) =>
      option
        .setName('position')
        .setDescription('1-based queue position')
        .setRequired(true)
        .setMinValue(1),
    ),
  async execute(interaction, ctx) {
    const { guildId, member } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    const vc = requireSameVoiceChannel(interaction, controller);
    if (!controller) {
      await interaction.reply({ content: 'Queue is empty.', flags: MessageFlags.Ephemeral });
      return;
    }

    const position = interaction.options.getInteger('position', true);
    const snap = controller.getSnapshot();
    const target = snap.queue[position - 1];
    if (target && target.requestedBy !== member.id) {
      const settings = getGuildSettings(ctx.db, guildId);
      if (
        !hasDjAccess(member, settings, {
          channel: vc,
          sessionDjUserId: snap.sessionDjUserId,
          ownsTarget: false,
        })
      ) {
        await interaction.reply({
          content: 'You can only remove tracks you requested (or hold DJ/Admin access).',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
    }

    await interaction.deferReply();
    const removed = await controller.removeAt(position);
    await interaction.editReply(`Removed **${removed.title}** — ${removed.artist} from queue.`);
  },
};

export const moveCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('move')
    .setDescription('Move a queued track to another position')
    .addIntegerOption((option) =>
      option
        .setName('from')
        .setDescription('Current 1-based position')
        .setRequired(true)
        .setMinValue(1),
    )
    .addIntegerOption((option) =>
      option
        .setName('to')
        .setDescription('Target 1-based position')
        .setRequired(true)
        .setMinValue(1),
    ),
  async execute(interaction, ctx) {
    const { guildId, member } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    const vc = requireSameVoiceChannel(interaction, controller);
    if (!controller) {
      await interaction.reply({ content: 'Queue is empty.', flags: MessageFlags.Ephemeral });
      return;
    }

    const from = interaction.options.getInteger('from', true);
    const to = interaction.options.getInteger('to', true);
    const snap = controller.getSnapshot();
    const affected = snap.queue.slice(Math.min(from, to) - 1, Math.max(from, to));
    requireDjAccess(member, getGuildSettings(ctx.db, guildId), "reorder other members' tracks", {
      channel: vc,
      sessionDjUserId: snap.sessionDjUserId,
      ownsTarget: affected.every((track) => track.requestedBy === member.id),
    });
    await interaction.deferReply();
    const moved = await controller.move(from, to);
    await interaction.editReply(`Moved **${moved.title}** from #${from} to #${to}.`);
  },
};

export const clearCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('clear')
    .setDescription('Clear all upcoming tracks (keeps the current song playing)'),
  async execute(interaction, ctx) {
    const { guildId, member } = requireGuildContext(interaction);
    const controller = ctx.audio.get(guildId);
    const vc = requireSameVoiceChannel(interaction, controller);
    if (!controller) {
      await interaction.reply({
        content: 'Queue is already empty.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const snap = controller.getSnapshot();
    const settings = getGuildSettings(ctx.db, guildId);
    const ownsAllQueued =
      snap.queue.length > 0 && snap.queue.every((track) => track.requestedBy === member.id);
    requireDjAccess(member, settings, 'clear the queue', {
      channel: vc,
      sessionDjUserId: snap.sessionDjUserId,
      ownsTarget: ownsAllQueued,
    });

    await interaction.deferReply();
    const cleared = await controller.clearQueue();
    await interaction.editReply(`Cleared **${cleared}** upcoming track(s).`);
  },
};

export const historyCommand: SlashCommandDefinition = {
  data: new SlashCommandBuilder()
    .setName('history')
    .setDescription('Show recently played tracks in this server')
    .addIntegerOption((option) =>
      option
        .setName('limit')
        .setDescription('Number of entries to show (1–20)')
        .setMinValue(1)
        .setMaxValue(20),
    ),
  async execute(interaction, ctx) {
    const { guildId } = requireGuildContext(interaction);
    const limit = interaction.options.getInteger('limit') ?? 10;
    const rows = getPlayHistory(ctx.db, guildId, limit);

    if (rows.length === 0) {
      await interaction.reply({
        content: 'No play history recorded yet.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const lines = rows.map((row, idx) => {
      const originLabel =
        row.originType === 'spotify'
          ? `SP→${row.sourceType.toUpperCase()}`
          : row.sourceType.toUpperCase();
      return `\`${String(idx + 1).padStart(2, ' ')}.\` ${truncate(row.title, 52)} — ${truncate(row.artist, 30)} \`[${formatDuration(row.durationMs)}]\` \`${originLabel}\``;
    });

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle(`Recent Play History (${rows.length})`)
      .setDescription(lines.join('\n'));

    await interaction.reply({ embeds: [embed] });
  },
};

export const queueCommands: SlashCommandDefinition[] = [
  queueCommand,
  removeCommand,
  moveCommand,
  clearCommand,
  historyCommand,
];
