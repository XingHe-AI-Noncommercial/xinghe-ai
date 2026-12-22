
-- 0005 管理员手动调整分数（叠加到本周聚合分之上），旧库执行
ALTER TABLE tracks ADD COLUMN adjust_points INTEGER NOT NULL DEFAULT 0;
