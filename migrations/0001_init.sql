-- 曲目投稿 · 音乐大厅（参考 biliboard.uk 周榜）
-- 玩家匿名投稿曲目 → 大厅可播放/点赞/收藏/投币（每日限额）
-- 分值：1播放=100000 · 1点赞=35000 · 1收藏=20000 · 1投币=10000
-- 总分 = 播放 + 点赞×2 + 收藏×3 + 投币×4（播放/点赞/收藏/投币为换算后的实际值）
-- 周环比 / 前20 / 上周排名 / 在榜周数 / 在榜最高排名 / 本周排名 / 升降

DROP TABLE IF EXISTS events;
DROP TABLE IF EXISTS weekly_stats;
DROP TABLE IF EXISTS tracks;
DROP TABLE IF EXISTS players;

-- 玩家（匿名设备 id，由前端生成）
CREATE TABLE IF NOT EXISTS players (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

-- 曲目（外部链接，站点只存元数据）
CREATE TABLE IF NOT EXISTS tracks (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  artist     TEXT NOT NULL,
  url        TEXT NOT NULL,
  descr      TEXT,
  owner_id   TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tracks_created ON tracks(created_at DESC);

-- 互动流水：每个动作一条（用于每日限额 + 按周聚合）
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

-- 历史每周结算快照（本周由 events 实时聚合，历史周存这里）
CREATE TABLE IF NOT EXISTS weekly_stats (
  track_id   TEXT NOT NULL,
  week_start TEXT NOT NULL,               -- 该周周一 00:00（UTC）
  plays      INTEGER NOT NULL DEFAULT 0,
  likes      INTEGER NOT NULL DEFAULT 0,
  collects   INTEGER NOT NULL DEFAULT 0,
  coins      INTEGER NOT NULL DEFAULT 0,
  points     INTEGER NOT NULL DEFAULT 0,
  rank       INTEGER,
  PRIMARY KEY (track_id, week_start)
);
CREATE INDEX IF NOT EXISTS idx_week_rank ON weekly_stats(week_start, rank);

-- 站点设置：投票开关（vote_open）等
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT OR IGNORE INTO settings(key, value) VALUES('vote_open', '1');
