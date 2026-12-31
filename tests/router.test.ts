import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type DatabaseContext } from '../src/db/client.js';
import { localTracks } from '../src/db/schema.js';
import type { LocalLibraryScanner } from '../src/library/scanner.js';
import { getCachedSpotifyResolution } from '../src/db/store.js';
import { ResolverError } from '../src/errors.js';
import { createLogger } from '../src/logger.js';
import { TrackRouter, spotifyMetaToPendingTrackRef } from '../src/resolvers/router.js';
import type { SpotifyMetadataClient } from '../src/resolvers/spotify.js';
import type { YouTubeResolver } from '../src/resolvers/youtube.js';

describe('TrackRouter orchestration', () => {
  let ctx: DatabaseContext | null = null;

  afterEach(() => {
    ctx?.close();
    ctx = null;
  });

  it('routes local:<id>, auto local-preferring search, and YouTube fallback cleanly', async () => {
    ctx = openDatabase(':memory:');
    const inserted = ctx.db
      .insert(localTracks)
      .values({
        filePath: '/music/discovery/voyager.flac',
        mtimeMs: 1,
        fileSize: 1000,
        title: 'Voyager',
        artist: 'Daft Punk',
        durationMs: 227_000,
        codec: 'FLAC',
        normalizedTitle: 'voyager',
        normalizedArtist: 'daft punk',
        indexedAt: 1,
      })
      .returning({ id: localTracks.id })
      .get();

    const ytSearch = vi.fn(async () => [
      {
        videoId: 'yt123456789',
        title: 'Fallback Video',
        artist: 'Some Channel',
        durationMs: 200_000,
        isLive: false,
        displayUrl: 'https://www.youtube.com/watch?v=yt123456789',
      },
    ]);

    const router = new TrackRouter({
      db: ctx.db,
      sqlite: ctx.sqlite,
      scanner: { getAllowedRoots: () => ['/music'] } as unknown as LocalLibraryScanner,
      youtube: { search: ytSearch } as unknown as YouTubeResolver,
      spotify: {} as unknown as SpotifyMetadataClient,
      logger: createLogger('fatal'),
    });

    // 1. Direct autocomplete pick
    const byId = await router.resolveQuery(`local:${inserted.id}`, 'user-1', {
      source: 'auto',
      preferLocal: true,
    });
    expect(byId.tracks).toHaveLength(1);
    expect(byId.tracks[0]?.origin).toBe('local');
    expect(byId.tracks[0]?.title).toBe('Voyager');

    // 2. Auto query matching local library with high confidence does not hit YouTube
    const localAuto = await router.resolveQuery('Daft Punk Voyager', 'user-1', {
      source: 'auto',
      preferLocal: true,
    });
    expect(localAuto.tracks[0]?.origin).toBe('local');
    expect(ytSearch).not.toHaveBeenCalled();

    // 3. Unknown track falls back to YouTube
    const ytFallback = await router.resolveQuery('Completely Unindexed Song', 'user-1', {
      source: 'auto',
      preferLocal: true,
    });
    expect(ytFallback.tracks[0]?.origin).toBe('youtube');
    expect(ytFallback.tracks[0]?.youtubeVideoId).toBe('yt123456789');
    expect(ytSearch).toHaveBeenCalledTimes(1);
  });

  it('queues multi-track Spotify playlists lazily as pending_spotify', async () => {
    ctx = openDatabase(':memory:');
    const resolveEntity = vi.fn(async () => ({
      kind: 'playlist' as const,
      title: 'Roadtrip',
      truncatedByEmbedCap: true,
      tracks: [
        {
          spotifyTrackId: '1111111111111111111111',
          title: 'Song A',
          artist: 'Artist A',
          artists: ['Artist A'],
          album: null,
          durationMs: 200_000,
          isrc: null,
          displayUrl: 'https://open.spotify.com/track/1111111111111111111111',
        },
        {
          spotifyTrackId: '2222222222222222222222',
          title: 'Song B',
          artist: 'Artist B',
          artists: ['Artist B'],
          album: null,
          durationMs: 210_000,
          isrc: null,
          displayUrl: 'https://open.spotify.com/track/2222222222222222222222',
        },
      ],
    }));

    const router = new TrackRouter({
      db: ctx.db,
      sqlite: ctx.sqlite,
      scanner: { getAllowedRoots: () => [] } as unknown as LocalLibraryScanner,
      youtube: {} as unknown as YouTubeResolver,
      spotify: { resolveEntity } as unknown as SpotifyMetadataClient,
      logger: createLogger('fatal'),
    });

    const batch = await router.resolveQuery(
      'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
      'user-1',
      { source: 'auto', preferLocal: true },
    );

    expect(batch.playlistTitle).toBe('Roadtrip');
    expect(batch.tracks).toHaveLength(2);
    expect(batch.tracks[0]?.playbackSource).toBe('pending_spotify');
    expect(batch.notice).toContain('100 tracks');
  });

  it('replaces a cached Spotify match whose video was removed and rejects poor matches', async () => {
    ctx = openDatabase(':memory:');
    const video = (videoId: string, title: string, durationMs: number) => ({
      videoId,
      title,
      artist: 'Artist',
      durationMs,
      isLive: false,
      displayUrl: '',
    });
    const search = vi.fn(async () => [
      video('dead', 'Song', 200_000),
      video('alive', 'Song', 201_000),
    ]);
    const router = new TrackRouter({
      db: ctx.db,
      sqlite: ctx.sqlite,
      scanner: {} as never,
      spotify: {} as never,
      logger: createLogger('fatal'),
      youtube: {
        search,
        resolveStreamUrl: async (id: string) => {
          if (id === 'dead') throw new ResolverError('gone', 'gone', 'YOUTUBE_VIDEO_UNAVAILABLE');
          return `https://stream/${id}`;
        },
      } as never,
    });
    const pending = spotifyMetaToPendingTrackRef(
      {
        spotifyTrackId: 'sp1',
        title: 'Song',
        artist: 'Artist',
        artists: ['Artist'],
        album: null,
        durationMs: 200_000,
        isrc: null,
        displayUrl: '',
      },
      '1',
    );

    const target = await router.resolvePlayableTarget(pending);
    expect(target).toMatchObject({ kind: 'youtube', streamUrl: 'https://stream/alive' });
    expect(getCachedSpotifyResolution(ctx.db, 'sp1')?.youtubeVideoId).toBe('alive');

    search.mockResolvedValue([video('other', 'Unrelated podcast', 3_600_000)]);
    await expect(
      router.resolvePlayableTarget({ ...pending, spotifyTrackId: 'sp2', title: 'X', artist: 'Y' }),
    ).rejects.toThrow(/scored only/);
  });
});
