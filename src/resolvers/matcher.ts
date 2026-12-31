import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import type { AbelDb } from '../db/client.js';
import { searchLocalTracksFts } from '../db/fts.js';
import type { LocalTrackRow } from '../db/schema.js';
import {
  findLocalTracksByIsrc,
  findLocalTracksByNormalized,
  getCachedSpotifyResolution,
  getLocalTrackById,
  upsertSpotifyResolution,
} from '../db/store.js';
import { ResolverError } from '../errors.js';
import {
  extractPrimaryArtist,
  hasVariantConflict,
  normalizeTrackText,
  tokenSimilarity,
} from '../library/normalizer.js';
import type { SpotifyTrackMeta } from './spotify.js';
import type { MatchMethod } from './types.js';
import type { YouTubeResolver, YouTubeVideoMeta, YtdlpCallOptions } from './youtube.js';

const YOUTUBE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOCAL_FTS_ACCEPT_THRESHOLD = 0.85;
/** A close duration alone scores 0.25, which keeps matches whose title is in another script. */
const YOUTUBE_ACCEPT_THRESHOLD = 0.25;
const YOUTUBE_CACHE_THRESHOLD = 0.5;

export interface LocalMatchResult {
  track: LocalTrackRow;
  method: 'isrc' | 'exact_norm' | 'fts';
  confidence: number;
}

export type SpotifyAudioMatch =
  | {
      kind: 'local';
      localTrack: LocalTrackRow;
      method: 'isrc' | 'exact_norm' | 'fts';
      confidence: number;
      fromCache: boolean;
    }
  | {
      kind: 'youtube';
      videoId: string;
      method: 'yt_search';
      confidence: number;
      fromCache: boolean;
    };

function codecQualityRank(codec: string | null): number {
  const value = (codec ?? '').toLowerCase();
  if (
    value.includes('flac') ||
    value.includes('alac') ||
    value.includes('pcm') ||
    value.includes('wav')
  ) {
    return 4;
  }
  if (value.includes('opus')) return 3;
  if (value.includes('aac') || value.includes('m4a') || value.includes('vorbis')) return 2;
  return 1;
}

export function pickHighestQualityLocal(candidates: LocalTrackRow[]): LocalTrackRow | undefined {
  if (candidates.length === 0) return undefined;
  return [...candidates].sort((a, b) => {
    const codecDiff = codecQualityRank(b.codec) - codecQualityRank(a.codec);
    if (codecDiff !== 0) return codecDiff;
    return (b.bitrate ?? 0) - (a.bitrate ?? 0);
  })[0];
}

function durationProximityScore(targetMs: number, candidateMs: number): number {
  if (targetMs <= 0 || candidateMs <= 0) return 0.7;
  const delta = Math.abs(targetMs - candidateMs);
  if (delta <= 2_000) return 1.0;
  if (delta <= 5_000) return 0.9;
  if (delta <= 10_000) return 0.75;
  if (delta <= 15_000) return 0.5;
  return 0.0;
}

export function scoreLocalCandidate(
  target: { title: string; artist: string; durationMs: number },
  candidate: LocalTrackRow,
): number {
  if (hasVariantConflict(target.title, candidate.title)) {
    return 0;
  }
  if (target.durationMs > 0 && candidate.durationMs > 0) {
    if (Math.abs(target.durationMs - candidate.durationMs) > 12_000) {
      return 0;
    }
  }

  const titleSim = tokenSimilarity(target.title, candidate.title);
  const artistSim = Math.max(
    tokenSimilarity(target.artist, candidate.artist),
    tokenSimilarity(extractPrimaryArtist(target.artist), candidate.normalizedArtist),
  );
  const durScore = durationProximityScore(target.durationMs, candidate.durationMs);

  return 0.45 * titleSim + 0.35 * artistSim + 0.2 * durScore;
}

export function matchTrackLocally(
  db: AbelDb,
  sqlite: Database.Database,
  target: { title: string; artist: string; durationMs: number; isrc: string | null },
): LocalMatchResult | null {
  // Pass A: Exact ISRC
  if (target.isrc) {
    const isrcHits = findLocalTracksByIsrc(db, target.isrc);
    const bestIsrc = pickHighestQualityLocal(isrcHits);
    if (bestIsrc) {
      return { track: bestIsrc, method: 'isrc', confidence: 1.0 };
    }
  }

  // Pass B: Exact normalized primary artist + title within ±5s (or ±10s when duration absent)
  const normTitle = normalizeTrackText(target.title);
  const normArtist = extractPrimaryArtist(target.artist);
  if (normTitle && normArtist) {
    const exactHits = findLocalTracksByNormalized(db, normArtist, normTitle).filter((candidate) => {
      if (hasVariantConflict(target.title, candidate.title)) return false;
      if (target.durationMs <= 0 || candidate.durationMs <= 0) return true;
      return Math.abs(target.durationMs - candidate.durationMs) <= 5_000;
    });
    const bestExact = pickHighestQualityLocal(exactHits);
    if (bestExact) {
      return { track: bestExact, method: 'exact_norm', confidence: 0.95 };
    }
  }

  // Pass C: FTS5 candidate scoring
  const ftsHits = searchLocalTracksFts(sqlite, `${target.artist} ${target.title}`, 10);
  let bestCandidate: LocalTrackRow | null = null;
  let bestScore = 0;

  for (const hit of ftsHits) {
    const score = scoreLocalCandidate(target, hit.track);
    if (score > bestScore) {
      bestScore = score;
      bestCandidate = hit.track;
    }
  }

  if (bestCandidate && bestScore >= LOCAL_FTS_ACCEPT_THRESHOLD) {
    return {
      track: bestCandidate,
      method: 'fts',
      confidence: Number(bestScore.toFixed(3)),
    };
  }

  return null;
}

export function scoreYouTubeCandidate(
  target: { title: string; artist: string; durationMs: number },
  candidate: YouTubeVideoMeta,
): number {
  if (candidate.isLive) return -1;

  let score = 0;
  const combinedCandidate = `${candidate.artist} ${candidate.title}`;
  const titleSim = tokenSimilarity(target.title, candidate.title);
  const artistSim = Math.max(
    tokenSimilarity(target.artist, candidate.artist),
    tokenSimilarity(extractPrimaryArtist(target.artist), combinedCandidate),
  );

  score += 0.45 * titleSim + 0.3 * artistSim;

  if (target.durationMs > 0 && candidate.durationMs > 0) {
    const delta = Math.abs(target.durationMs - candidate.durationMs);
    if (delta <= 5_000) score += 0.25;
    else if (delta <= 15_000) score += 0.12;
    else if (delta > 30_000) score -= 0.3;
  }

  // Prefer official Topic / audio uploads over skits/music videos
  if (candidate.artist.endsWith(' - Topic')) {
    score += 0.15;
  }
  if (/\bofficial\s+audio\b/i.test(candidate.title)) {
    score += 0.08;
  }
  if (hasVariantConflict(target.title, candidate.title)) {
    score -= 0.45;
  }

  return score;
}

export async function resolveSpotifyTrackToAudio(
  deps: {
    db: AbelDb;
    sqlite: Database.Database;
    youtube: YouTubeResolver;
    logger: Logger;
  },
  track: SpotifyTrackMeta,
  options: YtdlpCallOptions & { excludeVideoIds?: ReadonlySet<string> } = {},
): Promise<SpotifyAudioMatch> {
  const now = Date.now();
  const cached = getCachedSpotifyResolution(deps.db, track.spotifyTrackId, now);

  if (cached) {
    if (cached.resolvedType === 'local' && cached.localTrackId !== null) {
      const localTrack = getLocalTrackById(deps.db, cached.localTrackId);
      if (localTrack) {
        return {
          kind: 'local',
          localTrack,
          method: cached.matchMethod as 'isrc' | 'exact_norm' | 'fts',
          confidence: cached.confidence,
          fromCache: true,
        };
      }
    } else if (cached.resolvedType === 'youtube' && cached.youtubeVideoId) {
      return {
        kind: 'youtube',
        videoId: cached.youtubeVideoId,
        method: 'yt_search',
        confidence: cached.confidence,
        fromCache: true,
      };
    }
  }

  // Stage 1: Try Local DB first
  const localMatch = matchTrackLocally(deps.db, deps.sqlite, {
    title: track.title,
    artist: track.artist,
    durationMs: track.durationMs,
    isrc: track.isrc,
  });

  if (localMatch) {
    upsertSpotifyResolution(deps.db, {
      spotifyTrackId: track.spotifyTrackId,
      resolvedType: 'local',
      localTrackId: localMatch.track.id,
      youtubeVideoId: null,
      matchMethod: localMatch.method,
      confidence: localMatch.confidence,
      resolvedAt: now,
      expiresAt: null,
    });
    deps.logger.debug(
      {
        spotifyTrackId: track.spotifyTrackId,
        localTrackId: localMatch.track.id,
        method: localMatch.method,
        confidence: localMatch.confidence,
      },
      'Matched Spotify track to local library',
    );
    return {
      kind: 'local',
      localTrack: localMatch.track,
      method: localMatch.method,
      confidence: localMatch.confidence,
      fromCache: false,
    };
  }

  // Stage 2: YouTube audio-weighted fallback
  const primaryArtist = track.artists[0] ?? track.artist;
  const searchQuery = `${primaryArtist} - ${track.title} audio`;
  const ytCandidates = (await deps.youtube.search(searchQuery, 5, options)).filter(
    (candidate) => !options.excludeVideoIds?.has(candidate.videoId),
  );

  if (ytCandidates.length === 0) {
    throw new ResolverError(
      `No YouTube fallback found for Spotify track ${track.spotifyTrackId} (${searchQuery})`,
      `Could not find playable audio for "${track.artist} - ${track.title}".`,
      'RESOLVER_ERROR',
    );
  }

  let bestVideo = ytCandidates[0]!;
  let bestScore = scoreYouTubeCandidate(track, bestVideo);

  for (let i = 1; i < ytCandidates.length; i += 1) {
    const candidate = ytCandidates[i]!;
    const score = scoreYouTubeCandidate(track, candidate);
    if (score > bestScore) {
      bestScore = score;
      bestVideo = candidate;
    }
  }

  if (bestScore < YOUTUBE_ACCEPT_THRESHOLD) {
    throw new ResolverError(
      `Best YouTube match for Spotify track ${track.spotifyTrackId} scored only ${bestScore.toFixed(3)}`,
      `Could not find a good YouTube match for "${track.artist} - ${track.title}".`,
    );
  }

  const normalizedConfidence = Math.max(0, Math.min(1, Number(bestScore.toFixed(3))));
  const matchMethod: MatchMethod = 'yt_search';

  if (normalizedConfidence >= YOUTUBE_CACHE_THRESHOLD) {
    upsertSpotifyResolution(deps.db, {
      spotifyTrackId: track.spotifyTrackId,
      resolvedType: 'youtube',
      localTrackId: null,
      youtubeVideoId: bestVideo.videoId,
      matchMethod,
      confidence: normalizedConfidence,
      resolvedAt: now,
      expiresAt: now + YOUTUBE_CACHE_TTL_MS,
    });
  }

  deps.logger.debug(
    {
      spotifyTrackId: track.spotifyTrackId,
      youtubeVideoId: bestVideo.videoId,
      confidence: normalizedConfidence,
    },
    'Resolved Spotify track via YouTube fallback',
  );

  return {
    kind: 'youtube',
    videoId: bestVideo.videoId,
    method: 'yt_search',
    confidence: normalizedConfidence,
    fromCache: false,
  };
}
