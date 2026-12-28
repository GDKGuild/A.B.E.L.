import { describe, expect, it } from 'vitest';
import {
  createLogger,
  formatPrettyLogLine,
  isValidLogTimezone,
  parseLogTimezone,
} from '../src/logger.js';

describe('Structured logger formatting', () => {
  it('formats info and warn JSON records into readable aligned lines without boilerplate keys', () => {
    const infoLine = formatPrettyLogLine(
      JSON.stringify({
        level: 30,
        time: '2026-12-27T11:12:51.309Z',
        service: 'abel',
        tag: 'A.B.E.L.#5577',
        guildCount: 2,
        messageShortcuts: true,
        msg: 'A.B.E.L. connected to Discord Gateway',
      }),
      { colors: false, utc: true },
    );

    expect(infoLine).toBe(
      '2026-12-27 11:12:51  INFO   A.B.E.L. connected to Discord Gateway  tag=A.B.E.L.#5577 guildCount=2 messageShortcuts=true\n',
    );
    expect(infoLine).not.toContain('service=');

    const scanLine = formatPrettyLogLine(
      JSON.stringify({
        level: 30,
        time: '2026-12-27T11:12:49.949Z',
        service: 'abel',
        report: {
          added: 0,
          updated: 0,
          removed: 0,
          skipped: 819,
          errors: 0,
          totalTracks: 819,
          durationMs: 323,
        },
        msg: 'Local music library scan completed',
      }),
      { colors: false, utc: true },
    );

    expect(scanLine).toBe(
      [
        '2026-12-27 11:12:49  INFO   Local music library scan completed',
        '  report={added=0 updated=0 removed=0 skipped=819 errors=0 totalTracks=819 durationMs=323}',
        '',
      ].join('\n'),
    );
  });

  it('suppresses noisy stack dumps on warn while rendering clean multiline stacks on fatal/error', () => {
    const warnLine = formatPrettyLogLine(
      JSON.stringify({
        level: 40,
        time: '2026-12-27T20:22:42.440Z',
        service: 'abel',
        code: 'AUTHORIZATION_ERROR',
        guildId: '1449620299992793171',
        userId: '298102219872534528',
        err: {
          type: 'AuthorizationError',
          message: 'Only a DJ, server admin, or sole listener can stop playback for everyone.',
          stack: 'AuthorizationError: Only a DJ...\n    at requireDjAccess (permissions.ts:92:11)',
          code: 'AUTHORIZATION_ERROR',
        },
        msg: 'Only a DJ, server admin, or sole listener can stop playback for everyone.',
      }),
      { colors: false, utc: true },
    );

    expect(warnLine).toContain('WARN   Only a DJ, server admin, or sole listener');
    expect(warnLine).toContain('code=AUTHORIZATION_ERROR');
    expect(warnLine).not.toContain('at requireDjAccess');

    const fatalLine = formatPrettyLogLine(
      JSON.stringify({
        level: 60,
        time: '2026-12-28T00:33:26.324Z',
        service: 'abel',
        err: {
          type: 'Error',
          message: 'getaddrinfo ENOTFOUND c-fra03-623bfcc9.discord.media',
          code: 'ENOTFOUND',
          stack:
            'Error: getaddrinfo ENOTFOUND c-fra03-623bfcc9.discord.media\n    at GetAddrInfoReqWrap.onlookupall (node:dns:121:26)',
        },
        msg: 'Uncaught exception',
      }),
      { colors: false, utc: true },
    );

    expect(fatalLine).toBe(
      [
        '2026-12-28 00:33:26  FATAL  Uncaught exception',
        '  Error [ENOTFOUND]: getaddrinfo ENOTFOUND c-fra03-623bfcc9.discord.media',
        '    at GetAddrInfoReqWrap.onlookupall (node:dns:121:26)',
        '',
      ].join('\n'),
    );
  });

  it('preserves Pino secret redaction in pretty mode and supports json output mode', () => {
    const prettyChunks: string[] = [];
    const prettyLogger = createLogger('info', {
      format: 'pretty',
      colors: false,
      output: { write: (chunk) => prettyChunks.push(chunk) },
    });
    prettyLogger.info({ discordToken: 'super-secret', shardId: 0 }, 'Gateway ready');
    expect(prettyChunks).toHaveLength(1);
    expect(prettyChunks[0]).toContain('INFO   Gateway ready');
    expect(prettyChunks[0]).toContain('discordToken="[REDACTED]"');
    expect(prettyChunks[0]).not.toContain('super-secret');

    const jsonChunks: string[] = [];
    const jsonLogger = createLogger('info', {
      format: 'json',
      output: { write: (chunk) => jsonChunks.push(chunk) },
    });
    jsonLogger.info({ shardId: 0 }, 'Gateway ready');
    expect(jsonChunks).toHaveLength(1);
    expect(JSON.parse(jsonChunks[0]!)).toMatchObject({
      level: 30,
      service: 'abel',
      shardId: 0,
      msg: 'Gateway ready',
    });

    // Non-JSON lines pass through safely without throwing.
    expect(formatPrettyLogLine('plain fallback text')).toBe('plain fallback text\n');
  });

  it('formats timestamps in configured UTC offsets and IANA timezones and rejects invalid values', () => {
    const raw = JSON.stringify({
      level: 30,
      time: '2026-12-27T11:12:51.309Z',
      msg: 'Boot check',
    });

    // Supports both "UTC+8" and "UTC +8" (and half-hour / negative offsets)
    expect(formatPrettyLogLine(raw, { colors: false, timezone: 'UTC+8' })).toBe(
      '2026-12-27 19:12:51  INFO   Boot check\n',
    );
    expect(formatPrettyLogLine(raw, { colors: false, timezone: 'UTC +8' })).toBe(
      '2026-12-27 19:12:51  INFO   Boot check\n',
    );
    expect(formatPrettyLogLine(raw, { colors: false, timezone: 'UTC-05:30' })).toBe(
      '2026-12-27 05:42:51  INFO   Boot check\n',
    );

    // Supports standard IANA timezone identifiers (e.g. Asia/Manila is UTC+8, America/New_York is UTC-5 in Dec)
    expect(formatPrettyLogLine(raw, { colors: false, timezone: 'Asia/Manila' })).toBe(
      '2026-12-27 19:12:51  INFO   Boot check\n',
    );
    expect(formatPrettyLogLine(raw, { colors: false, timezone: 'America/New_York' })).toBe(
      '2026-12-27 06:12:51  INFO   Boot check\n',
    );

    // Validates boundary offsets and rejects garbage timezones
    expect(isValidLogTimezone('UTC+8')).toBe(true);
    expect(isValidLogTimezone('UTC +8')).toBe(true);
    expect(isValidLogTimezone('Asia/Tokyo')).toBe(true);
    expect(parseLogTimezone('UTC+25')).toBeNull();
    expect(parseLogTimezone('UTC+8:99')).toBeNull();
    expect(parseLogTimezone('Mars/Olympus')).toBeNull();
  });
});
