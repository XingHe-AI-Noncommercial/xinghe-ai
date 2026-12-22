
-- 0004 单首禁票：某一首歌因违规/刷票被禁止投票（含播放），0=正常 1=禁止
ALTER TABLE tracks ADD COLUMN vote_banned INTEGER NOT NULL DEFAULT 0;
