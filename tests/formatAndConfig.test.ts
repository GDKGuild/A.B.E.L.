import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  joinLinesWithin,
  buildProgressBar,
  formatBytes,
  formatDuration,
  parseTimestampToMs,
} from '../src/discord/format.js';
import { ConfigError } from '../src/errors.js';

describe('Formatting helpers and environment config validation', () => {
  it('formats durations, timestamps, progress bars, and byte sizes', () => {
    expect(formatDuration(0)).toBe('00:00');
    expect(formatDuration(95_000)).toBe('01:35');
    expect(formatDuration(3_725_000)).toBe('1:02:05');

    expect(parseTimestampToMs('90')).toBe(90_000);
    expect(parseTimestampToMs('1:30')).toBe(90_000);
    expect(parseTimestampToMs('1:02:05')).toBe(3_725_000);
    expect(parseTimestampToMs('1:75')).toBeNull();
    expect(parseTimestampToMs('abc')).toBeNull();

    expect(buildProgressBar(50_000, 100_000, 10)).toHaveLength(10);
    expect(formatBytes(1536)).toBe('1.5 KB');
  });

  it('validates required env fields and Spotify credential pairing', () => {
    const valid = loadConfig({
      DISCORD_TOKEN: 'secret-token',
      DISCORD_CLIENT_ID: '123456789012345678',
      MUSIC_DIRS: '',
      DB_PATH: './data/test.db',
    });
    expect(valid.discordClientId).toBe('123456789012345678');
    expect(valid.maxPlaylistImport).toBe(100);
    expect(valid.logFormat).toBe('pretty');

    const jsonLogs = loadConfig({
      DISCORD_TOKEN: 'secret-token',
      DISCORD_CLIENT_ID: '123456789012345678',
      LOG_FORMAT: 'json',
      TIMEZONE: 'UTC +8',
    });
    expect(jsonLogs.logFormat).toBe('json');
    expect(jsonLogs.timezone).toBe('UTC +8');

    expect(() =>
      loadConfig({
        DISCORD_TOKEN: 'secret-token',
        DISCORD_CLIENT_ID: '123456789012345678',
        TIMEZONE: 'Not/A_Timezone',
      }),
    ).toThrow(ConfigError);

    expect(() =>
      loadConfig({
        DISCORD_TOKEN: '',
        DISCORD_CLIENT_ID: '123456789012345678',
      }),
    ).toThrow(ConfigError);

    expect(() =>
      loadConfig({
        DISCORD_TOKEN: 'secret-token',
        DISCORD_CLIENT_ID: '123456789012345678',
        SPOTIFY_CLIENT_ID: 'only-id-set',
      }),
    ).toThrow(ConfigError);
  });

  it('fits long lists inside a length limit', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `playlist ${i}`.padEnd(80, '.'));
    const joined = joinLinesWithin(lines, 4_096);
    expect(joined.length).toBeLessThanOrEqual(4_096);
    expect(joined).toMatch(/…and \d+ more$/);
    expect(joinLinesWithin(['a', 'b'], 10)).toBe('a\nb');
  });
});
