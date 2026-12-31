import { spawn, type ChildProcessByStdio } from 'node:child_process';
import os from 'node:os';
import { PassThrough, type Readable } from 'node:stream';
import type { Logger } from 'pino';
import { PlaybackError } from '../errors.js';

const STDERR_RING_MAX_CHARS = 2048;
/** ~2.7s of 48kHz 16-bit stereo PCM (192 KB/s) to absorb CPU/disk spikes when queueing tracks. */
export const PCM_JITTER_BUFFER_BYTES = 512 * 1024;

export type FfmpegProcessPriority = 'above_normal' | 'below_normal';

export interface FfmpegOptions {
  input: string;
  isHttp: boolean;
  seekMs?: number;
  replaygainDb?: number | null;
  normalizeAudio?: boolean;
  priority?: FfmpegProcessPriority;
}

export interface FfmpegPipelineHandle {
  process: ChildProcessByStdio<null, Readable, Readable>;
  stdout: Readable;
  getRecentStderr: () => string;
  elevatePriority: () => void;
  reap: () => void;
  wasReaped: () => boolean;
  isAlive: () => boolean;
}

export function buildFfmpegArgs(options: FfmpegOptions): string[] {
  const args: string[] = ['-hide_banner', '-loglevel', 'error'];

  if (options.isHttp) {
    args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
  }

  if (options.seekMs && options.seekMs > 0) {
    args.push('-ss', (options.seekMs / 1000).toFixed(3));
  }

  args.push('-i', options.input, '-vn', '-sn', '-dn');

  if (
    options.normalizeAudio &&
    typeof options.replaygainDb === 'number' &&
    Number.isFinite(options.replaygainDb)
  ) {
    const clampedDb = Math.max(-24, Math.min(12, options.replaygainDb));
    args.push('-af', `volume=${clampedDb.toFixed(2)}dB`);
  }

  // Discord native PCM format: signed 16-bit little-endian, 48kHz, stereo
  args.push('-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1');
  return args;
}

function setFfmpegPriority(
  pid: number | undefined,
  level: FfmpegProcessPriority,
  logger: Logger,
): void {
  if (!pid) return;
  const osLevel =
    level === 'above_normal'
      ? os.constants.priority.PRIORITY_ABOVE_NORMAL
      : os.constants.priority.PRIORITY_BELOW_NORMAL;
  try {
    os.setPriority(pid, osLevel);
  } catch (priorityErr: unknown) {
    logger.debug({ pid, level, err: priorityErr }, 'Could not adjust FFmpeg process priority');
  }
}

export function spawnFfmpegPipeline(
  ffmpegPath: string,
  options: FfmpegOptions,
  logger: Logger,
): FfmpegPipelineHandle {
  const args = buildFfmpegArgs(options);
  let child: ChildProcessByStdio<null, Readable, Readable>;

  try {
    child = spawn(ffmpegPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error: unknown) {
    throw new PlaybackError(
      `Failed to spawn ffmpeg (${ffmpegPath})`,
      'Audio transcoder (`ffmpeg`) could not be started on the host.',
      'PLAYBACK_ERROR',
      error,
    );
  }

  setFfmpegPriority(child.pid, options.priority ?? 'above_normal', logger);

  const bufferedStdout = new PassThrough({ highWaterMark: PCM_JITTER_BUFFER_BYTES });
  child.stdout.pipe(bufferedStdout);

  let stderrRing = '';
  let reaped = false;
  let exited = false;
  let exitFailed = false;

  child.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stderrRing = (stderrRing + text).slice(-STDERR_RING_MAX_CHARS);
  });

  // Guard against EPIPE / premature stream closure crashes when skipping/stopping
  child.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (!reaped && err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      logger.debug({ err }, 'FFmpeg stdout stream error');
    }
  });

  bufferedStdout.on('error', (err: NodeJS.ErrnoException) => {
    if (!reaped && err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      logger.debug({ err }, 'FFmpeg jitter buffer stream error');
    }
  });

  child.stderr.on('error', (err: NodeJS.ErrnoException) => {
    if (!reaped) {
      logger.debug({ err }, 'FFmpeg stderr stream error');
    }
  });

  child.on('error', (err: Error) => {
    exited = true;
    exitFailed = true;
    if (!reaped) {
      logger.error({ err }, 'FFmpeg child process error');
    }
  });

  child.on('close', (code, signal) => {
    exited = true;
    if (code !== 0 && code !== null) {
      exitFailed = true;
    }
    if (!reaped && code !== 0 && code !== null) {
      logger.warn(
        { code, signal, stderr: stderrRing.trim() },
        'FFmpeg exited unexpectedly with non-zero status',
      );
    }
  });

  const elevatePriority = (): void => {
    if (!reaped && !exited) {
      setFfmpegPriority(child.pid, 'above_normal', logger);
    }
  };

  const reap = (): void => {
    if (reaped) return;
    reaped = true;
    try {
      child.stdout.unpipe(bufferedStdout);
      if (!bufferedStdout.destroyed) {
        bufferedStdout.destroy();
      }
      if (!child.stdout.destroyed) {
        child.stdout.destroy();
      }
    } catch (error: unknown) {
      logger.debug({ err: error }, 'Error destroying FFmpeg audio streams during reap');
    }

    if (child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch (error: unknown) {
        logger.debug({ err: error }, 'Error sending SIGTERM to FFmpeg');
      }

      const forceTimer = setTimeout(() => {
        // child.killed only means a signal was sent, so check that the process actually exited.
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch (error: unknown) {
            logger.debug({ err: error }, 'Error sending SIGKILL to FFmpeg');
          }
        }
      }, 1500);
      forceTimer.unref();
    }
  };

  return {
    process: child,
    stdout: bufferedStdout,
    getRecentStderr: () => stderrRing.trim(),
    elevatePriority,
    reap,
    wasReaped: () => reaped,
    // Short local tracks may finish decoding into the 512 KB buffer cleanly (code 0); still playable if bufferedStdout has data!
    isAlive: () => !reaped && !exitFailed && !bufferedStdout.destroyed,
  };
}
