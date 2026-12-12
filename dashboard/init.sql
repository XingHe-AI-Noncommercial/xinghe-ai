CREATE TABLE IF NOT EXISTS users (
  uid TEXT PRIMARY KEY,
  nickname TEXT NOT NULL DEFAULT 'Player',
  stones INTEGER NOT NULL DEFAULT 24000,
  total_pulls INTEGER NOT NULL DEFAULT 0,
  sign_date TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_pity (
  uid TEXT NOT NULL,
  pool_type TEXT NOT NULL,
  pity INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (uid, pool_type)
);
CREATE TABLE IF NOT EXISTS pools (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  r4 INTEGER NOT NULL,
  r3 INTEGER NOT NULL,
  r2 INTEGER NOT NULL,
  up_rate INTEGER NOT NULL,
  ups TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pools_current ON pools(enabled, start_at, end_at);
CREATE TABLE IF NOT EXISTS characters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  star INTEGER NOT NULL,
  is_up INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  pool_id TEXT NOT NULL DEFAULT 'global',
  weight INTEGER NOT NULL DEFAULT 100
);
CREATE INDEX IF NOT EXISTS idx_characters_pool ON characters(pool_id, star);
CREATE TABLE IF NOT EXISTS inventory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL,
  pool_id TEXT NOT NULL DEFAULT '',
  pool_name TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  star INTEGER NOT NULL,
  is_up INTEGER NOT NULL DEFAULT 0,
  is_pity INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inventory_uid ON inventory(uid, id DESC);
CREATE TABLE IF NOT EXISTS stone_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER NOT NULL,
  uid TEXT NOT NULL,
  amount INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS draw_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  star INTEGER NOT NULL,
  char_name TEXT NOT NULL,
  is_up INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_draw_logs_uid ON draw_logs(uid, id DESC);
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_sessions (
  token TEXT PRIMARY KEY,
  admin_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO characters (id,name,star,is_up,pool_id) VALUES
  (1, CAST(X'e6a1a3e6a188c2b7e99bb6' AS TEXT), 4, 1, 'global'), (2, CAST(X'e6a1a3e6a188c2b7e5a3b9' AS TEXT), 4, 1, 'global'), (3, CAST(X'e7ab8be7bb98c2b7e8b4b0' AS TEXT), 4, 0, 'global'), (4, CAST(X'e6989fe5b191c2b7e88286' AS TEXT), 4, 0, 'global'),
  (10, CAST(X'e5ada6e7949fc2b7e891b5' AS TEXT), 3, 0, 'global'), (11, CAST(X'e5ada6e7949fc2b7e69eab' AS TEXT), 3, 0, 'global'), (12, CAST(X'e5ada6e7949fc2b7e5879b' AS TEXT), 3, 0, 'global'), (13, CAST(X'e5ada6e7949fc2b7e6beaa' AS TEXT), 3, 0, 'global'),
  (20, CAST(X'e5ada6e59198c2b741' AS TEXT), 2, 0, 'global'), (21, CAST(X'e5ada6e59198c2b742' AS TEXT), 2, 0, 'global'), (22, CAST(X'e5ada6e59198c2b743' AS TEXT), 2, 0, 'global'), (23, CAST(X'e5ada6e59198c2b744' AS TEXT), 2, 0, 'global'),
  (30, CAST(X'e5ada6e59198c2b7e794b2' AS TEXT), 1, 0, 'global'), (31, CAST(X'e5ada6e59198c2b7e4b999' AS TEXT), 1, 0, 'global'), (32, CAST(X'e5ada6e59198c2b7e4b899' AS TEXT), 1, 0, 'global'), (33, CAST(X'e5ada6e59198c2b7e4b881' AS TEXT), 1, 0, 'global');
INSERT OR IGNORE INTO pools (id, name, type, enabled, start_at, end_at, r4, r3, r2, up_rate, ups, note, created_at, updated_at) VALUES
  ('normal', CAST(X'e699aee9809ae68b9be58b9f' AS TEXT), 'normal', 1, 0, 4102444800000, 3000, 27000, 370000, 500000,
   CAST(X'5b7b226e616d65223a22e6a1a3e6a188c2b7e99bb6222c2273746172223a347d2c7b226e616d65223a22e5ada6e7949fc2b7e891b5222c2273746172223a337d5d' AS TEXT), CAST(X'e59fbae7a180e6a682e78e8720c2b720e5bda9e4b8ad2035302520e58d872034e29885' AS TEXT), 0, 0),
  ('archive', CAST(X'e6a1a3e6a188e68b9be58b9f' AS TEXT), 'archive', 1, 0, 4102444800000, 6000, 40000, 370000, 700000,
   CAST(X'5b7b226e616d65223a22e6a1a3e6a188c2b7e99bb6222c2273746172223a347d2c7b226e616d65223a22e6a1a3e6a188c2b7e5a3b9222c2273746172223a347d5d' AS TEXT), CAST(X'e6a1a3e6a188e58aa0e6889020c2b72034e298852f33e2988520e6a682e78e87e68f90e9ab98' AS TEXT), 0, 0);
INSERT OR IGNORE INTO admins (id, username, password_hash, created_at) VALUES
  (1, 'admin', 'pbkdf2$100000$8019eab352008b086765e7b087f56723$182adce78f3f2c3b7555e75e3815000e7d6d78b1f4e27fc4e799644174cc6f25', 0);
