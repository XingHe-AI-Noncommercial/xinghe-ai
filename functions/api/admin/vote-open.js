import { json, readBody, isAdmin, setSetting } from '../../_lib.js';

// 开启 / 关闭投票（点赞 · 收藏 · 投币）
export async function onRequestPost(context) {
  if (!(await isAdmin(context.request, context.env))) return json({ ok: false, error: '请先登录后台。' }, 401);
  const { DB } = context.env;
  if (!DB) return json({ ok: false, error: '数据库尚未连接。' }, 503);
  const body = await readBody(context.request);
  if (typeof body?.voteOpen !== 'boolean') return json({ ok: false, error: '参数不正确。' }, 400);
  await setSetting(context.env, 'vote_open', body.voteOpen ? '1' : '0');
  return json({
    ok: true,
    vote_open: body.voteOpen,
    message: body.voteOpen ? '投票已开启：玩家可点赞 · 收藏 · 投币。' : '投票已关闭：玩家只能播放，不能投票。',
  });
}
