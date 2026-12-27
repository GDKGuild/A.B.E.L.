import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseContext } from '../src/db/client.js';
import { localTracks } from '../src/db/schema.js';
import {
  extractPrimaryArtist,
  hasVariantConflict,
  normalizeTrackText,
  parseFilenameFallback,
} from '../src/library/normalizer.js';
import { matchTrackLocally, scoreYouTubeCandidate } from '../src/resolvers/matcher.js';

describe('Normalizer and Local/YouTube matching engine', () => {
  let ctx: DatabaseContext | null = null;

  afterEach(() => {
    ctx?.close();
    ctx = null;
  });

  it('normalizes noise suffixes, diacritics, and featuring markers', () => {
    expect(normalizeTrackText('Numb (Official Music Video) [HD]')).toBe('numb');
    expect(normalizeTrackText('Hotel California - 2013 Remaster')).toBe('hotel california');
    expect(normalizeTrackText('Café (feat. José)')).toBe('cafe jose');
    expect(extractPrimaryArtist('Daft Punk, Pharrell Williams')).toBe('daft punk');
  });

  it('detects variant conflicts between studio and remix/live/sped-up versions', () => {
    expect(hasVariantConflict('Blinding Lights', 'Blinding Lights (Slowed + Reverb)')).toBe(true);
    expect(hasVariantConflict('Everlong', 'Everlong (Acoustic)')).toBe(true);
    expect(hasVariantConflict('Everlong (Acoustic)', 'Everlong (Acoustic)')).toBe(false);
    expect(hasVariantConflict('One More Time', 'One More Time (2011 Remaster)')).toBe(false);
  });

  it('parses fallback artist and title from track filenames', () => {
    expect(parseFilenameFallback('/music/01 - Daft Punk - Digital Love.flac')).toEqual({
      artist: 'Daft Punk',
      title: 'Digital Love',
    });
    expect(parseFilenameFallback('C:\\Music\\03. Solo Track.mp3')).toEqual({
      artist: 'Unknown Artist',
      title: 'Solo Track',
    });
  });

  it('matches local tracks by ISRC first and prefers lossless FLAC over MP3', () => {
    ctx = openDatabase(':memory:');
    ctx.db
      .insert(localTracks)
      .values([
        {
          filePath: '/music/track.mp3',
          mtimeMs: 1,
          fileSize: 100,
          title: 'Instant Crush',
          artist: 'Daft Punk',
          durationMs: 337_000,
          isrc: 'USQX91300108',
          codec: 'MPEG 1 Layer 3',
          bitrate: 320_000,
          normalizedTitle: 'instant crush',
          normalizedArtist: 'daft punk',
          indexedAt: 1,
        },
        {
          filePath: '/music/track.flac',
          mtimeMs: 1,
          fileSize: 500,
          title: 'Instant Crush',
          artist: 'Daft Punk',
          durationMs: 337_000,
          isrc: 'USQX91300108',
          codec: 'FLAC',
          bitrate: 980_000,
          normalizedTitle: 'instant crush',
          normalizedArtist: 'daft punk',
          indexedAt: 1,
        },
      ])
      .run();

    const match = matchTrackLocally(ctx.db, ctx.sqlite, {
      title: 'Instant Crush (feat. Julian Casablancas)',
      artist: 'Daft Punk, Julian Casablancas',
      durationMs: 337_500,
      isrc: 'USQX91300108',
    });

    expect(match).not.toBeNull();
    expect(match?.method).toBe('isrc');
    expect(match?.track.codec).toBe('FLAC');
  });

  it('rejects local remix match when studio track is requested', () => {
    ctx = openDatabase(':memory:');
    ctx.db
      .insert(localTracks)
      .values({
        filePath: '/music/blinding-remix.mp3',
        mtimeMs: 1,
        fileSize: 100,
        title: 'Blinding Lights (Club Remix)',
        artist: 'The Weeknd',
        durationMs: 200_000,
        normalizedTitle: 'blinding lights club remix',
        normalizedArtist: 'the weeknd',
        indexedAt: 1,
      })
      .run();

    const match = matchTrackLocally(ctx.db, ctx.sqlite, {
      title: 'Blinding Lights',
      artist: 'The Weeknd',
      durationMs: 200_000,
      isrc: null,
    });
    expect(match).toBeNull();
  });

  it('ranks YouTube Topic audio uploads above mismatched music videos/remixes', () => {
    const target = { title: 'Time', artist: 'Pink Floyd', durationMs: 413_000 };
    const topicScore = scoreYouTubeCandidate(target, {
      videoId: 'aaaaaaaaaaa',
      title: 'Time',
      artist: 'Pink Floyd - Topic',
      durationMs: 414_000,
      isLive: false,
      displayUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    });
    const remixScore = scoreYouTubeCandidate(target, {
      videoId: 'bbbbbbbbbbb',
      title: 'Time (Live Acoustic Remix)',
      artist: 'Random Channel',
      durationMs: 500_000,
      isLive: false,
      displayUrl: 'https://www.youtube.com/watch?v=bbbbbbbbbbb',
    });

    expect(topicScore).toBeGreaterThan(remixScore);
  });
});
