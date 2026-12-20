import { json, fail, mondayStart, addDays, settle, thisWeekAgg, TOP_N, isVoteOpen, isAdmin, COUNT_UNIT, safe } from '../_lib.js';

// GET /api/tracks —— 榜单；?all=1 返回所有已上架（不只 TOP20）
async function _get({ env, request }) {
  const all = !!(request && new URL(request.url).searchParams.get('all') === '1');
  const cur = await settle(env);
  const prev = addDays(cur, -7);
  const agg = await thisWeekAgg(env, cur);
  const tracks = (await env.DB.prepare("SELECT * FROM tracks WHERE status='approved'").all()).results || [];

  const rows = tracks.map(t => ({
    ...t,
    ...(agg[t.id] || { plays: 0, likes: 0, collects: 0, coins: 0, points: 0 }),
  }));
  // 排序并给本周排名（只有 points>0 才算名次）
  rows.sort((a, b) => b.points - a.points || String(a.created_at).localeCompare(String(b.created_at)));
  let rank = 0;
  rows.forEach((r) => { if (r.points > 0) r.week_rank = ++rank; else r.week_rank = null; });

  const list = all ? rows : rows.filter(r => r.week_rank !== null).slice(0, TOP_N);
  const items = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    const last = await env.DB.prepare('SELECT points, rank FROM weekly_stats WHERE track_id=? AND week_start=?').bind(r.id, prev).first();
    const lastPoints = last ? last.points : 0;
    const lastRank = last ? last.rank : null;
    const pct = lastPoints > 0 ? Math.round(((r.points - lastPoints) / lastPoints) * 100) : (r.points > 0 ? 100 : 0);
    const hist = await env.DB.prepare(
      'SELECT COUNT(*) c, MIN(rank) m FROM weekly_stats WHERE track_id=? AND rank IS NOT NULL AND rank<=?'
    ).bind(r.id, TOP_N).first();
    const weeksOn = (hist && hist.c ? hist.c : 0) + 1;
    const bestRank = hist && hist.m ? Math.min(hist.m, r.week_rank || Infinity) : r.week_rank;
    let change;
    if (r.points === 0) change = 'none';
    else if (lastRank === null) change = 'new';
    else if (r.week_rank < lastRank) change = 'up';
    else if (r.week_rank > lastRank) change = 'down';
    else change = 'same';
    items.push({
      id: r.id, title: r.title, title_ja: r.title_ja, artist: r.artist, vocalist: r.vocalist,
      url: r.url, descr: r.descr,
      created_at: r.created_at,
      plays: (r.plays || 0) * COUNT_UNIT, likes: (r.likes || 0) * COUNT_UNIT,
      collects: (r.collects || 0) * COUNT_UNIT, coins: (r.coins || 0) * COUNT_UNIT,
      points: r.points, rank: r.week_rank, ord: all ? i + 1 : r.week_rank,
      last_rank: lastRank, change, week_change_pct: pct,
      weeks_on: weeksOn, best_rank: bestRank,
    });
  }
  const vote_open = await isVoteOpen(env);
  return json({ ok: true, vote_open, all, week_start: cur, total: all ? rows.length : rows.filter(r => r.points > 0).length, items });
}

// POST /api/tracks —— 玩家投稿
async function _post({ env, request }) {
  let body;
  try { body = await request.json(); } catch { return fail('无效请求'); }
  const title = String(body.title || '').trim();
  const artist = String(body.artist || '').trim();
  const url = String(body.url || '').trim();
  const descr = String(body.descr || '').trim();
  const title_ja = String(body.title_ja || '').trim();
  const vocalist = String(body.vocalist || '').trim();
  const player_id = String(body.player_id || '').trim();
  if (!title || !artist || !url) return fail('曲目名、作者、链接不能为空');
  if (!/^https?:\/\//i.test(url)) return fail('链接需以 http(s):// 开头');
  if (title.length > 100 || title_ja.length > 100 || artist.length > 60 || vocalist.length > 60 || url.length > 500 || descr.length > 500) return fail('内容过长');
  if (!player_id || player_id.length > 64) return fail('缺少玩家标识');
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const isDev = await isAdmin(request, env);
  const status = isDev ? 'approved' : 'pending';
  await env.DB.prepare('INSERT INTO tracks(id,title,title_ja,artist,vocalist,url,descr,owner_id,created_at,status) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .bind(id, title, title_ja || null, artist, vocalist || null, url, descr || null, player_id, now, status).run();
  await env.DB.prepare('INSERT OR IGNORE INTO players(id,created_at) VALUES(?,?)').bind(player_id, now).run();
  return json({ ok: true, id, pending: !isDev, admin: isDev });
}

export const onRequestGet = safe(_get);
export const onRequestPost = safe(_post);
