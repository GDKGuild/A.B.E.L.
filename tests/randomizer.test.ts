import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type DatabaseContext } from '../src/db/client.js';
import { localTracks } from '../src/db/schema.js';
import { ResolverError } from '../src/errors.js';
import { resolveRandomTracks } from '../src/resolvers/randomizer.js';
import type { TrackRouter } from '../src/resolvers/router.js';
import type { SpotifyMetadataClient } from '../src/resolvers/spotify.js';
import type { TrackRef } from '../src/resolvers/types.js';
import type { YouTubeResolver } from '../src/resolvers/youtube.js';

describe('/random multi-source track randomizer', () => {
  let ctx: DatabaseContext | null = null;

  afterEach(() => {
    ctx?.close();
    ctx = null;
  });

  it('picks random local tracks while avoiding already-queued IDs and throws when local library is empty', async () => {
    ctx = openDatabase(':memory:');
    const deps = {
      sqlite: ctx.sqlite,
      router: {} as unknown as TrackRouter,
      youtube: {} as unknown as YouTubeResolver,
      spotify: {} as unknown as SpotifyMetadataClient,
    };

    await expect(
      resolveRandomTracks(deps, { source: 'local', count: 1, requestedBy: 'user-1' }),
    ).rejects.toThrow(ResolverError);

    const inserted = ctx.db
      .insert(localTracks)
      .values([
        {
          filePath: '/music/a.flac',
          mtimeMs: 1,
          fileSize: 100,
          title: 'Song A',
          artist: 'Artist A',
          durationMs: 180_000,
          codec: 'FLAC',
          normalizedTitle: 'song a',
          normalizedArtist: 'artist a',
          indexedAt: 1,
        },
        {
          filePath: '/music/b.flac',
          mtimeMs: 1,
          fileSize: 100,
          title: 'Song B',
          artist: 'Artist B',
          durationMs: 200_000,
          codec: 'FLAC',
          normalizedTitle: 'song b',
          normalizedArtist: 'artist b',
          indexedAt: 1,
        },
      ])
      .returning({ id: localTracks.id })
      .all();

    const firstId = inserted[0]!.id;
    const picked = await resolveRandomTracks(deps, {
      source: 'local',
      count: 1,
      requestedBy: 'user-1',
      excludeLocalIds: new Set([firstId]),
    });

    expect(picked).toHaveLength(1);
    expect(picked[0]?.origin).toBe('local');
    expect(picked[0]?.title).toBe('Song B');
  });

  it('filters out livestreams and long mixes when picking random YouTube tracks', async () => {
    ctx = openDatabase(':memory:');
    const ytSearch = vi.fn(async () => [
      {
        videoId: 'live1111111',
        title: '24/7 Lofi Radio',
        artist: 'Radio',
        durationMs: 0,
        isLive: true,
        displayUrl: 'https://www.youtube.com/watch?v=live1111111',
      },
      {
        videoId: 'mix22222222',
        title: '2 Hour Compilation',
        artist: 'Mixes',
        durationMs: 7_200_000,
        isLive: false,
        displayUrl: 'https://www.youtube.com/watch?v=mix22222222',
      },
      {
        videoId: 'song3333333',
        title: 'Normal Song',
        artist: 'Band',
        durationMs: 210_000,
        isLive: false,
        displayUrl: 'https://www.youtube.com/watch?v=song3333333',
      },
    ]);

    const tracks = await resolveRandomTracks(
      {
        sqlite: ctx.sqlite,
        router: {} as unknown as TrackRouter,
        youtube: { search: ytSearch } as unknown as YouTubeResolver,
        spotify: {} as unknown as SpotifyMetadataClient,
      },
      { source: 'youtube', count: 1, requestedBy: 'user-1' },
    );

    expect(tracks).toHaveLength(1);
    expect(tracks[0]?.youtubeVideoId).toBe('song3333333');
    expect(tracks[0]?.origin).toBe('youtube');
  });

  it('resolves a single random Spotify track immediately and queues multi-track Spotify picks lazily', async () => {
    ctx = openDatabase(':memory:');
    const getRandomTracks = vi.fn(async (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        spotifyTrackId: `${idx + 1}`.padStart(22, 'S'),
        title: `Spotify Track ${idx + 1}`,
        artist: 'Spotify Artist',
        artists: ['Spotify Artist'],
        album: 'Album',
        durationMs: 195_000,
        isrc: null,
        displayUrl: `https://open.spotify.com/track/${`${idx + 1}`.padStart(22, 'S')}`,
      })),
    );

    const resolvePendingSpotifyRef = vi.fn(async (track: TrackRef): Promise<TrackRef> => ({
      ...track,
      playbackSource: 'youtube',
      youtubeVideoId: 'resolvedYt1',
      matchMethod: 'yt_search',
    }));

    const deps = {
      sqlite: ctx.sqlite,
      router: { resolvePendingSpotifyRef } as unknown as TrackRouter,
      youtube: {} as unknown as YouTubeResolver,
      spotify: { getRandomTracks } as unknown as SpotifyMetadataClient,
    };

    const single = await resolveRandomTracks(deps, {
      source: 'spotify',
      count: 1,
      requestedBy: 'user-1',
    });
    expect(single).toHaveLength(1);
    expect(single[0]?.playbackSource).toBe('youtube');
    expect(resolvePendingSpotifyRef).toHaveBeenCalledTimes(1);

    const multi = await resolveRandomTracks(deps, {
      source: 'spotify',
      count: 3,
      requestedBy: 'user-1',
    });
    expect(multi).toHaveLength(3);
    expect(multi.every((t) => t.playbackSource === 'pending_spotify')).toBe(true);
    expect(resolvePendingSpotifyRef).toHaveBeenCalledTimes(1);
  });

  it('skips local source automatically in source=any mode when local library is empty', async () => {
    ctx = openDatabase(':memory:');
    const ytSearch = vi.fn(async () => [
      {
        videoId: 'ytTrack1234',
        title: 'YT Pick',
        artist: 'YT Artist',
        durationMs: 200_000,
        isLive: false,
        displayUrl: 'https://www.youtube.com/watch?v=ytTrack1234',
      },
    ]);
    const getRandomTracks = vi.fn(async () => [
      {
        spotifyTrackId: '1111111111111111111111',
        title: 'SP Pick',
        artist: 'SP Artist',
        artists: ['SP Artist'],
        album: null,
        durationMs: 200_000,
        isrc: null,
        displayUrl: 'https://open.spotify.com/track/1111111111111111111111',
      },
    ]);
    const resolvePendingSpotifyRef = vi.fn(async (t: TrackRef) => ({
      ...t,
      playbackSource: 'youtube' as const,
      youtubeVideoId: 'spYt1234567',
    }));

    const picked = await resolveRandomTracks(
      {
        sqlite: ctx.sqlite,
        router: { resolvePendingSpotifyRef } as unknown as TrackRouter,
        youtube: { search: ytSearch } as unknown as YouTubeResolver,
        spotify: { getRandomTracks } as unknown as SpotifyMetadataClient,
      },
      { source: 'any', count: 1, requestedBy: 'user-1' },
    );

    expect(picked).toHaveLength(1);
    expect(['youtube', 'spotify']).toContain(picked[0]?.origin);
  });
});
