import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import type { AbelDb } from '../db/client.js';
import { searchLocalTracksFts } from '../db/fts.js';
import type { LocalTrackRow } from '../db/schema.js';
import { deleteSpotifyResolution, getLocalTrackById } from '../db/store.js';
import { ResolverError } from '../errors.js';
import { assertWithinMusicDirs } from '../library/pathGuard.js';
import { tokenSimilarity } from '../library/normalizer.js';
import type { LocalLibraryScanner } from '../library/scanner.js';
import { resolveSpotifyTrackToAudio } from './matcher.js';
import type { SpotifyMetadataClient, SpotifyTrackMeta } from './spotify.js';
import type {
  ResolutionBatch,
  ResolvedPlaybackTarget,
  SourcePreference,
  TrackRef,
} from './types.js';
import { classifyAndValidateUrl, resolveSpotifyShortLink } from './urlGuard.js';
import type { YouTubeResolver, YouTubeVideoMeta, YtdlpCallOptions } from './youtube.js';

const LOCAL_AUTOCOMPLETE_PREFIX = 'local:';
const AUTO_LOCAL_ACCEPT_THRESHOLD = 0.88;
const PREFETCHED_URL_MAX_AGE_MS = 10 * 60 * 1000;
const MAX_UNAVAILABLE_VIDEO_IDS = 1_000;

export interface ResolveTargetOptions extends YtdlpCallOptions {
  forceFresh?: boolean;
}

export function localRowToTrackRef(row: LocalTrackRow, requestedBy: string): TrackRef {
  return {
    uid: crypto.randomUUID(),
    origin: 'local',
    playbackSource: 'local',
    title: row.title,
    artist: row.artist,
    album: row.album,
    durationMs: row.durationMs,
    isLive: false,
    requestedBy,
    displayUrl: null,
    localTrackId: row.id,
    localCodec: row.codec,
    replaygainTrackDb: row.replaygainTrackDb,
    youtubeVideoId: null,
    spotifyTrackId: null,
    spotifyIsrc: row.isrc,
    matchMethod: null,
  };
}

export function youtubeMetaToTrackRef(meta: YouTubeVideoMeta, requestedBy: string): TrackRef {
  return {
    uid: crypto.randomUUID(),
    origin: 'youtube',
    playbackSource: 'youtube',
    title: meta.title,
    artist: meta.artist,
    album: null,
    durationMs: meta.durationMs,
    isLive: meta.isLive,
    requestedBy,
    displayUrl: meta.displayUrl,
    localTrackId: null,
    localCodec: null,
    replaygainTrackDb: null,
    youtubeVideoId: meta.videoId,
    prefetchedStreamUrl: meta.streamUrl ?? null,
    prefetchedStreamAt: meta.streamUrl ? Date.now() : null,
    spotifyTrackId: null,
    spotifyIsrc: null,
    matchMethod: null,
  };
}

export function spotifyMetaToPendingTrackRef(
  meta: SpotifyTrackMeta,
  requestedBy: string,
): TrackRef {
  return {
    uid: crypto.randomUUID(),
    origin: 'spotify',
    playbackSource: 'pending_spotify',
    title: meta.title,
    artist: meta.artist,
    album: meta.album,
    durationMs: meta.durationMs,
    isLive: false,
    requestedBy,
    displayUrl: meta.displayUrl,
    localTrackId: null,
    localCodec: null,
    replaygainTrackDb: null,
    youtubeVideoId: null,
    spotifyTrackId: meta.spotifyTrackId,
    spotifyIsrc: meta.isrc,
    matchMethod: null,
  };
}

export interface TrackRouterDeps {
  db: AbelDb;
  sqlite: Database.Database;
  scanner: LocalLibraryScanner;
  youtube: YouTubeResolver;
  spotify: SpotifyMetadataClient;
  logger: Logger;
}

export class TrackRouter {
  private readonly unavailableVideoIds = new Set<string>();

  public constructor(private readonly deps: TrackRouterDeps) {}

  private markVideoUnavailable(videoId: string): void {
    this.unavailableVideoIds.add(videoId);
    if (this.unavailableVideoIds.size > MAX_UNAVAILABLE_VIDEO_IDS) {
      const oldest = this.unavailableVideoIds.values().next().value;
      if (oldest) this.unavailableVideoIds.delete(oldest);
    }
  }

  public async resolveQuery(
    rawQuery: string,
    requestedBy: string,
    options: { source: SourcePreference; preferLocal: boolean },
  ): Promise<ResolutionBatch> {
    const query = rawQuery.trim();
    if (!query) {
      throw new ResolverError(
        'Empty query passed to TrackRouter',
        'Please provide a track name, YouTube URL, or Spotify URL.',
      );
    }

    // 1. Direct autocomplete selection: "local:<id>"
    if (query.startsWith(LOCAL_AUTOCOMPLETE_PREFIX)) {
      const id = Number.parseInt(query.slice(LOCAL_AUTOCOMPLETE_PREFIX.length), 10);
      if (!Number.isInteger(id) || id <= 0) {
        throw new ResolverError(
          `Invalid local track token: ${query}`,
          'Invalid local track selection.',
        );
      }
      const row = getLocalTrackById(this.deps.db, id);
      if (!row) {
        throw new ResolverError(
          `Local track ID ${id} not found`,
          'That local track is no longer in the library. Run `/library scan`.',
        );
      }
      return { tracks: [localRowToTrackRef(row, requestedBy)] };
    }

    // 2. URL classification & strict host validation
    const classified = classifyAndValidateUrl(query);
    if (classified) {
      if (classified.provider === 'youtube') {
        const result = await this.deps.youtube.extractUrlMetadata(
          classified.canonicalUrl,
          classified.kind === 'playlist',
        );
        if (result.videos.length === 0) {
          throw new ResolverError(
            `No playable YouTube items found for ${classified.canonicalUrl}`,
            'No playable videos were found at that YouTube link.',
          );
        }
        return {
          playlistTitle: result.playlistTitle,
          tracks: result.videos.map((video) => youtubeMetaToTrackRef(video, requestedBy)),
        };
      }

      const spotifyEntity =
        classified.provider === 'spotify_short'
          ? await resolveSpotifyShortLink(classified.url)
          : classified;

      const collection = await this.deps.spotify.resolveEntity(
        spotifyEntity.kind,
        spotifyEntity.id,
      );

      if (collection.tracks.length === 0) {
        throw new ResolverError(
          `Spotify ${spotifyEntity.kind} ${spotifyEntity.id} returned 0 tracks`,
          'No playable tracks were found at that Spotify link.',
          'SPOTIFY_UNAVAILABLE',
        );
      }

      // Single Spotify track resolves immediately so user gets immediate SP->LOCAL / SP->YT feedback.
      if (collection.tracks.length === 1) {
        const singleMeta = collection.tracks[0]!;
        const resolvedRef = await this.resolvePendingSpotifyRef(
          spotifyMetaToPendingTrackRef(singleMeta, requestedBy),
        );
        return { tracks: [resolvedRef] };
      }

      // Multi-track album/playlist queues lazily; playback JIT resolves each track in turn.
      const tracks = collection.tracks.map((meta) =>
        spotifyMetaToPendingTrackRef(meta, requestedBy),
      );
      const notice = collection.truncatedByEmbedCap
        ? 'Loaded first 100 tracks via Spotify embed fallback (configure Spotify API credentials for larger playlists).'
        : undefined;

      return {
        playlistTitle: collection.title,
        tracks,
        notice,
      };
    }

    // 3. Plain-text query routed by source preference
    if (options.source === 'local') {
      const hits = searchLocalTracksFts(this.deps.sqlite, query, 1);
      const top = hits[0];
      if (!top) {
        throw new ResolverError(
          `No local track matched query "${query}"`,
          `No local tracks found matching "${query}".`,
        );
      }
      return { tracks: [localRowToTrackRef(top.track, requestedBy)] };
    }

    if (options.source === 'spotify') {
      const found = await this.deps.spotify.searchTrack(query);
      if (!found) {
        throw new ResolverError(
          `Spotify search returned no track for "${query}"`,
          `No Spotify tracks found matching "${query}".`,
        );
      }
      const resolvedRef = await this.resolvePendingSpotifyRef(
        spotifyMetaToPendingTrackRef(found, requestedBy),
      );
      return { tracks: [resolvedRef] };
    }

    if (options.source === 'auto' && options.preferLocal) {
      const hits = searchLocalTracksFts(this.deps.sqlite, query, 3);
      const best = hits[0];
      if (best) {
        const score = Math.max(
          tokenSimilarity(query, best.track.title),
          tokenSimilarity(query, `${best.track.artist} ${best.track.title}`),
        );
        if (score >= AUTO_LOCAL_ACCEPT_THRESHOLD) {
          return { tracks: [localRowToTrackRef(best.track, requestedBy)] };
        }
      }
    }

    // Default / YouTube text search
    const ytResults = await this.deps.youtube.search(query, 1);
    const first = ytResults[0];
    if (!first) {
      throw new ResolverError(
        `No YouTube result found for "${query}"`,
        `No tracks found matching "${query}".`,
      );
    }
    return { tracks: [youtubeMetaToTrackRef(first, requestedBy)] };
  }

  public async resolvePendingSpotifyRef(
    track: TrackRef,
    options: YtdlpCallOptions = {},
  ): Promise<TrackRef> {
    if (track.playbackSource !== 'pending_spotify' || !track.spotifyTrackId) {
      return track;
    }

    const match = await resolveSpotifyTrackToAudio(
      {
        db: this.deps.db,
        sqlite: this.deps.sqlite,
        youtube: this.deps.youtube,
        logger: this.deps.logger,
      },
      {
        spotifyTrackId: track.spotifyTrackId,
        title: track.title,
        artist: track.artist,
        artists: track.artist.split(/\s*,\s*/).filter(Boolean),
        album: track.album,
        durationMs: track.durationMs,
        isrc: track.spotifyIsrc,
        displayUrl: track.displayUrl ?? `https://open.spotify.com/track/${track.spotifyTrackId}`,
      },
      { ...options, excludeVideoIds: this.unavailableVideoIds },
    );

    if (match.kind === 'local') {
      return {
        ...track,
        playbackSource: 'local',
        localTrackId: match.localTrack.id,
        localCodec: match.localTrack.codec,
        replaygainTrackDb: match.localTrack.replaygainTrackDb,
        durationMs: track.durationMs || match.localTrack.durationMs,
        matchMethod: match.method,
      };
    }

    return {
      ...track,
      playbackSource: 'youtube',
      youtubeVideoId: match.videoId,
      matchMethod: match.method,
    };
  }

  public async resolvePlayableTarget(
    track: TrackRef,
    options: ResolveTargetOptions = {},
  ): Promise<ResolvedPlaybackTarget> {
    const resolvedTrack =
      track.playbackSource === 'pending_spotify'
        ? await this.resolvePendingSpotifyRef(track, options)
        : track;

    if (resolvedTrack.playbackSource === 'local') {
      if (resolvedTrack.localTrackId === null) {
        throw new ResolverError(
          'Local track missing localTrackId',
          'That local track reference is invalid.',
        );
      }
      const row = getLocalTrackById(this.deps.db, resolvedTrack.localTrackId);
      if (!row) {
        throw new ResolverError(
          `Local track ${resolvedTrack.localTrackId} deleted before playback`,
          'That local track is no longer available in the database.',
        );
      }
      const canonicalPath = assertWithinMusicDirs(
        row.filePath,
        this.deps.scanner.getAllowedRoots(),
      );
      return {
        kind: 'local',
        filePath: canonicalPath,
        track: resolvedTrack,
        replaygainTrackDb: row.replaygainTrackDb,
      };
    }

    if (!resolvedTrack.youtubeVideoId) {
      throw new ResolverError(
        'YouTube track missing youtubeVideoId',
        'Could not resolve YouTube video ID for playback.',
      );
    }

    if (
      !options.forceFresh &&
      resolvedTrack.prefetchedStreamUrl &&
      resolvedTrack.prefetchedStreamAt &&
      Date.now() - resolvedTrack.prefetchedStreamAt < PREFETCHED_URL_MAX_AGE_MS
    ) {
      return {
        kind: 'youtube',
        streamUrl: resolvedTrack.prefetchedStreamUrl,
        track: {
          ...resolvedTrack,
          prefetchedStreamUrl: null,
          prefetchedStreamAt: null,
        },
        resolvedAt: resolvedTrack.prefetchedStreamAt,
      };
    }

    let streamUrl: string;
    try {
      streamUrl = await this.deps.youtube.resolveStreamUrl(resolvedTrack.youtubeVideoId, options);
    } catch (error: unknown) {
      const canRematch =
        error instanceof ResolverError &&
        error.code === 'YOUTUBE_VIDEO_UNAVAILABLE' &&
        resolvedTrack.spotifyTrackId !== null;
      if (!canRematch) throw error;

      // Each retry excludes one more dead video, so this ends once the search candidates run out.
      this.markVideoUnavailable(resolvedTrack.youtubeVideoId);
      deleteSpotifyResolution(this.deps.db, resolvedTrack.spotifyTrackId!);
      return this.resolvePlayableTarget(
        { ...resolvedTrack, playbackSource: 'pending_spotify', youtubeVideoId: null },
        options,
      );
    }
    return {
      kind: 'youtube',
      streamUrl,
      track: resolvedTrack,
      resolvedAt: Date.now(),
    };
  }
}
