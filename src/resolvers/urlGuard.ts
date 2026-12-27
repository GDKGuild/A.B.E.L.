import dns from 'node:dns/promises';
import net from 'node:net';
import { ResolverError } from '../errors.js';

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
]);

const SPOTIFY_HOSTS = new Set(['open.spotify.com', 'play.spotify.com']);

const SPOTIFY_SHORT_HOSTS = new Set(['spotify.link', 'spoti.fi', 'spotify.app.link']);

const YOUTUBE_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_PLAYLIST_REGEX = /^[A-Za-z0-9_-]{10,64}$/;
const SPOTIFY_ID_REGEX = /^[A-Za-z0-9]{22}$/;
const SPOTIFY_URI_REGEX = /^spotify:(track|album|playlist):([A-Za-z0-9]{22})$/i;

const SCHEMELESS_ALLOWLIST_PREFIX =
  /^(?:(?:www\.|m\.|music\.)?youtube\.com\/|youtu\.be\/|(?:open|play)\.spotify\.com\/|(?:spotify\.link|spoti\.fi|spotify\.app\.link)\/)/i;

const MESSAGE_URL_SCAN_REGEX =
  /(?:https?:\/\/[^\s<>]+|spotify:(?:track|album|playlist):[A-Za-z0-9]{22}|(?:^|[\s(<])((?:(?:www\.|m\.|music\.)?youtube\.com\/|youtu\.be\/|(?:open|play)\.spotify\.com\/|(?:spotify\.link|spoti\.fi|spotify\.app\.link)\/)[^\s<>]+))/gi;

export type SpotifyEntityKind = 'track' | 'album' | 'playlist';

export type ClassifiedUrl =
  | {
      provider: 'youtube';
      kind: 'video';
      videoId: string;
      canonicalUrl: string;
    }
  | {
      provider: 'youtube';
      kind: 'playlist';
      playlistId: string;
      canonicalUrl: string;
    }
  | {
      provider: 'spotify';
      kind: SpotifyEntityKind;
      id: string;
      canonicalUrl: string;
    }
  | {
      provider: 'spotify_short';
      url: URL;
    };

function parseIpv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function isPrivateIpv4(ip: string): boolean {
  const num = parseIpv4ToInt(ip);
  if (num === null) return true;
  const first = (num >>> 24) & 0xff;
  const second = (num >>> 16) & 0xff;

  if (first === 0) return true;
  if (first === 10) return true;
  if (first === 100 && second >= 64 && second <= 127) return true;
  if (first === 127) return true;
  if (first === 169 && second === 254) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  if (first === 192 && second === 168) return true;
  if (first === 192 && second === 0 && ((num >>> 8) & 0xff) === 0) return true;
  if (first === 198 && (second === 18 || second === 19)) return true;
  if (first >= 224) return true;
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  const version = net.isIP(ip);
  if (version === 4) {
    return isPrivateIpv4(ip);
  }
  if (version === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice(7);
      if (net.isIP(mapped) === 4) {
        return isPrivateIpv4(mapped);
      }
      return true;
    }
    const firstHextetHex = ip.split(':')[0] || '0';
    const firstHextet = Number.parseInt(firstHextetHex, 16);
    if (Number.isNaN(firstHextet)) return true;
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    if ((firstHextet & 0xff00) === 0xff00) return true;
    if (ip.startsWith('2001:db8:')) return true;
    return false;
  }
  return true;
}

function unwrapAngleBrackets(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('<') && trimmed.endsWith('>') && trimmed.length > 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function looksLikeUrl(input: string): boolean {
  const unwrapped = unwrapAngleBrackets(input);
  if (SPOTIFY_URI_REGEX.test(unwrapped)) return true;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(unwrapped)) return true;
  if (SCHEMELESS_ALLOWLIST_PREFIX.test(unwrapped)) return true;
  return false;
}

export function classifyAndValidateUrl(rawInput: string): ClassifiedUrl | null {
  const unwrapped = unwrapAngleBrackets(rawInput);
  if (!looksLikeUrl(unwrapped)) {
    return null;
  }

  const spotifyUriMatch = SPOTIFY_URI_REGEX.exec(unwrapped);
  if (spotifyUriMatch) {
    const kind = spotifyUriMatch[1]!.toLowerCase() as SpotifyEntityKind;
    const id = spotifyUriMatch[2]!;
    return {
      provider: 'spotify',
      kind,
      id,
      canonicalUrl: `https://open.spotify.com/${kind}/${id}`,
    };
  }

  const normalizedInput = SCHEMELESS_ALLOWLIST_PREFIX.test(unwrapped)
    ? `https://${unwrapped}`
    : unwrapped;

  let parsed: URL;
  try {
    parsed = new URL(normalizedInput);
  } catch (error: unknown) {
    throw new ResolverError(
      `Malformed URL input: ${unwrapped}`,
      'That URL is malformed.',
      'URL_BLOCKED',
      error,
    );
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ResolverError(
      `Blocked disallowed URL scheme: ${parsed.protocol}`,
      'Only YouTube and Spotify HTTPS links are supported.',
      'URL_BLOCKED',
    );
  }

  if (parsed.username || parsed.password) {
    throw new ResolverError(
      'Blocked URL with embedded credentials',
      'URLs containing credentials are not allowed.',
      'URL_BLOCKED',
    );
  }

  const host = parsed.hostname.toLowerCase();

  if (YOUTUBE_HOSTS.has(host)) {
    return parseYouTubeUrl(parsed, host);
  }
  if (SPOTIFY_HOSTS.has(host)) {
    return parseSpotifyUrl(parsed);
  }
  if (SPOTIFY_SHORT_HOSTS.has(host)) {
    const httpsUrl = new URL(parsed.toString());
    httpsUrl.protocol = 'https:';
    return { provider: 'spotify_short', url: httpsUrl };
  }

  throw new ResolverError(
    `Blocked non-allowlisted URL host: ${host}`,
    'Only YouTube and Spotify links are supported. For local songs, type the title or artist.',
    'URL_BLOCKED',
  );
}

/**
 * Extracts validated YouTube and Spotify links embedded inside arbitrary Discord message text,
 * safely ignoring non-allowlisted URLs or trailing punctuation.
 */
export function extractPlayableUrlsFromText(text: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  MESSAGE_URL_SCAN_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = MESSAGE_URL_SCAN_REGEX.exec(text)) !== null) {
    const rawCandidate = (match[1] ?? match[0]).trim().replace(/[.,!?;:)\]]+$/, '');
    if (!rawCandidate) continue;
    try {
      const classified = classifyAndValidateUrl(rawCandidate);
      if (!classified) continue;
      const canonical =
        classified.provider === 'spotify_short'
          ? classified.url.toString()
          : classified.canonicalUrl;
      if (!seen.has(canonical)) {
        seen.add(canonical);
        results.push(canonical);
      }
    } catch (error: unknown) {
      if (error instanceof ResolverError) {
        continue;
      }
      throw error;
    }
  }

  return results;
}

function parseYouTubeUrl(parsed: URL, host: string): ClassifiedUrl {
  const segments = parsed.pathname.split('/').filter(Boolean);

  if (host === 'youtu.be') {
    const videoId = segments[0];
    if (videoId && YOUTUBE_ID_REGEX.test(videoId)) {
      return {
        provider: 'youtube',
        kind: 'video',
        videoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
      };
    }
    throw new ResolverError(
      `Invalid youtu.be video ID: ${parsed.pathname}`,
      'That YouTube link does not contain a valid video ID.',
      'URL_BLOCKED',
    );
  }

  const listParam = parsed.searchParams.get('list');
  const videoParam = parsed.searchParams.get('v');

  if (parsed.pathname === '/playlist' && listParam && YOUTUBE_PLAYLIST_REGEX.test(listParam)) {
    return {
      provider: 'youtube',
      kind: 'playlist',
      playlistId: listParam,
      canonicalUrl: `https://www.youtube.com/playlist?list=${listParam}`,
    };
  }

  if (videoParam && YOUTUBE_ID_REGEX.test(videoParam)) {
    return {
      provider: 'youtube',
      kind: 'video',
      videoId: videoParam,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoParam}`,
    };
  }

  if (
    (segments[0] === 'shorts' ||
      segments[0] === 'live' ||
      segments[0] === 'embed' ||
      segments[0] === 'v') &&
    segments[1]
  ) {
    if (YOUTUBE_ID_REGEX.test(segments[1])) {
      return {
        provider: 'youtube',
        kind: 'video',
        videoId: segments[1],
        canonicalUrl: `https://www.youtube.com/watch?v=${segments[1]}`,
      };
    }
  }

  if (listParam && YOUTUBE_PLAYLIST_REGEX.test(listParam)) {
    return {
      provider: 'youtube',
      kind: 'playlist',
      playlistId: listParam,
      canonicalUrl: `https://www.youtube.com/playlist?list=${listParam}`,
    };
  }

  throw new ResolverError(
    `Unsupported YouTube URL shape: ${parsed.toString()}`,
    'Unsupported YouTube URL. Share a video or playlist link.',
    'URL_BLOCKED',
  );
}

function parseSpotifyUrl(parsed: URL): ClassifiedUrl {
  const segments = parsed.pathname.split('/').filter(Boolean);
  let idx = 0;

  // Handle optional prefixes: /intl-en/..., /embed/..., /user/<username>/playlist/<id>
  if (segments[idx]?.startsWith('intl-')) {
    idx += 1;
  }
  if (segments[idx] === 'embed') {
    idx += 1;
  }
  if (segments[idx] === 'user' && segments[idx + 2] === 'playlist') {
    idx += 2;
  }

  const kind = segments[idx];
  const id = segments[idx + 1];

  if (
    (kind === 'track' || kind === 'album' || kind === 'playlist') &&
    id &&
    SPOTIFY_ID_REGEX.test(id)
  ) {
    return {
      provider: 'spotify',
      kind,
      id,
      canonicalUrl: `https://open.spotify.com/${kind}/${id}`,
    };
  }

  throw new ResolverError(
    `Unsupported Spotify URL shape: ${parsed.toString()}`,
    'Unsupported Spotify link. Share a Spotify track, album, or playlist URL.',
    'URL_BLOCKED',
  );
}

export async function assertHostResolvesPublic(hostname: string): Promise<void> {
  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new ResolverError(
        `Blocked private IP host: ${hostname}`,
        'Blocked unsafe redirect target.',
        'URL_BLOCKED',
      );
    }
    return;
  }

  let records: Array<{ address: string }>;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch (error: unknown) {
    throw new ResolverError(
      `DNS lookup failed for ${hostname}`,
      'Could not resolve that short link.',
      'URL_BLOCKED',
      error,
    );
  }

  if (records.length === 0) {
    throw new ResolverError(
      `DNS returned no records for ${hostname}`,
      'Could not resolve that short link.',
      'URL_BLOCKED',
    );
  }

  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new ResolverError(
        `SSRF guard blocked ${hostname} resolving to private IP ${record.address}`,
        'Blocked unsafe redirect target.',
        'URL_BLOCKED',
      );
    }
  }
}

export async function resolveSpotifyShortLink(
  initialUrl: URL,
  fetchFn: typeof fetch = fetch,
): Promise<Extract<ClassifiedUrl, { provider: 'spotify' }>> {
  let current = initialUrl;
  const maxHops = 3;

  for (let hop = 0; hop < maxHops; hop += 1) {
    const host = current.hostname.toLowerCase();
    if (!SPOTIFY_SHORT_HOSTS.has(host) && !SPOTIFY_HOSTS.has(host)) {
      throw new ResolverError(
        `Spotify short link redirected to disallowed host: ${host}`,
        'Spotify short link redirected to an unsupported domain.',
        'URL_BLOCKED',
      );
    }

    if (SPOTIFY_HOSTS.has(host)) {
      const classified = parseSpotifyUrl(current);
      if (classified.provider === 'spotify') {
        return classified;
      }
    }

    await assertHostResolvesPublic(host);

    let response: Response;
    try {
      response = await fetchFn(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(8_000),
      });
    } catch (error: unknown) {
      throw new ResolverError(
        `Failed to resolve Spotify short link: ${current.toString()}`,
        'Could not follow that Spotify short link.',
        'SPOTIFY_UNAVAILABLE',
        error,
      );
    }

    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, current);
      } catch (error: unknown) {
        throw new ResolverError(
          `Invalid redirect URL from Spotify short link: ${location}`,
          'Spotify short link returned an invalid redirect.',
          'URL_BLOCKED',
          error,
        );
      }
      if (nextUrl.protocol !== 'https:') {
        throw new ResolverError(
          `Blocked non-HTTPS redirect from Spotify short link: ${nextUrl.protocol}`,
          'Blocked unsafe redirect from Spotify short link.',
          'URL_BLOCKED',
        );
      }
      current = nextUrl;
      continue;
    }

    break;
  }

  if (SPOTIFY_HOSTS.has(current.hostname.toLowerCase())) {
    const classified = parseSpotifyUrl(current);
    if (classified.provider === 'spotify') {
      return classified;
    }
  }

  throw new ResolverError(
    `Spotify short link did not resolve to a Spotify entity: ${current.toString()}`,
    'Could not resolve that Spotify short link to a track, album, or playlist.',
    'SPOTIFY_UNAVAILABLE',
  );
}
