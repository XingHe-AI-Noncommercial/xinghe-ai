import { json, isAdmin, isVoteOpen, mondayStart, addDays } from '../../_lib.js';

const SUM_SQL = `SELECT
  SUM(CASE WHEN kind='play' THEN 1 ELSE 0 END) plays,
  SUM(CASE WHEN kind='like' THEN 1 ELSE 0 END) likes,
  SUM(CASE WHEN kind='collect' THEN 1 ELSE 0 END) collects,
  SUM(CASE WHEN kind='coin' THEN 1 ELSE 0 END) coins,
  SUM(CASE WHEN kind='cheer' THEN 1 ELSE 0 END) cheer,
  SUM(CASE WHEN kind='stick' THEN 1 ELSE 0 END) stick,
  SUM(CASE WHEN kind='fire' THEN 1 ELSE 0 END) fire,
  COUNT(*) total FROM events`;

function todayStartIso() {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}
function norm(r) {
  return {
    plays: r?.plays || 0, likes: r?.likes || 0,
    collects: r?.collects || 0, coins: r?.coins || 0,
    cheer: r?.cheer || 0, stick: r?.stick || 0, fire: r?.fire || 0,
    total: r?.total || 0,
  };
}

// 管理员数据：总计 / 本周 / 今日 / 上周 / 曲目·玩家数 / 投票开关
export async function onRequestGet(context) {
  if (!(await isAdmin(context.request, context.env))) return json({ ok: false, error: '请先登录后台。' }, 401);
  const { DB } = context.env;
  if (!DB) return json({ ok: false, error: '数据库尚未连接。' }, 503);
  try {
    const cur = mondayStart(new Date().toISOString());
    const next = addDays(cur, 7);
    const prev = addDays(cur, -7);
    const day = todayStartIso();
    const [total, week, today, lastWeek, tracks, players] = await Promise.all([
      DB.prepare(SUM_SQL).first(),
      DB.prepare(SUM_SQL + ' WHERE created_at >= ? AND created_at < ?').bind(cur, next).first(),
      DB.prepare(SUM_SQL + ' WHERE created_at >= ?').bind(day).first(),
      DB.prepare(SUM_SQL + ' WHERE created_at >= ? AND created_at < ?').bind(prev, cur).first(),
      DB.prepare('SELECT COUNT(*) c FROM tracks').first(),
      DB.prepare('SELECT COUNT(*) c FROM players').first(),
    ]);
    return json({
      ok: true,
      vote_open: await isVoteOpen(context.env),
      total: norm(total),
      week: norm(week),
      today: norm(today),
      last_week: norm(lastWeek),
      tracks: tracks?.c || 0,
      players: players?.c || 0,
    });
  } catch (error) {
    return json({ ok: false, error: error?.message || '后台数据读取失败。' }, 500);
  }
}
