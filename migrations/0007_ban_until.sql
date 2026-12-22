
-- 0007 封禁支持期限：vote_ban_until 为空=永久，非空=到期自动解封
ALTER TABLE tracks ADD COLUMN vote_ban_until TEXT;
