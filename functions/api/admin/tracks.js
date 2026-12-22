import { json, fail, readBody, isAdmin, COUNT_UNIT, boardRows, isBannedNow, safe } from '../../_lib.js';

// GET /api/admin/tracks —— 全部曲目（含待审核/已拒绝），开发者可见
async function _get(context) {
  if (!(await isAdmin(context.request, context.env))) return json({ ok: false, error: '请先登录后台。' }, 401);
  const { rows } = await boardRows(context.env);
  const tracks = rows.map(r => ({
    id: r.id, title: r.title, title_ja: r.title_ja, artist: r.artist, vocalist: r.vocalist,
    url: r.url, status: r.status, created_at: r.created_at,
    plays: (r.plays || 0) * COUNT_UNIT, likes: (r.likes || 0) * COUNT_UNIT,
    collects: (r.collects || 0) * COUNT_UNIT, coins: (r.coins || 0) * COUNT_UNIT, cheer: (r.cheer || 0) * COUNT_UNIT, stick: (r.stick || 0) * COUNT_UNIT, fire: (r.fire || 0) * COUNT_UNIT,
    points: r.points, rank: r.rank, ord: r.ord, vote_banned: isBannedNow(r.vote_banned, r.vote_ban_until) ? 1 : 0, vote_ban_until: r.vote_ban_until, last_rank: r.last_rank,
    change: r.change, week_change_pct: r.week_change_pct, weeks_on: r.weeks_on, best_rank: r.best_rank,
  }));
  return json({ ok: true, tracks });
}

// POST /api/admin/tracks —— { action:'approve'|'delete', id }
async function _post(context) {
  if (!(await isAdmin(context.request, context.env))) return json({ ok: false, error: '请先登录后台。' }, 401);
  const { DB } = context.env;
  if (!DB) return json({ ok: false, error: '数据库尚未连接。' }, 503);
  const body = await readBody(context.request);
  const action = body?.action;
  const id = String(body?.id || '');
  if (!['approve', 'delete', 'bulk', 'ban', 'unban', 'adjust'].includes(action)) return fail('参数不正确');
  if (action !== 'bulk' && !id) return fail('参数不正确');
  if (action === 'approve') {
    const r = await DB.prepare("UPDATE tracks SET status='approved' WHERE id=?").bind(id).run();
    if (!r.meta || r.meta.changes === 0) return fail('曲目不存在');
    return json({ ok: true, message: '已同意上架。' });
  }
  if (action === 'ban' || action === 'unban') {
    const v = action === 'ban' ? 1 : 0;
    const r = await DB.prepare('UPDATE tracks SET vote_banned=? WHERE id=?').bind(v, id).run();
    if (!r.meta || r.meta.changes === 0) return fail('曲目不存在');
    return json({ ok: true, message: action === 'ban' ? '已禁止该曲目投票（含播放）。' : '已解除该曲目禁止。' });
  }
  if (action === 'adjust') {
    const wan = Math.round(Number(body.delta) || 0);   // 以万为单位
    if (!wan) return fail('调整分数（万）不正确');
    const delta = wan * 10000;
    const r = await DB.prepare('UPDATE tracks SET adjust_points = adjust_points + ? WHERE id=?').bind(delta, id).run();
    if (!r.meta || r.meta.changes === 0) return fail('曲目不存在');
    return json({ ok: true, message: (wan > 0 ? '已加 ' : '已减 ') + Math.abs(wan) + ' 万分。' });
  }
  if (action === 'bulk') {
    const items = Array.isArray(body.items) ? body.items : [];
    let added = 0;
    for (const it of items.slice(0, 200)) {
      const ti = String(it.title || '').trim();
      const ar = String(it.artist || '').trim();
      const ur = String(it.url || '').trim();
      if (!ti || !ar || !/^https?:\/\//i.test(ur)) continue;
      if (ti.length > 100 || String(it.title_ja || '').length > 100 || ar.length > 60 || String(it.vocalist || '').length > 60 || ur.length > 500) continue;
      await DB.prepare('INSERT INTO tracks(id,title,title_ja,artist,vocalist,url,descr,owner_id,created_at,status) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .bind(crypto.randomUUID(), ti, it.title_ja || null, ar, it.vocalist || null, ur, it.descr || null, 'admin', new Date().toISOString(), 'approved').run();
      added++;
    }
    return json({ ok: true, message: '批量导入 ' + added + ' 首（全部直接上架）。', added });
  }
  // delete：同时清理该曲目的互动流水
  await DB.prepare('DELETE FROM events WHERE track_id=?').bind(id).run();
  await DB.prepare('DELETE FROM tracks WHERE id=?').bind(id).run();
  return json({ ok: true, message: '已删除投稿。' });
}

export const onRequestGet = safe(_get);
export const onRequestPost = safe(_post);
