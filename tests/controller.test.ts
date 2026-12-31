import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  AudioPlayerStatus,
  VoiceConnectionStatus,
  type AudioPlayer,
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from '@discordjs/voice';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GuildAudioController } from '../src/audio/controller.js';
import type { FfmpegPipelineHandle, spawnFfmpegPipeline } from '../src/audio/ffmpeg.js';
import { openDatabase, type DatabaseContext } from '../src/db/client.js';
import { createLogger } from '../src/logger.js';
import type { TrackRouter } from '../src/resolvers/router.js';
import type { ResolvedPlaybackTarget, TrackRef } from '../src/resolvers/types.js';

class FakeAudioPlayer extends EventEmitter {
  public lastResource: unknown = null;
  public play = vi.fn((resource: unknown) => {
    this.lastResource = resource;
  });
  public stop = vi.fn(() => {
    // Match real @discordjs/voice behavior: stop(true) synchronously emits Idle.
    this.emit(AudioPlayerStatus.Idle, {
      status: AudioPlayerStatus.Playing,
      resource: this.lastResource,
      playbackDuration: 1000,
    });
  });
  public pause = vi.fn(() => true);
  public unpause = vi.fn(() => true);
}

function makeTrack(
  id: string,
  title: string,
  playbackSource: 'local' | 'youtube' = 'local',
): TrackRef {
  return {
    uid: `uid-${id}`,
    origin: playbackSource,
    playbackSource,
    title,
    artist: 'Test Artist',
    album: null,
    durationMs: 180_000,
    isLive: false,
    requestedBy: '123456789012345678',
    displayUrl: null,
    localTrackId: playbackSource === 'local' ? Number(id) : null,
    localCodec: playbackSource === 'local' ? 'FLAC' : null,
    replaygainTrackDb: null,
    youtubeVideoId: playbackSource === 'youtube' ? `yt${id}` : null,
    spotifyTrackId: null,
    spotifyIsrc: null,
    matchMethod: null,
  };
}

describe('GuildAudioController state machine, reaping & circuit breaker', () => {
  let dbCtx: DatabaseContext | null = null;

  afterEach(() => {
    vi.useRealTimers();
    dbCtx?.close();
    dbCtx = null;
  });

  function setupController(
    options: {
      resolveImpl?: (
        track: TrackRef,
        callOpts?: { signal?: AbortSignal; priority?: string; forceFresh?: boolean },
      ) => Promise<ResolvedPlaybackTarget>;
      onNotice?: (guildId: string, textChannelId: string | null, message: string) => void;
      onTrackStart?: () => Promise<void> | void;
      onDisconnect?: (guildId: string, reason: string) => void;
      prewarmSettleDelayMs?: number;
      prerollLeadMs?: number;
    } = {},
  ) {
    dbCtx = openDatabase(':memory:');
    const fakePlayer = new FakeAudioPlayer();
    const fakeConnection = Object.assign(new EventEmitter(), {
      state: { status: VoiceConnectionStatus.Ready },
      subscribe: vi.fn(),
      destroy: vi.fn(() => {
        fakeConnection.state = { status: VoiceConnectionStatus.Destroyed };
        fakeConnection.emit(VoiceConnectionStatus.Destroyed);
      }),
    });
    const reapedHandles: ReturnType<typeof vi.fn>[] = [];
    const elevatedHandles: ReturnType<typeof vi.fn>[] = [];

    const spawnFfmpeg = vi.fn<typeof spawnFfmpegPipeline>(() => {
      const stdout = new PassThrough();
      let reaped = false;
      const reap = vi.fn(() => {
        reaped = true;
        stdout.destroy();
      });
      const elevatePriority = vi.fn();
      reapedHandles.push(reap);
      elevatedHandles.push(elevatePriority);
      return {
        process: {} as FfmpegPipelineHandle['process'],
        stdout,
        getRecentStderr: () => '',
        elevatePriority,
        reap,
        wasReaped: () => reaped,
        isAlive: () => !reaped && !stdout.destroyed,
      } satisfies FfmpegPipelineHandle;
    });

    const resolvePlayableTarget = vi.fn(
      options.resolveImpl ??
        (async (track: TrackRef): Promise<ResolvedPlaybackTarget> =>
          track.playbackSource === 'local'
            ? {
                kind: 'local',
                filePath: `/music/${track.title}.flac`,
                track,
                replaygainTrackDb: null,
              }
            : {
                kind: 'youtube',
                streamUrl: `https://stream.example/${track.uid}`,
                track,
                resolvedAt: Date.now(),
              }),
    );

    const controller = new GuildAudioController({
      guildId: '999999999999999999',
      db: dbCtx.db,
      sqlite: dbCtx.sqlite,
      router: { resolvePlayableTarget } as unknown as TrackRouter,
      ffmpegPath: 'ffmpeg',
      logger: createLogger('fatal'),
      prewarmSettleDelayMs: options.prewarmSettleDelayMs ?? 60_000,
      prerollLeadMs: options.prerollLeadMs ?? 8_000,
      createPlayer: () => fakePlayer as unknown as AudioPlayer,
      joinVoice: () => fakeConnection as unknown as VoiceConnection,
      spawnFfmpeg,
      callbacks: {
        onNotice: options.onNotice,
        onTrackStart: options.onTrackStart,
        onDisconnect: options.onDisconnect,
      },
    });

    return {
      controller,
      fakePlayer,
      fakeConnection,
      spawnFfmpeg,
      reapedHandles,
      elevatedHandles,
      resolvePlayableTarget,
    };
  }

  it('enqueues tracks, plays immediately, reaps ffmpeg on skip, and supports loop modes', async () => {
    const { controller, fakePlayer, reapedHandles } = setupController();
    const t1 = makeTrack('1', 'Track One');
    const t2 = makeTrack('2', 'Track Two');

    const res = await controller.enqueue([t1, t2]);
    expect(res.added).toBe(2);
    expect(res.startedNow).toBe(true);
    expect(controller.getSnapshot().currentTrack?.title).toBe('Track One');
    expect(controller.getSnapshot().queue).toHaveLength(1);
    expect(reapedHandles).toHaveLength(1);

    // Pause / resume
    expect(await controller.pause()).toBe(true);
    expect(controller.getState()).toBe('PAUSED');
    expect(await controller.resume()).toBe(true);
    expect(controller.getState()).toBe('PLAYING');

    // Skip reaps first FFmpeg handle and starts Track Two
    const skipped = await controller.skip(1);
    expect(skipped.skippedCount).toBe(1);
    expect(skipped.nextTrack?.title).toBe('Track Two');
    expect(reapedHandles[0]).toHaveBeenCalledTimes(1);
    expect(reapedHandles).toHaveLength(2);

    // Track loop replays Track Two on natural Idle event
    await controller.setLoopMode('track');
    fakePlayer.emit(AudioPlayerStatus.Idle, {
      status: AudioPlayerStatus.Playing,
      resource: fakePlayer.lastResource,
      playbackDuration: 5_000,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.getSnapshot().currentTrack?.title).toBe('Track Two');
    expect(reapedHandles).toHaveLength(3);

    // Stop reaps active pipeline and clears state
    await controller.stop();
    expect(reapedHandles[2]).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toBe('DISCONNECTED');
  });

  it('preserves remaining queue on skip and ignores stale Idle events from the skipped resource', async () => {
    const { controller, fakePlayer } = setupController();
    await controller.enqueue([
      makeTrack('1', 'Track One'),
      makeTrack('2', 'Track Two'),
      makeTrack('3', 'Track Three'),
      makeTrack('4', 'Track Four'),
    ]);

    const firstResource = fakePlayer.lastResource;
    const skipped = await controller.skip(1);
    expect(skipped.skippedCount).toBe(1);
    expect(skipped.nextTrack?.title).toBe('Track Two');
    expect(controller.getSnapshot().queue.map((t) => t.title)).toEqual([
      'Track Three',
      'Track Four',
    ]);

    // A late Idle event from the old skipped resource must NOT skip Track Two or drain the queue.
    fakePlayer.emit(AudioPlayerStatus.Idle, {
      status: AudioPlayerStatus.Playing,
      resource: firstResource,
      playbackDuration: 5_000,
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(controller.getSnapshot().currentTrack?.title).toBe('Track Two');
    expect(controller.getSnapshot().queue.map((t) => t.title)).toEqual([
      'Track Three',
      'Track Four',
    ]);

    controller.destroy();
  });

  it('routes Buffering -> Idle zero-audio failures to circuit breaker instead of draining whole queue', async () => {
    const notices: string[] = [];
    const { controller, fakePlayer } = setupController({
      onNotice: (_g, _c, msg) => notices.push(msg),
    });

    await controller.enqueue([
      makeTrack('1', 'Bad Stream 1'),
      makeTrack('2', 'Bad Stream 2'),
      makeTrack('3', 'Bad Stream 3'),
      makeTrack('4', 'Preserved Track 4'),
      makeTrack('5', 'Preserved Track 5'),
    ]);

    for (let i = 0; i < 3; i += 1) {
      fakePlayer.emit(AudioPlayerStatus.Idle, {
        status: AudioPlayerStatus.Buffering,
        resource: fakePlayer.lastResource,
      });
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(controller.getState()).toBe('IDLE');
    expect(controller.getSnapshot().queue.map((t) => t.title)).toEqual([
      'Preserved Track 4',
      'Preserved Track 5',
    ]);
    expect(notices.some((msg) => msg.includes('3 consecutive playback failures'))).toBe(true);

    controller.destroy();
  });

  it('does not skip track when player.stop(true) emits synchronous Idle during seek or replay', async () => {
    const { controller } = setupController();
    await controller.enqueue([makeTrack('1', 'Track One'), makeTrack('2', 'Track Two')]);

    await controller.seek(30_000);
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.getState()).toBe('PLAYING');
    expect(controller.getSnapshot().currentTrack?.title).toBe('Track One');
    expect(controller.getSnapshot().queue).toHaveLength(1);

    await controller.replayCurrent();
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.getState()).toBe('PLAYING');
    expect(controller.getSnapshot().currentTrack?.title).toBe('Track One');
    expect(controller.getSnapshot().queue).toHaveLength(1);

    controller.destroy();
  });

  it('immediately aborts in-flight stream resolution when stop() is called', async () => {
    let capturedSignal: AbortSignal | undefined;
    const { controller } = setupController({
      resolveImpl: async (_track, callOpts) =>
        new Promise<ResolvedPlaybackTarget>((_resolve, reject) => {
          capturedSignal = callOpts?.signal;
          callOpts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    });

    const enqueuePromise = controller.enqueue([makeTrack('1', 'Slow YouTube', 'youtube')]);
    await new Promise((r) => setTimeout(r, 10));
    expect(capturedSignal?.aborted).toBe(false);

    await controller.stop();
    await enqueuePromise;

    expect(capturedSignal?.aborted).toBe(true);
    expect(controller.getState()).toBe('DISCONNECTED');
  });

  it('does not block playback controls when UI callbacks stall', async () => {
    const { controller } = setupController({
      onTrackStart: () => new Promise<void>(() => {}),
    });

    await controller.enqueue([makeTrack('1', 'Track One')]);
    expect(await controller.setVolume(55)).toBe(55);
    expect(await controller.pause()).toBe(true);
    expect(controller.getState()).toBe('PAUSED');

    controller.destroy();
  });

  it('supports move, remove, and clear queue mutations', async () => {
    const { controller } = setupController();
    await controller.enqueue([
      makeTrack('1', 'Current'),
      makeTrack('2', 'First'),
      makeTrack('3', 'Second'),
      makeTrack('4', 'Third'),
    ]);

    await controller.move(3, 1);
    expect(controller.getSnapshot().queue.map((t) => t.title)).toEqual([
      'Third',
      'First',
      'Second',
    ]);

    const removed = await controller.removeAt(2);
    expect(removed.title).toBe('First');
    expect(controller.getSnapshot().queue.map((t) => t.title)).toEqual(['Third', 'Second']);

    const cleared = await controller.clearQueue();
    expect(cleared).toBe(2);
    expect(controller.getSnapshot().currentTrack?.title).toBe('Current');
    expect(controller.getSnapshot().queue).toHaveLength(0);

    controller.destroy();
  });

  it('trips the 3-failure circuit breaker when consecutive tracks fail to resolve', async () => {
    const notices: string[] = [];
    const { controller } = setupController({
      resolveImpl: async () => {
        throw new Error('upstream failure');
      },
      onNotice: (_guildId, _channelId, message) => {
        notices.push(message);
      },
    });

    await controller.enqueue([
      makeTrack('1', 'Bad 1', 'youtube'),
      makeTrack('2', 'Bad 2', 'youtube'),
      makeTrack('3', 'Bad 3', 'youtube'),
      makeTrack('4', 'Should Not Attempt', 'youtube'),
    ]);

    // Allow scheduled failure advances and detached UI notices to drain.
    await new Promise((r) => setTimeout(r, 40));

    expect(controller.getState()).toBe('IDLE');
    expect(controller.getSnapshot().currentTrack).toBeNull();
    expect(controller.getSnapshot().queue).toHaveLength(1);
    expect(notices.some((msg) => msg.includes('3 consecutive playback failures'))).toBe(true);

    controller.destroy();
  });

  it('eagerly pre-warms queue[0] and hands off pre-rolled FFmpeg without re-resolving or respawning', async () => {
    const {
      controller,
      fakePlayer,
      spawnFfmpeg,
      reapedHandles,
      elevatedHandles,
      resolvePlayableTarget,
    } = setupController({
      prewarmSettleDelayMs: 15,
      // Trigger Stage B pre-roll immediately once Stage A finishes.
      prerollLeadMs: 200_000,
    });

    const t1 = makeTrack('1', 'Track One', 'youtube');
    const t2 = makeTrack('2', 'Track Two', 'youtube');

    await controller.enqueue([t1, t2]);
    // Wait for Stage A pre-warm + Stage B FFmpeg pre-roll to complete while Track One plays.
    await new Promise((r) => setTimeout(r, 60));

    expect(resolvePlayableTarget).toHaveBeenCalledTimes(2);
    expect(spawnFfmpeg).toHaveBeenCalledTimes(2);
    expect(spawnFfmpeg.mock.calls[1]?.[1]?.priority).toBe('below_normal');

    // Natural track end should consume the pre-rolled handle directly and elevate its priority.
    fakePlayer.emit(AudioPlayerStatus.Idle, {
      status: AudioPlayerStatus.Playing,
      resource: fakePlayer.lastResource,
      playbackDuration: 180_000,
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(controller.getSnapshot().currentTrack?.title).toBe('Track Two');
    expect(resolvePlayableTarget).toHaveBeenCalledTimes(2);
    expect(spawnFfmpeg).toHaveBeenCalledTimes(2);
    expect(elevatedHandles[1]).toHaveBeenCalledTimes(1);
    expect(reapedHandles[0]).toHaveBeenCalledTimes(1);
    expect(reapedHandles[1]).not.toHaveBeenCalled();

    controller.destroy();
    expect(reapedHandles[1]).toHaveBeenCalledTimes(1);
  });

  it('deterministically reaps pre-rolled FFmpeg handle when queue is cleared', async () => {
    const { controller, spawnFfmpeg, reapedHandles } = setupController({
      prewarmSettleDelayMs: 10,
      prerollLeadMs: 200_000,
    });

    await controller.enqueue([makeTrack('1', 'Current'), makeTrack('2', 'Prerolled Next')]);
    await new Promise((r) => setTimeout(r, 50));

    expect(spawnFfmpeg).toHaveBeenCalledTimes(2);
    expect(reapedHandles[1]).not.toHaveBeenCalled();

    await controller.clearQueue();
    expect(reapedHandles[1]).toHaveBeenCalledTimes(1);

    controller.destroy();
  });

  it('adjusts volume with clamping and toggles mute while preserving saved volume', async () => {
    const { controller } = setupController();
    await controller.enqueue([makeTrack('1', 'Track One')]);

    const lowered = await controller.adjustVolume(-10);
    expect(lowered).toEqual({ volume: 70, isMuted: false });

    const muted = await controller.toggleMute();
    expect(muted).toEqual({ volume: 70, isMuted: true });
    expect(controller.getSnapshot().isMuted).toBe(true);
    expect(controller.getSnapshot().volume).toBe(70);

    // Adjusting volume while muted unmutes and applies the step cleanly.
    const raised = await controller.adjustVolume(10);
    expect(raised).toEqual({ volume: 80, isMuted: false });
    expect(controller.getSnapshot().isMuted).toBe(false);

    const capped = await controller.adjustVolume(200);
    expect(capped).toEqual({ volume: 150, isMuted: false });

    controller.destroy();
  });

  it('keeps current track playing when previous() or keepPlayingIfEmpty skip() has nowhere to go, and navigates back cleanly once history exists', async () => {
    const { controller, reapedHandles } = setupController();
    await controller.enqueue([makeTrack('1', 'Track One')]);

    // No previous song and no next song -> current track continues untouched.
    expect(await controller.previous()).toBeNull();
    expect(await controller.skip(1, { keepPlayingIfEmpty: true })).toEqual({
      skippedCount: 0,
      nextTrack: null,
    });
    expect(controller.getState()).toBe('PLAYING');
    expect(controller.getSnapshot().currentTrack?.title).toBe('Track One');
    expect(reapedHandles[0]).not.toHaveBeenCalled();

    // Add Track Two, skip forward to Track Two, then navigate back to Track One.
    await controller.enqueue([makeTrack('2', 'Track Two')]);
    const forward = await controller.skip(1, { keepPlayingIfEmpty: true });
    expect(forward.nextTrack?.title).toBe('Track Two');
    expect(controller.getSnapshot().previousCount).toBe(1);
    expect(controller.getSnapshot().queue).toHaveLength(0);

    const back = await controller.previous();
    expect(back?.title).toBe('Track One');
    expect(controller.getSnapshot().previousCount).toBe(0);
    expect(controller.getSnapshot().queue.map((t) => t.title)).toEqual(['Track Two']);

    controller.destroy();
  });

  it('leaves voice chat automatically after 5 minutes when the queue runs out', async () => {
    vi.useFakeTimers();
    const notices: string[] = [];
    const disconnects: string[] = [];
    const { controller, fakePlayer, fakeConnection } = setupController({
      onNotice: (_guildId, _channelId, message) => notices.push(message),
      onDisconnect: (_guildId, reason) => disconnects.push(reason),
    });

    await controller.connect(
      {
        channelId: '222222222222222222',
        guildId: '999999999999999999',
        adapterCreator: vi.fn() as unknown as DiscordGatewayAdapterCreator,
      },
      '333333333333333333',
    );
    await controller.enqueue([makeTrack('1', 'Only Track')]);

    // Natural end of the last track transitions to IDLE and arms the 5-minute timeout.
    fakePlayer.emit(AudioPlayerStatus.Idle, {
      status: AudioPlayerStatus.Playing,
      resource: fakePlayer.lastResource,
      playbackDuration: 180_000,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getState()).toBe('IDLE');
    expect(fakeConnection.destroy).not.toHaveBeenCalled();

    // Still connected 1 second before the 5-minute mark (299s total elapsed since IDLE).
    await vi.advanceTimersByTimeAsync(298_000);
    expect(controller.getState()).toBe('IDLE');
    expect(fakeConnection.destroy).not.toHaveBeenCalled();

    // Reaches 5 minutes (300s) -> destroys voice connection and disconnects.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getState()).toBe('DISCONNECTED');
    expect(fakeConnection.destroy).toHaveBeenCalledTimes(1);
    expect(notices.some((msg) => msg.includes('5 minutes'))).toBe(true);
    expect(disconnects).toContain('Idle timeout.');
  });

  it('cancels the 5-minute idle disconnect timer if a new track is queued before it fires', async () => {
    vi.useFakeTimers();
    const { controller, fakePlayer, fakeConnection } = setupController();

    await controller.connect(
      {
        channelId: '222222222222222222',
        guildId: '999999999999999999',
        adapterCreator: vi.fn() as unknown as DiscordGatewayAdapterCreator,
      },
      '333333333333333333',
    );
    await controller.enqueue([makeTrack('1', 'First Track')]);

    fakePlayer.emit(AudioPlayerStatus.Idle, {
      status: AudioPlayerStatus.Playing,
      resource: fakePlayer.lastResource,
      playbackDuration: 180_000,
    });
    await vi.advanceTimersByTimeAsync(240_000);
    expect(controller.getState()).toBe('IDLE');

    // Enqueue a new song at 4 minutes -> cancels idle timeout.
    await controller.enqueue([makeTrack('2', 'Second Track')]);
    expect(controller.getState()).toBe('PLAYING');

    // Advancing well past the original 5-minute deadline keeps the bot connected and playing.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(controller.getState()).toBe('PLAYING');
    expect(controller.getSnapshot().currentTrack?.title).toBe('Second Track');
    expect(fakeConnection.destroy).not.toHaveBeenCalled();

    controller.destroy();
  });

  it('tracks sessionDjUserId across quick leave/rejoin and clears it on stop', async () => {
    const { controller } = setupController();
    const first = makeTrack('1', 'Starter Song');
    first.requestedBy = '100000000000000001';
    const second = makeTrack('2', 'Follow-up Song');
    second.requestedBy = '200000000000000002';

    await controller.enqueue([first]);
    expect(controller.getSnapshot().sessionDjUserId).toBe('100000000000000001');

    // Another member queues a song -> original session starter remains Session DJ.
    await controller.enqueue([second]);
    expect(controller.getSnapshot().sessionDjUserId).toBe('100000000000000001');

    // Quick leave (0 humans -> auto-pause) and prompt return (1 human -> auto-resume) preserves Session DJ.
    controller.handleVoiceChannelOccupancy(0);
    await new Promise((r) => setTimeout(r, 15));
    controller.handleVoiceChannelOccupancy(1);
    await new Promise((r) => setTimeout(r, 15));
    expect(controller.getSnapshot().sessionDjUserId).toBe('100000000000000001');

    await controller.stop();
    expect(controller.getSnapshot().sessionDjUserId).toBeNull();
  });

  function endStream(player: FakeAudioPlayer, playbackDuration = 10_000): void {
    player.emit(AudioPlayerStatus.Idle, {
      status: AudioPlayerStatus.Playing,
      resource: player.lastResource,
      playbackDuration,
    });
  }

  async function startSession(options: Parameters<typeof setupController>[0] = {}) {
    const session = setupController(options);
    await session.controller.connect(
      {
        channelId: 'vc',
        guildId: '999999999999999999',
        adapterCreator: (() => ({})) as unknown as DiscordGatewayAdapterCreator,
      },
      'text',
    );
    return session;
  }

  const queueTitles = (controller: GuildAudioController): string[] =>
    controller.getSnapshot().queue.map((track) => track.title);

  it('resumes a YouTube track once when its stream is cut off, then moves on', async () => {
    const { controller, fakePlayer, resolvePlayableTarget } = await startSession();
    await controller.enqueue([makeTrack('1', 'A', 'youtube'), makeTrack('2', 'B', 'youtube')]);

    endStream(fakePlayer);
    await vi.waitFor(() => expect(resolvePlayableTarget).toHaveBeenCalledTimes(2));
    expect(resolvePlayableTarget.mock.calls[1]?.[1]).toMatchObject({ forceFresh: true });
    expect(controller.getSnapshot().currentTrack?.title).toBe('A');
    await vi.waitFor(() => expect(controller.getState()).toBe('PLAYING'));

    endStream(fakePlayer);
    await vi.waitFor(() => expect(controller.getSnapshot().currentTrack?.title).toBe('B'));
    controller.destroy();
  });

  it('keeps a manual pause when the voice channel empties and refills', async () => {
    const { controller } = await startSession();
    await controller.enqueue([makeTrack('1', 'A')]);
    await controller.pause();
    controller.handleVoiceChannelOccupancy(0);
    controller.handleVoiceChannelOccupancy(1);
    await controller.setVolume(50);
    expect(controller.getState()).toBe('PAUSED');

    await controller.resume();
    controller.handleVoiceChannelOccupancy(0);
    await controller.setVolume(50);
    expect(controller.getState()).toBe('PAUSED');
    controller.handleVoiceChannelOccupancy(1);
    await controller.setVolume(50);
    expect(controller.getState()).toBe('PLAYING');
    controller.destroy();
  });

  it('continues the waiting queue after the circuit breaker trips', async () => {
    let isDown = true;
    const { controller } = await startSession({
      resolveImpl: async (track) => {
        if (isDown) throw new Error('down');
        return { kind: 'local', filePath: '/music/x.flac', track, replaygainTrackDb: null };
      },
    });
    const result = await controller.enqueue(
      ['1', '2', '3', '4', '5'].map((id) => makeTrack(id, `T${id}`)),
    );
    expect(result).toMatchObject({ startedNow: false, startFailed: true });
    await vi.waitFor(() => expect(controller.getState()).toBe('IDLE'));
    expect(queueTitles(controller)).toEqual(['T4', 'T5']);

    isDown = false;
    const queued = await controller.enqueue([makeTrack('6', 'T6')]);
    expect(queued).toMatchObject({ startedNow: false, startFailed: false });
    expect(controller.getSnapshot().currentTrack?.title).toBe('T4');
    expect(queueTitles(controller)).toEqual(['T5', 'T6']);
    controller.destroy();
  });

  it('keeps skipped tracks in a queue loop without duplicating them on previous', async () => {
    const { controller } = await startSession();
    await controller.enqueue([makeTrack('1', 'A'), makeTrack('2', 'B'), makeTrack('3', 'C')]);
    await controller.setLoopMode('queue');

    await controller.skip(1);
    expect(queueTitles(controller)).toEqual(['C', 'A']);
    await controller.previous();
    expect(controller.getSnapshot().currentTrack?.title).toBe('A');
    expect(queueTitles(controller)).toEqual(['B', 'C']);
    await controller.skip(1, { discard: true });
    expect(queueTitles(controller)).toEqual(['C']);
    controller.destroy();
  });

  it('notifies the UI when the bot is removed from voice', async () => {
    const onDisconnect = vi.fn();
    const { controller } = await startSession({ onDisconnect });
    controller.disconnect('Removed from the voice channel.');
    await vi.waitFor(() => expect(onDisconnect).toHaveBeenCalledOnce());
  });
});
