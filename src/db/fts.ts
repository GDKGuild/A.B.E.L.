import type Database from 'better-sqlite3';
import type { LocalTrackRow } from './schema.js';

export interface LocalSearchHit {
  track: LocalTrackRow;
  rank: number;
}

const MAX_FTS_TOKENS = 8;

export function buildSafeFtsQuery(rawQuery: string): string | null {
  // Strip FTS5 syntax punctuation so user text can never cause a MATCH parse error.
  const cleaned = rawQuery
    .normalize('NFD')
    // The unicode61 tokenizer folds diacritics only on Latin letters, so other scripts keep theirs.
    .replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, '$1')
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .trim();

  if (!cleaned) {
    return null;
  }

  const tokens = cleaned
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
    .slice(0, MAX_FTS_TOKENS);

  if (tokens.length === 0) {
    return null;
  }

  return tokens.map((token) => `"${token}"*`).join(' ');
}

interface RawLocalTrackRow {
  id: number;
  file_path: string;
  mtime_ms: number;
  file_size: number;
  title: string;
  artist: string;
  album_artist: string | null;
  album: string | null;
  track_number: number | null;
  disc_number: number | null;
  year: number | null;
  genre: string | null;
  duration_ms: number;
  isrc: string | null;
  codec: string | null;
  bitrate: number | null;
  sample_rate: number | null;
  replaygain_track_db: number | null;
  normalized_title: string;
  normalized_artist: string;
  indexed_at: number;
  rank: number;
}

function mapRawRow(row: RawLocalTrackRow): LocalSearchHit {
  return {
    rank: row.rank,
    track: {
      id: row.id,
      filePath: row.file_path,
      mtimeMs: row.mtime_ms,
      fileSize: row.file_size,
      title: row.title,
      artist: row.artist,
      albumArtist: row.album_artist,
      album: row.album,
      trackNumber: row.track_number,
      discNumber: row.disc_number,
      year: row.year,
      genre: row.genre,
      durationMs: row.duration_ms,
      isrc: row.isrc,
      codec: row.codec,
      bitrate: row.bitrate,
      sampleRate: row.sample_rate,
      replaygainTrackDb: row.replaygain_track_db,
      normalizedTitle: row.normalized_title,
      normalizedArtist: row.normalized_artist,
      indexedAt: row.indexed_at,
    },
  };
}

export function searchLocalTracksFts(
  sqlite: Database.Database,
  rawQuery: string,
  limit = 25,
): LocalSearchHit[] {
  const ftsQuery = buildSafeFtsQuery(rawQuery);
  if (!ftsQuery) {
    return [];
  }

  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  const stmt = sqlite.prepare(`
    SELECT
      t.*,
      bm25(local_tracks_fts, 10.0, 6.0, 3.0, 2.0, 1.0) AS rank
    FROM local_tracks_fts f
    JOIN local_tracks t ON t.id = f.rowid
    WHERE local_tracks_fts MATCH ?
    ORDER BY rank ASC, t.title ASC
    LIMIT ?
  `);

  const rows = stmt.all(ftsQuery, safeLimit) as RawLocalTrackRow[];
  return rows.map(mapRawRow);
}

export function listRecentLocalTracks(sqlite: Database.Database, limit = 25): LocalTrackRow[] {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  const stmt = sqlite.prepare(`
    SELECT *, 0.0 AS rank
    FROM local_tracks
    ORDER BY indexed_at DESC, title ASC
    LIMIT ?
  `);
  const rows = stmt.all(safeLimit) as RawLocalTrackRow[];
  return rows.map((row) => mapRawRow(row).track);
}
