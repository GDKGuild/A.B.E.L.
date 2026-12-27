import crypto from 'node:crypto';
import type { Logger } from 'pino';
import { z } from 'zod';
import { ResolverError } from '../errors.js';
import type { SpotifyEntityKind } from './urlGuard.js';

/** Public Spotify playlists verified to return 50–100 tracks via public Embed without API keys. */
export const SPOTIFY_RANDOM_PLAYLIST_IDS = [
  '37i9dQZF1DXcBWIGoYBM5M', // Today's Top Hits
  '37i9dQZEVXbMDoHDwVN2tF', // Top 50 - Global
  '37i9dQZF1DX4o1oenSJRJd', // All Out 2000s
  '37i9dQZF1DX5Ejj0EkURtP', // All Out 2010s
  '37i9dQZF1DWWQRwui0ExPn', // Lofi Beats
  '37i9dQZF1DWXRqgorJj26U', // Rock Classics
  '37i9dQZF1DX4WYpdgoIcn6', // Chill Hits
  '37i9dQZF1DX4sWSpwq3LiO', // Peaceful Piano
  '37i9dQZF1DXbITWG1ZJKYt', // Jazz Classics
] as const;

const EMBED_PLAYLIST_CACHE_TTL_MS = 30 * 60 * 1000;
const RANDOM_SEARCH_ALPHABET = 'abcdefghijklmnopqrstuvwxyz';

function shuffleCopy<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

export interface SpotifyTrackMeta {
  spotifyTrackId: string;
  title: string;
  artist: string;
  artists: string[];
  album: string | null;
  durationMs: number;
  isrc: string | null;
  displayUrl: string;
}

export interface SpotifyCollectionResult {
  kind: SpotifyEntityKind;
  title?: string;
  tracks: SpotifyTrackMeta[];
  truncatedByEmbedCap: boolean;
}

export interface SpotifyResolverConfig {
  clientId?: string;
  clientSecret?: string;
  maxPlaylistImport: number;
  fetchFn?: typeof fetch;
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});

const apiArtistSchema = z.object({
  name: z.string().min(1),
});

const apiTrackSchema = z.object({
  id: z.string().min(1).nullish(),
  name: z.string().min(1),
  duration_ms: z.number().nonnegative().default(0),
  artists: z.array(apiArtistSchema).default([]),
  album: z
    .object({
      name: z.string().optional(),
    })
    .optional(),
  external_ids: z
    .object({
      isrc: z.string().optional(),
    })
    .optional(),
});

const apiAlbumSchema = z.object({
  name: z.string().optional(),
  tracks: z.object({
    items: z.array(apiTrackSchema),
    next: z.string().nullable().optional(),
  }),
});

const apiPlaylistItemWrapperSchema = z.object({
  track: apiTrackSchema.nullable().optional(),
  item: apiTrackSchema.nullable().optional(),
});

const apiPlaylistPageSchema = z.object({
  items: z.array(apiPlaylistItemWrapperSchema),
  next: z.string().nullable().optional(),
});

const apiPlaylistSchema = z.object({
  name: z.string().optional(),
  tracks: apiPlaylistPageSchema.optional(),
  items: apiPlaylistPageSchema.optional(),
});

const apiSearchResponseSchema = z.object({
  tracks: z
    .object({
      items: z.array(apiTrackSchema),
    })
    .optional(),
});

const embedNextDataSchema = z.object({
  props: z.object({
    pageProps: z.object({
      state: z.object({
        data: z.object({
          entity: z.object({
            type: z.string().optional(),
            id: z.string().optional(),
            uri: z.string().optional(),
            name: z.string().optional(),
            title: z.string().optional(),
            duration: z.number().nonnegative().optional(),
            artists: z.array(z.object({ name: z.string() })).optional(),
            subtitle: z.string().optional(),
            trackList: z
              .array(
                z.object({
                  uri: z.string(),
                  title: z.string(),
                  subtitle: z.string().optional(),
                  duration: z.number().nonnegative().optional(),
                }),
              )
              .optional(),
          }),
        }),
      }),
    }),
  }),
});

const MAX_EMBED_BYTES = 2 * 1024 * 1024;
const EMBED_TRACK_CAP = 100;

function extractTrackIdFromUri(uri: string): string | null {
  const match = /^spotify:track:([A-Za-z0-9]{22})$/.exec(uri.trim());
  return match?.[1] ?? null;
}

function mapApiTrack(
  raw: z.infer<typeof apiTrackSchema>,
  fallbackAlbum?: string | null,
): SpotifyTrackMeta | null {
  if (!raw.id) return null;
  const artists = raw.artists.map((a) => a.name.trim()).filter(Boolean);
  const artist = artists.join(', ') || 'Unknown Artist';
  const isrc = raw.external_ids?.isrc?.trim().toUpperCase() || null;

  return {
    spotifyTrackId: raw.id,
    title: raw.name.trim(),
    artist,
    artists: artists.length > 0 ? artists : [artist],
    album: raw.album?.name?.trim() || fallbackAlbum || null,
    durationMs: Math.round(raw.duration_ms),
    isrc,
    displayUrl: `https://open.spotify.com/track/${raw.id}`,
  };
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

async function readTextWithByteCap(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return response.text();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ResolverError(
        `Spotify response exceeded ${maxBytes} bytes`,
        'Spotify returned an unexpectedly large response.',
        'SPOTIFY_UNAVAILABLE',
      );
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks).toString('utf8');
}

export function parseSpotifyEmbedHtml(
  html: string,
  kind: SpotifyEntityKind,
  fallbackId: string,
  maxItems: number,
): SpotifyCollectionResult {
  const scriptMatch = /<script\b[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(
    html,
  );
  if (!scriptMatch?.[1]) {
    throw new ResolverError(
      'Spotify embed HTML did not contain __NEXT_DATA__ payload',
      'Could not read metadata from Spotify.',
      'SPOTIFY_UNAVAILABLE',
    );
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(scriptMatch[1]);
  } catch (error: unknown) {
    throw new ResolverError(
      'Spotify embed __NEXT_DATA__ JSON was invalid',
      'Could not parse Spotify metadata.',
      'SPOTIFY_UNAVAILABLE',
      error,
    );
  }

  const parsed = embedNextDataSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new ResolverError(
      `Spotify embed schema mismatch: ${parsed.error.message}`,
      'Spotify metadata format changed or this link is private/unavailable.',
      'SPOTIFY_UNAVAILABLE',
    );
  }

  const entity = parsed.data.props.pageProps.state.data.entity;
  const collectionTitle = entity.name?.trim() || entity.title?.trim();

  if (kind === 'track') {
    const trackId =
      entity.id ?? (entity.uri ? extractTrackIdFromUri(entity.uri) : null) ?? fallbackId;
    const artists =
      entity.artists?.map((a) => a.name.trim()).filter(Boolean) ??
      (entity.subtitle
        ? entity.subtitle
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : []);
    const artist = artists.join(', ') || 'Unknown Artist';
    return {
      kind: 'track',
      tracks: [
        {
          spotifyTrackId: trackId,
          title: collectionTitle || 'Untitled Spotify Track',
          artist,
          artists: artists.length > 0 ? artists : [artist],
          album: null,
          durationMs: Math.round(entity.duration ?? 0),
          isrc: null,
          displayUrl: `https://open.spotify.com/track/${trackId}`,
        },
      ],
      truncatedByEmbedCap: false,
    };
  }

  const rawList = entity.trackList ?? [];
  const limit = Math.min(maxItems, EMBED_TRACK_CAP);
  const tracks: SpotifyTrackMeta[] = [];

  for (const item of rawList.slice(0, limit)) {
    const id = extractTrackIdFromUri(item.uri);
    if (!id) continue;
    const artists = item.subtitle
      ? item.subtitle
          .split(/\s*,\s*/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const artist = artists.join(', ') || 'Unknown Artist';
    tracks.push({
      spotifyTrackId: id,
      title: item.title.trim(),
      artist,
      artists: artists.length > 0 ? artists : [artist],
      album: kind === 'album' ? (collectionTitle ?? null) : null,
      durationMs: Math.round(item.duration ?? 0),
      isrc: null,
      displayUrl: `https://open.spotify.com/track/${id}`,
    });
  }

  return {
    kind,
    title: collectionTitle,
    tracks,
    truncatedByEmbedCap: rawList.length >= EMBED_TRACK_CAP,
  };
}

export class SpotifyMetadataClient {
  private readonly fetchFn: typeof fetch;
  private cachedToken: { token: string; expiresAt: number } | null = null;
  private tokenInFlight: Promise<string> | null = null;
  private readonly embedPlaylistCache = new Map<
    string,
    { tracks: SpotifyTrackMeta[]; fetchedAt: number }
  >();

  public constructor(
    private readonly config: SpotifyResolverConfig,
    private readonly logger: Logger,
  ) {
    this.fetchFn = config.fetchFn ?? fetch;
  }

  public hasApiCredentials(): boolean {
    return Boolean(this.config.clientId && this.config.clientSecret);
  }

  public async resolveEntity(
    kind: SpotifyEntityKind,
    id: string,
  ): Promise<SpotifyCollectionResult> {
    if (this.hasApiCredentials()) {
      try {
        return await this.resolveViaWebApi(kind, id);
      } catch (error: unknown) {
        this.logger.warn(
          { kind, id, err: error },
          'Spotify Web API failed; falling back to public Spotify embed metadata',
        );
      }
    }

    return this.resolveViaEmbed(kind, id);
  }

  public async searchTrack(query: string): Promise<SpotifyTrackMeta | null> {
    if (!this.hasApiCredentials()) {
      throw new ResolverError(
        'Spotify text search requested without SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET',
        'Spotify keyword search requires `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET`. Paste a Spotify link directly instead.',
        'SPOTIFY_UNAVAILABLE',
      );
    }

    const token = await this.getAccessToken();
    const url = new URL('https://api.spotify.com/v1/search');
    url.searchParams.set('q', query.trim());
    url.searchParams.set('type', 'track');
    url.searchParams.set('limit', '1');

    const json = await this.apiGetJson(url.toString(), token);
    const parsed = apiSearchResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new ResolverError(
        `Unexpected Spotify search payload: ${parsed.error.message}`,
        'Spotify search returned an unexpected response.',
        'SPOTIFY_UNAVAILABLE',
      );
    }

    const first = parsed.data.tracks?.items[0];
    return first ? mapApiTrack(first) : null;
  }

  public async getRandomTracks(
    count: number,
    excludeIds: ReadonlySet<string> = new Set(),
  ): Promise<SpotifyTrackMeta[]> {
    const safeCount = Math.max(1, Math.min(10, Math.trunc(count)));

    // Tier 1: Spotify Web API random wildcard search when credentials are configured.
    if (this.hasApiCredentials()) {
      try {
        const token = await this.getAccessToken();
        const ch = RANDOM_SEARCH_ALPHABET[crypto.randomInt(RANDOM_SEARCH_ALPHABET.length)] ?? 'a';
        const offset = crypto.randomInt(250);
        const url = new URL('https://api.spotify.com/v1/search');
        url.searchParams.set('q', `${ch}%`);
        url.searchParams.set('type', 'track');
        url.searchParams.set('limit', '20');
        url.searchParams.set('offset', String(offset));

        const json = await this.apiGetJson(url.toString(), token);
        const parsed = apiSearchResponseSchema.safeParse(json);
        if (parsed.success) {
          const mapped = (parsed.data.tracks?.items ?? [])
            .map((item) => mapApiTrack(item))
            .filter((t): t is SpotifyTrackMeta => t !== null);
          const picked = this.pickRandomTracks(mapped, safeCount, excludeIds);
          if (picked.length > 0) {
            return picked;
          }
        }
      } catch (error: unknown) {
        this.logger.warn(
          { err: error },
          'Spotify Web API random search failed; falling back to public Spotify embed playlists',
        );
      }
    }

    // Tier 2: Sample from verified public Spotify embed playlists (cached 30 min in memory).
    const playlistOrder = shuffleCopy(SPOTIFY_RANDOM_PLAYLIST_IDS);
    let lastError: unknown;

    for (const playlistId of playlistOrder.slice(0, 3)) {
      try {
        const tracks = await this.getCachedEmbedPlaylist(playlistId);
        const picked = this.pickRandomTracks(tracks, safeCount, excludeIds);
        if (picked.length > 0) {
          return picked;
        }
      } catch (error: unknown) {
        lastError = error;
        this.logger.debug({ playlistId, err: error }, 'Random Spotify embed playlist fetch failed');
      }
    }

    throw new ResolverError(
      'Could not fetch random tracks from Spotify',
      'Spotify took too long or could not return random tracks right now. Please try again.',
      'SPOTIFY_UNAVAILABLE',
      lastError,
    );
  }

  private pickRandomTracks(
    pool: SpotifyTrackMeta[],
    count: number,
    excludeIds: ReadonlySet<string>,
  ): SpotifyTrackMeta[] {
    const shuffled = shuffleCopy(pool);
    const fresh = shuffled.filter((t) => !excludeIds.has(t.spotifyTrackId));
    if (fresh.length >= count) {
      return fresh.slice(0, count);
    }
    const fallback = shuffled.filter((t) => excludeIds.has(t.spotifyTrackId));
    return [...fresh, ...fallback].slice(0, count);
  }

  private async getCachedEmbedPlaylist(playlistId: string): Promise<SpotifyTrackMeta[]> {
    const now = Date.now();
    const cached = this.embedPlaylistCache.get(playlistId);
    if (cached && now - cached.fetchedAt < EMBED_PLAYLIST_CACHE_TTL_MS) {
      return cached.tracks;
    }
    const result = await this.resolveViaEmbed('playlist', playlistId);
    if (result.tracks.length > 0) {
      this.embedPlaylistCache.set(playlistId, { tracks: result.tracks, fetchedAt: now });
    }
    return result.tracks;
  }

  private async getAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAt - 60_000 > now) {
      return this.cachedToken.token;
    }
    if (this.tokenInFlight) {
      return this.tokenInFlight;
    }

    const fetchToken = async (): Promise<string> => {
      const credentials = Buffer.from(
        `${this.config.clientId}:${this.config.clientSecret}`,
        'utf8',
      ).toString('base64');

      let response: Response;
      try {
        response = await this.fetchFn('https://accounts.spotify.com/api/token', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${credentials}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'grant_type=client_credentials',
          signal: AbortSignal.timeout(8_000),
        });
      } catch (error: unknown) {
        throw new ResolverError(
          'Spotify token request failed or timed out',
          isTimeoutError(error)
            ? 'Spotify took too long to respond. Please try again.'
            : 'Could not reach Spotify authentication.',
          'SPOTIFY_UNAVAILABLE',
          error,
        );
      }

      if (!response.ok) {
        throw new ResolverError(
          `Spotify token endpoint returned HTTP ${response.status}`,
          'Spotify authentication failed.',
          'SPOTIFY_UNAVAILABLE',
        );
      }

      const body: unknown = await response.json();
      const parsed = tokenResponseSchema.safeParse(body);
      if (!parsed.success) {
        throw new ResolverError(
          'Spotify token response schema invalid',
          'Spotify authentication returned an invalid response.',
          'SPOTIFY_UNAVAILABLE',
        );
      }

      this.cachedToken = {
        token: parsed.data.access_token,
        expiresAt: Date.now() + parsed.data.expires_in * 1000,
      };
      return parsed.data.access_token;
    };

    const inFlight = fetchToken().finally(() => {
      this.tokenInFlight = null;
    });
    this.tokenInFlight = inFlight;
    return inFlight;
  }

  private async apiGetJson(url: string, token: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8_000),
      });
    } catch (error: unknown) {
      throw new ResolverError(
        `Spotify Web API request failed for ${url}`,
        isTimeoutError(error)
          ? 'Spotify took too long to respond. Please try again.'
          : 'Could not reach Spotify right now.',
        'SPOTIFY_UNAVAILABLE',
        error,
      );
    }

    if (response.status === 401) {
      this.cachedToken = null;
    }

    if (!response.ok) {
      throw new ResolverError(
        `Spotify Web API HTTP ${response.status} for ${url}`,
        'Spotify refused the request or the track/playlist is private.',
        'SPOTIFY_UNAVAILABLE',
      );
    }

    return response.json();
  }

  private async resolveViaWebApi(
    kind: SpotifyEntityKind,
    id: string,
  ): Promise<SpotifyCollectionResult> {
    const token = await this.getAccessToken();
    const maxItems = this.config.maxPlaylistImport;

    if (kind === 'track') {
      const json = await this.apiGetJson(`https://api.spotify.com/v1/tracks/${id}`, token);
      const parsed = apiTrackSchema.parse(json);
      const track = mapApiTrack(parsed);
      if (!track) {
        throw new ResolverError(
          `Spotify track ${id} had missing ID`,
          'Could not load that Spotify track.',
          'SPOTIFY_UNAVAILABLE',
        );
      }
      return { kind: 'track', tracks: [track], truncatedByEmbedCap: false };
    }

    if (kind === 'album') {
      const json = await this.apiGetJson(`https://api.spotify.com/v1/albums/${id}`, token);
      const parsed = apiAlbumSchema.parse(json);
      const tracks: SpotifyTrackMeta[] = [];
      for (const item of parsed.tracks.items) {
        if (tracks.length >= maxItems) break;
        const mapped = mapApiTrack(item, parsed.name ?? null);
        if (mapped) tracks.push(mapped);
      }

      let nextUrl = parsed.tracks.next ?? null;
      while (nextUrl && tracks.length < maxItems) {
        const pageJson = await this.apiGetJson(nextUrl, token);
        const page = z
          .object({
            items: z.array(apiTrackSchema),
            next: z.string().nullable().optional(),
          })
          .parse(pageJson);
        for (const item of page.items) {
          if (tracks.length >= maxItems) break;
          const mapped = mapApiTrack(item, parsed.name ?? null);
          if (mapped) tracks.push(mapped);
        }
        nextUrl = page.next ?? null;
      }

      return {
        kind: 'album',
        title: parsed.name?.trim(),
        tracks,
        truncatedByEmbedCap: false,
      };
    }

    // Playlist: support both legacy `tracks` and newer 2026 `items` shape
    const json = await this.apiGetJson(`https://api.spotify.com/v1/playlists/${id}`, token);
    const parsed = apiPlaylistSchema.parse(json);
    const firstPage = parsed.tracks ?? parsed.items;
    if (!firstPage) {
      throw new ResolverError(
        `Spotify playlist ${id} returned no tracks/items field`,
        'Spotify did not return tracks for that playlist.',
        'SPOTIFY_UNAVAILABLE',
      );
    }

    const tracks: SpotifyTrackMeta[] = [];
    const collect = (page: z.infer<typeof apiPlaylistPageSchema>): void => {
      for (const entry of page.items) {
        if (tracks.length >= maxItems) break;
        const rawTrack = entry.track ?? entry.item;
        if (!rawTrack) continue;
        const mapped = mapApiTrack(rawTrack);
        if (mapped) tracks.push(mapped);
      }
    };

    collect(firstPage);
    let nextUrl = firstPage.next ?? null;
    while (nextUrl && tracks.length < maxItems) {
      const pageJson = await this.apiGetJson(nextUrl, token);
      const page = apiPlaylistPageSchema.parse(pageJson);
      collect(page);
      nextUrl = page.next ?? null;
    }

    return {
      kind: 'playlist',
      title: parsed.name?.trim(),
      tracks,
      truncatedByEmbedCap: false,
    };
  }

  private async resolveViaEmbed(
    kind: SpotifyEntityKind,
    id: string,
  ): Promise<SpotifyCollectionResult> {
    const embedUrl = `https://open.spotify.com/embed/${kind}/${id}`;
    let response: Response;
    try {
      response = await this.fetchFn(embedUrl, {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: AbortSignal.timeout(8_000),
      });
    } catch (error: unknown) {
      throw new ResolverError(
        `Failed to fetch Spotify embed ${embedUrl}`,
        isTimeoutError(error)
          ? 'Spotify took too long to respond. Please try again.'
          : 'Could not reach Spotify to load that link.',
        'SPOTIFY_UNAVAILABLE',
        error,
      );
    }

    if (!response.ok) {
      throw new ResolverError(
        `Spotify embed returned HTTP ${response.status} for ${embedUrl}`,
        'That Spotify link could not be loaded (it may be private or deleted).',
        'SPOTIFY_UNAVAILABLE',
      );
    }

    const html = await readTextWithByteCap(response, MAX_EMBED_BYTES);
    return parseSpotifyEmbedHtml(html, kind, id, this.config.maxPlaylistImport);
  }
}
