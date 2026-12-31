import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import type { Logger } from 'pino';
import { z } from 'zod';
import { ResolverError } from '../errors.js';

export type YtdlpPriority = 'high' | 'normal' | 'low';

const PRIORITY_WEIGHT: Record<YtdlpPriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
};

const COMPACT_PRINT_TEMPLATE =
  '%(.{id,title,artist,channel,uploader,duration,is_live,playlist_title})j';

const SINGLE_VIDEO_PRINT_TEMPLATE = '%(.{id,title,artist,channel,uploader,duration,is_live,url})j';

const ytdlpLineSchema = z.object({
  id: z.string().min(1),
  title: z.string().nullish(),
  uploader: z.string().nullish(),
  channel: z.string().nullish(),
  artist: z.string().nullish(),
  duration: z.number().nullish(),
  is_live: z.boolean().nullish(),
  playlist_title: z.string().nullish(),
  url: z.string().nullish(),
});

export interface YouTubeVideoMeta {
  videoId: string;
  title: string;
  artist: string;
  durationMs: number;
  isLive: boolean;
  displayUrl: string;
  streamUrl?: string;
}

export interface YouTubeMetadataResult {
  playlistTitle?: string;
  videos: YouTubeVideoMeta[];
}

export interface YouTubeResolverConfig {
  ytdlpPath: string;
  jsRuntime: string;
  cookiesFile?: string;
  cookiesFromBrowser?: string;
  potProviderUrl?: string;
  maxPlaylistImport: number;
  maxConcurrent?: number;
  timeoutMs?: number;
}

export interface YtdlpCallOptions {
  signal?: AbortSignal;
  priority?: YtdlpPriority;
}

interface SemaphoreWaiter {
  priority: number;
  resolve: () => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class PrioritySemaphore {
  private active = 0;
  private readonly waiters: SemaphoreWaiter[] = [];

  public constructor(private readonly maxConcurrent: number) {}

  public async run<T>(
    task: () => Promise<T>,
    priority: YtdlpPriority = 'normal',
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new ResolverError(
        'yt-dlp request aborted before execution',
        'Playback request was cancelled.',
        'YOUTUBE_EXTRACTION_FAILED',
      );
    }

    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        const weight = PRIORITY_WEIGHT[priority];
        const entry: SemaphoreWaiter = { priority: weight, resolve, reject, signal };

        if (signal) {
          const onAbort = (): void => {
            const idx = this.waiters.indexOf(entry);
            if (idx !== -1) {
              this.waiters.splice(idx, 1);
              reject(
                new ResolverError(
                  'yt-dlp request aborted while queued',
                  'Playback request was cancelled.',
                  'YOUTUBE_EXTRACTION_FAILED',
                ),
              );
            }
          };
          entry.onAbort = onAbort;
          signal.addEventListener('abort', onAbort, { once: true });
        }

        // Insert after existing entries of equal or higher priority (FIFO within same tier).
        const insertIdx = this.waiters.findIndex((w) => w.priority > weight);
        if (insertIdx === -1) {
          this.waiters.push(entry);
        } else {
          this.waiters.splice(insertIdx, 0, entry);
        }
      });
    }

    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) {
        if (next.signal && next.onAbort) {
          next.signal.removeEventListener('abort', next.onAbort);
        }
        next.resolve();
      }
    }
  }
}

const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const VIDEO_UNAVAILABLE_PATTERN =
  /video (?:is )?(?:unavailable|not available|private)|private video|has been removed|account .*terminated|copyright/i;

function buildJsRuntimeArg(runtime: string): string {
  if (runtime === 'node') {
    return `node:${process.execPath}`;
  }
  return runtime;
}

function applyYtdlpOsPriority(child: ChildProcess, priority: YtdlpPriority, logger: Logger): void {
  if (!child.pid) return;
  // Keep every yt-dlp invocation strictly below FFmpeg and Node's ABOVE_NORMAL audio loop.
  const osLevel =
    priority === 'high'
      ? os.constants.priority.PRIORITY_BELOW_NORMAL
      : os.constants.priority.PRIORITY_LOW;
  try {
    os.setPriority(child.pid, osLevel);
  } catch (err: unknown) {
    logger.debug({ pid: child.pid, osLevel, err }, 'Could not lower yt-dlp process priority');
  }
}

function terminateChildTree(child: ChildProcess, logger: Logger): void {
  if (child.exitCode !== null || child.killed) return;

  if (process.platform === 'win32' && child.pid) {
    // Kill entire process tree on Windows so spawned JS runtime children do not keep pipes open.
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', (err) => {
      logger.debug({ err }, 'taskkill fallback failed; killing child directly');
      try {
        child.kill('SIGKILL');
      } catch (directErr: unknown) {
        logger.debug({ err: directErr }, 'Direct child kill failed');
      }
    });
    return;
  }

  try {
    child.kill('SIGTERM');
    setTimeout(() => {
      // child.killed only means a signal was sent, so check that the process actually exited.
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch (killErr: unknown) {
          logger.debug({ err: killErr }, 'Error sending SIGKILL to yt-dlp');
        }
      }
    }, 1500).unref();
  } catch (err: unknown) {
    logger.debug({ err }, 'Error terminating yt-dlp process');
  }
}

function mapEntryToMeta(entry: z.infer<typeof ytdlpLineSchema>): YouTubeVideoMeta {
  const artist =
    entry.artist?.trim() || entry.channel?.trim() || entry.uploader?.trim() || 'YouTube';
  const durationSec = typeof entry.duration === 'number' && entry.duration > 0 ? entry.duration : 0;
  const candidateStreamUrl = entry.url?.trim();
  const streamUrl =
    candidateStreamUrl && candidateStreamUrl.startsWith('https://')
      ? candidateStreamUrl
      : undefined;
  return {
    videoId: entry.id,
    title: entry.title?.trim() || 'Untitled YouTube Video',
    artist,
    durationMs: Math.round(durationSec * 1000),
    isLive: Boolean(entry.is_live),
    displayUrl: `https://www.youtube.com/watch?v=${entry.id}`,
    streamUrl,
  };
}

export function parseCompactMetadataLines(rawOutput: string): YouTubeMetadataResult {
  const videos: YouTubeVideoMeta[] = [];
  let playlistTitle: string | undefined;

  for (const rawLine of rawOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;

    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch (parseErr: unknown) {
      if (parseErr instanceof SyntaxError) {
        continue;
      }
      throw parseErr;
    }

    const parsed = ytdlpLineSchema.safeParse(decoded);
    if (!parsed.success) continue;

    const entry = parsed.data;
    if (entry.title === '[Private video]' || entry.title === '[Deleted video]') {
      continue;
    }

    if (!playlistTitle && entry.playlist_title?.trim()) {
      playlistTitle = entry.playlist_title.trim();
    }
    videos.push(mapEntryToMeta(entry));
  }

  return { playlistTitle, videos };
}

export class YouTubeResolver {
  private readonly semaphore: PrioritySemaphore;
  private readonly timeoutMs: number;

  public constructor(
    private readonly config: YouTubeResolverConfig,
    private readonly logger: Logger,
  ) {
    // Default to 1 concurrent yt-dlp process so queue loading never stacks CPU spikes during audio playback.
    this.semaphore = new PrioritySemaphore(config.maxConcurrent ?? 1);
    this.timeoutMs = config.timeoutMs ?? 20_000;
  }

  private buildBaseArgs(needsJsRuntime: boolean): string[] {
    const args = ['--no-warnings', '--ignore-config'];

    if (needsJsRuntime) {
      args.push(
        '--js-runtimes',
        buildJsRuntimeArg(this.config.jsRuntime),
        '--remote-components',
        'ejs:github',
      );
    }

    if (this.config.cookiesFile) {
      args.push('--cookies', this.config.cookiesFile);
    } else if (this.config.cookiesFromBrowser) {
      args.push('--cookies-from-browser', this.config.cookiesFromBrowser);
    } else if (needsJsRuntime) {
      // web_embedded bypasses common unauthenticated bot checks while falling back to default.
      args.push('--extractor-args', 'youtube:player_client=web_embedded,default');
    }

    if (this.config.potProviderUrl) {
      args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${this.config.potProviderUrl}`);
    }

    return args;
  }

  private runYtdlp(
    operationArgs: string[],
    target: string,
    options: { needsJsRuntime: boolean; priority: YtdlpPriority; signal?: AbortSignal },
  ): Promise<string> {
    return this.semaphore.run(
      () =>
        new Promise<string>((resolve, reject) => {
          if (options.signal?.aborted) {
            reject(
              new ResolverError(
                'yt-dlp invocation aborted',
                'Playback request was cancelled.',
                'YOUTUBE_EXTRACTION_FAILED',
              ),
            );
            return;
          }

          const fullArgs = [
            ...this.buildBaseArgs(options.needsJsRuntime),
            ...operationArgs,
            '--',
            target,
          ];
          const child = spawn(this.config.ytdlpPath, fullArgs, {
            shell: false,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });

          applyYtdlpOsPriority(child, options.priority, this.logger);

          const stdoutChunks: Buffer[] = [];
          const stderrChunks: Buffer[] = [];
          let stdoutBytes = 0;
          let stderrBytes = 0;
          let settled = false;

          const cleanup = (): void => {
            clearTimeout(timer);
            if (options.signal) {
              options.signal.removeEventListener('abort', onAbort);
            }
          };

          const finishError = (err: ResolverError): void => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          };

          const onAbort = (): void => {
            terminateChildTree(child, this.logger);
            finishError(
              new ResolverError(
                'yt-dlp aborted by caller',
                'Playback request was cancelled.',
                'YOUTUBE_EXTRACTION_FAILED',
              ),
            );
          };

          if (options.signal) {
            options.signal.addEventListener('abort', onAbort, { once: true });
          }

          const timer = setTimeout(() => {
            terminateChildTree(child, this.logger);
            finishError(
              new ResolverError(
                `yt-dlp timed out after ${this.timeoutMs}ms for target`,
                'YouTube took too long to respond. Please try again.',
                'YOUTUBE_EXTRACTION_FAILED',
              ),
            );
          }, this.timeoutMs);

          child.stdout.on('data', (chunk: Buffer) => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_STDOUT_BYTES) {
              terminateChildTree(child, this.logger);
              finishError(
                new ResolverError(
                  'yt-dlp stdout exceeded 4 MB safety cap',
                  'YouTube returned too much data to process.',
                  'YOUTUBE_EXTRACTION_FAILED',
                ),
              );
              return;
            }
            stdoutChunks.push(chunk);
          });

          child.stderr.on('data', (chunk: Buffer) => {
            if (stderrBytes < MAX_STDERR_BYTES) {
              stderrChunks.push(chunk);
              stderrBytes += chunk.length;
            }
          });

          child.on('error', (err: Error) => {
            finishError(
              new ResolverError(
                `Failed to spawn yt-dlp (${this.config.ytdlpPath}): ${err.message}`,
                'YouTube extractor (`yt-dlp`) is unavailable on the bot host.',
                'YOUTUBE_EXTRACTION_FAILED',
                err,
              ),
            );
          });

          child.on('close', (code) => {
            if (settled) return;
            settled = true;
            cleanup();
            const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
            const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();

            if (code !== 0) {
              this.logger.warn({ code, stderr }, 'yt-dlp exited with non-zero status');
              const isBotCheck = /sign in to confirm|not a bot/i.test(stderr);
              const userMessage = isBotCheck
                ? 'YouTube required bot verification for this video. Set `YTDLP_COOKIES_FROM_BROWSER` or `YTDLP_COOKIES_FILE` in `.env` and restart.'
                : 'Could not extract audio from YouTube. The video may be private, age-restricted, or unavailable.';
              reject(
                new ResolverError(
                  `yt-dlp exited with code ${code}: ${stderr}`,
                  userMessage,
                  !isBotCheck && VIDEO_UNAVAILABLE_PATTERN.test(stderr)
                    ? 'YOUTUBE_VIDEO_UNAVAILABLE'
                    : 'YOUTUBE_EXTRACTION_FAILED',
                ),
              );
              return;
            }

            resolve(stdout);
          });
        }),
      options.priority,
      options.signal,
    );
  }

  public async extractUrlMetadata(
    canonicalUrl: string,
    isPlaylist: boolean,
    options: YtdlpCallOptions = {},
  ): Promise<YouTubeMetadataResult> {
    const args = isPlaylist
      ? [
          '--flat-playlist',
          '--skip-download',
          '--playlist-end',
          String(this.config.maxPlaylistImport),
          '--print',
          COMPACT_PRINT_TEMPLATE,
        ]
      : [
          '-f',
          'bestaudio[acodec=opus]/bestaudio/best',
          '--no-playlist',
          '--skip-download',
          '--print',
          SINGLE_VIDEO_PRINT_TEMPLATE,
        ];

    const rawOutput = await this.runYtdlp(args, canonicalUrl, {
      needsJsRuntime: !isPlaylist,
      priority: options.priority ?? 'normal',
      signal: options.signal,
    });
    const parsed = parseCompactMetadataLines(rawOutput);
    if (!isPlaylist) {
      return { videos: parsed.videos };
    }
    return parsed;
  }

  public async search(
    query: string,
    limit = 1,
    options: YtdlpCallOptions = {},
  ): Promise<YouTubeVideoMeta[]> {
    const safeLimit = Math.max(1, Math.min(10, Math.trunc(limit)));
    const cleanedQuery = query.replace(/[\r\n]+/g, ' ').trim();
    if (!cleanedQuery) {
      return [];
    }
    const rawOutput = await this.runYtdlp(
      ['--flat-playlist', '--skip-download', '--print', COMPACT_PRINT_TEMPLATE],
      `ytsearch${safeLimit}:${cleanedQuery}`,
      {
        needsJsRuntime: false,
        priority: options.priority ?? 'normal',
        signal: options.signal,
      },
    );
    return parseCompactMetadataLines(rawOutput).videos;
  }

  public async resolveStreamUrl(videoId: string, options: YtdlpCallOptions = {}): Promise<string> {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const output = await this.runYtdlp(
      ['-f', 'bestaudio[acodec=opus]/bestaudio/best', '--get-url', '--no-playlist'],
      watchUrl,
      {
        needsJsRuntime: true,
        priority: options.priority ?? 'high',
        signal: options.signal,
      },
    );

    const firstLine = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith('https://'));

    if (!firstLine) {
      throw new ResolverError(
        `yt-dlp did not return a playable HTTPS stream URL for ${videoId}`,
        'Could not obtain a playable audio stream from YouTube.',
        'YOUTUBE_EXTRACTION_FAILED',
      );
    }

    return firstLine;
  }
}
