CREATE VIRTUAL TABLE IF NOT EXISTS local_tracks_fts USING fts5(
  title,
  artist,
  album_artist,
  album,
  genre,
  content='local_tracks',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS local_tracks_ai AFTER INSERT ON local_tracks BEGIN
  INSERT INTO local_tracks_fts(rowid, title, artist, album_artist, album, genre)
  VALUES (new.id, new.title, new.artist, COALESCE(new.album_artist, ''), COALESCE(new.album, ''), COALESCE(new.genre, ''));
END;

CREATE TRIGGER IF NOT EXISTS local_tracks_ad AFTER DELETE ON local_tracks BEGIN
  INSERT INTO local_tracks_fts(local_tracks_fts, rowid, title, artist, album_artist, album, genre)
  VALUES ('delete', old.id, old.title, old.artist, COALESCE(old.album_artist, ''), COALESCE(old.album, ''), COALESCE(old.genre, ''));
END;

CREATE TRIGGER IF NOT EXISTS local_tracks_au AFTER UPDATE ON local_tracks BEGIN
  INSERT INTO local_tracks_fts(local_tracks_fts, rowid, title, artist, album_artist, album, genre)
  VALUES ('delete', old.id, old.title, old.artist, COALESCE(old.album_artist, ''), COALESCE(old.album, ''), COALESCE(old.genre, ''));
  INSERT INTO local_tracks_fts(rowid, title, artist, album_artist, album, genre)
  VALUES (new.id, new.title, new.artist, COALESCE(new.album_artist, ''), COALESCE(new.album, ''), COALESCE(new.genre, ''));
END;
