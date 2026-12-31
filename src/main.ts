import 'dotenv/config';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import { generateDependencyReport } from '@discordjs/voice';
import type { Client } from 'discord.js';
import type { Logger } from 'pino';
import { GuildAudioManager } from './audio/manager.js';
import { loadConfig, type AppConfig } from './config.js';
import { openDatabase } from './db/client.js';
import { createDiscordClient } from './discord/client.js';
import type { CommandContext } from './discord/context.js';
import { NowPlayingManager } from './discord/nowPlaying.js';
import { CooldownLimiter } from './discord/permissions.js';
import { ConfigError } from './errors.js';
import { LocalLibraryScanner } from './library/scanner.js';
import { createLogger } from './logger.js';
import { TrackRouter } from './resolvers/router.js';
import { SpotifyMetadataClient } from './resolvers/spotify.js';
import { YouTubeResolver } from './resolvers/youtube.js';

const execFileAsync = promisify(execFile);

async function probeBinaryVersion(
  binary: string,
  flag: string,
  logger: Logger,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(binary, [flag], {
      timeout: 5_000,
      windowsHide: true,
    });
    return stdout.split(/\r?\n/)[0]?.trim() || 'ok';
  } catch (error: unknown) {
    logger.debug({ binary, err: error }, 'Binary version probe failed');
    return null;
  }
}

async function runBootSelfChecks(config: AppConfig, logger: Logger): Promise<void> {
  try {
    await import('@snazzah/davey');
  } catch (error: unknown) {
    throw new ConfigError(
      'Missing mandatory @snazzah/davey package for Discord DAVE E2EE voice connections (prevents close code 4017). Run `npm install`.',
      error,
    );
  }

  const ffmpegVersion = await probeBinaryVersion(config.ffmpegPath, '-version', logger);
  if (!ffmpegVersion) {
    throw new ConfigError(
      `FFmpeg binary not executable at "${config.ffmpegPath}". Install FFmpeg or set FFMPEG_PATH.`,
    );
  }
  logger.info({ ffmpegVersion }, 'FFmpeg verified');

  const ytdlpVersion = await probeBinaryVersion(config.ytdlpPath, '--version', logger);
  if (!ytdlpVersion) {
    logger.warn(
      { ytdlpPath: config.ytdlpPath },
      'yt-dlp binary not found on PATH; Local DB playback works, but YouTube/Spotify fallback will fail until yt-dlp is installed',
    );
  } else {
    logger.info({ ytdlpVersion, jsRuntime: config.ytdlpJsRuntime }, 'yt-dlp verified');
  }

  logger.debug({ report: generateDependencyReport() }, 'Discord voice dependency report');
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel, {
    format: config.logFormat,
    timezone: config.timezone,
  });

  // Elevate bot process priority so the 20ms voice Opus/DAVE loop preempts yt-dlp queue loaders.
  try {
    os.setPriority(process.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
    logger.debug('Elevated bot process priority to ABOVE_NORMAL for smooth voice playback');
  } catch (priorityErr: unknown) {
    logger.debug({ err: priorityErr }, 'Could not elevate bot process priority (non-fatal)');
  }

  await runBootSelfChecks(config, logger);

  const dbCtx = openDatabase(config.dbPath);
  const scanner = new LocalLibraryScanner(config.musicDirs, dbCtx.db, dbCtx.sqlite, logger);
  const youtube = new YouTubeResolver(
    {
      ytdlpPath: config.ytdlpPath,
      jsRuntime: config.ytdlpJsRuntime,
      cookiesFile: config.ytdlpCookiesFile,
      cookiesFromBrowser: config.ytdlpCookiesFromBrowser,
      potProviderUrl: config.ytdlpPotProviderUrl,
      maxPlaylistImport: config.maxPlaylistImport,
    },
    logger,
  );
  const spotify = new SpotifyMetadataClient(
    {
      clientId: config.spotifyClientId,
      clientSecret: config.spotifyClientSecret,
      maxPlaylistImport: config.maxPlaylistImport,
    },
    logger,
  );
  const router = new TrackRouter({
    db: dbCtx.db,
    sqlite: dbCtx.sqlite,
    scanner,
    youtube,
    spotify,
    logger,
  });

  const nowPlaying = new NowPlayingManager(logger);
  const cooldowns = new CooldownLimiter();

  let discordClient: Client | null = null;

  const audio = new GuildAudioManager({
    db: dbCtx.db,
    sqlite: dbCtx.sqlite,
    router,
    ffmpegPath: config.ffmpegPath,
    logger,
    callbacks: {
      onTrackStart: async (guildId, textChannelId, snapshot) => {
        if (discordClient) {
          await nowPlaying.publish(discordClient, guildId, textChannelId, snapshot);
        }
      },
      onTrackStateChange: async (guildId, snapshot) => {
        if (discordClient) {
          await nowPlaying.refresh(discordClient, guildId, snapshot);
        }
      },
      onNotice: async (_guildId, textChannelId, message) => {
        if (discordClient) {
          await nowPlaying.sendNotice(discordClient, textChannelId, message);
        }
      },
      onDisconnect: async (guildId) => {
        if (discordClient) {
          await nowPlaying.disableActiveMessage(discordClient, guildId);
        }
      },
    },
  });

  nowPlaying.setSnapshotProvider((guildId) => audio.get(guildId)?.getSnapshot() ?? null);

  const commandCtx: CommandContext = {
    config,
    db: dbCtx.db,
    sqlite: dbCtx.sqlite,
    scanner,
    router,
    youtube,
    spotify,
    audio,
    nowPlaying,
    cooldowns,
    logger,
  };

  discordClient = createDiscordClient(commandCtx);

  let shuttingDown = false;
  const shutdown = (signal: string, exitCode = 0): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down A.B.E.L. gracefully');

    const hardExitTimer = setTimeout(() => {
      logger.error('Graceful shutdown exceeded 5s budget; forcing exit');
      process.exit(1);
    }, 5_000);
    hardExitTimer.unref();

    void (async () => {
      try {
        nowPlaying.shutdown();
        audio.shutdownAll();
        await discordClient?.destroy();
        dbCtx.close();
        clearTimeout(hardExitTimer);
        process.exit(exitCode);
      } catch (error: unknown) {
        logger.error({ err: error }, 'Error during graceful shutdown');
        process.exit(1);
      }
    })();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason: unknown) => {
    logger.error({ err: reason }, 'Unhandled promise rejection');
  });
  process.on('uncaughtException', (error: Error) => {
    logger.fatal({ err: error }, 'Uncaught exception');
    shutdown('uncaughtException', 1);
  });

  // Trigger non-blocking initial incremental scan when music directories are configured
  if (config.musicDirs.length > 0) {
    void scanner.scan().catch((error: unknown) => {
      logger.error({ err: error }, 'Initial local music library scan failed');
    });
  } else {
    logger.info('No MUSIC_DIRS configured; local library indexing skipped');
  }

  try {
    await discordClient.login(config.discordToken);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (/disallowed intents/i.test(message) && config.enableMessageShortcuts) {
      throw new ConfigError(
        'Discord rejected MessageContent intent. Enable "Message Content Intent" in Discord Developer Portal -> Bot -> Privileged Gateway Intents (or set ENABLE_MESSAGE_SHORTCUTS=false to use slash commands and App Context Menus only).',
        error,
      );
    }
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
