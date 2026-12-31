ALTER TABLE saved_playlist_items ADD COLUMN source_path TEXT;

UPDATE saved_playlist_items
SET source_path = (
  SELECT file_path FROM local_tracks WHERE id = CAST(saved_playlist_items.source_id AS INTEGER)
)
WHERE source_type = 'local';
