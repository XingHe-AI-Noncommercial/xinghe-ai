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
  if (!id || !['approve', 'delete'].includes(action)) return fail('参数不正确');
  if (action === 'approve') {
    const r = await DB.prepare("UPDATE tracks SET status='approved' WHERE id=?").bind(id).run();
    if (!r.meta || r.meta.changes === 0) return fail('曲目不存在');
    return json({ ok: true, message: '已同意上架。' });
  }
  // delete：同时清理该曲目的互动流水
  await DB.prepare('DELETE FROM events WHERE track_id=?').bind(id).run();
  await DB.prepare('DELETE FROM tracks WHERE id=?').bind(id).run();
  return json({ ok: true, message: '已删除投稿。' });
}

export const onRequestGet = safe(_get);
export const onRequestPost = safe(_post);
