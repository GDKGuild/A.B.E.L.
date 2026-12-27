import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { getLocalTrackCount, getRandomLocalTracks } from '../db/store.js';
import { ResolverError } from '../errors.js';
import {
  localRowToTrackRef,
  spotifyMetaToPendingTrackRef,
  youtubeMetaToTrackRef,
  type TrackRouter,
} from './router.js';
import type { SpotifyMetadataClient } from './spotify.js';
import type { TrackOrigin, TrackRef } from './types.js';
import type { YouTubeResolver } from './youtube.js';

export type RandomSourceOption = 'any' | 'local' | 'youtube' | 'spotify';

export const YOUTUBE_RANDOM_SEEDS = [
  'indie rock official audio',
  'synthwave music track',
  'city pop official audio',
  'lofi hip hop beats track',
  'classic rock hits official audio',
  'pop hits official audio',
  'r&b soul official audio',
  'jazz instrumental track',
  'electronic dance music official audio',
  'acoustic guitar song official audio',
  'j-pop official audio',
  'k-pop official audio',
  'alternative rock official audio',
  'funk groove official audio',
  'hip hop official audio',
  'anime soundtrack official audio',
  'chillhop instrumental track',
  'piano soundtrack music',
  '2000s pop hits official audio',
  '2010s hits official audio',
] as const;

const MIN_YT_SONG_MS = 60_000;
const MAX_YT_SONG_MS = 10 * 60 * 1000;

export interface RandomizerDeps {
  sqlite: Database.Database;
  router: TrackRouter;
  youtube: YouTubeResolver;
  spotify: SpotifyMetadataClient;
}

export interface RandomTrackRequest {
  source: RandomSourceOption;
  count: number;
  requestedBy: string;
  excludeLocalIds?: ReadonlySet<number>;
  excludeYoutubeIds?: ReadonlySet<string>;
  excludeSpotifyIds?: ReadonlySet<string>;
}

function shuffleInPlace<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
  return items;
}

export async function resolveRandomTracks(
  deps: RandomizerDeps,
  req: RandomTrackRequest,
): Promise<TrackRef[]> {
  const safeCount = Math.max(1, Math.min(10, Math.trunc(req.count)));
  const localCount = getLocalTrackCount(deps.sqlite);

  if (req.source === 'local' && localCount === 0) {
    throw new ResolverError(
      'Random local track requested with empty local_tracks table',
      'Your local music library is empty. Add audio files to `MUSIC_DIRS` and run `/library scan`.',
    );
  }

  // Decide how many tracks to draw from each concrete source.
  const counts: Record<TrackOrigin, number> = { local: 0, youtube: 0, spotify: 0 };

  if (req.source === 'any') {
    const pool: TrackOrigin[] =
      localCount > 0 ? ['local', 'youtube', 'spotify'] : ['youtube', 'spotify'];
    for (let i = 0; i < safeCount; i += 1) {
      const picked = pool[crypto.randomInt(pool.length)]!;
      counts[picked] += 1;
    }
  } else {
    counts[req.source] = safeCount;
  }

  const collected: TrackRef[] = [];

  if (counts.local > 0) {
    const localRows = getRandomLocalTracks(
      deps.sqlite,
      counts.local,
      req.excludeLocalIds ?? new Set(),
    );
    for (const row of localRows) {
      collected.push(localRowToTrackRef(row, req.requestedBy));
    }
  }

  if (counts.youtube > 0) {
    const seed = YOUTUBE_RANDOM_SEEDS[crypto.randomInt(YOUTUBE_RANDOM_SEEDS.length)]!;
    const candidates = await deps.youtube.search(seed, 10, { priority: 'normal' });
    const excludedYt = req.excludeYoutubeIds ?? new Set<string>();

    const nonLive = candidates.filter((v) => !v.isLive);
    const songLength = nonLive.filter(
      (v) =>
        v.durationMs === 0 || (v.durationMs >= MIN_YT_SONG_MS && v.durationMs <= MAX_YT_SONG_MS),
    );
    const pool = songLength.length > 0 ? songLength : nonLive.length > 0 ? nonLive : candidates;
    const shuffled = shuffleInPlace([...pool]);
    const fresh = shuffled.filter((v) => !excludedYt.has(v.videoId));
    const fallback = shuffled.filter((v) => excludedYt.has(v.videoId));
    const chosen = [...fresh, ...fallback].slice(0, counts.youtube);

    if (chosen.length === 0) {
      throw new ResolverError(
        `YouTube random search returned 0 results for seed "${seed}"`,
        'Could not find a random YouTube track right now. Please try again.',
        'YOUTUBE_EXTRACTION_FAILED',
      );
    }

    for (const video of chosen) {
      collected.push(youtubeMetaToTrackRef(video, req.requestedBy));
    }
  }

  if (counts.spotify > 0) {
    const spotifyMetas = await deps.spotify.getRandomTracks(
      counts.spotify,
      req.excludeSpotifyIds ?? new Set(),
    );
    for (let i = 0; i < spotifyMetas.length; i += 1) {
      const pending = spotifyMetaToPendingTrackRef(spotifyMetas[i]!, req.requestedBy);
      // Resolve immediately for a single track so the reply shows SP->LOCAL or SP->YT right away.
      if (safeCount === 1) {
        collected.push(await deps.router.resolvePendingSpotifyRef(pending));
      } else {
        collected.push(pending);
      }
    }
  }

  if (collected.length === 0) {
    throw new ResolverError(
      `Randomizer produced 0 tracks for source=${req.source}`,
      'Could not pick a random track right now. Please try again.',
    );
  }

  return shuffleInPlace(collected);
}
