import { GuildMember, MessageFlags, type ButtonInteraction, type Client } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ControllerSnapshot } from '../src/audio/controller.js';
import type { CommandContext } from '../src/discord/context.js';
import {
  NowPlayingManager,
  buildNowPlayingButtons,
  buildNowPlayingEmbed,
} from '../src/discord/nowPlaying.js';
import { createLogger } from '../src/logger.js';

function makeSnapshot(overrides: Partial<ControllerSnapshot> = {}): ControllerSnapshot {
  return {
    guildId: '111111111111111111',
    state: 'PLAYING',
    voiceChannelId: '222222222222222222',
    textChannelId: '333333333333333333',
    currentTrack: {
      uid: 'u1',
      origin: 'youtube',
      playbackSource: 'youtube',
      title: 'Digital Love',
      artist: 'Daft Punk',
      album: 'Discovery',
      durationMs: 300_000,
      isLive: false,
      requestedBy: '444444444444444444',
      displayUrl: 'https://www.youtube.com/watch?v=abc12345678',
      localTrackId: null,
      localCodec: null,
      replaygainTrackDb: null,
      youtubeVideoId: 'abc12345678',
      spotifyTrackId: null,
      spotifyIsrc: null,
      matchMethod: null,
    },
    queue: [],
    previousCount: 0,
    loopMode: 'off',
    volume: 80,
    isMuted: false,
    positionMs: 30_000,
    isPaused: false,
    sessionDjUserId: null,
    ...overrides,
  };
}

describe('Now Playing icon-only buttons, volume state, and live progress ticker', () => {
  let manager: NowPlayingManager | null = null;

  afterEach(() => {
    manager?.shutdown();
    manager = null;
  });

  it('builds 2 icon-only button rows with no word labels and reflects pause, loop, and mute state', () => {
    const playingRows = buildNowPlayingButtons(makeSnapshot());
    expect(playingRows).toHaveLength(2);

    const playbackJson = playingRows[0]!.components.map((c) => c.toJSON());
    const volumeJson = playingRows[1]!.components.map((c) => c.toJSON());

    expect(playbackJson).toHaveLength(5);
    expect(volumeJson).toHaveLength(3);

    const getEmoji = (btn: unknown): string | undefined =>
      typeof btn === 'object' && btn !== null && 'emoji' in btn
        ? (btn as { emoji?: { name?: string } }).emoji?.name
        : undefined;

    for (const btn of [...playbackJson, ...volumeJson]) {
      expect('label' in btn ? btn.label : undefined).toBeUndefined();
      expect(getEmoji(btn)).toBeTruthy();
    }

    expect(getEmoji(playbackJson[0])).toBe('⏮️');
    expect(getEmoji(playbackJson[1])).toBe('⏸️');
    expect(getEmoji(playbackJson[2])).toBe('⏭️');
    expect(getEmoji(playbackJson[3])).toBe('🔁');
    expect(getEmoji(playbackJson[4])).toBe('⏹️');
    expect(volumeJson.map(getEmoji)).toEqual(['🔉', '🔊', '🔇']);

    const pausedMutedRows = buildNowPlayingButtons(
      makeSnapshot({ isPaused: true, loopMode: 'track', isMuted: true }),
    );
    expect(getEmoji(pausedMutedRows[0]!.components[1]!.toJSON())).toBe('▶️');
    expect(getEmoji(pausedMutedRows[0]!.components[3]!.toJSON())).toBe('🔂');

    const mutedEmbed = buildNowPlayingEmbed(makeSnapshot({ isMuted: true, volume: 60 }));
    expect(mutedEmbed.data.description).toContain('Muted (60%)');
  });

  it('ticks live progress updates while PLAYING and stops when paused', async () => {
    let currentSnap = makeSnapshot({ positionMs: 10_000 });
    const editMock = vi.fn(async () => undefined);
    const fakeChannel = {
      isTextBased: () => true,
      send: vi.fn(async () => ({ id: 'msg-1' })),
      messages: {
        fetch: vi.fn(async () => ({ edit: editMock })),
      },
    };
    const fakeClient = {
      channels: {
        fetch: vi.fn(async () => fakeChannel),
      },
    } as unknown as Client;

    manager = new NowPlayingManager(createLogger('fatal'), {
      liveProgressIntervalMs: 25,
      getSnapshot: () => currentSnap,
    });

    await manager.publish(fakeClient, currentSnap.guildId, currentSnap.textChannelId, currentSnap);

    currentSnap = makeSnapshot({ positionMs: 15_000 });
    await new Promise((r) => setTimeout(r, 80));
    expect(editMock.mock.calls.length).toBeGreaterThanOrEqual(1);

    currentSnap = makeSnapshot({ state: 'PAUSED', isPaused: true, positionMs: 20_000 });
    await manager.refresh(fakeClient, currentSnap.guildId, currentSnap);
    const editsAfterPause = editMock.mock.calls.length;

    await new Promise((r) => setTimeout(r, 80));
    expect(editMock.mock.calls.length).toBe(editsAfterPause);
  });

  it('replies ephemerally on prev/skip when no previous or next song exists without interrupting playback', async () => {
    manager = new NowPlayingManager(createLogger('fatal'));
    const snap = makeSnapshot({ queue: [], previousCount: 0 });
    const skipSpy = vi.fn();
    const prevSpy = vi.fn();

    const fakeMember = Object.create(GuildMember.prototype) as GuildMember;
    Object.defineProperty(fakeMember, 'voice', {
      value: {
        channel: {
          id: snap.voiceChannelId,
          name: 'Music',
          permissionsFor: () => ({ has: () => true }),
        },
      },
    });

    const makeButtonInteraction = (action: 'prev' | 'skip') => {
      const reply = vi.fn(async () => undefined);
      const deferUpdate = vi.fn(async () => undefined);
      const interaction = {
        customId: `np:${snap.guildId}:${action}`,
        guildId: snap.guildId,
        guild: { members: { me: null } },
        member: fakeMember,
        message: { id: 'msg-99' },
        reply,
        deferUpdate,
      } as unknown as ButtonInteraction;
      return { interaction, reply, deferUpdate };
    };

    const fakeCtx = {
      db: {
        select: () => ({
          from: () => ({
            where: () => ({
              get: () => undefined,
            }),
          }),
        }),
      },
      audio: {
        get: () => ({
          getVoiceChannelId: () => snap.voiceChannelId,
          getSnapshot: () => snap,
          skip: skipSpy,
          previous: prevSpy,
        }),
      },
    } as unknown as CommandContext;

    const prevClick = makeButtonInteraction('prev');
    await manager.handleButton(prevClick.interaction, fakeCtx);
    expect(prevClick.reply).toHaveBeenCalledWith({
      content: 'There is no previous song.',
      flags: MessageFlags.Ephemeral,
    });
    expect(prevClick.deferUpdate).not.toHaveBeenCalled();
    expect(prevSpy).not.toHaveBeenCalled();

    const skipClick = makeButtonInteraction('skip');
    await manager.handleButton(skipClick.interaction, fakeCtx);
    expect(skipClick.reply).toHaveBeenCalledWith({
      content: 'There is no next song in the queue.',
      flags: MessageFlags.Ephemeral,
    });
    expect(skipClick.deferUpdate).not.toHaveBeenCalled();
    expect(skipSpy).not.toHaveBeenCalled();
  });
});
