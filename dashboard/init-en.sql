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
  enabled INTEGER NOT NULL DEFAULT 1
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
INSERT OR IGNORE INTO characters (id, name, star, is_up) VALUES
  (1, 'Archive Zero', 4, 1), (2, 'Archive One', 4, 1), (3, 'Art Two', 4, 0), (4, 'Star Four', 4, 0),
  (10, 'Student Aoi', 3, 0), (11, 'Student Kaede', 3, 0), (12, 'Student Rin', 3, 0), (13, 'Student Mio', 3, 0),
  (20, 'Cadet A', 2, 0), (21, 'Cadet B', 2, 0), (22, 'Cadet C', 2, 0), (23, 'Cadet D', 2, 0),
  (30, 'Pupil A', 1, 0), (31, 'Pupil B', 1, 0), (32, 'Pupil C', 1, 0), (33, 'Pupil D', 1, 0);
INSERT OR IGNORE INTO pools (id, name, type, enabled, start_at, end_at, r4, r3, r2, up_rate, ups, note, created_at, updated_at) VALUES
  ('normal', 'Normal Recruit', 'normal', 1, 0, 4102444800000, 3000, 27000, 370000, 500000,
   '[{"name":"Archive Zero","star":4},{"name":"Student Aoi","star":3}]', 'Base rates', 0, 0),
  ('archive', 'Archive Recruit', 'archive', 1, 0, 4102444800000, 6000, 40000, 370000, 700000,
   '[{"name":"Archive Zero","star":4},{"name":"Archive One","star":4}]', 'Archive boost', 0, 0);
INSERT OR IGNORE INTO admins (id, username, password_hash, created_at) VALUES
  (1, 'admin', 'pbkdf2$100000$8019eab352008b086765e7b087f56723$182adce78f3f2c3b7555e75e3815000e7d6d78b1f4e27fc4e799644174cc6f25', 0);
