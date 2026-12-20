import { json, fail, readBody, isAdmin, safe } from '../../_lib.js';

// GET /api/admin/tracks —— 全部曲目（含待审核/已拒绝），开发者可见
async function _get(context) {
  if (!(await isAdmin(context.request, context.env))) return json({ ok: false, error: '请先登录后台。' }, 401);
  const { DB } = context.env;
  if (!DB) return json({ ok: false, error: '数据库尚未连接。' }, 503);
  const rows = (await DB.prepare('SELECT id,title,title_ja,artist,vocalist,url,owner_id,created_at,status FROM tracks ORDER BY created_at DESC').all()).results || [];
  return json({ ok: true, tracks: rows });
}

// POST /api/admin/tracks —— { action:'approve'|'delete', id }
async function _post(context) {
  if (!(await isAdmin(context.request, context.env))) return json({ ok: false, error: '请先登录后台。' }, 401);
  const { DB } = context.env;
  if (!DB) return json({ ok: false, error: '数据库尚未连接。' }, 503);
  const body = await readBody(context.request);
  const action = body?.action;
  const id = String(body?.id || '');
  if (!['approve', 'delete', 'bulk'].includes(action)) return fail('参数不正确');
  if (action !== 'bulk' && !id) return fail('参数不正确');
  if (action === 'approve') {
    const r = await DB.prepare("UPDATE tracks SET status='approved' WHERE id=?").bind(id).run();
    if (!r.meta || r.meta.changes === 0) return fail('曲目不存在');
    return json({ ok: true, message: '已同意上架。' });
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
