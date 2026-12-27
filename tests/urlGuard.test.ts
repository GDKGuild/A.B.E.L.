import { describe, expect, it } from 'vitest';
import { ResolverError } from '../src/errors.js';
import {
  classifyAndValidateUrl,
  extractPlayableUrlsFromText,
  isPrivateOrReservedIp,
  resolveSpotifyShortLink,
} from '../src/resolvers/urlGuard.js';

describe('URL allowlist and SSRF guard', () => {
  it('blocks private, loopback, link-local, metadata, and mapped IPv6 addresses', () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.0.0.5')).toBe(true);
    expect(isPrivateOrReservedIp('172.16.12.1')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.10')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('100.64.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('fe80::1')).toBe(true);
    expect(isPrivateOrReservedIp('fc00::1234')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);

    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedIp('1.1.1.1')).toBe(false);
    expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false);
  });

  it('classifies valid YouTube and Spotify URLs cleanly', () => {
    expect(classifyAndValidateUrl('https://youtu.be/dQw4w9WgXcQ')).toEqual({
      provider: 'youtube',
      kind: 'video',
      videoId: 'dQw4w9WgXcQ',
      canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });

    expect(
      classifyAndValidateUrl('https://music.youtube.com/playlist?list=PL1234567890abcdef'),
    ).toEqual({
      provider: 'youtube',
      kind: 'playlist',
      playlistId: 'PL1234567890abcdef',
      canonicalUrl: 'https://www.youtube.com/playlist?list=PL1234567890abcdef',
    });

    expect(
      classifyAndValidateUrl(
        'https://open.spotify.com/intl-en/track/4cOdK2wGLETKBW3PvgPWqT?si=abc',
      ),
    ).toEqual({
      provider: 'spotify',
      kind: 'track',
      id: '4cOdK2wGLETKBW3PvgPWqT',
      canonicalUrl: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    });

    expect(classifyAndValidateUrl('plain search query')).toBeNull();
  });

  it('accepts scheme-less links, angle-bracketed links, Spotify URIs, embed and legacy user playlist URLs', () => {
    expect(classifyAndValidateUrl('<https://youtu.be/dQw4w9WgXcQ>')).toEqual({
      provider: 'youtube',
      kind: 'video',
      videoId: 'dQw4w9WgXcQ',
      canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });

    expect(classifyAndValidateUrl('youtu.be/dQw4w9WgXcQ')).toEqual({
      provider: 'youtube',
      kind: 'video',
      videoId: 'dQw4w9WgXcQ',
      canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });

    expect(classifyAndValidateUrl('open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')).toEqual({
      provider: 'spotify',
      kind: 'track',
      id: '4cOdK2wGLETKBW3PvgPWqT',
      canonicalUrl: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    });

    expect(classifyAndValidateUrl('spotify:album:4cOdK2wGLETKBW3PvgPWqT')).toEqual({
      provider: 'spotify',
      kind: 'album',
      id: '4cOdK2wGLETKBW3PvgPWqT',
      canonicalUrl: 'https://open.spotify.com/album/4cOdK2wGLETKBW3PvgPWqT',
    });

    expect(
      classifyAndValidateUrl(
        'https://open.spotify.com/user/someone/playlist/37i9dQZF1DXcBWIGoYBM5M',
      ),
    ).toEqual({
      provider: 'spotify',
      kind: 'playlist',
      id: '37i9dQZF1DXcBWIGoYBM5M',
      canonicalUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
    });

    expect(
      classifyAndValidateUrl('https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT'),
    ).toEqual({
      provider: 'spotify',
      kind: 'track',
      id: '4cOdK2wGLETKBW3PvgPWqT',
      canonicalUrl: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    });

    expect(classifyAndValidateUrl('https://spotify.app.link/abc123')?.provider).toBe(
      'spotify_short',
    );
  });

  it('extracts valid YouTube and Spotify URLs from prose while ignoring unrelated hosts and punctuation', () => {
    const urls = extractPlayableUrlsFromText(
      'check https://evil.example.com/nope and (https://youtu.be/dQw4w9WgXcQ), plus open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT!',
    );
    expect(urls).toEqual([
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    ]);
  });

  it('blocks arbitrary hosts, file:// schemes, and embedded credentials', () => {
    expect(() => classifyAndValidateUrl('https://evil.example.com/audio.mp3')).toThrow(
      ResolverError,
    );
    expect(() => classifyAndValidateUrl('file:///C:/Windows/System32/drivers/etc/hosts')).toThrow(
      ResolverError,
    );
    expect(() =>
      classifyAndValidateUrl('https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ'),
    ).toThrow(ResolverError);
  });

  it('rejects Spotify short links redirecting to non-Spotify or HTTP destinations', async () => {
    const fakeFetchEvil: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://169.254.169.254/latest/meta-data/' },
      });

    await expect(
      resolveSpotifyShortLink(new URL('https://spotify.link/test123'), fakeFetchEvil),
    ).rejects.toThrow(ResolverError);

    const fakeFetchHttp: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT' },
      });

    await expect(
      resolveSpotifyShortLink(new URL('https://spotify.link/test123'), fakeFetchHttp),
    ).rejects.toThrow(ResolverError);
  });
});
