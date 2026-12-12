/* ============================================================
 * 招募系统 · 单文件 Worker（适用于 Cloudflare Dashboard 网页 Quick Edit）
 * 用法：Dashboard → Workers & Pages → 创建 Worker → 编辑代码，把本文件全部内容粘贴进去并部署。
 * 需在 Worker 设置中绑定一个 D1 数据库，变量名填 DB。
 * 建表 SQL 见同目录 init.sql（在 D1 控制台“执行查询”粘贴运行）。
 * ============================================================ */
function htmlPage(body) {
  return new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

/* ===== crypto.js ===== */
// Cloudflare Workers 兼容：只使用 Web Crypto API，不使用 Node.js 的 crypto 模块。

const enc = new TextEncoder();

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function randomHex(byteLen = 32) {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(byteLen)));
}

// 无模偏的 [0, max) 随机整数，用于概率判定
function randInt(max) {
  const limit = 0x100000000 - (0x100000000 % max);
  const buf = new Uint32Array(1);
  let v;
  do { crypto.getRandomValues(buf); v = buf[0]; } while (v >= limit);
  return v % max;
}

async function hashPassword(password, iterations = 100000, saltHex = null) {
  const salt = saltHex ? hexToBytes(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256
  );
  return `pbkdf2$${iterations}$${bytesToHex(salt)}$${bytesToHex(bits)}`;
}

async function verifyPassword(password, stored) {
  try {
    const [alg, iter, saltHex] = String(stored).split('$');
    if (alg !== 'pbkdf2' || !iter || !saltHex) return false;
    const computed = await hashPassword(password, Number(iter), saltHex);
    return computed === stored;
  } catch (_) { return false; }
}

function parseCookies(request) {
  const raw = request.headers.get('Cookie') || '';
  const out = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch (_) {}
  }
  return out;
}

function makeCookie(name, value, { secure = false, maxAge = 86400 * 30 } = {}) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${maxAge}`;
}

/* ===== gacha.js ===== */
const PITY_LIMIT = 100;

// 单抽：概率完全由服务端按卡池存储的 ppm 值计算，前端不参与任何计算。
function rollOne(pool, pity) {
  const next = pity + 1;
  if (next >= PITY_LIMIT) {
    // 第 100 抽必出「彩」，再按 up_rate 决定升为 4★ 还是 3★
    const star = randInt(PPM) < pool.up_rate ? 4 : 3;
    return { star, pity: 0, pityHit: true };
  }
  const r = randInt(PPM);
  const a = pool.r4, b = a + pool.r3, c = b + pool.r2;
  const star = r < a ? 4 : r < b ? 3 : r < c ? 2 : 1;
  return { star, pity: star >= 3 ? 0 : next, pityHit: false };
}

// 十连保底：至少 1 张 2★（蓝）。最差结果恰好为「九白一蓝」。
function applyTenPullGuarantee(results) {
  if (results.length !== 10) return results;
  if (results.every(r => r.star === 1)) {
    results[9] = { ...results[9], star: 2, guaranteed: true };
  }
  return results;
}

function roll(pool, count, pity, characters) {
  const byStar = {};
  for (const c of characters) {
    (byStar[c.star] ||= []).push(c);
  }
  const ups = Array.isArray(pool.ups) ? pool.ups.map(x => x.name) : [];
  const out = [];
  let curPity = pity;
  for (let i = 0; i < count; i++) {
    const one = rollOne(pool, curPity);
    curPity = one.pity;
    const poolChars = byStar[one.star] || byStar[1];
    const ch = poolChars[randInt(poolChars.length)];
    out.push({
      star: one.star,
      name: ch.name,
      isUp: one.star === 4 && ups.includes(ch.name) ? 1 : 0,
      pityHit: !!one.pityHit
    });
  }
  if (count === 10) applyTenPullGuarantee(out);
  return { results: out, pity: curPity };
}

// ppm → 前端展示字符串，前端只负责显示
function pct(ppm) { return (ppm / 10000).toFixed(3) + '%'; }
function ppmFromPct(value) {
  const m = String(value).trim().match(/^([\d.]+)\s*%$/);
  if (!m) throw new Error('概率格式应为 0.300% 这样的百分比');
  const ppm = Math.round(parseFloat(m[1]) * 10000);
  if (!Number.isFinite(ppm) || ppm < 0 || ppm > PPM) throw new Error('概率超出范围');
  return ppm;
}

/* ===== 内联页面 ===== */

const HTML_INDEX = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<title>招募 · 正式版（Cloudflare Workers + D1）</title>
<style>
:root{--blue:#1a73e8;--deep:#0d2b52;--gold:#ffd36e;--q4a:#ff5fa2;--q4b:#ffd36e;--q4c:#5ff0d6;--ink:#f7f5f0}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;min-height:100%}
body{font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif;color:#fff;padding-top:18px;padding-bottom:40px;
 background:repeating-linear-gradient(115deg,rgba(255,255,255,.025) 0 2px,transparent 2px 14px),
 linear-gradient(165deg,var(--deep) 0%,#12428c 55%,var(--blue) 100%);background-attachment:fixed;overflow-x:hidden}
body::before{content:"";position:fixed;inset:0;pointer-events:none;z-index:0;opacity:.5;animation:twinkle 5s ease-in-out infinite alternate;
 background-image:radial-gradient(1.5px 1.5px at 12% 18%,#fff 99%,transparent),radial-gradient(1.5px 1.5px at 78% 12%,#fff 99%,transparent),
 radial-gradient(1px 1px at 34% 62%,#cfe4ff 99%,transparent),radial-gradient(2px 2px at 88% 74%,#fff 99%,transparent),
 radial-gradient(1px 1px at 56% 34%,#fff 99%,transparent),radial-gradient(2px 2px at 66% 80%,#cfe4ff 99%,transparent)}
@keyframes twinkle{from{opacity:.25}to{opacity:.7}}
.wrap{position:relative;z-index:1;max-width:880px;margin:0 auto;padding:0 16px}
#top{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:12px 0 18px}
.stones{display:flex;align-items:center;gap:7px;font-weight:700;font-size:17px;text-shadow:0 1px 6px rgba(0,0,0,.4)}
.gem{width:18px;height:18px;background:linear-gradient(135deg,#7ff0e0,#1a9fd8);clip-path:polygon(50% 0,100% 38%,50% 100%,0 38%);box-shadow:0 0 10px #4fd8e8}
.top-r{display:flex;align-items:center;gap:8px;font-size:12px;opacity:.92}
.nick{background:rgba(0,0,0,.22);border-radius:999px;padding:6px 12px}
.mini{background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.3);color:#fff;border-radius:999px;padding:6px 12px;font-size:12px;cursor:pointer}
.mini:hover:not([disabled]){background:rgba(255,255,255,.24)}
.mini:active:not([disabled]){transform:scale(.95)}
.mini[disabled]{opacity:.45;cursor:not-allowed}
h1.title{font-size:32px;letter-spacing:8px;margin:6px 0 2px;font-weight:800}
.sub{font-size:12px;opacity:.72;margin:0 0 22px;letter-spacing:3px}
#home{display:block}
#poolList{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.pool-card{position:relative;border-radius:18px;padding:18px;min-height:230px;cursor:pointer;display:flex;flex-direction:column;
 background:linear-gradient(150deg,rgba(255,255,255,.16),rgba(255,255,255,.06));border:1.5px solid rgba(255,255,255,.35);
 box-shadow:0 8px 24px rgba(0,0,0,.22);transition:transform .2s ease,box-shadow .2s ease}
.pool-card.normal{border-color:rgba(140,195,255,.8);background:linear-gradient(150deg,rgba(26,115,232,.5),rgba(255,255,255,.07) 70%)}
.pool-card.archive{border-color:rgba(255,201,60,.9);background:linear-gradient(150deg,rgba(255,211,110,.16),rgba(255,255,255,.06) 70%);
 box-shadow:0 0 0 1px rgba(255,224,150,.6),0 8px 26px rgba(255,190,60,.25)}
.pool-card:hover{transform:translateY(-6px);box-shadow:0 18px 36px rgba(0,0,0,.38),0 0 24px rgba(130,195,255,.4)}
.pool-card.archive:hover{box-shadow:0 18px 36px rgba(0,0,0,.38),0 0 28px rgba(255,200,90,.55)}
.pool-card:active{transform:scale(.985)}
.pool-card.disabled{cursor:not-allowed;filter:grayscale(.85) brightness(.72);opacity:.68}
.pool-card.disabled:hover{transform:none;box-shadow:0 8px 24px rgba(0,0,0,.22)}
.corner{position:absolute;top:0;right:16px;background:linear-gradient(90deg,#ffd36e,#ff9d5c);color:#4a2a00;font-size:11px;font-weight:800;padding:3px 10px;border-radius:0 0 8px 8px;letter-spacing:1px}
.corner.dim{background:linear-gradient(90deg,#b9b9b9,#8f8f8f);color:#333}
.pool-name{font-size:20px;font-weight:800;letter-spacing:2px}
.pool-desc{font-size:11px;opacity:.78;margin-top:5px;line-height:1.6;min-height:34px}
.ups{display:flex;gap:10px;margin:10px 0 6px}
.up{width:54px;height:54px;border-radius:12px;position:relative;overflow:hidden;background:linear-gradient(150deg,rgba(180,205,240,.55),rgba(80,120,180,.35));
 border:1.5px solid rgba(255,255,255,.45);display:flex;align-items:flex-end;justify-content:center;padding-bottom:3px;font-size:8px;color:#fff;text-shadow:0 1px 3px #000;white-space:nowrap}
.up.s4{border-color:#ff8ec4;box-shadow:0 0 12px rgba(255,95,162,.65)}
.up.s3{border-color:#ffd36e;box-shadow:0 0 9px rgba(255,201,60,.55)}
.up .badge{position:absolute;top:2px;left:3px;font-size:8px;font-weight:800;background:rgba(0,0,0,.42);border-radius:4px;padding:1px 4px;color:#ffe9a8}
.remain{font-size:11px;opacity:.88;margin:2px 0 8px}
.remain b{color:#aef7ec;font-variant-numeric:tabular-nums;letter-spacing:.5px}
.rates{display:flex;gap:8px;flex-wrap:wrap;margin:4px 0 14px}
.rate{background:rgba(0,0,0,.28);border-radius:8px;padding:5px 9px;font-size:11px}
.rate b{color:#ffd97a}
.pool-card .btn{margin-top:auto}
.ready-tag{align-self:flex-start;background:rgba(0,0,0,.3);border:1px solid rgba(255,255,255,.25);border-radius:999px;padding:6px 14px;font-size:12px;font-weight:800;letter-spacing:2px;margin-top:14px}
.btn{display:block;width:100%;border:none;border-radius:12px;padding:13px;background:#fff;color:var(--blue);font-size:15px;font-weight:800;letter-spacing:2px;
 cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.2);transition:transform .15s,box-shadow .15s}
.btn:hover:not([disabled]){box-shadow:0 6px 20px rgba(255,255,255,.4)}
.btn:active:not([disabled]){transform:scale(.98)}
.btn[disabled]{opacity:.45;cursor:not-allowed;transform:none}
.btn.ghost{background:rgba(255,255,255,.12);color:#fff;border:1px solid rgba(255,255,255,.35);box-shadow:none}
.btn.gold{background:linear-gradient(90deg,#ffd36e,#ff9d5c);color:#4a2a00}
.foot-links{display:flex;gap:12px;justify-content:center;flex-wrap:wrap;margin-top:20px;font-size:11px;opacity:.8}
.foot-links span{border-bottom:1px dashed rgba(255,255,255,.5);padding-bottom:2px;cursor:pointer}
#gacha{display:none}
.g-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:14px}
.back,.pool-chip{background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.3);color:#fff;border-radius:999px;padding:7px 13px;font-size:12px;cursor:pointer}
.pool-chip{background:rgba(0,0,0,.28);font-size:13px;font-weight:700;padding:7px 14px}
.back:hover:not([disabled]),.pool-chip:hover:not([disabled]){background:rgba(255,255,255,.24)}
.back[disabled],.pool-chip[disabled]{opacity:.45;cursor:not-allowed}
.banner{height:190px;border-radius:18px;background:rgba(200,210,230,.12);border:1px solid rgba(255,255,255,.28);display:flex;flex-direction:column;
 align-items:center;justify-content:center;gap:10px;margin-bottom:16px;position:relative;overflow:hidden}
.banner.archive{border-color:rgba(255,201,60,.8);box-shadow:inset 0 0 0 1px rgba(255,224,150,.4)}
.banner .ph{width:82px;height:82px;border-radius:14px;background:rgba(255,255,255,.12);border:1px dashed rgba(255,255,255,.4);display:flex;align-items:center;justify-content:center;font-size:10px;opacity:.75}
.banner .bn{font-size:17px;letter-spacing:4px;font-weight:700}
.banner .bt{font-size:11px;opacity:.72}
.banner .bups{display:flex;gap:8px;margin-top:2px}
.banner .bups .up{width:42px;height:42px}
.info{background:rgba(0,0,0,.22);border-radius:12px;padding:11px 13px;font-size:11px;line-height:1.95;margin-bottom:16px;opacity:.94}
.info b{color:#ffd97a}
.btns{display:flex;gap:10px}
.btns .btn{flex:1}
.btn small{display:block;font-size:10px;font-weight:500;letter-spacing:0;opacity:.68;margin-top:3px}
.tip{font-size:11px;opacity:.6;text-align:center;margin-top:14px}
.modal{position:fixed;inset:0;z-index:60;background:rgba(4,12,30,.78);display:flex;align-items:center;justify-content:center;padding:20px}
.modal[hidden],#stage[hidden],.layer[hidden],#switch[hidden]{display:none}
.box{width:100%;max-width:360px;background:#f7f8fc;color:#172a4a;border-radius:18px;padding:20px;text-align:center;box-shadow:0 18px 50px rgba(0,0,0,.5)}
.box h3{margin:0 0 10px;font-size:17px;letter-spacing:2px}
.box p{font-size:13px;line-height:1.8;margin:0 0 18px;color:#42557a}
.box .row{display:flex;gap:10px}
.box .row button{flex:1;border:none;border-radius:10px;padding:11px;font-size:14px;font-weight:700;cursor:pointer}
.b-ok{background:var(--blue);color:#fff}.b-no{background:#e3e8f2;color:#42557a}
#stage{position:fixed;inset:0;z-index:70;background:rgba(3,9,24,.97);overflow:hidden}
.layer{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column}
#black{font-size:12px;letter-spacing:4px;opacity:.7;animation:fadein .4s}
@keyframes fadein{from{opacity:0}to{opacity:.7}}
#board{background:rgba(3,9,24,.9)}
.board-paper{width:min(90vw,600px);background:var(--ink);border:2px solid #d9bd7a;border-radius:6px;box-shadow:0 20px 60px rgba(0,0,0,.6),inset 0 0 40px rgba(180,150,90,.12);padding:14px 18px;color:#2b2b2b;position:relative}
.bp-label{font-size:11px;letter-spacing:3px;color:#8a7b5c}
#signSvg{width:100%;height:130px;touch-action:none;cursor:crosshair;border-bottom:1px dashed rgba(120,100,60,.35);display:block}
#signPath{fill:none;stroke:#1d2b52;stroke-width:3.4;stroke-linecap:round;stroke-linejoin:round}
.bp-foot{display:flex;justify-content:space-between;align-items:flex-end;margin-top:10px;font-size:11px;color:#6b5f49}
.seal{width:52px;height:52px;border:2px solid rgba(190,60,60,.65);color:rgba(190,60,60,.75);border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:9px;text-align:center;line-height:1.4;transform:rotate(-12deg)}
.bp-tip{font-size:11px;color:#cfe0ff;margin-top:14px;opacity:.85}
#grid-layer{padding:14px}
#grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;width:min(96vw,620px);perspective:800px}
.card{aspect-ratio:3/4.2;min-width:0;position:relative;transform-style:preserve-3d;animation:popin .45s backwards}
@keyframes popin{from{transform:translateY(60px) scale(.8);opacity:0}to{transform:none;opacity:1}}
.inner{position:absolute;inset:0;transform-style:preserve-3d;transition:transform .35s}
.card.flipped .inner{transform:rotateY(180deg)}
.face{position:absolute;inset:0;border-radius:9px;backface-visibility:hidden;-webkit-backface-visibility:hidden;overflow:hidden;display:flex;align-items:center;justify-content:center}
.back{background:linear-gradient(160deg,#e8edf5,#b9c6da);border:2px solid rgba(255,255,255,.85);box-shadow:0 0 16px rgba(235,242,255,.75),inset 0 0 18px rgba(255,255,255,.6)}
.back::after{content:"✦";font-size:22px;color:rgba(90,110,140,.7)}
.front{transform:rotateY(180deg);background:#f3f6fc;color:#1b2b48;flex-direction:column;border:2px solid #fff;gap:4px;padding:4px}
.front .art{flex:1;width:100%;background:rgba(170,185,210,.35);border-radius:5px;display:flex;align-items:center;justify-content:center;font-size:9px;color:#5a6b88;text-align:center;padding:2px}
.front .nm{font-size:9px;font-weight:800;line-height:1.2;text-align:center}
.front .st{font-size:8px;letter-spacing:-1px}
.q2 .back{background:linear-gradient(160deg,#124a9e,#4a9eff);border-color:#a9d0ff;box-shadow:0 0 16px rgba(74,158,255,.85);animation:breatheBlue 1.6s infinite alternate}
.q3 .back{background:linear-gradient(160deg,#4a2b8f,#a970ff);border-color:#d3b0ff;box-shadow:0 0 18px rgba(169,112,255,.9)}
.q3 .back::before{content:"";position:absolute;inset:-60%;background:conic-gradient(from 0deg,transparent 0 12%,rgba(255,255,255,.55) 15%,transparent 18% 40%,rgba(255,255,255,.4) 43%,transparent 46% 70%,rgba(255,255,255,.5) 73%,transparent 76%);animation:spin 3s linear infinite}
.q4 .back{border-color:#fff;background:linear-gradient(120deg,var(--q4a),var(--q4b),var(--q4c),var(--q4a));background-size:300% 300%;animation:rainbow 3s ease infinite,float 1.8s ease-in-out infinite alternate;box-shadow:0 0 26px rgba(255,120,190,.95)}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes breathe{to{box-shadow:0 0 26px rgba(169,112,255,1)}}
@keyframes breatheBlue{to{box-shadow:0 0 26px rgba(74,158,255,1)}}
@keyframes rainbow{0%{background-position:0 50%}50%{background-position:100% 50%}100%{background-position:0 50%}}
@keyframes float{to{transform:translateY(-6px)}}
@keyframes shake{0%,100%{transform:none}25%{transform:translateX(-4px)}50%{transform:translateX(4px)}75%{transform:translateX(-2px)}}
body.shake .wrap,body.shake #grid{animation:shake .3s}
#flash{position:absolute;inset:0;pointer-events:none;opacity:0;background:radial-gradient(ellipse at 50% 50%,rgba(255,255,255,.95) 0%,rgba(255,150,210,.55) 28%,transparent 65%),linear-gradient(90deg,transparent 42%,rgba(255,211,110,.5) 50%,transparent 58%);display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px}
#flash.on{animation:flashin 1.6s ease forwards}
@keyframes flashin{0%{opacity:0}12%{opacity:1}70%{opacity:1}100%{opacity:0}}
#flash .big{font-size:clamp(40px,12vw,86px);font-weight:900;background:linear-gradient(90deg,#ff5fa2,#ffd36e,#5ff0d6);-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 0 16px rgba(255,255,255,.8))}
#flash .cap{font-size:13px;letter-spacing:6px;color:#fff;text-shadow:0 0 12px #ff8ac4}
/* 彩卡专场演出（蔚蓝档案风格） */
#starShow{background:radial-gradient(ellipse at 50% 38%,rgba(255,255,255,.16),transparent 62%),linear-gradient(135deg,#3a1c71,#d76d77 42%,#ffaf7b 66%,#6a11cb);background-size:100% 100%;overflow:hidden;cursor:pointer}
#starShow::before{content:"";position:absolute;inset:-60%;background:conic-gradient(from 0deg,transparent 0 8%,rgba(255,255,255,.20) 10%,transparent 12% 25%,rgba(255,255,255,.14) 27%,transparent 29% 50%,rgba(255,255,255,.20) 52%,transparent 54% 75%,rgba(255,255,255,.14) 77%,transparent 79%);animation:spin 9s linear infinite}
.ss-inner{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;gap:16px;text-align:center;padding:20px;animation:ssIn .5s cubic-bezier(.2,.8,.2,1)}
@keyframes ssIn{from{opacity:0;transform:translateY(30px) scale(.86)}to{opacity:1;transform:none}}
.ss-label{font-size:12px;letter-spacing:8px;color:#fff;text-shadow:0 0 14px rgba(255,255,255,.95);padding-left:8px}
.ss-card{width:min(58vw,250px);aspect-ratio:3/4.2;border-radius:16px;background:linear-gradient(160deg,#fff,#ffe9f4);border:3px solid #fff;box-shadow:0 0 0 3px rgba(255,120,190,.7),0 0 40px rgba(255,200,220,.85);overflow:hidden;display:flex;flex-direction:column}
.ss-art{flex:1;display:flex;align-items:center;justify-content:center;background:linear-gradient(160deg,rgba(255,120,190,.22),rgba(110,80,255,.22));font-size:clamp(18px,5.5vw,34px);font-weight:900;color:#b23a72;text-shadow:0 2px 0 #fff;padding:12px;text-align:center;line-height:1.3}
.ss-foot{background:linear-gradient(90deg,#fff2f8,#ffe3ef);padding:10px 8px;display:flex;flex-direction:column;align-items:center;gap:3px}
.ss-foot .n{font-size:15px;font-weight:800;color:#7a2b54}
.ss-foot .s{font-size:13px;color:#d48a00;letter-spacing:-1px}
.ss-up{display:none;font-size:10px;font-weight:800;color:#fff;background:#ff5fa2;border-radius:999px;padding:2px 9px;margin-top:2px}
.ss-count{font-size:13px;letter-spacing:2px;color:#fff;text-shadow:0 0 12px #ff8ac4}
.ss-tip{font-size:11px;letter-spacing:2px;color:rgba(255,255,255,.8);margin-top:4px;animation:twinkle 1s infinite alternate}
#finish{background:rgba(3,9,24,.88);padding:20px}
.sum{width:min(92vw,520px);background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.25);border-radius:16px;padding:18px;text-align:center;font-size:12px;line-height:2}
.sum h3{margin:0 0 8px;font-size:18px;letter-spacing:3px}
.sum .row{display:flex;gap:8px;margin-top:14px}
#switch{position:fixed;inset:0;z-index:65;background:rgba(4,12,30,.8);display:flex;align-items:center;justify-content:center;padding:20px}
#toast{position:fixed;left:50%;top:60px;transform:translateX(-50%);z-index:95;background:rgba(10,30,70,.95);border:1px solid #7ff0e0;border-radius:999px;padding:9px 18px;font-size:13px;font-weight:700;color:#aef7ec;opacity:0;transition:opacity .25s;white-space:nowrap}
#toast.on{opacity:1}
#errbar{display:none;background:rgba(150,20,30,.9);color:#fff;font-size:12px;padding:8px 14px;text-align:center;position:fixed;left:0;right:0;top:0;z-index:99}
@media (max-width:680px){.wrap{padding:0 12px}h1.title{font-size:28px;letter-spacing:6px}#poolList{grid-template-columns:1fr;gap:12px}.pool-card{min-height:160px;padding:15px}.up{width:48px;height:48px}.nick{display:none}.btns{flex-direction:column}#grid{gap:5px;width:96vw}}
</style>
</head>
<body>
<div id="errbar"></div>
<div class="wrap">
  <div id="top">
    <div class="stones"><i class="gem"></i><span id="stoneNum">…</span></div>
    <div class="top-r"><span class="nick" id="nick">…</span><button class="mini" id="signBtn" onclick="signin()">每日签到 +24000</button></div>
  </div>

  <div id="home">
    <h1 class="title">招募</h1>
    <p class="sub">选择你的招募方式</p>
    <div id="poolList"><p style="opacity:.7;font-size:13px">正在获取当期卡池…</p></div>
    <div class="foot-links"><span onclick="toast('招募记录：请在管理端查看抽卡流水')">招募记录</span><span onclick="toast('概率详情由服务端下发')">概率详情</span><span id="sparkTxt">招募点数 0 / 200</span></div>
  </div>

  <div id="gacha">
    <div class="g-head">
      <button class="back" id="backBtn" onclick="goHome()">← 返回招募选择</button>
      <button class="pool-chip" id="chip" onclick="openSwitch()">卡池 ▾</button>
    </div>
    <div class="banner" id="banner">
      <div class="ph">立绘占位框</div>
      <div class="bn" id="bannerName">招募</div>
      <div class="bt" id="bannerTime">当期卡池</div>
      <div class="bups" id="bannerUps"></div>
    </div>
    <div class="info" id="infoBox"></div>
    <div class="btns">
      <button class="btn" id="b1" onclick="ask(1)">1回招募<small>120 stones</small></button>
      <button class="btn" id="b10" onclick="ask(10)">10回招募<small>1200 stones</small></button>
    </div>
    <p class="tip">十连保底：至少九白一蓝（必出 ≥1 张 2★）　·　概率与扣费均由服务端计算</p>
  </div>
</div>

<div class="modal" id="confirm" hidden>
  <div class="box">
    <h3>招募确认</h3>
    <p id="confirmTxt"></p>
    <div class="row"><button class="b-no" onclick="closeConfirm()">取消</button><button class="b-ok" onclick="doDraw()">确定</button></div>
  </div>
</div>

<div id="switch" hidden>
  <div class="box">
    <h3>切换卡池</h3>
    <p>仅显示当前开启中的卡池（最多 2 个）</p>
    <div id="switchList" style="display:flex;flex-direction:column;gap:8px;margin-bottom:14px"></div>
    <button class="b-no" style="width:100%;border:none;border-radius:10px;padding:10px;cursor:pointer" onclick="closeSwitch()">关闭</button>
  </div>
</div>

<div id="stage" hidden>
  <div class="layer" id="black" hidden>正在连接……</div>
  <div class="layer" id="board" hidden>
    <div class="board-paper">
      <div class="bp-label">招 募 记 录</div>
      <svg id="signSvg" viewBox="0 0 600 130" preserveAspectRatio="none"><path id="signPath" d=""></path></svg>
      <div class="bp-foot"><div id="signFoot" style="opacity:0">签署：<span id="signWho">玩家</span>　<span id="signDate"></span></div><div class="seal">学园都市<br>招募局</div></div>
    </div>
    <div class="bp-tip">按住白板拖动签字 · 签完自动进入招募　｜　<button class="mini" onclick="skipSign()">跳过签名</button></div>
  </div>
  <div class="layer" id="grid-layer" hidden><div id="grid"></div></div>
  <div id="flash"><div class="big" id="flashName">★4</div><div class="cap">新品登场</div></div>
  <div class="layer" id="starShow" hidden>
    <div class="ss-inner">
      <div class="ss-label">彩 卡 登 场</div>
      <div class="ss-card">
        <div class="ss-art" id="ssArt"></div>
        <div class="ss-foot"><div class="n" id="ssName"></div><div class="s" id="ssStars">★★★★</div><div class="ss-up" id="ssUp">UP</div></div>
      </div>
      <div class="ss-count" id="ssCount"></div>
      <div class="ss-tip">点击任意处继续 ▸</div>
    </div>
  </div>
  <div class="layer" id="finish" hidden>
    <div class="sum">
      <h3>招募结果</h3>
      <div id="sumTxt"></div>
      <div class="row"><button class="btn ghost" onclick="closeStage()">关闭</button><button class="btn" onclick="closeStage();ask(10)">再次招募</button></div>
    </div>
  </div>
</div>
<div id="toast"></div>

<script>
const $ = s => document.querySelector(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const STARS = {1:'★',2:'★★',3:'★★★',4:'★★★★'};
let pools = [], me = null, cur = null, busy = false, pending = 1, cdTimer = null;

function toast(t){ const e=$('#toast'); e.textContent=t; e.classList.add('on'); clearTimeout(e._t); e._t=setTimeout(()=>e.classList.remove('on'),1900); }
function showErr(msg){ const e=$('#errbar'); e.textContent='⚠ '+msg; e.style.display='block'; }
async function api(path, opts={}){
  const res = await fetch(path, Object.assign({headers:{'Content-Type':'application/json'}}, opts));
  const data = await res.json().catch(()=>({}));
  if(!res.ok) throw new Error(data.error || ('请求失败 '+res.status));
  return data;
}
function todayStr(){ const d=new Date(Date.now()+8*3600000); return d.toISOString().slice(0,10); }
function remainText(endAt){
  let ms=endAt-Date.now(); if(ms<=0) return '已结束';
  const d=Math.floor(ms/86400000); ms%=86400000;
  const h=Math.floor(ms/3600000); ms%=3600000;
  const m=Math.floor(ms/60000), s=Math.floor(ms%60000/1000);
  return \`剩余 \${d}天 \${String(h).padStart(2,'0')}:\${String(m).padStart(2,'0')}:\${String(s).padStart(2,'0')}\`;
}

function renderTop(){
  if(!me) return;
  $('#stoneNum').textContent = me.stones.toLocaleString();
  $('#nick').textContent = me.nickname;
  $('#sparkTxt').textContent = '招募点数 '+me.spark+' / 200'+(me.totalPulls>=200?'（可兑换·演示）':'');
  const done = me.signDate === todayStr();
  $('#signBtn').disabled = done;
  $('#signBtn').textContent = done ? '今日已签到' : '每日签到 +24000';
}
async function signin(){
  try{
    const d = await api('/api/auth/signin',{method:'POST',body:'{}'});
    me = d.profile; renderTop();
    toast(d.ok ? '+'+d.bonus+' stones' : d.message);
  }catch(e){ toast(e.message); }
}

function upsHtml(p){
  return (p.ups||[]).slice(0,2).map(u=>\`<div class="up s\${u.star}"><span class="badge">\${u.star}★UP</span>\${u.name}</div>\`).join('');
}
function activeCard(p){
  const archive = p.type==='archive';
  return \`<div class="pool-card \${archive?'archive':'normal'}" onclick="enter('\${p.id}')">
    \${archive?'<div class="corner">档案</div>':''}
    <div class="pool-name">\${p.name}</div>
    <div class="pool-desc">\${p.note}</div>
    <div class="ups">\${upsHtml(p)}</div>
    <div class="remain">⏳ <b data-end="\${p.endAt}">\${remainText(p.endAt)}</b></div>
    <div class="rates"><div class="rate">4★ <b>\${p.rates.r4}</b></div><div class="rate">3★ <b>\${p.rates.r3}</b></div></div>
    <button class="btn \${archive?'gold':''}" onclick="event.stopPropagation();enter('\${p.id}')">进入招募</button></div>\`;
}
function readyCard(type){
  const archive=type==='archive', name=archive?'档案招募':'普通招募';
  return \`<div class="pool-card \${archive?'archive':'normal'} disabled">
    \${archive?'<div class="corner dim">档案</div>':''}
    <div class="pool-name">\${name}</div><div class="pool-desc">当前无开启中的当期卡池，请稍后再来查看。</div>
    <div class="ups"></div><div class="remain">— 暂无当期卡池 —</div><div class="rates"></div>
    <div class="ready-tag">招募准备中</div><button class="btn" disabled>进入招募</button></div>\`;
}
function renderHome(){
  $('#poolList').innerHTML = ['normal','archive'].map(t=>{
    const p = pools.find(x=>x.type===t); return p ? activeCard(p) : readyCard(t);
  }).join('');
  startCountdown();
}
function startCountdown(){ clearInterval(cdTimer); cdTimer=setInterval(()=>{
  document.querySelectorAll('[data-end]').forEach(el=>el.textContent=remainText(Number(el.dataset.end)));
},1000); }

function enter(id){
  const p=pools.find(x=>x.id===id);
  if(!p){ toast('该卡池当前未开放'); return; }
  cur=p; $('#home').style.display='none'; $('#gacha').style.display='block'; renderGacha(); window.scrollTo(0,0);
}
function goHome(){
  if(busy){ toast('演出进行中，暂不可返回'); return; }
  $('#gacha').style.display='none'; $('#home').style.display='block'; renderHome(); window.scrollTo(0,0);
}
function renderGacha(){
  if(!cur||!me) return;
  $('#chip').textContent = cur.name+' ▾';
  $('#bannerName').textContent = cur.name;
  $('#bannerTime').textContent = '当期卡池 · '+remainText(cur.endAt);
  $('#banner').classList.toggle('archive', cur.type==='archive');
  $('#bannerUps').innerHTML = upsHtml(cur);
  const pit = me.pity[cur.id] || 0;
  $('#infoBox').innerHTML =
    \`4★ <b>\${cur.rates.r4}</b>　3★ <b>\${cur.rates.r3}</b>　2★ <b>\${cur.rates.r2}</b>　1★ <b>\${cur.rates.r1}</b><br>\`+
    \`第 100 抽必出彩，其中 \${cur.upRate} 升为 4★　｜　200 抽天井　｜　十连保底：至少九白一蓝<br>\`+
    \`本池距彩保底：<b>\${100-pit}</b> 抽　｜　单抽 120 / 十连 1200 stones\`;
}
function openSwitch(){
  if(busy){ toast('演出进行中，暂不可切换'); return; }
  $('#switchList').innerHTML = pools.slice(0,2).map(p=>
    \`<button class="\${p.id===cur.id?'b-ok':'b-no'}" style="border:none;border-radius:10px;padding:11px;cursor:pointer;font-size:13px" onclick="pick('\${p.id}')">\${p.name}　4★ \${p.rates.r4} / 3★ \${p.rates.r3}</button>\`
  ).join('') || '<p style="font-size:12px">暂无可切换的当期卡池</p>';
  $('#switch').hidden=false;
}
function pick(id){ cur=pools.find(p=>p.id===id)||cur; closeSwitch(); renderGacha(); toast('已切换至 '+cur.name+'（pity 独立继承）'); }
function closeSwitch(){ $('#switch').hidden=true; }
function ask(n){
  if(busy) return;
  const cost = n===10?1200:120;
  if(me.stones < cost){ toast('stones 不足，请先签到'); return; }
  pending=n; $('#confirmTxt').textContent=\`将消耗 \${cost} stones 进行 \${n} 回招募，是否继续？\`; $('#confirm').hidden=false;
}
function closeConfirm(){ $('#confirm').hidden=true; }
function setBusy(v){
  busy=v; $('#b1').disabled=v; $('#b10').disabled=v; $('#chip').disabled=v; $('#backBtn').disabled=v;
}
async function doDraw(){
  closeConfirm();
  if(busy) return;
  setBusy(true);
  try{
    const d = await api('/api/gacha/draw',{method:'POST',body:JSON.stringify({poolId:cur.id,count:pending})});
    me = d.profile; renderTop();
    $('#signWho').textContent = me.nickname;
    await play(d.results, d.cost, d);
  }catch(e){ toast(e.message); }
  finally{ setBusy(false); renderGacha(); }
}

function show(id){ $('#'+id).hidden=false; }
function hide(id){ $('#'+id).hidden=true; }
async function play(result, cost, d){
  $('#stage').hidden=false;
  show('black'); await sleep(400); hide('black');
  await signPhase(); await backPhase(result); await flipPhase(result);
  $('#flash').classList.remove('on');
  $('#sumTxt').innerHTML =
    \`本次获得 \${result.length} 张卡　\`+[1,2,3,4].map(s=>\`\${s}★×\${result.filter(r=>r.star===s).length}\`).join('　')+
    \`<br>卡池：\${d.poolName}　｜　消耗 \${cost} stones　｜　余额 \${d.stones.toLocaleString()}\`+
    \`<br>本池距彩保底：\${100-(d.pity||0)} 抽\`+
    (me.spark===0 && me.totalPulls>0 ? '<br><b style="color:#ffd97a">招募点数已满，可兑换（演示）</b>':'');
  show('finish');
}
function closeStage(){ $('#stage').hidden=true; hide('finish'); hide('grid-layer'); hide('starShow'); $('#grid').innerHTML=''; $('#flash').classList.remove('on'); window._skipStar=null; }
let starResolve=null, starQueue=[], starIdx=0;
function skipStar(){ if(window._skipStar) window._skipStar(); else if(starResolve) starResolve(); }
function showStarCard(r, idx, total){
  return new Promise(resolve=>{
    starResolve=resolve;
    $('#ssArt').textContent = r.name;
    $('#ssName').textContent = r.name;
    $('#ssStars').textContent = STARS[r.star] + (r.isUp?' UP':'');
    $('#ssUp').style.display = r.isUp?'block':'none';
    $('#ssCount').textContent = \`彩卡 \${idx} / \${total}\`;
    show('starShow');
    const inner=$('#starShow .ss-inner'); inner.style.animation='none'; void inner.offsetWidth; inner.style.animation='';
    const done=()=>{ if(window._starDone)return; window._starDone=true; hide('starShow'); starResolve=null; window._skipStar=null; resolve(); };
    window._skipStar=done;
    el.onclick=done;
    window._starDone=false;
  });
}
let signResolve=null;
function skipSign(){ if(window._skipFinish) window._skipFinish(); else if(signResolve) signResolve(); }
function signPhase(){
  return new Promise(resolve=>{
    signResolve=resolve;
    const svg=$('#signSvg'), path=$('#signPath');
    let pts=[], drawing=false, done=false;
    path.setAttribute('d',''); $('#signFoot').style.opacity=0; $('#signDate').textContent=todayStr(); show('board');
    const pos=e=>{const r=svg.getBoundingClientRect();return [(e.clientX-r.left)/r.width*600,(e.clientY-r.top)/r.height*130];};
    const draw=()=>path.setAttribute('d',pts.length?'M '+pts.map(p=>p.join(' ')).join(' L '):'');
    function finish(){ if(done)return; done=true; $('#signFoot').style.transition='opacity .3s'; $('#signFoot').style.opacity=1;
      setTimeout(()=>{hide('board');signResolve=null;resolve();},600); }
    svg.onpointerdown=e=>{drawing=true;pts=[pos(e)];draw();try{svg.setPointerCapture(e.pointerId)}catch(_){}};
    svg.onpointermove=e=>{if(!drawing)return;pts.push(pos(e));draw();};
    svg.onpointerup=()=>{if(!drawing)return;drawing=false;if(pts.length>3)finish();};
    svg.onpointercancel=()=>{drawing=false;};
    window._skipFinish=finish;
  });
}
async function backPhase(result){
  const g=$('#grid'); g.innerHTML='';
  result.forEach((r,i)=>{
    const d=document.createElement('div'); d.className='card q'+r.star; d.style.animationDelay=(i*0.07)+'s';
    d.innerHTML=\`<div class="inner"><div class="face back"></div><div class="face front"><div class="art">立绘占位<br>\${r.name}</div><div class="nm">\${r.name}</div><div class="st" style="color:\${['','#8a97ad','#4a9eff','#a970ff','#ff5fa2'][r.star]}">\${STARS[r.star]}\${r.isUp?' UP':''}</div></div></div>\`;
    g.appendChild(d);
  });
  show('grid-layer');
  if(result.some(r=>r.star===4)){ $('#flash').classList.add('on'); await sleep(300); $('#flash').classList.remove('on'); }
  await sleep(900);
}
async function flipPhase(result){
  const cards=[...document.querySelectorAll('#grid .card')];
  // 按抽卡顺序逐张揭晓（第 1 张 → 第 10 张），不再按稀有度从低到高排序
  const order=result.map((r,i)=>i);
  const goldCards=result.map((r,i)=>({r,i})).filter(x=>x.r.star===4);
  let starNo=0;
  for(const i of order){
    const card=cards[i], r=result[i]; card.classList.add('flipped');
    if(r.star===3){ document.body.classList.add('shake'); setTimeout(()=>document.body.classList.remove('shake'),300); }
    if(r.star===4){
      $('#flashName').textContent='★4'; $('#flash').classList.add('on'); await sleep(1150); $('#flash').classList.remove('on');
      starNo++;
      await showStarCard(r, starNo, goldCards.length); // 彩卡专场：展示这张卡是什么
    } else await sleep(480);
  }
  await sleep(300);
}

(async function init(){
  try{
    const [profile, data] = await Promise.all([api('/api/me'), api('/api/public/pools')]);
    me=profile; pools=data.pools; renderTop(); renderHome();
    if(me.signDate!==todayStr()) setTimeout(()=>toast('每日签到已就绪，点右上角领取 24000 stones'),500);
  }catch(e){ showErr('初始化失败：'+e.message); }
})();
</script>
</body>
</html>
`;


const HTML_ADMIN = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>招募管理端 · Cloudflare Workers + D1</title>
<style>
*{box-sizing:border-box}
body{margin:0;font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:#f2f5fb;color:#1b2b48;font-size:14px}
header{background:#0d2b52;color:#fff;padding:14px 20px;display:flex;justify-content:space-between;align-items:center}
header b{letter-spacing:2px}
main{max-width:1080px;margin:22px auto;padding:0 16px}
.card{background:#fff;border-radius:12px;padding:18px;margin-bottom:16px;box-shadow:0 4px 18px rgba(20,40,80,.08)}
h2{font-size:16px;margin:0 0 14px}
label{display:block;font-size:12px;color:#5b6b88;margin-bottom:4px}
input,select,textarea{width:100%;border:1px solid #ccd6e8;border-radius:8px;padding:8px 10px;font-size:13px;background:#fff;color:#1b2b48}
textarea{min-height:56px;resize:vertical}
.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.grid.g2{grid-template-columns:repeat(2,minmax(0,1fr))}
.grid.g3{grid-template-columns:repeat(3,minmax(0,1fr))}
button{border:none;border-radius:8px;padding:9px 14px;cursor:pointer;font-size:13px;font-weight:700}
.primary{background:#1a73e8;color:#fff}.danger{background:#e95353;color:#fff}.ghost{background:#e8edf6;color:#42557a}
button:hover{filter:brightness(.95)}
.bar{display:flex;gap:10px;align-items:center;margin-top:12px;flex-wrap:wrap}
.err{background:#ffe8e8;color:#a02020;padding:10px;border-radius:8px;margin-bottom:12px;font-size:13px}
.ok{background:#e5f7ee;color:#1c7a45;padding:10px;border-radius:8px;margin-bottom:12px;font-size:13px}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #e6ebf4}
th{color:#5b6b88;font-weight:600}
#login{max-width:380px;margin:80px auto}
.pool-item{border:1px solid #e2e8f3;border-radius:10px;padding:14px;margin-bottom:14px;background:#fbfcff}
.pool-item.off{opacity:.6}
.tag{font-size:11px;background:#e8f0ff;color:#1a73e8;border-radius:999px;padding:2px 8px;margin-left:8px}
.tag.gold{background:#fff3d6;color:#9a6a00}
@media(max-width:700px){.grid,.grid.g3{grid-template-columns:repeat(2,minmax(0,1fr))}.grid.g2{grid-template-columns:1fr}}
</style>
</head>
<body>
<header><b>招募管理端</b><span id="who"></span></header>

<div id="login" class="card">
  <h2 id="authTitle">管理员登录</h2>
  <div id="loginErr" class="err" style="display:none"></div>
  <label>用户名</label><input id="lgUser" autocomplete="username">
  <label style="margin-top:10px">密码</label><input id="lgPass" type="password" autocomplete="current-password">
  <div id="regRow" style="display:none">
    <label style="margin-top:10px">确认密码</label><input id="lgPass2" type="password" autocomplete="new-password">
  </div>
  <div class="bar"><button class="primary" id="authBtn" onclick="submitAuth()">登录</button></div>
  <p id="authHint" style="font-size:12px;color:#8a97ad;margin-top:14px"></p>
</div>

<main id="main" style="display:none">
  <div id="msg"></div>

  <section class="card">
    <h2>卡池配置 <span style="font-size:12px;font-weight:400;color:#8a97ad">只有 enabled=1 且在时间窗内的池才会出现在玩家端</span></h2>
    <div id="pools"></div>
    <div class="bar">
      <button class="ghost" onclick="addPool()">＋ 新增卡池</button>
      <button class="ghost" onclick="loadPools()">刷新列表</button>
    </div>
  </section>

  <section class="card">
    <h2>最近抽卡流水</h2>
    <div class="bar"><button class="ghost" onclick="loadDraws()">刷新</button></div>
    <table><thead><tr><th>ID</th><th>玩家</th><th>卡池</th><th>星级</th><th>角色</th><th>UP</th><th>时间</th></tr></thead><tbody id="draws"></tbody></table>
  </section>

  <section class="card">
    <h2>修改管理员密码</h2>
    <div class="grid g3">
      <div><label>原密码</label><input id="oldPw" type="password"></div>
      <div><label>新密码（至少 8 位）</label><input id="newPw" type="password"></div>
      <div style="display:flex;align-items:flex-end"><button class="primary" onclick="changePw()">修改密码</button></div>
    </div>
  </section>

  <section class="card" style="border:1px solid #f3c5c5">
    <h2 style="color:#a02020">注销管理员账户</h2>
    <p style="font-size:12px;color:#8a6a6a;margin:0 0 10px">删除后本系统将回到"未注册"状态，需重新注册管理员才能再次进入后台。此操作不可撤销。</p>
    <div class="grid g2">
      <div><label>输入当前密码以确认</label><input id="delPass" type="password"></div>
      <div style="display:flex;align-items:flex-end"><button class="danger" onclick="deleteAccount()">永久注销账户</button></div>
    </div>
  </section>

  <div class="bar"><button class="danger" onclick="logout()">退出登录</button></div>
</main>

<script>
const $=s=>document.querySelector(s);
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function msg(text,ok=false){const e=$('#msg');e.innerHTML=\`<div class="\${ok?'ok':'err'}">\${esc(text)}</div>\`;setTimeout(()=>e.innerHTML='',3000);}
async function api(path,opts={}){
  const res=await fetch(path,Object.assign({headers:{'Content-Type':'application/json'}},opts));
  const d=await res.json().catch(()=>({}));
  if(!res.ok) throw new Error(d.error||('请求失败 '+res.status));
  return d;
}
function toLocalInput(ms){
  const d=new Date(ms+8*3600000);
  return d.toISOString().slice(0,16);
}
function fromLocalInput(v){ return new Date(v+':00+08:00').getTime(); }

let authMode='login'; // login | register
function setAuthMode(mode){
  authMode=mode;
  const reg=mode==='register';
  $('#authTitle').textContent=reg?'注册管理员':'管理员登录';
  $('#authBtn').textContent=reg?'注册并进入':'登录';
  $('#regRow').style.display=reg?'block':'none';
  $('#authHint').textContent=reg?'本系统仅允许一个管理员账户，首次使用请注册。':'';
}
async function submitAuth(){
  $('#loginErr').style.display='none';
  const username=$('#lgUser').value.trim(), password=$('#lgPass').value;
  if(authMode==='register'){
    if($('#lgPass2').value!==password){ return showAuthErr('两次输入的密码不一致'); }
    if(password.length<8){ return showAuthErr('密码至少 8 位'); }
    try{
      const d=await api('/api/admin/register',{method:'POST',body:JSON.stringify({username,password})});
      enterMain(d.username);
    }catch(e){ showAuthErr(e.message); }
  }else{
    try{
      const d=await api('/api/admin/login',{method:'POST',body:JSON.stringify({username,password})});
      enterMain(d.username);
    }catch(e){ showAuthErr(e.message); }
  }
}
function showAuthErr(m){ const e=$('#loginErr'); e.style.display='block'; e.textContent=m; }
function enterMain(name){ $('#who').textContent=name; $('#login').style.display='none'; $('#main').style.display='block'; Promise.all([loadPools(),loadDraws()]); }
async function deleteAccount(){
  const pw=$('#delPass').value;
  if(!pw) return msg('请输入当前密码');
  if(!confirm('确定要永久注销管理员账户吗？此操作不可撤销，注销后需重新注册。')) return;
  try{
    await api('/api/admin/account',{method:'DELETE',body:JSON.stringify({password:pw})});
    alert('管理员账户已注销，即将返回注册页');
    location.reload();
  }catch(e){ msg(e.message); }
}
async function logout(){ await api('/api/admin/logout',{method:'POST',body:'{}'}); location.reload(); }

async function loadPools(){
  const d=await api('/api/admin/pools');
  $('#pools').innerHTML=d.pools.map((p,i)=>{
    const typeTag=p.type==='archive'?'<span class="tag gold">档案</span>':'<span class="tag">普通</span>';
    return \`<div class="pool-item \${p.enabled?'':'off'}" id="pi\${i}">
      <h3 style="margin:0 0 12px;font-size:14px">\${esc(p.id)} \${typeTag}</h3>
      <div class="grid">
        <div><label>ID（唯一）</label><input id="f\${i}_id" value="\${esc(p.id)}"></div>
        <div><label>名称</label><input id="f\${i}_name" value="\${esc(p.name)}"></div>
        <div><label>类型</label><select id="f\${i}_type"><option value="normal" \${p.type==='normal'?'selected':''}>普通招募</option><option value="archive" \${p.type==='archive'?'selected':''}>档案招募</option></select></div>
        <div><label>启用</label><select id="f\${i}_enabled"><option value="1" \${p.enabled?'selected':''}>开启</option><option value="0" \${!p.enabled?'selected':''}>关闭</option></select></div>
      </div>
      <div class="grid g2" style="margin-top:10px">
        <div><label>开始时间（GMT+8）</label><input id="f\${i}_start" type="datetime-local" value="\${toLocalInput(p.startAt)}"></div>
        <div><label>结束时间（GMT+8）</label><input id="f\${i}_end" type="datetime-local" value="\${toLocalInput(p.endAt)}"></div>
      </div>
      <div class="grid" style="margin-top:10px">
        <div><label>4★ 概率</label><input id="f\${i}_r4" value="\${esc(p.r4)}"></div>
        <div><label>3★ 概率</label><input id="f\${i}_r3" value="\${esc(p.r3)}"></div>
        <div><label>2★ 概率</label><input id="f\${i}_r2" value="\${esc(p.r2)}"></div>
        <div><label>彩升4★</label><input id="f\${i}_upRate" value="\${esc(p.upRate)}"></div>
      </div>
      <div class="grid g2" style="margin-top:10px">
        <div><label>UP 角色（JSON 数组，最多2个）</label><input id="f\${i}_ups" value="\${esc(JSON.stringify(p.ups))}"></div>
        <div><label>说明</label><input id="f\${i}_note" value="\${esc(p.note)}"></div>
      </div>
      <div class="bar">
        <button class="primary" onclick="savePool(\${i})">保存</button>
        <button class="ghost" onclick="togglePool('\${esc(p.id)}')">\${p.enabled?'停用':'启用'}</button>
      </div>
    </div>\`;
  }).join('');
}
function collect(i){
  return {
    id:$('#f'+i+'_id').value.trim(), name:$('#f'+i+'_name').value.trim(), type:$('#f'+i+'_type').value,
    enabled:$('#f'+i+'_enabled').value==='1', startAt:fromLocalInput($('#f'+i+'_start').value),
    endAt:fromLocalInput($('#f'+i+'_end').value), r4:$('#f'+i+'_r4').value, r3:$('#f'+i+'_r3').value,
    r2:$('#f'+i+'_r2').value, upRate:$('#f'+i+'_upRate').value,
    ups:JSON.parse($('#f'+i+'_ups').value||'[]'), note:$('#f'+i+'_note').value
  };
}
async function savePool(i){
  try{ await api('/api/admin/pools',{method:'POST',body:JSON.stringify(collect(i))}); msg('保存成功',true); await loadPools(); }
  catch(e){ msg(e.message); }
}
async function togglePool(id){
  try{ await api('/api/admin/pools/'+encodeURIComponent(id)+'/toggle',{method:'POST',body:'{}'}); msg('状态已切换',true); await loadPools(); }
  catch(e){ msg(e.message); }
}
async function addPool(){
  const id=prompt('新卡池 ID（英文/数字/下划线）','event-2026');
  if(!id) return;
  const now=Date.now();
  try{
    await api('/api/admin/pools',{method:'POST',body:JSON.stringify({
      id,name:id,type:'normal',enabled:0,startAt:now,endAt:now+7*86400000,
      r4:'0.300%',r3:'2.700%',r2:'37.000%',upRate:'50%',ups:[],note:'新建卡池，请补全配置后启用'
    })});
    msg('已新增（默认关闭）',true); await loadPools();
  }catch(e){ msg(e.message); }
}
async function loadDraws(){
  const d=await api('/api/admin/draws?limit=100');
  $('#draws').innerHTML=d.draws.map(r=>\`<tr><td>\${r.id}</td><td>\${esc(r.nickname||r.uid.slice(0,8))}</td><td>\${esc(r.pool_id)}</td><td>\${r.star}★</td><td>\${esc(r.char_name)}</td><td>\${r.is_up?'UP':'-'}</td><td>\${new Date(r.created_at+8*3600000).toISOString().slice(0,19).replace('T',' ')}</td></tr>\`).join('')||'<tr><td colspan="7">暂无记录</td></tr>';
}
async function changePw(){
  try{
    await api('/api/admin/password',{method:'POST',body:JSON.stringify({oldPassword:$('#oldPw').value,newPassword:$('#newPw').value})});
    msg('密码已修改，请重新登录',true); setTimeout(()=>location.reload(),1200);
  }catch(e){ msg(e.message); }
}
(async function(){
  // 先看是否已登录
  try{ const me=await api('/api/admin/session'); enterMain(me.username||'已登录'); return; }catch(_){}
  // 未登录：根据是否已注册管理员，切换注册/登录表单
  try{
    const s=await api('/api/admin/status');
    setAuthMode(s.registered?'login':'register');
  }catch(_){ setAuthMode('login'); }
})();
</script>
</body>
</html>
`;


/* ===== 路由与接口 (index.js) ===== */
const PPM = 1000000;
const DEFAULT_STONES = 24000;
const SIGNIN_BONUS = 24000;
const DRAW_COST = { 1: 120, 10: 1200 };
const ADMIN_COOKIE = 'ba_admin_session';
const USER_COOKIE = 'ba_uid';
// 种子遗留的占位管理员 created_at=0，允许注册时覆盖；真正注册的 created_at>0
const SEED_ADMIN_CREATED_AT = 0;

function reply(data, status = 200, opts = {}) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (opts.setCookie) headers['Set-Cookie'] = opts.setCookie;
  return new Response(JSON.stringify(data), { status, headers });
}
function fail(msg, status = 400) { return reply({ error: msg }, status); }
function todayCN() { return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10); }
function isSecure(request) { return new URL(request.url).protocol === 'https:'; }
async function bodyOf(request) {
  try { return await request.json() || {}; } catch (_) { return {}; }
}
function safeJson(text, fallback) {
  try { return JSON.parse(text); } catch (_) { return fallback; }
}
function validUid(uid) { return /^[a-f0-9]{32}$/.test(uid || ''); }

/* ================= 玩家身份（匿名 cookie，正式业务可接登录） ================= */
async function ensureUser(request, env) {
  const cookies = parseCookies(request);
  let uid = cookies[USER_COOKIE];
  if (validUid(uid)) {
    const { results } = await env.DB.prepare('SELECT uid FROM users WHERE uid=?').bind(uid).all();
    if (results.length) return { uid, needCookie: false };
  }
  uid = randomHex(16);
  const now = Date.now();
  const stmts = [
    env.DB.prepare('INSERT OR IGNORE INTO users (uid,nickname,stones,total_pulls,sign_date,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
      .bind(uid, '演示玩家', DEFAULT_STONES, 0, '', now, now),
    env.DB.prepare('INSERT OR IGNORE INTO user_pity (uid,pool_type,pity,updated_at) VALUES (?,?,?,?)').bind(uid, 'normal', 0, now),
    env.DB.prepare('INSERT OR IGNORE INTO user_pity (uid,pool_type,pity,updated_at) VALUES (?,?,?,?)').bind(uid, 'archive', 0, now)
  ];
  await env.DB.batch(stmts);
  return { uid, needCookie: true };
}

async function getProfile(env, uid) {
  const { results } = await env.DB.prepare('SELECT uid,nickname,stones,total_pulls,sign_date FROM users WHERE uid=?').bind(uid).all();
  const u = results[0];
  if (!u) return null;
  const pityRows = await env.DB.prepare('SELECT pool_type,pity FROM user_pity WHERE uid=?').bind(uid).all();
  const pity = { normal: 0, archive: 0 };
  for (const r of pityRows.results) pity[r.pool_type] = r.pity;
  return {
    uid: u.uid, nickname: u.nickname, stones: u.stones,
    totalPulls: u.total_pulls, signDate: u.sign_date,
    pity, spark: u.total_pulls % 200
  };
}
function userCookie(uid, secure) { return makeCookie(USER_COOKIE, uid, { secure, maxAge: 86400 * 365 }); }

/* ================= 公开接口 ================= */
// GET /api/public/pools —— 只返回当期、enabled=1、时间窗内的池
async function publicPools(env) {
  const now = Date.now();
  const { results } = await env.DB.prepare(`
    SELECT * FROM pools
    WHERE enabled=1 AND start_at<=? AND end_at>?
    ORDER BY CASE type WHEN 'normal' THEN 0 ELSE 1 END, id
  `).bind(now, now).all();
  const pools = results.map(p => ({
    id: p.id,
    name: p.name,
    type: p.type,
    endAt: p.end_at,
    // 概率由服务端格式化后下发，前端只显示，不参与计算
    rates: {
      r4: pct(p.r4), r3: pct(p.r3), r2: pct(p.r2),
      r1: pct(Math.max(0, PPM - p.r4 - p.r3 - p.r2))
    },
    upRate: (p.up_rate / 10000).toFixed(0) + '%',
    ups: safeJson(p.ups, []),
    note: p.note
  }));
  return reply({ pools });
}

// POST /api/gacha/draw —— 概率计算、扣费、pity、流水全部在服务端完成
async function draw(request, env, uid) {
  const b = await bodyOf(request);
  const poolId = String(b.poolId || '');
  const count = Number(b.count);
  if (count !== 1 && count !== 10) return fail('count 只能是 1 或 10');

  const now = Date.now();
  const { results: pools } = await env.DB.prepare(`
    SELECT * FROM pools WHERE id=? AND enabled=1 AND start_at<=? AND end_at>?
  `).bind(poolId, now, now).all();
  if (!pools.length) return fail('卡池不存在或当前未开放', 404);
  const pool = pools[0];

  const cost = DRAW_COST[count];
  const { results: users } = await env.DB.prepare('SELECT stones FROM users WHERE uid=?').bind(uid).all();
  if (!users.length) return fail('玩家不存在', 404);
  if (users[0].stones < cost) return fail('石头不足，请先签到');

  const pityRow = await env.DB.prepare('SELECT pity FROM user_pity WHERE uid=? AND pool_type=?').bind(uid, pool.type).all();
  const pity = pityRow.results[0]?.pity || 0;

  const { results: characters } = await env.DB.prepare('SELECT name,star,is_up FROM characters WHERE enabled=1').all();
  if (!characters.length) return fail('角色库为空，请联系管理员', 500);

  const outcome = roll(pool, count, pity, characters);

  const stmts = [
    env.DB.prepare('UPDATE users SET stones=stones-?, total_pulls=total_pulls+?, updated_at=? WHERE uid=?')
      .bind(cost, count, now, uid),
    env.DB.prepare(`INSERT INTO user_pity (uid,pool_type,pity,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(uid,pool_type) DO UPDATE SET pity=excluded.pity, updated_at=excluded.updated_at`)
      .bind(uid, pool.type, outcome.pity, now)
  ];
  for (const r of outcome.results) {
    stmts.push(env.DB.prepare(`INSERT INTO draw_logs (uid,pool_id,star,char_name,is_up,created_at) VALUES (?,?,?,?,?,?)`)
      .bind(uid, poolId, r.star, r.name, r.isUp, now));
  }
  await env.DB.batch(stmts);

  const profile = await getProfile(env, uid);
  return reply({
    results: outcome.results, cost, poolName: pool.name,
    stones: profile.stones, pity: outcome.pity, profile
  });
}

/* ================= 管理端鉴权 ================= */
async function requireAdmin(request, env) {
  const token = parseCookies(request)[ADMIN_COOKIE];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const { results } = await env.DB.prepare(`
    SELECT a.id, a.username FROM admin_sessions s
    JOIN admins a ON a.id=s.admin_id
    WHERE s.token=? AND s.expires_at>?
  `).bind(token, Date.now()).all();
  return results[0] || null;
}
function adminCookie(token, secure, maxAge = 86400 * 7) {
  return makeCookie(ADMIN_COOKIE, token, { secure, maxAge });
}

// 是否存在“真实注册”的管理员（种子占位 created_at=0 不算已注册）
async function realAdminCount(env) {
  const { results } = await env.DB.prepare('SELECT COUNT(*) AS n FROM admins WHERE created_at > ?').bind(SEED_ADMIN_CREATED_AT).all();
  return results[0] ? Number(results[0].n) : 0;
}
async function adminStatus(env) {
  const n = await realAdminCount(env);
  return reply({ registered: n > 0 });
}
async function adminRegister(request, env) {
  const n = await realAdminCount(env);
  if (n > 0) return fail('已存在管理员，无法重复注册', 409);
  const b = await bodyOf(request);
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  if (!/^[A-Za-z0-9_\u4e00-\u9fa5]{3,20}$/.test(username)) return fail('用户名需 3-20 位字母/数字/下划线/中文');
  if (password.length < 8) return fail('密码至少 8 位');
  const hash = await hashPassword(password);
  const now = Date.now();
  // 覆盖种子占位记录（id=1，created_at=0）或新建
  const { results } = await env.DB.prepare('SELECT id FROM admins WHERE created_at <= ? ORDER BY id LIMIT 1').bind(SEED_ADMIN_CREATED_AT).all();
  let adminId;
  if (results.length) {
    adminId = results[0].id;
    await env.DB.prepare('UPDATE admins SET username=?, password_hash=?, created_at=? WHERE id=?')
      .bind(username, hash, now, adminId).run();
  } else {
    await env.DB.prepare('INSERT INTO admins (username,password_hash,created_at) VALUES (?,?,?)')
      .bind(username, hash, now).run();
    const got = await env.DB.prepare('SELECT id FROM admins WHERE username=? ORDER BY id DESC LIMIT 1').bind(username).all();
    adminId = got.results[0].id;
  }
  const token = randomHex(32);
  await env.DB.prepare('INSERT INTO admin_sessions (token,admin_id,expires_at) VALUES (?,?,?)')
    .bind(token, adminId, now + 86400 * 7 * 1000).run();
  return reply({ ok: true, username }, 200, { setCookie: adminCookie(token, isSecure(request)) });
}
async function adminDeleteSelf(request, env, admin) {
  const b = await bodyOf(request);
  const password = String(b.password || '');
  const { results } = await env.DB.prepare('SELECT password_hash FROM admins WHERE id=?').bind(admin.id).all();
  if (!results.length || !(await verifyPassword(password, results[0].password_hash))) return fail('密码错误，无法注销', 401);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM admin_sessions WHERE admin_id=?').bind(admin.id),
    env.DB.prepare('DELETE FROM admins WHERE id=?').bind(admin.id)
  ]);
  return reply({ ok: true }, 200, { setCookie: makeCookie(ADMIN_COOKIE, '', { maxAge: 0 }) });
}
async function adminLogin(request, env) {
  const b = await bodyOf(request);
  const username = String(b.username || '');
  const password = String(b.password || '');
  // created_at>0 才是真实注册的管理员，种子占位(created_at=0)不可登录
  const { results } = await env.DB.prepare('SELECT id,username,password_hash FROM admins WHERE username=? AND created_at>?')
    .bind(username, SEED_ADMIN_CREATED_AT).all();
  if (!results.length || !(await verifyPassword(password, results[0].password_hash))) {
    return fail('账号或密码错误', 401);
  }
  const token = randomHex(32);
  await env.DB.prepare('INSERT INTO admin_sessions (token,admin_id,expires_at) VALUES (?,?,?)')
    .bind(token, results[0].id, Date.now() + 86400 * 7 * 1000).run();
  return reply({ ok: true, username: results[0].username }, 200,
    { setCookie: adminCookie(token, isSecure(request)) });
}
async function adminLogout(request, env) {
  const token = parseCookies(request)[ADMIN_COOKIE];
  if (token) await env.DB.prepare('DELETE FROM admin_sessions WHERE token=?').bind(token).run();
  return reply({ ok: true }, 200, { setCookie: makeCookie(ADMIN_COOKIE, '', { maxAge: 0 }) });
}
async function changeAdminPassword(request, env, admin) {
  const b = await bodyOf(request);
  const { results } = await env.DB.prepare('SELECT password_hash FROM admins WHERE id=?').bind(admin.id).all();
  if (!(await verifyPassword(String(b.oldPassword || ''), results[0].password_hash))) return fail('原密码错误', 401);
  const next = String(b.newPassword || '');
  if (next.length < 8) return fail('新密码至少 8 位');
  const hash = await hashPassword(next);
  await env.DB.prepare('UPDATE admins SET password_hash=? WHERE id=?').bind(hash, admin.id).run();
  return reply({ ok: true });
}

async function adminPools(env) {
  const { results } = await env.DB.prepare('SELECT * FROM pools ORDER BY type, id').all();
  return reply({ pools: results.map(p => ({
    id: p.id, name: p.name, type: p.type, enabled: p.enabled,
    startAt: p.start_at, endAt: p.end_at,
    r4: pct(p.r4), r3: pct(p.r3), r2: pct(p.r2),
    upRate: (p.up_rate / 10000).toFixed(0) + '%',
    ups: safeJson(p.ups, []), note: p.note
  })) });
}
async function adminSavePool(request, env) {
  const b = await bodyOf(request);
  const id = String(b.id || '').trim();
  const name = String(b.name || '').trim();
  const type = String(b.type || '');
  if (!id || !name || !['normal', 'archive'].includes(type)) return fail('id/name/type 不合法');
  const startAt = Number(b.startAt), endAt = Number(b.endAt);
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) return fail('时间窗不合法');
  const r4 = ppmFromPct(b.r4), r3 = ppmFromPct(b.r3), r2 = ppmFromPct(b.r2);
  const upRate = ppmFromPct(b.upRate);
  if (r4 + r3 + r2 > PPM) return fail('概率总和不能超过 100%');
  const now = Date.now();
  await env.DB.prepare(`
    INSERT INTO pools (id,name,type,enabled,start_at,end_at,r4,r3,r2,up_rate,ups,note,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, type=excluded.type, enabled=excluded.enabled,
      start_at=excluded.start_at, end_at=excluded.end_at,
      r4=excluded.r4, r3=excluded.r3, r2=excluded.r2, up_rate=excluded.up_rate,
      ups=excluded.ups, note=excluded.note, updated_at=excluded.updated_at
  `).bind(
    id, name, type, b.enabled ? 1 : 0, startAt, endAt, r4, r3, r2, upRate,
    JSON.stringify(Array.isArray(b.ups) ? b.ups.slice(0, 2) : []),
    String(b.note || '').slice(0, 200), now, now
  ).run();
  return reply({ ok: true });
}
async function adminTogglePool(env, id) {
  const { results } = await env.DB.prepare('SELECT enabled FROM pools WHERE id=?').bind(id).all();
  if (!results.length) return fail('卡池不存在', 404);
  await env.DB.prepare('UPDATE pools SET enabled=?, updated_at=? WHERE id=?')
    .bind(results[0].enabled ? 0 : 1, Date.now(), id).run();
  return reply({ ok: true });
}
async function adminDraws(env, limit) {
  const { results } = await env.DB.prepare(`
    SELECT d.id, d.uid, d.pool_id, d.star, d.char_name, d.is_up, d.created_at, u.nickname
    FROM draw_logs d LEFT JOIN users u ON u.uid=d.uid
    ORDER BY d.id DESC LIMIT ?
  `).bind(Math.min(Math.max(Number(limit) || 50, 1), 200)).all();
  return reply({ draws: results });
}

/* ================= 路由 ================= */
async function route(request, env) {
  const { pathname, searchParams } = new URL(request.url);
  const method = request.method;

  if (pathname === '/api/public/pools' && method === 'GET') return publicPools(env);

  if (pathname.startsWith('/api/')) {
    const cookies = parseCookies(request);
    const { uid, needCookie } = await ensureUser(request, env);
    const secure = isSecure(request);
    const withCookie = data => reply(data, 200, { setCookie: needCookie ? userCookie(uid, secure) : undefined });

    if (pathname === '/api/me' && method === 'GET') return withCookie(await getProfile(env, uid));

    if (pathname === '/api/auth/signin' && method === 'POST') {
      const b = await bodyOf(request);
      if (b.nickname) {
        const nick = String(b.nickname).trim().slice(0, 20);
        if (nick) await env.DB.prepare('UPDATE users SET nickname=?, updated_at=? WHERE uid=?').bind(nick, Date.now(), uid).run();
      }
      const today = todayCN();
      const u = await getProfile(env, uid);
      if (u.signDate === today) return withCookie({ ok: false, message: '今日已签到', profile: u });
      await env.DB.prepare('UPDATE users SET stones=stones+?, sign_date=?, updated_at=? WHERE uid=? AND sign_date<>?')
        .bind(SIGNIN_BONUS, today, Date.now(), uid, today).run();
      return withCookie({ ok: true, bonus: SIGNIN_BONUS, profile: await getProfile(env, uid) });
    }

    if (pathname === '/api/gacha/draw' && method === 'POST') {
      const res = await draw(request, env, uid);
      if (needCookie) {
        const data = await res.json();
        return reply(data, res.status, { setCookie: userCookie(uid, secure) });
      }
      return res;
    }

    // 管理端接口（公开）
    if (pathname === '/api/admin/status' && method === 'GET') return adminStatus(env);
    if (pathname === '/api/admin/register' && method === 'POST') return adminRegister(request, env);
    if (pathname === '/api/admin/login' && method === 'POST') return adminLogin(request, env);
    if (pathname === '/api/admin/logout' && method === 'POST') return adminLogout(request, env);
    if (pathname === '/api/admin/session' && method === 'GET') {
      const admin = await requireAdmin(request, env);
      return admin ? reply({ ok: true, username: admin.username }) : fail('未登录', 401);
    }
    if (pathname.startsWith('/api/admin/')) {
      const admin = await requireAdmin(request, env);
      if (!admin) return fail('未登录或会话已过期', 401);
      if (pathname === '/api/admin/pools' && method === 'GET') return adminPools(env);
      if (pathname === '/api/admin/pools' && method === 'POST') return adminSavePool(request, env);
      const toggle = pathname.match(/^\/api\/admin\/pools\/([^/]+)\/toggle$/);
      if (toggle && method === 'POST') return adminTogglePool(env, toggle[1]);
      if (pathname === '/api/admin/draws' && method === 'GET') return adminDraws(env, searchParams.get('limit'));
      if (pathname === '/api/admin/password' && method === 'POST') return changeAdminPassword(request, env, admin);
      if (pathname === '/api/admin/account' && method === 'DELETE') return adminDeleteSelf(request, env, admin);
      return fail('接口不存在', 404);
    }
    return fail('接口不存在', 404);
  }

  if (pathname === '/' || pathname === '' || pathname === '/index.html') return htmlPage(HTML_INDEX);
  if (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin/index.html') return htmlPage(HTML_ADMIN);
  if (pathname === '/favicon.ico') return new Response(null, { status: 204 });
  return new Response('Not found', { status: 404 });
}

export default {
  async fetch(request, env) {
    try { return await route(request, env); }
    catch (err) {
      console.error('Worker error:', err);
      return fail('服务器内部错误：' + (err?.message || String(err)), 500);
    }
  }
};
