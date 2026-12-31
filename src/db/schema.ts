import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const localTracks = sqliteTable(
  'local_tracks',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    filePath: text('file_path').notNull().unique(),
    mtimeMs: integer('mtime_ms').notNull(),
    fileSize: integer('file_size').notNull(),
    title: text('title').notNull(),
    artist: text('artist').notNull(),
    albumArtist: text('album_artist'),
    album: text('album'),
    trackNumber: integer('track_number'),
    discNumber: integer('disc_number'),
    year: integer('year'),
    genre: text('genre'),
    durationMs: integer('duration_ms').notNull(),
    isrc: text('isrc'),
    codec: text('codec'),
    bitrate: integer('bitrate'),
    sampleRate: integer('sample_rate'),
    replaygainTrackDb: real('replaygain_track_db'),
    normalizedTitle: text('normalized_title').notNull(),
    normalizedArtist: text('normalized_artist').notNull(),
    indexedAt: integer('indexed_at').notNull(),
  },
  (table) => [
    index('idx_local_tracks_isrc').on(table.isrc),
    index('idx_local_tracks_norm_artist_title').on(table.normalizedArtist, table.normalizedTitle),
    index('idx_local_tracks_album').on(table.album),
  ],
);

export const spotifyResolutions = sqliteTable(
  'spotify_resolutions',
  {
    spotifyTrackId: text('spotify_track_id').primaryKey(),
    resolvedType: text('resolved_type', { enum: ['local', 'youtube'] }).notNull(),
    localTrackId: integer('local_track_id').references(() => localTracks.id, {
      onDelete: 'cascade',
    }),
    youtubeVideoId: text('youtube_video_id'),
    matchMethod: text('match_method', {
      enum: ['isrc', 'exact_norm', 'fts', 'yt_search'],
    }).notNull(),
    confidence: real('confidence').notNull(),
    resolvedAt: integer('resolved_at').notNull(),
    expiresAt: integer('expires_at'),
  },
  (table) => [
    index('idx_spotify_resolutions_expires').on(table.expiresAt),
    index('idx_spotify_resolutions_local').on(table.localTrackId),
  ],
);

export type PermissionMode = 'open' | 'strict' | 'session_dj';

export const guildSettings = sqliteTable('guild_settings', {
  guildId: text('guild_id').primaryKey(),
  djRoleId: text('dj_role_id'),
  permissionMode: text('permission_mode', { enum: ['open', 'strict', 'session_dj'] })
    .notNull()
    .default('open'),
  defaultVolume: integer('default_volume').notNull().default(80),
  idleTimeoutSec: integer('idle_timeout_sec').notNull().default(300),
  emptyVcTimeoutSec: integer('empty_vc_timeout_sec').notNull().default(60),
  preferLocal: integer('prefer_local', { mode: 'boolean' }).notNull().default(true),
  normalizeAudio: integer('normalize_audio', { mode: 'boolean' }).notNull().default(true),
  announceTracks: integer('announce_tracks', { mode: 'boolean' }).notNull().default(true),
  maxQueueSize: integer('max_queue_size').notNull().default(200),
  updatedAt: integer('updated_at').notNull(),
});

export const savedPlaylists = sqliteTable('saved_playlists', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  guildId: text('guild_id').notNull(),
  name: text('name').notNull(),
  ownerUserId: text('owner_user_id').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const savedPlaylistItems = sqliteTable(
  'saved_playlist_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    playlistId: integer('playlist_id')
      .notNull()
      .references(() => savedPlaylists.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    sourceType: text('source_type', { enum: ['local', 'youtube', 'spotify'] }).notNull(),
    sourceId: text('source_id').notNull(),
    sourcePath: text('source_path'),
    title: text('title').notNull(),
    artist: text('artist').notNull(),
    durationMs: integer('duration_ms').notNull(),
  },
  (table) => [index('idx_saved_playlist_items_pos').on(table.playlistId, table.position)],
);

export const playHistory = sqliteTable(
  'play_history',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    guildId: text('guild_id').notNull(),
    sourceType: text('source_type').notNull(),
    originType: text('origin_type').notNull(),
    sourceId: text('source_id').notNull(),
    title: text('title').notNull(),
    artist: text('artist').notNull(),
    durationMs: integer('duration_ms').notNull(),
    requestedBy: text('requested_by').notNull(),
    playedAt: integer('played_at').notNull(),
  },
  (table) => [index('idx_play_history_guild_played').on(table.guildId, table.playedAt)],
);

export type LocalTrackRow = typeof localTracks.$inferSelect;
export type NewLocalTrackRow = typeof localTracks.$inferInsert;
export type SpotifyResolutionRow = typeof spotifyResolutions.$inferSelect;
export type GuildSettingsRow = typeof guildSettings.$inferSelect;
export type SavedPlaylistRow = typeof savedPlaylists.$inferSelect;
export type SavedPlaylistItemRow = typeof savedPlaylistItems.$inferSelect;
export type PlayHistoryRow = typeof playHistory.$inferSelect;
