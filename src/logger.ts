import pino, { type DestinationStream, type Logger } from 'pino';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
export type LogFormat = 'pretty' | 'json';

export type ParsedLogTimezone =
  | { kind: 'local' }
  | { kind: 'offset'; offsetMinutes: number }
  | { kind: 'iana'; timeZone: string; formatter: Intl.DateTimeFormat };

export interface LoggerOptions {
  format?: LogFormat;
  colors?: boolean;
  timezone?: string;
  output?: { write: (chunk: string) => void };
}

export interface PrettyFormatOptions {
  colors?: boolean;
  showStackOnWarn?: boolean;
  /** IANA timezone (e.g. "Asia/Manila") or UTC offset (e.g. "UTC+8", "UTC +8", "-05:30"). */
  timezone?: string;
  /** Pre-parsed timezone for zero-overhead per-line formatting. */
  resolvedTimezone?: ParsedLogTimezone;
  /** Shorthand for timezone: "UTC" (used by deterministic tests). */
  utc?: boolean;
}

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  bgRedWhite: '\x1b[41m\x1b[37m',
} as const;

const IGNORED_META_KEYS = new Set(['level', 'time', 'msg', 'err', 'service', 'pid', 'hostname']);
const SAFE_BARE_STRING = /^[A-Za-z0-9._:/@#+-]+$/;
const UTC_OFFSET_PATTERN = /^(?:(?:UTC|GMT)\s*)?([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i;
const MAX_INLINE_WIDTH = 120;
const MAX_VALUE_CHARS = 140;

export function parseLogTimezone(raw?: string): ParsedLogTimezone | null {
  if (!raw || !raw.trim()) {
    return { kind: 'local' };
  }

  const trimmed = raw.trim();
  if (/^(?:UTC|GMT|Z)$/i.test(trimmed)) {
    return { kind: 'offset', offsetMinutes: 0 };
  }

  const offsetMatch = UTC_OFFSET_PATTERN.exec(trimmed);
  if (offsetMatch) {
    const sign = offsetMatch[1] === '-' ? -1 : 1;
    const hours = Number.parseInt(offsetMatch[2]!, 10);
    const minutes = offsetMatch[3] ? Number.parseInt(offsetMatch[3], 10) : 0;
    const totalMinutes = sign * (hours * 60 + minutes);
    if (minutes >= 60 || totalMinutes < -12 * 60 || totalMinutes > 14 * 60) {
      return null;
    }
    return { kind: 'offset', offsetMinutes: totalMinutes };
  }

  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: trimmed,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    return { kind: 'iana', timeZone: trimmed, formatter };
  } catch (error: unknown) {
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

export function isValidLogTimezone(raw: string): boolean {
  return parseLogTimezone(raw) !== null;
}

interface LevelDisplay {
  label: string;
  color: string;
}

function getLevelDisplay(level: unknown): LevelDisplay {
  const num = typeof level === 'number' ? level : 30;
  if (num >= 60) return { label: 'FATAL', color: `${ANSI.bgRedWhite}${ANSI.bold}` };
  if (num >= 50) return { label: 'ERROR', color: `${ANSI.red}${ANSI.bold}` };
  if (num >= 40) return { label: 'WARN ', color: `${ANSI.yellow}${ANSI.bold}` };
  if (num >= 30) return { label: 'INFO ', color: ANSI.cyan };
  if (num >= 20) return { label: 'DEBUG', color: ANSI.green };
  return { label: 'TRACE', color: ANSI.dim };
}

function paint(text: string, color: string, enabled: boolean): string {
  return enabled ? `${color}${text}${ANSI.reset}` : text;
}

function formatTimestamp(rawTime: unknown, resolvedTimezone: ParsedLogTimezone): string {
  const date =
    typeof rawTime === 'string' || typeof rawTime === 'number' ? new Date(rawTime) : new Date();
  if (Number.isNaN(date.getTime())) {
    return '0000-00-00 00:00:00';
  }
  const pad = (n: number): string => String(n).padStart(2, '0');

  if (resolvedTimezone.kind === 'offset') {
    const shifted = new Date(date.getTime() + resolvedTimezone.offsetMinutes * 60_000);
    return (
      `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ` +
      `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`
    );
  }

  if (resolvedTimezone.kind === 'iana') {
    const parts = resolvedTimezone.formatter.formatToParts(date);
    const getPart = (type: Intl.DateTimeFormatPartTypes): string =>
      parts.find((part) => part.type === type)?.value ?? '00';
    const rawHour = getPart('hour');
    const hour = rawHour === '24' ? '00' : rawHour;
    return `${getPart('year')}-${getPart('month')}-${getPart('day')} ${hour}:${getPart('minute')}:${getPart('second')}`;
  }

  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function truncateValue(value: string): string {
  if (value.length <= MAX_VALUE_CHARS) return value;
  return `${value.slice(0, MAX_VALUE_CHARS - 1)}…`;
}

function formatScalar(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    const trimmed = truncateValue(value);
    if (trimmed.length > 0 && trimmed.length <= 60 && SAFE_BARE_STRING.test(trimmed)) {
      return trimmed;
    }
    return JSON.stringify(trimmed);
  }
  if (Array.isArray(value)) {
    const rendered = value.map((item) => formatScalar(item)).join(', ');
    return `[${truncateValue(rendered)}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${formatScalar(v)}`);
    return `{${entries.join(' ')}}`;
  }
  return String(value);
}

function formatMetadata(record: Record<string, unknown>): string {
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (IGNORED_META_KEYS.has(key) || value === undefined) continue;
    pairs.push(`${key}=${formatScalar(value)}`);
  }
  return pairs.join(' ');
}

function formatErrorBlock(
  rawErr: unknown,
  levelNum: number,
  msg: string,
  hasCodeField: boolean,
  options: { colors: boolean; showStackOnWarn: boolean },
): string[] {
  if (!rawErr || typeof rawErr !== 'object') {
    return [];
  }

  const err = rawErr as Record<string, unknown>;
  const errType =
    (typeof err.type === 'string' && err.type) ||
    (typeof err.name === 'string' && err.name) ||
    'Error';
  const errMsg = typeof err.message === 'string' ? err.message : '';
  const errCode =
    typeof err.code === 'string' || typeof err.code === 'number' ? String(err.code) : '';
  const stack = typeof err.stack === 'string' ? err.stack : '';

  const includeStack = levelNum >= 50 || options.showStackOnWarn;
  const codeBadge = errCode && !hasCodeField ? ` [${errCode}]` : '';

  // Avoid printing a redundant error line when a warning's msg already matches err.message
  // and no stack trace or extra error code needs to be displayed.
  if (!includeStack && errMsg === msg && !codeBadge) {
    return [];
  }

  const lines: string[] = [];
  const headline = errMsg ? `${errType}${codeBadge}: ${errMsg}` : `${errType}${codeBadge}`;
  const headlineColor = levelNum >= 50 ? ANSI.red : ANSI.yellow;
  lines.push(`  ${paint(headline, headlineColor, options.colors)}`);

  if (includeStack && stack) {
    const stackLines = stack
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('at '));
    for (const frame of stackLines) {
      lines.push(`    ${paint(frame, ANSI.dim, options.colors)}`);
    }
  }

  if (err.cause && typeof err.cause === 'object') {
    const cause = err.cause as Record<string, unknown>;
    const causeName =
      (typeof cause.type === 'string' && cause.type) ||
      (typeof cause.name === 'string' && cause.name) ||
      'Error';
    const causeMsg = typeof cause.message === 'string' ? cause.message : '';
    if (causeMsg) {
      lines.push(`  ${paint(`Caused by ${causeName}: ${causeMsg}`, ANSI.dim, options.colors)}`);
    }
  }

  return lines;
}

function resolveTimezoneOption(options: PrettyFormatOptions): ParsedLogTimezone {
  if (options.resolvedTimezone) {
    return options.resolvedTimezone;
  }
  if (options.utc) {
    return { kind: 'offset', offsetMinutes: 0 };
  }
  return parseLogTimezone(options.timezone) ?? { kind: 'local' };
}

export function formatPrettyLogLine(rawJson: string, options: PrettyFormatOptions = {}): string {
  const colors = options.colors ?? false;
  const showStackOnWarn = options.showStackOnWarn ?? false;
  const resolvedTimezone = resolveTimezoneOption(options);

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return rawJson.endsWith('\n') ? rawJson : `${rawJson}\n`;
    }
    throw error;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return rawJson.endsWith('\n') ? rawJson : `${rawJson}\n`;
  }

  const record = parsed as Record<string, unknown>;
  const levelNum = typeof record.level === 'number' ? record.level : 30;
  const levelDisplay = getLevelDisplay(levelNum);
  const timestamp = formatTimestamp(record.time, resolvedTimezone);
  const msg = typeof record.msg === 'string' ? record.msg : '';
  const metaText = formatMetadata(record);

  const plainHeader = `${timestamp}  ${levelDisplay.label}  ${msg}`;
  const coloredHeader = `${paint(timestamp, ANSI.dim, colors)}  ${paint(levelDisplay.label, levelDisplay.color, colors)}  ${msg}`;

  const lines: string[] = [];
  if (metaText.length > 0 && plainHeader.length + 2 + metaText.length <= MAX_INLINE_WIDTH) {
    lines.push(`${coloredHeader}  ${paint(metaText, ANSI.dim, colors)}`);
  } else {
    lines.push(coloredHeader);
    if (metaText.length > 0) {
      lines.push(`  ${paint(metaText, ANSI.dim, colors)}`);
    }
  }

  const errorLines = formatErrorBlock(record.err, levelNum, msg, record.code !== undefined, {
    colors,
    showStackOnWarn,
  });
  lines.push(...errorLines);

  return `${lines.join('\n')}\n`;
}

export function createLogger(level: LogLevel = 'info', options: LoggerOptions = {}): Logger {
  const format: LogFormat = options.format ?? 'pretty';
  const colors = options.colors ?? (Boolean(process.stdout.isTTY) && !process.env.NO_COLOR);
  const output = options.output ?? process.stdout;
  const showStackOnWarn = level === 'debug' || level === 'trace';
  const resolvedTimezone = parseLogTimezone(options.timezone) ?? { kind: 'local' };

  const destination: DestinationStream =
    format === 'json'
      ? {
          write(chunk: string): void {
            output.write(chunk);
          },
        }
      : {
          write(chunk: string): void {
            output.write(formatPrettyLogLine(chunk, { colors, showStackOnWarn, resolvedTimezone }));
          },
        };

  return pino(
    {
      level,
      base: { service: 'abel' },
      redact: {
        paths: [
          'discordToken',
          'spotifyClientSecret',
          'token',
          'accessToken',
          'authorization',
          'headers.authorization',
          'headers.Authorization',
          'req.headers.authorization',
        ],
        censor: '[REDACTED]',
      },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    destination,
  );
}
