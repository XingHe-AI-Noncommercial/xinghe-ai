-- 玩家表：石头、签到、累计抽卡数均由服务端管理，前端不可篡改
CREATE TABLE IF NOT EXISTS users (
  uid TEXT PRIMARY KEY,
  nickname TEXT NOT NULL DEFAULT '演示玩家',
  stones INTEGER NOT NULL DEFAULT 24000,
  total_pulls INTEGER NOT NULL DEFAULT 0,
  sign_date TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 每个卡池类型独立 pity（普通 / 档案互不影响）
CREATE TABLE IF NOT EXISTS user_pity (
  uid TEXT NOT NULL,
  pool_type TEXT NOT NULL,
  pity INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (uid, pool_type)
);

-- 卡池表：概率以 ppm（百万分之一）存储，前端只拿到格式化后的百分比字符串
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

-- 角色库：虚构占位名，未使用任何版权素材
CREATE TABLE IF NOT EXISTS characters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  star INTEGER NOT NULL,
  is_up INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1
);

-- 抽卡流水：服务端留档，可供管理端审计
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

-- 管理端账号与会话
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

-- 种子角色
INSERT OR IGNORE INTO characters (id, name, star, is_up) VALUES
  (1, '档案·零', 4, 1), (2, '档案·壹', 4, 1), (3, '立绘·贰', 4, 0), (4, '星屑·肆', 4, 0),
  (10, '学生·葵', 3, 0), (11, '学生·枫', 3, 0), (12, '学生·凛', 3, 0), (13, '学生·澪', 3, 0),
  (20, '学员·A', 2, 0), (21, '学员·B', 2, 0), (22, '学员·C', 2, 0), (23, '学员·D', 2, 0),
  (30, '学员·甲', 1, 0), (31, '学员·乙', 1, 0), (32, '学员·丙', 1, 0), (33, '学员·丁', 1, 0);

-- 种子卡池：end_at 设为 2100 年，保证部署后立即有当期池；请到管理端改成真实时间窗。
-- r4/r3/r2/up_rate 单位为 ppm：3000=0.300%，27000=2.700%，370000=37.000%，500000=50%
INSERT OR IGNORE INTO pools (id, name, type, enabled, start_at, end_at, r4, r3, r2, up_rate, ups, note, created_at, updated_at) VALUES
  ('normal', '普通招募', 'normal', 1, 0, 4102444800000, 3000, 27000, 370000, 500000,
   '[{"name":"档案·零","star":4},{"name":"学生·葵","star":3}]', '基础概率 · 彩中 50% 升 4★', 0, 0),
  ('archive', '档案招募', 'archive', 1, 0, 4102444800000, 6000, 40000, 370000, 700000,
   '[{"name":"档案·零","star":4},{"name":"档案·壹","star":4}]', '档案加成 · 4★/3★ 概率提高', 0, 0);

-- 默认管理员 admin / Admin@123456（PBKDF2-SHA256, 100000 次迭代）。部署后请立即改密码。
INSERT OR IGNORE INTO admins (id, username, password_hash, created_at) VALUES
  (1, 'admin', 'pbkdf2$100000$8019eab352008b086765e7b087f56723$182adce78f3f2c3b7555e75e3815000e7d6d78b1f4e27fc4e799644174cc6f25', 0);
