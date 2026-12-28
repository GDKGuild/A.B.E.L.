import path from 'node:path';
import { z } from 'zod';
import { DEFAULT_MESSAGE_PREFIXES } from './discord/messageShortcuts.js';
import { ConfigError } from './errors.js';
import { isValidLogTimezone, type LogFormat, type LogLevel } from './logger.js';

const snowflakeSchema = z
  .string()
  .trim()
  .regex(/^\d{17,20}$/, 'Must be a valid Discord snowflake ID');

const optionalNonEmpty = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value && value.length > 0 ? value : undefined));

const envSchema = z
  .object({
    DISCORD_TOKEN: z.string().trim().min(1, 'DISCORD_TOKEN is required'),
    DISCORD_CLIENT_ID: snowflakeSchema,
    MUSIC_DIRS: z.string().optional().default(''),
    DB_PATH: z.string().trim().min(1).default('./data/abel.db'),
    SPOTIFY_CLIENT_ID: optionalNonEmpty,
    SPOTIFY_CLIENT_SECRET: optionalNonEmpty,
    FFMPEG_PATH: z.string().trim().min(1).default('ffmpeg'),
    YTDLP_PATH: z.string().trim().min(1).default('yt-dlp'),
    YTDLP_JS_RUNTIME: z.string().trim().min(1).default('node'),
    YTDLP_COOKIES_FILE: optionalNonEmpty,
    YTDLP_COOKIES_FROM_BROWSER: optionalNonEmpty,
    YTDLP_POT_PROVIDER_URL: optionalNonEmpty.refine(
      (value) => {
        if (!value) return true;
        if (!URL.canParse(value)) return false;
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      },
      { message: 'YTDLP_POT_PROVIDER_URL must be a valid http(s) URL' },
    ),
    MAX_PLAYLIST_IMPORT: z.coerce.number().int().min(1).max(500).default(100),
    ENABLE_MESSAGE_SHORTCUTS: z
      .enum(['true', 'false'])
      .optional()
      .default('true')
      .transform((value) => value === 'true'),
    MESSAGE_PREFIXES: optionalNonEmpty,
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    LOG_FORMAT: z.enum(['pretty', 'json']).default('pretty'),
    TIMEZONE: optionalNonEmpty.refine((value) => !value || isValidLogTimezone(value), {
      message:
        'TIMEZONE must be a valid IANA timezone (e.g. Asia/Manila) or UTC offset (e.g. UTC+8, UTC-05:30)',
    }),
    DEV_GUILD_ID: optionalNonEmpty.pipe(snowflakeSchema.optional()),
  })
  .superRefine((data, ctx) => {
    const hasId = Boolean(data.SPOTIFY_CLIENT_ID);
    const hasSecret = Boolean(data.SPOTIFY_CLIENT_SECRET);
    if (hasId !== hasSecret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SPOTIFY_CLIENT_ID'],
        message:
          'SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET must either both be set or both omitted',
      });
    }
  });

export interface AppConfig {
  discordToken: string;
  discordClientId: string;
  musicDirs: string[];
  dbPath: string;
  spotifyClientId?: string;
  spotifyClientSecret?: string;
  ffmpegPath: string;
  ytdlpPath: string;
  ytdlpJsRuntime: string;
  ytdlpCookiesFile?: string;
  ytdlpCookiesFromBrowser?: string;
  ytdlpPotProviderUrl?: string;
  maxPlaylistImport: number;
  enableMessageShortcuts: boolean;
  messagePrefixes: string[];
  logLevel: LogLevel;
  logFormat: LogFormat;
  timezone?: string;
  devGuildId?: string;
}

export function parseMessagePrefixes(raw?: string): string[] {
  if (!raw || !raw.trim()) {
    return [...DEFAULT_MESSAGE_PREFIXES];
  }
  const parsed = raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return parsed.length > 0 ? parsed : [...DEFAULT_MESSAGE_PREFIXES];
}

export function parseMusicDirs(raw: string): string[] {
  if (!raw.trim()) {
    return [];
  }
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const segment of raw.split(path.delimiter)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const normalized = path.resolve(trimmed);
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (!seen.has(key)) {
      seen.add(key);
      resolved.push(normalized);
    }
  }
  return resolved;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid environment configuration: ${issues}`);
  }

  const data = parsed.data;
  return {
    discordToken: data.DISCORD_TOKEN,
    discordClientId: data.DISCORD_CLIENT_ID,
    musicDirs: parseMusicDirs(data.MUSIC_DIRS),
    dbPath: path.resolve(data.DB_PATH),
    spotifyClientId: data.SPOTIFY_CLIENT_ID,
    spotifyClientSecret: data.SPOTIFY_CLIENT_SECRET,
    ffmpegPath: data.FFMPEG_PATH,
    ytdlpPath: data.YTDLP_PATH,
    ytdlpJsRuntime: data.YTDLP_JS_RUNTIME,
    ytdlpCookiesFile: data.YTDLP_COOKIES_FILE,
    ytdlpCookiesFromBrowser: data.YTDLP_COOKIES_FROM_BROWSER,
    ytdlpPotProviderUrl: data.YTDLP_POT_PROVIDER_URL,
    maxPlaylistImport: data.MAX_PLAYLIST_IMPORT,
    enableMessageShortcuts: data.ENABLE_MESSAGE_SHORTCUTS,
    messagePrefixes: parseMessagePrefixes(data.MESSAGE_PREFIXES),
    logLevel: data.LOG_LEVEL,
    logFormat: data.LOG_FORMAT,
    timezone: data.TIMEZONE,
    devGuildId: data.DEV_GUILD_ID,
  };
}
