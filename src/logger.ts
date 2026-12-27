import pino, { type Logger } from 'pino';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

export function createLogger(level: LogLevel = 'info'): Logger {
  return pino({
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
  });
}
