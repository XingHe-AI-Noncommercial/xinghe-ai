// 曲目投稿 · 音乐大厅 —— 共享工具与业务逻辑
// 分值：1播放=100000 · 1点赞=35000 · 1收藏=20000 · 1投币=10000
// 总分 = 播放 + 点赞×2 + 收藏×3 + 投币×4（播放/点赞/收藏/投币为换算后的实际值）

export const UNIT = { play: 100000, like: 35000, collect: 20000, coin: 10000 };
export const WEIGHT = { play: 1, like: 2, collect: 3, coin: 4 };
export const DAILY = { play: 10, like: 5, collect: 3, coin: 1 };
export const TOP_N = 20;

export function json(data, status = 200) {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  return new Response(JSON.stringify(data), { status, headers });
}
export function fail(message, status = 400) {
  return json({ ok: false, error: message }, status);
}

export function pointsOf(p, l, c, coin) {
  return p * UNIT.play * WEIGHT.play
    + l * UNIT.like * WEIGHT.like
    + c * UNIT.collect * WEIGHT.collect
    + coin * UNIT.coin * WEIGHT.coin;
}

// ---- 周计算（周一 00:00 UTC 为一周起点） ----
export function mondayStart(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const day = d.getUTCDay();               // 0=周日..6=周六
  const diff = day === 0 ? -6 : 1 - day;   // 到本周一的天数
  d.setUTCDate(d.getUTCDate() + diff);
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}
export function addDays(iso, days) {
  const d = new Date(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString();
}
export function todayStartIso() {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

// ---- 历史周结算：把当前周之前、尚未结算的周写入 weekly_stats ----
export async function settle(env) {
  const cur = mondayStart(new Date().toISOString());
  const rows = await env.DB.prepare('SELECT created_at FROM events WHERE created_at < ?').bind(cur).all();
  const weeks = new Set();
  for (const r of rows.results || []) {
    const w = mondayStart(r.created_at);
    if (w && w < cur) weeks.add(w);
  }
  for (const w of weeks) {
    const end = addDays(w, 7);
    const agg = await env.DB.prepare(
      `SELECT track_id,
         SUM(CASE WHEN kind='play' THEN 1 ELSE 0 END) plays,
         SUM(CASE WHEN kind='like' THEN 1 ELSE 0 END) likes,
         SUM(CASE WHEN kind='collect' THEN 1 ELSE 0 END) collects,
         SUM(CASE WHEN kind='coin' THEN 1 ELSE 0 END) coins
       FROM events
       WHERE created_at >= ? AND created_at < ?
       GROUP BY track_id`
    ).bind(w, end).all();
    let arr = (agg.results || []).map(r => ({
      track_id: r.track_id,
      plays: r.plays || 0, likes: r.likes || 0,
      collects: r.collects || 0, coins: r.coins || 0,
      points: pointsOf(r.plays || 0, r.likes || 0, r.collects || 0, r.coins || 0),
    }));
    arr.sort((a, b) => b.points - a.points);
    for (let i = 0; i < arr.length; i++) {
      const rank = arr[i].points > 0 ? i + 1 : null;
      await env.DB.prepare(
        `INSERT INTO weekly_stats(track_id,week_start,plays,likes,collects,coins,points,rank)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(track_id,week_start) DO UPDATE SET
           plays=excluded.plays, likes=excluded.likes, collects=excluded.collects,
           coins=excluded.coins, points=excluded.points, rank=excluded.rank`
      ).bind(arr[i].track_id, w, arr[i].plays, arr[i].likes, arr[i].collects, arr[i].coins, arr[i].points, rank).run();
    }
  }
  return cur;
}

// ---- 本周聚合（实时，来自 events） ----
export async function thisWeekAgg(env, weekStart) {
  const end = addDays(weekStart, 7);
  const agg = await env.DB.prepare(
    `SELECT track_id,
       SUM(CASE WHEN kind='play' THEN 1 ELSE 0 END) plays,
       SUM(CASE WHEN kind='like' THEN 1 ELSE 0 END) likes,
       SUM(CASE WHEN kind='collect' THEN 1 ELSE 0 END) collects,
       SUM(CASE WHEN kind='coin' THEN 1 ELSE 0 END) coins
     FROM events
     WHERE created_at >= ? AND created_at < ?
     GROUP BY track_id`
  ).bind(weekStart, end).all();
  const map = {};
  for (const r of agg.results || []) {
    map[r.track_id] = {
      plays: r.plays || 0, likes: r.likes || 0,
      collects: r.collects || 0, coins: r.coins || 0,
      points: pointsOf(r.plays || 0, r.likes || 0, r.collects || 0, r.coins || 0),
    };
  }
  return map;
}
