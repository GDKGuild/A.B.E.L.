ALTER TABLE guild_settings
  ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'open'
  CHECK (permission_mode IN ('open', 'strict', 'session_dj'));
