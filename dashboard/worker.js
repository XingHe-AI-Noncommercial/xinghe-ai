/* ============================================================
 * 招募系统 · 单文件 Worker（适用于 Cloudflare Dashboard 网页 Quick Edit）
 * 用法：Dashboard → Workers & Pages → 创建 Worker → 编辑代码，把本文件全部内容粘贴进去并部署。
 * 需在 Worker 设置中绑定一个 D1 数据库，变量名填 DB。
 * 本文件由 build_all.py 自动生成：合并 crypto.js + gacha.js + index.js 并内联两个 HTML 页面。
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
// pity = 连续未抽到 UP 的抽数（旧版是"连续未出3★"，现在只在抽到 UP 时清零）。
// 是否清零由 roll() 依据"最终抽到的角色是否为 UP"决定，因为星级命中 UP 要看 is_up / selectedUp。
function rollOne(pool, pity) {
  const next = pity + 1;
  if (next >= PITY_LIMIT) {
    // 第 100 抽硬保底：连续 100 抽没出 UP 时强制出「彩」，按 up_rate 升 4★ 或 3★。
    // 硬保底触发即清零，避免 pity 卡在 100 导致之后每抽都触发保底。
    const star = randInt(PPM) < pool.up_rate ? 4 : 3;
    return { star, pity: 0, pityHit: true };
  }
  const r = randInt(PPM);
  // r5 为 5★（限定）独立概率，排在最前；其后依次 4★/3★/2★，余下为 1★
  const r5 = Math.max(0, Number(pool.r5) || 0);
  const a = r5, b = a + pool.r4, c = b + pool.r3, d = c + pool.r2;
  const star = r < a ? 5 : r < b ? 4 : r < c ? 3 : r < d ? 2 : 1;
  // 普通出卡不在此清零：哪怕出 3★/4★/5★，只要不是 UP 就继续累计到下一次 UP。
  return { star, pity: next, pityHit: false };
}

// 十连保底：至少 1 张 2★（蓝）。最差结果恰好为「九白一蓝」。
function applyTenPullGuarantee(results) {
  if (results.length !== 10) return results;
  if (results.every(r => r.star === 1)) {
    results[9] = { ...results[9], star: 2, guaranteed: true };
  }
  return results;
}

// 按角色权重在同星级内加权随机：管理员可调整每张卡的权重来改变抽到它的概率。
// weight<=0 的角色不会被抽到；若整组权重都为 0，则退化为均匀随机兜底。
function pickWeighted(chars) {
  if (!chars.length) return { name: '未知', star: 1, is_up: 0 };
  let total = 0;
  for (const c of chars) total += Math.max(0, Math.round(Number(c.weight) || 0));
  if (total <= 0) return chars[randInt(chars.length)];
  let r = randInt(total);
  for (const c of chars) {
    r -= Math.max(0, Math.round(Number(c.weight) || 0));
    if (r < 0) return c;
  }
  return chars[chars.length - 1];
}

function roll(pool, count, pity, characters, selectedUp) {
  const byStar = {};
  const limited = [];
  for (const c of characters) {
    // 限定或直接设为 5★ 的角色只走 5★ 通道，不作为普通星级重复出现
    if (c.is_limited || Number(c.star) === 5) { limited.push(c); continue; }
    (byStar[c.star] ||= []).push(c);
  }
  const hasLimited = limited.length > 0;
  const ups = Array.isArray(pool.ups) ? pool.ups.map(x => x.name) : [];
  const sel = selectedUp ? String(selectedUp) : '';
  // 档案/周年庆池：玩家从两个 UP 中选一个，被选中的角色获得 up_rate 概率提升（定向 UP）
  const boost = Number(pool.up_rate) || 0;
  const out = [];
  let curPity = pity;
  for (let i = 0; i < count; i++) {
    const one = rollOne(pool, curPity);
    curPity = one.pity;
    let star = one.star;
    let ch;
    if (star === 5) {
      // 5★ 必为「限定」角色：从限定名单按权重抽；若无任何限定角色则降级为 4★
      if (hasLimited) {
        ch = pickWeighted(limited);
      } else {
        star = 4;
        ch = pickWeighted(byStar[4] || byStar[1]);
      }
    } else {
      const poolChars = byStar[star] || byStar[1];
      const selHit = sel && poolChars.some(c => c.name === sel);
      if (star === 4 && selHit && randInt(PPM) < boost) {
        // 定向 UP 命中：直接给玩家选中的那个 UP
        ch = poolChars.find(c => c.name === sel);
      } else {
        // 同星级内按管理员设置的权重抽取（权重影响所有玩家抽到各卡的概率）
        ch = pickWeighted(poolChars);
      }
    }
    const isUp = (star === 5 || (star === 4 && ups.includes(ch.name))) ? 1 : 0;
    // 关键改动：pity 只在「抽到 UP」时清零。出普通 3★/4★ 不再重置，数字因此稳定递减。
    // 100 抽硬保底（one.pityHit）已在 rollOne 清零，这里不重复处理；但硬保底若正好出 UP 也保持 0。
    if (isUp && !one.pityHit) curPity = 0;
    out.push({
      star,
      name: ch.name,
      isUp,
      isLimited: star === 5 ? 1 : 0,
      selectedUp: sel && ch.name === sel ? 1 : 0,
      pityHit: !!one.pityHit
    });
  }
  if (count === 10) applyTenPullGuarantee(out);
  return { results: out, pity: curPity };
}

/* ============ 签名预告光色 + 蓝转彩（BA 风格） ============
 * 签名阶段背景光色预示本轮结果：
 *   gold（彩光）= 本轮有 4★/5★；blue（蓝光）= 本轮无高星。
 * 蓝转彩：签名先给蓝光，签完字后仍有概率转成彩光并"翻盘"出高星。
 * 保底：累计抽数每跨过一个 100 的倍数，必触发一次蓝转彩（guaranteed）。
 * 说明：蓝转彩属于额外赠送，不改 roll 已算好的 pity（不重置、不计保底）。
 */
const BTGC_RATE = 80000;   // 普通情况下的蓝转彩概率 8%
const BTG5_RATE = 150000;  // 蓝转彩翻盘时直升 5★（限定）的概率 15%
const BTG_STEP = 100;      // 每 100 抽必出一次蓝转彩

// 从池内挑一张高星角色用于蓝转彩翻盘：优先 4★，其中偏向 UP；其余升 5★限定
function pickBlueToGoldChar(characters, pool) {
  const ups = Array.isArray(pool.ups) ? pool.ups.map(x => (typeof x === 'string' ? x : x && x.name)).filter(Boolean) : [];
  const c5 = characters.filter(c => Number(c.star) === 5 || c.is_limited);
  const c4 = characters.filter(c => Number(c.star) === 4 && !c.is_limited);
  if (c5.length && randInt(PPM) < BTG5_RATE) {
    return { ch: c5[randInt(c5.length)], star: 5 };
  }
  if (c4.length) {
    const upPick = c4.filter(c => ups.includes(c.name));
    const ch = upPick.length && randInt(PPM) < 700000
      ? upPick[randInt(upPick.length)]
      : c4[randInt(c4.length)];
    return { ch, star: 4 };
  }
  if (c5.length) return { ch: c5[randInt(c5.length)], star: 5 };
  return null;
}

// 把本轮最后一张低星卡升级为高星，作为蓝转彩的"翻盘"结果
function upgradeForBlueToGold(results, characters, pool) {
  const pick = pickBlueToGoldChar(characters, pool);
  if (!pick || !results.length) return false;
  const ups = Array.isArray(pool.ups) ? pool.ups.map(x => (typeof x === 'string' ? x : x && x.name)).filter(Boolean) : [];
  const r = results[results.length - 1];
  r.star = pick.star;
  r.name = pick.ch.name;
  r.isUp = (pick.star === 5 || ups.includes(pick.ch.name)) ? 1 : 0;
  r.isLimited = pick.star === 5 ? 1 : 0;
  r.selectedUp = 0;
  r.blueToGold = 1;
  return true;
}

// totalBefore：本次抽卡前的累计抽数；count：本次抽数
function decideReveal(results, characters, pool, totalBefore) {
  const count = results.length;
  const crossed = Math.floor((totalBefore + count) / BTG_STEP) > Math.floor(totalBefore / BTG_STEP);
  const hasHigh = results.some(r => r.star >= 4);
  let reveal, blueToGold = false;
  if (crossed) {
    // 每 100 抽硬保底：签名先蓝光，签完必转彩
    reveal = 'blue'; blueToGold = true;
    if (!hasHigh) upgradeForBlueToGold(results, characters, pool);
  } else if (hasHigh) {
    // 本轮确有高星：签名直接给彩光（诚实预告）
    reveal = 'gold';
  } else {
    // 本轮无高星：签名蓝光，但仍有概率"蓝转彩"翻盘
    reveal = 'blue';
    if (randInt(PPM) < BTGC_RATE) {
      blueToGold = true;
      upgradeForBlueToGold(results, characters, pool);
    }
  }
  return { reveal, blueToGold, guaranteed: crossed };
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

const HTML_INDEX = "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"UTF-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no\">\n<title>招募 · 正式版（Cloudflare Workers + D1）</title>\n<style>\n:root{--blue:#00a2e8;--blue-d:#0a86c8;--gold:#ffc400;--pink:#ff6b9d;--ink:#123a63;--ink2:#5b7a99;--line:#dce8f5;--paper:#fff}\n*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}\nhtml,body{margin:0;padding:0;min-height:100%}\nbody{font-family:\"PingFang SC\",\"Hiragino Sans GB\",\"Microsoft YaHei\",system-ui,-apple-system,sans-serif;color:#123a63;\n background:radial-gradient(circle at 10% 6%,rgba(255,255,255,.95),transparent 42%),\n  radial-gradient(circle at 90% 20%,rgba(178,224,255,.75),transparent 46%),\n  radial-gradient(circle at 50% 90%,rgba(255,214,232,.55),transparent 55%),\n  linear-gradient(160deg,#eaf6ff 0%,#fceff7 48%,#f6fbff 100%);\n background-attachment:fixed;overflow-x:hidden;min-height:100vh;padding-bottom:20px}\nbody::before{content:\"\";position:fixed;inset:0;pointer-events:none;z-index:0;opacity:.5;\n background:linear-gradient(30deg,transparent 47%,rgba(255,255,255,.7) 48.5%,rgba(255,255,255,.7) 51.5%,transparent 53%) 0 0/130px 130px,\n  linear-gradient(-30deg,transparent 47%,rgba(150,210,255,.18) 48.5%,rgba(150,210,255,.18) 51.5%,transparent 53%) 55px 70px/170px 170px}\n.wrap{position:relative;z-index:1;max-width:1000px;margin:0 auto;padding:0 12px}\n/* ===== 顶部栏（BA 招募成员） ===== */\n.ba-top{display:flex;align-items:center;gap:10px;background:rgba(255,255,255,.94);border-radius:0 0 18px 18px;\n padding:10px 14px;box-shadow:0 5px 20px rgba(60,110,170,.16);position:sticky;top:0;z-index:40;backdrop-filter:blur(10px)}\n.ba-back{width:38px;height:38px;flex:none;border:none;border-radius:50%;\n background:linear-gradient(145deg,#42c1f7,#0a8fd6);color:#fff;font-size:23px;font-weight:900;line-height:1;\n display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 3px 10px rgba(10,143,214,.42)}\n.ba-back:active{transform:scale(.94)}\n.ba-title{font-size:18px;font-weight:900;color:#123a63;letter-spacing:.5px;white-space:nowrap}\n.ba-help{display:inline-flex;width:19px;height:19px;border-radius:50%;background:#dbe9f7;color:#3a6a9c;\n font-size:12px;font-weight:900;align-items:center;justify-content:center;margin-left:5px;vertical-align:middle}\n.ba-res{margin-left:auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end}\n.res-pill{display:flex;align-items:center;gap:4px;background:#f4f9fe;border:1px solid var(--line);\n border-radius:999px;padding:5px 10px;white-space:nowrap;font-size:12px;font-weight:800;color:#2a4d72;font-variant-numeric:tabular-nums}\n.res-pill .ic{font-size:14px;line-height:1}\n.res-pill.energy .ic{color:#37c46b}\n.res-pill .add{color:#0a8fd6;font-weight:900;margin-left:2px}\n.res-pill.icon-only{padding:5px 9px;color:#4a6b8f}\n/* ===== 主布局：左侧 banner 竖列 + 中央大 banner ===== */\n.ba-main{display:flex;gap:12px;margin-top:14px;align-items:stretch}\n.ba-rail{width:96px;flex:none;display:flex;flex-direction:column;gap:8px;max-height:64vh;overflow-y:auto;padding-right:3px}\n.ba-rail::-webkit-scrollbar{width:5px}.ba-rail::-webkit-scrollbar-thumb{background:#bfd8ef;border-radius:4px}\n.rail-item{position:relative;border-radius:11px;overflow:hidden;cursor:pointer;aspect-ratio:2.6/4;flex:none;\n border:2px solid #fff;box-shadow:0 3px 10px rgba(40,80,130,.22);display:flex;align-items:flex-end;padding:6px 5px;\n transition:transform .15s,box-shadow .15s}\n.rail-item:active{transform:scale(.97)}\n.rail-item.on{border-color:var(--gold);box-shadow:0 0 0 2px var(--gold),0 5px 16px rgba(255,196,0,.55)}\n.rail-item.dis{filter:grayscale(.55) brightness(.9);cursor:not-allowed}\n.rail-item .hero{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:34px;opacity:.5;filter:blur(.4px)}\n.rail-item .lab{position:relative;font-size:10px;font-weight:900;line-height:1.25;color:#fff;text-shadow:0 1px 3px rgba(0,0,0,.75);word-break:break-all}\n.rail-item .starlab{position:absolute;left:4px;top:4px;font-size:9px;font-weight:900;color:#fff;background:rgba(255,95,140,.9);border-radius:5px;padding:1px 5px}\n.rail-item.normal{background:linear-gradient(160deg,#8fd0ff,#3f8fe0 55%,#1f5fa8)}\n.rail-item.archive{background:linear-gradient(160deg,#ffe6a0,#f5b640 55%,#c9821c)}\n.rail-item.festival{background:linear-gradient(120deg,#ff8fc0,#ffd36e,#7ee0c8,#ff8fc0);background-size:300% 300%;animation:rainbow 5s linear infinite}\n.ba-stage{flex:1;min-width:0;border-radius:18px;overflow:hidden;position:relative;min-height:390px;\n border:2px solid #fff;box-shadow:0 8px 28px rgba(50,90,140,.2)}\n.ba-stage .bgart{position:absolute;inset:0;background:radial-gradient(circle at 60% 30%,rgba(255,255,255,.55),transparent 55%),\n linear-gradient(135deg,#ffd3e4 0%,#ffe9cf 42%,#cfeaff 100%)}\n.ba-stage .bgart.fes{background:linear-gradient(120deg,rgba(255,95,162,.4),rgba(255,211,110,.4),rgba(95,240,214,.4),rgba(255,95,162,.4));background-size:300% 300%;animation:rainbow 6s linear infinite}\n.ba-stage .hero{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:clamp(80px,22vw,180px);opacity:.34;filter:blur(1px);transform:translateY(-8%)}\n.ba-stage .hero-word{font-weight:900;letter-spacing:14px;color:#fff;text-shadow:0 4px 0 rgba(180,110,160,.35),0 10px 40px rgba(255,90,150,.7),0 2px 0 rgba(255,255,255,.85);opacity:.96;filter:none;transform:translateY(-12%)}\n.ba-stage .hero-word::after{content:\"\";position:absolute;left:50%;top:50%;width:min(60%,340px);aspect-ratio:1;transform:translate(-50%,-58%);border-radius:50%;border:3px solid rgba(255,255,255,.55);box-shadow:0 0 60px rgba(255,255,255,.6),inset 0 0 60px rgba(255,255,255,.4);z-index:-1}\n.ba-stage .cap{position:absolute;left:0;right:0;bottom:0;padding:16px 16px 14px;background:linear-gradient(0deg,rgba(10,34,64,.82),rgba(10,34,64,.28) 62%,transparent)}\n.up-badge{display:inline-block;background:linear-gradient(135deg,#1fb6f5,#0a86d0);color:#fff;font-size:12px;font-weight:900;\n border-radius:999px;padding:4px 13px;box-shadow:0 3px 10px rgba(10,134,208,.45);letter-spacing:.5px}\n.up-char{display:flex;align-items:center;gap:10px;background:rgba(255,255,255,.96);border-radius:12px;padding:8px 11px;margin-top:8px;\n box-shadow:0 4px 14px rgba(20,50,90,.2);max-width:340px}\n.up-avatar{width:50px;height:50px;flex:none;border-radius:9px;background:linear-gradient(145deg,#ffd1e2,#ffe6bf);\n display:flex;align-items:center;justify-content:center;font-size:24px}\n.up-char .info{min-width:0}\n.up-char .nm{font-weight:900;color:#173a5e;font-size:14px;line-height:1.3}\n.up-char .cv{font-size:10px;color:#7a8ca3;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.up-char .st{font-size:11px;letter-spacing:-1px;color:#f0a400;text-shadow:0 1px 0 #fff}\n.stage-bups{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}\n.chipup{background:rgba(255,255,255,.9);border-radius:999px;padding:3px 9px;font-size:10px;font-weight:800;color:#1b4a72}\n.chipup.s5{background:linear-gradient(90deg,#ff8fc0,#ffd36e,#7ee0c8);color:#5a2a48}\n/* ===== 底部招募操作栏 ===== */\n.ba-bar{display:flex;align-items:center;gap:9px;background:#fff;border-radius:16px;margin-top:12px;padding:12px 14px;\n box-shadow:0 6px 22px rgba(50,90,140,.16);flex-wrap:wrap}\n.ba-bar .pname{font-size:16px;font-weight:900;color:#123a63;display:flex;align-items:center;gap:6px}\n.ba-bar .pname .sr{font-size:13px;color:#8aa3bd}\n.ba-bar .spacer{flex:1 1 8px}\n.point-pill{display:flex;align-items:center;gap:4px;background:#eef7ff;border:1px solid #d5e8fa;border-radius:999px;\n padding:5px 11px;font-size:11px;font-weight:800;color:#2a6a9c;white-space:nowrap}\n.selmem{background:#eef4fb;border:1px solid #d6e4f2;color:#3a6a9c;border-radius:9px;padding:9px 13px;font-size:12px;font-weight:800;cursor:pointer}\n.selmem:active{transform:scale(.97)}\n.rec-btn{border:none;border-radius:10px;padding:11px 18px;font-size:14px;font-weight:900;cursor:pointer;display:flex;\n flex-direction:column;align-items:center;gap:1px;line-height:1.15;color:#fff;transition:transform .12s,filter .12s;min-width:104px}\n.rec-btn:active:not([disabled]){transform:translateY(2px)}\n.rec-btn[disabled]{opacity:.5;cursor:not-allowed}\n.rec-btn small{font-size:10px;font-weight:700;opacity:.92}\n.rec-btn.blue{background:linear-gradient(180deg,#43c1fa,#0a90d8);box-shadow:inset 0 -3px 0 rgba(0,70,120,.28),0 4px 12px rgba(10,144,216,.35)}\n.rec-btn.gold{background:linear-gradient(180deg,#ffdc63,#ffb500);color:#5b3b00;box-shadow:inset 0 -3px 0 rgba(140,90,0,.25),0 4px 12px rgba(255,181,0,.35)}\n/* ===== 概率信息 / up 选择 / 提示 ===== */\n.info-box{background:rgba(255,255,255,.82);border:1px solid var(--line);border-radius:12px;padding:11px 13px;\n font-size:11px;line-height:1.9;margin-top:12px;color:#3a5a78}\n.info-box b{color:#d98f00}\n#upPicker{background:rgba(255,255,255,.9);border:1px solid var(--gold);border-radius:12px;padding:10px 12px;margin-top:12px}\n#upPicker .pk-title{font-size:11px;letter-spacing:.5px;color:#5a6a80;margin-bottom:8px}\n#upPicker .pk-title b{color:#d98f00}\n#upPicker .pk-row{display:flex;gap:10px;flex-wrap:wrap}\n#upPicker .pk-opt{flex:1;min-width:130px;border:1.5px solid #d6e4f2;border-radius:10px;background:#fff;color:#3a5a78;padding:10px;cursor:pointer;font-size:12px;font-weight:800;text-align:center;transition:transform .15s,box-shadow .15s}\n#upPicker .pk-opt .s{display:block;font-size:10px;color:#d98f00;margin-bottom:3px}\n#upPicker .pk-opt:hover{transform:translateY(-2px)}\n#upPicker .pk-opt.on{border-color:var(--gold);background:linear-gradient(135deg,#fff7dd,#ffeaf2);box-shadow:0 0 14px rgba(255,196,0,.45)}\n#upPicker .pk-opt.on::after{content:\" ✓ 已选\";color:#d98f00}\n.tip{font-size:11px;color:#6b86a3;text-align:center;margin-top:12px}\n/* ===== 今日榜单入口（保留） ===== */\n.rank-entry{display:flex;gap:10px;margin:14px 0 4px}\n.rank-mini{flex:1;border-radius:14px;padding:11px 8px;cursor:pointer;border:1.5px solid #d6e4f2;background:rgba(255,255,255,.9);\n box-shadow:0 5px 16px rgba(50,90,140,.12);transition:transform .15s;text-align:center}\n.rank-mini:hover{transform:translateY(-3px)}.rank-mini:active{transform:scale(.97)}\n.rank-mini .rm-ico{font-size:22px;line-height:1}\n.rank-mini .rm-t{font-size:11px;color:#5b7a99;letter-spacing:.5px;margin-top:5px}\n.rank-mini .rm-top{font-size:12px;font-weight:900;color:#1b4a72;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.rank-mini.rm-earn{border-color:#f0cf72;background:linear-gradient(160deg,#fff8e6,#fff)}\n.rank-mini.rm-draw{border-color:#8fc6f5;background:linear-gradient(160deg,#eaf5ff,#fff)}\n.rank-mini.rm-lucky{border-color:#f3a9cb;background:linear-gradient(160deg,#fff0f7,#fff)}\n.foot-links{display:flex;gap:14px;justify-content:center;flex-wrap:wrap;margin-top:14px;font-size:11px;color:#4a6b8f}\n.foot-links span{border-bottom:1px dashed #9db9d4;padding-bottom:2px;cursor:pointer}\n/* ===== 顶部公告 ===== */\n#annBar{display:flex;align-items:flex-start;gap:10px;background:linear-gradient(100deg,#fff6dd,#ffeaf2);border:1px solid #f3d98a;\n border-radius:12px;padding:10px 13px;margin-top:12px;box-shadow:0 4px 14px rgba(200,150,60,.15)}\n#annBar[hidden]{display:none}\n#annBar .annIcon{flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:40px;height:25px;padding:0 7px;\n border-radius:8px;background:linear-gradient(135deg,#ffc400,#ff8ac4);color:#fff;font-size:12px;font-weight:900;letter-spacing:1px}\n#annText{flex:1;font-size:12px;line-height:1.6;color:#7a5a2a;white-space:pre-wrap;word-break:break-word}\n/* ===== 弹窗通用（通知/背包/小游戏/榜单） ===== */\n.modal{position:fixed;inset:0;z-index:60;background:rgba(8,26,50,.55);display:flex;align-items:center;justify-content:center;padding:20px;backdrop-filter:blur(3px)}\n.modal[hidden],#stage[hidden],.layer[hidden],#switch[hidden]{display:none}\n.box{width:100%;max-width:400px;background:#fff;color:#1b2b45;border-radius:16px;padding:0;overflow:hidden;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.35)}\n.dlg-head{position:relative;padding:14px;font-size:17px;font-weight:900;color:#123a63;background:linear-gradient(180deg,#fff,#f3f9ff);border-bottom:1px solid #e6eef7}\n.dlg-head::after{content:\"\";position:absolute;left:50%;bottom:-1px;transform:translateX(-50%);width:56px;height:3px;background:var(--gold);border-radius:2px}\n.dlg-x{position:absolute;right:12px;top:12px;border:none;background:transparent;color:#8aa3bd;font-size:20px;font-weight:900;cursor:pointer;line-height:1}\n.box .pad{padding:20px}\n.box p{font-size:14px;line-height:1.85;color:#3a5a78;margin:0}\n.box p .hl{color:var(--blue-d);font-weight:900}\n.box p .note{font-size:11px;color:#8aa3bd;display:block;margin-top:10px}\n.box .row{display:flex;gap:12px;margin-top:20px}\n.box .row button{flex:1;border:none;border-radius:10px;padding:12px;font-size:15px;font-weight:900;cursor:pointer}\n.b-ok{background:linear-gradient(180deg,#43c1fa,#0a90d8);color:#fff}\n.b-no{background:#eaf0f7;color:#4a6b8f}\n/* 首次取用户名 */\n#nameGate{position:fixed;inset:0;z-index:120;background:rgba(8,26,50,.9);display:flex;align-items:center;justify-content:center;padding:20px;backdrop-filter:blur(4px)}\n#nameGate[hidden]{display:none}\n.ng-box{width:100%;max-width:350px;background:#fff;color:#123a63;border-radius:18px;padding:26px 22px;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.4)}\n.ng-box h3{margin:0 0 6px;font-size:19px;font-weight:900}\n.ng-box p{font-size:12px;color:#6b86a3;margin:0 0 18px;line-height:1.7}\n.ng-box input{width:100%;border:1.5px solid #d6e4f2;border-radius:10px;padding:12px;font-size:15px;text-align:center;color:#123a63;background:#fff}\n.ng-box input:focus{outline:none;border-color:var(--blue);box-shadow:0 0 0 3px rgba(0,162,232,.16)}\n.ng-box button{width:100%;border:none;border-radius:10px;padding:12px;margin-top:14px;background:linear-gradient(180deg,#43c1fa,#0a90d8);color:#fff;font-size:15px;font-weight:900;cursor:pointer}\n.mini{background:#eef4fb;border:1px solid #d6e4f2;color:#3a6a9c;border-radius:999px;padding:6px 12px;font-size:12px;cursor:pointer}\n.mini:hover:not([disabled]){background:#e2eefb}.mini:active:not([disabled]){transform:scale(.95)}.mini[disabled]{opacity:.45;cursor:not-allowed}\n/* ===== 小游戏（保留原逻辑） ===== */\n#mini{z-index:80}\n.mg-box{max-width:520px;padding:18px;text-align:center}\n.mg-box h3{margin:0 0 4px;font-size:17px;color:#123a63}\n.mg-box>p{font-size:11px;color:#6b86a3;margin:0 0 14px}\n.mg-tabs{display:flex;gap:8px;margin-bottom:14px}\n.mg-tabs button{flex:1;border:1.5px solid #dbe3f0;border-radius:9px;padding:9px 4px;background:#fff;color:#5b7a99;font-size:12px;font-weight:800;cursor:pointer}\n.mg-tabs button.on{border-color:var(--blue);background:var(--blue);color:#fff}\n.mg-stage{background:#f1f7fd;border-radius:12px;padding:16px;text-align:center;min-height:210px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px}\n.mg-msg{font-size:13px;color:#3a5a78;line-height:1.7;min-height:20px}\n.mg-msg b{color:var(--blue-d)}.mg-msg .win{color:#0a9d5a}.mg-msg .lose{color:#c2185b}\n.mg-choices{display:flex;gap:10px;flex-wrap:wrap;justify-content:center}\n.mg-choices button{border:1.5px solid #c9d4e6;border-radius:10px;background:#fff;color:#123a63;font-size:22px;width:62px;height:62px;cursor:pointer;transition:transform .12s}\n.mg-choices button:hover{transform:translateY(-3px)}.mg-choices button:disabled{opacity:.5;cursor:default;transform:none}\n.mg-dice{font-size:64px;line-height:1}\n.mg-flip-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;width:100%;max-width:320px}\n.mg-card{aspect-ratio:1;border-radius:9px;background:linear-gradient(135deg,#1a9fd8,#5bc0ff);color:#fff;display:flex;align-items:center;justify-content:center;font-size:24px;cursor:pointer;user-select:none;box-shadow:0 3px 8px rgba(0,0,0,.15)}\n.mg-card.flipped,.mg-card.matched{background:#fff;color:#123a63;border:1.5px solid #c9d4e6}\n.mg-card.matched{background:#e6f7ee;border-color:#0a9d5a;color:#0a9d5a}\n.mg-reward{position:fixed;left:50%;top:40%;transform:translate(-50%,-50%) scale(.6);z-index:130;background:linear-gradient(135deg,#ffd36e,#ff9d5c);color:#4a2a00;font-size:28px;font-weight:900;padding:20px 34px;border-radius:18px;box-shadow:0 12px 40px rgba(0,0,0,.4);opacity:0;pointer-events:none;transition:opacity .3s,transform .3s}\n.mg-reward.on{opacity:1;transform:translate(-50%,-50%) scale(1)}\n/* ===== 今日榜单弹窗 ===== */\n#ranks{z-index:82}\n.rank-box{max-width:460px;max-height:86vh;overflow:auto;padding:18px}\n.rank-box h3{margin:0;font-size:17px;color:#123a63}\n.rank-tabs{display:flex;gap:8px;margin:12px 0 14px}\n.rank-tabs button{flex:1;border:1.5px solid #dbe3f0;border-radius:9px;padding:9px 4px;background:#fff;color:#5b7a99;font-size:12px;font-weight:800;cursor:pointer}\n.rank-tabs button.on{border-color:var(--blue);background:var(--blue);color:#fff}\n.rank-list{display:flex;flex-direction:column;gap:6px;min-height:120px}\n.rank-row{display:flex;align-items:center;gap:10px;border:1px solid #e6ebf4;border-radius:10px;padding:8px 10px;background:#fbfcff}\n.rank-row.me{background:#eaf3ff;border-color:#9cc4ff}\n.rank-row .rk{width:26px;height:26px;flex:none;border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:12px;background:#eef3fc;color:#5b7a99}\n.rank-row .rk.r1{background:linear-gradient(135deg,#ffd36e,#ff9d5c);color:#4a2a00}\n.rank-row .rk.r2{background:linear-gradient(135deg,#d9e2ef,#aab8cc);color:#2b3a52}\n.rank-row .rk.r3{background:linear-gradient(135deg,#f0b98a,#c8875a);color:#3a2010}\n.rank-row .rname{flex:1;min-width:0;font-size:13px;font-weight:800;color:#1b3a5e;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}\n.rank-row .rval{font-size:13px;font-weight:900;color:var(--blue-d);white-space:nowrap}\n.rank-me{background:#eef6ff;color:#3a5a78;border-radius:10px;padding:10px 12px;font-size:11px;line-height:1.8;margin-top:12px;text-align:left}\n.rank-me b{color:#d98f00}\n.rank-empty{text-align:center;color:#8aa3bd;font-size:12px;padding:28px 0}\n/* ===== 背包 ===== */\n#bag{position:fixed;inset:0;z-index:66;background:rgba(8,26,50,.6);display:flex;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(3px)}\n#bag[hidden]{display:none}\n.bag-box{width:100%;max-width:560px;max-height:86vh;background:#fff;color:#123a63;border-radius:16px;padding:16px;display:flex;flex-direction:column}\n.bag-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px}\n.bag-head h3{margin:0;font-size:16px;font-weight:900}\n.bag-stats{font-size:11px;color:#6b86a3;margin-bottom:10px}\n.bag-list{overflow:auto;flex:1;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}\n.bag-item{border:1px solid #dbe3f0;border-radius:10px;padding:8px 10px;background:#fff;display:flex;justify-content:space-between;align-items:center;gap:6px}\n.bag-item .n{font-size:12px;font-weight:800;color:#1b3a5e;line-height:1.3}\n.bag-item .m{font-size:10px;color:#8aa3bd;margin-top:2px}\n.bag-item .star{letter-spacing:-1px}\n.bag-item .del{border:none;background:#ffe8e8;color:#b02020;border-radius:8px;padding:5px 8px;font-size:11px;cursor:pointer;white-space:nowrap}\n.bag-detail{grid-column:1/-1;background:#f1f7fd;border-radius:9px;padding:6px 10px;margin-top:-4px}\n.bag-detail[hidden]{display:none}\n.bag-sub{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11px;color:#5b7a99;padding:5px 2px;border-bottom:1px dashed #dbe3f0}\n.bag-sub:last-child{border-bottom:none}\n.exp-hint{color:var(--blue-d)}\n.bag-foot{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}\n.bag-foot button{flex:1;border:none;border-radius:9px;padding:9px;font-size:12px;font-weight:800;cursor:pointer}\n/* ===== 演出舞台 ===== */\n#stage{position:fixed;inset:0;z-index:70;background:linear-gradient(160deg,#eaf7ff,#fdeff7);overflow:hidden}\n.layer{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column}\n/* 加载：浅蓝三角几何 + 圆形光环徽章 */\n#black{background:radial-gradient(circle at 50% 45%,#fff,transparent 60%),linear-gradient(160deg,#dff3ff,#eef9ff 50%,#f7e8ff)}\n#black::before{content:\"\";position:absolute;inset:-20%;opacity:.55;\n background:linear-gradient(30deg,transparent 47%,rgba(255,255,255,.9) 48%,rgba(255,255,255,.9) 52%,transparent 53%) 0 0/140px 140px,\n  linear-gradient(-30deg,transparent 47%,rgba(120,205,255,.22) 48%,rgba(120,205,255,.22) 52%,transparent 53%) 60px 80px/180px 180px;\n animation: drift 8s linear infinite}\n@keyframes drift{to{transform:translate(30px,20px)}}\n.load-emblem{position:relative;width:140px;height:140px;display:flex;align-items:center;justify-content:center;z-index:2}\n.load-emblem .ring{position:absolute;inset:0;border-radius:50%;border:3px solid rgba(90,200,255,.55);border-top-color:#0aa5e8;border-right-color:rgba(255,255,255,.9);animation:spin 1.6s linear infinite;box-shadow:0 0 30px rgba(120,210,255,.8),inset 0 0 24px rgba(120,210,255,.5)}\n.load-emblem .ring2{position:absolute;inset:14px;border-radius:50%;border:2px dashed rgba(255,140,190,.55);animation:spin 5s linear infinite reverse}\n.load-emblem .core{width:78px;height:78px;border-radius:50%;background:linear-gradient(145deg,#fff,#d9f0ff);display:flex;align-items:center;justify-content:center;font-size:40px;color:#0aa5e8;box-shadow:0 0 24px rgba(120,210,255,.7);font-weight:900}\n.load-txt{position:relative;z-index:2;margin-top:18px;font-size:13px;letter-spacing:6px;font-weight:900;color:#2a7fb5}\n/* 签名：请签字批准 */\n#board{background:linear-gradient(160deg,#dff1ff,#eae4ff 45%,#ffe6f2);overflow:hidden}\n#board::before{content:\"\";position:absolute;inset:-30%;opacity:.45;pointer-events:none;background:linear-gradient(35deg,transparent 47%,rgba(255,255,255,.9) 48%,rgba(255,255,255,.9) 52%,transparent 53%) 0 0/90px 90px,linear-gradient(-35deg,transparent 47%,rgba(140,210,255,.5) 48%,rgba(140,210,255,.5) 52%,transparent 53%) 50px 60px/130px 130px;animation:drift 10s linear infinite}\n#board::after{content:\"\";position:absolute;inset:0;pointer-events:none;background:radial-gradient(circle at 22% 30%,rgba(255,180,220,.42),transparent 22%),radial-gradient(circle at 78% 24%,rgba(150,220,255,.42),transparent 22%),radial-gradient(circle at 62% 82%,rgba(255,230,150,.38),transparent 20%)}\n.sign-scene{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;gap:12px;max-width:640px;width:100%;padding:14px}\n.sign-portraits{display:flex;align-items:flex-end;justify-content:center;gap:0;width:100%;position:relative}\n.sign-portraits .pt{width:96px;height:150px;border-radius:12px 12px 0 0;background:linear-gradient(160deg,#ffe0ec,#ffc9dd);box-shadow:0 6px 18px rgba(60,110,170,.2);display:flex;align-items:center;justify-content:center;font-size:52px;position:relative}\n.sign-portraits .pt::after{content:\"\";position:absolute;top:-17px;left:50%;transform:translateX(-50%);width:56px;height:22px;border:3px solid rgba(255,80,130,.85);border-bottom-color:transparent;border-radius:50%}\n.sign-portraits .pt.r{background:linear-gradient(160deg,#d9f0ff,#b8e0ff);transform:scaleX(-1)}\n.board-paper{width:min(90vw,380px);background:linear-gradient(160deg,#fff,#fffdf6);border:2px solid #d9bd7a;border-radius:8px;box-shadow:0 20px 50px rgba(0,0,0,.25),inset 0 0 30px rgba(180,150,90,.1);padding:12px 14px;color:#2b2b2b;position:relative;z-index:2;margin-top:-18px}\n.bp-label{font-size:11px;letter-spacing:4px;color:#8a7b5c;text-align:center}\n#signSvg{width:100%;height:120px;touch-action:none;cursor:crosshair;border-bottom:1px dashed rgba(120,100,60,.35);display:block}\n#signPath{fill:none;stroke:#1d2b52;stroke-width:3.4;stroke-linecap:round;stroke-linejoin:round}\n.bp-foot{display:flex;justify-content:space-between;align-items:flex-end;margin-top:10px;font-size:11px;color:#6b5f49}\n.seal{width:50px;height:50px;border:2px solid rgba(190,60,60,.6);color:rgba(190,60,60,.75);border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:9px;text-align:center;line-height:1.4;transform:rotate(-12deg)}\n.sign-say{font-size:19px;font-weight:900;color:#1b5a86;letter-spacing:3px;text-shadow:0 2px 0 #fff;background:rgba(255,255,255,.85);border-radius:999px;padding:8px 22px;box-shadow:0 4px 14px rgba(60,110,170,.2)}\n.bp-tip{font-size:11px;color:#5b7a99;margin-top:6px}\n/* 逐张特写：普通卡朴素 / 彩卡绚烂（保留原类名，改浅色舞台） */\n#showcase{background:radial-gradient(ellipse at 50% 42%,rgba(255,255,255,.6),transparent 62%),linear-gradient(160deg,#e8f6ff,#fdefF7);cursor:pointer;gap:14px}\n.sc-card{width:min(56vw,240px);aspect-ratio:3/4.2;border-radius:15px;background:linear-gradient(160deg,#fff,#eef2fa);border:3px solid #fff;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 14px 40px rgba(40,80,130,.28);animation:scIn .4s cubic-bezier(.2,.8,.2,1)}\n@keyframes scIn{from{opacity:0;transform:translateY(34px) scale(.86)}to{opacity:1;transform:none}}\n.sc-art{flex:1;display:flex;align-items:center;justify-content:center;background:rgba(150,190,230,.2);font-size:clamp(22px,7vw,40px);font-weight:900;color:#2b5c8e;padding:14px;text-align:center;line-height:1.3;word-break:break-all}\n.sc-foot{padding:10px 8px;display:flex;flex-direction:column;align-items:center;gap:2px;background:rgba(255,255,255,.7)}\n.sc-name{font-size:16px;font-weight:900;color:#1b3a5e;text-align:center}\n.sc-stars{font-size:13px;letter-spacing:1px}\n.sc-up{display:none;font-size:10px;font-weight:900;color:#fff;background:#ff5f9e;border-radius:999px;padding:2px 9px;margin-top:2px}\n.sc-count{font-size:13px;letter-spacing:2px;color:#2a6a9c}\n.sc-tip{font-size:11px;letter-spacing:2px;color:#6b8aa8;animation:twinkle 1s infinite alternate}\n#showcase.s2 .sc-card{border-color:#a9d0ff;box-shadow:0 0 0 2px rgba(74,158,255,.7),0 14px 40px rgba(40,80,130,.3)}\n#showcase.s3 .sc-card{border-color:#d3b0ff;box-shadow:0 0 0 2px rgba(169,112,255,.8),0 14px 40px rgba(120,70,180,.3)}\n#showcase.s4 .sc-card{border-color:#fff;box-shadow:0 0 0 3px rgba(255,120,190,.85),0 0 40px rgba(255,160,200,.7)}\n/* 层间流畅过渡 */\n#board,#grid-layer,#showcase,#starShow,#finish{animation:layerFade .35s ease}\n@keyframes layerFade{from{opacity:0}to{opacity:1}}\n/* 签名预告光色：蓝光(本轮无4★/5★) / 彩光(本轮有4★/5★) */\n.reveal-aura{position:absolute;inset:-24%;pointer-events:none;z-index:0;opacity:.9;transition:opacity .5s}\n.reveal-aura::before,.reveal-aura::after{content:\"\";position:absolute;border-radius:50%;pointer-events:none}\n.reveal-aura.blue{background:radial-gradient(ellipse at 50% 46%,rgba(130,220,255,.9),rgba(70,150,230,.42) 40%,transparent 70%)}\n.reveal-aura.blue::before{inset:-30%;background:repeating-conic-gradient(from 0deg,rgba(120,205,255,.45) 0 8deg,transparent 8deg 20deg);animation:spin 18s linear infinite}\n.reveal-aura.blue::after{inset:6%;border:2px solid rgba(90,190,255,.55);animation:breatheBlue 2s infinite alternate}\n.reveal-aura.gold{background:radial-gradient(ellipse at 50% 46%,rgba(255,246,200,.92),rgba(255,170,210,.5) 34%,rgba(140,220,255,.42) 56%,transparent 74%)}\n.reveal-aura.gold::before{inset:-30%;background:conic-gradient(from 0deg,#ff8fc0,#ffd36e,#7ee0c8,#8fd0ff,#c69bff,#ff8fc0);opacity:.5;filter:blur(28px);animation:spin 11s linear infinite}\n.reveal-aura.gold::after{inset:6%;border:2px solid rgba(255,210,120,.7);animation:breatheBlue 1.5s infinite alternate}\n/* 蓝转彩：蓝光收束→中心爆闪→彩光扩散 */\n#b2g{position:absolute;inset:0;z-index:58;pointer-events:none;display:flex;align-items:center;justify-content:center;flex-direction:column;overflow:hidden;\n background:radial-gradient(circle at 50% 50%,rgba(120,210,255,.95),rgba(60,130,220,.85) 42%,rgba(28,66,140,.92));transition:background .45s}\n#b2g[hidden]{display:none}\n.b2g-rings{position:absolute;width:min(62vw,340px);aspect-ratio:1;border-radius:50%;border:3px solid rgba(160,225,255,.95);\n box-shadow:0 0 0 12px rgba(120,200,255,.3),0 0 0 32px rgba(120,200,255,.16),inset 0 0 60px rgba(160,225,255,.6);\n animation:spin 1.1s linear infinite;transition:transform .6s cubic-bezier(.2,.8,.2,1),opacity .4s}\n.b2g-core{position:absolute;width:96px;height:96px;border-radius:50%;background:radial-gradient(circle,#fff,rgba(160,225,255,.95) 42%,transparent 72%);transition:transform .6s}\n.b2g-burst{position:absolute;inset:0;background:radial-gradient(circle at 50% 50%,#fff 0%,rgba(255,242,190,.92) 9%,transparent 32%);opacity:0;transform:scale(.2);transition:opacity .25s,transform .55s}\n.b2g-word{position:relative;z-index:2;font-size:clamp(26px,8vw,54px);font-weight:900;letter-spacing:8px;opacity:0;transform:scale(.86);\n background:linear-gradient(90deg,#ff8fc0,#ffd36e,#7ee0c8,#8fd0ff,#c69bff);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;\n filter:drop-shadow(0 0 18px rgba(255,255,255,.95));transition:opacity .4s,transform .45s}\n.skip-btn{position:absolute;top:14px;right:14px;z-index:75;background:rgba(255,255,255,.85);color:#2a6a9c;border:1px solid #bcd8f0;border-radius:999px;padding:8px 16px;font-size:13px;font-weight:800;letter-spacing:1px;cursor:pointer;box-shadow:0 3px 10px rgba(40,80,130,.15)}\n.skip-btn:hover{background:#fff}.skip-btn[hidden]{display:none}\n#grid-layer{padding:14px;overflow:hidden;background:radial-gradient(ellipse at 50% 38%,rgba(120,205,255,.5),transparent 62%),linear-gradient(160deg,#183a86 0%,#2b2a9c 48%,#122f6c 100%)}\n#grid-layer::before{content:\"\";position:absolute;inset:-30%;opacity:.5;pointer-events:none;\n background:linear-gradient(30deg,transparent 48%,rgba(165,220,255,.5) 49%,rgba(165,220,255,.5) 51%,transparent 52%) 0 0/120px 120px,\n  linear-gradient(-30deg,transparent 48%,rgba(195,180,255,.45) 49%,rgba(195,180,255,.45) 51%,transparent 52%) 60px 70px/170px 170px;\n animation:drift 12s linear infinite}\n#grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;width:min(96vw,620px);perspective:800px}\n.card{aspect-ratio:3/4.2;min-width:0;position:relative;transform-style:preserve-3d;animation:popin .45s backwards}\n@keyframes popin{from{transform:translateY(60px) scale(.8);opacity:0}to{transform:none;opacity:1}}\n.inner{position:absolute;inset:0;transform-style:preserve-3d;transition:transform .35s}\n.card.flipped .inner{transform:rotateY(180deg)}\n.face{position:absolute;inset:0;border-radius:9px;backface-visibility:hidden;-webkit-backface-visibility:hidden;overflow:hidden;display:flex;align-items:center;justify-content:center}\n.back{background:linear-gradient(160deg,#fff,#f2f7ff);border:2px solid #eaf2fb;box-shadow:0 6px 18px rgba(8,26,66,.38),inset 0 0 18px rgba(255,255,255,.95);flex-direction:column;justify-content:flex-start;padding:5px 4px;gap:0}\n.back::before{content:\"📎\";position:absolute;left:2px;top:0;font-size:9px;transform:rotate(-22deg);opacity:.85;z-index:2}\n.back .bk-tag{width:78%;height:8px;border-radius:2px;background:linear-gradient(90deg,#0aa5e8,#8fdcff);margin:2px 0 3px;flex:none}\n.back .bk-ring{width:52%;aspect-ratio:1;border:1.5px solid rgba(70,140,200,.65);border-radius:50%;position:relative;margin-top:8%;flex:none}\n.back .bk-ring::before{content:\"\";position:absolute;inset:27%;border:1px solid rgba(70,140,200,.55);border-radius:50%}\n.back .bk-ring::after{content:\"\";position:absolute;left:50%;top:-22%;bottom:-22%;width:1px;background:rgba(70,140,200,.45)}\n.back .bk-lines{flex:1;width:100%;margin-top:auto;background:repeating-linear-gradient(0deg,transparent 0 6px,rgba(90,150,205,.28) 6px 7px);border-radius:2px}\n.front{transform:rotateY(180deg);background:#f3f6fc;color:#1b3a5e;flex-direction:column;border:2px solid #fff;gap:4px;padding:4px}\n.q1 .front{background:linear-gradient(160deg,#fff,#eef3fb);border-color:#fff}\n.q2 .front{background:linear-gradient(160deg,#f7fbff,#dcebff);border-color:#a9d0ff}\n.q3 .front{background:linear-gradient(160deg,#fbf7ff,#eadcff);border-color:#cfaeff}\n.q4 .front{background:linear-gradient(160deg,#fff6f7,#ffdfe2);border-color:#ff9aa2}\n.q5 .front{background:linear-gradient(120deg,#fff0f3,#fff7e0,#e6fbf1,#e6f5ff,#f4ecff,#fff0f3);background-size:300% 300%;animation:rainbow 5s linear infinite;border-color:#fff}\n.front .art{flex:1;width:100%;background:rgba(170,195,225,.35);border-radius:5px;display:flex;align-items:center;justify-content:center;font-size:9px;color:#5a7a9e;text-align:center;padding:2px}\n.front .nm{font-size:9px;font-weight:900;line-height:1.2;text-align:center}\n.front .st{font-size:8px;letter-spacing:-1px;text-shadow:0 0 2px rgba(20,35,60,.35),0 1px 0 rgba(255,255,255,.6)}\n.q1 .front .st{color:#fff;-webkit-text-stroke:.4px rgba(25,40,65,.62)}\n.q1 .back{background:linear-gradient(160deg,#fff,#f4f8fd)}\n.q2 .back{background:linear-gradient(160deg,#cfe6ff,#a9d0ff);animation:breatheBlue 1.6s infinite alternate}\n.q3 .back{background:linear-gradient(160deg,#b795f0,#a970ff)}\n.q3 .back::before{content:\"\";position:absolute;inset:-60%;background:conic-gradient(from 0deg,transparent 0 12%,rgba(255,255,255,.5) 15%,transparent 18% 40%,rgba(255,255,255,.4) 43%,transparent 46% 70%,rgba(255,255,255,.5) 73%,transparent 76%);animation:spin 3s linear infinite}\n.q4 .back{background:linear-gradient(160deg,#ff8a97,#ff4d5e,#ff8a97);background-size:220% 220%;border-color:#ffd2d2;animation:rainbow 3s ease infinite,float 1.8s ease-in-out infinite alternate;box-shadow:0 0 26px rgba(255,77,94,.85)}\n.q5 .back{border-color:#fff;background:linear-gradient(120deg,#ff4d6d,#ffb703,#3ddc97,#4cc9f0,#b56cff,#ff4d6d);background-size:300% 300%;animation:rainbow 2.2s ease infinite,float 1.4s ease-in-out infinite alternate;box-shadow:0 0 34px rgba(255,255,255,.95),0 0 62px rgba(180,120,255,.6)}\n@keyframes spin{to{transform:rotate(360deg)}}\n@keyframes breatheBlue{to{box-shadow:0 0 26px rgba(74,158,255,1)}}\n@keyframes rainbow{0%{background-position:0 50%}50%{background-position:100% 50%}100%{background-position:0 50%}}\n@keyframes float{to{transform:translateY(-6px)}}\n@keyframes twinkle{from{opacity:.4}to{opacity:1}}\n@keyframes shake{0%,100%{transform:none}25%{transform:translateX(-4px)}50%{transform:translateX(4px)}75%{transform:translateX(-2px)}}\nbody.shake .wrap,body.shake #grid{animation:shake .3s}\n#flash{position:absolute;inset:0;pointer-events:none;opacity:0;z-index:40;background:radial-gradient(circle at 50% 48%,rgba(255,250,222,.98) 0%,rgba(255,214,110,.72) 18%,rgba(255,190,70,.3) 38%,transparent 62%);display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px}\n#flash::before{content:\"\";position:absolute;width:min(52vh,360px);aspect-ratio:1;border:3px solid rgba(255,214,90,.92);border-radius:50%;box-shadow:0 0 0 14px rgba(255,214,90,.28),0 0 0 34px rgba(255,214,90,.14),inset 0 0 40px rgba(255,225,130,.6);animation:flashRing 1.4s ease-out forwards}\n#flash::after{content:\"△　▲　△\";position:absolute;top:15%;font-size:30px;color:rgba(255,220,110,.85);letter-spacing:4px}\n@keyframes flashRing{0%{transform:scale(.55);opacity:0}25%{opacity:1}100%{transform:scale(1.18);opacity:.25}}\n#flash.on{animation:flashin 1.6s ease forwards}\n@keyframes flashin{0%{opacity:0}10%{opacity:1}72%{opacity:1}100%{opacity:0}}\n#flash .big{font-size:clamp(40px,12vw,86px);font-weight:900;background:linear-gradient(90deg,#fff3b0,#ffc400,#fff3b0);-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 0 18px rgba(255,190,60,.95));position:relative;z-index:2}\n#flash .cap{font-size:13px;letter-spacing:6px;color:#7a4a00;text-shadow:0 0 12px #ffd36e;position:relative;z-index:2;font-weight:900}\n/* 彩卡专场 */\n#starShow{background:linear-gradient(135deg,#ffe3f2,#fff0d9 45%,#e2f4ff);overflow:hidden;cursor:pointer}\n#starShow::before{content:\"\";position:absolute;inset:-60%;background:conic-gradient(from 0deg,transparent 0 8%,rgba(255,255,255,.6) 10%,transparent 12% 25%,rgba(255,255,255,.45) 27%,transparent 29% 50%,rgba(255,255,255,.6) 52%,transparent 54% 75%,rgba(255,255,255,.45) 77%,transparent 79%);animation:spin 9s linear infinite}\n.ss-inner{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;gap:16px;text-align:center;padding:20px;animation:ssIn .5s cubic-bezier(.2,.8,.2,1)}\n@keyframes ssIn{from{opacity:0;transform:translateY(30px) scale(.86)}to{opacity:1;transform:none}}\n.ss-label{font-size:13px;letter-spacing:8px;color:#1b5a86;font-weight:900;text-shadow:0 1px 0 #fff;padding-left:8px}\n.ss-card{width:min(58vw,250px);aspect-ratio:3/4.2;border-radius:16px;background:linear-gradient(160deg,#fff,#fff0f7);border:3px solid #fff;box-shadow:0 0 0 3px rgba(255,120,190,.7),0 0 40px rgba(255,170,210,.75);overflow:hidden;display:flex;flex-direction:column}\n.ss-art{flex:1;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.5);font-size:clamp(20px,6.5vw,40px);font-weight:900;color:#c04a86;text-shadow:0 1px 0 #fff;padding:14px;text-align:center;line-height:1.35;word-break:break-all}\n.ss-foot{background:linear-gradient(90deg,#fff2f8,#ffe3ef);padding:10px 8px;display:flex;flex-direction:column;align-items:center;gap:3px}\n.ss-foot .n{font-size:15px;font-weight:900;color:#8a2b60}\n.ss-foot .s{font-size:13px;color:#d48a00;letter-spacing:-1px}\n.ss-up{display:none;font-size:10px;font-weight:900;color:#fff;background:#ff5f9e;border-radius:999px;padding:2px 9px;margin-top:2px}\n.ss-count{font-size:13px;letter-spacing:2px;color:#2a6a9c}\n.ss-tip{font-size:11px;letter-spacing:2px;color:#6b8aa8;margin-top:4px}\n/* ===== 结果页：蔚蓝档案十连结果（淡紫粉渐变+三角+文件卡） ===== */\n#finish{background:radial-gradient(ellipse at 50% 16%,rgba(70,120,180,.55),transparent 55%),linear-gradient(180deg,#0d1e34 0%,#152b47 42%,#0a192c 100%);padding:14px;overflow:auto}\n#finish::before{content:\"\";position:absolute;inset:-20%;pointer-events:none;opacity:.55;\n background:linear-gradient(30deg,transparent 47.5%,rgba(150,205,255,.18) 48%,rgba(150,205,255,.18) 52%,transparent 52.5%) 0 0/170px 170px,\n  linear-gradient(-30deg,transparent 47.5%,rgba(150,205,255,.12) 48%,rgba(150,205,255,.12) 52%,transparent 52.5%) 80px 100px/210px 210px}\n/* 横向金色光带：参照视频结果页光带从右向左扫过 */\n#finish::after{content:\"\";position:absolute;left:-45%;top:0;width:30%;height:100%;pointer-events:none;z-index:4;\n background:linear-gradient(90deg,transparent,rgba(255,240,190,.0) 18%,rgba(255,246,210,.6) 50%,rgba(255,240,190,.0) 82%,transparent);\n transform:skewX(-12deg);animation:resSweep 3.6s ease-in-out infinite}\n@keyframes resSweep{0%{left:-45%}58%,100%{left:125%}}\n.res-screen{position:relative;z-index:2;width:min(96vw,760px);min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;color:#eaf4ff}\n.res-head{text-align:center;flex:0 0 auto}\n.res-title{display:inline-block;position:relative;font-size:27px;font-weight:900;letter-spacing:6px;padding:0 34px;\n color:#ffe9a8;background:linear-gradient(180deg,#fff7d4,#ffd15c 55%,#e89814);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;\n filter:drop-shadow(0 2px 0 #704308) drop-shadow(0 0 14px rgba(255,200,80,.75))}\n.res-title::before,.res-title::after{content:\"★\";position:absolute;top:50%;transform:translateY(-50%);font-size:17px;-webkit-text-fill-color:#ffe9a8;color:#ffe9a8;filter:none}\n.res-title::before{left:-2px}.res-title::after{right:-2px}\n.res-sub{font-size:11px;color:#bcd6f0;line-height:1.7;margin-top:9px;font-weight:700;text-shadow:0 1px 3px rgba(0,0,0,.55)}\n.res-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:9px;width:100%;max-width:720px;flex:0 0 auto}\n.res-card{position:relative;aspect-ratio:3/4.1;border-radius:5px;background:#fff;box-shadow:0 4px 12px rgba(60,90,140,.28);display:flex;flex-direction:column;align-items:center;justify-content:flex-start;padding:14px 4px 5px;overflow:hidden;border:1px solid #e3ebf5}\n.res-card::before{content:\"📎\";position:absolute;left:3px;top:1px;font-size:11px;transform:rotate(-25deg);opacity:.8;z-index:3}\n.res-card .res-mark{position:relative;z-index:1;width:60%;aspect-ratio:1;border:2px solid rgba(120,180,230,.6);border-radius:50%;display:flex;align-items:center;justify-content:center;margin:2px 0 5px;font-size:22px;color:#7fb8e6;flex:none}\n.res-card .res-mark::before{content:\"⊕\";line-height:1}\n.res-card.r2{background:linear-gradient(160deg,#fff,#e8f3ff);border-color:#bcd8f5}\n.res-card.r3{background:linear-gradient(160deg,#fff,#f0e6ff);border-color:#d3b8f5}\n.res-card.r4{background:linear-gradient(160deg,#fffdf0,#ffe6a8);border-color:#f0cf72;box-shadow:0 0 16px rgba(255,196,0,.45)}\n.res-card.r4 .res-mark,.res-card.r4::after{border-color:rgba(230,170,40,.7);color:#d99a00}\n.res-card.r5{background:linear-gradient(120deg,#fff0f3,#fff7e0,#e6fbf1,#e6f5ff,#f4ecff,#fff0f3);background-size:300% 300%;animation:rainbow 4s linear infinite;border-color:#fff;box-shadow:0 0 20px rgba(255,255,255,.95),0 0 28px rgba(160,110,240,.6)}\n.newtag{position:absolute;left:0;top:0;background:linear-gradient(90deg,#ff5f9e,#ff9ec4);color:#fff;font-size:9px;font-weight:900;letter-spacing:.5px;padding:2px 7px 2px 5px;border-radius:0 0 7px 0;transform:skewX(-6deg);box-shadow:1px 2px 4px rgba(120,40,80,.25);z-index:2}\n.res-name{position:relative;z-index:2;font-size:12px;font-weight:900;line-height:1.2;text-align:center;color:#233c5a;word-break:break-all;margin-top:2px;text-shadow:0 1px 0 rgba(255,255,255,.9);padding:0 2px}\n.res-badge{position:relative;z-index:2;font-size:9px;font-weight:900;line-height:1;border-radius:999px;padding:2px 6px;color:#fff;background:#ff5f9e;margin-top:2px}\n.res-badge.lim{background:linear-gradient(90deg,#ff4d6d,#b56cff,#4cc9f0)}\n.res-plate{position:relative;z-index:2;margin-top:auto;width:100%;background:linear-gradient(180deg,#2e4a74,#1b2b49);border-radius:3px;color:#fff;text-align:center;font-size:12px;letter-spacing:-1px;line-height:1.4;padding:1px 0 2px}\n.res-foot{display:flex;flex-direction:column;align-items:center;gap:8px;flex:0 0 auto}\n.res-remain{font-size:12px;font-weight:800;color:#cfe6ff;text-shadow:0 1px 3px rgba(0,0,0,.6)}\n.res-btns{display:flex;gap:14px;width:min(94vw,520px);justify-content:space-between}\n.res-btn{flex:1;min-width:0;padding:12px 6px;border:0;font-size:16px;font-weight:900;letter-spacing:2px;cursor:pointer;clip-path:polygon(10% 0,100% 0,90% 100%,0 100%);transition:filter .15s,transform .15s}\n.res-btn:hover{filter:brightness(1.06);transform:translateY(-2px)}\n.res-btn:active{transform:translateY(1px)}\n.res-btn.confirm{background:linear-gradient(180deg,#43c1fa,#0a90d8);color:#fff;box-shadow:inset 0 -3px 0 rgba(0,60,120,.25)}\n.res-btn.again{background:linear-gradient(180deg,#ffdc63,#ffb500);color:#5b3b00;box-shadow:inset 0 -3px 0 rgba(140,90,0,.22)}\n.res-point{position:absolute;right:10px;bottom:8px;z-index:3;background:linear-gradient(135deg,#2e5f86,#17446a);color:#eaf6ff;border:1px solid rgba(255,255,255,.5);border-radius:6px;padding:5px 9px;font-size:10px;font-weight:800;box-shadow:0 3px 10px rgba(10,40,70,.35)}\n@media(max-width:680px){.wrap{padding:0 10px}.ba-title{font-size:16px}.res-pill{font-size:11px;padding:4px 8px}.res-pill.icon-only{display:none}.ba-rail{width:78px}.ba-stage{min-height:340px}.rank-mini .rm-t{font-size:10px}.bag-list{grid-template-columns:1fr}}\n@media(max-width:430px){.res-title{font-size:17px}.res-grid{gap:5px}.res-name{font-size:10px}.res-plate{font-size:10px}.res-btn{font-size:14px;letter-spacing:1px;padding:10px 4px}.res-remain{font-size:11px}.rec-btn{min-width:96px;padding:10px 12px}}\n#switch{position:fixed;inset:0;z-index:65;background:rgba(8,26,50,.55);display:flex;align-items:center;justify-content:center;padding:20px;backdrop-filter:blur(3px)}\n#toast{position:fixed;left:50%;top:70px;transform:translateX(-50%);z-index:95;background:rgba(18,58,99,.95);border:1px solid #7fd0f5;border-radius:999px;padding:9px 18px;font-size:13px;font-weight:800;color:#d9f2ff;opacity:0;transition:opacity .25s;white-space:nowrap}\n#toast.on{opacity:1}\n#errbar{display:none;background:rgba(180,30,40,.92);color:#fff;font-size:12px;padding:8px 14px;text-align:center;position:fixed;left:0;right:0;top:0;z-index:99}\n\n.res-pill button{font:inherit}\n.ico-bolt{display:inline-block;width:11px;height:14px;background:#37c46b;clip-path:polygon(50% 0,15% 55%,45% 55%,30% 100%,85% 42%,52% 42%,72% 0)}\n.ico-gem{display:inline-block;width:12px;height:14px;background:linear-gradient(145deg,#7ff0e0,#1a9fd8);clip-path:polygon(50% 0,100% 38%,50% 100%,0 38%);box-shadow:0 0 6px rgba(80,200,230,.7)}\n.pk-opt{user-select:none}\n\n.nick{background:#eef4fb;border:1px solid #d6e4f2;border-radius:999px;padding:5px 12px;font-size:12px;font-weight:800;color:#3a6a9c}\n.up{display:inline-flex;align-items:center;gap:5px;border-radius:999px;padding:4px 10px;font-size:11px;font-weight:800;color:#fff;background:rgba(30,70,110,.85);white-space:nowrap}\n.up.s3{border:1px solid #bcd8f5;color:#dcefff}\n.up.s4{border:1px solid #ffd36e;color:#fff2c8}\n.up.s5{background:linear-gradient(90deg,#ff8fc0,#ffd36e,#7ee0c8);color:#5a2a48}\n.up .badge{font-size:10px;font-weight:900;opacity:.95}\n\n</style>\n</head>\n<body>\n<div id=\"errbar\"></div>\n\n<!-- 首次进入：取用户名 -->\n<div id=\"nameGate\" hidden>\n  <div class=\"ng-box\">\n    <h3>欢迎来到招募</h3>\n    <p>请先为自己取一个名字<br>将用于招募签名与记录显示</p>\n    <input id=\"ngInput\" maxlength=\"20\" placeholder=\"输入你的用户名\" autocomplete=\"off\">\n    <button onclick=\"saveName()\">确定，开始招募</button>\n  </div>\n</div>\n\n<div class=\"wrap\">\n  <div class=\"ba-top\">\n    <button class=\"ba-back\" id=\"backBtn\" onclick=\"goHome()\">‹</button>\n    <div class=\"ba-title\">招募成员<span class=\"ba-help\">?</span></div>\n    <div class=\"ba-res\">\n      <span class=\"res-pill energy\"><span class=\"ic ico-bolt\"></span>574/160</span>\n      <span class=\"res-pill\"><span class=\"ic ico-gem\"></span><span id=\"stoneNum\">…</span></span>\n      <button class=\"res-pill icon-only\" title=\"设置\" onclick=\"openBag()\">⚙</button>\n      <button class=\"res-pill icon-only\" title=\"返回顶部\" onclick=\"window.scrollTo(0,0)\">⌂</button>\n    </div>\n  </div>\n\n  <div id=\"annBar\" hidden><span class=\"annIcon\">公告</span><span id=\"annText\"></span></div>\n\n  <div style=\"display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap\">\n    <span class=\"nick\" id=\"nick\">…</span>\n    <button class=\"mini\" id=\"signBtn\" onclick=\"signin()\">每日签到 +24000</button>\n    <span class=\"point-pill\">🎯 招募点数 <b id=\"sparkTxt\">0 / 200</b></span>\n  </div>\n\n  <div id=\"home\">\n    <div class=\"rank-entry\">\n      <div class=\"rank-mini rm-earn\" onclick=\"openRanks('earn')\"><div class=\"rm-ico\">💰</div><div class=\"rm-t\">今日赚钱榜</div><div class=\"rm-top\" id=\"rmEarn\">加载中…</div></div>\n      <div class=\"rank-mini rm-draw\" onclick=\"openRanks('draw')\"><div class=\"rm-ico\">🎴</div><div class=\"rm-t\">今日抽卡榜</div><div class=\"rm-top\" id=\"rmDraw\">加载中…</div></div>\n      <div class=\"rank-mini rm-lucky\" onclick=\"openRanks('lucky')\"><div class=\"rm-ico\">🍀</div><div class=\"rm-t\">今日欧皇榜</div><div class=\"rm-top\" id=\"rmLucky\">加载中…</div></div>\n    </div>\n    <div class=\"ba-main\">\n      <div class=\"ba-rail\" id=\"poolList\"></div>\n      <div class=\"ba-stage\" id=\"homeStage\">\n        <div class=\"bgart\"></div>\n        <div class=\"hero hero-word\">招募</div>\n        <div class=\"cap\">\n          <span class=\"up-badge\">招募概率 UP!</span>\n          <div class=\"up-char\"><div class=\"up-avatar\">★</div><div class=\"info\"><div class=\"nm\">选择左侧卡池</div><div class=\"cv\">点击 banner 进入招募</div></div></div>\n        </div>\n      </div>\n    </div>\n    <div class=\"foot-links\"><span onclick=\"openBag()\">我的背包</span><span class=\"mg-entry\" onclick=\"openMini()\">🎮 小游戏赚石头</span><span onclick=\"openRanks('earn')\">今日榜单</span></div>\n  </div>\n\n  <div id=\"gacha\" style=\"display:none\">\n    <div class=\"ba-main\">\n      <div class=\"ba-rail\" id=\"gachaRail\"></div>\n      <div class=\"ba-stage\" id=\"banner\">\n        <div class=\"bgart\" id=\"bannerBg\"></div>\n        <div class=\"hero\" id=\"bannerHero\">🌸</div>\n        <div class=\"cap\">\n          <span class=\"up-badge\">招募概率 UP!</span>\n          <div class=\"up-char\"><div class=\"up-avatar\" id=\"bannerAvatar\">★</div><div class=\"info\"><div class=\"nm\" id=\"bannerName\">招募</div><div class=\"cv\" id=\"bannerTime\">当期卡池</div><div class=\"st\" id=\"bannerStars\">★★★</div></div></div>\n          <div class=\"stage-bups\" id=\"bannerUps\"></div>\n        </div>\n      </div>\n    </div>\n    <div id=\"upPicker\" hidden></div>\n    <div class=\"info-box\" id=\"infoBox\"></div>\n    <div class=\"ba-bar\">\n      <div class=\"pname\">📋 <span id=\"chip\" onclick=\"openSwitch()\" style=\"cursor:pointer\">卡池</span> <span class=\"sr\">▾</span></div>\n      <div class=\"spacer\"></div>\n      <button class=\"selmem\" onclick=\"openSwitch()\">选择成员</button>\n      <button class=\"rec-btn blue\" id=\"b1\" onclick=\"ask(1)\">招募1次<small>120 💠</small></button>\n      <button class=\"rec-btn gold\" id=\"b10\" onclick=\"ask(10)\">招募10次<small>1,200 💠</small></button>\n    </div>\n    <p class=\"tip\">十连保底：至少九白一蓝（必出 ≥1 张 2★）　·　概率与扣费均由服务端计算</p>\n  </div>\n</div>\n\n<div class=\"modal\" id=\"confirm\" hidden>\n  <div class=\"box\">\n    <div class=\"dlg-head\">通知<button class=\"dlg-x\" onclick=\"closeConfirm()\">×</button></div>\n    <div class=\"pad\"><p id=\"confirmTxt\"></p><div class=\"row\"><button class=\"b-no\" onclick=\"closeConfirm()\">取消</button><button class=\"b-ok\" onclick=\"doDraw()\">确认</button></div></div>\n  </div>\n</div>\n\n<div id=\"switch\" hidden>\n  <div class=\"box pad\">\n    <div class=\"dlg-head\" style=\"margin:-18px -18px 14px\">切换卡池<button class=\"dlg-x\" onclick=\"closeSwitch()\">×</button></div>\n    <p style=\"font-size:12px;color:#6b86a3;margin:0 0 12px\">显示当前开启中的所有卡池</p>\n    <div id=\"switchList\" style=\"display:flex;flex-direction:column;gap:8px;margin-bottom:14px\"></div>\n    <button class=\"b-no\" style=\"width:100%;border:none;border-radius:10px;padding:10px;cursor:pointer\" onclick=\"closeSwitch()\">关闭</button>\n  </div>\n</div>\n\n<div id=\"bag\" hidden onclick=\"if(event.target===this)closeBag()\">\n  <div class=\"bag-box\">\n    <div class=\"bag-head\"><h3>我的背包</h3><button class=\"mini\" onclick=\"closeBag()\">关闭 ✕</button></div>\n    <div class=\"bag-stats\" id=\"bagStats\">加载中…</div>\n    <div class=\"bag-list\" id=\"bagList\"></div>\n    <div class=\"bag-foot\">\n      <button class=\"b-ok\" onclick=\"exportBag('txt')\">导出 TXT</button>\n      <button class=\"b-ok\" onclick=\"exportBag('json')\">导出 JSON</button>\n      <button class=\"b-no\" onclick=\"refreshBag()\">刷新</button>\n    </div>\n  </div>\n</div>\n\n<div id=\"mini\" class=\"modal\" hidden onclick=\"if(event.target===this)closeMini()\">\n  <div class=\"box mg-box\">\n    <h3>🎮 小游戏 · 赚石头</h3>\n    <p style=\"font-size:11px;margin-bottom:12px\">每通过一次获得 <b style=\"color:#0a9d5a\">600 stones</b>，不限次数</p>\n    <div class=\"mg-tabs\">\n      <button class=\"on\" data-g=\"rps\" onclick=\"mgSwitch('rps')\">✊ 猜拳</button>\n      <button data-g=\"flip\" onclick=\"mgSwitch('flip')\">🃏 翻牌</button>\n      <button data-g=\"dice\" onclick=\"mgSwitch('dice')\">🎲 掷骰</button>\n    </div>\n    <div class=\"mg-stage\" id=\"mgStage\"></div>\n    <div class=\"row\" style=\"margin-top:14px\"><button class=\"mini\" style=\"width:100%\" onclick=\"closeMini()\">关闭 ✕</button></div>\n  </div>\n</div>\n<div id=\"mgReward\" class=\"mg-reward\">+600 stones</div>\n\n<!-- 今日榜单 -->\n<div id=\"ranks\" class=\"modal\" hidden onclick=\"if(event.target===this)closeRanks()\">\n  <div class=\"box rank-box\">\n    <h3>今日榜单</h3>\n    <p style=\"font-size:11px;color:#8a97ad;margin:0 0 12px\" id=\"rankDate\">—</p>\n    <div class=\"rank-tabs\">\n      <button class=\"on\" data-k=\"earn\" onclick=\"rankTab('earn')\">💰 赚钱</button>\n      <button data-k=\"draw\" onclick=\"rankTab('draw')\">🎴 抽卡</button>\n      <button data-k=\"lucky\" onclick=\"rankTab('lucky')\">🍀 欧皇</button>\n    </div>\n    <div class=\"rank-list\" id=\"rankList\"></div>\n    <div class=\"rank-me\" id=\"rankMe\"></div>\n    <div class=\"row\" style=\"margin-top:12px\"><button class=\"mini\" style=\"width:100%\" onclick=\"closeRanks()\">关闭 ✕</button></div>\n  </div>\n</div>\n\n<div id=\"stage\" hidden>\n  <div class=\"layer\" id=\"black\" hidden>\n    <div class=\"load-emblem\"><div class=\"ring\"></div><div class=\"ring2\"></div><div class=\"core\">✦</div></div>\n    <div class=\"load-txt\">招 募 中</div>\n  </div>\n  <div class=\"layer\" id=\"board\" hidden>\n    <div class=\"reveal-aura blue\" id=\"revealAura\"></div>\n    <div class=\"sign-scene\">\n      <div class=\"sign-portraits\"><div class=\"pt\">🌸</div><div class=\"pt r\">🌸</div></div>\n      <div class=\"board-paper\">\n        <div class=\"bp-label\">招 募 记 录</div>\n        <svg id=\"signSvg\" viewBox=\"0 0 600 120\" preserveAspectRatio=\"none\"><path id=\"signPath\" d=\"\"></path></svg>\n        <div class=\"bp-foot\"><div id=\"signFoot\" style=\"opacity:0\">签署：<span id=\"signWho\">玩家</span>　<span id=\"signDate\"></span></div><div class=\"seal\">学园都市<br>招募局</div></div>\n      </div>\n      <div class=\"sign-say\">请 签 字 批 准 ！</div>\n      <div class=\"bp-tip\">按住白板拖动签字 · 签完自动进入招募　｜　<button class=\"mini\" onclick=\"skipSign()\">跳过签名</button></div>\n    </div>\n  </div>\n  <div class=\"layer\" id=\"grid-layer\" hidden><div id=\"grid\"></div></div>\n  <div id=\"b2g\" hidden>\n    <div class=\"b2g-rings\"></div><div class=\"b2g-core\"></div><div class=\"b2g-burst\"></div>\n    <div class=\"b2g-word\">蓝 转 彩 ！</div>\n  </div>\n  <button id=\"skipBtn\" class=\"skip-btn\" onclick=\"skipShow()\" hidden>跳过 ≫</button>\n  <div class=\"layer\" id=\"showcase\" hidden>\n    <div class=\"sc-card\" id=\"scCard\">\n      <div class=\"sc-art\" id=\"scArt\"></div>\n      <div class=\"sc-foot\"><div class=\"sc-name\" id=\"scName\"></div><div class=\"sc-stars\" id=\"scStars\"></div><div class=\"sc-up\" id=\"scUp\">UP</div></div>\n    </div>\n    <div class=\"sc-count\" id=\"scCount\"></div>\n    <div class=\"sc-tip\" id=\"scTip\">点击任意处继续 ▸</div>\n  </div>\n  <div id=\"flash\"><div class=\"big\" id=\"flashName\">★4</div><div class=\"cap\">新品登场</div></div>\n  <div class=\"layer\" id=\"starShow\" hidden>\n    <div class=\"ss-inner\">\n      <div class=\"ss-label\" id=\"ssLabel\">彩 卡 登 场</div>\n      <div class=\"ss-card\"><div class=\"ss-art\" id=\"ssArt\"></div><div class=\"ss-foot\"><div class=\"n\" id=\"ssName\"></div><div class=\"s\" id=\"ssStars\">★★★★</div><div class=\"ss-up\" id=\"ssUp\">UP</div></div></div>\n      <div class=\"ss-count\" id=\"ssCount\"></div>\n      <div class=\"ss-tip\">点击任意处继续 ▸</div>\n    </div>\n  </div>\n<div class=\"layer\" id=\"finish\" hidden>\n  <div class=\"res-screen\">\n    <div class=\"res-head\"><div class=\"res-title\">特 别 招 募 ！</div><div class=\"res-sub\" id=\"sumTxt\"></div></div>\n    <div class=\"res-grid\" id=\"resultGrid\"></div>\n    <div class=\"res-foot\"><div class=\"res-remain\" id=\"resRemain\"></div>\n      <div class=\"res-btns\"><button class=\"res-btn confirm\" onclick=\"closeStage()\">确 认</button><button class=\"res-btn again\" onclick=\"closeStage();ask(10)\">再 来 一 次</button></div>\n    </div>\n    <div class=\"res-point\" id=\"resPoint\"></div>\n  </div>\n</div>\n</div>\n<div id=\"toast\"></div>\n\n<script>\nconst $ = s => document.querySelector(s);\nconst esc = s => String(s??'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\nconst sleep = ms => new Promise(r => setTimeout(r, ms));\nconst STARS = {1:'★',2:'★★',3:'★★★',4:'★★★★',5:'★★★★★'};\n// 星级配色：1★白 / 2★蓝 / 3★紫 / 4★红 / 5★彩色（5★ 用彩虹渐变文字，见 .rainbow-text）\nconst STAR_COLOR = ['','#ffffff','#4a9eff','#a970ff','#ff4d4f','#ffffff'];\n// 星级文字：5★ 输出彩虹渐变 span，其余沿用纯色\nfunction starSpan(star){ return star===5?`<span class=\"rainbow-text\">${STARS[5]}</span>`:(STARS[star]||''); }\n// 非 5★ 使用纯色，5★ 交给渐变类，避免 inline color 覆盖渐变\nfunction starColorStyle(star){ return star===5?'':'style=\"color:'+STAR_COLOR[star]+'\"'; }\nfunction starColorValue(star){ return star===5?STAR_COLOR[1]:STAR_COLOR[star]; }\nlet pools = [], me = null, cur = null, busy = false, pending = 1, cdTimer = null, selectedUp = '';\n\nfunction toast(t){ const e=$('#toast'); e.textContent=t; e.classList.add('on'); clearTimeout(e._t); e._t=setTimeout(()=>e.classList.remove('on'),1900); }\nfunction showErr(msg){ const e=$('#errbar'); e.textContent='⚠ '+msg; e.style.display='block'; }\nasync function api(path, opts={}){\n  const res = await fetch(path, Object.assign({headers:{'Content-Type':'application/json'}}, opts));\n  const data = await res.json().catch(()=>({}));\n  if(!res.ok) throw new Error(data.error || ('请求失败 '+res.status));\n  return data;\n}\nfunction todayStr(){ const d=new Date(Date.now()+8*3600000); return d.toISOString().slice(0,10); }\n\n/* ---- 我的背包 ---- */\nlet bagItems=[], bagGroups=[];\nasync function openBag(){ $('#bag').hidden=false; await refreshBag(); }\nfunction closeBag(){ $('#bag').hidden=true; bagItems=[]; bagGroups=[]; }\n// ESC 关闭背包（以及确认框、切换卡池层）\ndocument.addEventListener('keydown',e=>{\n  if(e.key!=='Escape') return;\n  if(!$('#bag').hidden) closeBag();\n  else if(!$('#mini').hidden) closeMini();\n  else if(!$('#ranks').hidden) closeRanks();\n  else if(!$('#switch').hidden) closeSwitch();\n  else if(!$('#confirm').hidden) closeConfirm();\n});\nasync function refreshBag(){\n  try{\n    const d=await api('/api/inventory');\n    bagItems=d.items||[];\n    bagGroups=d.grouped||[];\n    const b=d.byStar||{};\n    $('#bagStats').textContent=`共 ${d.count} 张 · ${bagGroups.length} 种角色　★5×${b[5]||0} ★4×${b[4]||0} ★3×${b[3]||0} ★2×${b[2]||0} ★1×${b[1]||0}`;\n    // 按角色名合并显示：每种角色一条，显示张数；点\"展开\"可逐张删除\n    $('#bagList').innerHTML=bagGroups.map((g,i)=>\n      `<div class=\"bag-item\"><div onclick=\"toggleBagGroup(${i})\" style=\"cursor:pointer;flex:1;min-width:0\">`+\n      `<div class=\"n\">${esc(g.name)}${g.is_up?' <span style=\"color:#c2185b\">UP</span>':''} <span style=\"color:#0a9d5a;font-size:11px\">×${g.count}</span></div>`+\n      `<div class=\"m\"><span class=\"star\" ${starColorStyle(g.star)}>${starSpan(g.star)}${g.star===5?' 限定':''}</span> · ${esc(g.pool_name||'')} · <span class=\"exp-hint\">展开 ▾</span></div></div>`+\n      `<button class=\"del\" onclick=\"toggleBagGroup(${i})\">管理</button></div>`+\n      `<div class=\"bag-detail\" id=\"bgd${i}\" hidden></div>`\n    ).join('')||'<div style=\"grid-column:1/-1;text-align:center;color:#7a89a5;padding:30px 0\">背包还是空的，去抽卡吧</div>';\n  }catch(e){ toast(e.message); }\n}\nfunction toggleBagGroup(i){\n  const box=$('#bgd'+i); if(!box) return;\n  const open=box.hidden;\n  document.querySelectorAll('.bag-detail').forEach(x=>x.hidden=true);\n  box.hidden=!open;\n  if(!open) return;\n  const g=bagGroups[i];\n  // 该角色的所有单张 id：从 items 中按 名字+星级+UP 匹配\n  const ids=bagItems.filter(r=>r.name===g.name&&r.star===g.star&&!!r.is_up===!!g.is_up);\n  box.innerHTML=ids.map(r=>\n    `<div class=\"bag-sub\"><span>${esc(r.name)} · ${new Date(r.created_at+8*3600000).toISOString().slice(0,16).replace('T',' ')}</span>`+\n    `<button class=\"del\" onclick=\"delBagItem(${r.id})\">删除</button></div>`\n  ).join('');\n}\nasync function delBagItem(id){\n  if(!confirm('确定删除这张角色卡？删除后不可恢复。')) return;\n  try{ await api('/api/inventory/'+id,{method:'DELETE',body:'{}'}); toast('已删除'); await refreshBag(); }\n  catch(e){ toast(e.message); }\n}\nfunction exportBag(fmt){\n  const a=document.createElement('a');\n  a.href='/api/inventory/export?format='+fmt;\n  a.download='';\n  document.body.appendChild(a); a.click(); a.remove();\n  toast('已导出 '+fmt.toUpperCase());\n}\nfunction remainText(endAt){\n  let ms=endAt-Date.now(); if(ms<=0) return '已结束';\n  const d=Math.floor(ms/86400000); ms%=86400000;\n  const h=Math.floor(ms/3600000); ms%=3600000;\n  const m=Math.floor(ms/60000), s=Math.floor(ms%60000/1000);\n  return `剩余 ${d}天 ${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;\n}\n\nfunction renderTop(){\n  if(!me) return;\n  $('#stoneNum').textContent = me.infinite?'∞':me.stones.toLocaleString();\n  $('#nick').textContent = me.nickname;\n  $('#sparkTxt').textContent = '招募点数 '+me.spark+' / 200'+(me.totalPulls>=200?'（可兑换）':'');\n  const done = me.signDate === todayStr();\n  $('#signBtn').disabled = done;\n  $('#signBtn').textContent = done ? '今日已签到' : '每日签到 +24000';\n}\nasync function signin(){\n  try{\n    const d = await api('/api/auth/signin',{method:'POST',body:'{}'});\n    me = d.profile; renderTop();\n    toast(d.ok ? '+'+d.bonus+' stones' : d.message);\n  }catch(e){ toast(e.message); }\n}\n\nfunction upsHtml(p){\n  return (p.ups||[]).slice(0,2).map(u=>`<span class=\"up s${u.star}\"><span class=\"badge ${Number(u.star)===5?'rainbow-text':''}\">${u.star}★UP</span>${esc(u.name||'')}</span>`).join('');\n}\nfunction railHero(p){\n  if(p.type==='festival') return '✦';\n  if(p.type==='archive') return '❀';\n  return '★';\n}\nfunction activeCard(p){\n  const cls = p.type==='festival'?'festival':(p.type==='archive'?'archive':'normal');\n  const up=(p.ups&&p.ups[0])?p.ups[0]:null;\n  const starlab=up?('★'+(up.star||4)):'';\n  return `<div class=\"rail-item ${cls}\" data-end=\"${p.endAt}\" onclick=\"enter('${p.id}')\"><div class=\"hero\">${railHero(p)}</div><div class=\"starlab\">${starlab}</div><div class=\"lab\">${esc(p.name)}</div></div>`;\n}\nfunction readyRail(type){\n  const archive=type==='archive';\n  return `<div class=\"rail-item ${archive?'archive':'normal'} dis\"><div class=\"hero\">${archive?'❀':'★'}</div><div class=\"lab\">卡池未定</div></div>`;\n}\nfunction renderHome(){\n  if(pools.length){\n    $('#poolList').innerHTML = pools.map(activeCard).join('');\n  }else{\n    $('#poolList').innerHTML = readyRail('normal')+readyRail('archive');\n  }\n  startCountdown();\n}\nfunction startCountdown(){ clearInterval(cdTimer); cdTimer=setInterval(()=>{\n  document.querySelectorAll('[data-end]').forEach(el=>el.title=remainText(Number(el.dataset.end)));\n},1000); }\n\nfunction enter(id){\n  const p=pools.find(x=>x.id===id);\n  if(!p){ toast('该卡池当前未开放'); return; }\n  cur=p;\n  selectedUp = (p.selectUp && p.ups && p.ups.length) ? (p.ups[0].name||'') : '';\n  $('#home').style.display='none'; $('#gacha').style.display='block'; renderGacha(); window.scrollTo(0,0);\n}\nfunction chooseUp(name){ selectedUp=name; renderUpPicker(); toast('已选择 UP：'+name+'，概率将提升'); }\nfunction renderUpPicker(){\n  const box=$('#upPicker');\n  if(!cur || !cur.selectUp || !cur.ups || cur.ups.length<2){ box.hidden=true; box.innerHTML=''; return; }\n  box.hidden=false;\n  const opts=cur.ups.slice(0,2).map(u=>{\n    const nm=u.name||'';\n    return `<button type=\"button\" class=\"pk-opt ${nm===selectedUp?'on':''}\" onclick=\"chooseUp('${esc(nm).replace(/'/g,\"\\\\'\")}')\"><span class=\"s\">${u.star}★ UP</span>${esc(nm)}</button>`;\n  }).join('');\n  box.innerHTML=`<div class=\"pk-title\">${cur.type==='festival'?'周年庆':'档案'}招募 · <b>从两位 UP 中选一位提升概率</b>（${cur.upRate} 概率定向）</div><div class=\"pk-row\">${opts}</div>`;\n}\nfunction goHome(){\n  if(busy){ toast('演出进行中，暂不可返回'); return; }\n  $('#gacha').style.display='none'; $('#home').style.display='block'; renderHome(); window.scrollTo(0,0);\n}\nfunction renderGachaRail(){\n  $('#gachaRail').innerHTML = pools.map(p=>{\n    const cls=p.type==='festival'?'festival':(p.type==='archive'?'archive':'normal');\n    const on=p.id===cur.id?' on':'';\n    const up=(p.ups&&p.ups[0])?p.ups[0]:null;\n    return `<div class=\"rail-item ${cls}${on}\" onclick=\"pick('${p.id}')\"><div class=\"hero\">${railHero(p)}</div><div class=\"starlab\">${up?('★'+(up.star||4)):''}</div><div class=\"lab\">${esc(p.name)}</div></div>`;\n  }).join('');\n}\nfunction renderGacha(){\n  if(!cur||!me) return;\n  renderGachaRail();\n  $('#chip').textContent = cur.name;\n  $('#bannerName').textContent = cur.name;\n  $('#bannerTime').textContent = '当期卡池 · '+remainText(cur.endAt);\n  $('#bannerBg').classList.toggle('fes', cur.type==='festival');\n  const up=(cur.ups&&cur.ups[0])?cur.ups[0]:null;\n  $('#bannerStars').textContent = up?('★'.repeat(Number(up.star)||3)):'★★★';\n  const heroCh=(up&&up.name)?up.name:'';\n  $('#bannerHero').textContent = heroCh ? heroCh.slice(0,2) : cur.name.slice(0,2);\n  $('#bannerAvatar').textContent = heroCh?heroCh.slice(0,1):'★';\n  $('#bannerUps').innerHTML = upsHtml(cur);\n  renderUpPicker();\n  const pit = me.pity[cur.type] || 0;\n  const isFes = cur.type==='festival';\n  const fesLine = isFes ? `　｜　<b style=\"color:#d98f00\">周年庆：4★ 概率翻倍</b>` : '';\n  const pickLine = cur.selectUp ? `　｜　已定向 UP：<b>${esc(selectedUp||'—')}</b>` : '';\n  const r5Line = (cur.rates.r5&&cur.rates.r5!=='0.000%')?`<br><span class=\"rainbow-text\" style=\"font-weight:800\">★5</span> 限定 <b>${cur.rates.r5}</b>　｜　5★ 必为管理员指定的限定/5★角色` : '';\n  $('#infoBox').innerHTML =\n    `4★ <b>${cur.rates.r4}</b>　3★ <b>${cur.rates.r3}</b>　2★ <b>${cur.rates.r2}</b>　1★ <b>${cur.rates.r1}</b>${fesLine}${r5Line}<br>`+\n    `连续 100 抽未出 UP 则第 100 抽必出彩　｜　200 抽天井　｜　十连保底：至少九白一蓝${pickLine}<br>`+\n    `距下次 UP 保底：<b>${100-pit}</b> 抽（仅抽到 UP 才重置 · 各池独立计）　｜　单抽 120 / 十连 1200 stones`;\n}\nfunction openSwitch(){\n  if(busy){ toast('演出进行中，暂不可切换'); return; }\n  $('#switchList').innerHTML = pools.map(p=>\n    `<button class=\"${p.id===cur.id?'b-ok':'b-no'}\" style=\"border:none;border-radius:10px;padding:11px;cursor:pointer;font-size:13px\" onclick=\"pick('${p.id}')\">${esc(p.name)}　4★ ${p.rates.r4} / 3★ ${p.rates.r3}</button>`\n  ).join('') || '<p style=\"font-size:12px\">暂无可切换的当期卡池</p>';\n  $('#switch').hidden=false;\n}\nfunction pick(id){ cur=pools.find(p=>p.id===id)||cur; selectedUp=(cur.selectUp&&cur.ups&&cur.ups.length)?(cur.ups[0].name||''):''; closeSwitch(); renderGacha(); toast('已切换至 '+cur.name+'（pity 独立继承）'); }\nfunction closeSwitch(){ $('#switch').hidden=true; }\nfunction ask(n){\n  if(busy) return;\n  const cost = n===10?1200:120;\n  if(!me.infinite && me.stones < cost){ toast('stones 不足，请先签到'); return; }\n  pending=n; $('#confirmTxt').textContent=`将消耗 ${cost} stones 进行 ${n} 回招募，是否继续？`; $('#confirm').hidden=false;\n}\nfunction closeConfirm(){ $('#confirm').hidden=true; }\nfunction setBusy(v){\n  busy=v; $('#b1').disabled=v; $('#b10').disabled=v; $('#chip').disabled=v; $('#backBtn').disabled=v;\n}\nasync function doDraw(){\n  closeConfirm();\n  if(busy) return;\n  setBusy(true);\n  try{\n    const d = await api('/api/gacha/draw',{method:'POST',body:JSON.stringify({poolId:cur.id,count:pending,selectedUp:selectedUp})});\n    me = d.profile; renderTop();\n    $('#signWho').textContent = me.nickname;\n    await play(d.results, d.cost, d);\n  }catch(e){ toast(e.message); }\n  finally{ setBusy(false); renderGacha(); }\n}\n\nfunction show(id){ $('#'+id).hidden=false; }\nfunction hide(id){ $('#'+id).hidden=true; }\n\n/* ---- 可跳过的演出控制 ---- */\nlet skipReveal=false, activeSkips=new Set();\nfunction wait(ms){\n  return new Promise(res=>{\n    if(skipReveal){ res(); return; }\n    let finished=false;\n    const done=()=>{ if(finished)return; finished=true; clearTimeout(t); activeSkips.delete(done); res(); };\n    const t=setTimeout(done,ms);\n    activeSkips.add(done);\n  });\n}\nfunction skipShow(){\n  if(skipReveal) return;\n  skipReveal=true;\n  const fns=[...activeSkips]; activeSkips.clear();\n  fns.forEach(f=>f());\n  hide('showcase'); hide('starShow'); hide('board');\n  if(window._skipB2G) window._skipB2G();\n  $('#flash').classList.remove('on');\n  // 一键展示所有卡面\n  document.querySelectorAll('#grid .card').forEach(c=>c.classList.add('flipped'));\n  $('#skipBtn').hidden=true;\n}\n// 结果页：逐张展示实际抽到的角色（蔚蓝档案风格），不再只给星级数量汇总\nfunction renderFinish(result, d, cost){\n  const grid=$('#resultGrid');\n  const n=Math.min(result.length||1,5);\n  grid.style.gridTemplateColumns='repeat('+n+',minmax(0,1fr))';\n  grid.style.maxWidth=Math.min(720,n*145)+'px';\n  grid.innerHTML=result.map(r=>{\n    const badge=r.star===5?'<div class=\"res-badge lim\">限定</div>':(r.isUp?'<div class=\"res-badge\">UP</div>':'');\n    // 底板是深色，星级需要显式着色：1白/2蓝/3紫/4红/5彩\n    const plateStars=r.star===5?starSpan(5):`<span style=\"color:${STAR_COLOR[r.star]}\">${STARS[r.star]}</span>`;\n    return `<div class=\"res-card r${r.star}\"><div class=\"newtag\">New</div><div class=\"res-mark\"></div><div class=\"res-name\">${esc(r.name)}</div>${badge}<div class=\"res-plate\">${plateStars}</div></div>`;\n  }).join('');\n  // 保留原有信息：卡池、消耗/余额、保底进度（只是不再做星级数量统计）\n  $('#sumTxt').innerHTML=\n    `卡池：${esc(d.poolName||'')}　｜　${d.infinite?'不限余额':'消耗 '+cost+' stones · 余额 '+(d.stones||0).toLocaleString()}`+\n    `<br>距下次 UP 保底：${100-(me.pity[cur.type]||0)} 抽（仅抽到 UP 才重置 · 各池独立计）`+\n    (me.spark===0 && me.totalPulls>0 ? '<br><b style=\"color:#c98a00\">招募点数已满，可兑换</b>':'');\n  const again=d.infinite?'∞':Math.floor((me.stones||0)/1200);\n  $('#resRemain').textContent=`剩余可再抽：${again} 回　·　每回 1200 stones`;\n  $('#resPoint').innerHTML=`招募点数 <b>${me.spark||0}</b>　·　累计 <b>${me.totalPulls||0}</b> 抽`;\n}\nasync function play(result, cost, d){\n  skipReveal=false; activeSkips.clear(); $('#skipBtn').hidden=false;\n  $('#stage').hidden=false;\n  show('black'); await wait(400); hide('black');\n  await signPhase(d.reveal, d.blueToGold); await backPhase(result); await flipPhase(result);\n  $('#flash').classList.remove('on'); $('#skipBtn').hidden=true;\n  renderFinish(result, d, cost);\n  show('finish');\n}\nfunction closeStage(){\n  skipReveal=true; activeSkips.clear(); $('#skipBtn').hidden=true;\n  $('#stage').hidden=true; hide('finish'); hide('grid-layer'); hide('showcase'); hide('starShow'); hide('board'); hide('b2g');\n  $('#grid').innerHTML=''; $('#flash').classList.remove('on'); window._skipStar=null; starSkipFn=null;\n}\nlet starResolve=null, starSkipFn=null;\nfunction skipStar(){ if(window._skipStar) window._skipStar(); else if(starSkipFn) starSkipFn(); else if(starResolve) starResolve(); }\nfunction showStarCard(r, idx, total){\n  return new Promise(resolve=>{\n    starResolve=resolve;\n    $('#ssArt').textContent = r.name;\n    $('#ssName').textContent = r.name;\n    $('#ssStars').innerHTML = starSpan(r.star) + (r.star===5?' 限定':(r.isUp?' UP':''));\n    $('#ssStars').style.color = starColorValue(r.star);\n    $('#ssUp').style.display = r.isUp?'block':'none';\n    $('#ssLabel').textContent = r.star===5?'限 定 登 场':'彩 卡 登 场';\n    $('#ssCount').textContent = `${r.star===5?'限定':'彩卡'} ${idx} / ${total}`;\n    show('starShow');\n    const inner=$('#starShow .ss-inner'); inner.style.animation='none'; void inner.offsetWidth; inner.style.animation='';\n    let finished=false;\n    const done=()=>{ if(finished)return; finished=true; hide('starShow'); activeSkips.delete(done); starResolve=null; starSkipFn=null; window._skipStar=null; resolve(); };\n    starSkipFn=done; window._skipStar=done; activeSkips.add(done);\n    $('#starShow').onclick=done; // 点击任意处继续（修复原 el 未定义的错误）\n  });\n}\n// 逐张特写：普通/蓝/紫卡的单独展示，光效朴素；点击继续或短暂自动\nfunction showShowcase(r, idx, total){\n  return new Promise(resolve=>{\n    const layer=$('#showcase');\n    layer.className='layer s'+r.star;\n    $('#scArt').textContent=r.name;\n    $('#scName').textContent=r.name;\n    $('#scStars').innerHTML=starSpan(r.star)+(r.isUp?' UP':'');\n    $('#scStars').style.color=starColorValue(r.star);\n    $('#scUp').style.display=r.isUp?'block':'none';\n    $('#scCount').textContent=`第 ${idx} / ${total} 张`;\n    $('#scTip').textContent='点击任意处继续 ▸';\n    show('showcase');\n    const card=$('#scCard'); card.style.animation='none'; void card.offsetWidth; card.style.animation='';\n    let finished=false;\n    const done=()=>{ if(finished)return; finished=true; clearTimeout(auto); activeSkips.delete(done); hide('showcase'); resolve(); };\n    activeSkips.add(done);\n    layer.onclick=done;\n    const auto=setTimeout(done, 1400); // 1.4 秒自动翻过，避免等待过久\n  });\n}\n/* 蓝转彩流畅过渡：蓝光旋转收束 → 中心爆闪 → 彩光扩散，可被跳过 */\nfunction blueToGoldAnim(){\n  return new Promise(resolve=>{\n    const box=$('#b2g'); box.hidden=false; box.style.transition='background .45s';\n    box.style.background='radial-gradient(circle at 50% 50%,rgba(120,210,255,.95),rgba(60,130,220,.85) 42%,rgba(28,66,140,.92))';\n    box.style.opacity='1';\n    const rings=$('#b2g .b2g-rings'), core=$('#b2g .b2g-core'), burst=$('#b2g .b2g-burst'), word=$('#b2g .b2g-word');\n    rings.style.transition='transform .6s cubic-bezier(.2,.8,.2,1),opacity .4s'; rings.style.transform=''; rings.style.opacity='1';\n    core.style.transform=''; burst.style.opacity='0'; burst.style.transform='scale(.2)'; word.style.opacity='0'; word.style.transform='scale(.86)';\n    let finished=false;\n    const finish=()=>{ if(finished)return; finished=true; activeSkips.delete(finish);\n      box.style.opacity='0'; setTimeout(()=>{box.hidden=true; resolve();}, skipReveal?0:420); };\n    activeSkips.add(finish);\n    const t1=setTimeout(()=>{ if(skipReveal)return; rings.style.transform='scale(.42) rotate(720deg)'; core.style.transform='scale(1.7)'; },680);\n    const t2=setTimeout(()=>{ if(skipReveal)return; burst.style.opacity='1'; burst.style.transform='scale(1.7)'; rings.style.opacity='0';\n      box.style.background='radial-gradient(circle at 50% 50%,#fff,rgba(255,226,160,.92) 34%,rgba(255,150,196,.82) 68%)'; },1320);\n    const t3=setTimeout(()=>{ if(skipReveal)return; word.style.opacity='1'; word.style.transform='scale(1.06)'; burst.style.opacity='0';\n      box.style.background='radial-gradient(circle at 50% 50%,rgba(255,246,210,.96),rgba(255,165,212,.72) 42%,rgba(150,205,255,.6) 72%,transparent)'; },1660);\n    const t4=setTimeout(finish,2500);\n    window._skipB2G=()=>{ clearTimeout(t1);clearTimeout(t2);clearTimeout(t3);clearTimeout(t4); finish(); };\n  });\n}\nlet signResolve=null;\nfunction skipSign(){ if(window._skipFinish) window._skipFinish(); else if(signResolve) signResolve(); }\nfunction signPhase(reveal, blueToGold){\n  return new Promise(resolve=>{\n    signResolve=resolve;\n    const aura=$('#revealAura'); aura.className='reveal-aura '+(reveal==='gold'?'gold':'blue');\n    const svg=$('#signSvg'), path=$('#signPath');\n    let pts=[], drawing=false, done=false;\n    path.setAttribute('d',''); $('#signFoot').style.opacity=0; $('#signDate').textContent=todayStr(); show('board');\n    const pos=e=>{const r=svg.getBoundingClientRect();return [(e.clientX-r.left)/r.width*600,(e.clientY-r.top)/r.height*120];};\n    const draw=()=>path.setAttribute('d',pts.length?'M '+pts.map(p=>p.join(' ')).join(' L '):'');\n    function finish(){ if(done)return; done=true; activeSkips.delete(finish); $('#signFoot').style.transition='opacity .3s'; $('#signFoot').style.opacity=1;\n      setTimeout(async ()=>{\n        hide('board');\n        if(blueToGold && !skipReveal){ await blueToGoldAnim(); }\n        signResolve=null; resolve();\n      },skipReveal?0:600); }\n    activeSkips.add(finish);\n    svg.onpointerdown=e=>{drawing=true;pts=[pos(e)];draw();try{svg.setPointerCapture(e.pointerId)}catch(_){}};\n    svg.onpointermove=e=>{if(!drawing)return;pts.push(pos(e));draw();};\n    svg.onpointerup=()=>{if(!drawing)return;drawing=false;if(pts.length>3)finish();};\n    svg.onpointercancel=()=>{drawing=false;};\n    window._skipFinish=finish;\n  });\n}\nasync function backPhase(result){\n  const g=$('#grid'); g.innerHTML='';\n  result.forEach((r,i)=>{\n    const d=document.createElement('div'); d.className='card q'+r.star; d.style.animationDelay=(i*0.07)+'s';\n    d.innerHTML=`<div class=\"inner\"><div class=\"face back\"><div class=\"bk-tag\"></div><div class=\"bk-ring\"></div><div class=\"bk-lines\"></div></div><div class=\"face front\"><div class=\"nm\">${esc(r.name)}</div><div class=\"st\" ${starColorStyle(r.star)}>${starSpan(r.star)}${r.star===5?' 限定':(r.isUp?' UP':'')}</div></div></div>`;\n    g.appendChild(d);\n  });\n  show('grid-layer');\n  if(skipReveal) return;\n  if(result.some(r=>r.star>=4)){ $('#flash').classList.add('on'); await wait(300); $('#flash').classList.remove('on'); }\n  await wait(700);\n}\nasync function flipPhase(result){\n  const cards=[...document.querySelectorAll('#grid .card')];\n  // 若已跳过：一键展示所有卡面，不再逐张演出\n  if(skipReveal){ cards.forEach(c=>c.classList.add('flipped')); return; }\n  const goldCards=result.filter(r=>r.star>=4).length;\n  let starNo=0;\n  // 按抽卡顺序逐张揭晓（第 1 张 → 第 10 张）\n  for(let i=0;i<result.length;i++){\n    if(skipReveal){ cards.forEach(c=>c.classList.add('flipped')); return; }\n    const card=cards[i], r=result[i]; card.classList.add('flipped');\n    if(r.star===3){ document.body.classList.add('shake'); setTimeout(()=>document.body.classList.remove('shake'),300); }\n    if(r.star>=4){\n      starNo++;\n      $('#flashName').textContent = r.star===5?'★5 限定':'★4'; $('#flash').classList.add('on'); await wait(1150); $('#flash').classList.remove('on');\n      if(skipReveal){ cards.forEach(c=>c.classList.add('flipped')); return; }\n      await showStarCard(r, starNo, goldCards); // 彩卡/限定专场：绚烂特效展示\n    } else {\n      await showShowcase(r, i+1, result.length); // 普通卡：单独特写，光效朴素\n    }\n  }\n  if(!skipReveal) await wait(300);\n}\n\nasync function loadAnnouncement(){\n  try{\n    const d=await api('/api/public/announcement');\n    const t=(d.text||'').trim();\n    const bar=$('#annBar');\n    if(t){ $('#annText').textContent=t; bar.hidden=false; }\n    else bar.hidden=true;\n  }catch(_){ $('#annBar').hidden=true; }\n}\n\n/* ---- 首次取用户名 ---- */\nasync function saveName(){\n  const v=$('#ngInput').value.trim();\n  if(!v){ toast('请输入用户名'); $('#ngInput').focus(); return; }\n  try{\n    const d=await api('/api/me',{method:'POST',body:JSON.stringify({nickname:v})});\n    me=d.profile; $('#nameGate').hidden=true; renderTop();\n    toast('欢迎，'+me.nickname+'！');\n    if(me.signDate!==todayStr()) setTimeout(()=>toast('每日签到已就绪，点右上角领取 24000 stones'),600);\n  }catch(e){ toast(e.message); }\n}\n$('#ngInput').addEventListener('keydown',e=>{ if(e.key==='Enter') saveName(); });\n\n/* ---- 小游戏：猜拳 / 翻牌 / 掷骰 ---- */\nlet mgGame='rps', mgBusy=false;\nconst RPS=['✊ 石头','✌️ 剪刀','🖐️ 布'];\nfunction openMini(){ if(!me||me.needsName){ $('#nameGate').hidden=false; return; } $('#mini').hidden=false; mgSwitch('rps'); }\nfunction closeMini(){ $('#mini').hidden=true; }\nfunction mgSwitch(g){\n  mgGame=g;\n  document.querySelectorAll('.mg-tabs button').forEach(b=>b.classList.toggle('on',b.dataset.g===g));\n  const st=$('#mgStage');\n  if(g==='rps'){\n    st.innerHTML=`<div class=\"mg-msg\">选一个，赢了得 <b>600 stones</b></div><div class=\"mg-choices\">`+\n      [0,1,2].map(i=>`<button onclick=\"mgRps(${i})\" title=\"${RPS[i]}\">${RPS[i].split(' ')[0]}</button>`).join('')+`</div><div class=\"mg-msg\" id=\"mgResult\">我出石头 / 剪刀 / 布，和你比～</div>`;\n  }else if(g==='dice'){\n    st.innerHTML=`<div class=\"mg-msg\">选一个点数（1-6），掷中得 <b>600 stones</b></div><div class=\"mg-choices\" style=\"gap:6px\">`+\n      [1,2,3,4,5,6].map(i=>`<button style=\"font-size:17px;width:44px;height:44px\" onclick=\"mgDice(${i})\">${i}</button>`).join('')+`</div><div class=\"mg-dice\" id=\"mgDiceFace\">🎲</div><div class=\"mg-msg\" id=\"mgResult\">选个点数开始</div>`;\n  }else if(g==='flip'){\n    mgFlipInit();\n  }\n}\nasync function mgReward(){\n  const e=$('#mgReward'); e.classList.add('on'); clearTimeout(e._t); e._t=setTimeout(()=>e.classList.remove('on'),1200);\n}\nasync function mgApply(d){\n  me=d.profile; renderTop(); await mgReward();\n}\nasync function mgRps(p){\n  if(mgBusy) return; mgBusy=true;\n  try{\n    const d=await api('/api/minigame/play',{method:'POST',body:JSON.stringify({game:'rps',choice:p})});\n    const r=d.detail||{};\n    $('#mgResult').innerHTML=`你出 ${RPS[p].split(' ')[0]}　我出 ${RPS[r.server].split(' ')[0]}　`+\n      (r.tie?'<b>平局</b>':(d.won?'<b class=\"win\">你赢了！+600 stones</b>':'<b class=\"lose\">我赢了，再来一次</b>'));\n    if(d.won) await mgApply(d);\n  }catch(e){ toast(e.message); }\n  finally{ mgBusy=false; }\n}\nasync function mgDice(guess){\n  if(mgBusy) return; mgBusy=true;\n  try{\n    const d=await api('/api/minigame/play',{method:'POST',body:JSON.stringify({game:'dice',guess})});\n    const r=d.detail||{};\n    $('#mgDiceFace').textContent=['','⚀','⚁','⚂','⚃','⚄','⚅'][r.point]||'🎲';\n    $('#mgResult').innerHTML=`你猜 ${guess}　掷出 ${r.point}　`+\n      (d.won?'<b class=\"win\">猜中了！+600 stones</b>':'<b class=\"lose\">没中，再来一次</b>');\n    if(d.won) await mgApply(d);\n  }catch(e){ toast(e.message); }\n  finally{ mgBusy=false; }\n}\n/* 翻牌：4对8张，全部配对成功即通关 */\nlet flipState={};\nfunction mgFlipInit(){\n  const emojis=['🌸','⭐','🍀','🎀'];\n  const deck=[...emojis,...emojis].sort(()=>Math.random()-.5);\n  flipState={deck,flipped:[],matched:new Set(),moves:0,busy:false,first:null,lock:false};\n  const st=$('#mgStage');\n  st.innerHTML=`<div class=\"mg-msg\">翻开卡片，配对成功得 <b>600 stones</b></div>`+\n    `<div class=\"mg-flip-grid\">`+deck.map((_,i)=>`<div class=\"mg-card\" id=\"fc${i}\" onclick=\"mgFlip(${i})\">?</div>`).join('')+`</div>`+\n    `<div class=\"mg-msg\" id=\"mgResult\">已翻 0 对　步数 0</div>`;\n}\nfunction mgFlip(i){\n  const s=flipState;\n  if(s.busy||s.lock||s.matched.has(i)||s.flipped.includes(i)) return;\n  const card=$('#fc'+i); card.textContent=s.deck[i]; card.classList.add('flipped'); s.flipped.push(i);\n  if(s.flipped.length===2){\n    s.moves++; s.busy=true;\n    const [a,b]=s.flipped;\n    if(s.deck[a]===s.deck[b]){\n      setTimeout(()=>{ $('#fc'+a).classList.add('matched'); $('#fc'+b).classList.add('matched');\n        s.matched.add(a); s.matched.add(b); s.flipped=[]; s.busy=false;\n        $('#mgResult').textContent=`已翻 ${s.matched.size/2} / 4 对　步数 ${s.moves}`;\n        if(s.matched.size===8) mgFlipWin();\n      },420);\n    }else{\n      s.lock=true;\n      setTimeout(()=>{ $('#fc'+a).textContent='?'; $('#fc'+b).textContent='?';\n        $('#fc'+a).classList.remove('flipped'); $('#fc'+b).classList.remove('flipped');\n        s.flipped=[]; s.busy=false; s.lock=false;\n        $('#mgResult').textContent=`已翻 ${s.matched.size/2} / 4 对　步数 ${s.moves}`;\n      },800);\n    }\n  }\n}\nasync function mgFlipWin(){\n  if(flipState.claimed) return; flipState.claimed=true;\n  try{\n    const d=await api('/api/minigame/play',{method:'POST',body:JSON.stringify({game:'flip',moves:flipState.moves})});\n    $('#mgResult').innerHTML=`<b class=\"win\">全部配对！+600 stones</b>`;\n    await mgApply(d);\n    setTimeout(()=>{ if(!$('#mini').hidden) mgFlipInit(); },1400);\n  }catch(e){ toast(e.message); }\n}\n\n/* ---- 今日榜单：赚钱 / 抽卡 / 欧皇 ---- */\nlet rankData=null, rankKey='earn';\nasync function loadRanks(){\n  try{\n    rankData=await api('/api/public/leaderboards');\n    const top=k=>{ const a=rankData[k]||[]; return a.length? a[0].nickname+' · '+a[0].value : '虚位以待'; };\n    $('#rmEarn').textContent=top('earn');\n    $('#rmDraw').textContent=top('draw');\n    $('#rmLucky').textContent=top('lucky');\n    if(!$('#ranks').hidden) renderRankList();\n  }catch(_){ $('#rmEarn').textContent='—'; }\n}\nfunction openRanks(k){ $('#ranks').hidden=false; rankKey=k||'earn'; renderRankList(); loadRanks(); }\nfunction closeRanks(){ $('#ranks').hidden=true; }\nfunction rankTab(k){ rankKey=k; renderRankList(); }\nfunction renderRankList(){\n  if(!rankData) return;\n  document.querySelectorAll('.rank-tabs button').forEach(b=>b.classList.toggle('on',b.dataset.k===rankKey));\n  $('#rankDate').textContent=rankData.day+' · 北京时间 · 每类只显示前 5 名';\n  const rows=rankData[rankKey]||[];\n  const myUid=rankData.me && me ? me.uid : '';\n  const unit=rankKey==='earn'?'stones':(rankKey==='draw'?'抽':'分');\n  $('#rankList').innerHTML=rows.length? rows.map(r=>\n    `<div class=\"rank-row${r.uid&&r.uid===myUid?' me':''}\"><span class=\"rk r${r.rank}\">${r.rank<=3?['🥇','🥈','🥉'][r.rank-1]:r.rank}</span>`+\n    `<span class=\"rname\">${esc(r.nickname)}${r.uid&&r.uid===myUid?'（我）':''}</span><span class=\"rval\">${r.value.toLocaleString()} ${unit}</span></div>`\n  ).join(''):'<div class=\"rank-empty\">今日还没有记录，快来当第一名吧 ✨</div>';\n  const m=rankData.me||{};\n  $('#rankMe').innerHTML=`📊 我的今日战绩：赚钱 <b>${(m.earn||0).toLocaleString()}</b>（小游戏 ${(m.gameEarn||0).toLocaleString()} + 签到 ${(m.sign||0).toLocaleString()} + 发放 ${(m.grantEarn||0).toLocaleString()}）　·　抽卡 <b>${m.draw||0}</b> 张　·　欧皇分 <b>${m.lucky||0}</b>`;\n}\n\n(async function init(){\n  try{\n    const [profile, data] = await Promise.all([api('/api/me'), api('/api/public/pools'), loadAnnouncement(), loadRanks()]);\n    me=profile; pools=data.pools; renderTop(); renderHome();\n    if(me.needsName){ $('#nameGate').hidden=false; setTimeout(()=>$('#ngInput').focus(),300); return; }\n    if(me.signDate!==todayStr()) setTimeout(()=>toast('每日签到已就绪，点右上角领取 24000 stones'),500);\n  }catch(e){ showErr('初始化失败：'+e.message); }\n})();\n</script>\n</body>\n</html>\n";


const HTML_ADMIN = "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"UTF-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>招募管理端 · Cloudflare Workers + D1</title>\n<style>\n*{box-sizing:border-box}\nbody{margin:0;font-family:\"PingFang SC\",\"Microsoft YaHei\",system-ui,sans-serif;background:#f2f5fb;color:#1b2b48;font-size:14px}\nheader{background:#0d2b52;color:#fff;padding:14px 20px;display:flex;justify-content:space-between;align-items:center}\nheader b{letter-spacing:2px}\nmain{max-width:1080px;margin:22px auto;padding:0 16px}\n.card{background:#fff;border-radius:12px;padding:18px;margin-bottom:16px;box-shadow:0 4px 18px rgba(20,40,80,.08)}\nh2{font-size:16px;margin:0 0 14px}\nlabel{display:block;font-size:12px;color:#5b6b88;margin-bottom:4px}\ninput,select,textarea{width:100%;border:1px solid #ccd6e8;border-radius:8px;padding:8px 10px;font-size:13px;background:#fff;color:#1b2b48}\ntextarea{min-height:56px;resize:vertical}\n.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}\n.grid.g2{grid-template-columns:repeat(2,minmax(0,1fr))}\n.grid.g3{grid-template-columns:repeat(3,minmax(0,1fr))}\nbutton{border:none;border-radius:8px;padding:9px 14px;cursor:pointer;font-size:13px;font-weight:700}\n.primary{background:#1a73e8;color:#fff}.danger{background:#e95353;color:#fff}.ghost{background:#e8edf6;color:#42557a}\nbutton:hover{filter:brightness(.95)}\n.bar{display:flex;gap:10px;align-items:center;margin-top:12px;flex-wrap:wrap}\n.err{background:#ffe8e8;color:#a02020;padding:10px;border-radius:8px;margin-bottom:12px;font-size:13px}\n.ok{background:#e5f7ee;color:#1c7a45;padding:10px;border-radius:8px;margin-bottom:12px;font-size:13px}\ntable{width:100%;border-collapse:collapse;font-size:12px}\nth,td{text-align:left;padding:7px 8px;border-bottom:1px solid #e6ebf4}\nth{color:#5b6b88;font-weight:600}\n#login{max-width:380px;margin:80px auto}\n.pool-item{border:1px solid #e2e8f3;border-radius:10px;padding:14px;margin-bottom:14px;background:#fbfcff}\n.pool-item.off{opacity:.6}\n.tag{font-size:11px;background:#e8f0ff;color:#1a73e8;border-radius:999px;padding:2px 8px;margin-left:8px}\n.tag.gold{background:#fff3d6;color:#9a6a00}\n.subtle{font-size:12px;color:#8a97ad;font-weight:400}\n.prompt-box{background:#0f1c33;color:#cfe4ff;border-radius:10px;padding:12px;font-size:11px;line-height:1.6;white-space:pre-wrap;word-break:break-all;max-height:150px;overflow:auto;font-family:ui-monospace,monospace}\n.chip{display:inline-block;font-size:11px;border-radius:6px;padding:2px 7px;margin:1px;background:#eef3fc;color:#42557a}\n.chip.up{background:#ffe3ef;color:#b02060}\n.chip.off{background:#eee;color:#999;text-decoration:line-through}\n.char-row{display:flex;align-items:center;gap:8px;border-bottom:1px solid #eef1f7;padding:6px 2px;font-size:12px;flex-wrap:wrap}\n.char-row .grow{flex:1;min-width:120px}\n.char-row input,.char-row select{width:auto;padding:5px 7px}\n@media(max-width:700px){.grid,.grid.g3{grid-template-columns:repeat(2,minmax(0,1fr))}.grid.g2{grid-template-columns:1fr}}\n</style>\n</head>\n<body>\n<header><b>招募管理端</b><span id=\"who\"></span></header>\n\n<div id=\"login\" class=\"card\">\n  <h2 id=\"authTitle\">管理员登录</h2>\n  <div id=\"loginErr\" class=\"err\" style=\"display:none\"></div>\n  <label>用户名</label><input id=\"lgUser\" autocomplete=\"username\">\n  <label style=\"margin-top:10px\">密码</label><input id=\"lgPass\" type=\"password\" autocomplete=\"current-password\">\n  <div id=\"regRow\" style=\"display:none\">\n    <label style=\"margin-top:10px\">确认密码</label><input id=\"lgPass2\" type=\"password\" autocomplete=\"new-password\">\n  </div>\n  <div class=\"bar\"><button class=\"primary\" id=\"authBtn\" onclick=\"submitAuth()\">登录</button></div>\n  <p id=\"authHint\" style=\"font-size:12px;color:#8a97ad;margin-top:14px\"></p>\n</div>\n\n<main id=\"main\" style=\"display:none\">\n  <div id=\"msg\"></div>\n\n  <section class=\"card\" style=\"border:1px solid #f0d9a0;background:linear-gradient(180deg,#fffdf7,#fff)\">\n    <h2>顶部公告横幅 <span class=\"subtle\">显示在玩家端页面最上方（左上角公告标志 + 文字）；留空则隐藏</span></h2>\n    <label>公告内容（最多 300 字，支持换行）</label>\n    <textarea id=\"annText\" placeholder=\"例如：本周限定招募开启，周年庆卡池概率翻倍！\"></textarea>\n    <div class=\"bar\"><button class=\"primary\" onclick=\"saveAnnouncement()\">保存公告</button><button class=\"ghost\" onclick=\"loadAnnouncement()\">重新载入</button></div>\n  </section>\n\n  <section class=\"card\">\n    <h2>卡池配置 <span style=\"font-size:12px;font-weight:400;color:#8a97ad\">只有 enabled=1 且在时间窗内的池才会出现在玩家端</span></h2>\n    <div id=\"pools\"></div>\n    <div class=\"bar\">\n      <button class=\"ghost\" onclick=\"addPool()\">＋ 新增卡池</button>\n      <button class=\"ghost\" onclick=\"loadPools()\">刷新列表</button>\n    </div>\n  </section>\n\n  <section class=\"card\">\n    <h2>抽卡统计 <span class=\"subtle\">按玩家 + 日期 + 卡池聚合，不再逐条平铺</span></h2>\n    <div class=\"bar\"><button class=\"ghost\" onclick=\"loadDraws()\">刷新</button></div>\n    <table><thead><tr><th>玩家</th><th>日期</th><th>卡池</th><th>总抽</th><th>5★限定</th><th>4★</th><th>3★</th><th>2★</th><th>1★</th><th>UP</th><th>最后抽取</th></tr></thead><tbody id=\"draws\"></tbody></table>\n  </section>\n\n  <section class=\"card\">\n    <h2>角色管理 <span class=\"subtle\">所有卡池、所有星级的角色都由这里定义；某池未定义的星级会回退到全局角色</span></h2>\n    <div class=\"grid g2\">\n      <div><label>查看卡池角色</label><select id=\"charPool\" onchange=\"loadCharacters()\"><option value=\"all\">全部</option><option value=\"global\">全局(global)</option></select></div>\n      <div style=\"display:flex;align-items:flex-end\"><button class=\"ghost\" onclick=\"loadCharacters()\">刷新角色</button></div>\n    </div>\n    <div id=\"charList\" style=\"margin-top:12px\"></div>\n    <p class=\"subtle\" style=\"margin:10px 0 0\">权重 = 抽到该卡的概率比重：<b>同星级内按权重比例抽取</b>，默认 100。设为 0 则永远不会被抽到；调高则更容易抽到。此设置影响所有玩家。</p>\n    <div class=\"grid\" style=\"margin-top:10px;border-top:1px dashed #dbe3f0;padding-top:12px\">\n      <div><label>新增角色名</label><input id=\"ncName\" placeholder=\"例如 星野\"></div>\n      <div><label>星级</label><select id=\"ncStar\"><option value=\"5\">5★（彩色·限定）</option><option value=\"4\">4★（红）</option><option value=\"3\">3★（紫）</option><option value=\"2\">2★（蓝）</option><option value=\"1\">1★（白）</option></select></div>\n      <div><label>所属卡池ID</label><input id=\"ncPool\" value=\"global\" placeholder=\"global 或 normal/archive\"></div>\n      <div><label>权重（抽卡概率）</label><input id=\"ncWeight\" type=\"number\" value=\"100\" min=\"0\" max=\"100000\"></div>\n    </div>\n    <div class=\"bar\"><label style=\"display:flex;align-items:center;gap:5px;margin:0\"><input type=\"checkbox\" id=\"ncUp\" style=\"width:auto\"> 设为UP</label><label style=\"display:flex;align-items:center;gap:5px;margin:0\"><input type=\"checkbox\" id=\"ncLimited\" style=\"width:auto\"> 设为限定(5★)</label><button class=\"primary\" onclick=\"addCharacter()\">＋ 添加角色</button><button class=\"danger\" onclick=\"clearAllCharacters()\">一键清空全部角色</button></div>\n\n    <div style=\"margin-top:16px;border-top:1px dashed #dbe3f0;padding-top:14px\">\n      <h3 style=\"font-size:13px;margin:0 0 8px\">一键导入（特殊格式 JSON）</h3>\n      <label>导入到卡池ID（角色 JSON 里未写 pool_id 时统一用这个）</label><input id=\"impPool\" value=\"global\" placeholder=\"global 或具体卡池ID\">\n      <label style=\"margin-top:8px\">角色 JSON 数组（一键导入）</label>\n      <textarea id=\"impJson\" style=\"min-height:90px\" placeholder='[{\"name\":\"星野\",\"star\":4,\"is_up\":1,\"is_limited\":0,\"pool_id\":\"global\",\"weight\":100}]'></textarea>\n      <div class=\"bar\"><button class=\"primary\" onclick=\"importCharacters()\">一键导入角色</button><button class=\"ghost\" onclick=\"copyPrompt()\">复制特殊格式提示词</button></div>\n      <p class=\"subtle\" style=\"margin:10px 0 6px\">特殊格式：JSON 数组，每个角色含 <b>name</b>（名字）、<b>star</b>（1/2/3/4/5，对应白/蓝/紫/红/彩色）、<b>is_up</b>（0/1）、<b>is_limited</b>（0/1，限定或 5★ 抽到显示彩色五星）、<b>pool_id</b>（global 或卡池ID，可省略）、<b>weight</b>（抽卡权重，正整数，可省略默认100）。把下面这段提示词复制发给 AI，让它按此格式生成，再把返回的 JSON 一键导入：</p>\n      <div class=\"grid g3\" style=\"margin-top:10px\">\n        <div><label>主题（替换 {{THEME}}）</label><input id=\"pTheme\" placeholder=\"例如：学园祭·泳装\"></div>\n        <div><label>角色数量（{{COUNT}}）</label><input id=\"pCount\" type=\"number\" value=\"12\" min=\"1\" max=\"60\"></div>\n        <div><label>5★限定数量（{{LIMITED}}）</label><input id=\"pLimited\" type=\"number\" value=\"1\" min=\"0\" max=\"10\"></div>\n      </div>\n      <div style=\"margin-top:10px\"><label>卡池ID（{{POOL_ID}}）</label><input id=\"pPool\" value=\"global\" placeholder=\"global / normal / archive / festival\"></div>\n      <div class=\"prompt-box\" id=\"aiPrompt\">加载中…</div>\n      <div class=\"bar\"><button class=\"ghost\" onclick=\"copyPrompt()\">复制提示词（自动替换变量）</button></div>\n      <div class=\"bar\"><button class=\"ghost\" onclick=\"exportData('characters','json')\">导出角色 JSON</button><button class=\"ghost\" onclick=\"exportData('characters','txt')\">导出角色 TXT</button></div>\n    </div>\n  </section>\n\n  <section class=\"card\">\n    <h2>测试额度 <span class=\"subtle\">每次领取不超过 48000 石头，可重复领取；可指定用户名发放（用户名不可重复），留空则发到管理员当前 IP 玩家</span></h2>\n    <div class=\"grid g3\">\n      <div><label>本次领取数量（1 - 48000）</label><input id=\"testAmt\" type=\"number\" value=\"48000\" min=\"1\" max=\"48000\"></div>\n      <div><label>目标玩家用户名</label><input id=\"testNick\" placeholder=\"例如 张三（优先）\"></div>\n      <div><label>或目标玩家 UID</label><input id=\"testUid\" placeholder=\"可选\"></div>\n    </div>\n    <div class=\"bar\"><button class=\"primary\" onclick=\"grantStones()\">发放测试额度</button></div>\n  </section>\n\n  <section class=\"card\">\n    <h2>背包管理 <span class=\"subtle\">抽到的角色进入玩家背包；删除卡池不会删除背包中的角色</span></h2>\n    <div class=\"grid g2\">\n      <div><label>查看玩家 UID（留空=全部）</label><input id=\"bagUid\" placeholder=\"可选\"></div>\n      <div style=\"display:flex;align-items:flex-end;gap:8px\"><button class=\"ghost\" onclick=\"loadAdminInventory()\">刷新背包</button></div>\n    </div>\n    <div id=\"adminBag\" style=\"margin-top:12px;max-height:320px;overflow:auto\"></div>\n    <div class=\"bar\">\n      <button class=\"ghost\" onclick=\"exportData('inventory','json')\">导出背包 JSON</button>\n      <button class=\"ghost\" onclick=\"exportData('inventory','txt')\">导出背包 TXT</button>\n    </div>\n  </section>\n\n  <section class=\"card\">\n    <h2>修改管理员密码</h2>\n    <div class=\"grid g3\">\n      <div><label>原密码</label><input id=\"oldPw\" type=\"password\"></div>\n      <div><label>新密码（至少 8 位）</label><input id=\"newPw\" type=\"password\"></div>\n      <div style=\"display:flex;align-items:flex-end\"><button class=\"primary\" onclick=\"changePw()\">修改密码</button></div>\n    </div>\n  </section>\n\n  <section class=\"card\" style=\"border:1px solid #f3c5c5\">\n    <h2 style=\"color:#a02020\">注销管理员账户</h2>\n    <p style=\"font-size:12px;color:#8a6a6a;margin:0 0 10px\">删除后本系统将回到\"未注册\"状态，需重新注册管理员才能再次进入后台。此操作不可撤销。</p>\n    <div class=\"grid g2\">\n      <div><label>输入当前密码以确认</label><input id=\"delPass\" type=\"password\"></div>\n      <div style=\"display:flex;align-items:flex-end\"><button class=\"danger\" onclick=\"deleteAccount()\">永久注销账户</button></div>\n    </div>\n  </section>\n\n  <div class=\"bar\"><button class=\"danger\" onclick=\"logout()\">退出登录</button></div>\n</main>\n\n<script>\nconst $=s=>document.querySelector(s);\nfunction esc(s){return String(s??'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));}\nfunction msg(text,ok=false){const e=$('#msg');e.innerHTML=`<div class=\"${ok?'ok':'err'}\">${esc(text)}</div>`;setTimeout(()=>e.innerHTML='',3000);}\nasync function api(path,opts={}){\n  const res=await fetch(path,Object.assign({headers:{'Content-Type':'application/json'}},opts));\n  const d=await res.json().catch(()=>({}));\n  if(!res.ok) throw new Error(d.error||('请求失败 '+res.status));\n  return d;\n}\nfunction toLocalInput(ms){\n  const d=new Date(ms+8*3600000);\n  return d.toISOString().slice(0,16);\n}\nfunction fromLocalInput(v){ return new Date(v+':00+08:00').getTime(); }\n\nlet authMode='login'; // login | register\nfunction setAuthMode(mode){\n  authMode=mode;\n  const reg=mode==='register';\n  $('#authTitle').textContent=reg?'注册管理员':'管理员登录';\n  $('#authBtn').textContent=reg?'注册并进入':'登录';\n  $('#regRow').style.display=reg?'block':'none';\n  $('#authHint').textContent=reg?'本系统仅允许一个管理员账户，首次使用请注册。':'';\n}\nasync function submitAuth(){\n  $('#loginErr').style.display='none';\n  const username=$('#lgUser').value.trim(), password=$('#lgPass').value;\n  if(authMode==='register'){\n    if($('#lgPass2').value!==password){ return showAuthErr('两次输入的密码不一致'); }\n    if(password.length<8){ return showAuthErr('密码至少 8 位'); }\n    try{\n      const d=await api('/api/admin/register',{method:'POST',body:JSON.stringify({username,password})});\n      enterMain(d.username);\n    }catch(e){ showAuthErr(e.message); }\n  }else{\n    try{\n      const d=await api('/api/admin/login',{method:'POST',body:JSON.stringify({username,password})});\n      enterMain(d.username);\n    }catch(e){ showAuthErr(e.message); }\n  }\n}\nfunction showAuthErr(m){ const e=$('#loginErr'); e.style.display='block'; e.textContent=m; }\nfunction enterMain(name){ $('#who').textContent=name; $('#login').style.display='none'; $('#main').style.display='block'; Promise.all([loadAnnouncement(),loadPools(),loadDraws(),loadCharacters(),loadAdminInventory(),loadAiPrompt(),loadPoolsIntoSelector()]); }\n\n/* ---- 顶部公告 ---- */\nasync function loadAnnouncement(){\n  try{ const d=await api('/api/admin/announcement'); $('#annText').value=d.text||''; }catch(e){}\n}\nasync function saveAnnouncement(){\n  try{ await api('/api/admin/announcement',{method:'POST',body:JSON.stringify({text:$('#annText').value})}); msg('公告已保存，玩家端刷新后生效',true); }\n  catch(e){ msg(e.message); }\n}\nasync function deleteAccount(){\n  const pw=$('#delPass').value;\n  if(!pw) return msg('请输入当前密码');\n  if(!confirm('确定要永久注销管理员账户吗？此操作不可撤销，注销后需重新注册。')) return;\n  try{\n    await api('/api/admin/account',{method:'DELETE',body:JSON.stringify({password:pw})});\n    alert('管理员账户已注销，即将返回注册页');\n    location.reload();\n  }catch(e){ msg(e.message); }\n}\nasync function logout(){ await api('/api/admin/logout',{method:'POST',body:'{}'}); location.reload(); }\n\nasync function loadPools(){\n  const d=await api('/api/admin/pools');\n  // 读取全部角色，供 UP 多选使用（限定/5★ 排前，其次按星级）\n  let allChars=[];\n  try{ const cd=await api('/api/admin/characters'); allChars=cd.characters||[]; }catch(_){}\n  allChars.sort((a,b)=>(b.is_limited||b.star===5?1:0)-(a.is_limited||a.star===5?1:0)||b.star-a.star||String(a.pool_id).localeCompare(String(b.pool_id)));\n  const upsOptions=(p,i)=>{\n    const cur=(p.ups||[]).map(u=>u.name);\n    const names=new Set(allChars.map(c=>c.name));\n    const opts=allChars.map(c=>{\n      const sel=cur.includes(c.name)?'selected':'';\n      const star=c.is_limited||c.star===5?5:c.star;\n      const lab=(star===5?'★5 彩色':('★'.repeat(star)))+' '+c.name+' · '+c.pool_id+(c.enabled?'':' (停用)');\n      return `<option value=\"${esc(c.name)}\" data-star=\"${star}\" ${sel}>${esc(lab)}</option>`;\n    });\n    // 兼容旧配置里已删除角色：保留占位，避免静默丢失\n    for(const u of (p.ups||[])) if(u&&u.name&&!names.has(u.name)) opts.push(`<option value=\"${esc(u.name)}\" data-star=\"${u.star||4}\" selected>${esc('★'.repeat(u.star||4)+' '+u.name+' · 已删除')}</option>`);\n    return opts.join('');\n  };\n  $('#pools').innerHTML=d.pools.map((p,i)=>{\n    const typeTag=p.type==='festival'?'<span class=\"tag gold\">周年庆</span>':(p.type==='archive'?'<span class=\"tag gold\">档案</span>':'<span class=\"tag\">普通</span>');\n    return `<div class=\"pool-item ${p.enabled?'':'off'}\" id=\"pi${i}\">\n      <h3 style=\"margin:0 0 12px;font-size:14px\">${esc(p.id)} ${typeTag}</h3>\n      <div class=\"grid\">\n        <div><label>ID（唯一）</label><input id=\"f${i}_id\" value=\"${esc(p.id)}\"></div>\n        <div><label>名称</label><input id=\"f${i}_name\" value=\"${esc(p.name)}\"></div>\n        <div><label>类型</label><select id=\"f${i}_type\"><option value=\"normal\" ${p.type==='normal'?'selected':''}>普通招募</option><option value=\"archive\" ${p.type==='archive'?'selected':''}>档案招募</option><option value=\"festival\" ${p.type==='festival'?'selected':''}>周年庆招募</option></select></div>\n        <div><label>启用</label><select id=\"f${i}_enabled\"><option value=\"1\" ${p.enabled?'selected':''}>开启</option><option value=\"0\" ${!p.enabled?'selected':''}>关闭</option></select></div>\n      </div>\n      <div class=\"grid g2\" style=\"margin-top:10px\">\n        <div><label>开始时间（GMT+8）</label><input id=\"f${i}_start\" type=\"datetime-local\" value=\"${toLocalInput(p.startAt)}\"></div>\n        <div><label>结束时间（GMT+8）</label><input id=\"f${i}_end\" type=\"datetime-local\" value=\"${toLocalInput(p.endAt)}\"></div>\n      </div>\n      <div class=\"grid g3\" style=\"margin-top:10px\">\n        <div><label>5★限定 概率（0=关闭）</label><input id=\"f${i}_r5\" value=\"${esc(p.r5||'0.000%')}\"></div>\n        <div><label>4★ 概率</label><input id=\"f${i}_r4\" value=\"${esc(p.r4)}\"></div>\n        <div><label>3★ 概率</label><input id=\"f${i}_r3\" value=\"${esc(p.r3)}\"></div>\n        <div><label>2★ 概率</label><input id=\"f${i}_r2\" value=\"${esc(p.r2)}\"></div>\n        <div><label>彩升4★</label><input id=\"f${i}_upRate\" value=\"${esc(p.upRate)}\"></div>\n      </div>\n      <div class=\"grid g2\" style=\"margin-top:10px\">\n        <div><label>UP 角色（按住 Ctrl/⌘ 可多选，最多 2 个；从现有角色中选择）</label>\n          <select id=\"f${i}_ups\" multiple size=\"6\" onchange=\"limitUp(this,2)\" style=\"width:100%\">${upsOptions(p,i)}</select>\n        </div>\n        <div><label>说明</label><input id=\"f${i}_note\" value=\"${esc(p.note)}\"></div>\n      </div>\n      <div class=\"bar\">\n        <button class=\"primary\" onclick=\"savePool(${i})\">保存</button>\n        <button class=\"ghost\" onclick=\"togglePool('${esc(p.id)}')\">${p.enabled?'停用':'启用'}</button>\n      </div>\n    </div>`;\n  }).join('');\n}\nfunction collect(i){\n  return {\n    id:$('#f'+i+'_id').value.trim(), name:$('#f'+i+'_name').value.trim(), type:$('#f'+i+'_type').value,\n    enabled:$('#f'+i+'_enabled').value==='1', startAt:fromLocalInput($('#f'+i+'_start').value),\n    endAt:fromLocalInput($('#f'+i+'_end').value), r4:$('#f'+i+'_r4').value, r3:$('#f'+i+'_r3').value,\n    r2:$('#f'+i+'_r2').value, r5:$('#f'+i+'_r5').value, upRate:$('#f'+i+'_upRate').value,\n    ups:[...$('#f'+i+'_ups').selectedOptions].slice(0,2).map(o=>({name:o.value,star:Number(o.dataset.star)||4})),\n    note:$('#f'+i+'_note').value\n  };\n}\n// UP 最多 2 个：超出时取消最早选择的\nfunction limitUp(sel,max){\n  const chosen=[...sel.selectedOptions];\n  if(chosen.length>max){ chosen.slice(0,chosen.length-max).forEach(o=>{o.selected=false;}); msg('UP 最多选 '+max+' 个'); }\n}\nasync function savePool(i){\n  try{ await api('/api/admin/pools',{method:'POST',body:JSON.stringify(collect(i))}); msg('保存成功',true); await loadPools(); }\n  catch(e){ msg(e.message); }\n}\nasync function togglePool(id){\n  try{ await api('/api/admin/pools/'+encodeURIComponent(id)+'/toggle',{method:'POST',body:'{}'}); msg('状态已切换',true); await loadPools(); }\n  catch(e){ msg(e.message); }\n}\nasync function addPool(){\n  const id=prompt('新卡池 ID（英文/数字/下划线）','event-2026');\n  if(!id) return;\n  const now=Date.now();\n  try{\n    await api('/api/admin/pools',{method:'POST',body:JSON.stringify({\n      id,name:id,type:'normal',enabled:0,startAt:now,endAt:now+7*86400000,\n      r4:'0.300%',r3:'2.700%',r2:'37.000%',r5:'0.000%',upRate:'50%',ups:[],note:'新建卡池，请补全配置后启用'\n    })});\n    msg('已新增（默认关闭）',true); await loadPools();\n  }catch(e){ msg(e.message); }\n}\nasync function loadDraws(){\n  const d=await api('/api/admin/draws?limit=200');\n  $('#draws').innerHTML=d.draws.map(r=>`<tr><td>${esc(r.nickname||r.uid.slice(0,8))}</td><td>${esc(r.day)}</td><td>${esc(r.pool_id)}</td><td><b>${r.total}</b></td><td style=\"color:#c98a00;font-weight:700\">${r.s5}</td><td style=\"color:#c2185b\">${r.s4}</td><td style=\"color:#a970ff\">${r.s3}</td><td style=\"color:#4a9eff\">${r.s2}</td><td>${r.s1}</td><td>${r.ups}</td><td>${new Date(r.last_at+8*3600000).toISOString().slice(0,19).replace('T',' ')}</td></tr>`).join('')||'<tr><td colspan=\"11\">暂无记录</td></tr>';\n}\n/* ---- 角色管理 ---- */\nasync function loadPoolsIntoSelector(){\n  try{\n    const d=await api('/api/admin/pools');\n    const sel=$('#charPool');\n    const pools=d.pools.map(p=>p.id).filter((v,i,a)=>a.indexOf(v)===i);\n    sel.innerHTML='<option value=\"all\">全部</option><option value=\"global\">全局(global)</option>'+\n      pools.map(id=>`<option value=\"${esc(id)}\">${esc(id)}</option>`).join('');\n  }catch(_){}\n}\nasync function loadCharacters(){\n  const pool=$('#charPool').value||'all';\n  try{\n    const d=await api('/api/admin/characters?poolId='+encodeURIComponent(pool));\n    const list=d.characters||[];\n    $('#charList').innerHTML=list.map(c=>\n      `<div class=\"char-row\">\n        <span class=\"grow\">${c.is_limited?'<span style=\"color:#c98a00;font-weight:800\">★5 限定</span>':('★'.repeat(c.star))} <b>${esc(c.name)}</b> ${c.is_up?'<span class=\"chip up\">UP</span>':''} ${c.is_limited?'<span class=\"chip\" style=\"background:#fff3d6;color:#9a6a00\">限定</span>':''} <span class=\"chip\">${esc(c.pool_id)}</span>${c.enabled?'':'<span class=\"chip off\">停用</span>'}</span>\n        <label style=\"margin:0;display:flex;align-items:center;gap:4px\">权重<input type=\"number\" min=\"0\" max=\"100000\" value=\"${c.weight??100}\" id=\"w${c.id}\" style=\"width:78px;padding:5px 7px\" title=\"同星级内抽到该卡的比例，越大越容易抽到，0=永不抽到\"></label>\n        <button class=\"ghost\" onclick=\"saveWeight(${c.id})\">改权重</button>\n        ${c.star===5?'':`<button class=\"ghost\" onclick=\"toggleLimited(${c.id},${c.is_limited?0:1})\">${c.is_limited?'取消限定':'设限定'}</button>`}\n        <button class=\"ghost\" onclick=\"toggleChar(${c.id},${c.enabled?0:1})\">${c.enabled?'停用':'启用'}</button>\n        <button class=\"danger\" onclick=\"delCharacter(${c.id})\">删除</button>\n      </div>`).join('')||'<div class=\"subtle\">该卡池暂无角色</div>';\n  }catch(e){ msg(e.message); }\n}\nasync function addCharacter(){\n  const name=$('#ncName').value.trim();\n  if(!name) return msg('请输入角色名');\n  try{\n    await api('/api/admin/characters',{method:'POST',body:JSON.stringify({\n      name, star:Number($('#ncStar').value), pool_id:$('#ncPool').value.trim()||'global', is_up:$('#ncUp').checked,\n      is_limited:$('#ncLimited').checked, weight:Number($('#ncWeight').value)\n    })});\n    $('#ncName').value=''; $('#ncLimited').checked=false; msg('已添加角色',true); await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function saveWeight(id){\n  try{\n    const d=await api('/api/admin/characters');\n    const c=(d.characters||[]).find(x=>x.id===id);\n    if(!c) return;\n    const w=Number($('#w'+id).value);\n    await api('/api/admin/characters',{method:'POST',body:JSON.stringify({\n      id:c.id,name:c.name,star:c.star,pool_id:c.pool_id,is_up:!!c.is_up,is_limited:!!c.is_limited,enabled:!!c.enabled,weight:w\n    })});\n    msg('权重已更新为 '+w,true); await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function toggleChar(id,enabled){\n  try{\n    const d=await api('/api/admin/characters');\n    const c=(d.characters||[]).find(x=>x.id===id);\n    if(!c) return;\n    await api('/api/admin/characters',{method:'POST',body:JSON.stringify({\n      id:c.id,name:c.name,star:c.star,pool_id:c.pool_id,is_up:!!c.is_up,is_limited:!!c.is_limited,enabled:!!enabled,weight:c.weight??100\n    })});\n    await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function toggleLimited(id,limited){\n  try{\n    const d=await api('/api/admin/characters');\n    const c=(d.characters||[]).find(x=>x.id===id);\n    if(!c) return;\n    await api('/api/admin/characters',{method:'POST',body:JSON.stringify({\n      id:c.id,name:c.name,star:c.star,pool_id:c.pool_id,is_up:!!c.is_up,is_limited:!!limited,enabled:!!c.enabled,weight:c.weight??100\n    })});\n    msg(limited?'已设为限定(抽到显示5★)':'已取消限定',true); await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function delCharacter(id){\n  if(!confirm('确定删除该角色？')) return;\n  try{ await api('/api/admin/characters/'+id,{method:'DELETE',body:'{}'}); msg('已删除',true); await loadCharacters(); }\n  catch(e){ msg(e.message); }\n}\nasync function clearAllCharacters(){\n  if(!confirm('警告：将删除所有卡池、所有星级的全部角色，不可恢复。确定继续？')) return;\n  if(!confirm('请再次确认：真的要清空全部角色吗？清空后需要重新导入或手动添加。')) return;\n  try{\n    const d=await api('/api/admin/characters/all',{method:'DELETE',body:'{}'});\n    msg('已清空全部角色（共 '+d.deleted+' 名）',true); await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function importCharacters(){\n  const poolId=$('#impPool').value.trim()||'global';\n  const text=$('#impJson').value.trim();\n  if(!text) return msg('请粘贴角色 JSON');\n  try{\n    const d=await api('/api/admin/characters/import',{method:'POST',body:JSON.stringify({pool_id:poolId,items:text})});\n    msg('成功导入 '+d.imported+' 名角色',true); $('#impJson').value=''; await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function loadAiPrompt(){\n  try{ const d=await api('/api/admin/ai-prompt'); $('#aiPrompt').textContent=d.prompt; }catch(e){ $('#aiPrompt').textContent='加载失败'; }\n}\nasync function copyPrompt(){\n  let t=$('#aiPrompt').textContent||'';\n  const map={\n    '{{THEME}}': ($('#pTheme').value.trim()||'（请填写主题）'),\n    '{{COUNT}}': ($('#pCount').value||'12'),\n    '{{LIMITED}}': ($('#pLimited').value||'1'),\n    '{{POOL_ID}}': ($('#pPool').value.trim()||'global')\n  };\n  for(const k in map) t=t.split(k).join(map[k]);\n  try{ await navigator.clipboard.writeText(t); msg('提示词已复制（变量已替换）',true); }\n  catch(_){ msg('复制失败，请手动选择复制'); }\n}\n/* ---- 测试额度 ---- */\nasync function grantStones(){\n  const amount=Number($('#testAmt').value);\n  const uid=$('#testUid').value.trim();\n  const nickname=$('#testNick').value.trim();\n  if(!amount||amount<1) return msg('请输入有效额度');\n  if(amount>48000) return msg('每次领取不能超过 48000 石头');\n  try{\n    const d=await api('/api/admin/test-stones',{method:'POST',body:JSON.stringify({amount,uid,nickname})});\n    msg(`已发放 ${d.amount} 石头给玩家 ${d.nickname||d.uid.slice(0,8)}`,true);\n  }catch(e){ msg(e.message); }\n}\n/* ---- 背包管理 & 导出 ---- */\nasync function loadAdminInventory(){\n  const uid=$('#bagUid').value.trim();\n  try{\n    const d=await api('/api/admin/inventory'+(uid?'?uid='+encodeURIComponent(uid):''));\n    const items=d.items||[];\n    $('#adminBag').innerHTML=items.map(r=>\n      `<div class=\"char-row\"><span class=\"grow\">${'★'.repeat(r.star)} <b>${esc(r.name)}</b> ${r.is_up?'<span class=\"chip up\">UP</span>':''} <span class=\"chip\">uid:${esc(String(r.uid).slice(0,8))}</span> <span class=\"chip\">${esc(r.pool_name||r.pool_id)}</span></span><button class=\"danger\" onclick=\"delAdminBag(${r.id})\">删除</button></div>`\n    ).join('')||'<div class=\"subtle\">暂无背包记录</div>';\n  }catch(e){ msg(e.message); }\n}\nasync function delAdminBag(id){\n  if(!confirm('确定删除这张背包卡？')) return;\n  try{ await api('/api/admin/inventory/'+id,{method:'DELETE',body:'{}'}); await loadAdminInventory(); msg('已删除',true); }\n  catch(e){ msg(e.message); }\n}\nfunction exportData(type,fmt){\n  const a=document.createElement('a');\n  a.href='/api/admin/export?type='+type+'&format='+fmt;\n  a.download=''; document.body.appendChild(a); a.click(); a.remove();\n  toastMsg&&toastMsg('已导出 '+type+' '+fmt.toUpperCase());\n}\nfunction toastMsg(t){ msg(t,true); }\nasync function changePw(){\n  try{\n    await api('/api/admin/password',{method:'POST',body:JSON.stringify({oldPassword:$('#oldPw').value,newPassword:$('#newPw').value})});\n    msg('密码已修改，请重新登录',true); setTimeout(()=>location.reload(),1200);\n  }catch(e){ msg(e.message); }\n}\n(async function(){\n  // 先看是否已登录\n  try{ const me=await api('/api/admin/session'); enterMain(me.username||'已登录'); return; }catch(_){}\n  // 未登录：根据是否已注册管理员，切换注册/登录表单\n  try{\n    const s=await api('/api/admin/status');\n    setAuthMode(s.registered?'login':'register');\n  }catch(_){ setAuthMode('login'); }\n})();\n</script>\n</body>\n</html>\n";


/* ===== index.js (business logic) ===== */
const PPM = 1000000;
const DEFAULT_STONES = 24000;
const SIGNIN_BONUS = 24000;
const DRAW_COST = { 1: 120, 10: 1200 };
const ADMIN_COOKIE = 'ba_admin_session';
const USER_COOKIE = 'ba_uid';
const TEST_STONE_MAX = 48000; // 测试额度每次领取上限
const MINIGAME_REWARD = 600; // 小游戏每次通关奖励石头（不限次数）
// 一次性数据重置标记：本次更新后把所有玩家账号清空（含卡池→全部卡池未定），
// 只重置玩家数据，不动管理员账号密码、不动角色库。用 app_meta 保证只执行一次。
const DATA_RESET_TAG = 'player_reset_20261212';
// 种子遗留的占位管理员 created_at=0，允许注册时覆盖；真正注册的 created_at>0
const SEED_ADMIN_CREATED_AT = 0;
const DEFAULT_NICKNAME = '正式玩家';
// 管理员专属玩家名：保留给管理员，普通玩家不可注册；管理员登录绑定 IP 玩家后自动使用
const ADMIN_NICKNAME = 'XingHe-AI';
// 欧皇榜按今日抽到卡片的星级累加计分：5★>4★>3★>2★>1★
const LUCKY_WEIGHT = { 5: 5, 4: 4, 3: 3, 2: 2, 1: 1 };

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
// 用户名校验：保留名 XingHe-AI 仅管理员可用；普通玩家用户名不可重复。
async function validateNickname(env, uid, nick) {
  if (!nick) return '请输入用户名';
  if (nick === ADMIN_NICKNAME) return '该用户名仅管理员可用';
  const { results } = await env.DB.prepare('SELECT uid FROM users WHERE nickname=? AND uid<>?').bind(nick, uid).all();
  if (results.length) return '该用户名已被使用';
  return '';
}

/* ================= 玩家身份（由 IP 派生，石头按 IP 保存） ================= */
function clientIP(request) {
  const h = request.headers;
  const ip = h.get('CF-Connecting-IP') || h.get('cf-connecting-ip')
    || (h.get('x-forwarded-for') || '').split(',')[0].trim()
    || h.get('x-real-ip') || h.get('X-Real-IP') || '127.0.0.1';
  return ip || '127.0.0.1';
}
async function uidFromIP(request) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ba-ip|' + clientIP(request)));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
async function ensureUser(request, env) {
  const uid = await uidFromIP(request);
  const { results } = await env.DB.prepare('SELECT uid FROM users WHERE uid=?').bind(uid).all();
  if (results.length) return { uid };
  const now = Date.now();
  const stmts = [
    env.DB.prepare('INSERT OR IGNORE INTO users (uid,nickname,stones,total_pulls,sign_date,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
      .bind(uid, DEFAULT_NICKNAME, DEFAULT_STONES, 0, '', now, now),
    env.DB.prepare('INSERT OR IGNORE INTO user_pity (uid,pool_type,pity,updated_at) VALUES (?,?,?,?)').bind(uid, 'normal', 0, now),
    env.DB.prepare('INSERT OR IGNORE INTO user_pity (uid,pool_type,pity,updated_at) VALUES (?,?,?,?)').bind(uid, 'archive', 0, now),
    env.DB.prepare('INSERT OR IGNORE INTO user_pity (uid,pool_type,pity,updated_at) VALUES (?,?,?,?)').bind(uid, 'festival', 0, now)
  ];
  await env.DB.batch(stmts);
  return { uid };
}

async function getProfile(env, uid, adminMode = false) {
  const { results } = await env.DB.prepare('SELECT uid,nickname,stones,total_pulls,sign_date FROM users WHERE uid=?').bind(uid).all();
  const u = results[0];
  if (!u) return null;
  const pityRows = await env.DB.prepare('SELECT pool_type,pity FROM user_pity WHERE uid=?').bind(uid).all();
  const pity = { normal: 0, archive: 0, festival: 0 };
  for (const r of pityRows.results) pity[r.pool_type] = r.pity;
  // 管理员登录态：专属名字 XingHe-AI、无限石头（前端显示 ∞）、无需再取用户名
  if (adminMode) {
    return {
      uid: u.uid, nickname: ADMIN_NICKNAME, needsName: false,
      stones: u.stones, infinite: true,
      totalPulls: u.total_pulls, signDate: u.sign_date,
      pity, spark: u.total_pulls % 200
    };
  }
  let nickname = u.nickname;
  const needsName = !nickname || nickname === '演示玩家' || nickname === 'Player' || nickname === DEFAULT_NICKNAME;
  if (needsName) nickname = DEFAULT_NICKNAME;
  return {
    uid: u.uid, nickname, needsName, stones: u.stones,
    totalPulls: u.total_pulls, signDate: u.sign_date,
    pity, spark: u.total_pulls % 200
  };
}

/* ================= 公开接口 ================= */
async function publicPools(env) {
  const now = Date.now();
  const { results } = await env.DB.prepare(`
    SELECT * FROM pools
    WHERE enabled=1 AND start_at<=? AND end_at>?
    ORDER BY CASE type WHEN 'festival' THEN 0 WHEN 'archive' THEN 1 ELSE 2 END, id
  `).bind(now, now).all();
  const pools = results.map(p => ({
    id: p.id, name: p.name, type: p.type, endAt: p.end_at,
    selectUp: (p.type === 'archive' || p.type === 'festival') && safeJson(p.ups, []).length >= 2,
    rates: {
      r5: pct(p.r5 || 0), r4: pct(p.r4), r3: pct(p.r3), r2: pct(p.r2),
      r1: pct(Math.max(0, PPM - (p.r5 || 0) - p.r4 - p.r3 - p.r2))
    },
    upRate: (p.up_rate / 10000).toFixed(0) + '%',
    ups: safeJson(p.ups, []),
    note: p.note
  }));
  return reply({ pools });
}

// 顶部公告横幅：管理员设置的全站公告，公开读取
async function publicAnnouncement(env) {
  let text = '';
  try {
    const row = await env.DB.prepare("SELECT v FROM app_meta WHERE k='announcement'").first();
    text = row ? String(row.v || '') : '';
  } catch (_) {}
  return reply({ text });
}

/* ================= 今日榜单：赚钱榜 / 抽卡榜 / 欧皇榜（各取今日前 5） ================= */
// 今日 = 北京时间自然日。
// 赚钱口径 = 签到 + 小游戏奖励 + 管理员发放；抽卡榜 = 今日抽卡张数（抽 1 次也计入）；
// 欧皇口径 = 今日每张抽卡按星级权重累加（5★>4★>3★>2★>1★），分高者靠前。
// 星级权重 CASE 表达式（供 SQL 复用），支持 5★ 限定。
const LUCK_CASE = "CASE d.star WHEN 5 THEN 5 WHEN 4 THEN 4 WHEN 3 THEN 3 WHEN 2 THEN 2 ELSE 1 END";
async function publicLeaderboards(env, uid) {
  const day = todayCN();
  // 用 SQL 的北京时间日期判断是否"今日"，避免时区误差。
  // 注意：LEFT JOIN users 后两表都有 created_at，必须带表别名前缀，否则歧义列报错。
  const dayExpr = alias => `date(${alias}.created_at/1000, 'unixepoch', '+8 hours') = ?`;
  const pack = (rows, unit) => rows.map((r, i) => ({
    rank: i + 1, uid: r.uid, nickname: r.nickname || '匿名玩家',
    value: Number(r.value) || 0, unit
  }));

  // 今日抽卡榜（抽卡张数，抽 1 次也计入）
  let draw = [];
  try {
    const { results } = await env.DB.prepare(`
      SELECT d.uid, u.nickname, COUNT(*) AS value, MAX(d.created_at) AS last_at
      FROM draw_logs d LEFT JOIN users u ON u.uid=d.uid
      WHERE ${dayExpr('d')}
      GROUP BY d.uid ORDER BY value DESC, last_at ASC LIMIT 5
    `).bind(day).all();
    draw = results;
  } catch (_) {}

  // 今日欧皇榜（星级权重累加：5★>4★>3★>2★>1★）
  let lucky = [];
  try {
    const { results } = await env.DB.prepare(`
      SELECT d.uid, u.nickname, SUM(${LUCK_CASE}) AS value, MAX(d.created_at) AS last_at
      FROM draw_logs d LEFT JOIN users u ON u.uid=d.uid
      WHERE ${dayExpr('d')}
      GROUP BY d.uid HAVING value>0 ORDER BY value DESC, last_at ASC LIMIT 5
    `).bind(day).all();
    lucky = results;
  } catch (_) {}

  // 今日赚钱榜：签到 + 小游戏奖励 + 管理员发放。签到只存日期，用 JS 合并。
  let earnMap = new Map();
  const addEarn = (uid, nickname, value, last_at) => {
    const cur = earnMap.get(uid) || { uid, nickname: nickname || '', value: 0, last_at: 0 };
    cur.value += Number(value) || 0;
    cur.nickname = cur.nickname || nickname || '';
    if ((last_at || 0) > cur.last_at) cur.last_at = Number(last_at) || 0;
    earnMap.set(uid, cur);
  };
  try {
    const { results: game } = await env.DB.prepare(`
      SELECT m.uid, u.nickname, SUM(m.reward) AS value, MAX(m.created_at) AS last_at
      FROM minigame_logs m LEFT JOIN users u ON u.uid=m.uid
      WHERE m.won=1 AND m.reward>0 AND ${dayExpr('m')}
      GROUP BY m.uid
    `).bind(day).all();
    for (const r of game) addEarn(r.uid, r.nickname, r.value, r.last_at);
  } catch (_) {}
  try {
    const { results: grants } = await env.DB.prepare(`
      SELECT g.uid, u.nickname, SUM(g.amount) AS value, MAX(g.created_at) AS last_at
      FROM stone_grants g LEFT JOIN users u ON u.uid=g.uid
      WHERE ${dayExpr('g')}
      GROUP BY g.uid
    `).bind(day).all();
    for (const r of grants) addEarn(r.uid, r.nickname, r.value, r.last_at);
  } catch (_) {}
  try {
    const { results: signed } = await env.DB.prepare('SELECT uid, nickname FROM users WHERE sign_date=?').bind(day).all();
    for (const r of signed) addEarn(r.uid, r.nickname, SIGNIN_BONUS, 0);
  } catch (_) {}
  const earn = [...earnMap.values()].filter(x => x.value > 0)
    .sort((a, b) => b.value - a.value || a.last_at - b.last_at).slice(0, 5);

  // 我自己的今日战绩
  let me = { earn: 0, draw: 0, lucky: 0, sign: 0, gameEarn: 0, grantEarn: 0 };
  if (validUid(uid)) {
    try {
      const signRow = await env.DB.prepare('SELECT sign_date FROM users WHERE uid=?').bind(uid).first();
      const sign = signRow && signRow.sign_date === day ? SIGNIN_BONUS : 0;
      const earnRow = await env.DB.prepare(`SELECT COALESCE(SUM(reward),0) v FROM minigame_logs WHERE uid=? AND won=1 AND reward>0 AND ${dayExpr('minigame_logs')}`).bind(uid, day).first();
      const grantRow = await env.DB.prepare(`SELECT COALESCE(SUM(amount),0) v FROM stone_grants WHERE uid=? AND ${dayExpr('stone_grants')}`).bind(uid, day).first();
      const drawRow = await env.DB.prepare(`SELECT COUNT(*) c FROM draw_logs WHERE uid=? AND ${dayExpr('draw_logs')}`).bind(uid, day).first();
      const luckyRow = await env.DB.prepare(`SELECT COALESCE(SUM(${LUCK_CASE}),0) v FROM draw_logs d WHERE d.uid=? AND ${dayExpr('d')}`).bind(uid, day).first();
      const gameEarn = Number(earnRow?.v) || 0;
      const grantEarn = Number(grantRow?.v) || 0;
      me = {
        earn: gameEarn + grantEarn + sign,
        gameEarn,
        grantEarn,
        sign,
        draw: Number(drawRow?.c) || 0,
        lucky: Number(luckyRow?.v) || 0
      };
    } catch (_) {}
  }

  return reply({
    day,
    earn: pack(earn, 'stones'),
    draw: pack(draw, '抽'),
    lucky: pack(lucky, '分'),
    me
  });
}

// 按卡池取角色：该池定义了某星级则只用该池角色，否则回退全局(global)角色
async function charactersForPool(env, poolId) {
  const { results: poolChars } = await env.DB.prepare('SELECT name,star,is_up,weight,is_limited FROM characters WHERE enabled=1 AND pool_id=?').bind(poolId).all();
  const { results: globalChars } = await env.DB.prepare("SELECT name,star,is_up,weight,is_limited FROM characters WHERE enabled=1 AND pool_id='global'").all();
  // 限定角色是全局概念：任意池设为限定（或直接设为 5★）的角色都应能作为 5★ 被抽出，不受本池星级覆盖影响
  const { results: limitedChars } = await env.DB.prepare('SELECT name,star,is_up,weight,is_limited FROM characters WHERE enabled=1 AND (is_limited=1 OR star=5)').all();
  const byStar = {};
  for (const c of globalChars) (byStar[c.star] ||= []).push(c);
  const definedStars = new Set(poolChars.map(c => Number(c.star)));
  const eff = [];
  for (const s of [1, 2, 3, 4]) {
    if (definedStars.has(s)) eff.push(...poolChars.filter(c => Number(c.star) === s));
    else if (byStar[s] && byStar[s].length) eff.push(...byStar[s]);
  }
  // 追加所有限定角色（去重），保证任意池都能抽到 5★ 限定
  const seen = new Set(eff.map(c => c.name));
  for (const c of limitedChars) {
    if (!seen.has(c.name)) { eff.push(c); seen.add(c.name); }
  }
  return eff;
}

async function draw(request, env, uid, adminMode = false) {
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
  const { results: users } = await env.DB.prepare('SELECT stones,total_pulls FROM users WHERE uid=?').bind(uid).all();
  if (!users.length) return fail('玩家不存在', 404);
  const totalBefore = users[0].total_pulls || 0;
  // 管理员登录态石头无限：不校验余额、不扣费
  if (!adminMode && users[0].stones < cost) return fail('石头不足，请先签到或领取测试额度');

  const pityRow = await env.DB.prepare('SELECT pity FROM user_pity WHERE uid=? AND pool_type=?').bind(uid, pool.type).all();
  const pity = pityRow.results[0]?.pity || 0;

  const characters = await charactersForPool(env, poolId);
  if (!characters.length) return fail('当前卡池没有可用角色，请联系管理员配置', 500);

  // 档案/周年庆池：玩家从两个 UP 中选一个提升概率；仅接受本池 ups 中的名字
  let selectedUp = String(b.selectedUp || '').trim().slice(0, 40);
  const poolUps = Array.isArray(pool.ups_parsed) ? pool.ups_parsed : safeJson(pool.ups, []);
  const upNames = poolUps.map(x => (typeof x === 'string' ? x : x && x.name)).filter(Boolean);
  if (!upNames.includes(selectedUp)) selectedUp = '';

  const outcome = roll(pool, count, pity, characters, selectedUp);
  // 签名预告光色 + 蓝转彩：服务端判定，前端只按此演出（SQL 结构不变）
  const reveal = decideReveal(outcome.results, characters, pool, totalBefore);

  const stmts = [
    // 管理员不扣石头；普通玩家扣费
    adminMode
      ? env.DB.prepare('UPDATE users SET total_pulls=total_pulls+?, updated_at=? WHERE uid=?').bind(count, now, uid)
      : env.DB.prepare('UPDATE users SET stones=stones-?, total_pulls=total_pulls+?, updated_at=? WHERE uid=?').bind(cost, count, now, uid),
    env.DB.prepare(`INSERT INTO user_pity (uid,pool_type,pity,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(uid,pool_type) DO UPDATE SET pity=excluded.pity, updated_at=excluded.updated_at`)
      .bind(uid, pool.type, outcome.pity, now)
  ];
  for (const r of outcome.results) {
    stmts.push(env.DB.prepare(`INSERT INTO draw_logs (uid,pool_id,star,char_name,is_up,created_at) VALUES (?,?,?,?,?,?)`)
      .bind(uid, poolId, r.star, r.name, r.isUp, now));
    // 抽到的角色进入背包（存快照，卡池删除也不影响）；star=5 即限定
    stmts.push(env.DB.prepare(`INSERT INTO inventory (uid,pool_id,pool_name,name,star,is_up,is_pity,created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .bind(uid, poolId, pool.name, r.name, r.star, r.isUp, r.pityHit ? 1 : 0, now));
  }
  await env.DB.batch(stmts);

  const profile = await getProfile(env, uid, adminMode);
  return reply({ results: outcome.results, cost, poolName: pool.name, stones: profile.stones, infinite: !!adminMode, pity: outcome.pity, reveal: reveal.reveal, blueToGold: reveal.blueToGold, guaranteed: reveal.guaranteed, totalPulls: profile.totalPulls, profile });
}

/* ================= 背包 ================= */
async function getInventory(env, uid) {
  const { results } = await env.DB.prepare('SELECT id,pool_id,pool_name,name,star,is_up,is_pity,created_at FROM inventory WHERE uid=? ORDER BY id DESC').bind(uid).all();
  const byStar = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const r of results) byStar[r.star] = (byStar[r.star] || 0) + 1;
  // 按角色名合并：同名角色只显示一条，记录张数与各自 id（供展开逐张删除）
  const map = new Map();
  for (const r of results) {
    const key = r.name + '|' + r.star + '|' + (r.is_up ? 1 : 0);
    if (!map.has(key)) map.set(key, { name: r.name, star: r.star, is_up: r.is_up, pool_name: r.pool_name, count: 0, ids: [], latest: r.created_at });
    const g = map.get(key);
    g.count++; g.ids.push(r.id);
  }
  const grouped = [...map.values()].sort((a, b) => b.star - a.star || b.latest - a.latest);
  return { items: results, grouped, count: results.length, byStar };
}
async function deleteInventory(env, uid, id) {
  const row = await env.DB.prepare('SELECT id FROM inventory WHERE id=? AND uid=?').bind(Number(id) || 0, uid).first();
  if (!row) return fail('背包中无此角色', 404);
  await env.DB.prepare('DELETE FROM inventory WHERE id=? AND uid=?').bind(Number(id), uid).run();
  return reply({ ok: true });
}
function inventoryText(items) {
  return items.map(r => `${'★'.repeat(r.star)} ${r.name}${r.is_up ? ' [UP]' : ''}${r.is_pity ? ' [保底]' : ''}　来源:${r.pool_name || r.pool_id}`).join('\n');
}
async function exportInventory(request, env, uid) {
  const format = String((new URL(request.url).searchParams.get('format') || 'txt')).toLowerCase();
  const { items } = await getInventory(env, uid);
  if (format === 'json') {
    return new Response(JSON.stringify(items, null, 2), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="inventory.json"' } });
  }
  return new Response(inventoryText(items), { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': 'attachment; filename="inventory.txt"' } });
}

/* ================= 管理端鉴权（保持原样，不动账号/密码逻辑） ================= */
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
// 玩家端是否处于管理员登录态（用于自动注册 XingHe-AI 名与无限石头）
async function isAdminMode(request, env) { return !!(await requireAdmin(request, env)); }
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

/* ================= 管理端：卡池（保持原样） ================= */
async function adminPools(env) {
  const { results } = await env.DB.prepare('SELECT * FROM pools ORDER BY type, id').all();
  return reply({ pools: results.map(p => ({
    id: p.id, name: p.name, type: p.type, enabled: p.enabled,
    startAt: p.start_at, endAt: p.end_at,
    r5: pct(p.r5 || 0), r4: pct(p.r4), r3: pct(p.r3), r2: pct(p.r2),
    upRate: (p.up_rate / 10000).toFixed(0) + '%',
    ups: safeJson(p.ups, []), note: p.note
  })) });
}
async function adminSavePool(request, env) {
  const b = await bodyOf(request);
  const id = String(b.id || '').trim();
  const name = String(b.name || '').trim();
  const type = String(b.type || '');
  if (!id || !name || !['normal', 'archive', 'festival'].includes(type)) return fail('id/name/type 不合法');
  const startAt = Number(b.startAt), endAt = Number(b.endAt);
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) return fail('时间窗不合法');
  const r5 = b.r5 ? ppmFromPct(b.r5) : 0, r4 = ppmFromPct(b.r4), r3 = ppmFromPct(b.r3), r2 = ppmFromPct(b.r2);
  const upRate = ppmFromPct(b.upRate);
  if (r5 + r4 + r3 + r2 > PPM) return fail('概率总和不能超过 100%');
  const now = Date.now();
  await env.DB.prepare(`
    INSERT INTO pools (id,name,type,enabled,start_at,end_at,r4,r3,r2,r5,up_rate,ups,note,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, type=excluded.type, enabled=excluded.enabled,
      start_at=excluded.start_at, end_at=excluded.end_at,
      r4=excluded.r4, r3=excluded.r3, r2=excluded.r2, r5=excluded.r5, up_rate=excluded.up_rate,
      ups=excluded.ups, note=excluded.note, updated_at=excluded.updated_at
  `).bind(
    id, name, type, b.enabled ? 1 : 0, startAt, endAt, r4, r3, r2, r5, upRate,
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
async function adminDeletePool(env, id) {
  // 仅删除卡池配置；背包中的角色是快照，不受影响
  await env.DB.prepare('DELETE FROM pools WHERE id=?').bind(id).run();
  return reply({ ok: true });
}
async function adminDraws(env, limit) {
  // 按玩家 + 日期 + 卡池聚合，避免逐条平铺翻不到底
  const { results } = await env.DB.prepare(`
    SELECT d.uid, d.pool_id, u.nickname,
      date(d.created_at/1000, 'unixepoch', '+8 hours') AS day,
      COUNT(*) AS total,
      SUM(CASE WHEN d.star=5 THEN 1 ELSE 0 END) AS s5,
      SUM(CASE WHEN d.star=4 THEN 1 ELSE 0 END) AS s4,
      SUM(CASE WHEN d.star=3 THEN 1 ELSE 0 END) AS s3,
      SUM(CASE WHEN d.star=2 THEN 1 ELSE 0 END) AS s2,
      SUM(CASE WHEN d.star=1 THEN 1 ELSE 0 END) AS s1,
      SUM(CASE WHEN d.is_up=1 THEN 1 ELSE 0 END) AS ups,
      MAX(d.created_at) AS last_at
    FROM draw_logs d LEFT JOIN users u ON u.uid=d.uid
    GROUP BY d.uid, day, d.pool_id
    ORDER BY last_at DESC LIMIT ?
  `).bind(Math.min(Math.max(Number(limit) || 100, 1), 500)).all();
  return reply({ draws: results });
}

/* ================= 小游戏：通关得石头（服务端判定，防伪造） ================= */
// 猜拳：玩家出 0石头/1剪刀/2布；服务端随机出拳判定
function rpsOutcome(player) {
  const server = randInt(3);
  const win = (player + 3 - server) % 3 === 1; // player 胜 server
  const tie = player === server;
  return { server, win: !!win && !tie, tie };
}
async function minigamePlay(request, env, uid) {
  const b = await bodyOf(request);
  const game = String(b.game || '');
  let won = false, detail = {};
  if (game === 'rps') {
    const p = Number(b.choice);
    if (![0, 1, 2].includes(p)) return fail('出拳无效');
    const o = rpsOutcome(p);
    won = o.win;
    detail = { player: p, server: o.server, tie: o.tie };
  } else if (game === 'dice') {
    // 掷骰：玩家猜 1-6，掷中即通关
    const guess = Number(b.guess);
    if (!Number.isInteger(guess) || guess < 1 || guess > 6) return fail('点数需为 1-6');
    const point = randInt(6) + 1;
    won = point === guess;
    detail = { guess, point };
  } else if (game === 'flip') {
    // 翻牌：前端完成配对后回报步数，服务端校验步数合理即发奖（防伪造靠步进校验）
    const moves = Number(b.moves);
    if (!Number.isInteger(moves) || moves < 3 || moves > 40) return fail('步数无效');
    won = true;
    detail = { moves };
  } else {
    return fail('未知小游戏');
  }
  const now = Date.now();
  const stmts = [
    env.DB.prepare('UPDATE users SET stones=stones+?, updated_at=? WHERE uid=?').bind(MINIGAME_REWARD, now, uid),
    env.DB.prepare('INSERT INTO minigame_logs (uid,game,won,reward,created_at) VALUES (?,?,?,?,?)')
      .bind(uid, game, won ? 1 : 0, won ? MINIGAME_REWARD : 0, now)
  ];
  await env.DB.batch(stmts);
  const profile = await getProfile(env, uid);
  return reply({ won, reward: won ? MINIGAME_REWARD : 0, detail, profile });
}

/* ================= 管理端：顶部公告横幅 ================= */
async function adminGetAnnouncement(env) {
  let text = '';
  try {
    const row = await env.DB.prepare("SELECT v FROM app_meta WHERE k='announcement'").first();
    text = row ? String(row.v || '') : '';
  } catch (_) {}
  return reply({ text });
}
async function adminSetAnnouncement(request, env) {
  const b = await bodyOf(request);
  const text = String(b.text ?? '').slice(0, 300).trim();
  await env.DB.prepare("INSERT INTO app_meta (k,v) VALUES ('announcement',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
    .bind(text).run();
  return reply({ ok: true, text });
}

/* ================= 管理端：角色自定义（所有池所有星级） ================= */
// 通用角色配置提示词模板：{{THEME}} 主题、{{COUNT}} 角色数量、{{LIMITED}} 5★限定数量、{{POOL_ID}} 卡池ID
// 管理端可填入实际值后一键替换并复制，因此模板本身不含具体题材。
const AI_PROMPT = [
  '你是一个抽卡游戏的卡池角色配置生成器。请只输出一个 JSON 数组，不要输出任何解释文字、不要用 Markdown 代码块包裹。',
  '',
  '本次任务：',
  '- 主题：{{THEME}}',
  '- 生成角色数量：{{COUNT}}',
  '- 其中 5★ 限定角色数量：{{LIMITED}}',
  '- 所属卡池 ID：{{POOL_ID}}（global 表示全池通用，也可填 normal / archive / festival 或自定义卡池ID）',
  '',
  '每个元素的字段：',
  'name：角色名，字符串',
  'star：星级，只能是 1 / 2 / 3 / 4 / 5 的整数；5★ 显示为彩色，按卡池的5★概率单独抽取',
  'is_up：是否 UP，0 或 1',
  'is_limited：是否限定，0 或 1；填 1 时抽到会标注为 5★ 彩色（star=5 时自动视为限定）',
  'pool_id：所属卡池 ID',
  'weight：同星级内的抽取权重，正整数，默认 100，越大越容易抽到，0 表示永不抽到',
  '',
  '格式示例（角色请按主题重新创作，不要照抄）：',
  '[{"name":"角色A","star":5,"is_up":0,"is_limited":1,"pool_id":"{{POOL_ID}}","weight":100},' +
  '{"name":"角色B","star":4,"is_up":1,"is_limited":0,"pool_id":"{{POOL_ID}}","weight":100},' +
  '{"name":"角色C","star":3,"is_up":0,"is_limited":0,"pool_id":"{{POOL_ID}}","weight":100}]',
  '',
  '请覆盖多个星级并保证 5★ 限定数量符合要求。'
].join('\n');

async function adminCharacters(env, poolId) {
  let results;
  if (poolId && poolId !== 'all') {
    ({ results } = await env.DB.prepare('SELECT id,name,star,is_up,enabled,pool_id,weight,is_limited FROM characters WHERE pool_id=? ORDER BY star DESC, id').bind(poolId).all());
  } else {
    ({ results } = await env.DB.prepare('SELECT id,name,star,is_up,enabled,pool_id,weight,is_limited FROM characters ORDER BY pool_id, star DESC, id').all());
  }
  return reply({ characters: results });
}
async function adminSaveCharacter(request, env) {
  const b = await bodyOf(request);
  const name = String(b.name || '').trim().slice(0, 40);
  const star = Number(b.star);
  const poolId = String(b.pool_id || 'global').trim().slice(0, 60) || 'global';
  if (!name || ![1, 2, 3, 4, 5].includes(star)) return fail('角色名或星级不合法');
  const isUp = b.is_up ? 1 : 0, enabled = b.enabled === undefined ? 1 : (b.enabled ? 1 : 0);
  // star=5 即 5★（彩色），自动视为限定，进入卡池的 5★ 概率通道
  const isLimited = (star === 5 || b.is_limited) ? 1 : 0;
  let weight = Number(b.weight);
  if (!Number.isFinite(weight) || weight < 0 || weight > 100000) weight = 100;
  weight = Math.round(weight);
  if (b.id) {
    await env.DB.prepare('UPDATE characters SET name=?,star=?,is_up=?,enabled=?,pool_id=?,weight=?,is_limited=? WHERE id=?')
      .bind(name, star, isUp, enabled, poolId, weight, isLimited, Number(b.id)).run();
  } else {
    await env.DB.prepare('INSERT INTO characters (name,star,is_up,enabled,pool_id,weight,is_limited) VALUES (?,?,?,?,?,?,?)')
      .bind(name, star, isUp, enabled, poolId, weight, isLimited).run();
  }
  return reply({ ok: true });
}
async function adminDeleteCharacter(env, id) {
  await env.DB.prepare('DELETE FROM characters WHERE id=?').bind(Number(id) || 0).run();
  return reply({ ok: true });
}
async function adminClearCharacters(env) {
  const info = await env.DB.prepare('DELETE FROM characters').run();
  return reply({ ok: true, deleted: Number(info?.changes) || 0 });
}
async function adminImportCharacters(request, env) {
  const b = await bodyOf(request);
  const poolId = String(b.pool_id || 'global').trim().slice(0, 60) || 'global';
  let items = b.items;
  if (typeof items === 'string') items = safeJson(items, null);
  if (!Array.isArray(items)) return fail('需要 JSON 数组');
  items = items.slice(0, 200);
  const stmts = [];
  const now = Date.now();
  for (const it of items) {
    const name = String(it?.name || '').trim().slice(0, 40);
    const star = Number(it?.star);
    if (!name || ![1, 2, 3, 4, 5].includes(star)) continue;
    const pid = String(it?.pool_id || poolId).trim().slice(0, 60) || poolId;
    let weight = Number(it?.weight);
    if (!Number.isFinite(weight) || weight < 0 || weight > 100000) weight = 100;
    weight = Math.round(weight);
    stmts.push(env.DB.prepare('INSERT INTO characters (name,star,is_up,enabled,pool_id,weight,is_limited) VALUES (?,?,?,?,?,?,?)')
      .bind(name, star, it?.is_up ? 1 : 0, 1, pid, weight, (star === 5 || it?.is_limited) ? 1 : 0));
  }
  if (!stmts.length) return fail('没有有效的角色数据');
  await env.DB.batch(stmts);
  return reply({ ok: true, imported: stmts.length });
}

/* ================= 管理端：测试额度 & 背包管理 & 导出 ================= */
// 管理员发放：可指定 uid 或用户名（nickname）。用户名必须已存在且唯一，否则报错。
async function adminGrantStones(request, env, admin) {
  const b = await bodyOf(request);
  let amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0) return fail('额度必须为正数');
  amount = Math.min(Math.floor(amount), TEST_STONE_MAX);

  let targetUid = validUid(b.uid) ? b.uid : '';
  const byName = String(b.nickname || '').trim().slice(0, 20);
  if (!targetUid && byName) {
    const { results } = await env.DB.prepare('SELECT uid FROM users WHERE nickname=?').bind(byName).all();
    if (!results.length) return fail('找不到该用户名的玩家');
    if (results.length > 1) return fail('该用户名存在重复，无法唯一确定玩家');
    targetUid = results[0].uid;
  }
  if (!targetUid) targetUid = await uidFromIP(request);

  const exists = await env.DB.prepare('SELECT uid FROM users WHERE uid=?').bind(targetUid).first();
  if (!exists) {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO users (uid,nickname,stones,total_pulls,sign_date,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
        .bind(targetUid, DEFAULT_NICKNAME, DEFAULT_STONES, 0, '', now, now),
      env.DB.prepare('INSERT OR IGNORE INTO user_pity (uid,pool_type,pity,updated_at) VALUES (?,?,?,?)').bind(targetUid, 'normal', 0, now),
      env.DB.prepare('INSERT OR IGNORE INTO user_pity (uid,pool_type,pity,updated_at) VALUES (?,?,?,?)').bind(targetUid, 'archive', 0, now),
      env.DB.prepare('INSERT OR IGNORE INTO user_pity (uid,pool_type,pity,updated_at) VALUES (?,?,?,?)').bind(targetUid, 'festival', 0, now)
    ]);
  }
  await env.DB.prepare('UPDATE users SET stones=stones+?, updated_at=? WHERE uid=?').bind(amount, Date.now(), targetUid).run();
  await env.DB.prepare('INSERT INTO stone_grants (admin_id,uid,amount,created_at) VALUES (?,?,?,?)')
    .bind(admin.id, targetUid, amount, Date.now()).run();
  const { results: named } = await env.DB.prepare('SELECT nickname FROM users WHERE uid=?').bind(targetUid).all();
  return reply({ ok: true, amount, capped: Number(b.amount) > TEST_STONE_MAX, uid: targetUid, nickname: named[0]?.nickname || '', profile: await getProfile(env, targetUid) });
}
async function adminInventory(env, uid) {
  if (uid && uid !== 'all') return getInventory(env, uid);
  const { results } = await env.DB.prepare('SELECT id,uid,pool_id,pool_name,name,star,is_up,is_pity,created_at FROM inventory ORDER BY id DESC LIMIT 500').all();
  return reply({ items: results, count: results.length, byStar: null });
}
async function adminDeleteInventory(env, id) {
  await env.DB.prepare('DELETE FROM inventory WHERE id=?').bind(Number(id) || 0).run();
  return reply({ ok: true });
}
async function adminExport(request, env) {
  const url = new URL(request.url);
  const type = url.searchParams.get('type') || 'characters';
  const format = (url.searchParams.get('format') || 'json').toLowerCase();
  let rows;
  if (type === 'inventory') {
    ({ results: rows } = await env.DB.prepare('SELECT id,uid,pool_id,pool_name,name,star,is_up,is_pity,created_at FROM inventory ORDER BY id DESC').all());
  } else {
    ({ results: rows } = await env.DB.prepare('SELECT id,name,star,is_up,is_limited,enabled,pool_id,weight FROM characters ORDER BY pool_id, star DESC, id').all());
  }
  if (format === 'txt') {
    const text = rows.map(r => type === 'inventory'
      ? `${'★'.repeat(r.star)} ${r.name}${r.is_up ? ' [UP]' : ''}　uid:${r.uid}　来源:${r.pool_name || r.pool_id}`
      : `${r.is_limited ? '★5 限定' : '★'.repeat(r.star)} ${r.name}${r.is_up ? ' [UP]' : ''}　池:${r.pool_id}　权重:${r.weight ?? 100}${r.enabled ? '' : ' (停用)'}`
    ).join('\n');
    return new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${type}.txt"` } });
  }
  return new Response(JSON.stringify(rows, null, 2), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${type}.json"` } });
}

/* ================= 自动建表 + 迁移（首次请求执行，幂等） ================= */
const CORE_DDL = [
  "CREATE TABLE IF NOT EXISTS users (\n  uid TEXT PRIMARY KEY,\n  nickname TEXT NOT NULL DEFAULT 'Player',\n  stones INTEGER NOT NULL DEFAULT 24000,\n  total_pulls INTEGER NOT NULL DEFAULT 0,\n  sign_date TEXT NOT NULL DEFAULT '',\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL\n);",
  "CREATE TABLE IF NOT EXISTS user_pity (\n  uid TEXT NOT NULL,\n  pool_type TEXT NOT NULL,\n  pity INTEGER NOT NULL DEFAULT 0,\n  updated_at INTEGER NOT NULL,\n  PRIMARY KEY (uid, pool_type)\n);",
  "CREATE TABLE IF NOT EXISTS pools (\n  id TEXT PRIMARY KEY,\n  name TEXT NOT NULL,\n  type TEXT NOT NULL,\n  enabled INTEGER NOT NULL DEFAULT 1,\n  start_at INTEGER NOT NULL,\n  end_at INTEGER NOT NULL,\n  r4 INTEGER NOT NULL,\n  r3 INTEGER NOT NULL,\n  r2 INTEGER NOT NULL,\n  r5 INTEGER NOT NULL DEFAULT 0,\n  up_rate INTEGER NOT NULL,\n  ups TEXT NOT NULL DEFAULT '[]',\n  note TEXT NOT NULL DEFAULT '',\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL\n);",
  "CREATE INDEX IF NOT EXISTS idx_pools_current ON pools(enabled, start_at, end_at);",
  "CREATE TABLE IF NOT EXISTS characters (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  name TEXT NOT NULL,\n  star INTEGER NOT NULL,\n  is_up INTEGER NOT NULL DEFAULT 0,\n  enabled INTEGER NOT NULL DEFAULT 1,\n  pool_id TEXT NOT NULL DEFAULT 'global',\n  weight INTEGER NOT NULL DEFAULT 100,\n  is_limited INTEGER NOT NULL DEFAULT 0\n);",
  "CREATE TABLE IF NOT EXISTS inventory (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  uid TEXT NOT NULL,\n  pool_id TEXT NOT NULL DEFAULT '',\n  pool_name TEXT NOT NULL DEFAULT '',\n  name TEXT NOT NULL,\n  star INTEGER NOT NULL,\n  is_up INTEGER NOT NULL DEFAULT 0,\n  is_pity INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL\n);",
  "CREATE INDEX IF NOT EXISTS idx_inventory_uid ON inventory(uid, id DESC);",
  "CREATE TABLE IF NOT EXISTS stone_grants (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  admin_id INTEGER NOT NULL,\n  uid TEXT NOT NULL,\n  amount INTEGER NOT NULL,\n  created_at INTEGER NOT NULL\n);",
  "CREATE TABLE IF NOT EXISTS draw_logs (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  uid TEXT NOT NULL,\n  pool_id TEXT NOT NULL,\n  star INTEGER NOT NULL,\n  char_name TEXT NOT NULL,\n  is_up INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL\n);",
  "CREATE INDEX IF NOT EXISTS idx_draw_logs_uid ON draw_logs(uid, id DESC);",
  "CREATE TABLE IF NOT EXISTS admins (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  username TEXT NOT NULL UNIQUE,\n  password_hash TEXT NOT NULL,\n  created_at INTEGER NOT NULL\n);",
  "CREATE TABLE IF NOT EXISTS admin_sessions (\n  token TEXT PRIMARY KEY,\n  admin_id INTEGER NOT NULL,\n  expires_at INTEGER NOT NULL\n);",
  "CREATE TABLE IF NOT EXISTS minigame_logs (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  uid TEXT NOT NULL,\n  game TEXT NOT NULL,\n  won INTEGER NOT NULL DEFAULT 0,\n  reward INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL\n);",
  "CREATE INDEX IF NOT EXISTS idx_minigame_uid ON minigame_logs(uid, id DESC);"
];
const SEED_SQL = [
  "INSERT OR IGNORE INTO characters (id,name,star,is_up,pool_id) VALUES\n  (1, CAST(X'e6a1a3e6a188c2b7e99bb6' AS TEXT), 4, 1, 'global'), (2, CAST(X'e6a1a3e6a188c2b7e5a3b9' AS TEXT), 4, 1, 'global'), (3, CAST(X'e7ab8be7bb98c2b7e8b4b0' AS TEXT), 4, 0, 'global'), (4, CAST(X'e6989fe5b191c2b7e88286' AS TEXT), 4, 0, 'global'),\n  (10, CAST(X'e5ada6e7949fc2b7e891b5' AS TEXT), 3, 0, 'global'), (11, CAST(X'e5ada6e7949fc2b7e69eab' AS TEXT), 3, 0, 'global'), (12, CAST(X'e5ada6e7949fc2b7e5879b' AS TEXT), 3, 0, 'global'), (13, CAST(X'e5ada6e7949fc2b7e6beaa' AS TEXT), 3, 0, 'global'),\n  (20, CAST(X'e5ada6e59198c2b741' AS TEXT), 2, 0, 'global'), (21, CAST(X'e5ada6e59198c2b742' AS TEXT), 2, 0, 'global'), (22, CAST(X'e5ada6e59198c2b743' AS TEXT), 2, 0, 'global'), (23, CAST(X'e5ada6e59198c2b744' AS TEXT), 2, 0, 'global'),\n  (30, CAST(X'e5ada6e59198c2b7e794b2' AS TEXT), 1, 0, 'global'), (31, CAST(X'e5ada6e59198c2b7e4b999' AS TEXT), 1, 0, 'global'), (32, CAST(X'e5ada6e59198c2b7e4b899' AS TEXT), 1, 0, 'global'), (33, CAST(X'e5ada6e59198c2b7e4b881' AS TEXT), 1, 0, 'global');",
  "INSERT OR IGNORE INTO pools (id, name, type, enabled, start_at, end_at, r4, r3, r2, up_rate, ups, note, created_at, updated_at) VALUES\n  ('normal', CAST(X'e699aee9809ae68b9be58b9f' AS TEXT), 'normal', 1, 0, 4102444800000, 3000, 27000, 370000, 500000,\n   CAST(X'5b7b226e616d65223a22e6a1a3e6a188c2b7e99bb6222c2273746172223a347d2c7b226e616d65223a22e5ada6e7949fc2b7e891b5222c2273746172223a337d5d' AS TEXT), CAST(X'e59fbae7a180e6a682e78e8720c2b720e5bda9e4b8ad2035302520e58d872034e29885' AS TEXT), 0, 0),\n  ('archive', CAST(X'e6a1a3e6a188e68b9be58b9f' AS TEXT), 'archive', 1, 0, 4102444800000, 6000, 40000, 370000, 700000,\n   CAST(X'5b7b226e616d65223a22e6a1a3e6a188c2b7e99bb6222c2273746172223a347d2c7b226e616d65223a22e6a1a3e6a188c2b7e5a3b9222c2273746172223a347d5d' AS TEXT), CAST(X'e6a1a3e6a188e58aa0e6889020c2b72034e298852f33e2988520e6a682e78e87e68f90e9ab98' AS TEXT), 0, 0);",
  "INSERT OR IGNORE INTO admins (id, username, password_hash, created_at) VALUES\n  (1, 'admin', 'pbkdf2$100000$8019eab352008b086765e7b087f56723$182adce78f3f2c3b7555e75e3815000e7d6d78b1f4e27fc4e799644174cc6f25', 0);"
];
// 周年庆/FES 池：独立种子，用单独的 app_meta 标记，保证线上老库升级后也能自动获得。
// 4★(彩)概率翻倍至 1.2%，双 UP 可选一人定向提升（up_rate 80%），100 抽必出彩、200 抽天井。
const FESTIVAL_SEED_SQL = [
  "INSERT OR IGNORE INTO characters (id,name,star,is_up,enabled,pool_id) VALUES\n  (60, CAST(X'E6989FE9878EC2B7E591A8E5B9B4' AS TEXT), 4, 1, 1, 'festival'), (61, CAST(X'E799BDE5AD90C2B7E591A8E5B9B4' AS TEXT), 4, 1, 1, 'festival');",
  "INSERT OR IGNORE INTO pools (id, name, type, enabled, start_at, end_at, r4, r3, r2, up_rate, ups, note, created_at, updated_at) VALUES\n  ('festival', CAST(X'E591A8E5B9B4E5BA86E68B9BE58B9F' AS TEXT), 'festival', 1, 0, 4102444800000, 12000, 40000, 370000, 800000,\n   CAST(X'5B7B226E616D65223A22E6989FE9878EC2B7E591A8E5B9B4222C2273746172223A347D2C7B226E616D65223A22E799BDE5AD90C2B7E591A8E5B9B4222C2273746172223A347D5D' AS TEXT), CAST(X'E2988534E6A682E78E87E7BFBBE5808D28312E322529C2B7E58F8C5550E58FAFE98089E4B880E4BABAE5AE9AE59091E68F90E58D87C2B7313030E68ABDE5BF85E587BAE5BDA9C2B7323030E68ABDE5A4A9E4BA95' AS TEXT), 0, 0);"
];

// 初始化只在"当前请求内"创建并 await Promise，绝不在模块级缓存 Promise。
// Cloudflare 的 handle_cross_request_promise_resolution 要求 Promise 只能在创建它的请求里 settle，
// 若把 Promise 存到模块作用域供后续请求复用，请求结束后再 settle 会被丢弃并报错。
// 这里改用同步 boolean 标记；所有 DDL 幂等 + app_meta 保护，并发重复执行安全。
let _schemaDone = false;
async function ensureSchema(env) {
  if (_schemaDone) return;
  await (async () => {
    // 每条 DDL 独立执行，避免某条在老库上失败导致整段迁移中断
    for (const s of CORE_DDL) {
      try { await env.DB.prepare(s).run(); } catch (_) {}
    }
    // 迁移：老库缺列逐个补（try/catch 保证某条失败不中断）。SQL 保持纯 ASCII。
    try { await env.DB.prepare("ALTER TABLE characters ADD COLUMN pool_id TEXT NOT NULL DEFAULT 'global'").run(); } catch (_) {}
    try { await env.DB.prepare('ALTER TABLE characters ADD COLUMN weight INTEGER NOT NULL DEFAULT 100').run(); } catch (_) {}
    try { await env.DB.prepare('ALTER TABLE characters ADD COLUMN is_limited INTEGER NOT NULL DEFAULT 0').run(); } catch (_) {}
    try { await env.DB.prepare('ALTER TABLE pools ADD COLUMN r5 INTEGER NOT NULL DEFAULT 0').run(); } catch (_) {}
    try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_characters_pool ON characters(pool_id, star)').run(); } catch (_) {}
    // 种子只写一次：用 app_meta 记录，避免管理员清空角色后 Worker 重启又把默认角色灌回来
    try { await env.DB.prepare('CREATE TABLE IF NOT EXISTS app_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)').run(); } catch (_) {}
    let seeded = false;
    try { seeded = !!(await env.DB.prepare("SELECT v FROM app_meta WHERE k='characters_seeded'").first()); } catch (_) {}
    if (!seeded) {
      // 已有角色（老库升级）则不灌种子，只打标记；空库才灌默认角色
      let hasChars = 0;
      try { const row = await env.DB.prepare('SELECT COUNT(*) c FROM characters').first(); hasChars = Number(row?.c) || 0; } catch (_) {}
      if (!hasChars) {
        for (const s of SEED_SQL) {
          try { await env.DB.prepare(s).run(); } catch (_) {}
        }
      }
      try { await env.DB.prepare("INSERT OR REPLACE INTO app_meta (k,v) VALUES ('characters_seeded','1')").run(); } catch (_) {}
    }
    // 周年庆/FES 池独立种子：老库升级后自动获得一次；用独立标记保证删除后不复活
    let fesSeeded = false;
    try { fesSeeded = !!(await env.DB.prepare("SELECT v FROM app_meta WHERE k='festival_seeded'").first()); } catch (_) {}
    if (!fesSeeded) {
      for (const s of FESTIVAL_SEED_SQL) {
        try { await env.DB.prepare(s).run(); } catch (_) {}
      }
      try { await env.DB.prepare("INSERT OR REPLACE INTO app_meta (k,v) VALUES ('festival_seeded','1')").run(); } catch (_) {}
    }

    // ===== 一次性数据重置（本次更新专属）=====
    // 清空所有玩家账号数据 + 卡池（→全部卡池未定）。不动管理员账号/密码、不动角色库。
    // 依赖 app_meta 标记，仅执行一次；重启/再次部署不会重复清空玩家后来产生的数据。
    let resetDone = '';
    try { const row = await env.DB.prepare("SELECT v FROM app_meta WHERE k='data_reset_tag'").first(); resetDone = row ? String(row.v) : ''; } catch (_) {}
    if (resetDone !== DATA_RESET_TAG) {
      const resetStmts = [
        'DELETE FROM users',
        'DELETE FROM user_pity',
        'DELETE FROM inventory',
        'DELETE FROM draw_logs',
        'DELETE FROM minigame_logs',
        'DELETE FROM stone_grants',
        'DELETE FROM pools'
      ];
      for (const s of resetStmts) {
        try { await env.DB.prepare(s).run(); } catch (_) {}
      }
      try { await env.DB.prepare("INSERT OR REPLACE INTO app_meta (k,v) VALUES ('data_reset_tag',?)").bind(DATA_RESET_TAG).run(); } catch (_) {}
    }

    // ===== 恢复周年庆池（修复被上面重置误删的问题）=====
    // 背景：旧版本里 festival 种子先执行、随后重置 DELETE FROM pools 把周年庆池一起删了，
    // 而 festival_seeded 标记仍在，导致周年庆池永久消失。这里在重置之后补种一次，
    // 用独立标记保证只执行一次；之后管理员若主动删除周年庆池，不会再复活。
    let fesRestored = false;
    try { fesRestored = !!(await env.DB.prepare("SELECT v FROM app_meta WHERE k='festival_restored_v2'").first()); } catch (_) {}
    if (!fesRestored) {
      let hasFes = false;
      try { hasFes = !!(await env.DB.prepare("SELECT id FROM pools WHERE id='festival'").first()); } catch (_) {}
      if (!hasFes) {
        for (const s of FESTIVAL_SEED_SQL) {
          try { await env.DB.prepare(s).run(); } catch (_) {}
        }
      }
      try { await env.DB.prepare("INSERT OR REPLACE INTO app_meta (k,v) VALUES ('festival_restored_v2','1')").run(); } catch (_) {}
    }

    // ===== 恢复默认三池（普通 / 档案 / 周年庆）=====
    // 之前的一次性重置把 pools 清空，只补回了周年庆池，普通与档案池一直缺卡池未定。
    // 这里用独立标记做一次性补种：INSERT OR IGNORE 只补缺失的池，已有配置不覆盖；
    // 之后管理员若主动删除某个池，不会因重启而复活。
    let poolsRestored = false;
    try { poolsRestored = !!(await env.DB.prepare("SELECT v FROM app_meta WHERE k='pools_restored_v3'").first()); } catch (_) {}
    if (!poolsRestored) {
      // 只补默认三池；INSERT OR IGNORE 保证已存在的池不被覆盖
      const DEFAULT_POOLS_SEED = [
        SEED_SQL.find(s => s.includes('INSERT OR IGNORE INTO pools')),
        FESTIVAL_SEED_SQL.find(s => s.includes('INSERT OR IGNORE INTO pools'))
      ].filter(Boolean);
      for (const s of DEFAULT_POOLS_SEED) {
        try { await env.DB.prepare(s).run(); } catch (_) {}
      }
      // 周年庆默认角色（仅当 60/61 不存在时补，幂等）
      try { await env.DB.prepare(FESTIVAL_SEED_SQL[0]).run(); } catch (_) {}
      try { await env.DB.prepare("INSERT OR REPLACE INTO app_meta (k,v) VALUES ('pools_restored_v3','1')").run(); } catch (_) {}
    }
  })();
  _schemaDone = true;
}

/* ================= 路由 ================= */
async function route(request, env) {
  const { pathname, searchParams } = new URL(request.url);
  const method = request.method;

  await ensureSchema(env);

  if (pathname === '/api/public/pools' && method === 'GET') return publicPools(env);
  if (pathname === '/api/public/announcement' && method === 'GET') return publicAnnouncement(env);

  if (pathname.startsWith('/api/')) {
    const { uid } = await ensureUser(request, env);
    // 管理员登录态：玩家端自动使用 XingHe-AI 名 + 无限石头。管理端接口自身鉴权不受影响。
    const adminMode = await isAdminMode(request, env);
    if (adminMode) {
      // 管理员登录成功后，其玩家身份自动注册为专属名 XingHe-AI（持久化，供榜单/发放识别）
      try {
        const au = await env.DB.prepare('SELECT nickname FROM users WHERE uid=?').bind(uid).first();
        if (au && au.nickname !== ADMIN_NICKNAME) {
          await env.DB.prepare('UPDATE users SET nickname=?, updated_at=? WHERE uid=?').bind(ADMIN_NICKNAME, Date.now(), uid).run();
        }
      } catch (_) {}
    }

    // 今日榜单（赚钱/抽卡/欧皇）+ 我的今日战绩
    if (pathname === '/api/public/leaderboards' && method === 'GET') return publicLeaderboards(env, uid);

    if (pathname === '/api/me' && method === 'GET') return reply(await getProfile(env, uid, adminMode));
    if (pathname === '/api/me' && method === 'POST') {
      if (adminMode) return reply({ ok: true, profile: await getProfile(env, uid, true) });
      const b = await bodyOf(request);
      const nick = String(b.nickname || '').trim().slice(0, 20);
      const invalid = await validateNickname(env, uid, nick);
      if (invalid) return fail(invalid);
      await env.DB.prepare('UPDATE users SET nickname=?, updated_at=? WHERE uid=?').bind(nick, Date.now(), uid).run();
      return reply({ ok: true, profile: await getProfile(env, uid) });
    }

    // 小游戏：通关得石头
    if (pathname === '/api/minigame/play' && method === 'POST') return minigamePlay(request, env, uid);

    if (pathname === '/api/auth/signin' && method === 'POST') {
      const b = await bodyOf(request);
      if (b.nickname && !adminMode) {
        const nick = String(b.nickname).trim().slice(0, 20);
        const invalid = await validateNickname(env, uid, nick);
        if (invalid) return fail(invalid);
        if (nick) await env.DB.prepare('UPDATE users SET nickname=?, updated_at=? WHERE uid=?').bind(nick, Date.now(), uid).run();
      }
      const today = todayCN();
      const u = await getProfile(env, uid, adminMode);
      if (u.signDate === today) return reply({ ok: false, message: '今日已签到', profile: u });
      await env.DB.prepare('UPDATE users SET stones=stones+?, sign_date=?, updated_at=? WHERE uid=? AND sign_date<>?')
        .bind(SIGNIN_BONUS, today, Date.now(), uid, today).run();
      return reply({ ok: true, bonus: SIGNIN_BONUS, profile: await getProfile(env, uid, adminMode) });
    }

    if (pathname === '/api/gacha/draw' && method === 'POST') return draw(request, env, uid, adminMode);

    // 玩家背包
    if (pathname === '/api/inventory' && method === 'GET') return reply(await getInventory(env, uid));
    if (pathname === '/api/inventory/export' && method === 'GET') return exportInventory(request, env, uid);
    const invDel = pathname.match(/^\/api\/inventory\/(\d+)$/);
    if (invDel && method === 'DELETE') return deleteInventory(env, uid, invDel[1]);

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
      if (pathname === '/api/admin/announcement' && method === 'GET') return adminGetAnnouncement(env);
      if (pathname === '/api/admin/announcement' && method === 'POST') return adminSetAnnouncement(request, env);
      if (pathname === '/api/admin/pools' && method === 'GET') return adminPools(env);
      if (pathname === '/api/admin/pools' && method === 'POST') return adminSavePool(request, env);
      const toggle = pathname.match(/^\/api\/admin\/pools\/([^/]+)\/toggle$/);
      if (toggle && method === 'POST') return adminTogglePool(env, toggle[1]);
      const poolDel = pathname.match(/^\/api\/admin\/pools\/([^/]+)$/);
      if (poolDel && method === 'DELETE') return adminDeletePool(env, decodeURIComponent(poolDel[1]));
      if (pathname === '/api/admin/draws' && method === 'GET') return adminDraws(env, searchParams.get('limit'));

      if (pathname === '/api/admin/characters' && method === 'GET') return adminCharacters(env, searchParams.get('poolId'));
      if (pathname === '/api/admin/characters' && method === 'POST') return adminSaveCharacter(request, env);
      if (pathname === '/api/admin/characters/import' && method === 'POST') return adminImportCharacters(request, env);
      if (pathname === '/api/admin/characters/all' && method === 'DELETE') return adminClearCharacters(env);
      const charDel = pathname.match(/^\/api\/admin\/characters\/(\d+)$/);
      if (charDel && method === 'DELETE') return adminDeleteCharacter(env, charDel[1]);
      if (pathname === '/api/admin/ai-prompt' && method === 'GET') return reply({ prompt: AI_PROMPT });

      if (pathname === '/api/admin/test-stones' && method === 'POST') return adminGrantStones(request, env, admin);
      if (pathname === '/api/admin/inventory' && method === 'GET') return adminInventory(env, searchParams.get('uid'));
      const adminInvDel = pathname.match(/^\/api\/admin\/inventory\/(\d+)$/);
      if (adminInvDel && method === 'DELETE') return adminDeleteInventory(env, adminInvDel[1]);
      if (pathname === '/api/admin/export' && method === 'GET') return adminExport(request, env);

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
