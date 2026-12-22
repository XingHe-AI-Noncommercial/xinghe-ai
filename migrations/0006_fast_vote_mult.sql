
-- 0006 快速投票：events 增加 mult 倍率列（每天北京时间 12:00–12:02 道具得分 ×3）
-- 幂等：重建 events 表（不读取旧 mult，重复执行结果一致）
CREATE TABLE events_new (
id         INTEGER PRIMARY KEY AUTOINCREMENT,
track_id   TEXT NOT NULL,
player_id  TEXT NOT NULL,
kind       TEXT NOT NULL CHECK(kind IN ('play','like','collect','coin')),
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
