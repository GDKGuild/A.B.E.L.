import type Database from 'better-sqlite3';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { AbelDb } from './client.js';
import {
  guildSettings,
  localTracks,
  playHistory,
  savedPlaylistItems,
  savedPlaylists,
  spotifyResolutions,
  type GuildSettingsRow,
  type LocalTrackRow,
  type PlayHistoryRow,
  type SavedPlaylistItemRow,
  type SpotifyResolutionRow,
} from './schema.js';

export const DEFAULT_GUILD_SETTINGS: Omit<GuildSettingsRow, 'guildId' | 'updatedAt'> = {
  djRoleId: null,
  permissionMode: 'open',
  defaultVolume: 80,
  idleTimeoutSec: 300,
  emptyVcTimeoutSec: 60,
  preferLocal: true,
  normalizeAudio: true,
  announceTracks: true,
  maxQueueSize: 200,
};

export type GuildSettingsPatch = Partial<Omit<GuildSettingsRow, 'guildId' | 'updatedAt'>>;

export interface LibraryStats {
  totalTracks: number;
  totalDurationMs: number;
  totalBytes: number;
  codecs: Array<{ codec: string; count: number }>;
}

export interface PlaylistSummary {
  id: number;
  name: string;
  ownerUserId: string;
  trackCount: number;
  updatedAt: number;
}

export interface NewPlaylistItemInput {
  sourceType: 'local' | 'youtube' | 'spotify';
  sourceId: string;
  /** File path of a local track; survives re-indexing, unlike its row ID. */
  sourcePath?: string | null;
  title: string;
  artist: string;
  durationMs: number;
}

export function getGuildSettings(db: AbelDb, guildId: string): GuildSettingsRow {
  const row = db.select().from(guildSettings).where(eq(guildSettings.guildId, guildId)).get();
  if (row) {
    return row;
  }
  return {
    guildId,
    ...DEFAULT_GUILD_SETTINGS,
    updatedAt: 0,
  };
}

export function updateGuildSettings(
  db: AbelDb,
  guildId: string,
  patch: GuildSettingsPatch,
): GuildSettingsRow {
  const current = getGuildSettings(db, guildId);
  const next: GuildSettingsRow = {
    ...current,
    ...patch,
    guildId,
    updatedAt: Date.now(),
  };

  db.insert(guildSettings)
    .values(next)
    .onConflictDoUpdate({
      target: guildSettings.guildId,
      set: {
        djRoleId: next.djRoleId,
        permissionMode: next.permissionMode,
        defaultVolume: next.defaultVolume,
        idleTimeoutSec: next.idleTimeoutSec,
        emptyVcTimeoutSec: next.emptyVcTimeoutSec,
        preferLocal: next.preferLocal,
        normalizeAudio: next.normalizeAudio,
        announceTracks: next.announceTracks,
        maxQueueSize: next.maxQueueSize,
        updatedAt: next.updatedAt,
      },
    })
    .run();

  return next;
}

export function getLocalTrackById(db: AbelDb, id: number): LocalTrackRow | undefined {
  return db.select().from(localTracks).where(eq(localTracks.id, id)).get();
}

export function findSavedLocalTrack(
  db: AbelDb,
  item: Pick<SavedPlaylistItemRow, 'sourceId' | 'sourcePath'>,
): LocalTrackRow | undefined {
  if (item.sourcePath) {
    const byPath = db
      .select()
      .from(localTracks)
      .where(eq(localTracks.filePath, item.sourcePath))
      .get();
    if (byPath) return byPath;
  }
  const id = Number.parseInt(item.sourceId, 10);
  return Number.isInteger(id) ? getLocalTrackById(db, id) : undefined;
}

export function getLocalTrackCount(sqlite: Database.Database): number {
  const row = sqlite.prepare('SELECT COUNT(*) AS count FROM local_tracks').get() as {
    count: number;
  };
  return row.count;
}

interface RawLocalTrackTableRow {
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
}

function mapRawLocalTrack(row: RawLocalTrackTableRow): LocalTrackRow {
  return {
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
  };
}

export function getRandomLocalTracks(
  sqlite: Database.Database,
  count: number,
  excludeIds: ReadonlySet<number> = new Set(),
): LocalTrackRow[] {
  const safeCount = Math.max(1, Math.min(25, Math.trunc(count)));
  // Over-sample slightly so we can prefer tracks not already playing/queued.
  const fetchLimit = safeCount + Math.min(excludeIds.size, 50);
  const rows = sqlite
    .prepare('SELECT * FROM local_tracks ORDER BY RANDOM() LIMIT ?')
    .all(fetchLimit) as RawLocalTrackTableRow[];

  const mapped = rows.map(mapRawLocalTrack);
  const fresh = mapped.filter((row) => !excludeIds.has(row.id));
  if (fresh.length >= safeCount) {
    return fresh.slice(0, safeCount);
  }

  // Fall back to allowing already-seen tracks only when the local library is tiny.
  const fallback = mapped.filter((row) => excludeIds.has(row.id));
  return [...fresh, ...fallback].slice(0, safeCount);
}

export function findLocalTracksByIsrc(db: AbelDb, isrc: string): LocalTrackRow[] {
  return db.select().from(localTracks).where(eq(localTracks.isrc, isrc.trim().toUpperCase())).all();
}

export function findLocalTracksByNormalized(
  db: AbelDb,
  normalizedArtist: string,
  normalizedTitle: string,
): LocalTrackRow[] {
  return db
    .select()
    .from(localTracks)
    .where(
      and(
        eq(localTracks.normalizedArtist, normalizedArtist),
        eq(localTracks.normalizedTitle, normalizedTitle),
      ),
    )
    .all();
}

export function getLibraryStats(sqlite: Database.Database): LibraryStats {
  const totals = sqlite
    .prepare(
      `SELECT
         COUNT(*) AS totalTracks,
         COALESCE(SUM(duration_ms), 0) AS totalDurationMs,
         COALESCE(SUM(file_size), 0) AS totalBytes
       FROM local_tracks`,
    )
    .get() as { totalTracks: number; totalDurationMs: number; totalBytes: number };

  const codecs = sqlite
    .prepare(
      `SELECT COALESCE(codec, 'Unknown') AS codec, COUNT(*) AS count
       FROM local_tracks
       GROUP BY COALESCE(codec, 'Unknown')
       ORDER BY count DESC
       LIMIT 10`,
    )
    .all() as Array<{ codec: string; count: number }>;

  return {
    totalTracks: totals.totalTracks,
    totalDurationMs: totals.totalDurationMs,
    totalBytes: totals.totalBytes,
    codecs,
  };
}

export function getCachedSpotifyResolution(
  db: AbelDb,
  spotifyTrackId: string,
  nowMs = Date.now(),
): SpotifyResolutionRow | undefined {
  const row = db
    .select()
    .from(spotifyResolutions)
    .where(eq(spotifyResolutions.spotifyTrackId, spotifyTrackId))
    .get();
  if (!row) return undefined;
  if (row.expiresAt !== null && row.expiresAt <= nowMs) {
    return undefined;
  }
  return row;
}

export function deleteSpotifyResolution(db: AbelDb, spotifyTrackId: string): void {
  db.delete(spotifyResolutions).where(eq(spotifyResolutions.spotifyTrackId, spotifyTrackId)).run();
}

export function upsertSpotifyResolution(
  db: AbelDb,
  record: typeof spotifyResolutions.$inferInsert,
): void {
  db.insert(spotifyResolutions)
    .values(record)
    .onConflictDoUpdate({
      target: spotifyResolutions.spotifyTrackId,
      set: {
        resolvedType: record.resolvedType,
        localTrackId: record.localTrackId ?? null,
        youtubeVideoId: record.youtubeVideoId ?? null,
        matchMethod: record.matchMethod,
        confidence: record.confidence,
        resolvedAt: record.resolvedAt,
        expiresAt: record.expiresAt ?? null,
      },
    })
    .run();
}

const MAX_HISTORY_PER_GUILD = 500;
const MAX_HISTORY_QUERY = 200;

export function recordPlayHistory(
  db: AbelDb,
  sqlite: Database.Database,
  entry: Omit<typeof playHistory.$inferInsert, 'playedAt'>,
): void {
  const tx = sqlite.transaction(() => {
    db.insert(playHistory)
      .values({
        ...entry,
        playedAt: Date.now(),
      })
      .run();

    sqlite
      .prepare(
        `DELETE FROM play_history
         WHERE guild_id = ?
           AND id NOT IN (
             SELECT id FROM play_history
             WHERE guild_id = ?
             ORDER BY played_at DESC, id DESC
             LIMIT ?
           )`,
      )
      .run(entry.guildId, entry.guildId, MAX_HISTORY_PER_GUILD);
  });
  tx();
}

export function getPlayHistory(db: AbelDb, guildId: string, limit = 10): PlayHistoryRow[] {
  const safeLimit = Math.max(1, Math.min(MAX_HISTORY_QUERY, Math.trunc(limit)));
  return db
    .select()
    .from(playHistory)
    .where(eq(playHistory.guildId, guildId))
    .orderBy(desc(playHistory.playedAt), desc(playHistory.id))
    .limit(safeLimit)
    .all();
}

export function savePlaylist(
  db: AbelDb,
  sqlite: Database.Database,
  guildId: string,
  name: string,
  ownerUserId: string,
  items: NewPlaylistItemInput[],
): { playlistId: number; itemCount: number } {
  const trimmedName = name.trim();
  const now = Date.now();

  const tx = sqlite.transaction(() => {
    const existing = db
      .select()
      .from(savedPlaylists)
      .where(
        and(
          eq(savedPlaylists.guildId, guildId),
          sql`lower(${savedPlaylists.name}) = lower(${trimmedName})`,
        ),
      )
      .get();

    let playlistId: number;
    if (existing) {
      playlistId = existing.id;
      db.update(savedPlaylists)
        .set({ updatedAt: now })
        .where(eq(savedPlaylists.id, playlistId))
        .run();
      db.delete(savedPlaylistItems).where(eq(savedPlaylistItems.playlistId, playlistId)).run();
    } else {
      const inserted = db
        .insert(savedPlaylists)
        .values({
          guildId,
          name: trimmedName,
          ownerUserId,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: savedPlaylists.id })
        .get();
      playlistId = inserted.id;
    }

    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx];
      if (!item) continue;
      db.insert(savedPlaylistItems)
        .values({
          playlistId,
          position: idx,
          sourceType: item.sourceType,
          sourceId: item.sourceId,
          sourcePath: item.sourcePath ?? null,
          title: item.title,
          artist: item.artist,
          durationMs: item.durationMs,
        })
        .run();
    }

    return { playlistId, itemCount: items.length };
  });

  return tx();
}

export function loadPlaylist(
  db: AbelDb,
  guildId: string,
  name: string,
): { playlist: typeof savedPlaylists.$inferSelect; items: SavedPlaylistItemRow[] } | null {
  const playlist = db
    .select()
    .from(savedPlaylists)
    .where(
      and(
        eq(savedPlaylists.guildId, guildId),
        sql`lower(${savedPlaylists.name}) = lower(${name.trim()})`,
      ),
    )
    .get();
  if (!playlist) return null;

  const items = db
    .select()
    .from(savedPlaylistItems)
    .where(eq(savedPlaylistItems.playlistId, playlist.id))
    .orderBy(savedPlaylistItems.position)
    .all();

  return { playlist, items };
}

export function listPlaylists(sqlite: Database.Database, guildId: string): PlaylistSummary[] {
  return sqlite
    .prepare(
      `SELECT
         p.id,
         p.name,
         p.owner_user_id AS ownerUserId,
         COUNT(i.id) AS trackCount,
         p.updated_at AS updatedAt
       FROM saved_playlists p
       LEFT JOIN saved_playlist_items i ON i.playlist_id = p.id
       WHERE p.guild_id = ?
       GROUP BY p.id
       ORDER BY p.updated_at DESC, p.name ASC`,
    )
    .all(guildId) as PlaylistSummary[];
}

export function deletePlaylist(
  db: AbelDb,
  guildId: string,
  name: string,
): { deleted: boolean; ownerUserId?: string } {
  const existing = db
    .select()
    .from(savedPlaylists)
    .where(
      and(
        eq(savedPlaylists.guildId, guildId),
        sql`lower(${savedPlaylists.name}) = lower(${name.trim()})`,
      ),
    )
    .get();

  if (!existing) {
    return { deleted: false };
  }

  db.delete(savedPlaylists).where(eq(savedPlaylists.id, existing.id)).run();
  return { deleted: true, ownerUserId: existing.ownerUserId };
}
