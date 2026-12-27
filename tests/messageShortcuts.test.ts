import { describe, expect, it } from 'vitest';
import { extractQueriesFromMessage } from '../src/discord/commands/contextMenus.js';
import { DEFAULT_MESSAGE_PREFIXES, parseMessageShortcut } from '../src/discord/messageShortcuts.js';

const BOT_ID = '123456789012345678';

describe('Message shortcuts (prefixes, @mentions, replies) and context menu extraction', () => {
  it('parses prefix shortcuts with links, searches, play-next variants, and word boundaries', () => {
    expect(
      parseMessageShortcut(
        'm!p https://youtu.be/dQw4w9WgXcQ',
        BOT_ID,
        DEFAULT_MESSAGE_PREFIXES,
        false,
      ),
    ).toEqual({
      kind: 'direct',
      queries: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
      playNext: false,
    });

    expect(
      parseMessageShortcut('!play Daft Punk Voyager', BOT_ID, DEFAULT_MESSAGE_PREFIXES, false),
    ).toEqual({
      kind: 'direct',
      queries: ['Daft Punk Voyager'],
      playNext: false,
    });

    expect(
      parseMessageShortcut(
        '!abel next https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
        BOT_ID,
        DEFAULT_MESSAGE_PREFIXES,
        false,
      ),
    ).toEqual({
      kind: 'direct',
      queries: ['https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'],
      playNext: true,
    });

    expect(
      parseMessageShortcut('m!pn bohemian rhapsody', BOT_ID, DEFAULT_MESSAGE_PREFIXES, false),
    ).toEqual({
      kind: 'direct',
      queries: ['bohemian rhapsody'],
      playNext: true,
    });

    // Must not collide with other !p* words like !playlist or !pause
    expect(
      parseMessageShortcut('!playlist save mix', BOT_ID, DEFAULT_MESSAGE_PREFIXES, false),
    ).toBeNull();
    expect(parseMessageShortcut('!pause', BOT_ID, DEFAULT_MESSAGE_PREFIXES, false)).toBeNull();
  });

  it('supports prefix or @mention replies to queue a referenced message', () => {
    expect(parseMessageShortcut('m!p', BOT_ID, DEFAULT_MESSAGE_PREFIXES, true)).toEqual({
      kind: 'reply_lookup',
      queries: [],
      playNext: false,
    });

    expect(parseMessageShortcut(`<@${BOT_ID}>`, BOT_ID, DEFAULT_MESSAGE_PREFIXES, true)).toEqual({
      kind: 'reply_lookup',
      queries: [],
      playNext: false,
    });

    expect(
      parseMessageShortcut(`<@!${BOT_ID}> next`, BOT_ID, DEFAULT_MESSAGE_PREFIXES, true),
    ).toEqual({
      kind: 'reply_lookup',
      queries: [],
      playNext: true,
    });

    // Bare prefix without a reply does nothing
    expect(parseMessageShortcut('m!p', BOT_ID, DEFAULT_MESSAGE_PREFIXES, false)).toBeNull();
  });

  it('parses @mentions with links or leading queries while ignoring casual mid-sentence mentions', () => {
    expect(
      parseMessageShortcut(
        `yo <@${BOT_ID}> queue https://youtu.be/dQw4w9WgXcQ`,
        BOT_ID,
        DEFAULT_MESSAGE_PREFIXES,
        false,
      ),
    ).toEqual({
      kind: 'direct',
      queries: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
      playNext: false,
    });

    expect(
      parseMessageShortcut(
        `<@${BOT_ID}> play Instant Crush`,
        BOT_ID,
        DEFAULT_MESSAGE_PREFIXES,
        false,
      ),
    ).toEqual({
      kind: 'direct',
      queries: ['Instant Crush'],
      playNext: false,
    });

    // Casual mid-sentence mention with no link and no reply should be ignored
    expect(
      parseMessageShortcut(
        `thanks <@${BOT_ID}> that was sick`,
        BOT_ID,
        DEFAULT_MESSAGE_PREFIXES,
        false,
      ),
    ).toBeNull();
  });

  it('extracts YouTube and Spotify links from both message content and embeds', () => {
    const queries = extractQueriesFromMessage({
      content: 'listen to this: https://youtu.be/dQw4w9WgXcQ',
      embeds: [
        {
          url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
          description: null,
          title: null,
        },
      ] as unknown as Parameters<typeof extractQueriesFromMessage>[0]['embeds'],
    });

    expect(queries).toEqual([
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    ]);
  });
});
