CREATE TABLE IF NOT EXISTS movies (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  year INTEGER,
  source_count INTEGER NOT NULL DEFAULT 0,
  tmdb_json TEXT
);

CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  movie_id TEXT NOT NULL,
  quality TEXT NOT NULL DEFAULT 'Unknown',
  url TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  folder TEXT NOT NULL DEFAULT '',
  FOREIGN KEY(movie_id) REFERENCES movies(id)
);

CREATE INDEX IF NOT EXISTS idx_movies_title ON movies(title COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_movies_year ON movies(year);
CREATE INDEX IF NOT EXISTS idx_sources_movie ON sources(movie_id);
CREATE INDEX IF NOT EXISTS idx_sources_quality ON sources(quality);


CREATE TABLE IF NOT EXISTS crawl_queue (
  url TEXT PRIMARY KEY,
  parent_url TEXT NOT NULL DEFAULT '',
  rel_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  scanned_at TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_crawl_queue_status ON crawl_queue(status, rel_path);
