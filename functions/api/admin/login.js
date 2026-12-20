import { json, readBody, makeAdminCookie } from '../../_lib.js';

// 管理员登录：校验 ADMIN_PASSWORD（Secret），成功后下发签名 Cookie
export async function onRequestPost(context) {
  const { ADMIN_PASSWORD } = context.env;
  if (!ADMIN_PASSWORD) {
    return json({ ok: false, error: '后台密码尚未配置。请在 Cloudflare Pages 项目 Settings → Secrets 添加 ADMIN_PASSWORD。' }, 503);
  }
  const body = await readBody(context.request);
  const supplied = String(body?.password || '');
  const expected = String(ADMIN_PASSWORD);
  // 常数时间比较，避免时序侧信道
  let diff = supplied.length ^ expected.length;
  const length = Math.max(supplied.length, expected.length);
  for (let i = 0; i < length; i++) diff |= (supplied.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
  if (diff !== 0) return json({ ok: false, error: '后台密码不正确。' }, 401);
  try {
    const cookie = await makeAdminCookie(context.env);
    return json({ ok: true }, 200, cookie);
  } catch (error) {
    return json({ ok: false, error: error?.message || '无法建立后台会话。' }, 500);
  }
}
