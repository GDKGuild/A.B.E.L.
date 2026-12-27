import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type DatabaseContext } from '../src/db/client.js';
import { localTracks } from '../src/db/schema.js';
import { createLogger } from '../src/logger.js';
import { resolveSpotifyTrackToAudio } from '../src/resolvers/matcher.js';
import { SpotifyMetadataClient, parseSpotifyEmbedHtml } from '../src/resolvers/spotify.js';
import type { YouTubeResolver } from '../src/resolvers/youtube.js';

function wrapEmbedHtml(entity: unknown): string {
  const payload = {
    props: {
      pageProps: {
        state: {
          data: { entity },
        },
      },
    },
  };
  return `<!doctype html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(payload)}</script></body></html>`;
}

describe('Spotify metadata resolver and local-first audio matcher', () => {
  let ctx: DatabaseContext | null = null;

  afterEach(() => {
    ctx?.close();
    ctx = null;
  });

  it('parses Spotify embed playlist HTML cleanly and signals 100-track cap', () => {
    const trackList = Array.from({ length: 100 }, (_, idx) => ({
      uri: `spotify:track:${String(idx).padStart(22, 'A')}`,
      title: `Track ${idx + 1}`,
      subtitle: 'Artist One, Artist Two',
      duration: 180_000,
    }));

    const html = wrapEmbedHtml({
      type: 'playlist',
      name: 'Big Playlist',
      trackList,
    });

    const result = parseSpotifyEmbedHtml(html, 'playlist', '1234567890123456789012', 100);
    expect(result.title).toBe('Big Playlist');
    expect(result.tracks).toHaveLength(100);
    expect(result.truncatedByEmbedCap).toBe(true);
    expect(result.tracks[0]?.artist).toBe('Artist One, Artist Two');
  });

  it('falls back to public embed when Spotify Web API returns HTTP 403', async () => {
    const embedHtml = wrapEmbedHtml({
      type: 'track',
      id: '4cOdK2wGLETKBW3PvgPWqT',
      name: 'Never Gonna Give You Up',
      artists: [{ name: 'Rick Astley' }],
      duration: 213_000,
    });

    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('accounts.spotify.com/api/token')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
          status: 200,
        });
      }
      if (url.includes('api.spotify.com/v1/tracks/')) {
        return new Response('Forbidden', { status: 403 });
      }
      if (url.includes('open.spotify.com/embed/track/')) {
        return new Response(embedHtml, { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const client = new SpotifyMetadataClient(
      {
        clientId: 'cid',
        clientSecret: 'csec',
        maxPlaylistImport: 100,
        fetchFn: mockFetch,
      },
      createLogger('fatal'),
    );

    const res = await client.resolveEntity('track', '4cOdK2wGLETKBW3PvgPWqT');
    expect(res.tracks).toHaveLength(1);
    expect(res.tracks[0]?.title).toBe('Never Gonna Give You Up');
    expect(res.tracks[0]?.artist).toBe('Rick Astley');
  });

  it('resolves Spotify tracks locally first, then falls back to YouTube and caches both', async () => {
    ctx = openDatabase(':memory:');
    ctx.db
      .insert(localTracks)
      .values({
        filePath: '/music/local-hit.flac',
        mtimeMs: 1,
        fileSize: 1000,
        title: 'Digital Love',
        artist: 'Daft Punk',
        durationMs: 301_000,
        isrc: 'GBDUW0000059',
        codec: 'FLAC',
        normalizedTitle: 'digital love',
        normalizedArtist: 'daft punk',
        indexedAt: 1,
      })
      .run();

    const searchMock = vi.fn(async () => [
      {
        videoId: 'ytVideo1234',
        title: 'Around the World',
        artist: 'Daft Punk - Topic',
        durationMs: 429_000,
        isLive: false,
        displayUrl: 'https://www.youtube.com/watch?v=ytVideo1234',
      },
    ]);

    const fakeYouTube = { search: searchMock } as unknown as YouTubeResolver;
    const deps = {
      db: ctx.db,
      sqlite: ctx.sqlite,
      youtube: fakeYouTube,
      logger: createLogger('fatal'),
    };

    // 1. Track present in Local DB resolves locally without calling YouTube
    const localHit = await resolveSpotifyTrackToAudio(deps, {
      spotifyTrackId: '1111111111111111111111',
      title: 'Digital Love',
      artist: 'Daft Punk',
      artists: ['Daft Punk'],
      album: 'Discovery',
      durationMs: 301_000,
      isrc: 'GBDUW0000059',
      displayUrl: 'https://open.spotify.com/track/1111111111111111111111',
    });

    expect(localHit.kind).toBe('local');
    expect(localHit.fromCache).toBe(false);
    expect(searchMock).not.toHaveBeenCalled();

    // Second lookup hits SQLite cache
    const cachedLocal = await resolveSpotifyTrackToAudio(deps, {
      spotifyTrackId: '1111111111111111111111',
      title: 'Digital Love',
      artist: 'Daft Punk',
      artists: ['Daft Punk'],
      album: 'Discovery',
      durationMs: 301_000,
      isrc: 'GBDUW0000059',
      displayUrl: 'https://open.spotify.com/track/1111111111111111111111',
    });
    expect(cachedLocal.kind).toBe('local');
    expect(cachedLocal.fromCache).toBe(true);

    // 2. Track absent from Local DB falls back to YouTube and caches result
    const ytHit = await resolveSpotifyTrackToAudio(deps, {
      spotifyTrackId: '2222222222222222222222',
      title: 'Around the World',
      artist: 'Daft Punk',
      artists: ['Daft Punk'],
      album: 'Homework',
      durationMs: 429_000,
      isrc: null,
      displayUrl: 'https://open.spotify.com/track/2222222222222222222222',
    });
    expect(ytHit.kind).toBe('youtube');
    expect(ytHit.kind === 'youtube' && ytHit.videoId).toBe('ytVideo1234');
    expect(searchMock).toHaveBeenCalledTimes(1);

    const cachedYt = await resolveSpotifyTrackToAudio(deps, {
      spotifyTrackId: '2222222222222222222222',
      title: 'Around the World',
      artist: 'Daft Punk',
      artists: ['Daft Punk'],
      album: 'Homework',
      durationMs: 429_000,
      isrc: null,
      displayUrl: 'https://open.spotify.com/track/2222222222222222222222',
    });
    expect(cachedYt.kind).toBe('youtube');
    expect(cachedYt.fromCache).toBe(true);
    expect(searchMock).toHaveBeenCalledTimes(1);
  });
});
