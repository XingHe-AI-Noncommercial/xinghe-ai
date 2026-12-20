import { json, isAdmin } from '../../_lib.js';

// GET /api/admin/me —— 当前是否开发者（无需 DB，只查登录 Cookie）
export async function onRequestGet(context) {
  const admin = await isAdmin(context.request, context.env);
  return json({ ok: true, admin });
}
