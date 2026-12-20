// 域守卫：只允许白名单域名访问页面，/api/* 放行，其余域名返回自包含 404
// 白名单含 Pages 预览域名与 localhost，便于调试；正式域名按需修改 ALLOWED
const ALLOWED = ['xingheai.dpdns.org', 'www.xingheai.dpdns.org'];

const PAGE_404 = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0e0e12"><title>404 · 星</title>
<style>
body{min-height:100vh;margin:0;display:flex;align-items:center;justify-content:center;
background:radial-gradient(800px 400px at 50% 0%,rgba(141,141,255,.16),transparent 60%),#0e0e12;
color:#f1f1f5;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;text-align:center}
.card{padding:24px}h1{font-size:64px;margin:0;background:linear-gradient(135deg,#6d6dff,#a5a5ff);
-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent}
p{color:#9a9aa5;margin:10px 0 18px;font-size:14px;word-break:break-all}
a{color:#c9c9ff;text-decoration:none;font-size:14px}
</style></head><body><div class="card"><h1>404</h1>
<p>当前域名无此站点</p><a href="https://xingheai.dpdns.org/">→ 前往星河</a></div></body></html>`;

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);
  const host = url.hostname;
  const isApi = url.pathname.startsWith('/api/');
  const isDev = host === 'localhost' || host === '127.0.0.1' || host.endsWith('.pages.dev');
  if (isApi || isDev || ALLOWED.includes(host)) return context.next();
  return new Response(PAGE_404, {
    status: 404,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
    },
  });
}
