import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type AudioResource,
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from '@discordjs/voice';
import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import type { AbelDb } from '../db/client.js';
import type { GuildSettingsRow } from '../db/schema.js';
import { getGuildSettings, recordPlayHistory } from '../db/store.js';
import { AbelError, PlaybackError, formatUnknownError } from '../errors.js';
import type { TrackRouter } from '../resolvers/router.js';
import type { ResolvedPlaybackTarget, TrackRef } from '../resolvers/types.js';
import { spawnFfmpegPipeline, type FfmpegPipelineHandle } from './ffmpeg.js';

export type LoopMode = 'off' | 'track' | 'queue';

export type ControllerState =
  'IDLE' | 'CONNECTING' | 'RESOLVING' | 'PLAYING' | 'PAUSED' | 'TRANSITIONING' | 'DISCONNECTED';

export interface ControllerSnapshot {
  guildId: string;
  state: ControllerState;
  voiceChannelId: string | null;
  textChannelId: string | null;
  currentTrack: TrackRef | null;
  queue: TrackRef[];
  previousCount: number;
  loopMode: LoopMode;
  volume: number;
  isMuted: boolean;
  positionMs: number;
  isPaused: boolean;
  sessionDjUserId: string | null;
}

export interface ControllerCallbacks {
  onTrackStart?: (
    guildId: string,
    textChannelId: string | null,
    snapshot: ControllerSnapshot,
  ) => Promise<void> | void;
  onTrackStateChange?: (guildId: string, snapshot: ControllerSnapshot) => Promise<void> | void;
  onNotice?: (
    guildId: string,
    textChannelId: string | null,
    message: string,
  ) => Promise<void> | void;
  onDisconnect?: (guildId: string, reason: string) => Promise<void> | void;
}

export interface VoiceJoinTarget {
  channelId: string;
  guildId: string;
  adapterCreator: DiscordGatewayAdapterCreator;
}

export interface GuildAudioControllerDeps {
  guildId: string;
  db: AbelDb;
  sqlite: Database.Database;
  router: TrackRouter;
  ffmpegPath: string;
  logger: Logger;
  callbacks?: ControllerCallbacks;
  /** Optional timing overrides for unit tests */
  prewarmSettleDelayMs?: number;
  prerollLeadMs?: number;
  /** Optional injectable factories for deterministic unit testing */
  joinVoice?: (target: VoiceJoinTarget) => VoiceConnection;
  createPlayer?: () => AudioPlayer;
  spawnFfmpeg?: typeof spawnFfmpegPipeline;
}

const MAX_CONSECUTIVE_FAILURES = 3;
const MAX_PREVIOUS_TRACKS = 50;
/** Short settle delay after playback starts so the active track's jitter buffer fills before Stage A pre-warm runs. */
const DEFAULT_PREWARM_SETTLE_DELAY_MS = 1_500;
/** Pre-spawn the next track's FFmpeg pipeline this many ms before the active track finishes for near-gapless hand-off. */
const DEFAULT_PREROLL_LEAD_MS = 8_000;
const PREWARM_MAX_AGE_MS = 10 * 60 * 1000;
const PREROLL_MAX_AGE_MS = 60_000;
/** A stream ending at least this far before the track's known end counts as cut off. */
const PREMATURE_END_TOLERANCE_MS = 5_000;
/** A resumed stream that played this long earns another resume if it is cut off again. */
const RETRY_RESET_PLAYBACK_MS = 30_000;
const STREAM_FAILURE_PATTERN =
  /i\/o error|ends prematurely|connection|timed out|http error|server returned|tls/i;

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error('Aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export class GuildAudioController {
  public readonly guildId: string;
  private state: ControllerState = 'IDLE';
  private voiceChannelId: string | null = null;
  private textChannelId: string | null = null;
  private connection: VoiceConnection | null = null;
  private readonly player: AudioPlayer;

  private currentTrack: TrackRef | null = null;
  private currentResource: AudioResource<TrackRef> | null = null;
  private activeFfmpeg: FfmpegPipelineHandle | null = null;
  private activeResolveAbort: AbortController | null = null;
  private queue: TrackRef[] = [];
  private previousTracks: TrackRef[] = [];
  private sessionDjUserId: string | null = null;

  private loopMode: LoopMode = 'off';
  private volume: number;
  private muted = false;

  private baseOffsetMs = 0;
  private segmentStartedAt: number | null = null;
  private pausedAt: number | null = null;
  private totalPausedMs = 0;

  private playbackGeneration = 0;
  private suppressPlayerIdle = false;
  private consecutiveFailures = 0;
  private retriedCurrentTrack = false;
  private pausedForEmptyVc = false;

  private prewarmed: { uid: string; target: ResolvedPlaybackTarget; cachedAt: number } | null =
    null;
  private prewarmInFlight: {
    uid: string;
    promise: Promise<ResolvedPlaybackTarget>;
    abort: AbortController;
  } | null = null;
  private prewarmTimer: NodeJS.Timeout | null = null;

  private prerolledFfmpeg: {
    uid: string;
    target: ResolvedPlaybackTarget;
    handle: FfmpegPipelineHandle;
    spawnedAt: number;
  } | null = null;
  private prerollTimer: NodeJS.Timeout | null = null;

  private idleTimer: NodeJS.Timeout | null = null;
  private emptyVcTimer: NodeJS.Timeout | null = null;

  private mutationChain: Promise<void> = Promise.resolve();
  private uiChain: Promise<void> = Promise.resolve();
  private readonly prewarmSettleDelayMs: number;
  private readonly prerollLeadMs: number;
  private readonly spawnFfmpegImpl: typeof spawnFfmpegPipeline;
  private readonly joinVoiceImpl: (target: VoiceJoinTarget) => VoiceConnection;

  public constructor(private readonly deps: GuildAudioControllerDeps) {
    this.guildId = deps.guildId;
    this.volume = this.loadSettings().defaultVolume;
    this.prewarmSettleDelayMs = deps.prewarmSettleDelayMs ?? DEFAULT_PREWARM_SETTLE_DELAY_MS;
    this.prerollLeadMs = deps.prerollLeadMs ?? DEFAULT_PREROLL_LEAD_MS;
    this.spawnFfmpegImpl = deps.spawnFfmpeg ?? spawnFfmpegPipeline;
    this.joinVoiceImpl =
      deps.joinVoice ??
      ((target) =>
        joinVoiceChannel({
          channelId: target.channelId,
          guildId: target.guildId,
          adapterCreator: target.adapterCreator,
          selfDeaf: true,
        }));

    this.player =
      deps.createPlayer?.() ??
      createAudioPlayer({
        behaviors: {
          noSubscriber: NoSubscriberBehavior.Pause,
        },
      });

    this.attachPlayerListeners();
  }

  private loadSettings(): GuildSettingsRow {
    return getGuildSettings(this.deps.db, this.guildId);
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationChain.then(task, task);
    this.mutationChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Dispatch Discord UI callbacks outside the playback mutex so REST latency or rate limits
   * never stall slash commands or audio transitions.
   */
  private emitUi(label: string, task: () => Promise<void> | void): void {
    this.uiChain = this.uiChain
      .then(async () => {
        await task();
      })
      .catch((error: unknown) => {
        this.deps.logger.warn({ guildId: this.guildId, label, err: error }, 'UI callback failed');
      });
  }

  private abortPendingResolution(): void {
    if (this.activeResolveAbort) {
      this.activeResolveAbort.abort();
      this.activeResolveAbort = null;
    }
  }

  private attachPlayerListeners(): void {
    this.player.on(AudioPlayerStatus.Playing, (_oldState, newState) => {
      if (newState.resource === this.currentResource) {
        this.consecutiveFailures = 0;
      }
    });

    this.player.on(AudioPlayerStatus.Idle, (oldState) => {
      if (this.suppressPlayerIdle) {
        return;
      }
      // Ignore late Idle events from a previous skipped/reaped AudioResource.
      if (
        oldState.status !== AudioPlayerStatus.Idle &&
        oldState.resource !== this.currentResource
      ) {
        return;
      }
      const capturedGen = this.playbackGeneration;
      const playedMs = 'playbackDuration' in oldState ? oldState.playbackDuration : 0;
      const failedBeforeAudio =
        oldState.status === AudioPlayerStatus.Buffering ||
        (oldState.status === AudioPlayerStatus.Playing && oldState.playbackDuration === 0);

      if (!this.currentTrack || this.state === 'DISCONNECTED' || this.state === 'IDLE') {
        return;
      }
      void this.runExclusive(async () => {
        if (capturedGen !== this.playbackGeneration || !this.currentTrack) {
          return;
        }
        const resumedPastEnd =
          failedBeforeAudio &&
          this.retriedCurrentTrack &&
          this.baseOffsetMs > 0 &&
          this.currentTrack.origin === 'spotify';
        if (failedBeforeAudio && !resumedPastEnd) {
          const stderr = this.activeFfmpeg?.getRecentStderr();
          const detail = stderr
            ? `Audio stream ended before playback started: ${stderr}`
            : 'Audio stream ended before playback started.';
          await this.handleTrackError(
            new PlaybackError(detail, 'Audio stream ended unexpectedly before playback began.'),
          );
          return;
        }
        if (!failedBeforeAudio && this.wasStreamCutOff(playedMs)) {
          if (playedMs >= RETRY_RESET_PLAYBACK_MS) {
            this.retriedCurrentTrack = false;
          }
          await this.handleTrackError(
            new PlaybackError(
              'Audio stream was cut off before the track ended',
              'The audio stream was cut off before the track ended.',
            ),
          );
          return;
        }
        await this.handleTrackFinished();
      }).catch((error: unknown) => {
        this.deps.logger.error(
          { guildId: this.guildId, err: error },
          'Unhandled error in track finish handler',
        );
      });
    });

    this.player.on('error', (error) => {
      if (error.resource && error.resource !== this.currentResource) {
        return;
      }
      const capturedGen = this.playbackGeneration;
      this.deps.logger.warn(
        { guildId: this.guildId, err: error },
        'AudioPlayer emitted playback error',
      );
      void this.runExclusive(async () => {
        if (capturedGen !== this.playbackGeneration || !this.currentTrack) {
          return;
        }
        await this.handleTrackError(error);
      }).catch((handlerErr: unknown) => {
        this.deps.logger.error(
          { guildId: this.guildId, err: handlerErr },
          'Unhandled error in playback error handler',
        );
      });
    });
  }

  /** FFmpeg exits cleanly when a remote stream drops, so compare the audio played to the track length. */
  private wasStreamCutOff(playedMs: number): boolean {
    const track = this.currentTrack;
    if (!track || track.playbackSource !== 'youtube' || track.isLive || track.durationMs <= 0) {
      return false;
    }
    if (track.durationMs - this.baseOffsetMs - playedMs <= PREMATURE_END_TOLERANCE_MS) {
      return false;
    }
    // Spotify durations can differ from the matched video, so those also need FFmpeg evidence.
    return (
      track.origin === 'youtube' ||
      STREAM_FAILURE_PATTERN.test(this.activeFfmpeg?.getRecentStderr() ?? '')
    );
  }

  public getVoiceChannelId(): string | null {
    return this.voiceChannelId;
  }

  public getState(): ControllerState {
    return this.state;
  }

  public getPositionMs(): number {
    if (!this.currentTrack) return 0;
    if (this.segmentStartedAt === null) return this.baseOffsetMs;
    const referenceNow = this.pausedAt ?? Date.now();
    const elapsed = Math.max(0, referenceNow - this.segmentStartedAt - this.totalPausedMs);
    const total = this.baseOffsetMs + elapsed;
    if (this.currentTrack.durationMs > 0 && !this.currentTrack.isLive) {
      return Math.min(total, this.currentTrack.durationMs);
    }
    return total;
  }

  public getSnapshot(): ControllerSnapshot {
    return {
      guildId: this.guildId,
      state: this.state,
      voiceChannelId: this.voiceChannelId,
      textChannelId: this.textChannelId,
      currentTrack: this.currentTrack ? { ...this.currentTrack } : null,
      queue: this.queue.map((track) => ({ ...track })),
      previousCount: this.previousTracks.length,
      loopMode: this.loopMode,
      volume: this.volume,
      isMuted: this.muted,
      positionMs: this.getPositionMs(),
      isPaused: this.state === 'PAUSED',
      sessionDjUserId: this.sessionDjUserId,
    };
  }

  public connect(target: VoiceJoinTarget, textChannelId: string): Promise<void> {
    return this.runExclusive(async () => {
      this.textChannelId = textChannelId;

      if (this.connection && this.voiceChannelId === target.channelId) {
        const status = this.connection.state.status;
        if (status === VoiceConnectionStatus.Ready) {
          return;
        }
        if (
          status === VoiceConnectionStatus.Signalling ||
          status === VoiceConnectionStatus.Connecting
        ) {
          try {
            await entersState(this.connection, VoiceConnectionStatus.Ready, 15_000);
            this.connection.subscribe(this.player);
            if (this.state === 'CONNECTING') {
              this.state = 'IDLE';
              this.startIdleTimer();
            }
            return;
          } catch (readyErr: unknown) {
            this.deps.logger.debug(
              { guildId: this.guildId, err: readyErr },
              'Existing in-progress voice connection timed out; reconnecting cleanly',
            );
            this.teardownConnectionOnly();
          }
        }
      }

      if (this.connection) {
        this.teardownConnectionOnly();
      }

      this.state = 'CONNECTING';
      const connection = this.joinVoiceImpl(target);
      this.connection = connection;
      this.voiceChannelId = target.channelId;

      connection.on(VoiceConnectionStatus.Disconnected, () => {
        void this.handleVoiceDisconnected(connection);
      });

      connection.on(VoiceConnectionStatus.Destroyed, () => {
        if (this.connection === connection) {
          this.connection = null;
          this.voiceChannelId = null;
        }
      });

      try {
        await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
      } catch (error: unknown) {
        this.teardownConnectionOnly();
        this.state = 'DISCONNECTED';
        throw new PlaybackError(
          `Voice connection failed to reach Ready in guild ${this.guildId}`,
          'Could not connect to your voice channel (check bot Connect/Speak permissions and DAVE voice support).',
          'VOICE_CONNECTION_FAILED',
          error,
        );
      }

      connection.subscribe(this.player);
      this.state = 'IDLE';
      this.startIdleTimer();
    });
  }

  private async handleVoiceDisconnected(connection: VoiceConnection): Promise<void> {
    try {
      // Distinguish transient Discord voice-server migration from an actual kick/disconnect.
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch (disconnectErr: unknown) {
      this.abortPendingResolution();
      await this.runExclusive(async () => {
        if (this.connection !== connection) return;
        this.deps.logger.info(
          { guildId: this.guildId, err: disconnectErr },
          'Voice connection disconnected; cleaning up guild controller',
        );
        this.cleanupAllResources();
        this.state = 'DISCONNECTED';
        this.emitUi('onDisconnect', () =>
          this.deps.callbacks?.onDisconnect?.(this.guildId, 'Disconnected from voice channel.'),
        );
      });
    }
  }

  public enqueue(
    tracks: TrackRef[],
    options: { playNext?: boolean; textChannelId?: string } = {},
  ): Promise<{ added: number; dropped: number; startedNow: boolean; startFailed: boolean }> {
    return this.runExclusive(async () => {
      if (options.textChannelId) {
        this.textChannelId = options.textChannelId;
      }
      const settings = this.loadSettings();
      const remainingSlots = Math.max(0, settings.maxQueueSize - this.queue.length);

      if (remainingSlots === 0 && this.currentTrack) {
        throw new PlaybackError(
          `Guild ${this.guildId} queue reached max size ${settings.maxQueueSize}`,
          `The queue is full (max ${settings.maxQueueSize} tracks).`,
        );
      }

      // If idle, the first track starts immediately and doesn't consume a waiting slot.
      const startsImmediately = this.currentTrack === null;
      const allowance = startsImmediately ? remainingSlots + 1 : remainingSlots;
      const accepted = tracks.slice(0, allowance);
      const dropped = tracks.length - accepted.length;

      if (accepted.length === 0) {
        return { added: 0, dropped, startedNow: false, startFailed: false };
      }

      this.clearIdleTimer();

      if (startsImmediately) {
        const requested = accepted[0]!;
        this.sessionDjUserId ??= requested.requestedBy;
        // Tracks can still be waiting here after the failure circuit breaker stopped playback.
        this.queue = options.playNext ? [...accepted, ...this.queue] : [...this.queue, ...accepted];
        const first = this.queue.shift()!;
        await this.startTrack(first, 0);
        const isPlayingFirst =
          this.getState() === 'PLAYING' && this.currentTrack?.uid === first.uid;
        return {
          added: accepted.length,
          dropped,
          startedNow: isPlayingFirst && first.uid === requested.uid,
          startFailed: !isPlayingFirst && first.uid === requested.uid,
        };
      }

      if (options.playNext) {
        this.queue.unshift(...accepted);
        this.invalidatePrewarm();
      } else {
        this.queue.push(...accepted);
      }

      this.schedulePrewarmIfEligible();
      return { added: accepted.length, dropped, startedNow: false, startFailed: false };
    });
  }

  public pause(): Promise<boolean> {
    return this.runExclusive(async () => {
      if (this.state !== 'PLAYING') return false;
      const paused = this.player.pause(true);
      if (paused) {
        this.state = 'PAUSED';
        this.pausedAt = Date.now();
        // Reap any open pre-rolled FFmpeg process while paused so HTTP sockets don't sit idle,
        // while keeping resolved URL cache intact for instant resume/skip.
        this.clearPrerolledFfmpeg();
        this.clearPrewarmTimer();
        const snap = this.getSnapshot();
        this.emitUi('onTrackStateChange', () =>
          this.deps.callbacks?.onTrackStateChange?.(this.guildId, snap),
        );
      }
      return paused;
    });
  }

  public resume(): Promise<boolean> {
    return this.runExclusive(async () => {
      if (this.state === 'IDLE' && !this.currentTrack) {
        const next = this.queue.shift();
        if (!next) return false;
        await this.startTrack(next, 0);
        return true;
      }
      if (this.state !== 'PAUSED') return false;
      const resumed = this.player.unpause();
      if (resumed) {
        if (this.pausedAt !== null) {
          this.totalPausedMs += Math.max(0, Date.now() - this.pausedAt);
          this.pausedAt = null;
        }
        this.state = 'PLAYING';
        this.schedulePrewarmIfEligible();
        const snap = this.getSnapshot();
        this.emitUi('onTrackStateChange', () =>
          this.deps.callbacks?.onTrackStateChange?.(this.guildId, snap),
        );
      }
      return resumed;
    });
  }

  private pushPreviousTrack(track: TrackRef): void {
    this.previousTracks.push(track);
    if (this.previousTracks.length > MAX_PREVIOUS_TRACKS) {
      this.previousTracks.shift();
    }
  }

  /** With queue loop on, skipped tracks go to the back unless `discard` is set. */
  public skip(
    count = 1,
    options: { keepPlayingIfEmpty?: boolean; discard?: boolean } = {},
  ): Promise<{ skippedCount: number; nextTrack: TrackRef | null }> {
    if (!options.keepPlayingIfEmpty) {
      this.abortPendingResolution();
    }
    return this.runExclusive(async () => {
      if (!this.currentTrack) {
        const waiting = this.queue.shift();
        if (!waiting) return { skippedCount: 0, nextTrack: null };
        await this.startTrack(waiting, 0);
        return { skippedCount: 0, nextTrack: this.currentTrack };
      }
      if (options.keepPlayingIfEmpty && this.queue.length === 0) {
        return { skippedCount: 0, nextTrack: null };
      }

      const outgoing = this.currentTrack;
      const safeCount = Math.max(1, Math.trunc(count));
      const dropFromQueue = Math.min(this.queue.length, safeCount - 1);
      const droppedTracks = dropFromQueue > 0 ? this.queue.splice(0, dropFromQueue) : [];

      this.pushPreviousTrack(outgoing);
      for (const dropped of droppedTracks) {
        this.pushPreviousTrack(dropped);
      }
      if (this.loopMode === 'queue' && !options.discard) {
        this.queue.push(outgoing, ...droppedTracks);
      }

      const next = this.queue.shift() ?? null;
      this.deps.logger.debug(
        {
          guildId: this.guildId,
          skippedTitle: outgoing.title,
          nextTitle: next?.title ?? null,
          remainingQueue: this.queue.length,
        },
        'Processing skip request',
      );

      if (!next) {
        this.invalidatePrewarm();
        this.stopActivePlayback();
        this.currentTrack = null;
        this.state = 'IDLE';
        this.startIdleTimer();
        const snap = this.getSnapshot();
        this.emitUi('onTrackStateChange', () =>
          this.deps.callbacks?.onTrackStateChange?.(this.guildId, snap),
        );
        return { skippedCount: 1 + dropFromQueue, nextTrack: null };
      }

      await this.startTrack(next, 0);
      return { skippedCount: 1 + dropFromQueue, nextTrack: this.currentTrack };
    });
  }

  public previous(): Promise<TrackRef | null> {
    return this.runExclusive(async () => {
      if (!this.currentTrack || this.previousTracks.length === 0) {
        return null;
      }

      const prev = this.previousTracks.pop()!;
      const outgoing = this.currentTrack;
      // Queue loop already re-added the previous track to the back of the queue.
      this.queue = [outgoing, ...this.queue.filter((track) => track.uid !== prev.uid)];
      this.invalidatePrewarm(prev.uid);
      await this.startTrack(prev, 0);
      return this.currentTrack;
    });
  }

  public replayCurrent(): Promise<void> {
    this.abortPendingResolution();
    return this.runExclusive(async () => {
      if (!this.currentTrack) {
        throw new PlaybackError('No active track to replay', 'Nothing is currently playing.');
      }
      if (this.currentTrack.isLive) {
        throw new PlaybackError('Cannot replay livestream', 'Cannot replay a live stream.');
      }
      this.clearPrerolledFfmpeg();
      const track = this.currentTrack;
      await this.startTrack(track, 0);
    });
  }

  public seek(targetMs: number): Promise<void> {
    this.abortPendingResolution();
    return this.runExclusive(async () => {
      if (!this.currentTrack) {
        throw new PlaybackError('Seek called while idle', 'Nothing is currently playing.');
      }
      if (this.currentTrack.isLive) {
        throw new PlaybackError('Seek called on livestream', 'Cannot seek inside a live stream.');
      }
      if (
        targetMs < 0 ||
        (this.currentTrack.durationMs > 0 && targetMs >= this.currentTrack.durationMs)
      ) {
        throw new PlaybackError(
          `Seek offset ${targetMs}ms out of bounds`,
          'Seek timestamp is outside the track duration.',
        );
      }
      this.clearPrerolledFfmpeg();
      const track = this.currentTrack;
      await this.startTrack(track, targetMs);
    });
  }

  public setVolume(level: number): Promise<number> {
    return this.runExclusive(async () => {
      const clamped = Math.max(1, Math.min(150, Math.round(level)));
      this.volume = clamped;
      this.muted = false;
      this.currentResource?.volume?.setVolumeLogarithmic(clamped / 100);
      const snap = this.getSnapshot();
      this.emitUi('onTrackStateChange', () =>
        this.deps.callbacks?.onTrackStateChange?.(this.guildId, snap),
      );
      return clamped;
    });
  }

  public adjustVolume(delta: number): Promise<{ volume: number; isMuted: boolean }> {
    return this.runExclusive(async () => {
      const clamped = Math.max(1, Math.min(150, Math.round(this.volume + delta)));
      this.volume = clamped;
      this.muted = false;
      this.currentResource?.volume?.setVolumeLogarithmic(clamped / 100);
      const snap = this.getSnapshot();
      this.emitUi('onTrackStateChange', () =>
        this.deps.callbacks?.onTrackStateChange?.(this.guildId, snap),
      );
      return { volume: this.volume, isMuted: this.muted };
    });
  }

  public toggleMute(): Promise<{ volume: number; isMuted: boolean }> {
    return this.runExclusive(async () => {
      this.muted = !this.muted;
      this.currentResource?.volume?.setVolumeLogarithmic(this.muted ? 0 : this.volume / 100);
      const snap = this.getSnapshot();
      this.emitUi('onTrackStateChange', () =>
        this.deps.callbacks?.onTrackStateChange?.(this.guildId, snap),
      );
      return { volume: this.volume, isMuted: this.muted };
    });
  }

  public setLoopMode(mode: LoopMode): Promise<LoopMode> {
    return this.runExclusive(async () => {
      this.loopMode = mode;
      if (mode === 'track') {
        this.clearPrerolledFfmpeg();
      } else {
        this.schedulePrewarmIfEligible();
      }
      const snap = this.getSnapshot();
      this.emitUi('onTrackStateChange', () =>
        this.deps.callbacks?.onTrackStateChange?.(this.guildId, snap),
      );
      return mode;
    });
  }

  public cycleLoopMode(): Promise<LoopMode> {
    const order: LoopMode[] = ['off', 'track', 'queue'];
    const next = order[(order.indexOf(this.loopMode) + 1) % order.length] ?? 'off';
    return this.setLoopMode(next);
  }

  public shuffle(): Promise<number> {
    return this.runExclusive(async () => {
      for (let i = this.queue.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        const temp = this.queue[i]!;
        this.queue[i] = this.queue[j]!;
        this.queue[j] = temp;
      }
      this.invalidatePrewarm(this.queue[0]?.uid);
      this.schedulePrewarmIfEligible();
      return this.queue.length;
    });
  }

  public removeAt(oneBasedIndex: number): Promise<TrackRef> {
    return this.runExclusive(async () => {
      const idx = oneBasedIndex - 1;
      if (idx < 0 || idx >= this.queue.length) {
        throw new PlaybackError(
          `Queue index ${oneBasedIndex} out of bounds`,
          `Invalid queue position. Enter a number between 1 and ${this.queue.length}.`,
        );
      }
      const [removed] = this.queue.splice(idx, 1);
      if (idx === 0) {
        this.invalidatePrewarm(this.queue[0]?.uid);
        this.schedulePrewarmIfEligible();
      }
      return removed!;
    });
  }

  public move(fromOneBased: number, toOneBased: number): Promise<TrackRef> {
    return this.runExclusive(async () => {
      const from = fromOneBased - 1;
      const to = toOneBased - 1;
      if (from < 0 || from >= this.queue.length || to < 0 || to >= this.queue.length) {
        throw new PlaybackError(
          `Queue move (${fromOneBased} -> ${toOneBased}) out of bounds`,
          `Positions must be between 1 and ${this.queue.length}.`,
        );
      }
      const [item] = this.queue.splice(from, 1);
      this.queue.splice(to, 0, item!);
      if (from === 0 || to === 0) {
        this.invalidatePrewarm(this.queue[0]?.uid);
        this.schedulePrewarmIfEligible();
      }
      return item!;
    });
  }

  public clearQueue(): Promise<number> {
    return this.runExclusive(async () => {
      const count = this.queue.length;
      this.queue = [];
      this.invalidatePrewarm();
      return count;
    });
  }

  public stop(): Promise<void> {
    this.abortPendingResolution();
    return this.runExclusive(async () => {
      this.cleanupAllResources();
      this.state = 'DISCONNECTED';
      this.emitUi('onDisconnect', () =>
        this.deps.callbacks?.onDisconnect?.(this.guildId, 'Playback stopped.'),
      );
    });
  }

  public handleVoiceChannelOccupancy(humanCount: number): void {
    const settings = this.loadSettings();
    if (humanCount > 0) {
      if (this.emptyVcTimer) {
        clearTimeout(this.emptyVcTimer);
        this.emptyVcTimer = null;
        if (this.pausedForEmptyVc) {
          this.pausedForEmptyVc = false;
          void this.resume().catch((err: unknown) => {
            this.deps.logger.debug(
              { guildId: this.guildId, err },
              'Failed to auto-resume on user rejoin',
            );
          });
        }
      }
      return;
    }

    if (this.emptyVcTimer || this.state === 'DISCONNECTED') {
      return;
    }

    if (this.state === 'PLAYING') {
      this.pausedForEmptyVc = true;
      void this.pause().catch((err: unknown) => {
        this.deps.logger.debug({ guildId: this.guildId, err }, 'Failed to auto-pause on empty VC');
      });
    }

    const timeoutMs = Math.max(5, settings.emptyVcTimeoutSec) * 1000;
    this.emptyVcTimer = setTimeout(() => {
      this.emptyVcTimer = null;
      this.abortPendingResolution();
      void this.runExclusive(async () => {
        if (this.state === 'DISCONNECTED') return;
        const noticeChannel = this.textChannelId;
        this.cleanupAllResources();
        this.state = 'DISCONNECTED';
        this.emitUi('onNotice', () =>
          this.deps.callbacks?.onNotice?.(
            this.guildId,
            noticeChannel,
            'Voice channel was empty. Disconnected cleanly.',
          ),
        );
        this.emitUi('onDisconnect', () =>
          this.deps.callbacks?.onDisconnect?.(this.guildId, 'Empty voice channel timeout.'),
        );
      }).catch((err: unknown) => {
        this.deps.logger.error({ guildId: this.guildId, err }, 'Empty VC disconnect failed');
      });
    }, timeoutMs);
    this.emptyVcTimer.unref();
  }

  public updateVoiceChannelId(newChannelId: string | null): void {
    this.voiceChannelId = newChannelId;
  }

  public refreshIdleTimerIfIdle(): void {
    if (this.state === 'IDLE' && this.currentTrack === null) {
      this.startIdleTimer();
    }
  }

  public destroy(): void {
    this.abortPendingResolution();
    this.cleanupAllResources();
    this.state = 'DISCONNECTED';
  }

  public disconnect(reason: string): void {
    this.destroy();
    this.emitUi('onDisconnect', () => this.deps.callbacks?.onDisconnect?.(this.guildId, reason));
  }

  private async startTrack(track: TrackRef, seekMs: number, isRetry = false): Promise<void> {
    // Keep pre-warmed URL or pre-rolled FFmpeg handle if it already matches the track we are starting.
    const preserveUid = !isRetry && seekMs === 0 ? track.uid : undefined;
    this.stopActivePlayback(preserveUid);
    this.clearIdleTimer();
    this.state = 'RESOLVING';
    this.currentTrack = track;
    if (!isRetry) {
      this.retriedCurrentTrack = false;
    }

    const gen = this.playbackGeneration;
    const settings = this.loadSettings();

    // Fast path 1: Stage B pre-rolled FFmpeg pipeline already buffered PCM for this exact track (<50ms hand-off).
    let ffmpeg: FfmpegPipelineHandle | null = null;
    let target: ResolvedPlaybackTarget | null = null;

    if (!isRetry && seekMs === 0 && this.prerolledFfmpeg?.uid === track.uid) {
      const prerolled = this.prerolledFfmpeg;
      this.prerolledFfmpeg = null;
      if (prerolled.handle.isAlive() && Date.now() - prerolled.spawnedAt < PREROLL_MAX_AGE_MS) {
        prerolled.handle.elevatePriority();
        ffmpeg = prerolled.handle;
        target = prerolled.target;
        this.prewarmed = null;
        this.deps.logger.debug(
          { guildId: this.guildId, track: track.title },
          'Handed off pre-rolled FFmpeg pipeline for gapless track start',
        );
      } else {
        prerolled.handle.reap();
      }
    }

    if (!target) {
      const resolveAbort = new AbortController();
      this.activeResolveAbort = resolveAbort;

      try {
        if (
          !isRetry &&
          this.prewarmed &&
          this.prewarmed.uid === track.uid &&
          Date.now() - this.prewarmed.cachedAt < PREWARM_MAX_AGE_MS
        ) {
          // Fast path 2: Stage A URL/match already cached in memory (0ms yt-dlp wait).
          target = this.prewarmed.target;
          this.prewarmed = null;
        } else if (!isRetry && this.prewarmInFlight && this.prewarmInFlight.uid === track.uid) {
          // Fast path 3: Reuse in-flight Stage A yt-dlp lookup instead of restarting from scratch.
          const inflight = this.prewarmInFlight;
          try {
            target = await raceWithAbort(inflight.promise, resolveAbort.signal);
            if (this.prewarmed?.uid === track.uid) {
              this.prewarmed = null;
            }
          } catch (inflightErr: unknown) {
            if (resolveAbort.signal.aborted) {
              throw inflightErr;
            }
            // Background Stage A failed; retry cleanly with high priority.
            target = await this.deps.router.resolvePlayableTarget(track, {
              signal: resolveAbort.signal,
              priority: 'high',
              forceFresh: false,
            });
          }
        } else {
          target = await this.deps.router.resolvePlayableTarget(track, {
            signal: resolveAbort.signal,
            priority: 'high',
            forceFresh: isRetry,
          });
        }
      } catch (error: unknown) {
        if (this.activeResolveAbort === resolveAbort) {
          this.activeResolveAbort = null;
        }
        if (
          resolveAbort.signal.aborted ||
          gen !== this.playbackGeneration ||
          this.getState() === 'DISCONNECTED'
        ) {
          return;
        }
        this.deps.logger.warn(
          { guildId: this.guildId, track: track.title, err: error },
          'Failed to resolve playback target for track',
        );
        this.handleTrackFailureAndScheduleNext(track, error);
        return;
      }

      if (this.activeResolveAbort === resolveAbort) {
        this.activeResolveAbort = null;
      }

      if (
        resolveAbort.signal.aborted ||
        gen !== this.playbackGeneration ||
        this.getState() === 'DISCONNECTED'
      ) {
        return;
      }
    }

    const resolvedTrack = target.track;
    this.currentTrack = resolvedTrack;

    if (!ffmpeg) {
      try {
        ffmpeg = this.spawnFfmpegImpl(
          this.deps.ffmpegPath,
          {
            input: target.kind === 'local' ? target.filePath : target.streamUrl,
            isHttp: target.kind === 'youtube',
            seekMs,
            replaygainDb: target.kind === 'local' ? target.replaygainTrackDb : null,
            normalizeAudio: settings.normalizeAudio,
            priority: 'above_normal',
          },
          this.deps.logger,
        );
      } catch (error: unknown) {
        this.handleTrackFailureAndScheduleNext(resolvedTrack, error);
        return;
      }
    }

    this.activeFfmpeg = ffmpeg;
    const resource = createAudioResource<TrackRef>(ffmpeg.stdout, {
      inputType: StreamType.Raw,
      inlineVolume: true,
      metadata: resolvedTrack,
    });
    resource.volume?.setVolumeLogarithmic(this.muted ? 0 : this.volume / 100);
    this.currentResource = resource;

    this.baseOffsetMs = seekMs;
    this.segmentStartedAt = Date.now();
    this.pausedAt = null;
    this.totalPausedMs = 0;
    this.state = 'PLAYING';

    this.player.play(resource);

    if (!isRetry && seekMs === 0) {
      try {
        recordPlayHistory(this.deps.db, this.deps.sqlite, {
          guildId: this.guildId,
          sourceType: resolvedTrack.playbackSource,
          originType: resolvedTrack.origin,
          sourceId:
            resolvedTrack.playbackSource === 'local'
              ? String(resolvedTrack.localTrackId ?? '')
              : (resolvedTrack.youtubeVideoId ?? resolvedTrack.spotifyTrackId ?? ''),
          title: resolvedTrack.title,
          artist: resolvedTrack.artist,
          durationMs: resolvedTrack.durationMs,
          requestedBy: resolvedTrack.requestedBy,
        });
      } catch (dbErr: unknown) {
        this.deps.logger.warn(
          { guildId: this.guildId, err: dbErr },
          'Failed to record play history',
        );
      }
    }

    this.schedulePrewarmIfEligible();

    const snap = this.getSnapshot();
    const announceChannel = this.textChannelId;
    if (settings.announceTracks && !isRetry && seekMs === 0) {
      this.emitUi('onTrackStart', () =>
        this.deps.callbacks?.onTrackStart?.(this.guildId, announceChannel, snap),
      );
    } else {
      this.emitUi('onTrackStateChange', () =>
        this.deps.callbacks?.onTrackStateChange?.(this.guildId, snap),
      );
    }
  }

  private async handleTrackFinished(): Promise<void> {
    this.consecutiveFailures = 0;
    const finished = this.currentTrack;

    if (finished && this.loopMode === 'track') {
      await this.startTrack(finished, 0);
      return;
    }

    if (finished) {
      this.pushPreviousTrack(finished);
    }

    if (finished && this.loopMode === 'queue') {
      this.queue.push(finished);
    }

    const next = this.queue.shift() ?? null;
    if (!next) {
      this.invalidatePrewarm();
      this.stopActivePlayback();
      this.currentTrack = null;
      this.state = 'IDLE';
      this.startIdleTimer();
      const snap = this.getSnapshot();
      this.emitUi('onTrackStateChange', () =>
        this.deps.callbacks?.onTrackStateChange?.(this.guildId, snap),
      );
      return;
    }

    this.state = 'TRANSITIONING';
    await this.startTrack(next, 0);
  }

  private async handleTrackError(error: unknown): Promise<void> {
    const failed = this.currentTrack;
    if (!failed) return;

    const resumePosition = this.getPositionMs();
    const stderr = this.activeFfmpeg?.getRecentStderr();
    this.deps.logger.warn(
      { guildId: this.guildId, track: failed.title, resumePosition, stderr, err: error },
      'Track playback error encountered',
    );

    // Retry YouTube streams once from last known playback offset with a freshly extracted URL.
    if (failed.playbackSource === 'youtube' && !failed.isLive && !this.retriedCurrentTrack) {
      this.retriedCurrentTrack = true;
      this.invalidatePrewarm();
      await this.startTrack(failed, resumePosition, true);
      return;
    }

    this.handleTrackFailureAndScheduleNext(failed, error);
  }

  private handleTrackFailureAndScheduleNext(track: TrackRef, error: unknown): void {
    this.stopActivePlayback();
    this.consecutiveFailures += 1;

    const reason = error instanceof AbelError ? error.userMessage : formatUnknownError(error);
    const noticeChannel = this.textChannelId;

    if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      this.consecutiveFailures = 0;
      this.invalidatePrewarm();
      this.currentTrack = null;
      this.state = 'IDLE';
      this.startIdleTimer();
      const snap = this.getSnapshot();
      this.emitUi('onNotice', () =>
        this.deps.callbacks?.onNotice?.(
          this.guildId,
          noticeChannel,
          `Stopped advancing after ${MAX_CONSECUTIVE_FAILURES} consecutive playback failures (last error on **${track.title}**: ${reason}).${this.queue.length > 0 ? ' Use `/resume` to continue the queue.' : ''}`,
        ),
      );
      this.emitUi('onTrackStateChange', () =>
        this.deps.callbacks?.onTrackStateChange?.(this.guildId, snap),
      );
      return;
    }

    this.emitUi('onNotice', () =>
      this.deps.callbacks?.onNotice?.(
        this.guildId,
        noticeChannel,
        `Skipped **${track.title}** due to playback error: ${reason}`,
      ),
    );

    const next = this.queue.shift() ?? null;
    if (!next) {
      this.invalidatePrewarm();
      this.currentTrack = null;
      this.state = 'IDLE';
      this.startIdleTimer();
      const snap = this.getSnapshot();
      this.emitUi('onTrackStateChange', () =>
        this.deps.callbacks?.onTrackStateChange?.(this.guildId, snap),
      );
      return;
    }

    // Advance on a separate mutex turn so an incoming /stop or /skip can preempt failure cascades.
    this.currentTrack = next;
    this.state = 'TRANSITIONING';
    const capturedGen = this.playbackGeneration;
    void this.runExclusive(async () => {
      if (capturedGen !== this.playbackGeneration || this.state === 'DISCONNECTED') {
        return;
      }
      await this.startTrack(next, 0);
    }).catch((advanceErr: unknown) => {
      this.deps.logger.error(
        { guildId: this.guildId, err: advanceErr },
        'Failed advancing queue after track error',
      );
    });
  }

  /**
   * Stage A: Eagerly resolve queue[0]'s playable URL/local path shortly after playback stabilizes
   * so both natural hand-offs and mid-track /skip never wait on yt-dlp.
   */
  private schedulePrewarmIfEligible(): void {
    this.clearPrewarmTimer();
    const current = this.currentTrack;
    const next = this.queue[0];
    if (!current || !next || this.state !== 'PLAYING' || this.loopMode === 'track') {
      return;
    }

    if (this.prerolledFfmpeg?.uid === next.uid && this.prerolledFfmpeg.handle.isAlive()) {
      return;
    }

    if (
      this.prewarmed?.uid === next.uid &&
      Date.now() - this.prewarmed.cachedAt < PREWARM_MAX_AGE_MS
    ) {
      this.schedulePrerollIfEligible(this.prewarmed.target);
      return;
    }

    if (this.prewarmInFlight?.uid === next.uid) {
      return;
    }

    const capturedGen = this.playbackGeneration;
    const targetTrack = next;

    this.prewarmTimer = setTimeout(() => {
      this.prewarmTimer = null;
      if (
        capturedGen !== this.playbackGeneration ||
        this.state !== 'PLAYING' ||
        this.queue[0]?.uid !== targetTrack.uid
      ) {
        return;
      }

      const abort = new AbortController();
      const promise = this.deps.router.resolvePlayableTarget(targetTrack, {
        signal: abort.signal,
        priority: 'low',
      });
      this.prewarmInFlight = { uid: targetTrack.uid, promise, abort };

      void promise
        .then((resolved) => {
          if (this.prewarmInFlight?.promise === promise) {
            this.prewarmInFlight = null;
          }
          if (this.queue[0]?.uid !== targetTrack.uid || this.state === 'DISCONNECTED') {
            return;
          }
          this.prewarmed = { uid: targetTrack.uid, target: resolved, cachedAt: Date.now() };
          this.queue[0] = resolved.track;
          this.schedulePrerollIfEligible(resolved);
        })
        .catch((err: unknown) => {
          if (this.prewarmInFlight?.promise === promise) {
            this.prewarmInFlight = null;
          }
          if (!abort.signal.aborted) {
            this.deps.logger.debug(
              { guildId: this.guildId, track: targetTrack.title, err },
              'Background Stage A pre-warm failed; will retry at playback time',
            );
          }
        });
    }, this.prewarmSettleDelayMs);
    this.prewarmTimer.unref();
  }

  /**
   * Stage B: Shortly before the active track ends, spawn queue[0]'s FFmpeg at below-normal
   * priority so its opening PCM frames are already buffered in RAM at hand-off (<50ms gap).
   */
  private schedulePrerollIfEligible(target: ResolvedPlaybackTarget): void {
    this.clearPrerollTimer();
    const current = this.currentTrack;
    if (
      !current ||
      current.isLive ||
      current.durationMs <= 0 ||
      this.state !== 'PLAYING' ||
      this.loopMode === 'track'
    ) {
      return;
    }
    if (this.queue[0]?.uid !== target.track.uid) {
      return;
    }
    if (this.prerolledFfmpeg?.uid === target.track.uid && this.prerolledFfmpeg.handle.isAlive()) {
      return;
    }

    const remainingMs = Math.max(0, current.durationMs - this.getPositionMs());
    const delayMs = Math.max(0, remainingMs - this.prerollLeadMs);
    const capturedGen = this.playbackGeneration;
    const targetUid = target.track.uid;

    this.prerollTimer = setTimeout(() => {
      this.prerollTimer = null;
      if (
        capturedGen !== this.playbackGeneration ||
        this.state !== 'PLAYING' ||
        this.loopMode === 'track' ||
        this.queue[0]?.uid !== targetUid
      ) {
        return;
      }

      this.clearPrerolledFfmpeg();
      const settings = this.loadSettings();

      try {
        const handle = this.spawnFfmpegImpl(
          this.deps.ffmpegPath,
          {
            input: target.kind === 'local' ? target.filePath : target.streamUrl,
            isHttp: target.kind === 'youtube',
            seekMs: 0,
            replaygainDb: target.kind === 'local' ? target.replaygainTrackDb : null,
            normalizeAudio: settings.normalizeAudio,
            priority: 'below_normal',
          },
          this.deps.logger,
        );
        this.prerolledFfmpeg = {
          uid: targetUid,
          target,
          handle,
          spawnedAt: Date.now(),
        };
      } catch (err: unknown) {
        this.deps.logger.debug(
          { guildId: this.guildId, track: target.track.title, err },
          'Stage B FFmpeg pre-roll failed; will spawn fresh at hand-off',
        );
      }
    }, delayMs);
    this.prerollTimer.unref();
  }

  private startIdleTimer(): void {
    this.clearIdleTimer();
    const settings = this.loadSettings();
    const timeoutSec = Math.max(10, settings.idleTimeoutSec);
    const timeoutMs = timeoutSec * 1000;
    const durationLabel =
      timeoutSec % 60 === 0
        ? `${timeoutSec / 60} ${timeoutSec === 60 ? 'minute' : 'minutes'}`
        : `${timeoutSec} seconds`;

    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.runExclusive(async () => {
        if (this.state !== 'IDLE' || this.currentTrack !== null) return;
        const noticeChannel = this.textChannelId;
        this.cleanupAllResources();
        this.state = 'DISCONNECTED';
        this.emitUi('onNotice', () =>
          this.deps.callbacks?.onNotice?.(
            this.guildId,
            noticeChannel,
            `No tracks were queued for ${durationLabel}. Left the voice channel.`,
          ),
        );
        this.emitUi('onDisconnect', () =>
          this.deps.callbacks?.onDisconnect?.(this.guildId, 'Idle timeout.'),
        );
      }).catch((err: unknown) => {
        this.deps.logger.error({ guildId: this.guildId, err }, 'Idle disconnect failed');
      });
    }, timeoutMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private clearPrewarmTimer(): void {
    if (this.prewarmTimer) {
      clearTimeout(this.prewarmTimer);
      this.prewarmTimer = null;
    }
  }

  private clearPrerollTimer(): void {
    if (this.prerollTimer) {
      clearTimeout(this.prerollTimer);
      this.prerollTimer = null;
    }
  }

  private clearPrerolledFfmpeg(): void {
    this.clearPrerollTimer();
    if (this.prerolledFfmpeg) {
      this.prerolledFfmpeg.handle.reap();
      this.prerolledFfmpeg = null;
    }
  }

  private invalidatePrewarm(preserveUid?: string): void {
    this.clearPrewarmTimer();
    this.clearPrerollTimer();
    if (this.prewarmInFlight && this.prewarmInFlight.uid !== preserveUid) {
      this.prewarmInFlight.abort.abort();
      this.prewarmInFlight = null;
    }
    if (this.prewarmed && this.prewarmed.uid !== preserveUid) {
      this.prewarmed = null;
    }
    if (this.prerolledFfmpeg && this.prerolledFfmpeg.uid !== preserveUid) {
      this.prerolledFfmpeg.handle.reap();
      this.prerolledFfmpeg = null;
    }
  }

  private stopActivePlayback(preserveNextUid?: string): void {
    this.abortPendingResolution();
    this.playbackGeneration += 1;
    this.pausedForEmptyVc = false;
    this.invalidatePrewarm(preserveNextUid);
    this.suppressPlayerIdle = true;
    try {
      this.player.stop(true);
    } finally {
      this.suppressPlayerIdle = false;
    }
    this.activeFfmpeg?.reap();
    this.activeFfmpeg = null;
    this.currentResource = null;
    this.segmentStartedAt = null;
    this.pausedAt = null;
    this.totalPausedMs = 0;
  }

  private teardownConnectionOnly(): void {
    if (this.connection) {
      try {
        if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
          this.connection.destroy();
        }
      } catch (error: unknown) {
        this.deps.logger.debug(
          { guildId: this.guildId, err: error },
          'Error destroying voice connection',
        );
      }
      this.connection = null;
    }
    this.voiceChannelId = null;
  }

  private cleanupAllResources(): void {
    this.clearIdleTimer();
    if (this.emptyVcTimer) {
      clearTimeout(this.emptyVcTimer);
      this.emptyVcTimer = null;
    }
    this.stopActivePlayback();
    this.currentTrack = null;
    this.queue = [];
    this.previousTracks = [];
    this.sessionDjUserId = null;
    this.teardownConnectionOnly();
  }
}
