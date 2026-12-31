export type ErrorCode =
  | 'CONFIG_ERROR'
  | 'DATABASE_ERROR'
  | 'LIBRARY_ERROR'
  | 'PATH_TRAVERSAL'
  | 'RESOLVER_ERROR'
  | 'URL_BLOCKED'
  | 'SPOTIFY_UNAVAILABLE'
  | 'YOUTUBE_EXTRACTION_FAILED'
  | 'YOUTUBE_VIDEO_UNAVAILABLE'
  | 'PLAYBACK_ERROR'
  | 'VOICE_CONNECTION_FAILED'
  | 'AUTHORIZATION_ERROR';

export interface AbelErrorOptions {
  code: ErrorCode;
  userMessage: string;
  cause?: unknown;
}

export class AbelError extends Error {
  public readonly code: ErrorCode;
  public readonly userMessage: string;

  public constructor(message: string, options: AbelErrorOptions) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code;
    this.userMessage = options.userMessage;
  }
}

export class ConfigError extends AbelError {
  public constructor(message: string, cause?: unknown) {
    super(message, {
      code: 'CONFIG_ERROR',
      userMessage: 'Bot configuration is invalid. Check server logs.',
      cause,
    });
  }
}

export class DatabaseError extends AbelError {
  public constructor(message: string, cause?: unknown) {
    super(message, {
      code: 'DATABASE_ERROR',
      userMessage: 'A local database error occurred. Please try again.',
      cause,
    });
  }
}

export class LibraryError extends AbelError {
  public constructor(
    message: string,
    userMessage = 'Failed to access the local music library.',
    code: 'LIBRARY_ERROR' | 'PATH_TRAVERSAL' = 'LIBRARY_ERROR',
    cause?: unknown,
  ) {
    super(message, { code, userMessage, cause });
  }
}

export class ResolverError extends AbelError {
  public constructor(
    message: string,
    userMessage: string,
    code:
      | 'RESOLVER_ERROR'
      | 'URL_BLOCKED'
      | 'SPOTIFY_UNAVAILABLE'
      | 'YOUTUBE_EXTRACTION_FAILED'
      | 'YOUTUBE_VIDEO_UNAVAILABLE' = 'RESOLVER_ERROR',
    cause?: unknown,
  ) {
    super(message, { code, userMessage, cause });
  }
}

export class PlaybackError extends AbelError {
  public constructor(
    message: string,
    userMessage = 'Audio playback failed for this track.',
    code: 'PLAYBACK_ERROR' | 'VOICE_CONNECTION_FAILED' = 'PLAYBACK_ERROR',
    cause?: unknown,
  ) {
    super(message, { code, userMessage, cause });
  }
}

export class AuthorizationError extends AbelError {
  public constructor(userMessage: string, message = userMessage) {
    super(message, {
      code: 'AUTHORIZATION_ERROR',
      userMessage,
    });
  }
}

export function formatUnknownError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
