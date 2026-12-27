import type { Message } from 'discord.js';
import { AbelError, ResolverError } from '../errors.js';
import { extractPlayableUrlsFromText } from '../resolvers/urlGuard.js';
import { extractQueriesFromMessage } from './commands/contextMenus.js';
import type { CommandContext } from './context.js';
import { executeEnqueue, validateEnqueuePermissions } from './enqueueHelper.js';

export const DEFAULT_MESSAGE_PREFIXES = [
  'm!play',
  'm!pnext',
  'm!pn',
  'm!p',
  '!play',
  '!pnext',
  '!pn',
  '!p',
  '!abel',
  'a!play',
  'a!pnext',
  'a!pn',
  'a!p',
];

const NEXT_PREFIX_SUFFIX = /(?:pnext|pn)$/i;
const REPLY_FILLER_WORDS = new Set([
  '',
  'play',
  'p',
  'queue',
  'q',
  'next',
  'pn',
  'this',
  'play this',
  'queue this',
  'play next',
]);

export interface ParsedMessageShortcut {
  kind: 'direct' | 'reply_lookup';
  queries: string[];
  playNext: boolean;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripOptionalLeadingVerb(text: string): { remainder: string; playNext: boolean } {
  const trimmed = text.trim();
  const nextMatch = /^(?:play\s+next|pnext|next|pn)(?:\s+([\s\S]*)|$)/i.exec(trimmed);
  if (nextMatch) {
    return { remainder: (nextMatch[1] ?? '').trim(), playNext: true };
  }
  const playMatch = /^(?:play|queue|p|q)(?:\s+([\s\S]*)|$)/i.exec(trimmed);
  if (playMatch) {
    return { remainder: (playMatch[1] ?? '').trim(), playNext: false };
  }
  return { remainder: trimmed, playNext: false };
}

export function parseMessageShortcut(
  rawContent: string,
  botUserId: string,
  prefixes: string[],
  hasReplyReference: boolean,
): ParsedMessageShortcut | null {
  const trimmed = rawContent.trim();
  if (!trimmed) return null;

  // 1. Prefix shortcuts (longest prefix first so m!play matches before m!p)
  const sortedPrefixes = [...prefixes]
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .sort((a, b) => b.length - a.length);

  for (const prefix of sortedPrefixes) {
    const regex = new RegExp(`^${escapeRegExp(prefix)}(?:\\s+([\\s\\S]*)|$)`, 'i');
    const match = regex.exec(trimmed);
    if (!match) continue;

    let playNext = NEXT_PREFIX_SUFFIX.test(prefix);
    let rest = (match[1] ?? '').trim();

    if (prefix.toLowerCase() === '!abel') {
      const stripped = stripOptionalLeadingVerb(rest);
      rest = stripped.remainder;
      playNext = playNext || stripped.playNext;
    }

    if (!rest) {
      if (hasReplyReference) {
        return { kind: 'reply_lookup', queries: [], playNext };
      }
      return null;
    }

    const urls = extractPlayableUrlsFromText(rest);
    return {
      kind: 'direct',
      queries: urls.length > 0 ? urls : [rest],
      playNext,
    };
  }

  // 2. Direct @mention of A.B.E.L. (with link, reply reference, or leading mention + query)
  const mentionRegex = new RegExp(`<@!?${escapeRegExp(botUserId)}>`, 'g');
  if (!mentionRegex.test(trimmed)) {
    return null;
  }

  const startsWithMention = new RegExp(`^<@!?${escapeRegExp(botUserId)}>(?:\\s|$)`).test(trimmed);
  const withoutMentions = trimmed.replace(mentionRegex, ' ').replace(/\s+/g, ' ').trim();
  const { remainder, playNext } = stripOptionalLeadingVerb(withoutMentions);

  const embeddedUrls = extractPlayableUrlsFromText(withoutMentions);
  if (embeddedUrls.length > 0) {
    return {
      kind: 'direct',
      queries: embeddedUrls,
      playNext,
    };
  }

  if (hasReplyReference && REPLY_FILLER_WORDS.has(withoutMentions.toLowerCase())) {
    return {
      kind: 'reply_lookup',
      queries: [],
      playNext,
    };
  }

  if (startsWithMention && remainder.length > 0) {
    return {
      kind: 'direct',
      queries: [remainder],
      playNext,
    };
  }

  return null;
}

const SHORTCUT_ERROR_TTL_MS = 12_000;

async function sendAutoDeletingErrorReply(
  message: Message,
  content: string,
  ctx: CommandContext,
): Promise<void> {
  try {
    const sent = await message.reply({
      content,
      allowedMentions: { repliedUser: false },
    });
    const timer = setTimeout(() => {
      void sent.delete().catch((deleteErr: unknown) => {
        ctx.logger.debug({ err: deleteErr }, 'Could not auto-delete shortcut error reply');
      });
    }, SHORTCUT_ERROR_TTL_MS);
    timer.unref();
  } catch (replyErr: unknown) {
    ctx.logger.debug({ err: replyErr }, 'Failed to send shortcut error reply');
  }
}

export async function handleShortcutMessage(
  message: Message,
  botUserId: string,
  ctx: CommandContext,
): Promise<void> {
  if (message.author.bot || !message.guild) return;

  const hasReplyReference = Boolean(message.reference?.messageId);
  const parsed = parseMessageShortcut(
    message.content,
    botUserId,
    ctx.config.messagePrefixes,
    hasReplyReference,
  );
  if (!parsed) return;

  try {
    const member = message.member ?? (await message.guild.members.fetch(message.author.id));

    let queries = parsed.queries;
    if (parsed.kind === 'reply_lookup') {
      let referenced: Message;
      try {
        referenced = await message.fetchReference();
      } catch (fetchErr: unknown) {
        throw new ResolverError(
          'Could not fetch replied-to message for shortcut queue',
          'Could not read the replied message.',
          'RESOLVER_ERROR',
          fetchErr,
        );
      }

      const refUrls = extractQueriesFromMessage(referenced);
      const fallbackText = referenced.content.trim();
      queries =
        refUrls.length > 0
          ? refUrls
          : fallbackText.length > 0 && fallbackText.length <= 200
            ? [fallbackText]
            : [];

      if (queries.length === 0) {
        throw new ResolverError(
          'Replied-to message contained no YouTube/Spotify link or searchable text',
          'No YouTube or Spotify link was found in the replied message.',
        );
      }
    }

    const voiceChannel = validateEnqueuePermissions(
      {
        guild: message.guild,
        member,
        textChannelId: message.channelId,
        source: 'auto',
        playNext: parsed.playNext,
      },
      ctx,
    );

    if ('sendTyping' in message.channel) {
      void message.channel.sendTyping().catch((typingErr: unknown) => {
        ctx.logger.debug({ err: typingErr }, 'Could not send typing indicator for shortcut');
      });
    }

    const summary = await executeEnqueue(
      {
        guild: message.guild,
        member,
        textChannelId: message.channelId,
        queries,
        source: 'auto',
        playNext: parsed.playNext,
      },
      voiceChannel,
      ctx,
    );

    await message.reply({
      content: summary,
      allowedMentions: { repliedUser: false },
    });
  } catch (error: unknown) {
    if (error instanceof AbelError) {
      ctx.logger.warn(
        {
          code: error.code,
          guildId: message.guildId,
          userId: message.author.id,
          err: error,
        },
        error.message,
      );
      await sendAutoDeletingErrorReply(message, error.userMessage, ctx);
      return;
    }

    ctx.logger.error(
      {
        guildId: message.guildId,
        userId: message.author.id,
        err: error,
      },
      'Unexpected error handling message shortcut',
    );
    await sendAutoDeletingErrorReply(
      message,
      'An unexpected error occurred while queuing that track.',
      ctx,
    );
  }
}
