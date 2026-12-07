PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS titles (
  id TEXT PRIMARY KEY,
  tmdb_id INTEGER NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
  title TEXT NOT NULL,
  original_title TEXT,
  overview TEXT,
  poster_path TEXT,
  backdrop_path TEXT,
  release_date TEXT,
  vote_average REAL NOT NULL DEFAULT 0,
  publication_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (publication_status IN ('pending', 'published', 'hidden')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tmdb_id, media_type)
);

CREATE TABLE IF NOT EXISTS videos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dood_file_code TEXT NOT NULL UNIQUE,
  title_id TEXT REFERENCES titles(id) ON DELETE SET NULL,
  filename TEXT NOT NULL,
  folder_id TEXT,
  folder_path TEXT,
  season_number INTEGER,
  episode_number INTEGER,
  duration_seconds INTEGER,
  file_status TEXT NOT NULL DEFAULT 'unknown',
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_titles_publication
  ON titles (publication_status, media_type, updated_at);

CREATE INDEX IF NOT EXISTS idx_titles_name
  ON titles (title);

CREATE INDEX IF NOT EXISTS idx_videos_title
  ON videos (title_id);

CREATE INDEX IF NOT EXISTS idx_videos_folder
  ON videos (folder_id);