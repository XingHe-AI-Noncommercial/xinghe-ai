
-- 0006 新增 3 种道具（应援/荧光棒/礼炮）+ 快速投票倍率 mult（无损：保留全部历史事件）
CREATE TABLE events_new (
id         INTEGER PRIMARY KEY AUTOINCREMENT,
track_id   TEXT NOT NULL,
player_id  TEXT NOT NULL,
kind       TEXT NOT NULL CHECK(kind IN ('play','like','collect','coin','cheer','stick','fire')),
created_at TEXT NOT NULL,
mult       INTEGER NOT NULL DEFAULT 1
);
INSERT INTO events_new(id, track_id, player_id, kind, created_at, mult)
  SELECT id, track_id, player_id, kind, created_at, 1 FROM events;
DROP TABLE events;
ALTER TABLE events_new RENAME TO events;
CREATE INDEX IF NOT EXISTS idx_events_track  ON events(track_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_events_player ON events(player_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_events_week   ON events(created_at);
ALTER TABLE weekly_stats ADD COLUMN cheer INTEGER NOT NULL DEFAULT 0;
ALTER TABLE weekly_stats ADD COLUMN stick INTEGER NOT NULL DEFAULT 0;
ALTER TABLE weekly_stats ADD COLUMN fire  INTEGER NOT NULL DEFAULT 0;
