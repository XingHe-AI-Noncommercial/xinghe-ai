// 管理员登出：清 Cookie
export async function onRequestPost() {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'set-cookie': 'xh_admin=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
  });
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}
