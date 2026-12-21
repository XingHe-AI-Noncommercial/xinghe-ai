DROP TABLE IF EXISTS events;
DROP TABLE IF EXISTS weekly_stats;
DROP TABLE IF EXISTS tracks;
DROP TABLE IF EXISTS players;
CREATE TABLE IF NOT EXISTS players (
id         TEXT PRIMARY KEY,
created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tracks (
id         TEXT PRIMARY KEY,
title      TEXT NOT NULL,
title_ja   TEXT,
artist     TEXT NOT NULL,
vocalist   TEXT,
url        TEXT NOT NULL,
descr      TEXT,
owner_id   TEXT NOT NULL,
created_at TEXT NOT NULL,
status     TEXT NOT NULL DEFAULT 'approved',
vote_banned INTEGER NOT NULL DEFAULT 0,
adjust_points INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tracks_created ON tracks(created_at DESC);
CREATE TABLE IF NOT EXISTS events (
id         INTEGER PRIMARY KEY AUTOINCREMENT,
track_id   TEXT NOT NULL,
player_id  TEXT NOT NULL,
kind       TEXT NOT NULL CHECK(kind IN ('play','like','collect','coin')),
created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_track  ON events(track_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_events_player ON events(player_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_events_week   ON events(created_at);
CREATE TABLE IF NOT EXISTS weekly_stats (
track_id   TEXT NOT NULL,
week_start TEXT NOT NULL,
plays      INTEGER NOT NULL DEFAULT 0,
likes      INTEGER NOT NULL DEFAULT 0,
collects   INTEGER NOT NULL DEFAULT 0,
coins      INTEGER NOT NULL DEFAULT 0,
points     INTEGER NOT NULL DEFAULT 0,
rank       INTEGER,
PRIMARY KEY (track_id, week_start)
);
CREATE INDEX IF NOT EXISTS idx_week_rank ON weekly_stats(week_start, rank);
CREATE TABLE IF NOT EXISTS settings (
key        TEXT PRIMARY KEY,
value      TEXT NOT NULL,
updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT OR IGNORE INTO settings(key, value) VALUES('vote_open', '1');
