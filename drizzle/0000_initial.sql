CREATE TABLE IF NOT EXISTS local_tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  file_path TEXT NOT NULL UNIQUE,
  mtime_ms INTEGER NOT NULL,
  file_size INTEGER NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  album_artist TEXT,
  album TEXT,
  track_number INTEGER,
  disc_number INTEGER,
  year INTEGER,
  genre TEXT,
  duration_ms INTEGER NOT NULL,
  isrc TEXT,
  codec TEXT,
  bitrate INTEGER,
  sample_rate INTEGER,
  replaygain_track_db REAL,
  normalized_title TEXT NOT NULL,
  normalized_artist TEXT NOT NULL,
  indexed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_local_tracks_isrc ON local_tracks(isrc);
CREATE INDEX IF NOT EXISTS idx_local_tracks_norm_artist_title ON local_tracks(normalized_artist, normalized_title);
CREATE INDEX IF NOT EXISTS idx_local_tracks_album ON local_tracks(album);

CREATE TABLE IF NOT EXISTS spotify_resolutions (
  spotify_track_id TEXT PRIMARY KEY NOT NULL,
  resolved_type TEXT NOT NULL CHECK (resolved_type IN ('local', 'youtube')),
  local_track_id INTEGER REFERENCES local_tracks(id) ON DELETE CASCADE,
  youtube_video_id TEXT,
  match_method TEXT NOT NULL CHECK (match_method IN ('isrc', 'exact_norm', 'fts', 'yt_search')),
  confidence REAL NOT NULL,
  resolved_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_spotify_resolutions_expires ON spotify_resolutions(expires_at);
CREATE INDEX IF NOT EXISTS idx_spotify_resolutions_local ON spotify_resolutions(local_track_id);

CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id TEXT PRIMARY KEY NOT NULL,
  dj_role_id TEXT,
  default_volume INTEGER NOT NULL DEFAULT 80,
  idle_timeout_sec INTEGER NOT NULL DEFAULT 300,
  empty_vc_timeout_sec INTEGER NOT NULL DEFAULT 60,
  prefer_local INTEGER NOT NULL DEFAULT 1,
  normalize_audio INTEGER NOT NULL DEFAULT 1,
  announce_tracks INTEGER NOT NULL DEFAULT 1,
  max_queue_size INTEGER NOT NULL DEFAULT 200,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS saved_playlists (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  guild_id TEXT NOT NULL,
  name TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(guild_id, name COLLATE NOCASE)
);

CREATE TABLE IF NOT EXISTS saved_playlist_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  playlist_id INTEGER NOT NULL REFERENCES saved_playlists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('local', 'youtube', 'spotify')),
  source_id TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  duration_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saved_playlist_items_pos ON saved_playlist_items(playlist_id, position);

CREATE TABLE IF NOT EXISTS play_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  guild_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  origin_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  requested_by TEXT NOT NULL,
  played_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_play_history_guild_played ON play_history(guild_id, played_at DESC);
