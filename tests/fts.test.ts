import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseContext } from '../src/db/client.js';
import { buildSafeFtsQuery, searchLocalTracksFts } from '../src/db/fts.js';
import { localTracks } from '../src/db/schema.js';

describe('SQLite FTS5 query sanitizer & search triggers', () => {
  let ctx: DatabaseContext | null = null;

  afterEach(() => {
    ctx?.close();
    ctx = null;
  });

  it('sanitizes FTS5 syntax operators and diacritics safely', () => {
    expect(buildSafeFtsQuery('Bohemian Rhap')).toBe('"Bohemian"* "Rhap"*');
    expect(buildSafeFtsQuery('"hello" OR NOT *world* -foo:bar^2')).toBe(
      '"hello"* "OR"* "NOT"* "world"* "foo"* "bar"* "2"*',
    );
    expect(buildSafeFtsQuery('Café Tacvba — Eres')).toBe('"Cafe"* "Tacvba"* "Eres"*');
    expect(buildSafeFtsQuery('   --- ::: ***   ')).toBeNull();
  });

  it('keeps FTS5 synchronized across insert, update, and delete triggers', () => {
    ctx = openDatabase(':memory:');

    const inserted = ctx.db
      .insert(localTracks)
      .values({
        filePath: '/music/queen-bohemian.flac',
        mtimeMs: 1000,
        fileSize: 5000,
        title: 'Bohemian Rhapsody',
        artist: 'Queen',
        albumArtist: 'Queen',
        album: 'A Night at the Opera',
        durationMs: 354_000,
        codec: 'FLAC',
        normalizedTitle: 'bohemian rhapsody',
        normalizedArtist: 'queen',
        indexedAt: Date.now(),
      })
      .returning({ id: localTracks.id })
      .get();

    const hits = searchLocalTracksFts(ctx.sqlite, 'bohem queen', 10);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.track.id).toBe(inserted.id);

    // Update should reflect in FTS5 immediately via trigger
    ctx.sqlite
      .prepare('UPDATE local_tracks SET title = ? WHERE id = ?')
      .run('Killer Queen', inserted.id);

    expect(searchLocalTracksFts(ctx.sqlite, 'bohemian', 10)).toHaveLength(0);
    expect(searchLocalTracksFts(ctx.sqlite, 'killer', 10)).toHaveLength(1);

    // Delete should remove from FTS5 immediately via trigger
    ctx.sqlite.prepare('DELETE FROM local_tracks WHERE id = ?').run(inserted.id);
    expect(searchLocalTracksFts(ctx.sqlite, 'killer', 10)).toHaveLength(0);
  });

  it('handles hostile user punctuation in search without SQLite errors', () => {
    const dbCtx = openDatabase(':memory:');
    ctx = dbCtx;
    dbCtx.db
      .insert(localTracks)
      .values({
        filePath: '/music/daft.flac',
        mtimeMs: 1000,
        fileSize: 1000,
        title: 'Harder, Better, Faster, Stronger',
        artist: 'Daft Punk',
        durationMs: 224_000,
        normalizedTitle: 'harder better faster stronger',
        normalizedArtist: 'daft punk',
        indexedAt: Date.now(),
      })
      .run();

    const matchedHits = searchLocalTracksFts(dbCtx.sqlite, 'daft "punk" -(faster)*', 5);
    expect(matchedHits).toHaveLength(1);
    expect(matchedHits[0]?.track.artist).toBe('Daft Punk');

    // FTS5 keywords like OR / NOT / NEAR are safely quoted as literal tokens without SQL errors
    expect(() =>
      searchLocalTracksFts(dbCtx.sqlite, 'daft "punk" OR NOT NEAR(faster) -title:bar^2', 5),
    ).not.toThrow();
  });

  it('finds exact titles in scripts whose letters decompose under NFKD', () => {
    ctx = openDatabase(':memory:');
    const insert = ctx.sqlite.prepare(
      `INSERT INTO local_tracks (file_path, mtime_ms, file_size, title, artist, duration_ms,
         normalized_title, normalized_artist, indexed_at)
       VALUES (?, 1, 1, ?, 'artist', 1000, 'x', 'x', 1)`,
    );
    for (const title of ['사랑', 'ガラス', 'Чайковский', 'हिन्दी', 'Björk']) {
      insert.run(`/music/${title}`, title);
      expect(searchLocalTracksFts(ctx.sqlite, title), title).toHaveLength(1);
    }
  });
});
