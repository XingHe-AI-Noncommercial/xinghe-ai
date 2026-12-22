import { json, fail, TOP_N, isVoteOpen, isAdmin, COUNT_UNIT, boardRows, safe } from '../_lib.js';

// GET /api/tracks —— 榜单；?all=1 返回所有已上架（不只 TOP20）
async function _get({ env, request }) {
  const all = !!(request && new URL(request.url).searchParams.get('all') === '1');
  const { cur, rows } = await boardRows(env);
  const approved = rows.filter(r => r.status === 'approved' && !r.vote_banned);
  const list = all ? approved : approved.filter(r => r.week_rank !== null).slice(0, TOP_N);
  const items = list.map(function (r, i) {
    return {
      id: r.id, title: r.title, title_ja: r.title_ja, artist: r.artist, vocalist: r.vocalist,
      url: r.url, descr: r.descr, created_at: r.created_at,
      plays: (r.plays || 0) * COUNT_UNIT, likes: (r.likes || 0) * COUNT_UNIT,
      collects: (r.collects || 0) * COUNT_UNIT, coins: (r.coins || 0) * COUNT_UNIT, cheer: (r.cheer || 0) * COUNT_UNIT, stick: (r.stick || 0) * COUNT_UNIT, fire: (r.fire || 0) * COUNT_UNIT,
      points: r.points, rank: r.rank, ord: all ? i + 1 : r.ord, banned: !!(r.vote_banned),
      last_rank: r.last_rank, change: r.change, week_change_pct: r.week_change_pct,
      weeks_on: r.weeks_on, best_rank: r.best_rank,
    };
  });
  const vote_open = await isVoteOpen(env);
  return json({ ok: true, vote_open, all, week_start: cur, total: all ? approved.length : approved.filter(r => r.points > 0).length, items });
}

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
