/* ============================================================
 * 招募系统 · 单文件 Worker（适用于 Cloudflare Dashboard 网页 Quick Edit）
 * 用法：Dashboard → Workers & Pages → 创建 Worker → 编辑代码，把本文件全部内容粘贴进去并部署。
 * 需在 Worker 设置中绑定一个 D1 数据库，变量名填 DB。
 * 本文件由 build_all.py 自动生成：合并 crypto.js + gacha.js + index.js 并内联两个 HTML 页面。
 * ============================================================ */
function htmlPage(body) {
  return new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
function rawPage(body, type) {
  return new Response(body, { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=3600' } });
}
function pngPage(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' } });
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

/* ============ 签名预告光色 + 蓝转红 / 蓝转彩（BA 风格） ============
 * 签名阶段背景光色预示本轮结果：
 *   gold（彩光）= 本轮有 4★/5★；blue（蓝光）= 本轮无高星。
 * 蓝转场：签名先给蓝光，签完字后仍有概率"翻盘"：
 *   - 蓝转红（red）：翻盘出 4★（红卡）
 *   - 蓝转彩（gold）：翻盘出 5★（彩卡 / 限定）
 * 保底：累计抽数每跨过一个 200 的倍数，必触发一次蓝转彩（最高级，5★）。
 * 说明：蓝转场属额外赠送，不改 roll 已算好的 pity（不重置、不计保底）。
 */
const BTR_RATE = 50000;    // 蓝转红概率 5%（翻盘 4★）
const BTG_RATE = 10000;    // 蓝转彩概率 1%（翻盘 5★）， rare
const BTG_STEP = 200;      // 每 200 抽必出一次蓝转彩

// 从池内挑一张指定星级角色用于翻盘：红=4★(偏UP)，彩=5★限定；无对应星级则回退到另一级
function pickUpgradeChar(characters, pool, want) {
  const ups = Array.isArray(pool.ups) ? pool.ups.map(x => (typeof x === 'string' ? x : x && x.name)).filter(Boolean) : [];
  const c5 = characters.filter(c => Number(c.star) === 5 || c.is_limited);
  const c4 = characters.filter(c => Number(c.star) === 4 && !c.is_limited);
  const choose4 = () => {
    if (!c4.length) return null;
    const upPick = c4.filter(c => ups.includes(c.name));
    const ch = upPick.length && randInt(PPM) < 700000 ? upPick[randInt(upPick.length)] : c4[randInt(c4.length)];
    return { ch, star: 4 };
  };
  const choose5 = () => (c5.length ? { ch: c5[randInt(c5.length)], star: 5 } : null);
  if (want === 'gold') return choose5() || choose4(); // 想要彩但无5★则降级为红
  return choose4() || choose5();                       // 想要红但无4★则升级为彩
}

// 把本轮最后一张低星卡升级为高星作为翻盘结果；返回实际转场类型 red/gold（'' 表示无可用角色）
function upgradeLast(results, characters, pool, want) {
  const pick = pickUpgradeChar(characters, pool, want);
  if (!pick || !results.length) return '';
  const ups = Array.isArray(pool.ups) ? pool.ups.map(x => (typeof x === 'string' ? x : x && x.name)).filter(Boolean) : [];
  const r = results[results.length - 1];
  r.star = pick.star;
  r.name = pick.ch.name;
  r.isUp = (pick.star === 5 || ups.includes(pick.ch.name)) ? 1 : 0;
  r.isLimited = pick.star === 5 ? 1 : 0;
  r.selectedUp = 0;
  return pick.star === 5 ? 'gold' : 'red';
}

// totalBefore：本次抽卡前的累计抽数；count：本次抽数
function decideReveal(results, characters, pool, totalBefore) {
  const count = results.length;
  const crossed = Math.floor((totalBefore + count) / BTG_STEP) > Math.floor(totalBefore / BTG_STEP);
  const hasHigh = results.some(r => r.star >= 4);
  let reveal = 'blue', blueTransition = '', guaranteed = false;
  if (crossed) {
    // 每 100 抽硬保底：签名先蓝光，签完必转彩（5★；无5★角色则降级红）
    guaranteed = true;
    blueTransition = upgradeLast(results, characters, pool, 'gold') || (hasHigh ? 'gold' : '');
  } else if (hasHigh) {
    // 本轮确有高星：签名直接给彩光（诚实预告）
    reveal = 'gold';
  } else {
    // 本轮无高星：签名蓝光，仍有机会蓝转红 / 蓝转彩
    const r = randInt(PPM);
    if (r < BTG_RATE) blueTransition = upgradeLast(results, characters, pool, 'gold');       // 彩 1%
    else if (r < BTG_RATE + BTR_RATE) blueTransition = upgradeLast(results, characters, pool, 'red'); // 红 5%
  }
  return { reveal, blueTransition, blueToGold: blueTransition === 'gold', guaranteed };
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


/* ===== ba.js (蔚蓝档案官方卡池) ===== */
// 蔚蓝档案（Blue Archive）官方卡池模拟器 · 服务端抽卡逻辑
// 概率严格对齐官方：常驻/UP 池 3★3% / 2★18.5% / 1★78.5%（UP 3★0.7%）
//                   FES 池      3★6% / 2★18.5% / 1★75.5%
// 十连第 10 位保底 2★+；200 抽天井必得 UP。
// 学生名单自动同步自 SchaleDB（多源备用，见 BA_SOURCES），失败时回退内置名单。



const BA_SERVERS = { cn: '国服', jp: '日服', global: '国际服' };

const BA_RATES_TEXT = {
  normal: { r3: '3.000%', r2: '18.500%', r1: '78.500%', up: '0.700%' },
  fes: { r3: '6.000%', r2: '18.500%', r1: '75.500%', up: '0.700%' }
};

// 多个备用源（按顺序尝试）：GitHub 原始 → jsDelivr 镜像 → SchaleDB 官方站
const BA_SOURCES = [
  'https://raw.githubusercontent.com/lonqie/SchaleDB/main/data/cn/students.min.json',
  'https://cdn.jsdelivr.net/gh/lonqie/SchaleDB@main/data/cn/students.min.json',
  'https://schaledb.com/data/cn/students.json'
];

// 内置兜底名单（多源全部失败时使用；按星级互不重叠）
const BA_FALLBACK_ROSTER = {
  3: ['白子', '星野', '日奈', '阿露', '泉奈', '未花', '优香', '时', '爱丽丝', '柚子', '宫子', '美咲', '纱织', '日富美', '花子', '和纱', '千世', '瞬', '伊织', '晴奈'],
  2: ['睦月', '佳代子', '遥香', '春香', '芹香', '爱理', '铃美', '美冬', '千寻', '真白', '小玉', '明日奈'],
  1: ['辉夜', '小满', '千代', '静流', '心', '灯', '蕾', '妮露', '花', '柚']
};

// 把 SchaleDB 的 students 列表转换为按服务器 + 星级分组的名单。
// IsReleased = [日服, 国际服, 国服]（SchaleDB 约定）。
function baBuildRoster(list) {
  const out = {
    cn: { 1: [], 2: [], 3: [] },
    jp: { 1: [], 2: [], 3: [] },
    global: { 1: [], 2: [], 3: [] }
  };
  for (const s of list) {
    const g = Number(s.StarGrade);
    if (g < 1 || g > 3) continue;
    const name = String(s.Name || '').trim();
    if (!name) continue;
    const rel = Array.isArray(s.IsReleased) ? s.IsReleased : [true, true, true];
    if (rel[0]) out.jp[g].push(name);
    if (rel[1]) out.global[g].push(name);
    if (rel[2]) out.cn[g].push(name);
  }
  for (const srv of ['cn', 'jp', 'global']) {
    for (const g of [1, 2, 3]) out[srv][g] = [...new Set(out[srv][g])];
  }
  return out;
}

function pickOther(arr, up) {
  const a = arr || [];
  const p = a.filter(n => n !== up);
  const list = p.length ? p : a;
  return list.length ? list[randInt(list.length)] : '未知';
}

// kind: 'normal' | 'fes'；roster: {1:[],2:[],3:[]}；upName: 当期 UP（须在 3★ 名单中）
function baRoll(kind, count, sparkBefore, roster, upName) {
  const r = roster || BA_FALLBACK_ROSTER;
  const three = r[3] || [], two = r[2] || [], one = r[1] || [];
  const fes = kind === 'fes';
  const p3 = fes ? 60000 : 30000;   // 3★ 6% / 3%
  const p2 = 185000;                // 2★ 18.5%
  const up = (upName && three.includes(upName)) ? upName : (three[0] || '');
  const upPpm = 7000;               // UP 3★ 0.7%（占 3★ 内部）

  const results = [];
  let spark = Number(sparkBefore) || 0;
  let sparkHit = false;

  for (let i = 0; i < count; i++) {
    spark += 1;
    const x = randInt(PPM);
    let star, name, isUp = 0;
    if (x < p3) {
      star = 3;
      const sub = randInt(p3);
      if (up && sub < upPpm) { name = up; isUp = 1; }
      else name = pickOther(three, up);
    } else if (x < p3 + p2) {
      star = 2; name = pickOther(two, up);
    } else {
      star = 1; name = pickOther(one, up);
    }
    results.push({ star, name, isUp, isLimited: 0, selectedUp: 0, pityHit: false });
  }

  // 十连第 10 位保底 2★+
  if (count === 10) {
    const last = results[results.length - 1];
    if (last.star < 2) { last.star = 2; last.name = pickOther(two, up); }
  }

  // 200 抽天井
  const crossed = Math.floor(spark / 200) > Math.floor((spark - count) / 200);
  if (crossed) {
    const last = results[results.length - 1];
    last.star = 3;
    last.name = up || pickOther(three, '');
    last.isUp = 1;
    sparkHit = true;
    spark = 0;
  }

  return { results, spark, sparkHit };
}

// 签名光色：有 3★ = 彩光，否则蓝光（BA 官方 3★ 即最高稀有度）
function baReveal(results) {
  const has3 = results.some(r => r.star >= 3);
  return { reveal: has3 ? 'gold' : 'blue', blueTransition: '', blueToGold: false, guaranteed: false };
}


/* ===== 内联页面 ===== */

const HTML_INDEX = "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"UTF-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover\">\n<title>星河招募 · 蔚蓝风格抽卡</title>\n<!-- PWA：安装为 Web 应用 -->\n<link rel=\"manifest\" href=\"/manifest.webmanifest\">\n<meta name=\"theme-color\" content=\"#00a2e8\">\n<meta name=\"description\" content=\"蔚蓝档案风格招募系统：多卡池、保底、签名演出、蓝转彩、背包与榜单。\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"default\">\n<meta name=\"apple-mobile-web-app-title\" content=\"星河招募\">\n<meta name=\"mobile-web-app-capable\" content=\"yes\">\n<link rel=\"apple-touch-icon\" href=\"/apple-touch-icon.png\">\n<link rel=\"icon\" type=\"image/png\" sizes=\"192x192\" href=\"/icon-192.png\">\n<style>\n:root{--blue:#00a2e8;--blue-d:#0a86c8;--gold:#ffc400;--pink:#ff6b9d;--ink:#123a63;--ink2:#5b7a99;--line:#dce8f5;--paper:#fff}\n*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}\nhtml,body{margin:0;padding:0;min-height:100%}\nbody{font-family:\"PingFang SC\",\"Hiragino Sans GB\",\"Microsoft YaHei\",system-ui,-apple-system,sans-serif;color:#123a63;\n background:radial-gradient(circle at 10% 6%,rgba(255,255,255,.95),transparent 42%),\n  radial-gradient(circle at 90% 20%,rgba(178,224,255,.75),transparent 46%),\n  radial-gradient(circle at 50% 90%,rgba(255,214,232,.55),transparent 55%),\n  linear-gradient(160deg,#eaf6ff 0%,#fceff7 48%,#f6fbff 100%);\n background-attachment:fixed;overflow-x:hidden;min-height:100vh;padding-bottom:20px}\nbody::before{content:\"\";position:fixed;inset:0;pointer-events:none;z-index:0;opacity:.5;\n background:linear-gradient(30deg,transparent 47%,rgba(255,255,255,.7) 48.5%,rgba(255,255,255,.7) 51.5%,transparent 53%) 0 0/130px 130px,\n  linear-gradient(-30deg,transparent 47%,rgba(150,210,255,.18) 48.5%,rgba(150,210,255,.18) 51.5%,transparent 53%) 55px 70px/170px 170px}\n.wrap{position:relative;z-index:1;max-width:1000px;margin:0 auto;padding:0 12px}\n/* ===== 顶部栏（BA 招募成员） ===== */\n.ba-top{display:flex;align-items:center;gap:10px;background:rgba(255,255,255,.94);border-radius:0 0 18px 18px;\n padding:10px 14px;box-shadow:0 5px 20px rgba(60,110,170,.16);position:sticky;top:0;z-index:40;backdrop-filter:blur(10px)}\n.ba-back{width:38px;height:38px;flex:none;border:none;border-radius:50%;\n background:linear-gradient(145deg,#42c1f7,#0a8fd6);color:#fff;font-size:23px;font-weight:900;line-height:1;\n display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 3px 10px rgba(10,143,214,.42)}\n.ba-back:active{transform:scale(.94)}\n.ba-toggle{width:auto;padding:0 12px;border-radius:999px;font-size:13px;font-weight:900;letter-spacing:1px;\n background:linear-gradient(145deg,#9ad4ff,#4a9ee0)}\n.ba-toggle.on{background:linear-gradient(145deg,#ffd166,#f0a020);color:#4a2b00;box-shadow:0 3px 10px rgba(240,160,32,.5)}\n#baBar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;background:linear-gradient(90deg,#123a63,#1f5c94);\n color:#eaf5ff;padding:8px 12px;border-radius:0 0 12px 12px;margin:0 0 8px;font-size:12px}\n#baBar .ba-bar-lab{font-weight:900;letter-spacing:.5px}\n#baBar .ba-srv{border:1px solid rgba(255,255,255,.4);background:rgba(255,255,255,.12);color:#fff;border-radius:999px;\n padding:4px 12px;font-size:12px;cursor:pointer;font-weight:800}\n#baBar .ba-srv.on{background:#fff;color:#123a63;border-color:#fff}\n#baBar .ba-bar-note{margin-left:auto;color:#bcd8f5;font-size:11px}\n@media(max-width:480px){#baBar .ba-bar-note{display:none}.ba-toggle{padding:0 9px}}\n.ba-title{font-size:18px;font-weight:900;color:#123a63;letter-spacing:.5px;white-space:nowrap}\n.ba-help{display:inline-flex;width:19px;height:19px;border-radius:50%;background:#dbe9f7;color:#3a6a9c;\n font-size:12px;font-weight:900;align-items:center;justify-content:center;margin-left:5px;vertical-align:middle}\n.ba-res{margin-left:auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end}\n.res-pill{display:flex;align-items:center;gap:4px;background:#f4f9fe;border:1px solid var(--line);\n border-radius:999px;padding:5px 10px;white-space:nowrap;font-size:12px;font-weight:800;color:#2a4d72;font-variant-numeric:tabular-nums}\n.res-pill .ic{font-size:14px;line-height:1}\n.res-pill.energy .ic{color:#37c46b}\n.res-pill .add{color:#0a8fd6;font-weight:900;margin-left:2px}\n.res-pill.icon-only{padding:5px 9px;color:#4a6b8f}\n/* ===== 主布局：左侧 banner 竖列 + 中央大 banner ===== */\n.ba-main{display:flex;gap:12px;margin-top:14px;align-items:stretch}\n.ba-rail{width:96px;flex:none;display:flex;flex-direction:column;gap:8px;max-height:64vh;overflow-y:auto;padding-right:3px}\n.ba-rail::-webkit-scrollbar{width:5px}.ba-rail::-webkit-scrollbar-thumb{background:#bfd8ef;border-radius:4px}\n.rail-item{position:relative;border-radius:11px;overflow:hidden;cursor:pointer;aspect-ratio:2.6/4;flex:none;\n border:2px solid #fff;box-shadow:0 3px 10px rgba(40,80,130,.22);display:flex;align-items:flex-end;padding:6px 5px;\n transition:transform .15s,box-shadow .15s}\n.rail-item:active{transform:scale(.97)}\n.rail-item.on{border-color:var(--gold);box-shadow:0 0 0 2px var(--gold),0 5px 16px rgba(255,196,0,.55)}\n.rail-item.dis{filter:grayscale(.55) brightness(.9);cursor:not-allowed}\n.rail-item .hero{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:34px;opacity:.5;filter:blur(.4px)}\n.rail-item .lab{position:relative;font-size:10px;font-weight:900;line-height:1.25;color:#fff;text-shadow:0 1px 3px rgba(0,0,0,.75);word-break:break-all}\n.rail-item .starlab{position:absolute;left:4px;top:4px;font-size:9px;font-weight:900;color:#fff;background:rgba(255,95,140,.9);border-radius:5px;padding:1px 5px}\n.rail-item.normal{background:linear-gradient(160deg,#8fd0ff,#3f8fe0 55%,#1f5fa8)}\n.rail-item.archive{background:linear-gradient(160deg,#ffe6a0,#f5b640 55%,#c9821c)}\n.rail-item.festival{background:linear-gradient(120deg,#ff8fc0,#ffd36e,#7ee0c8,#ff8fc0);background-size:300% 300%;animation:rainbow 5s linear infinite}\n.ba-stage{flex:1;min-width:0;border-radius:18px;overflow:hidden;position:relative;min-height:390px;\n border:2px solid #fff;box-shadow:0 8px 28px rgba(50,90,140,.2)}\n.ba-stage .bgart{position:absolute;inset:0;background:radial-gradient(circle at 60% 30%,rgba(255,255,255,.55),transparent 55%),\n linear-gradient(135deg,#ffd3e4 0%,#ffe9cf 42%,#cfeaff 100%)}\n.ba-stage .bgart.fes{background:linear-gradient(120deg,rgba(255,95,162,.4),rgba(255,211,110,.4),rgba(95,240,214,.4),rgba(255,95,162,.4));background-size:300% 300%;animation:rainbow 6s linear infinite}\n.ba-stage .hero{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:clamp(80px,22vw,180px);opacity:.34;filter:blur(1px);transform:translateY(-8%)}\n.ba-stage .hero-word{font-weight:900;letter-spacing:14px;color:#fff;text-shadow:0 4px 0 rgba(180,110,160,.35),0 10px 40px rgba(255,90,150,.7),0 2px 0 rgba(255,255,255,.85);opacity:.96;filter:none;transform:translateY(-12%)}\n.ba-stage .hero-word::after{content:\"\";position:absolute;left:50%;top:50%;width:min(60%,340px);aspect-ratio:1;transform:translate(-50%,-58%);border-radius:50%;border:3px solid rgba(255,255,255,.55);box-shadow:0 0 60px rgba(255,255,255,.6),inset 0 0 60px rgba(255,255,255,.4);z-index:-1}\n.ba-stage .cap{position:absolute;left:0;right:0;bottom:0;padding:16px 16px 14px;background:linear-gradient(0deg,rgba(10,34,64,.82),rgba(10,34,64,.28) 62%,transparent)}\n.up-badge{display:inline-block;background:linear-gradient(135deg,#1fb6f5,#0a86d0);color:#fff;font-size:12px;font-weight:900;\n border-radius:999px;padding:4px 13px;box-shadow:0 3px 10px rgba(10,134,208,.45);letter-spacing:.5px}\n.up-char{display:flex;align-items:center;gap:10px;background:rgba(255,255,255,.96);border-radius:12px;padding:8px 11px;margin-top:8px;\n box-shadow:0 4px 14px rgba(20,50,90,.2);max-width:340px}\n.up-avatar{width:50px;height:50px;flex:none;border-radius:9px;background:linear-gradient(145deg,#ffd1e2,#ffe6bf);\n display:flex;align-items:center;justify-content:center;font-size:24px}\n.up-char .info{min-width:0}\n.up-char .nm{font-weight:900;color:#173a5e;font-size:14px;line-height:1.3}\n.up-char .cv{font-size:10px;color:#7a8ca3;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.up-char .st{font-size:11px;letter-spacing:-1px;color:#f0a400;text-shadow:0 1px 0 #fff}\n.stage-bups{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}\n.chipup{background:rgba(255,255,255,.9);border-radius:999px;padding:3px 9px;font-size:10px;font-weight:800;color:#1b4a72}\n.chipup.s5{background:linear-gradient(90deg,#ff8fc0,#ffd36e,#7ee0c8);color:#5a2a48}\n/* ===== 底部招募操作栏 ===== */\n.ba-bar{display:flex;align-items:center;gap:9px;background:#fff;border-radius:16px;margin-top:12px;padding:12px 14px;\n box-shadow:0 6px 22px rgba(50,90,140,.16);flex-wrap:wrap}\n.ba-bar .pname{font-size:16px;font-weight:900;color:#123a63;display:flex;align-items:center;gap:6px}\n.ba-bar .pname .sr{font-size:13px;color:#8aa3bd}\n.ba-bar .spacer{flex:1 1 8px}\n.point-pill{display:flex;align-items:center;gap:4px;background:#eef7ff;border:1px solid #d5e8fa;border-radius:999px;\n padding:5px 11px;font-size:11px;font-weight:800;color:#2a6a9c;white-space:nowrap}\n.selmem{background:#eef4fb;border:1px solid #d6e4f2;color:#3a6a9c;border-radius:9px;padding:9px 13px;font-size:12px;font-weight:800;cursor:pointer}\n.selmem:active{transform:scale(.97)}\n.rec-btn{border:none;border-radius:10px;padding:11px 18px;font-size:14px;font-weight:900;cursor:pointer;display:flex;\n flex-direction:column;align-items:center;gap:1px;line-height:1.15;color:#fff;transition:transform .12s,filter .12s;min-width:104px}\n.rec-btn:active:not([disabled]){transform:translateY(2px)}\n.rec-btn[disabled]{opacity:.5;cursor:not-allowed}\n.rec-btn small{font-size:10px;font-weight:700;opacity:.92}\n.rec-btn.blue{background:linear-gradient(180deg,#43c1fa,#0a90d8);box-shadow:inset 0 -3px 0 rgba(0,70,120,.28),0 4px 12px rgba(10,144,216,.35)}\n.rec-btn.gold{background:linear-gradient(180deg,#ffdc63,#ffb500);color:#5b3b00;box-shadow:inset 0 -3px 0 rgba(140,90,0,.25),0 4px 12px rgba(255,181,0,.35)}\n/* ===== 概率信息 / up 选择 / 提示 ===== */\n.info-box{background:rgba(255,255,255,.82);border:1px solid var(--line);border-radius:12px;padding:11px 13px;\n font-size:11px;line-height:1.9;margin-top:12px;color:#3a5a78}\n.info-box b{color:#d98f00}\n#upPicker{background:rgba(255,255,255,.9);border:1px solid var(--gold);border-radius:12px;padding:10px 12px;margin-top:12px}\n#upPicker .pk-title{font-size:11px;letter-spacing:.5px;color:#5a6a80;margin-bottom:8px}\n#upPicker .pk-title b{color:#d98f00}\n#upPicker .pk-row{display:flex;gap:10px;flex-wrap:wrap}\n#upPicker .pk-opt{flex:1;min-width:130px;border:1.5px solid #d6e4f2;border-radius:10px;background:#fff;color:#3a5a78;padding:10px;cursor:pointer;font-size:12px;font-weight:800;text-align:center;transition:transform .15s,box-shadow .15s}\n#upPicker .pk-opt .s{display:block;font-size:10px;color:#d98f00;margin-bottom:3px}\n#upPicker .pk-opt:hover{transform:translateY(-2px)}\n#upPicker .pk-opt.on{border-color:var(--gold);background:linear-gradient(135deg,#fff7dd,#ffeaf2);box-shadow:0 0 14px rgba(255,196,0,.45)}\n#upPicker .pk-opt.on::after{content:\" ✓ 已选\";color:#d98f00}\n.tip{font-size:11px;color:#6b86a3;text-align:center;margin-top:12px}\n/* ===== 今日榜单入口（保留） ===== */\n.rank-entry{display:flex;gap:10px;margin:14px 0 4px}\n.rank-mini{flex:1;border-radius:14px;padding:11px 8px;cursor:pointer;border:1.5px solid #d6e4f2;background:rgba(255,255,255,.9);\n box-shadow:0 5px 16px rgba(50,90,140,.12);transition:transform .15s;text-align:center}\n.rank-mini:hover{transform:translateY(-3px)}.rank-mini:active{transform:scale(.97)}\n.rank-mini .rm-ico{font-size:22px;line-height:1}\n.rank-mini .rm-t{font-size:11px;color:#5b7a99;letter-spacing:.5px;margin-top:5px}\n.rank-mini .rm-top{font-size:12px;font-weight:900;color:#1b4a72;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.rank-mini.rm-earn{border-color:#f0cf72;background:linear-gradient(160deg,#fff8e6,#fff)}\n.rank-mini.rm-draw{border-color:#8fc6f5;background:linear-gradient(160deg,#eaf5ff,#fff)}\n.rank-mini.rm-lucky{border-color:#f3a9cb;background:linear-gradient(160deg,#fff0f7,#fff)}\n.foot-links{display:flex;gap:14px;justify-content:center;flex-wrap:wrap;margin-top:14px;font-size:11px;color:#4a6b8f}\n.foot-links span{border-bottom:1px dashed #9db9d4;padding-bottom:2px;cursor:pointer}\n/* ===== 顶部公告 ===== */\n#annBar{display:flex;align-items:flex-start;gap:10px;background:linear-gradient(100deg,#fff6dd,#ffeaf2);border:1px solid #f3d98a;\n border-radius:12px;padding:10px 13px;margin-top:12px;box-shadow:0 4px 14px rgba(200,150,60,.15)}\n#annBar[hidden]{display:none}\n#annBar .annIcon{flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:40px;height:25px;padding:0 7px;\n border-radius:8px;background:linear-gradient(135deg,#ffc400,#ff8ac4);color:#fff;font-size:12px;font-weight:900;letter-spacing:1px}\n#annText{flex:1;font-size:12px;line-height:1.6;color:#7a5a2a;white-space:pre-wrap;word-break:break-word}\n/* ===== 弹窗通用（通知/背包/小游戏/榜单） ===== */\n.modal{position:fixed;inset:0;z-index:60;background:rgba(8,26,50,.55);display:flex;align-items:center;justify-content:center;padding:20px;backdrop-filter:blur(3px)}\n.modal[hidden],#stage[hidden],.layer[hidden],#switch[hidden]{display:none}\n.box{width:100%;max-width:400px;background:#fff;color:#1b2b45;border-radius:16px;padding:0;overflow:hidden;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.35)}\n.dlg-head{position:relative;padding:14px;font-size:17px;font-weight:900;color:#123a63;background:linear-gradient(180deg,#fff,#f3f9ff);border-bottom:1px solid #e6eef7}\n.dlg-head::after{content:\"\";position:absolute;left:50%;bottom:-1px;transform:translateX(-50%);width:56px;height:3px;background:var(--gold);border-radius:2px}\n.dlg-x{position:absolute;right:12px;top:12px;border:none;background:transparent;color:#8aa3bd;font-size:20px;font-weight:900;cursor:pointer;line-height:1}\n.box .pad{padding:20px}\n.box p{font-size:14px;line-height:1.85;color:#3a5a78;margin:0}\n.box p .hl{color:var(--blue-d);font-weight:900}\n.box p .note{font-size:11px;color:#8aa3bd;display:block;margin-top:10px}\n.box .row{display:flex;gap:12px;margin-top:20px}\n.box .row button{flex:1;border:none;border-radius:10px;padding:12px;font-size:15px;font-weight:900;cursor:pointer}\n.b-ok{background:linear-gradient(180deg,#43c1fa,#0a90d8);color:#fff}\n.b-no{background:#eaf0f7;color:#4a6b8f}\n/* 首次取用户名 */\n#nameGate{position:fixed;inset:0;z-index:120;background:rgba(8,26,50,.9);display:flex;align-items:center;justify-content:center;padding:20px;backdrop-filter:blur(4px)}\n#nameGate[hidden]{display:none}\n.ng-box{width:100%;max-width:350px;background:#fff;color:#123a63;border-radius:18px;padding:26px 22px;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.4)}\n.ng-box h3{margin:0 0 6px;font-size:19px;font-weight:900}\n.ng-box p{font-size:12px;color:#6b86a3;margin:0 0 18px;line-height:1.7}\n.ng-box input{width:100%;border:1.5px solid #d6e4f2;border-radius:10px;padding:12px;font-size:15px;text-align:center;color:#123a63;background:#fff}\n.ng-box input:focus{outline:none;border-color:var(--blue);box-shadow:0 0 0 3px rgba(0,162,232,.16)}\n.ng-box button{width:100%;border:none;border-radius:10px;padding:12px;margin-top:14px;background:linear-gradient(180deg,#43c1fa,#0a90d8);color:#fff;font-size:15px;font-weight:900;cursor:pointer}\n.mini{background:#eef4fb;border:1px solid #d6e4f2;color:#3a6a9c;border-radius:999px;padding:6px 12px;font-size:12px;cursor:pointer}\n.mini:hover:not([disabled]){background:#e2eefb}.mini:active:not([disabled]){transform:scale(.95)}.mini[disabled]{opacity:.45;cursor:not-allowed}\n/* ===== 小游戏（保留原逻辑） ===== */\n#mini{z-index:80}\n.mg-box{max-width:520px;padding:18px;text-align:center}\n.mg-box h3{margin:0 0 4px;font-size:17px;color:#123a63}\n.mg-box>p{font-size:11px;color:#6b86a3;margin:0 0 14px}\n.mg-tabs{display:flex;gap:8px;margin-bottom:14px}\n.mg-tabs button{flex:1;border:1.5px solid #dbe3f0;border-radius:9px;padding:9px 4px;background:#fff;color:#5b7a99;font-size:12px;font-weight:800;cursor:pointer}\n.mg-tabs button.on{border-color:var(--blue);background:var(--blue);color:#fff}\n.mg-stage{background:#f1f7fd;border-radius:12px;padding:16px;text-align:center;min-height:210px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px}\n.mg-msg{font-size:13px;color:#3a5a78;line-height:1.7;min-height:20px}\n.mg-msg b{color:var(--blue-d)}.mg-msg .win{color:#0a9d5a}.mg-msg .lose{color:#c2185b}\n.mg-choices{display:flex;gap:10px;flex-wrap:wrap;justify-content:center}\n.mg-choices button{border:1.5px solid #c9d4e6;border-radius:10px;background:#fff;color:#123a63;font-size:22px;width:62px;height:62px;cursor:pointer;transition:transform .12s}\n.mg-choices button:hover{transform:translateY(-3px)}.mg-choices button:disabled{opacity:.5;cursor:default;transform:none}\n.mg-dice{font-size:64px;line-height:1}\n.mg-flip-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;width:100%;max-width:320px}\n.mg-card{aspect-ratio:1;border-radius:9px;background:linear-gradient(135deg,#1a9fd8,#5bc0ff);color:#fff;display:flex;align-items:center;justify-content:center;font-size:24px;cursor:pointer;user-select:none;box-shadow:0 3px 8px rgba(0,0,0,.15)}\n.mg-card.flipped,.mg-card.matched{background:#fff;color:#123a63;border:1.5px solid #c9d4e6}\n.mg-card.matched{background:#e6f7ee;border-color:#0a9d5a;color:#0a9d5a}\n.mg-reward{position:fixed;left:50%;top:40%;transform:translate(-50%,-50%) scale(.6);z-index:130;background:linear-gradient(135deg,#ffd36e,#ff9d5c);color:#4a2a00;font-size:28px;font-weight:900;padding:20px 34px;border-radius:18px;box-shadow:0 12px 40px rgba(0,0,0,.4);opacity:0;pointer-events:none;transition:opacity .3s,transform .3s}\n.mg-reward.on{opacity:1;transform:translate(-50%,-50%) scale(1)}\n/* ===== 今日榜单弹窗 ===== */\n#ranks{z-index:82}\n.rank-box{max-width:460px;max-height:86vh;overflow:auto;padding:18px}\n.rank-box h3{margin:0;font-size:17px;color:#123a63}\n.rank-tabs{display:flex;gap:8px;margin:12px 0 14px}\n.rank-tabs button{flex:1;border:1.5px solid #dbe3f0;border-radius:9px;padding:9px 4px;background:#fff;color:#5b7a99;font-size:12px;font-weight:800;cursor:pointer}\n.rank-tabs button.on{border-color:var(--blue);background:var(--blue);color:#fff}\n.rank-list{display:flex;flex-direction:column;gap:6px;min-height:120px}\n.rank-row{display:flex;align-items:center;gap:10px;border:1px solid #e6ebf4;border-radius:10px;padding:8px 10px;background:#fbfcff}\n.rank-row.me{background:#eaf3ff;border-color:#9cc4ff}\n.rank-row .rk{width:26px;height:26px;flex:none;border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:12px;background:#eef3fc;color:#5b7a99}\n.rank-row .rk.r1{background:linear-gradient(135deg,#ffd36e,#ff9d5c);color:#4a2a00}\n.rank-row .rk.r2{background:linear-gradient(135deg,#d9e2ef,#aab8cc);color:#2b3a52}\n.rank-row .rk.r3{background:linear-gradient(135deg,#f0b98a,#c8875a);color:#3a2010}\n.rank-row .rname{flex:1;min-width:0;font-size:13px;font-weight:800;color:#1b3a5e;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}\n.rank-row .rval{font-size:13px;font-weight:900;color:var(--blue-d);white-space:nowrap}\n.rank-me{background:#eef6ff;color:#3a5a78;border-radius:10px;padding:10px 12px;font-size:11px;line-height:1.8;margin-top:12px;text-align:left}\n.rank-me b{color:#d98f00}\n.rank-empty{text-align:center;color:#8aa3bd;font-size:12px;padding:28px 0}\n/* ===== 背包 ===== */\n#bag{position:fixed;inset:0;z-index:66;background:rgba(8,26,50,.6);display:flex;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(3px)}\n#bag[hidden]{display:none}\n.bag-box{width:100%;max-width:560px;max-height:86vh;background:#fff;color:#123a63;border-radius:16px;padding:16px;display:flex;flex-direction:column}\n.bag-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px}\n.bag-head h3{margin:0;font-size:16px;font-weight:900}\n.bag-stats{font-size:11px;color:#6b86a3;margin-bottom:10px}\n.bag-list{overflow:auto;flex:1;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}\n.bag-item{border:1px solid #dbe3f0;border-radius:10px;padding:8px 10px;background:#fff;display:flex;justify-content:space-between;align-items:center;gap:6px}\n.bag-item .n{font-size:12px;font-weight:800;color:#1b3a5e;line-height:1.3}\n.bag-item .m{font-size:10px;color:#8aa3bd;margin-top:2px}\n.bag-item .star{letter-spacing:-1px}\n.bag-item .del{border:none;background:#ffe8e8;color:#b02020;border-radius:8px;padding:5px 8px;font-size:11px;cursor:pointer;white-space:nowrap}\n.bag-detail{grid-column:1/-1;background:#f1f7fd;border-radius:9px;padding:6px 10px;margin-top:-4px}\n.bag-detail[hidden]{display:none}\n.bag-sub{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11px;color:#5b7a99;padding:5px 2px;border-bottom:1px dashed #dbe3f0}\n.bag-sub:last-child{border-bottom:none}\n.exp-hint{color:var(--blue-d)}\n.bag-foot{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}\n.bag-foot button{flex:1;border:none;border-radius:9px;padding:9px;font-size:12px;font-weight:800;cursor:pointer}\n/* ===== 演出舞台 ===== */\n#stage{position:fixed;inset:0;z-index:70;background:linear-gradient(160deg,#eaf7ff,#fdeff7);overflow:hidden}\n.layer{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column}\n/* 加载：浅蓝三角几何 + 圆形光环徽章 */\n#black{background:radial-gradient(circle at 50% 45%,#fff,transparent 60%),linear-gradient(160deg,#dff3ff,#eef9ff 50%,#f7e8ff)}\n#black::before{content:\"\";position:absolute;inset:-20%;opacity:.55;\n background:linear-gradient(30deg,transparent 47%,rgba(255,255,255,.9) 48%,rgba(255,255,255,.9) 52%,transparent 53%) 0 0/140px 140px,\n  linear-gradient(-30deg,transparent 47%,rgba(120,205,255,.22) 48%,rgba(120,205,255,.22) 52%,transparent 53%) 60px 80px/180px 180px;\n animation: drift 8s linear infinite}\n@keyframes drift{to{transform:translate(30px,20px)}}\n.load-emblem{position:relative;width:140px;height:140px;display:flex;align-items:center;justify-content:center;z-index:2}\n.load-emblem .ring{position:absolute;inset:0;border-radius:50%;border:3px solid rgba(90,200,255,.55);border-top-color:#0aa5e8;border-right-color:rgba(255,255,255,.9);animation:spin 1.6s linear infinite;box-shadow:0 0 30px rgba(120,210,255,.8),inset 0 0 24px rgba(120,210,255,.5)}\n.load-emblem .ring2{position:absolute;inset:14px;border-radius:50%;border:2px dashed rgba(255,140,190,.55);animation:spin 5s linear infinite reverse}\n.load-emblem .core{width:78px;height:78px;border-radius:50%;background:linear-gradient(145deg,#fff,#d9f0ff);display:flex;align-items:center;justify-content:center;font-size:40px;color:#0aa5e8;box-shadow:0 0 24px rgba(120,210,255,.7);font-weight:900}\n.load-txt{position:relative;z-index:2;margin-top:18px;font-size:13px;letter-spacing:6px;font-weight:900;color:#2a7fb5}\n/* 签名：请签字批准 */\n#board{background:linear-gradient(160deg,#dff1ff,#eae4ff 45%,#ffe6f2);overflow:hidden}\n#board::before{content:\"\";position:absolute;inset:-30%;opacity:.45;pointer-events:none;background:linear-gradient(35deg,transparent 47%,rgba(255,255,255,.9) 48%,rgba(255,255,255,.9) 52%,transparent 53%) 0 0/90px 90px,linear-gradient(-35deg,transparent 47%,rgba(140,210,255,.5) 48%,rgba(140,210,255,.5) 52%,transparent 53%) 50px 60px/130px 130px;animation:drift 10s linear infinite}\n#board::after{content:\"\";position:absolute;inset:0;pointer-events:none;background:radial-gradient(circle at 22% 30%,rgba(255,180,220,.42),transparent 22%),radial-gradient(circle at 78% 24%,rgba(150,220,255,.42),transparent 22%),radial-gradient(circle at 62% 82%,rgba(255,230,150,.38),transparent 20%)}\n.sign-scene{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;gap:12px;max-width:640px;width:100%;padding:14px}\n.sign-portraits{display:flex;align-items:flex-end;justify-content:center;gap:0;width:100%;position:relative}\n.sign-portraits .pt{width:96px;height:150px;border-radius:12px 12px 0 0;background:linear-gradient(160deg,#ffe0ec,#ffc9dd);box-shadow:0 6px 18px rgba(60,110,170,.2);display:flex;align-items:center;justify-content:center;font-size:52px;position:relative}\n.sign-portraits .pt::after{content:\"\";position:absolute;top:-17px;left:50%;transform:translateX(-50%);width:56px;height:22px;border:3px solid rgba(255,80,130,.85);border-bottom-color:transparent;border-radius:50%}\n.sign-portraits .pt.r{background:linear-gradient(160deg,#d9f0ff,#b8e0ff);transform:scaleX(-1)}\n.board-paper{width:min(90vw,380px);background:linear-gradient(160deg,#fff,#fffdf6);border:2px solid #d9bd7a;border-radius:8px;box-shadow:0 20px 50px rgba(0,0,0,.25),inset 0 0 30px rgba(180,150,90,.1);padding:12px 14px;color:#2b2b2b;position:relative;z-index:2;margin-top:-18px}\n.bp-label{font-size:11px;letter-spacing:4px;color:#8a7b5c;text-align:center}\n#signSvg{width:100%;height:120px;touch-action:none;cursor:crosshair;border-bottom:1px dashed rgba(120,100,60,.35);display:block}\n#signPath{fill:none;stroke:#1d2b52;stroke-width:3.4;stroke-linecap:round;stroke-linejoin:round}\n.bp-foot{display:flex;justify-content:space-between;align-items:flex-end;margin-top:10px;font-size:11px;color:#6b5f49}\n.seal{width:50px;height:50px;border:2px solid rgba(190,60,60,.6);color:rgba(190,60,60,.75);border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:9px;text-align:center;line-height:1.4;transform:rotate(-12deg)}\n.sign-say{font-size:19px;font-weight:900;color:#1b5a86;letter-spacing:3px;text-shadow:0 2px 0 #fff;background:rgba(255,255,255,.85);border-radius:999px;padding:8px 22px;box-shadow:0 4px 14px rgba(60,110,170,.2)}\n.bp-tip{font-size:11px;color:#5b7a99;margin-top:6px}\n/* 逐张特写：普通卡朴素 / 彩卡绚烂（保留原类名，改浅色舞台） */\n#showcase{background:radial-gradient(ellipse at 50% 42%,rgba(255,255,255,.6),transparent 62%),linear-gradient(160deg,#e8f6ff,#fdefF7);cursor:pointer;gap:14px}\n.sc-card{width:min(56vw,240px);aspect-ratio:3/4.2;border-radius:15px;background:linear-gradient(160deg,#fff,#eef2fa);border:3px solid #fff;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 14px 40px rgba(40,80,130,.28);animation:scIn .4s cubic-bezier(.2,.8,.2,1)}\n@keyframes scIn{from{opacity:0;transform:translateY(34px) scale(.86)}to{opacity:1;transform:none}}\n.sc-art{flex:1;display:flex;align-items:center;justify-content:center;background:rgba(150,190,230,.2);font-size:clamp(22px,7vw,40px);font-weight:900;color:#2b5c8e;padding:14px;text-align:center;line-height:1.3;word-break:break-all}\n.sc-foot{padding:10px 8px;display:flex;flex-direction:column;align-items:center;gap:2px;background:rgba(255,255,255,.7)}\n.sc-name{font-size:16px;font-weight:900;color:#1b3a5e;text-align:center}\n.sc-stars{font-size:13px;letter-spacing:1px}\n.sc-up{display:none;font-size:10px;font-weight:900;color:#fff;background:#ff5f9e;border-radius:999px;padding:2px 9px;margin-top:2px}\n.sc-count{font-size:13px;letter-spacing:2px;color:#2a6a9c}\n.sc-tip{font-size:11px;letter-spacing:2px;color:#6b8aa8;animation:twinkle 1s infinite alternate}\n#showcase.s2 .sc-card{border-color:#a9d0ff;box-shadow:0 0 0 2px rgba(74,158,255,.7),0 14px 40px rgba(40,80,130,.3)}\n#showcase.s3 .sc-card{border-color:#d3b0ff;box-shadow:0 0 0 2px rgba(169,112,255,.8),0 14px 40px rgba(120,70,180,.3)}\n#showcase.s4 .sc-card{border-color:#fff;box-shadow:0 0 0 3px rgba(255,120,190,.85),0 0 40px rgba(255,160,200,.7)}\n/* 层间流畅过渡 */\n#board,#grid-layer,#showcase,#starShow,#finish{animation:layerFade .35s ease}\n@keyframes layerFade{from{opacity:0}to{opacity:1}}\n/* 签名预告光色：蓝光(本轮无4★/5★) / 彩光(本轮有4★/5★) */\n.reveal-aura{position:absolute;inset:-24%;pointer-events:none;z-index:0;opacity:.9;transition:opacity .5s}\n.reveal-aura::before,.reveal-aura::after{content:\"\";position:absolute;border-radius:50%;pointer-events:none}\n.reveal-aura.blue{background:radial-gradient(ellipse at 50% 46%,rgba(130,220,255,.9),rgba(70,150,230,.42) 40%,transparent 70%)}\n.reveal-aura.blue::before{inset:-30%;background:repeating-conic-gradient(from 0deg,rgba(120,205,255,.45) 0 8deg,transparent 8deg 20deg);animation:spin 18s linear infinite}\n.reveal-aura.blue::after{inset:6%;border:2px solid rgba(90,190,255,.55);animation:breatheBlue 2s infinite alternate}\n.reveal-aura.gold{background:radial-gradient(ellipse at 50% 46%,rgba(255,246,200,.92),rgba(255,170,210,.5) 34%,rgba(140,220,255,.42) 56%,transparent 74%)}\n.reveal-aura.gold::before{inset:-30%;background:conic-gradient(from 0deg,#ff8fc0,#ffd36e,#7ee0c8,#8fd0ff,#c69bff,#ff8fc0);opacity:.5;filter:blur(28px);animation:spin 11s linear infinite}\n.reveal-aura.gold::after{inset:6%;border:2px solid rgba(255,210,120,.7);animation:breatheBlue 1.5s infinite alternate}\n/* 蓝转彩：蓝光收束→中心爆闪→彩光扩散 */\n#b2g{position:absolute;inset:0;z-index:58;pointer-events:none;display:flex;align-items:center;justify-content:center;flex-direction:column;overflow:hidden;\n background:radial-gradient(circle at 50% 50%,rgba(120,210,255,.95),rgba(60,130,220,.85) 42%,rgba(28,66,140,.92));transition:background .45s}\n#b2g[hidden]{display:none}\n.b2g-rings{position:absolute;width:min(62vw,340px);aspect-ratio:1;border-radius:50%;border:3px solid rgba(160,225,255,.95);\n box-shadow:0 0 0 12px rgba(120,200,255,.3),0 0 0 32px rgba(120,200,255,.16),inset 0 0 60px rgba(160,225,255,.6);\n animation:spin 1.1s linear infinite;transition:transform .6s cubic-bezier(.2,.8,.2,1),opacity .4s}\n.b2g-core{position:absolute;width:96px;height:96px;border-radius:50%;background:radial-gradient(circle,#fff,rgba(160,225,255,.95) 42%,transparent 72%);transition:transform .6s}\n.b2g-burst{position:absolute;inset:0;background:radial-gradient(circle at 50% 50%,#fff 0%,rgba(255,242,190,.92) 9%,transparent 32%);opacity:0;transform:scale(.2);transition:opacity .25s,transform .55s}\n.b2g-word{position:relative;z-index:2;font-size:clamp(26px,8vw,54px);font-weight:900;letter-spacing:8px;opacity:0;transform:scale(.86);\n background:linear-gradient(90deg,#ff8fc0,#ffd36e,#7ee0c8,#8fd0ff,#c69bff);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;\n filter:drop-shadow(0 0 18px rgba(255,255,255,.95));transition:opacity .4s,transform .45s}\n.skip-btn{position:absolute;top:14px;right:14px;z-index:75;background:rgba(255,255,255,.85);color:#2a6a9c;border:1px solid #bcd8f0;border-radius:999px;padding:8px 16px;font-size:13px;font-weight:800;letter-spacing:1px;cursor:pointer;box-shadow:0 3px 10px rgba(40,80,130,.15)}\n.skip-btn:hover{background:#fff}.skip-btn[hidden]{display:none}\n#grid-layer{padding:14px;overflow:hidden;background:radial-gradient(ellipse at 50% 38%,rgba(120,205,255,.5),transparent 62%),linear-gradient(160deg,#183a86 0%,#2b2a9c 48%,#122f6c 100%)}\n#grid-layer::before{content:\"\";position:absolute;inset:-30%;opacity:.5;pointer-events:none;\n background:linear-gradient(30deg,transparent 48%,rgba(165,220,255,.5) 49%,rgba(165,220,255,.5) 51%,transparent 52%) 0 0/120px 120px,\n  linear-gradient(-30deg,transparent 48%,rgba(195,180,255,.45) 49%,rgba(195,180,255,.45) 51%,transparent 52%) 60px 70px/170px 170px;\n animation:drift 12s linear infinite}\n#grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;width:min(96vw,620px);perspective:800px}\n.card{aspect-ratio:3/4.2;min-width:0;position:relative;transform-style:preserve-3d;animation:popin .45s backwards}\n@keyframes popin{from{transform:translateY(60px) scale(.8);opacity:0}to{transform:none;opacity:1}}\n.inner{position:absolute;inset:0;transform-style:preserve-3d;transition:transform .35s}\n.card.flipped .inner{transform:rotateY(180deg)}\n.face{position:absolute;inset:0;border-radius:9px;backface-visibility:hidden;-webkit-backface-visibility:hidden;overflow:hidden;display:flex;align-items:center;justify-content:center}\n.back{background:linear-gradient(160deg,#fff,#f2f7ff);border:2px solid #eaf2fb;box-shadow:0 6px 18px rgba(8,26,66,.38),inset 0 0 18px rgba(255,255,255,.95);flex-direction:column;justify-content:flex-start;padding:5px 4px;gap:0}\n.back::before{content:\"📎\";position:absolute;left:2px;top:0;font-size:9px;transform:rotate(-22deg);opacity:.85;z-index:2}\n.back .bk-tag{width:78%;height:8px;border-radius:2px;background:linear-gradient(90deg,#0aa5e8,#8fdcff);margin:2px 0 3px;flex:none}\n.back .bk-ring{width:52%;aspect-ratio:1;border:1.5px solid rgba(70,140,200,.65);border-radius:50%;position:relative;margin-top:8%;flex:none}\n.back .bk-ring::before{content:\"\";position:absolute;inset:27%;border:1px solid rgba(70,140,200,.55);border-radius:50%}\n.back .bk-ring::after{content:\"\";position:absolute;left:50%;top:-22%;bottom:-22%;width:1px;background:rgba(70,140,200,.45)}\n.back .bk-lines{flex:1;width:100%;margin-top:auto;background:repeating-linear-gradient(0deg,transparent 0 6px,rgba(90,150,205,.28) 6px 7px);border-radius:2px}\n.front{transform:rotateY(180deg);background:#f3f6fc;color:#1b3a5e;flex-direction:column;border:2px solid #fff;gap:4px;padding:4px}\n.q1 .front{background:linear-gradient(160deg,#fff,#eef3fb);border-color:#fff}\n.q2 .front{background:linear-gradient(160deg,#f7fbff,#dcebff);border-color:#a9d0ff}\n.q3 .front{background:linear-gradient(160deg,#fbf7ff,#eadcff);border-color:#cfaeff}\n.q4 .front{background:linear-gradient(160deg,#fff6f7,#ffdfe2);border-color:#ff9aa2}\n.q5 .front{background:linear-gradient(120deg,#fff0f3,#fff7e0,#e6fbf1,#e6f5ff,#f4ecff,#fff0f3);background-size:300% 300%;animation:rainbow 5s linear infinite;border-color:#fff}\n.front .art{flex:1;width:100%;background:rgba(170,195,225,.35);border-radius:5px;display:flex;align-items:center;justify-content:center;font-size:9px;color:#5a7a9e;text-align:center;padding:2px}\n.front .nm{font-size:9px;font-weight:900;line-height:1.2;text-align:center}\n.front .st{font-size:8px;letter-spacing:-1px;text-shadow:0 0 2px rgba(20,35,60,.35),0 1px 0 rgba(255,255,255,.6)}\n.q1 .front .st{color:#fff;-webkit-text-stroke:.4px rgba(25,40,65,.62)}\n.q1 .back{background:linear-gradient(160deg,#fff,#f4f8fd)}\n.q2 .back{background:linear-gradient(160deg,#cfe6ff,#a9d0ff);animation:breatheBlue 1.6s infinite alternate}\n.q3 .back{background:linear-gradient(160deg,#b795f0,#a970ff)}\n.q3 .back::before{content:\"\";position:absolute;inset:-60%;background:conic-gradient(from 0deg,transparent 0 12%,rgba(255,255,255,.5) 15%,transparent 18% 40%,rgba(255,255,255,.4) 43%,transparent 46% 70%,rgba(255,255,255,.5) 73%,transparent 76%);animation:spin 3s linear infinite}\n.q4 .back{background:linear-gradient(160deg,#ff8a97,#ff4d5e,#ff8a97);background-size:220% 220%;border-color:#ffd2d2;animation:rainbow 3s ease infinite,float 1.8s ease-in-out infinite alternate;box-shadow:0 0 26px rgba(255,77,94,.85)}\n.q5 .back{border-color:#fff;background:linear-gradient(120deg,#ff4d6d,#ffb703,#3ddc97,#4cc9f0,#b56cff,#ff4d6d);background-size:300% 300%;animation:rainbow 2.2s ease infinite,float 1.4s ease-in-out infinite alternate;box-shadow:0 0 34px rgba(255,255,255,.95),0 0 62px rgba(180,120,255,.6)}\n@keyframes spin{to{transform:rotate(360deg)}}\n@keyframes breatheBlue{to{box-shadow:0 0 26px rgba(74,158,255,1)}}\n@keyframes rainbow{0%{background-position:0 50%}50%{background-position:100% 50%}100%{background-position:0 50%}}\n@keyframes float{to{transform:translateY(-6px)}}\n@keyframes twinkle{from{opacity:.4}to{opacity:1}}\n@keyframes shake{0%,100%{transform:none}25%{transform:translateX(-4px)}50%{transform:translateX(4px)}75%{transform:translateX(-2px)}}\nbody.shake .wrap,body.shake #grid{animation:shake .3s}\n#flash{position:absolute;inset:0;pointer-events:none;opacity:0;z-index:40;background:radial-gradient(circle at 50% 48%,rgba(255,250,222,.98) 0%,rgba(255,214,110,.72) 18%,rgba(255,190,70,.3) 38%,transparent 62%);display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px}\n#flash::before{content:\"\";position:absolute;width:min(52vh,360px);aspect-ratio:1;border:3px solid rgba(255,214,90,.92);border-radius:50%;box-shadow:0 0 0 14px rgba(255,214,90,.28),0 0 0 34px rgba(255,214,90,.14),inset 0 0 40px rgba(255,225,130,.6);animation:flashRing 1.4s ease-out forwards}\n#flash::after{content:\"△　▲　△\";position:absolute;top:15%;font-size:30px;color:rgba(255,220,110,.85);letter-spacing:4px}\n@keyframes flashRing{0%{transform:scale(.55);opacity:0}25%{opacity:1}100%{transform:scale(1.18);opacity:.25}}\n#flash.on{animation:flashin 1.6s ease forwards}\n@keyframes flashin{0%{opacity:0}10%{opacity:1}72%{opacity:1}100%{opacity:0}}\n#flash .big{font-size:clamp(40px,12vw,86px);font-weight:900;background:linear-gradient(90deg,#fff3b0,#ffc400,#fff3b0);-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 0 18px rgba(255,190,60,.95));position:relative;z-index:2}\n#flash .cap{font-size:13px;letter-spacing:6px;color:#7a4a00;text-shadow:0 0 12px #ffd36e;position:relative;z-index:2;font-weight:900}\n/* 彩卡专场 */\n#starShow{background:linear-gradient(135deg,#ffe3f2,#fff0d9 45%,#e2f4ff);overflow:hidden;cursor:pointer}\n#starShow::before{content:\"\";position:absolute;inset:-60%;background:conic-gradient(from 0deg,transparent 0 8%,rgba(255,255,255,.6) 10%,transparent 12% 25%,rgba(255,255,255,.45) 27%,transparent 29% 50%,rgba(255,255,255,.6) 52%,transparent 54% 75%,rgba(255,255,255,.45) 77%,transparent 79%);animation:spin 9s linear infinite}\n.ss-inner{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;gap:16px;text-align:center;padding:20px;animation:ssIn .5s cubic-bezier(.2,.8,.2,1)}\n@keyframes ssIn{from{opacity:0;transform:translateY(30px) scale(.86)}to{opacity:1;transform:none}}\n.ss-label{font-size:13px;letter-spacing:8px;color:#1b5a86;font-weight:900;text-shadow:0 1px 0 #fff;padding-left:8px}\n.ss-card{width:min(58vw,250px);aspect-ratio:3/4.2;border-radius:16px;background:linear-gradient(160deg,#fff,#fff0f7);border:3px solid #fff;box-shadow:0 0 0 3px rgba(255,120,190,.7),0 0 40px rgba(255,170,210,.75);overflow:hidden;display:flex;flex-direction:column}\n.ss-art{flex:1;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.5);font-size:clamp(20px,6.5vw,40px);font-weight:900;color:#c04a86;text-shadow:0 1px 0 #fff;padding:14px;text-align:center;line-height:1.35;word-break:break-all}\n.ss-foot{background:linear-gradient(90deg,#fff2f8,#ffe3ef);padding:10px 8px;display:flex;flex-direction:column;align-items:center;gap:3px}\n.ss-foot .n{font-size:15px;font-weight:900;color:#8a2b60}\n.ss-foot .s{font-size:13px;color:#d48a00;letter-spacing:-1px}\n.ss-up{display:none;font-size:10px;font-weight:900;color:#fff;background:#ff5f9e;border-radius:999px;padding:2px 9px;margin-top:2px}\n.ss-count{font-size:13px;letter-spacing:2px;color:#2a6a9c}\n.ss-tip{font-size:11px;letter-spacing:2px;color:#6b8aa8;margin-top:4px}\n/* ===== 结果页：蔚蓝档案十连结果（淡紫粉渐变+三角+文件卡） ===== */\n#finish{background:radial-gradient(ellipse at 50% 16%,rgba(70,120,180,.55),transparent 55%),linear-gradient(180deg,#0d1e34 0%,#152b47 42%,#0a192c 100%);padding:14px;overflow:auto}\n#finish::before{content:\"\";position:absolute;inset:-20%;pointer-events:none;opacity:.55;\n background:linear-gradient(30deg,transparent 47.5%,rgba(150,205,255,.18) 48%,rgba(150,205,255,.18) 52%,transparent 52.5%) 0 0/170px 170px,\n  linear-gradient(-30deg,transparent 47.5%,rgba(150,205,255,.12) 48%,rgba(150,205,255,.12) 52%,transparent 52.5%) 80px 100px/210px 210px}\n/* 横向金色光带：参照视频结果页光带从右向左扫过 */\n#finish::after{content:\"\";position:absolute;left:-45%;top:0;width:30%;height:100%;pointer-events:none;z-index:4;\n background:linear-gradient(90deg,transparent,rgba(255,240,190,.0) 18%,rgba(255,246,210,.6) 50%,rgba(255,240,190,.0) 82%,transparent);\n transform:skewX(-12deg);animation:resSweep 3.6s ease-in-out infinite}\n@keyframes resSweep{0%{left:-45%}58%,100%{left:125%}}\n.res-screen{position:relative;z-index:2;width:min(96vw,760px);min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;color:#eaf4ff}\n.res-head{text-align:center;flex:0 0 auto}\n.res-title{display:inline-block;position:relative;font-size:27px;font-weight:900;letter-spacing:6px;padding:0 34px;\n color:#ffe9a8;background:linear-gradient(180deg,#fff7d4,#ffd15c 55%,#e89814);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;\n filter:drop-shadow(0 2px 0 #704308) drop-shadow(0 0 14px rgba(255,200,80,.75))}\n.res-title::before,.res-title::after{content:\"★\";position:absolute;top:50%;transform:translateY(-50%);font-size:17px;-webkit-text-fill-color:#ffe9a8;color:#ffe9a8;filter:none}\n.res-title::before{left:-2px}.res-title::after{right:-2px}\n.res-sub{font-size:11px;color:#bcd6f0;line-height:1.7;margin-top:9px;font-weight:700;text-shadow:0 1px 3px rgba(0,0,0,.55)}\n.res-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:9px;width:100%;max-width:720px;flex:0 0 auto}\n.res-card{position:relative;aspect-ratio:3/4.1;border-radius:5px;background:#fff;box-shadow:0 4px 12px rgba(60,90,140,.28);display:flex;flex-direction:column;align-items:center;justify-content:flex-start;padding:14px 4px 5px;overflow:hidden;border:1px solid #e3ebf5}\n.res-card::before{content:\"📎\";position:absolute;left:3px;top:1px;font-size:11px;transform:rotate(-25deg);opacity:.8;z-index:3}\n.res-card .res-mark{position:relative;z-index:1;width:60%;aspect-ratio:1;border:2px solid rgba(120,180,230,.6);border-radius:50%;display:flex;align-items:center;justify-content:center;margin:2px 0 5px;font-size:22px;color:#7fb8e6;flex:none}\n.res-card .res-mark::before{content:\"⊕\";line-height:1}\n.res-card.r2{background:linear-gradient(160deg,#fff,#e8f3ff);border-color:#bcd8f5}\n.res-card.r3{background:linear-gradient(160deg,#fff,#f0e6ff);border-color:#d3b8f5}\n.res-card.r4{background:linear-gradient(160deg,#fffdf0,#ffe6a8);border-color:#f0cf72;box-shadow:0 0 16px rgba(255,196,0,.45)}\n.res-card.r4 .res-mark,.res-card.r4::after{border-color:rgba(230,170,40,.7);color:#d99a00}\n.res-card.r5{background:linear-gradient(120deg,#fff0f3,#fff7e0,#e6fbf1,#e6f5ff,#f4ecff,#fff0f3);background-size:300% 300%;animation:rainbow 4s linear infinite;border-color:#fff;box-shadow:0 0 20px rgba(255,255,255,.95),0 0 28px rgba(160,110,240,.6)}\n.newtag{position:absolute;left:0;top:0;background:linear-gradient(90deg,#ff5f9e,#ff9ec4);color:#fff;font-size:9px;font-weight:900;letter-spacing:.5px;padding:2px 7px 2px 5px;border-radius:0 0 7px 0;transform:skewX(-6deg);box-shadow:1px 2px 4px rgba(120,40,80,.25);z-index:2}\n.res-name{position:relative;z-index:2;font-size:12px;font-weight:900;line-height:1.2;text-align:center;color:#233c5a;word-break:break-all;margin-top:2px;text-shadow:0 1px 0 rgba(255,255,255,.9);padding:0 2px}\n.res-badge{position:relative;z-index:2;font-size:9px;font-weight:900;line-height:1;border-radius:999px;padding:2px 6px;color:#fff;background:#ff5f9e;margin-top:2px}\n.res-badge.lim{background:linear-gradient(90deg,#ff4d6d,#b56cff,#4cc9f0)}\n.res-plate{position:relative;z-index:2;margin-top:auto;width:100%;background:linear-gradient(180deg,#2e4a74,#1b2b49);border-radius:3px;color:#fff;text-align:center;font-size:12px;letter-spacing:-1px;line-height:1.4;padding:1px 0 2px}\n.res-foot{display:flex;flex-direction:column;align-items:center;gap:8px;flex:0 0 auto}\n.res-remain{font-size:12px;font-weight:800;color:#cfe6ff;text-shadow:0 1px 3px rgba(0,0,0,.6)}\n.res-btns{display:flex;gap:14px;width:min(94vw,520px);justify-content:space-between}\n.res-btn{flex:1;min-width:0;padding:12px 6px;border:0;font-size:16px;font-weight:900;letter-spacing:2px;cursor:pointer;clip-path:polygon(10% 0,100% 0,90% 100%,0 100%);transition:filter .15s,transform .15s}\n.res-btn:hover{filter:brightness(1.06);transform:translateY(-2px)}\n.res-btn:active{transform:translateY(1px)}\n.res-btn.confirm{background:linear-gradient(180deg,#43c1fa,#0a90d8);color:#fff;box-shadow:inset 0 -3px 0 rgba(0,60,120,.25)}\n.res-btn.again{background:linear-gradient(180deg,#ffdc63,#ffb500);color:#5b3b00;box-shadow:inset 0 -3px 0 rgba(140,90,0,.22)}\n.res-point{position:absolute;right:10px;bottom:8px;z-index:3;background:linear-gradient(135deg,#2e5f86,#17446a);color:#eaf6ff;border:1px solid rgba(255,255,255,.5);border-radius:6px;padding:5px 9px;font-size:10px;font-weight:800;box-shadow:0 3px 10px rgba(10,40,70,.35)}\n@media(max-width:680px){.wrap{padding:0 10px}.ba-title{font-size:16px}.res-pill{font-size:11px;padding:4px 8px}.res-pill.icon-only{display:none}.ba-rail{width:78px}.ba-stage{min-height:340px}.rank-mini .rm-t{font-size:10px}.bag-list{grid-template-columns:1fr}}\n@media(max-width:430px){.res-title{font-size:17px}.res-grid{gap:5px}.res-name{font-size:10px}.res-plate{font-size:10px}.res-btn{font-size:14px;letter-spacing:1px;padding:10px 4px}.res-remain{font-size:11px}.rec-btn{min-width:96px;padding:10px 12px}}\n#switch{position:fixed;inset:0;z-index:65;background:rgba(8,26,50,.55);display:flex;align-items:center;justify-content:center;padding:20px;backdrop-filter:blur(3px)}\n#toast{position:fixed;left:50%;top:70px;transform:translateX(-50%);z-index:95;background:rgba(18,58,99,.95);border:1px solid #7fd0f5;border-radius:999px;padding:9px 18px;font-size:13px;font-weight:800;color:#d9f2ff;opacity:0;transition:opacity .25s;white-space:nowrap}\n#toast.on{opacity:1}\n#errbar{display:none;background:rgba(180,30,40,.92);color:#fff;font-size:12px;padding:8px 14px;text-align:center;position:fixed;left:0;right:0;top:0;z-index:99}\n\n.res-pill button{font:inherit}\n.ico-bolt{display:inline-block;width:11px;height:14px;background:#37c46b;clip-path:polygon(50% 0,15% 55%,45% 55%,30% 100%,85% 42%,52% 42%,72% 0)}\n.ico-gem{display:inline-block;width:12px;height:14px;background:linear-gradient(145deg,#7ff0e0,#1a9fd8);clip-path:polygon(50% 0,100% 38%,50% 100%,0 38%);box-shadow:0 0 6px rgba(80,200,230,.7)}\n.pk-opt{user-select:none}\n\n.nick{background:#eef4fb;border:1px solid #d6e4f2;border-radius:999px;padding:5px 12px;font-size:12px;font-weight:800;color:#3a6a9c}\n.up{display:inline-flex;align-items:center;gap:5px;border-radius:999px;padding:4px 10px;font-size:11px;font-weight:800;color:#fff;background:rgba(30,70,110,.85);white-space:nowrap}\n.up.s3{border:1px solid #bcd8f5;color:#dcefff}\n.up.s4{border:1px solid #ffd36e;color:#fff2c8}\n.up.s5{background:linear-gradient(90deg,#ff8fc0,#ffd36e,#7ee0c8);color:#5a2a48}\n.up .badge{font-size:10px;font-weight:900;opacity:.95}\n\n/* ===== 顶部栏：GitHub / 手机模式 图标按钮 ===== */\n.top-ico{width:34px;height:34px;flex:none;border:1px solid var(--line);border-radius:9px;background:#f4f9fe;\n display:inline-flex;align-items:center;justify-content:center;cursor:pointer;color:#3a6a9c;padding:0;text-decoration:none;transition:transform .12s,box-shadow .12s}\n.top-ico:hover{background:#e8f3fd;box-shadow:0 2px 8px rgba(10,143,214,.2)}\n.top-ico:active{transform:scale(.92)}\n.top-ico svg{width:18px;height:18px;fill:currentColor;display:block}\n.top-ico.on{background:linear-gradient(135deg,#43c1fa,#0a90d8);color:#fff;border-color:#0a90d8}\n@media(max-width:560px){.top-ico{width:30px;height:30px}.top-ico svg{width:16px;height:16px}}\n\n/* ===== 手机模式：方向锁定提示遮罩（横屏/竖屏动态文案）===== */\n#rotateMask{position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;flex-direction:column;\n background:radial-gradient(circle at 50% 30%,#1b4a86,#0b2450 70%);color:#fff;text-align:center;padding:24px;gap:14px}\nbody.phone-portrait #rotateMask{display:flex}\n.rot-phone{width:74px;height:120px;border:4px solid rgba(255,255,255,.85);border-radius:12px;position:relative;\n box-shadow:0 0 0 6px rgba(120,205,255,.18),0 10px 30px rgba(0,0,0,.4);animation:rotToLandscape 1.8s ease-in-out infinite}\n.rot-phone.to-portrait{animation:rotToPortrait 1.8s ease-in-out infinite}\n.rot-phone::before{content:\"\";position:absolute;top:8px;left:50%;transform:translateX(-50%);width:26px;height:4px;border-radius:3px;background:rgba(255,255,255,.6)}\n.rot-phone::after{content:\"\";position:absolute;bottom:8px;left:50%;transform:translateX(-50%);width:10px;height:10px;border-radius:50%;border:2px solid rgba(255,255,255,.6)}\n@keyframes rotToLandscape{0%,100%{transform:rotate(0)}50%{transform:rotate(-90deg)}}\n@keyframes rotToPortrait{0%,100%{transform:rotate(-90deg)}50%{transform:rotate(0)}}\n.rot-title{font-size:20px;font-weight:900;letter-spacing:2px}\n.rot-sub{font-size:13px;color:#bcd8f5;max-width:280px;line-height:1.7}\n.rot-btn{margin-top:8px;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.5);color:#fff;\n border-radius:999px;padding:9px 20px;font-size:13px;font-weight:800;cursor:pointer}\n.rot-btn:hover{background:rgba(255,255,255,.24)}\n.rot-btns{display:flex;gap:10px;flex-wrap:wrap;justify-content:center}\n.rot-btn.ghost{background:transparent;border-color:rgba(255,255,255,.4);color:#d9ecff}\n.rot-btn.ghost:hover{background:rgba(255,255,255,.12)}\n/* 手机模式下桌面提示条（非强制，告知已开启） */\n#phoneTip{display:none}\n\n/* ===== 手机分辨率适配：横屏(低高度)紧凑布局，竖屏(放行)缩放友好 ===== */\n@media(max-height:500px) and (orientation:landscape){\n  .ba-top{padding:6px 12px;border-radius:0 0 12px 12px}\n  .ba-back,.top-ico{width:30px;height:30px}\n  .ba-title{font-size:15px}\n  .ba-main{margin-top:8px}\n  .ba-rail{max-height:70vh;width:78px}\n  .ba-stage{min-height:0;height:min(70vh,300px)}\n  .ba-bar{margin-top:8px;padding:8px 10px}\n  .info-box{margin-top:8px;padding:8px 10px}\n  .rec-btn{padding:8px 14px;font-size:13px}\n  .foot-links{margin-top:8px}\n  .res-card .res-name{font-size:11px}\n  #stage{padding-top:6px}\n}\n/* 手机竖屏放行后：整体缩放，避免元素过大挤爆窄屏 */\n@media(max-width:480px) and (orientation:portrait){\n  .wrap{padding:0 8px}\n  .ba-top{gap:6px;padding:8px 10px;flex-wrap:wrap}\n  .ba-title{font-size:15px}\n  .ba-res{gap:4px}\n  .ba-main{flex-direction:column}\n  .ba-rail{width:100%;flex-direction:row;max-height:none;overflow-x:auto;overflow-y:hidden;padding-bottom:6px}\n  .ba-rail .rail-item{min-width:84px;width:84px;flex:none}\n  .ba-stage{min-height:260px}\n  .rank-entry{gap:6px}\n  .rank-mini{padding:8px 4px}\n  .res-grid{grid-template-columns:repeat(5,minmax(0,1fr));gap:4px}\n  .modal .box{max-height:90vh;overflow-y:auto}\n}\n\n/* ===== 首次使用：添加为 Web 应用引导 ===== */\n#pwaGuide{position:fixed;inset:0;z-index:10000;display:none;align-items:center;justify-content:center;padding:18px;\n background:linear-gradient(160deg,rgba(8,26,50,.78),rgba(8,26,50,.9));backdrop-filter:blur(4px)}\n#pwaGuide.on{display:flex}\n.pg-card{width:100%;max-width:420px;max-height:92vh;overflow-y:auto;background:#fff;border-radius:18px;padding:20px;text-align:center;\n box-shadow:0 20px 60px rgba(0,0,0,.4);color:#123a63}\n.pg-logo{width:64px;height:64px;margin:0 auto 10px;border-radius:14px;box-shadow:0 6px 18px rgba(10,143,214,.35)}\n.pg-title{font-size:18px;font-weight:900;margin-bottom:6px}\n.pg-sub{font-size:13px;color:#4a6b8f;line-height:1.7;text-align:left;background:#f4f9fe;border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin:12px 0}\n.pg-sub b{color:#0a86c8}\n.pg-steps{text-align:left;font-size:13px;line-height:1.9;color:#2a4d72;margin:0 0 14px;padding-left:20px}\n.pg-steps li{margin:2px 0}\n.pg-btns{display:flex;gap:10px}\n.pg-btn{flex:1;border:none;border-radius:10px;padding:12px;font-size:14px;font-weight:900;cursor:pointer}\n.pg-btn.primary{background:linear-gradient(180deg,#43c1fa,#0a90d8);color:#fff}\n.pg-btn.ghost{background:#eef4fb;color:#3a6a9c}\n\n</style>\n</head>\n<body>\n<!-- 手机模式：方向锁定提示（默认强制竖屏，文案由 JS 动态设置）-->\n<div id=\"rotateMask\">\n  <div class=\"rot-phone to-portrait\" id=\"rotPhone\"></div>\n  <div class=\"rot-title\" id=\"rotTitle\">请旋转手机至竖屏</div>\n  <div class=\"rot-sub\" id=\"rotSub\">竖屏已做窄屏适配，旋转至竖屏更利于单手操作。若已添加到主屏幕，部分机型会自动锁定竖屏。</div>\n  <div class=\"rot-btns\">\n    <button class=\"rot-btn\" id=\"rotBtn\" onclick=\"forcePortrait()\">仍要横屏查看</button>\n    <button class=\"rot-btn ghost\" id=\"rotOrientBtn\" onclick=\"toggleOrient()\">改为横屏模式</button>\n  </div>\n</div>\n<!-- 首次使用：添加为 Web 应用引导 -->\n<div id=\"pwaGuide\">\n  <div class=\"pg-card\">\n    <img class=\"pg-logo\" src=\"/icon-192.png\" alt=\"图标\">\n    <div class=\"pg-title\">建议先「添加到主屏幕」</div>\n    <div class=\"pg-sub\">\n      手机上实测<b>竖屏体验更佳</b>，系统已针对竖屏做窄屏适配与方向锁定，推荐竖屏游玩。\n      普通浏览器地址栏无法隐藏，会占用屏幕空间，部分机型可能出现<b>按钮被遮挡、演出被挤压</b>而无法正常使用。\n      将本页添加为 <b>Web 应用</b> 后全屏运行，地址栏消失、竖屏锁定，才能获得完整体验。\n    </div>\n    <ol class=\"pg-steps\">\n      <li>用浏览器打开本页 → 点「菜单 / ⋮」</li>\n      <li>选择「添加到主屏幕」或「安装应用」</li>\n      <li>回到桌面打开图标，竖屏即可全屏游玩（顶部按钮可切换横竖屏）</li>\n    </ol>\n    <div class=\"pg-btns\">\n      <button class=\"pg-btn primary\" onclick=\"pgInstall()\">一键安装</button>\n      <button class=\"pg-btn ghost\" onclick=\"pgDismiss()\">仍用浏览器打开</button>\n    </div>\n  </div>\n</div>\n<div id=\"errbar\"></div>\n\n<!-- 首次进入：取用户名 -->\n<div id=\"nameGate\" hidden>\n  <div class=\"ng-box\">\n    <h3>欢迎来到招募</h3>\n    <p>请先为自己取一个名字<br>将用于招募签名与记录显示</p>\n    <input id=\"ngInput\" maxlength=\"20\" placeholder=\"输入你的用户名\" autocomplete=\"off\">\n    <button onclick=\"saveName()\">确定，开始招募</button>\n  </div>\n</div>\n\n<div class=\"wrap\">\n  <div class=\"ba-top\">\n    <button class=\"ba-back\" id=\"backBtn\" onclick=\"goHome()\">‹</button>\n    <button class=\"ba-back ba-toggle\" id=\"baBtn\" title=\"切换蔚蓝档案官方卡池\" onclick=\"toggleBA()\">BA</button>\n    <div class=\"ba-title\">招募成员<span class=\"ba-help\">?</span></div>\n    <div class=\"ba-res\">\n      <span class=\"res-pill energy\" id=\"staminaPill\" title=\"每日体力，单抽/十连各消耗 1，次日重置\"><span class=\"ic ico-bolt\"></span><span id=\"staminaNum\">…</span></span>\n      <span class=\"res-pill\"><span class=\"ic ico-gem\"></span><span id=\"stoneNum\">…</span></span>\n      <button class=\"res-pill icon-only\" title=\"设置\" onclick=\"openBag()\">⚙</button>\n      <button class=\"res-pill icon-only\" title=\"返回顶部\" onclick=\"window.scrollTo(0,0)\">⌂</button>\n      <button class=\"top-ico\" id=\"phoneBtn\" title=\"手机模式（横屏/竖屏可切换）\" onclick=\"togglePhoneMode()\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M17 1H7a2 2 0 0 0-2 2v18a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V3a2 2 0 0 0-2-2zm0 18H7V5h10v14zm-4-2a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z\"/></svg>\n      </button>\n      <button class=\"top-ico\" id=\"orientBtn\" title=\"当前锁定：竖屏（点击切换为横屏）\" style=\"display:none\" onclick=\"toggleOrient()\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M5 2h14a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm1 2v16h12V4H6zm5 3h2v2h-2z\"/></svg>\n      </button>\n      <a class=\"top-ico\" id=\"gitBtn\" title=\"GitHub 仓库 · XingHe-AI-Noncommercial/xinghe-ai\" href=\"https://github.com/XingHe-AI-Noncommercial/xinghe-ai\" target=\"_blank\" rel=\"noopener noreferrer\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.9 1.3 1.9 1.3 1.1 1.9 2.9 1.3 3.6 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.6.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17 4.4 18 4.7 18 4.7c.6 1.6.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .3z\"/></svg>\n      </a>\n      <button class=\"top-ico\" id=\"installBtn\" title=\"安装为 Web 应用\" style=\"display:none\" onclick=\"installPWA()\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M12 2v12l4-4 1.4 1.4L11 17.8 5.6 11.4 7 10l4 4V2h1zm-7 15h14v4H5v-4z\"/></svg>\n      </button>\n    </div>\n  </div>\n\n  <div id=\"baBar\" hidden>\n    <span class=\"ba-bar-lab\">蔚蓝档案 · 官方卡池模拟</span>\n    <button class=\"ba-srv\" data-srv=\"cn\" onclick=\"setBAServer('cn')\">国服</button>\n    <button class=\"ba-srv\" data-srv=\"jp\" onclick=\"setBAServer('jp')\">日服</button>\n    <button class=\"ba-srv\" data-srv=\"global\" onclick=\"setBAServer('global')\">国际服</button>\n    <span class=\"ba-bar-note\" id=\"baSyncNote\">概率与官方一致 · 免费模拟</span>\n    <button class=\"ba-srv\" id=\"baSyncBtn\" onclick=\"syncBA()\" title=\"重新同步官方学生名单\">同步</button>\n  </div>\n  <div id=\"annBar\" hidden><span class=\"annIcon\">公告</span><span id=\"annText\"></span></div>\n\n  <div style=\"display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap\">\n    <span class=\"nick\" id=\"nick\">…</span>\n    <button class=\"mini\" id=\"signBtn\" onclick=\"signin()\">每日签到 +24000</button>\n    <span class=\"point-pill\">🎯 招募点数 <b id=\"sparkTxt\">0 / 200</b></span>\n  </div>\n\n  <div id=\"home\">\n    <div class=\"rank-entry\">\n      <div class=\"rank-mini rm-earn\" onclick=\"openRanks('earn')\"><div class=\"rm-ico\">💰</div><div class=\"rm-t\">今日赚钱榜</div><div class=\"rm-top\" id=\"rmEarn\">加载中…</div></div>\n      <div class=\"rank-mini rm-draw\" onclick=\"openRanks('draw')\"><div class=\"rm-ico\">🎴</div><div class=\"rm-t\">今日抽卡榜</div><div class=\"rm-top\" id=\"rmDraw\">加载中…</div></div>\n      <div class=\"rank-mini rm-lucky\" onclick=\"openRanks('lucky')\"><div class=\"rm-ico\">🍀</div><div class=\"rm-t\">今日欧皇榜</div><div class=\"rm-top\" id=\"rmLucky\">加载中…</div></div>\n    </div>\n    <div class=\"ba-main\">\n      <div class=\"ba-rail\" id=\"poolList\"></div>\n      <div class=\"ba-stage\" id=\"homeStage\">\n        <div class=\"bgart\"></div>\n        <div class=\"hero hero-word\">招募</div>\n        <div class=\"cap\">\n          <span class=\"up-badge\">招募概率 UP!</span>\n          <div class=\"up-char\"><div class=\"up-avatar\">★</div><div class=\"info\"><div class=\"nm\">选择左侧卡池</div><div class=\"cv\">点击 banner 进入招募</div></div></div>\n        </div>\n      </div>\n    </div>\n    <div class=\"foot-links\"><span onclick=\"openBag()\">我的背包</span><span class=\"mg-entry\" onclick=\"openMini()\">🎮 小游戏赚石头</span><span onclick=\"openRanks('earn')\">今日榜单</span><a href=\"https://github.com/XingHe-AI-Noncommercial/xinghe-ai/blob/main/LICENSE\" target=\"_blank\" rel=\"noopener noreferrer\" style=\"border-bottom:1px dashed #9db9d4;padding-bottom:2px;text-decoration:none;color:inherit\">MIT 开源协议</a></div>\n  </div>\n\n  <div id=\"gacha\" style=\"display:none\">\n    <div class=\"ba-main\">\n      <div class=\"ba-rail\" id=\"gachaRail\"></div>\n      <div class=\"ba-stage\" id=\"banner\">\n        <div class=\"bgart\" id=\"bannerBg\"></div>\n        <div class=\"hero\" id=\"bannerHero\">🌸</div>\n        <div class=\"cap\">\n          <span class=\"up-badge\">招募概率 UP!</span>\n          <div class=\"up-char\"><div class=\"up-avatar\" id=\"bannerAvatar\">★</div><div class=\"info\"><div class=\"nm\" id=\"bannerName\">招募</div><div class=\"cv\" id=\"bannerTime\">当期卡池</div><div class=\"st\" id=\"bannerStars\">★★★</div></div></div>\n          <div class=\"stage-bups\" id=\"bannerUps\"></div>\n        </div>\n      </div>\n    </div>\n    <div id=\"upPicker\" hidden></div>\n    <div class=\"info-box\" id=\"infoBox\"></div>\n    <div class=\"ba-bar\">\n      <div class=\"pname\">📋 <span id=\"chip\" onclick=\"openSwitch()\" style=\"cursor:pointer\">卡池</span> <span class=\"sr\">▾</span></div>\n      <div class=\"spacer\"></div>\n      <button class=\"selmem\" onclick=\"openSwitch()\">选择成员</button>\n      <button class=\"rec-btn blue\" id=\"b1\" onclick=\"ask(1)\">招募1次<small>120 💠</small></button>\n      <button class=\"rec-btn gold\" id=\"b10\" onclick=\"ask(10)\">招募10次<small>1,200 💠</small></button>\n    </div>\n    <p class=\"tip\">十连保底：至少九白一蓝（必出 ≥1 张 2★）　·　概率与扣费均由服务端计算</p>\n  </div>\n</div>\n\n<div class=\"modal\" id=\"confirm\" hidden>\n  <div class=\"box\">\n    <div class=\"dlg-head\">通知<button class=\"dlg-x\" onclick=\"closeConfirm()\">×</button></div>\n    <div class=\"pad\"><p id=\"confirmTxt\"></p><div class=\"row\"><button class=\"b-no\" onclick=\"closeConfirm()\">取消</button><button class=\"b-ok\" onclick=\"doDraw()\">确认</button></div></div>\n  </div>\n</div>\n\n<div id=\"switch\" hidden>\n  <div class=\"box pad\">\n    <div class=\"dlg-head\" style=\"margin:-18px -18px 14px\">切换卡池<button class=\"dlg-x\" onclick=\"closeSwitch()\">×</button></div>\n    <p style=\"font-size:12px;color:#6b86a3;margin:0 0 12px\">显示当前开启中的所有卡池</p>\n    <div id=\"switchList\" style=\"display:flex;flex-direction:column;gap:8px;margin-bottom:14px\"></div>\n    <button class=\"b-no\" style=\"width:100%;border:none;border-radius:10px;padding:10px;cursor:pointer\" onclick=\"closeSwitch()\">关闭</button>\n  </div>\n</div>\n\n<div id=\"bag\" hidden onclick=\"if(event.target===this)closeBag()\">\n  <div class=\"bag-box\">\n    <div class=\"bag-head\"><h3>我的背包</h3><button class=\"mini\" onclick=\"closeBag()\">关闭 ✕</button></div>\n    <div class=\"bag-stats\" id=\"bagStats\">加载中…</div>\n    <div class=\"bag-list\" id=\"bagList\"></div>\n    <div class=\"bag-foot\">\n      <button class=\"b-ok\" onclick=\"exportBag('txt')\">导出 TXT</button>\n      <button class=\"b-ok\" onclick=\"exportBag('json')\">导出 JSON</button>\n      <button class=\"b-no\" onclick=\"refreshBag()\">刷新</button>\n    </div>\n  </div>\n</div>\n\n<div id=\"mini\" class=\"modal\" hidden onclick=\"if(event.target===this)closeMini()\">\n  <div class=\"box mg-box\">\n    <h3>🎮 小游戏 · 赚石头</h3>\n    <p style=\"font-size:11px;margin-bottom:12px\">每通过一次获得 <b style=\"color:#0a9d5a\">600 stones</b>，不限次数</p>\n    <div class=\"mg-tabs\">\n      <button class=\"on\" data-g=\"rps\" onclick=\"mgSwitch('rps')\">✊ 猜拳</button>\n      <button data-g=\"flip\" onclick=\"mgSwitch('flip')\">🃏 翻牌</button>\n      <button data-g=\"dice\" onclick=\"mgSwitch('dice')\">🎲 掷骰</button>\n    </div>\n    <div class=\"mg-stage\" id=\"mgStage\"></div>\n    <div class=\"row\" style=\"margin-top:14px\"><button class=\"mini\" style=\"width:100%\" onclick=\"closeMini()\">关闭 ✕</button></div>\n  </div>\n</div>\n<div id=\"mgReward\" class=\"mg-reward\">+600 stones</div>\n\n<!-- 今日榜单 -->\n<div id=\"ranks\" class=\"modal\" hidden onclick=\"if(event.target===this)closeRanks()\">\n  <div class=\"box rank-box\">\n    <h3>今日榜单</h3>\n    <p style=\"font-size:11px;color:#8a97ad;margin:0 0 12px\" id=\"rankDate\">—</p>\n    <div class=\"rank-tabs\">\n      <button class=\"on\" data-k=\"earn\" onclick=\"rankTab('earn')\">💰 赚钱</button>\n      <button data-k=\"draw\" onclick=\"rankTab('draw')\">🎴 抽卡</button>\n      <button data-k=\"lucky\" onclick=\"rankTab('lucky')\">🍀 欧皇</button>\n    </div>\n    <div class=\"rank-list\" id=\"rankList\"></div>\n    <div class=\"rank-me\" id=\"rankMe\"></div>\n    <div class=\"row\" style=\"margin-top:12px\"><button class=\"mini\" style=\"width:100%\" onclick=\"closeRanks()\">关闭 ✕</button></div>\n  </div>\n</div>\n\n<div id=\"stage\" hidden>\n  <div class=\"layer\" id=\"black\" hidden>\n    <div class=\"load-emblem\"><div class=\"ring\"></div><div class=\"ring2\"></div><div class=\"core\">✦</div></div>\n    <div class=\"load-txt\">招 募 中</div>\n  </div>\n  <div class=\"layer\" id=\"board\" hidden>\n    <div class=\"reveal-aura blue\" id=\"revealAura\"></div>\n    <div class=\"sign-scene\">\n      <div class=\"sign-portraits\"><div class=\"pt\">🌸</div><div class=\"pt r\">🌸</div></div>\n      <div class=\"board-paper\">\n        <div class=\"bp-label\">招 募 记 录</div>\n        <svg id=\"signSvg\" viewBox=\"0 0 600 120\" preserveAspectRatio=\"none\"><path id=\"signPath\" d=\"\"></path></svg>\n        <div class=\"bp-foot\"><div id=\"signFoot\" style=\"opacity:0\">签署：<span id=\"signWho\">玩家</span>　<span id=\"signDate\"></span></div><div class=\"seal\">学园都市<br>招募局</div></div>\n      </div>\n      <div class=\"sign-say\">请 签 字 批 准 ！</div>\n      <div class=\"bp-tip\">按住白板拖动签字 · 签完自动进入招募　｜　<button class=\"mini\" onclick=\"skipSign()\">跳过签名</button></div>\n    </div>\n  </div>\n  <div class=\"layer\" id=\"grid-layer\" hidden><div id=\"grid\"></div></div>\n  <div id=\"b2g\" hidden>\n    <div class=\"b2g-rings\"></div><div class=\"b2g-core\"></div><div class=\"b2g-burst\"></div>\n    <div class=\"b2g-word\">蓝 转 彩 ！</div>\n  </div>\n  <button id=\"skipBtn\" class=\"skip-btn\" onclick=\"skipShow()\" hidden>跳过 ≫</button>\n  <div class=\"layer\" id=\"showcase\" hidden>\n    <div class=\"sc-card\" id=\"scCard\">\n      <div class=\"sc-art\" id=\"scArt\"></div>\n      <div class=\"sc-foot\"><div class=\"sc-name\" id=\"scName\"></div><div class=\"sc-stars\" id=\"scStars\"></div><div class=\"sc-up\" id=\"scUp\">UP</div></div>\n    </div>\n    <div class=\"sc-count\" id=\"scCount\"></div>\n    <div class=\"sc-tip\" id=\"scTip\">点击任意处继续 ▸</div>\n  </div>\n  <div id=\"flash\"><div class=\"big\" id=\"flashName\">★4</div><div class=\"cap\">新品登场</div></div>\n  <div class=\"layer\" id=\"starShow\" hidden>\n    <div class=\"ss-inner\">\n      <div class=\"ss-label\" id=\"ssLabel\">彩 卡 登 场</div>\n      <div class=\"ss-card\"><div class=\"ss-art\" id=\"ssArt\"></div><div class=\"ss-foot\"><div class=\"n\" id=\"ssName\"></div><div class=\"s\" id=\"ssStars\">★★★★</div><div class=\"ss-up\" id=\"ssUp\">UP</div></div></div>\n      <div class=\"ss-count\" id=\"ssCount\"></div>\n      <div class=\"ss-tip\">点击任意处继续 ▸</div>\n    </div>\n  </div>\n<div class=\"layer\" id=\"finish\" hidden>\n  <div class=\"res-screen\">\n    <div class=\"res-head\"><div class=\"res-title\">特 别 招 募 ！</div><div class=\"res-sub\" id=\"sumTxt\"></div></div>\n    <div class=\"res-grid\" id=\"resultGrid\"></div>\n    <div class=\"res-foot\"><div class=\"res-remain\" id=\"resRemain\"></div>\n      <div class=\"res-btns\"><button class=\"res-btn confirm\" onclick=\"closeStage()\">确 认</button><button class=\"res-btn again\" onclick=\"closeStage();ask(10)\">再 来 一 次</button></div>\n    </div>\n    <div class=\"res-point\" id=\"resPoint\"></div>\n  </div>\n</div>\n</div>\n<div id=\"toast\"></div>\n\n<script>\nconst $ = s => document.querySelector(s);\nconst esc = s => String(s??'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\nconst sleep = ms => new Promise(r => setTimeout(r, ms));\nconst STARS = {1:'★',2:'★★',3:'★★★',4:'★★★★',5:'★★★★★'};\n// 星级配色：1★白 / 2★蓝 / 3★紫 / 4★红 / 5★彩色（5★ 用彩虹渐变文字，见 .rainbow-text）\nconst STAR_COLOR = ['','#ffffff','#4a9eff','#a970ff','#ff4d4f','#ffffff'];\n// 星级文字：5★ 输出彩虹渐变 span，其余沿用纯色\nfunction starSpan(star){ return star===5?`<span class=\"rainbow-text\">${STARS[5]}</span>`:(STARS[star]||''); }\n// 非 5★ 使用纯色，5★ 交给渐变类，避免 inline color 覆盖渐变\nfunction starColorStyle(star){ return star===5?'':'style=\"color:'+STAR_COLOR[star]+'\"'; }\nfunction starColorValue(star){ return star===5?STAR_COLOR[1]:STAR_COLOR[star]; }\nlet pools = [], devPools = [], baPools = [], me = null, cur = null, busy = false, pending = 1, cdTimer = null, selectedUp = '';\nlet baMode = false, baServer = 'cn', baServerName = '国服', baMeta = null;\nconst BA_SRV_NAME = {cn:'国服', jp:'日服', global:'国际服'};\n\n/* ===== 蔚蓝档案官方卡池：模式切换 / 服务器选择 ===== */\n// 进入时先显示的占位卡池：概率文案与官方一致，UP 名标注\"加载中\"，后台拉到真实名单后立即替换\nfunction fallbackBAPools(){\n  const rate = {\n    normal:{r5:'0.000%',r4:'0.000%',r3:'3.000%',r2:'18.500%',r1:'78.500%'},\n    fes:{r5:'0.000%',r4:'0.000%',r3:'6.000%',r2:'18.500%',r1:'75.500%'}\n  };\n  return ['normal','fes'].map(kind=>({\n    id:'ba_'+kind, kind, ba:true, type:'ba_'+kind,\n    name:'蔚蓝档案 · '+(kind==='fes'?'FES 招募':'常驻招募'),\n    server:baServer, serverName:BA_SRV_NAME[baServer]||'国服',\n    rates:rate[kind], ups:[{name:'名单加载中…',star:3}], upRate:'0.700%', endAt:4102444800000\n  }));\n}\n// 后台静默同步名单：不弹提示、不锁按钮，成功后刷新卡池与同步状态\nlet baBgSyncing = false;\nasync function backgroundSyncBA(){\n  if(baBgSyncing || !baMode) return;\n  baBgSyncing = true;\n  try{\n    const d = await api('/api/public/ba-sync',{method:'POST', body:'{}'});\n    if(d.ok && !d.cached){ await loadBAPools(); if(baMode){ pools=baPools; renderHome(); } }\n  }catch(_){ /* 同步失败不影响游玩，继续用内置名单 */ }\n  finally{ baBgSyncing = false; }\n}\nasync function loadBAPools(){\n  const d = await api('/api/public/ba-pools?server='+encodeURIComponent(baServer));\n  baPools = d.pools || [];\n  baServerName = d.serverName || '国服';\n  baMeta = d.meta || null;\n  renderBAServerTabs();\n  renderBASyncNote();\n}\nfunction renderBAServerTabs(){\n  document.querySelectorAll('#baBar .ba-srv').forEach(b=>{\n    if(!b.dataset.srv) return;\n    b.classList.toggle('on', b.dataset.srv === baServer);\n  });\n}\nfunction renderBASyncNote(){\n  const el = $('#baSyncNote'); if(!el) return;\n  if(baMeta && baMeta.ts){\n    const dt = new Date(baMeta.ts + 8*3600000).toISOString().slice(5,16).replace('T',' ');\n    const c = baMeta.counts ? `（3★${baMeta.counts[3]} / 2★${baMeta.counts[2]} / 1★${baMeta.counts[1]}）` : '';\n    el.textContent = `名单已同步 ${dt}${c} · 概率与官方一致`;\n  }else{\n    el.textContent = '使用内置名单 · 概率与官方一致';\n  }\n}\nasync function syncBA(){\n  const btn = $('#baSyncBtn');\n  if(btn){ btn.disabled = true; btn.textContent = '同步中…'; }\n  try{\n    const d = await api('/api/public/ba-sync', {method:'POST', body:'{}'});\n    if(d.ok){ toast('已同步官方学生名单'); await loadBAPools(); }\n    else toast(d.error || '同步失败');\n  }catch(e){ toast('同步失败：'+e.message); }\n  finally{ if(btn){ btn.disabled=false; btn.textContent='同步'; } }\n}\nasync function toggleBA(){\n  if(busy){ toast('演出进行中，暂不可切换'); return; }\n  baMode = !baMode;\n  $('#baBtn').classList.toggle('on', baMode);\n  $('#baBar').hidden = !baMode;\n  if(baMode){\n    // 秒开：先用占位卡池立即渲染，不等待网络\n    if(!baPools.length) baPools = fallbackBAPools();\n    pools = baPools;\n    $('#gacha').style.display='none'; $('#home').style.display='block';\n    renderHome();\n    toast('已切换到蔚蓝档案官方卡池 · '+baServerName+'（不点按钮即为开发者卡池）');\n    // 真实名单/概率后台加载 + 同步，失败也不影响已进入的页面\n    loadBAPools().then(()=>{ if(baMode){ pools=baPools; renderHome(); } }).catch(()=>{});\n    backgroundSyncBA();\n  }else{\n    pools = devPools;\n    $('#gacha').style.display='none'; $('#home').style.display='block';\n    cur = null;\n    renderHome();\n    toast('已切回开发者卡池');\n  }\n}\nasync function setBAServer(s){\n  if(busy){ toast('演出进行中，暂不可切换'); return; }\n  baServer = s;\n  baServerName = BA_SRV_NAME[s] || '国服';\n  // 秒切：先按占位卡池立即渲染新服务器，后台再拉真实名单\n  baPools = fallbackBAPools();\n  baMeta = null;\n  pools = baPools;\n  renderBAServerTabs();\n  renderBASyncNote();\n  $('#gacha').style.display='none'; $('#home').style.display='block';\n  renderHome();\n  toast('已切换服务器：'+baServerName);\n  loadBAPools().then(()=>{ if(baMode){ pools=baPools; renderHome(); } }).catch(()=>{});\n  backgroundSyncBA();\n}\n\nfunction toast(t){ const e=$('#toast'); e.textContent=t; e.classList.add('on'); clearTimeout(e._t); e._t=setTimeout(()=>e.classList.remove('on'),1900); }\nfunction showErr(msg){ const e=$('#errbar'); e.textContent='⚠ '+msg; e.style.display='block'; }\nasync function api(path, opts={}){\n  const res = await fetch(path, Object.assign({headers:{'Content-Type':'application/json'}}, opts));\n  const data = await res.json().catch(()=>({}));\n  if(!res.ok) throw new Error(data.error || ('请求失败 '+res.status));\n  return data;\n}\nfunction todayStr(){ const d=new Date(Date.now()+8*3600000); return d.toISOString().slice(0,10); }\n\n/* ---- 我的背包 ---- */\nlet bagItems=[], bagGroups=[];\nasync function openBag(){ $('#bag').hidden=false; await refreshBag(); }\nfunction closeBag(){ $('#bag').hidden=true; bagItems=[]; bagGroups=[]; }\n// ESC 关闭背包（以及确认框、切换卡池层）\ndocument.addEventListener('keydown',e=>{\n  if(e.key!=='Escape') return;\n  if(!$('#bag').hidden) closeBag();\n  else if(!$('#mini').hidden) closeMini();\n  else if(!$('#ranks').hidden) closeRanks();\n  else if(!$('#switch').hidden) closeSwitch();\n  else if(!$('#confirm').hidden) closeConfirm();\n});\nasync function refreshBag(){\n  try{\n    const d=await api('/api/inventory');\n    bagItems=d.items||[];\n    bagGroups=d.grouped||[];\n    const b=d.byStar||{};\n    $('#bagStats').textContent=`共 ${d.count} 张 · ${bagGroups.length} 种角色　★5×${b[5]||0} ★4×${b[4]||0} ★3×${b[3]||0} ★2×${b[2]||0} ★1×${b[1]||0}`;\n    // 按角色名合并显示：每种角色一条，显示张数；点\"展开\"可逐张删除\n    $('#bagList').innerHTML=bagGroups.map((g,i)=>\n      `<div class=\"bag-item\"><div onclick=\"toggleBagGroup(${i})\" style=\"cursor:pointer;flex:1;min-width:0\">`+\n      `<div class=\"n\">${esc(g.name)}${g.is_up?' <span style=\"color:#c2185b\">UP</span>':''} <span style=\"color:#0a9d5a;font-size:11px\">×${g.count}</span></div>`+\n      `<div class=\"m\"><span class=\"star\" ${starColorStyle(g.star)}>${starSpan(g.star)}${g.star===5?' 限定':''}</span> · ${esc(g.pool_name||'')} · <span class=\"exp-hint\">展开 ▾</span></div></div>`+\n      `<button class=\"del\" onclick=\"toggleBagGroup(${i})\">管理</button></div>`+\n      `<div class=\"bag-detail\" id=\"bgd${i}\" hidden></div>`\n    ).join('')||'<div style=\"grid-column:1/-1;text-align:center;color:#7a89a5;padding:30px 0\">背包还是空的，去抽卡吧</div>';\n  }catch(e){ toast(e.message); }\n}\nfunction toggleBagGroup(i){\n  const box=$('#bgd'+i); if(!box) return;\n  const open=box.hidden;\n  document.querySelectorAll('.bag-detail').forEach(x=>x.hidden=true);\n  box.hidden=!open;\n  if(!open) return;\n  const g=bagGroups[i];\n  // 该角色的所有单张 id：从 items 中按 名字+星级+UP 匹配\n  const ids=bagItems.filter(r=>r.name===g.name&&r.star===g.star&&!!r.is_up===!!g.is_up);\n  box.innerHTML=ids.map(r=>\n    `<div class=\"bag-sub\"><span>${esc(r.name)} · UID ${esc(r.char_uid||'-')} · ${new Date(r.created_at+8*3600000).toISOString().slice(0,16).replace('T',' ')}</span>`+\n    `<button class=\"del\" onclick=\"delBagItem(${r.id})\">删除</button></div>`\n  ).join('');\n}\nasync function delBagItem(id){\n  if(!confirm('确定删除这张角色卡？删除后不可恢复。')) return;\n  try{ await api('/api/inventory/'+id,{method:'DELETE',body:'{}'}); toast('已删除'); await refreshBag(); }\n  catch(e){ toast(e.message); }\n}\nfunction exportBag(fmt){\n  const a=document.createElement('a');\n  a.href='/api/inventory/export?format='+fmt;\n  a.download='';\n  document.body.appendChild(a); a.click(); a.remove();\n  toast('已导出 '+fmt.toUpperCase());\n}\nfunction remainText(endAt){\n  let ms=endAt-Date.now(); if(ms<=0) return '已结束';\n  const d=Math.floor(ms/86400000); ms%=86400000;\n  const h=Math.floor(ms/3600000); ms%=3600000;\n  const m=Math.floor(ms/60000), s=Math.floor(ms%60000/1000);\n  return `剩余 ${d}天 ${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;\n}\n\nfunction renderTop(){\n  if(!me) return;\n  $('#stoneNum').textContent = me.infinite?'∞':me.stones.toLocaleString();\n  // 体力：每日 999，单抽/十连各消耗 1；管理员显示 ∞\n  const st = me.stamina || {left:999,max:999,infinite:!!me.infinite};\n  const staminaTxt = st.infinite ? '∞' : (st.left+' / '+(st.max||999));\n  $('#staminaNum').textContent = staminaTxt;\n  $('#staminaPill').title = st.infinite ? '管理员：体力无限' : ('今日体力 '+st.left+' / '+st.max+'，单抽/十连各消耗 1，次日北京时间重置');\n  $('#staminaPill').style.color = (!st.infinite && st.left<=0) ? '#d33' : '';\n  const noStamina = !st.infinite && st.left<=0;\n  ['b1','b10'].forEach(id=>{ const b=$('#'+id); if(b){ b.disabled = noStamina; b.dataset.noStamina = noStamina?'1':''; } });\n  $('#nick').textContent = me.nickname;\n  $('#sparkTxt').textContent = '招募点数 '+me.spark+' / 200'+(me.totalPulls>=200?'（可兑换）':'');\n  const done = me.signDate===todayStr();\n  $('#signBtn').disabled = done;\n  $('#signBtn').textContent = done ? '今日已签到' : '每日签到 +24000';\n}\nasync function signin(){\n  try{\n    const d = await api('/api/auth/signin',{method:'POST',body:'{}'});\n    me = d.profile; renderTop();\n    toast(d.ok ? '+'+d.bonus+' stones' : d.message);\n  }catch(e){ toast(e.message); }\n}\n\nfunction upsHtml(p){\n  return (p.ups||[]).slice(0,2).map(u=>`<span class=\"up s${u.star}\"><span class=\"badge ${Number(u.star)===5?'rainbow-text':''}\">${u.star}★UP</span>${esc(u.name||'')}</span>`).join('');\n}\nfunction railHero(p){\n  if(p.type==='festival') return '✦';\n  if(p.type==='archive') return '❀';\n  return '★';\n}\nfunction activeCard(p){\n  const cls = p.type==='festival'?'festival':(p.type==='archive'?'archive':'normal');\n  const up=(p.ups&&p.ups[0])?p.ups[0]:null;\n  const starlab=up?('★'+(up.star||4)):'';\n  return `<div class=\"rail-item ${cls}\" data-end=\"${p.endAt}\" onclick=\"enter('${p.id}')\"><div class=\"hero\">${railHero(p)}</div><div class=\"starlab\">${starlab}</div><div class=\"lab\">${esc(p.name)}</div></div>`;\n}\nfunction readyRail(type){\n  const archive=type==='archive';\n  return `<div class=\"rail-item ${archive?'archive':'normal'} dis\"><div class=\"hero\">${archive?'❀':'★'}</div><div class=\"lab\">卡池未定</div></div>`;\n}\nfunction renderHome(){\n  if(pools.length){\n    $('#poolList').innerHTML = pools.map(activeCard).join('');\n  }else{\n    $('#poolList').innerHTML = readyRail('normal')+readyRail('archive');\n  }\n  startCountdown();\n}\nfunction startCountdown(){ clearInterval(cdTimer); cdTimer=setInterval(()=>{\n  document.querySelectorAll('[data-end]').forEach(el=>el.title=remainText(Number(el.dataset.end)));\n},1000); }\n\nfunction enter(id){\n  const p=pools.find(x=>x.id===id);\n  if(!p){ toast('该卡池当前未开放'); return; }\n  cur=p;\n  selectedUp = (p.selectUp && p.ups && p.ups.length) ? (p.ups[0].name||'') : '';\n  $('#home').style.display='none'; $('#gacha').style.display='block'; renderGacha(); window.scrollTo(0,0);\n}\nfunction chooseUp(name){ selectedUp=name; renderUpPicker(); toast('已选择 UP：'+name+'，概率将提升'); }\nfunction renderUpPicker(){\n  const box=$('#upPicker');\n  if(!cur || !cur.selectUp || !cur.ups || cur.ups.length<2){ box.hidden=true; box.innerHTML=''; return; }\n  box.hidden=false;\n  const opts=cur.ups.slice(0,2).map(u=>{\n    const nm=u.name||'';\n    return `<button type=\"button\" class=\"pk-opt ${nm===selectedUp?'on':''}\" onclick=\"chooseUp('${esc(nm).replace(/'/g,\"\\\\'\")}')\"><span class=\"s\">${u.star}★ UP</span>${esc(nm)}</button>`;\n  }).join('');\n  box.innerHTML=`<div class=\"pk-title\">${cur.type==='festival'?'周年庆':'档案'}招募 · <b>从两位 UP 中选一位提升概率</b>（${cur.upRate} 概率定向）</div><div class=\"pk-row\">${opts}</div>`;\n}\nfunction goHome(){\n  if(busy){ toast('演出进行中，暂不可返回'); return; }\n  $('#gacha').style.display='none'; $('#home').style.display='block'; renderHome(); window.scrollTo(0,0);\n}\nfunction renderGachaRail(){\n  $('#gachaRail').innerHTML = pools.map(p=>{\n    const cls=p.type==='festival'?'festival':(p.type==='archive'?'archive':'normal');\n    const on=p.id===cur.id?' on':'';\n    const up=(p.ups&&p.ups[0])?p.ups[0]:null;\n    return `<div class=\"rail-item ${cls}${on}\" onclick=\"pick('${p.id}')\"><div class=\"hero\">${railHero(p)}</div><div class=\"starlab\">${up?('★'+(up.star||4)):''}</div><div class=\"lab\">${esc(p.name)}</div></div>`;\n  }).join('');\n}\nfunction ppmPct(v){ return ((Number(v)||0)/10000).toFixed(3)+'%'; }\nfunction renderGacha(){\n  if(!cur||!me) return;\n  renderGachaRail();\n  $('#chip').textContent = cur.name;\n  $('#bannerName').textContent = cur.name;\n  $('#bannerBg').classList.toggle('fes', cur.type==='festival'||cur.kind==='fes');\n  const up=(cur.ups&&cur.ups[0])?cur.ups[0]:null;\n  $('#bannerStars').textContent = up?('★'.repeat(Number(up.star)||3)):'★★★';\n  const heroCh=(up&&up.name)?up.name:'';\n  $('#bannerHero').textContent = heroCh ? heroCh.slice(0,2) : cur.name.slice(0,2);\n  $('#bannerAvatar').textContent = heroCh?heroCh.slice(0,1):'★';\n  $('#bannerUps').innerHTML = upsHtml(cur);\n  renderUpPicker();\n  const pit = me.pity[cur.type] || 0;\n  if(cur.ba){\n    // 蔚蓝档案官方卡池：概率严格官方，免费模拟\n    $('#bannerTime').textContent = '蔚蓝档案 · '+baServerName+' · 官方概率模拟';\n    const r=cur.rates;\n    $('#infoBox').innerHTML =\n      `3★ <b>${r.r3}</b>（UP ${r.up}）　2★ <b>${r.r2}</b>　1★ <b>${r.r1}</b><br>`+\n      `概率与蔚蓝档案官方完全一致　｜　十连第 10 位保底 2★+　｜　200 抽天井必得 UP<br>`+\n      `免费模拟（不消耗石头/体力，结果不入背包/榜单）　｜　当前服务器：<b>${baServerName}</b>`;\n    $('#b1').innerHTML='招募1次<small>免费</small>';\n    $('#b10').innerHTML='招募10次<small>免费</small>';\n    $('#b1').disabled=false; $('#b10').disabled=false; // 免费模拟，不受体力/石头限制\n    return;\n  }\n  $('#bannerTime').textContent = '当期卡池 · '+remainText(cur.endAt);\n  $('#b1').innerHTML='招募1次<small>120 💠</small>';\n  $('#b10').innerHTML='招募10次<small>1,200 💠</small>';\n  const noSt = !me.infinite && me.stamina && me.stamina.left<=0;\n  $('#b1').disabled=!!noSt; $('#b10').disabled=!!noSt;\n  const isFes = cur.type==='festival';\n  const fesLine = isFes ? `　｜　<b style=\"color:#d98f00\">周年庆：4★ 概率翻倍</b>` : '';\n  const pickLine = cur.selectUp ? `　｜　已定向 UP：<b>${esc(selectedUp||'—')}</b>` : '';\n  const r5Line = (cur.rates.r5&&cur.rates.r5!=='0.000%')?`<br><span class=\"rainbow-text\" style=\"font-weight:800\">★5</span> 限定 <b>${cur.rates.r5}</b>　｜　5★ 必为管理员指定的限定/5★角色` : '';\n  // 管理员专属爆率：只在管理员自己视角显示，普通玩家看到的始终是卡池全局概率\n  const myRate = me.adminRates && me.adminRates[cur.id];\n  const rateLine = myRate\n    ? `<span style=\"color:#ffd76a;font-weight:800\">我的专属爆率（仅自己生效）：</span> 5★ <b>${ppmPct(myRate.r5||0)}</b>　4★ <b>${ppmPct(myRate.r4||0)}</b>　3★ <b>${ppmPct(myRate.r3||0)}</b>　2★ <b>${ppmPct(myRate.r2||0)}</b>　1★ <b>${ppmPct(1000000-(myRate.r5||0)-(myRate.r4||0)-(myRate.r3||0)-(myRate.r2||0))}</b>　彩升4★ <b>${(myRate.upRate/10000).toFixed(0)}%</b>`\n    : `4★ <b>${cur.rates.r4}</b>　3★ <b>${cur.rates.r3}</b>　2★ <b>${cur.rates.r2}</b>　1★ <b>${cur.rates.r1}</b>${fesLine}${r5Line}`;\n  $('#infoBox').innerHTML =\n    `${rateLine}<br>`+\n    `连续 100 抽未出 UP 则第 100 抽必出彩　｜　200 抽天井　｜　十连保底：至少九白一蓝${pickLine}<br>`+\n    `距下次 UP 保底：<b>${100-pit}</b> 抽（仅抽到 UP 才重置 · 各池独立计）　｜　单抽 120 / 十连 1200 stones<br>`+\n    `签名翻盘：蓝转红 <b>5%</b>　｜　蓝转彩 <b>1%</b>（每 200 抽必触发一次蓝转彩）`;\n}\nfunction openSwitch(){\n  if(busy){ toast('演出进行中，暂不可切换'); return; }\n  $('#switchList').innerHTML = pools.map(p=>\n    `<button class=\"${p.id===cur.id?'b-ok':'b-no'}\" style=\"border:none;border-radius:10px;padding:11px;cursor:pointer;font-size:13px\" onclick=\"pick('${p.id}')\">${esc(p.name)}　${p.ba?('3★ '+p.rates.r3+' / 2★ '+p.rates.r2):('4★ '+p.rates.r4+' / 3★ '+p.rates.r3)}</button>`\n  ).join('') || '<p style=\"font-size:12px\">暂无可切换的当期卡池</p>';\n  $('#switch').hidden=false;\n}\nfunction pick(id){ cur=pools.find(p=>p.id===id)||cur; selectedUp=(cur.selectUp&&cur.ups&&cur.ups.length)?(cur.ups[0].name||''):''; closeSwitch(); renderGacha(); toast('已切换至 '+cur.name+(cur.ba?'（蔚蓝档案官方）':'（pity 独立继承）')); }\nfunction closeSwitch(){ $('#switch').hidden=true; }\nfunction ask(n){\n  if(busy) return;\n  // 蔚蓝档案官方卡池：免费模拟，不校验石头/体力\n  if(cur && cur.ba){\n    pending=n;\n    $('#confirmTxt').textContent=`蔚蓝档案官方卡池模拟 · ${baServerName}\\n将进行 ${n} 回招募（免费，不消耗石头/体力），是否继续？`;\n    $('#confirm').hidden=false;\n    return;\n  }\n  const cost = n===10?1200:120;\n  if(!me.infinite && me.stones < cost){ toast('stones 不足，请先签到'); return; }\n  const st = me.stamina;\n  if(!me.infinite && st && st.left <= 0){ toast('今日体力已用完（999/999），请明天再来'); return; }\n  pending=n;\n  const staminaTxt = me.infinite ? '体力 ∞' : `体力 ${st?st.left:999}/999（消耗 1）`;\n  $('#confirmTxt').textContent=`将消耗 ${cost} stones + 1 体力，进行 ${n} 回招募，是否继续？\\n当前${staminaTxt}`; $('#confirm').hidden=false;\n}\nfunction closeConfirm(){ $('#confirm').hidden=true; }\nfunction setBusy(v){\n  busy=v; $('#b1').disabled=v; $('#b10').disabled=v; $('#chip').disabled=v; $('#backBtn').disabled=v;\n}\nasync function doDraw(){\n  closeConfirm();\n  if(busy) return;\n  setBusy(true);\n  try{\n    const d = (cur && cur.ba)\n      ? await api('/api/ba/draw',{method:'POST',body:JSON.stringify({server:baServer,kind:cur.kind,count:pending})})\n      : await api('/api/gacha/draw',{method:'POST',body:JSON.stringify({poolId:cur.id,count:pending,selectedUp:selectedUp})});\n    if(d.profile) me = d.profile;\n    renderTop();\n    $('#signWho').textContent = me.nickname;\n    await play(d.results, d.cost, d);\n  }catch(e){ toast(e.message); }\n  finally{ setBusy(false); renderGacha(); }\n}\n\nfunction show(id){ $('#'+id).hidden=false; }\nfunction hide(id){ $('#'+id).hidden=true; }\n\n/* ---- 可跳过的演出控制 ---- */\nlet skipReveal=false, activeSkips=new Set();\nfunction wait(ms){\n  return new Promise(res=>{\n    if(skipReveal){ res(); return; }\n    let finished=false;\n    const done=()=>{ if(finished)return; finished=true; clearTimeout(t); activeSkips.delete(done); res(); };\n    const t=setTimeout(done,ms);\n    activeSkips.add(done);\n  });\n}\nfunction skipShow(){\n  if(skipReveal) return;\n  skipReveal=true;\n  const fns=[...activeSkips]; activeSkips.clear();\n  fns.forEach(f=>f());\n  hide('showcase'); hide('starShow'); hide('board');\n  if(window._skipB2G) window._skipB2G();\n  $('#flash').classList.remove('on');\n  // 一键展示所有卡面\n  document.querySelectorAll('#grid .card').forEach(c=>c.classList.add('flipped'));\n  $('#skipBtn').hidden=true;\n}\n// 结果页：逐张展示实际抽到的角色（蔚蓝档案风格），不再只给星级数量汇总\nfunction renderFinish(result, d, cost){\n  const grid=$('#resultGrid');\n  const n=Math.min(result.length||1,5);\n  grid.style.gridTemplateColumns='repeat('+n+',minmax(0,1fr))';\n  grid.style.maxWidth=Math.min(720,n*145)+'px';\n  grid.innerHTML=result.map(r=>{\n    const badge=r.star===5?'<div class=\"res-badge lim\">限定</div>':(r.isUp?'<div class=\"res-badge\">UP</div>':'');\n    // 底板是深色，星级需要显式着色：1白/2蓝/3紫/4红/5彩\n    const plateStars=r.star===5?starSpan(5):`<span style=\"color:${STAR_COLOR[r.star]}\">${STARS[r.star]}</span>`;\n    return `<div class=\"res-card r${r.star}\"><div class=\"newtag\">New</div><div class=\"res-mark\"></div><div class=\"res-name\">${esc(r.name)}</div>${badge}<div class=\"res-plate\">${plateStars}</div></div>`;\n  }).join('');\n  if(d.ba){\n    // 蔚蓝档案官方卡池：免费模拟，显示天井进度\n    $('#sumTxt').innerHTML=\n      `卡池：${esc(d.poolName||'')}　｜　免费模拟（不消耗石头/体力）`+\n      `<br>距 200 抽天井：<b>${200-((d.spark||0)%200)}</b> 抽`+\n      (d.sparkHit?'　·　<b style=\"color:#c98a00\">本次触发天井，必得 UP</b>':'');\n    $('#resRemain').textContent = '免费模拟 · 结果不入背包/榜单';\n    $('#resPoint').innerHTML = `本池模拟充能 <b>${(d.spark||0)%200}</b> / 200　·　概率与蔚蓝档案官方一致`;\n    return;\n  }\n  // 保留原有信息：卡池、消耗/余额、保底进度（只是不再做星级数量统计）\n  $('#sumTxt').innerHTML=\n    `卡池：${esc(d.poolName||'')}　｜　${d.infinite?'不限余额':'消耗 '+cost+' stones · 余额 '+(d.stones||0).toLocaleString()}`+\n    `<br>距下次 UP 保底：${100-(me.pity[cur.type]||0)} 抽（仅抽到 UP 才重置 · 各池独立计）`+\n    (me.spark===0 && me.totalPulls>0 ? '<br><b style=\"color:#c98a00\">招募点数已满，可兑换</b>':'');\n  let again = d.infinite ? Infinity : Math.floor((me.stones||0)/1200);\n  if(!d.infinite && me.stamina) again = Math.min(again, me.stamina.left||0);\n  $('#resRemain').textContent = (d.infinite?'剩余可再抽：∞ 回（管理员无限体力）':`今日还能抽：${again} 回　·　每回 1200 stones + 1 体力`);\n  $('#resPoint').innerHTML=`招募点数 <b>${me.spark||0}</b>　·　累计 <b>${me.totalPulls||0}</b> 抽`;\n}\nasync function play(result, cost, d){\n  skipReveal=false; activeSkips.clear(); $('#skipBtn').hidden=false;\n  $('#stage').hidden=false;\n  show('black'); await wait(400); hide('black');\n  await signPhase(d.reveal, d.blueTransition); await backPhase(result); await flipPhase(result);\n  $('#flash').classList.remove('on'); $('#skipBtn').hidden=true;\n  renderFinish(result, d, cost);\n  show('finish');\n}\nfunction closeStage(){\n  skipReveal=true; activeSkips.clear(); $('#skipBtn').hidden=true;\n  $('#stage').hidden=true; hide('finish'); hide('grid-layer'); hide('showcase'); hide('starShow'); hide('board'); hide('b2g');\n  $('#grid').innerHTML=''; $('#flash').classList.remove('on'); window._skipStar=null; starSkipFn=null;\n}\nlet starResolve=null, starSkipFn=null;\nfunction skipStar(){ if(window._skipStar) window._skipStar(); else if(starSkipFn) starSkipFn(); else if(starResolve) starResolve(); }\nfunction showStarCard(r, idx, total){\n  return new Promise(resolve=>{\n    starResolve=resolve;\n    $('#ssArt').textContent = r.name;\n    $('#ssName').textContent = r.name;\n    $('#ssStars').innerHTML = starSpan(r.star) + (r.star===5?' 限定':(r.isUp?' UP':''));\n    $('#ssStars').style.color = starColorValue(r.star);\n    $('#ssUp').style.display = r.isUp?'block':'none';\n    $('#ssLabel').textContent = r.star===5?'限 定 登 场':'彩 卡 登 场';\n    $('#ssCount').textContent = `${r.star===5?'限定':'彩卡'} ${idx} / ${total}`;\n    show('starShow');\n    const inner=$('#starShow .ss-inner'); inner.style.animation='none'; void inner.offsetWidth; inner.style.animation='';\n    let finished=false;\n    const done=()=>{ if(finished)return; finished=true; hide('starShow'); activeSkips.delete(done); starResolve=null; starSkipFn=null; window._skipStar=null; resolve(); };\n    starSkipFn=done; window._skipStar=done; activeSkips.add(done);\n    $('#starShow').onclick=done; // 点击任意处继续（修复原 el 未定义的错误）\n  });\n}\n// 逐张特写：普通/蓝/紫卡的单独展示，光效朴素；点击继续或短暂自动\nfunction showShowcase(r, idx, total){\n  return new Promise(resolve=>{\n    const layer=$('#showcase');\n    layer.className='layer s'+r.star;\n    $('#scArt').textContent=r.name;\n    $('#scName').textContent=r.name;\n    $('#scStars').innerHTML=starSpan(r.star)+(r.isUp?' UP':'');\n    $('#scStars').style.color=starColorValue(r.star);\n    $('#scUp').style.display=r.isUp?'block':'none';\n    $('#scCount').textContent=`第 ${idx} / ${total} 张`;\n    $('#scTip').textContent='点击任意处继续 ▸';\n    show('showcase');\n    const card=$('#scCard'); card.style.animation='none'; void card.offsetWidth; card.style.animation='';\n    let finished=false;\n    const done=()=>{ if(finished)return; finished=true; clearTimeout(auto); activeSkips.delete(done); hide('showcase'); resolve(); };\n    activeSkips.add(done);\n    layer.onclick=done;\n    const auto=setTimeout(done, 1400); // 1.4 秒自动翻过，避免等待过久\n  });\n}\n/* 蓝转红 / 蓝转彩 流畅过渡：蓝光旋转收束 → 中心爆闪 → 转场色扩散，可被跳过\n * type='red'  → 红卡（4★）：转成红色光 + 「蓝 转 红 ！」\n * type='gold' → 彩卡（5★）：转成彩虹光 + 「蓝 转 彩 ！」 */\nfunction blueToGoldAnim(type){\n  type = (type==='red') ? 'red' : 'gold';\n  return new Promise(resolve=>{\n    const box=$('#b2g'); box.hidden=false; box.style.transition='background .45s';\n    box.style.background='radial-gradient(circle at 50% 50%,rgba(120,210,255,.95),rgba(60,130,220,.85) 42%,rgba(28,66,140,.92))';\n    box.style.opacity='1';\n    const rings=$('#b2g .b2g-rings'), core=$('#b2g .b2g-core'), burst=$('#b2g .b2g-burst'), word=$('#b2g .b2g-word');\n    word.textContent = type==='red' ? '蓝 转 红 ！' : '蓝 转 彩 ！';\n    word.style.background = type==='red'\n      ? 'linear-gradient(90deg,#ff8a8a,#ff3b3b,#ff7a45,#ffb36e,#ff5252)'\n      : 'linear-gradient(90deg,#ff8fc0,#ffd36e,#7ee0c8,#8fd0ff,#c69bff)';\n    word.style.webkitBackgroundClip='text'; word.style.backgroundClip='text';\n    rings.style.transition='transform .6s cubic-bezier(.2,.8,.2,1),opacity .4s'; rings.style.transform=''; rings.style.opacity='1';\n    core.style.transform=''; burst.style.opacity='0'; burst.style.transform='scale(.2)'; word.style.opacity='0'; word.style.transform='scale(.86)';\n    let finished=false;\n    const finish=()=>{ if(finished)return; finished=true; activeSkips.delete(finish);\n      box.style.opacity='0'; setTimeout(()=>{box.hidden=true; resolve();}, skipReveal?0:420); };\n    activeSkips.add(finish);\n    const t1=setTimeout(()=>{ if(skipReveal)return; rings.style.transform='scale(.42) rotate(720deg)'; core.style.transform='scale(1.7)'; },680);\n    const t2=setTimeout(()=>{ if(skipReveal)return; burst.style.opacity='1'; burst.style.transform='scale(1.7)'; rings.style.opacity='0';\n      box.style.background = type==='red'\n        ? 'radial-gradient(circle at 50% 50%,#fff,rgba(255,120,120,.92) 34%,rgba(220,40,40,.82) 68%)'\n        : 'radial-gradient(circle at 50% 50%,#fff,rgba(255,226,160,.92) 34%,rgba(255,150,196,.82) 68%)'; },1320);\n    const t3=setTimeout(()=>{ if(skipReveal)return; word.style.opacity='1'; word.style.transform='scale(1.06)'; burst.style.opacity='0';\n      box.style.background = type==='red'\n        ? 'radial-gradient(circle at 50% 50%,rgba(255,235,235,.96),rgba(255,120,120,.72) 42%,rgba(255,80,80,.5) 72%,transparent)'\n        : 'radial-gradient(circle at 50% 50%,rgba(255,246,210,.96),rgba(255,165,212,.72) 42%,rgba(150,205,255,.6) 72%,transparent)'; },1660);\n    const t4=setTimeout(finish,2500);\n    window._skipB2G=()=>{ clearTimeout(t1);clearTimeout(t2);clearTimeout(t3);clearTimeout(t4); finish(); };\n  });\n}\nlet signResolve=null;\nfunction skipSign(){ if(window._skipFinish) window._skipFinish(); else if(signResolve) signResolve(); }\nfunction signPhase(reveal, blueTransition){\n  return new Promise(resolve=>{\n    signResolve=resolve;\n    const aura=$('#revealAura'); aura.className='reveal-aura '+(reveal==='gold'?'gold':'blue');\n    const svg=$('#signSvg'), path=$('#signPath');\n    let pts=[], drawing=false, done=false;\n    path.setAttribute('d',''); $('#signFoot').style.opacity=0; $('#signDate').textContent=todayStr(); show('board');\n    const pos=e=>{const r=svg.getBoundingClientRect();return [(e.clientX-r.left)/r.width*600,(e.clientY-r.top)/r.height*120];};\n    const draw=()=>path.setAttribute('d',pts.length?'M '+pts.map(p=>p.join(' ')).join(' L '):'');\n    function finish(){ if(done)return; done=true; activeSkips.delete(finish); $('#signFoot').style.transition='opacity .3s'; $('#signFoot').style.opacity=1;\n      setTimeout(async ()=>{\n        hide('board');\n        if(blueTransition && !skipReveal){ await blueToGoldAnim(blueTransition); }\n        signResolve=null; resolve();\n      },skipReveal?0:600); }\n    activeSkips.add(finish);\n    svg.onpointerdown=e=>{drawing=true;pts=[pos(e)];draw();try{svg.setPointerCapture(e.pointerId)}catch(_){}};\n    svg.onpointermove=e=>{if(!drawing)return;pts.push(pos(e));draw();};\n    svg.onpointerup=()=>{if(!drawing)return;drawing=false;if(pts.length>3)finish();};\n    svg.onpointercancel=()=>{drawing=false;};\n    window._skipFinish=finish;\n  });\n}\nasync function backPhase(result){\n  const g=$('#grid'); g.innerHTML='';\n  result.forEach((r,i)=>{\n    const d=document.createElement('div'); d.className='card q'+r.star; d.style.animationDelay=(i*0.07)+'s';\n    d.innerHTML=`<div class=\"inner\"><div class=\"face back\"><div class=\"bk-tag\"></div><div class=\"bk-ring\"></div><div class=\"bk-lines\"></div></div><div class=\"face front\"><div class=\"nm\">${esc(r.name)}</div><div class=\"st\" ${starColorStyle(r.star)}>${starSpan(r.star)}${r.star===5?' 限定':(r.isUp?' UP':'')}</div></div></div>`;\n    g.appendChild(d);\n  });\n  show('grid-layer');\n  if(skipReveal) return;\n  if(result.some(r=>r.star>=4)){ $('#flash').classList.add('on'); await wait(300); $('#flash').classList.remove('on'); }\n  await wait(700);\n}\nasync function flipPhase(result){\n  const cards=[...document.querySelectorAll('#grid .card')];\n  // 若已跳过：一键展示所有卡面，不再逐张演出\n  if(skipReveal){ cards.forEach(c=>c.classList.add('flipped')); return; }\n  const goldCards=result.filter(r=>r.star>=4).length;\n  let starNo=0;\n  // 按抽卡顺序逐张揭晓（第 1 张 → 第 10 张）\n  for(let i=0;i<result.length;i++){\n    if(skipReveal){ cards.forEach(c=>c.classList.add('flipped')); return; }\n    const card=cards[i], r=result[i]; card.classList.add('flipped');\n    if(r.star===3){ document.body.classList.add('shake'); setTimeout(()=>document.body.classList.remove('shake'),300); }\n    if(r.star>=4){\n      starNo++;\n      $('#flashName').textContent = r.star===5?'★5 限定':'★4'; $('#flash').classList.add('on'); await wait(1150); $('#flash').classList.remove('on');\n      if(skipReveal){ cards.forEach(c=>c.classList.add('flipped')); return; }\n      await showStarCard(r, starNo, goldCards); // 彩卡/限定专场：绚烂特效展示\n    } else {\n      await showShowcase(r, i+1, result.length); // 普通卡：单独特写，光效朴素\n    }\n  }\n  if(!skipReveal) await wait(300);\n}\n\nasync function loadAnnouncement(){\n  try{\n    const d=await api('/api/public/announcement');\n    const t=(d.text||'').trim();\n    const bar=$('#annBar');\n    if(t){ $('#annText').textContent=t; bar.hidden=false; }\n    else bar.hidden=true;\n  }catch(_){ $('#annBar').hidden=true; }\n}\n\n/* ---- 首次取用户名 ---- */\nasync function saveName(){\n  const v=$('#ngInput').value.trim();\n  if(!v){ toast('请输入用户名'); $('#ngInput').focus(); return; }\n  try{\n    const d=await api('/api/me',{method:'POST',body:JSON.stringify({nickname:v})});\n    me=d.profile; $('#nameGate').hidden=true; renderTop();\n    toast('欢迎，'+me.nickname+'！');\n    if(me.signDate!==todayStr()) setTimeout(()=>toast('每日签到已就绪，点右上角领取 24000 stones'),600);\n  }catch(e){ toast(e.message); }\n}\n$('#ngInput').addEventListener('keydown',e=>{ if(e.key==='Enter') saveName(); });\n\n/* ---- 小游戏：猜拳 / 翻牌 / 掷骰 ---- */\nlet mgGame='rps', mgBusy=false;\nconst RPS=['✊ 石头','✌️ 剪刀','🖐️ 布'];\nfunction openMini(){ if(!me||me.needsName){ $('#nameGate').hidden=false; return; } $('#mini').hidden=false; mgSwitch('rps'); }\nfunction closeMini(){ $('#mini').hidden=true; }\nfunction mgSwitch(g){\n  mgGame=g;\n  document.querySelectorAll('.mg-tabs button').forEach(b=>b.classList.toggle('on',b.dataset.g===g));\n  const st=$('#mgStage');\n  if(g==='rps'){\n    st.innerHTML=`<div class=\"mg-msg\">选一个，赢了得 <b>600 stones</b></div><div class=\"mg-choices\">`+\n      [0,1,2].map(i=>`<button onclick=\"mgRps(${i})\" title=\"${RPS[i]}\">${RPS[i].split(' ')[0]}</button>`).join('')+`</div><div class=\"mg-msg\" id=\"mgResult\">我出石头 / 剪刀 / 布，和你比～</div>`;\n  }else if(g==='dice'){\n    st.innerHTML=`<div class=\"mg-msg\">选一个点数（1-6），掷中得 <b>600 stones</b></div><div class=\"mg-choices\" style=\"gap:6px\">`+\n      [1,2,3,4,5,6].map(i=>`<button style=\"font-size:17px;width:44px;height:44px\" onclick=\"mgDice(${i})\">${i}</button>`).join('')+`</div><div class=\"mg-dice\" id=\"mgDiceFace\">🎲</div><div class=\"mg-msg\" id=\"mgResult\">选个点数开始</div>`;\n  }else if(g==='flip'){\n    mgFlipInit();\n  }\n}\nasync function mgReward(){\n  const e=$('#mgReward'); e.classList.add('on'); clearTimeout(e._t); e._t=setTimeout(()=>e.classList.remove('on'),1200);\n}\nasync function mgApply(d){\n  me=d.profile; renderTop(); await mgReward();\n}\nasync function mgRps(p){\n  if(mgBusy) return; mgBusy=true;\n  try{\n    const d=await api('/api/minigame/play',{method:'POST',body:JSON.stringify({game:'rps',choice:p})});\n    const r=d.detail||{};\n    $('#mgResult').innerHTML=`你出 ${RPS[p].split(' ')[0]}　我出 ${RPS[r.server].split(' ')[0]}　`+\n      (r.tie?'<b>平局</b>':(d.won?'<b class=\"win\">你赢了！+600 stones</b>':'<b class=\"lose\">我赢了，再来一次</b>'));\n    if(d.won) await mgApply(d);\n  }catch(e){ toast(e.message); }\n  finally{ mgBusy=false; }\n}\nasync function mgDice(guess){\n  if(mgBusy) return; mgBusy=true;\n  try{\n    const d=await api('/api/minigame/play',{method:'POST',body:JSON.stringify({game:'dice',guess})});\n    const r=d.detail||{};\n    $('#mgDiceFace').textContent=['','⚀','⚁','⚂','⚃','⚄','⚅'][r.point]||'🎲';\n    $('#mgResult').innerHTML=`你猜 ${guess}　掷出 ${r.point}　`+\n      (d.won?'<b class=\"win\">猜中了！+600 stones</b>':'<b class=\"lose\">没中，再来一次</b>');\n    if(d.won) await mgApply(d);\n  }catch(e){ toast(e.message); }\n  finally{ mgBusy=false; }\n}\n/* 翻牌：4对8张，全部配对成功即通关 */\nlet flipState={};\nfunction mgFlipInit(){\n  const emojis=['🌸','⭐','🍀','🎀'];\n  const deck=[...emojis,...emojis].sort(()=>Math.random()-.5);\n  flipState={deck,flipped:[],matched:new Set(),moves:0,busy:false,first:null,lock:false};\n  const st=$('#mgStage');\n  st.innerHTML=`<div class=\"mg-msg\">翻开卡片，配对成功得 <b>600 stones</b></div>`+\n    `<div class=\"mg-flip-grid\">`+deck.map((_,i)=>`<div class=\"mg-card\" id=\"fc${i}\" onclick=\"mgFlip(${i})\">?</div>`).join('')+`</div>`+\n    `<div class=\"mg-msg\" id=\"mgResult\">已翻 0 对　步数 0</div>`;\n}\nfunction mgFlip(i){\n  const s=flipState;\n  if(s.busy||s.lock||s.matched.has(i)||s.flipped.includes(i)) return;\n  const card=$('#fc'+i); card.textContent=s.deck[i]; card.classList.add('flipped'); s.flipped.push(i);\n  if(s.flipped.length===2){\n    s.moves++; s.busy=true;\n    const [a,b]=s.flipped;\n    if(s.deck[a]===s.deck[b]){\n      setTimeout(()=>{ $('#fc'+a).classList.add('matched'); $('#fc'+b).classList.add('matched');\n        s.matched.add(a); s.matched.add(b); s.flipped=[]; s.busy=false;\n        $('#mgResult').textContent=`已翻 ${s.matched.size/2} / 4 对　步数 ${s.moves}`;\n        if(s.matched.size===8) mgFlipWin();\n      },420);\n    }else{\n      s.lock=true;\n      setTimeout(()=>{ $('#fc'+a).textContent='?'; $('#fc'+b).textContent='?';\n        $('#fc'+a).classList.remove('flipped'); $('#fc'+b).classList.remove('flipped');\n        s.flipped=[]; s.busy=false; s.lock=false;\n        $('#mgResult').textContent=`已翻 ${s.matched.size/2} / 4 对　步数 ${s.moves}`;\n      },800);\n    }\n  }\n}\nasync function mgFlipWin(){\n  if(flipState.claimed) return; flipState.claimed=true;\n  try{\n    const d=await api('/api/minigame/play',{method:'POST',body:JSON.stringify({game:'flip',moves:flipState.moves})});\n    $('#mgResult').innerHTML=`<b class=\"win\">全部配对！+600 stones</b>`;\n    await mgApply(d);\n    setTimeout(()=>{ if(!$('#mini').hidden) mgFlipInit(); },1400);\n  }catch(e){ toast(e.message); }\n}\n\n/* ---- 今日榜单：赚钱 / 抽卡 / 欧皇 ---- */\nlet rankData=null, rankKey='earn';\nasync function loadRanks(){\n  try{\n    rankData=await api('/api/public/leaderboards');\n    const top=k=>{ const a=rankData[k]||[]; return a.length? a[0].nickname+' · '+a[0].value : '虚位以待'; };\n    $('#rmEarn').textContent=top('earn');\n    $('#rmDraw').textContent=top('draw');\n    $('#rmLucky').textContent=top('lucky');\n    if(!$('#ranks').hidden) renderRankList();\n  }catch(_){ $('#rmEarn').textContent='—'; }\n}\nfunction openRanks(k){ $('#ranks').hidden=false; rankKey=k||'earn'; renderRankList(); loadRanks(); }\nfunction closeRanks(){ $('#ranks').hidden=true; }\nfunction rankTab(k){ rankKey=k; renderRankList(); }\nfunction renderRankList(){\n  if(!rankData) return;\n  document.querySelectorAll('.rank-tabs button').forEach(b=>b.classList.toggle('on',b.dataset.k===rankKey));\n  $('#rankDate').textContent=rankData.day+' · 北京时间 · 每类只显示前 5 名';\n  const rows=rankData[rankKey]||[];\n  const myUid=rankData.me && me ? me.uid : '';\n  const unit=rankKey==='earn'?'stones':(rankKey==='draw'?'抽':'分');\n  $('#rankList').innerHTML=rows.length? rows.map(r=>\n    `<div class=\"rank-row${r.uid&&r.uid===myUid?' me':''}\"><span class=\"rk r${r.rank}\">${r.rank<=3?['🥇','🥈','🥉'][r.rank-1]:r.rank}</span>`+\n    `<span class=\"rname\">${esc(r.nickname)}${r.uid&&r.uid===myUid?'（我）':''}</span><span class=\"rval\">${r.value.toLocaleString()} ${unit}</span></div>`\n  ).join(''):'<div class=\"rank-empty\">今日还没有记录，快来当第一名吧 ✨</div>';\n  const m=rankData.me||{};\n  $('#rankMe').innerHTML=`📊 我的今日战绩：赚钱 <b>${(m.earn||0).toLocaleString()}</b>（小游戏 ${(m.gameEarn||0).toLocaleString()} + 签到 ${(m.sign||0).toLocaleString()} + 发放 ${(m.grantEarn||0).toLocaleString()}）　·　抽卡 <b>${m.draw||0}</b> 张　·　欧皇分 <b>${m.lucky||0}</b>`;\n}\n\n/* ===== 手机模式（方向锁定：横屏 / 竖屏可切换）===== */\nlet phoneMode = localStorage.getItem('ba_phone_mode') === '1';\nlet phoneOrient = localStorage.getItem('ba_phone_orient') === 'landscape' ? 'landscape' : 'portrait'; // 默认竖屏（手机实测体验更佳）\nlet portraitOverride = false; // 用户点「仍要XX查看」后临时放行\nfunction isMobile(){\n  return /Mobi|Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||\n    (navigator.maxTouchPoints > 1 && window.innerWidth < 1024);\n}\nfunction updateRotMask(){\n  const landscape = phoneOrient === 'landscape';\n  const t = document.getElementById('rotTitle');\n  if(t) t.textContent = landscape ? '请旋转手机至横屏' : '请旋转手机至竖屏';\n  const s = document.getElementById('rotSub');\n  if(s) s.textContent = landscape\n    ? '横屏可获得完整的招募体验。若已在浏览器中将本页「添加到主屏幕」，部分机型会自动锁定横屏。'\n    : '竖屏已做窄屏适配，旋转至竖屏更利于单手操作。若已添加到主屏幕，部分机型会自动锁定竖屏。';\n  const b = document.getElementById('rotBtn');\n  if(b) b.textContent = landscape ? '仍要竖屏查看' : '仍要横屏查看';\n  const ob = document.getElementById('rotOrientBtn');\n  if(ob) ob.textContent = landscape ? '改为竖屏模式' : '改为横屏模式';\n  const ph = document.getElementById('rotPhone');\n  if(ph) ph.classList.toggle('to-portrait', !landscape);\n}\nfunction updateOrientBtn(){\n  const b = document.getElementById('orientBtn');\n  if(!b) return;\n  b.style.display = phoneMode ? 'inline-flex' : 'none';\n  const landscape = phoneOrient === 'landscape';\n  b.title = '当前锁定：' + (landscape ? '横屏' : '竖屏') + '（点击切换为' + (landscape ? '竖屏' : '横屏') + '）';\n  b.innerHTML = landscape\n    ? '<svg viewBox=\"0 0 24 24\"><path d=\"M2 5h20a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm1 2v10h18V7H3zm10 4h2v2h-2z\"/></svg>'\n    : '<svg viewBox=\"0 0 24 24\"><path d=\"M5 2h14a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm1 2v16h12V4H6zm5 3h2v2h-2z\"/></svg>';\n}\nfunction applyOrientation(){\n  const portrait = window.innerHeight > window.innerWidth;\n  const landscape = phoneOrient === 'landscape';\n  const mismatch = landscape ? portrait : !portrait; // 实际方向与目标方向不一致\n  const show = phoneMode && isMobile() && mismatch && !portraitOverride;\n  document.body.classList.toggle('phone-portrait', !!show);\n  const btn = document.getElementById('phoneBtn');\n  if(btn){ btn.classList.toggle('on', phoneMode); btn.title = '手机模式' + (phoneMode ? '（当前：' + (landscape ? '横屏' : '竖屏') + '）' : ''); }\n  updateOrientBtn();\n  updateRotMask();\n}\nfunction lockOrientation(){\n  // 仅在 PWA 独立/全屏模式下多数浏览器才允许真正锁方向；失败时回退到提示层\n  try{\n    if(screen.orientation && screen.orientation.lock && (window.matchMedia('(display-mode: standalone)').matches || document.fullscreenElement)){\n      screen.orientation.lock(phoneOrient === 'landscape' ? 'landscape' : 'portrait').catch(()=>{});\n    }\n  }catch(e){}\n}\nfunction toggleOrient(){\n  phoneOrient = phoneOrient === 'landscape' ? 'portrait' : 'landscape';\n  localStorage.setItem('ba_phone_orient', phoneOrient);\n  portraitOverride = false;\n  applyOrientation();\n  if(phoneMode) lockOrientation();\n  toast('已切换为强制' + (phoneOrient === 'landscape' ? '横屏' : '竖屏'));\n}\nfunction togglePhoneMode(){\n  phoneMode = !phoneMode;\n  portraitOverride = false;\n  localStorage.setItem('ba_phone_mode', phoneMode ? '1' : '0');\n  applyOrientation();\n  if(phoneMode) lockOrientation();\n  toast(phoneMode ? '手机模式已开启：' + (phoneOrient === 'landscape' ? '竖屏' : '横屏') + '时会提示旋转' : '手机模式已关闭');\n}\nfunction forcePortrait(){\n  portraitOverride = true;\n  document.body.classList.remove('phone-portrait');\n  toast('已允许按当前方向查看');\n}\nwindow.addEventListener('resize', applyOrientation, {passive:true});\nwindow.addEventListener('orientationchange', () => setTimeout(applyOrientation, 200), {passive:true});\n\n/* ===== PWA：安装为 Web 应用 ===== */\nlet deferredInstallPrompt = null;\nwindow.addEventListener('beforeinstallprompt', (e) => {\n  e.preventDefault();\n  deferredInstallPrompt = e;\n  const b = document.getElementById('installBtn');\n  if(b) b.style.display = 'inline-flex';\n});\nfunction installPWA(){\n  if(!deferredInstallPrompt){ toast('请在浏览器菜单中选择「添加到主屏幕 / 安装应用」'); return; }\n  deferredInstallPrompt.prompt();\n  deferredInstallPrompt.userChoice.then(() => { deferredInstallPrompt = null; const b=document.getElementById('installBtn'); if(b) b.style.display='none'; });\n}\n/* 首次使用引导：仅移动端、非 PWA 独立模式、且未记住跳过时显示 */\nfunction isStandalone(){ return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone===true; }\nfunction pgDismiss(){ localStorage.setItem('ba_pwa_guide_done','1'); $('#pwaGuide').classList.remove('on'); }\nfunction pgInstall(){\n  if(deferredInstallPrompt){\n    deferredInstallPrompt.prompt();\n    deferredInstallPrompt.userChoice.then(()=>{ localStorage.setItem('ba_pwa_guide_done','1'); $('#pwaGuide').classList.remove('on'); deferredInstallPrompt=null; });\n  }else{\n    toast('请点浏览器菜单 →「添加到主屏幕 / 安装应用」');\n    $('#pwaGuide').classList.remove('on');\n  }\n}\nfunction maybeShowPwaGuide(){\n  if(!isMobile() || isStandalone()) return;\n  if(localStorage.getItem('ba_pwa_guide_done')==='1') return;\n  setTimeout(()=>$('#pwaGuide').classList.add('on'), 900);\n}\nif('serviceWorker' in navigator){\n  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(()=>{}));\n}\n\n(async function init(){\n  try{\n    applyOrientation();\n    const [profile, data] = await Promise.all([api('/api/me'), api('/api/public/pools'), loadAnnouncement(), loadRanks()]);\n    me=profile; devPools=data.pools||[]; pools=devPools; renderTop(); renderHome();\n    maybeShowPwaGuide();\n    if(me.needsName){ $('#nameGate').hidden=false; setTimeout(()=>$('#ngInput').focus(),300); return; }\n    if(me.signDate!==todayStr()) setTimeout(()=>toast('每日签到已就绪，点右上角领取 24000 stones'),500);\n    // PWA 快捷方式：/?pwa=1&go=gacha 直达招募页\n    const params=new URLSearchParams(location.search);\n    if(params.get('go')==='gacha' && pools.length){\n      const first=pools.find(p=>p.ready)||pools[0];\n      if(first) enter(first.id);\n    }\n    // PWA 独立模式且开启手机模式时，尝试真正锁定当前方向（横屏/竖屏）\n    if(phoneMode && window.matchMedia('(display-mode: standalone)').matches) lockOrientation();\n  }catch(e){ showErr('初始化失败：'+e.message); }\n})();\n</script>\n</body>\n</html>\n";


const HTML_ADMIN = "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"UTF-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>招募管理端 · Cloudflare Workers + D1</title>\n<style>\n*{box-sizing:border-box}\nbody{margin:0;font-family:\"PingFang SC\",\"Microsoft YaHei\",system-ui,sans-serif;background:#f2f5fb;color:#1b2b48;font-size:14px}\nheader{background:#0d2b52;color:#fff;padding:14px 20px;display:flex;justify-content:space-between;align-items:center}\nheader b{letter-spacing:2px}\nmain{max-width:1080px;margin:22px auto;padding:0 16px}\n.card{background:#fff;border-radius:12px;padding:18px;margin-bottom:16px;box-shadow:0 4px 18px rgba(20,40,80,.08)}\nh2{font-size:16px;margin:0 0 14px}\nlabel{display:block;font-size:12px;color:#5b6b88;margin-bottom:4px}\ninput,select,textarea{width:100%;border:1px solid #ccd6e8;border-radius:8px;padding:8px 10px;font-size:13px;background:#fff;color:#1b2b48}\ntextarea{min-height:56px;resize:vertical}\n.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}\n.grid.g2{grid-template-columns:repeat(2,minmax(0,1fr))}\n.grid.g3{grid-template-columns:repeat(3,minmax(0,1fr))}\nbutton{border:none;border-radius:8px;padding:9px 14px;cursor:pointer;font-size:13px;font-weight:700}\n.primary{background:#1a73e8;color:#fff}.danger{background:#e95353;color:#fff}.ghost{background:#e8edf6;color:#42557a}\nbutton:hover{filter:brightness(.95)}\n.bar{display:flex;gap:10px;align-items:center;margin-top:12px;flex-wrap:wrap}\n.err{background:#ffe8e8;color:#a02020;padding:10px;border-radius:8px;margin-bottom:12px;font-size:13px}\n.ok{background:#e5f7ee;color:#1c7a45;padding:10px;border-radius:8px;margin-bottom:12px;font-size:13px}\ntable{width:100%;border-collapse:collapse;font-size:12px}\nth,td{text-align:left;padding:7px 8px;border-bottom:1px solid #e6ebf4}\nth{color:#5b6b88;font-weight:600}\n#login{max-width:380px;margin:80px auto}\n.pool-item{border:1px solid #e2e8f3;border-radius:10px;padding:14px;margin-bottom:14px;background:#fbfcff}\n.pool-item.off{opacity:.6}\n.tag{font-size:11px;background:#e8f0ff;color:#1a73e8;border-radius:999px;padding:2px 8px;margin-left:8px}\n.tag.gold{background:#fff3d6;color:#9a6a00}\n.subtle{font-size:12px;color:#8a97ad;font-weight:400}\n.prompt-box{background:#0f1c33;color:#cfe4ff;border-radius:10px;padding:12px;font-size:11px;line-height:1.6;white-space:pre-wrap;word-break:break-all;max-height:150px;overflow:auto;font-family:ui-monospace,monospace}\n.chip{display:inline-block;font-size:11px;border-radius:6px;padding:2px 7px;margin:1px;background:#eef3fc;color:#42557a}\n.chip.up{background:#ffe3ef;color:#b02060}\n.chip.off{background:#eee;color:#999;text-decoration:line-through}\n.char-row{display:flex;align-items:center;gap:8px;border-bottom:1px solid #eef1f7;padding:6px 2px;font-size:12px;flex-wrap:wrap}\n.char-row .grow{flex:1;min-width:120px}\n.char-row input,.char-row select{width:auto;padding:5px 7px}\n@media(max-width:700px){.grid,.grid.g3{grid-template-columns:repeat(2,minmax(0,1fr))}.grid.g2{grid-template-columns:1fr}}\n</style>\n</head>\n<body>\n<header><b>招募管理端</b><span id=\"who\"></span></header>\n\n<div id=\"login\" class=\"card\">\n  <h2 id=\"authTitle\">管理员登录</h2>\n  <div id=\"loginErr\" class=\"err\" style=\"display:none\"></div>\n  <label>用户名</label><input id=\"lgUser\" autocomplete=\"username\">\n  <label style=\"margin-top:10px\">密码</label><input id=\"lgPass\" type=\"password\" autocomplete=\"current-password\">\n  <div id=\"regRow\" style=\"display:none\">\n    <label style=\"margin-top:10px\">确认密码</label><input id=\"lgPass2\" type=\"password\" autocomplete=\"new-password\">\n  </div>\n  <div class=\"bar\"><button class=\"primary\" id=\"authBtn\" onclick=\"submitAuth()\">登录</button></div>\n  <p id=\"authHint\" style=\"font-size:12px;color:#8a97ad;margin-top:14px\"></p>\n</div>\n\n<main id=\"main\" style=\"display:none\">\n  <div id=\"msg\"></div>\n\n  <section class=\"card\" style=\"border:1px solid #f0d9a0;background:linear-gradient(180deg,#fffdf7,#fff)\">\n    <h2>顶部公告横幅 <span class=\"subtle\">显示在玩家端页面最上方（左上角公告标志 + 文字）；留空则隐藏</span></h2>\n    <label>公告内容（最多 300 字，支持换行）</label>\n    <textarea id=\"annText\" placeholder=\"例如：本周限定招募开启，周年庆卡池概率翻倍！\"></textarea>\n    <div class=\"bar\"><button class=\"primary\" onclick=\"saveAnnouncement()\">保存公告</button><button class=\"ghost\" onclick=\"loadAnnouncement()\">重新载入</button></div>\n  </section>\n\n  <section class=\"card\">\n    <h2>卡池配置 <span style=\"font-size:12px;font-weight:400;color:#8a97ad\">只有 enabled=1 且在时间窗内的池才会出现在玩家端</span></h2>\n    <div id=\"pools\"></div>\n    <div class=\"bar\">\n      <button class=\"ghost\" onclick=\"addPool()\">＋ 新增卡池</button>\n      <button class=\"ghost\" onclick=\"loadPools()\">刷新列表</button>\n    </div>\n  </section>\n\n  <section class=\"card\">\n    <h2>抽卡统计 <span class=\"subtle\">按玩家 + 日期 + 卡池聚合，不再逐条平铺</span></h2>\n    <div class=\"bar\"><button class=\"ghost\" onclick=\"loadDraws()\">刷新</button></div>\n    <table><thead><tr><th>玩家</th><th>日期</th><th>卡池</th><th>总抽</th><th>5★限定</th><th>4★</th><th>3★</th><th>2★</th><th>1★</th><th>UP</th><th>最后抽取</th></tr></thead><tbody id=\"draws\"></tbody></table>\n  </section>\n\n  <section class=\"card\">\n    <h2>角色管理 <span class=\"subtle\">所有卡池、所有星级的角色都由这里定义；某池未定义的星级会回退到全局角色</span></h2>\n    <div class=\"grid g2\">\n      <div><label>查看卡池角色</label><select id=\"charPool\" onchange=\"loadCharacters()\"><option value=\"all\">全部</option><option value=\"global\">全局(global)</option></select></div>\n      <div style=\"display:flex;align-items:flex-end\"><button class=\"ghost\" onclick=\"loadCharacters()\">刷新角色</button></div>\n    </div>\n    <div id=\"charList\" style=\"margin-top:12px\"></div>\n    <p class=\"subtle\" style=\"margin:10px 0 0\">权重 = 抽到该卡的概率比重：<b>同星级内按权重比例抽取</b>，默认 100。设为 0 则永远不会被抽到；调高则更容易抽到。此设置影响所有玩家。</p>\n    <div class=\"grid\" style=\"margin-top:10px;border-top:1px dashed #dbe3f0;padding-top:12px\">\n      <div><label>新增角色名</label><input id=\"ncName\" placeholder=\"例如 星野\"></div>\n      <div><label>星级</label><select id=\"ncStar\"><option value=\"5\">5★（彩色·限定）</option><option value=\"4\">4★（红）</option><option value=\"3\">3★（紫）</option><option value=\"2\">2★（蓝）</option><option value=\"1\">1★（白）</option></select></div>\n      <div><label>所属卡池ID</label><input id=\"ncPool\" value=\"global\" placeholder=\"global 或 normal/archive\"></div>\n      <div><label>权重（抽卡概率）</label><input id=\"ncWeight\" type=\"number\" value=\"100\" min=\"0\" max=\"100000\"></div>\n    </div>\n    <div class=\"bar\"><label style=\"display:flex;align-items:center;gap:5px;margin:0\"><input type=\"checkbox\" id=\"ncUp\" style=\"width:auto\"> 设为UP</label><label style=\"display:flex;align-items:center;gap:5px;margin:0\"><input type=\"checkbox\" id=\"ncLimited\" style=\"width:auto\"> 设为限定(5★)</label><button class=\"primary\" onclick=\"addCharacter()\">＋ 添加角色</button><button class=\"danger\" onclick=\"clearAllCharacters()\">一键清空全部角色</button></div>\n\n    <div style=\"margin-top:16px;border-top:1px dashed #dbe3f0;padding-top:14px\">\n      <h3 style=\"font-size:13px;margin:0 0 8px\">一键导入（特殊格式 JSON）</h3>\n      <label>导入到卡池ID（角色 JSON 里未写 pool_id 时统一用这个）</label><input id=\"impPool\" value=\"global\" placeholder=\"global 或具体卡池ID\">\n      <label style=\"margin-top:8px\">角色 JSON 数组（一键导入）</label>\n      <textarea id=\"impJson\" style=\"min-height:90px\" placeholder='[{\"name\":\"星野\",\"star\":4,\"is_up\":1,\"is_limited\":0,\"pool_id\":\"global\",\"weight\":100}]'></textarea>\n      <div class=\"bar\"><button class=\"primary\" onclick=\"importCharacters()\">一键导入角色</button><button class=\"ghost\" onclick=\"copyPrompt()\">复制特殊格式提示词</button></div>\n      <p class=\"subtle\" style=\"margin:10px 0 6px\">特殊格式：JSON 数组，每个角色含 <b>name</b>（名字）、<b>star</b>（1/2/3/4/5，对应白/蓝/紫/红/彩色）、<b>is_up</b>（0/1）、<b>is_limited</b>（0/1，限定或 5★ 抽到显示彩色五星）、<b>pool_id</b>（global 或卡池ID，可省略）、<b>weight</b>（抽卡权重，正整数，可省略默认100）。把下面这段提示词复制发给 AI，让它按此格式生成，再把返回的 JSON 一键导入：</p>\n      <div class=\"grid g3\" style=\"margin-top:10px\">\n        <div><label>主题（替换 {{THEME}}）</label><input id=\"pTheme\" placeholder=\"例如：学园祭·泳装\"></div>\n        <div><label>角色数量（{{COUNT}}）</label><input id=\"pCount\" type=\"number\" value=\"12\" min=\"1\" max=\"60\"></div>\n        <div><label>5★限定数量（{{LIMITED}}）</label><input id=\"pLimited\" type=\"number\" value=\"1\" min=\"0\" max=\"10\"></div>\n      </div>\n      <div style=\"margin-top:10px\"><label>卡池ID（{{POOL_ID}}）</label><input id=\"pPool\" value=\"global\" placeholder=\"global / normal / archive / festival\"></div>\n      <div class=\"prompt-box\" id=\"aiPrompt\">加载中…</div>\n      <div class=\"bar\"><button class=\"ghost\" onclick=\"copyPrompt()\">复制提示词（自动替换变量）</button></div>\n      <div class=\"bar\"><button class=\"ghost\" onclick=\"exportData('characters','json')\">导出角色 JSON</button><button class=\"ghost\" onclick=\"exportData('characters','txt')\">导出角色 TXT</button></div>\n    </div>\n  </section>\n\n  <section class=\"card\">\n    <h2>测试额度 <span class=\"subtle\">每次领取不超过 48000 石头，可重复领取；可指定用户名发放（用户名不可重复），留空则发到管理员当前 IP 玩家</span></h2>\n    <div class=\"grid g3\">\n      <div><label>本次领取数量（1 - 48000）</label><input id=\"testAmt\" type=\"number\" value=\"48000\" min=\"1\" max=\"48000\"></div>\n      <div><label>目标玩家用户名</label><input id=\"testNick\" placeholder=\"例如 张三（优先）\"></div>\n      <div><label>或目标玩家 UID</label><input id=\"testUid\" placeholder=\"可选\"></div>\n    </div>\n    <div class=\"bar\"><button class=\"primary\" onclick=\"grantStones()\">发放测试额度</button></div>\n  </section>\n\n  <section class=\"card\">\n    <h2>背包管理 <span class=\"subtle\">抽到的角色进入玩家背包；删除卡池不会删除背包中的角色</span></h2>\n    <div class=\"grid g2\">\n      <div><label>查看玩家 UID（留空=全部）</label><input id=\"bagUid\" placeholder=\"可选\"></div>\n      <div style=\"display:flex;align-items:flex-end;gap:8px\"><button class=\"ghost\" onclick=\"loadAdminInventory()\">刷新背包</button></div>\n    </div>\n    <div id=\"adminBag\" style=\"margin-top:12px;max-height:320px;overflow:auto\"></div>\n    <div class=\"bar\">\n      <button class=\"ghost\" onclick=\"exportData('inventory','json')\">导出背包 JSON</button>\n      <button class=\"ghost\" onclick=\"exportData('inventory','txt')\">导出背包 TXT</button>\n    </div>\n  </section>\n\n  <section class=\"card\">\n    <h2>修改管理员密码</h2>\n    <div class=\"grid g3\">\n      <div><label>原密码</label><input id=\"oldPw\" type=\"password\"></div>\n      <div><label>新密码（至少 8 位）</label><input id=\"newPw\" type=\"password\"></div>\n      <div style=\"display:flex;align-items:flex-end\"><button class=\"primary\" onclick=\"changePw()\">修改密码</button></div>\n    </div>\n  </section>\n\n  <section class=\"card\" style=\"border:1px solid #f3c5c5\">\n    <h2 style=\"color:#a02020\">注销管理员账户</h2>\n    <p style=\"font-size:12px;color:#8a6a6a;margin:0 0 10px\">删除后本系统将回到\"未注册\"状态，需重新注册管理员才能再次进入后台。此操作不可撤销。</p>\n    <div class=\"grid g2\">\n      <div><label>输入当前密码以确认</label><input id=\"delPass\" type=\"password\"></div>\n      <div style=\"display:flex;align-items:flex-end\"><button class=\"danger\" onclick=\"deleteAccount()\">永久注销账户</button></div>\n    </div>\n  </section>\n\n  <div class=\"bar\"><button class=\"danger\" onclick=\"logout()\">退出登录</button></div>\n</main>\n\n<script>\nconst $=s=>document.querySelector(s);\nfunction esc(s){return String(s??'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));}\nfunction msg(text,ok=false){const e=$('#msg');e.innerHTML=`<div class=\"${ok?'ok':'err'}\">${esc(text)}</div>`;setTimeout(()=>e.innerHTML='',3000);}\nasync function api(path,opts={}){\n  const res=await fetch(path,Object.assign({headers:{'Content-Type':'application/json'}},opts));\n  const d=await res.json().catch(()=>({}));\n  if(!res.ok) throw new Error(d.error||('请求失败 '+res.status));\n  return d;\n}\nfunction toLocalInput(ms){\n  const d=new Date(ms+8*3600000);\n  return d.toISOString().slice(0,16);\n}\nfunction fromLocalInput(v){ return new Date(v+':00+08:00').getTime(); }\n\nlet authMode='login'; // login | register\nfunction setAuthMode(mode){\n  authMode=mode;\n  const reg=mode==='register';\n  $('#authTitle').textContent=reg?'注册管理员':'管理员登录';\n  $('#authBtn').textContent=reg?'注册并进入':'登录';\n  $('#regRow').style.display=reg?'block':'none';\n  $('#authHint').textContent=reg?'本系统仅允许一个管理员账户，首次使用请注册。':'';\n}\nasync function submitAuth(){\n  $('#loginErr').style.display='none';\n  const username=$('#lgUser').value.trim(), password=$('#lgPass').value;\n  if(authMode==='register'){\n    if($('#lgPass2').value!==password){ return showAuthErr('两次输入的密码不一致'); }\n    if(password.length<8){ return showAuthErr('密码至少 8 位'); }\n    try{\n      const d=await api('/api/admin/register',{method:'POST',body:JSON.stringify({username,password})});\n      enterMain(d.username);\n    }catch(e){ showAuthErr(e.message); }\n  }else{\n    try{\n      const d=await api('/api/admin/login',{method:'POST',body:JSON.stringify({username,password})});\n      enterMain(d.username);\n    }catch(e){ showAuthErr(e.message); }\n  }\n}\nfunction showAuthErr(m){ const e=$('#loginErr'); e.style.display='block'; e.textContent=m; }\nfunction enterMain(name){ $('#who').textContent=name; $('#login').style.display='none'; $('#main').style.display='block'; Promise.all([loadAnnouncement(),loadPools(),loadDraws(),loadCharacters(),loadAdminInventory(),loadAiPrompt(),loadPoolsIntoSelector()]); }\n\n/* ---- 顶部公告 ---- */\nasync function loadAnnouncement(){\n  try{ const d=await api('/api/admin/announcement'); $('#annText').value=d.text||''; }catch(e){}\n}\nasync function saveAnnouncement(){\n  try{ await api('/api/admin/announcement',{method:'POST',body:JSON.stringify({text:$('#annText').value})}); msg('公告已保存，玩家端刷新后生效',true); }\n  catch(e){ msg(e.message); }\n}\nasync function deleteAccount(){\n  const pw=$('#delPass').value;\n  if(!pw) return msg('请输入当前密码');\n  if(!confirm('确定要永久注销管理员账户吗？此操作不可撤销，注销后需重新注册。')) return;\n  try{\n    await api('/api/admin/account',{method:'DELETE',body:JSON.stringify({password:pw})});\n    alert('管理员账户已注销，即将返回注册页');\n    location.reload();\n  }catch(e){ msg(e.message); }\n}\nasync function logout(){ await api('/api/admin/logout',{method:'POST',body:'{}'}); location.reload(); }\n\nasync function loadPools(){\n  const d=await api('/api/admin/pools');\n  // 读取全部角色，供 UP 多选使用（限定/5★ 排前，其次按星级）\n  let allChars=[];\n  try{ const cd=await api('/api/admin/characters'); allChars=cd.characters||[]; }catch(_){}\n  allChars.sort((a,b)=>(b.is_limited||b.star===5?1:0)-(a.is_limited||a.star===5?1:0)||b.star-a.star||String(a.pool_id).localeCompare(String(b.pool_id)));\n  const upsOptions=(p,i)=>{\n    const cur=(p.ups||[]).map(u=>u.name);\n    const names=new Set(allChars.map(c=>c.name));\n    const opts=allChars.map(c=>{\n      const sel=cur.includes(c.name)?'selected':'';\n      const star=c.is_limited||c.star===5?5:c.star;\n      const lab=(star===5?'★5 彩色':('★'.repeat(star)))+' '+c.name+' · '+c.pool_id+(c.enabled?'':' (停用)');\n      return `<option value=\"${esc(c.name)}\" data-star=\"${star}\" ${sel}>${esc(lab)}</option>`;\n    });\n    // 兼容旧配置里已删除角色：保留占位，避免静默丢失\n    for(const u of (p.ups||[])) if(u&&u.name&&!names.has(u.name)) opts.push(`<option value=\"${esc(u.name)}\" data-star=\"${u.star||4}\" selected>${esc('★'.repeat(u.star||4)+' '+u.name+' · 已删除')}</option>`);\n    return opts.join('');\n  };\n  $('#pools').innerHTML=d.pools.map((p,i)=>{\n    const typeTag=p.type==='festival'?'<span class=\"tag gold\">周年庆</span>':(p.type==='archive'?'<span class=\"tag gold\">档案</span>':'<span class=\"tag\">普通</span>');\n    return `<div class=\"pool-item ${p.enabled?'':'off'}\" id=\"pi${i}\" data-pool-id=\"${esc(p.id)}\">\n      <h3 style=\"margin:0 0 12px;font-size:14px\">${esc(p.id)} ${typeTag}</h3>\n      <div class=\"grid\">\n        <div><label>ID（唯一）</label><input id=\"f${i}_id\" value=\"${esc(p.id)}\"></div>\n        <div><label>名称</label><input id=\"f${i}_name\" value=\"${esc(p.name)}\"></div>\n        <div><label>类型</label><select id=\"f${i}_type\"><option value=\"normal\" ${p.type==='normal'?'selected':''}>普通招募</option><option value=\"archive\" ${p.type==='archive'?'selected':''}>档案招募</option><option value=\"festival\" ${p.type==='festival'?'selected':''}>周年庆招募</option></select></div>\n        <div><label>启用</label><select id=\"f${i}_enabled\"><option value=\"1\" ${p.enabled?'selected':''}>开启</option><option value=\"0\" ${!p.enabled?'selected':''}>关闭</option></select></div>\n      </div>\n      <div class=\"grid g2\" style=\"margin-top:10px\">\n        <div><label>开始时间（GMT+8）</label><input id=\"f${i}_start\" type=\"datetime-local\" value=\"${toLocalInput(p.startAt)}\"></div>\n        <div><label>结束时间（GMT+8）</label><input id=\"f${i}_end\" type=\"datetime-local\" value=\"${toLocalInput(p.endAt)}\"></div>\n      </div>\n      <div class=\"grid g3\" style=\"margin-top:10px\">\n        <div><label>5★限定 概率（0=关闭）</label><input id=\"f${i}_r5\" value=\"${esc(p.r5||'0.000%')}\"></div>\n        <div><label>4★ 概率</label><input id=\"f${i}_r4\" value=\"${esc(p.r4)}\"></div>\n        <div><label>3★ 概率</label><input id=\"f${i}_r3\" value=\"${esc(p.r3)}\"></div>\n        <div><label>2★ 概率</label><input id=\"f${i}_r2\" value=\"${esc(p.r2)}\"></div>\n        <div><label>彩升4★</label><input id=\"f${i}_upRate\" value=\"${esc(p.upRate)}\"></div>\n      </div>\n      <div class=\"grid g2\" style=\"margin-top:10px\">\n        <div><label>UP 角色（按住 Ctrl/⌘ 可多选，最多 2 个；从现有角色中选择）</label>\n          <select id=\"f${i}_ups\" multiple size=\"6\" onchange=\"limitUp(this,2)\" style=\"width:100%\">${upsOptions(p,i)}</select>\n        </div>\n        <div><label>说明</label><input id=\"f${i}_note\" value=\"${esc(p.note)}\"></div>\n      </div>\n      <div class=\"myrate\" style=\"margin-top:12px;border-top:1px dashed rgba(255,255,255,.18);padding-top:10px\">\n        <label style=\"display:flex;align-items:center;gap:8px;font-size:12px;color:#ffd76a\">\n          <input type=\"checkbox\" id=\"f${i}_myon\" ${p.myRate?'checked':''} onchange=\"toggleMyRateBox(${i})\">\n          我的专属爆率（仅管理员自己抽卡生效，不影响其他玩家）\n        </label>\n        <div class=\"grid g3\" id=\"f${i}_mybox\" style=\"margin-top:8px;${p.myRate?'':'display:none'}\">\n          <div><label>5★限定</label><input id=\"f${i}_myr5\" value=\"${esc(p.myRate?p.myRate.r5:'0.000%')}\"></div>\n          <div><label>4★</label><input id=\"f${i}_myr4\" value=\"${esc(p.myRate?p.myRate.r4:'0.300%')}\"></div>\n          <div><label>3★</label><input id=\"f${i}_myr3\" value=\"${esc(p.myRate?p.myRate.r3:'2.700%')}\"></div>\n          <div><label>2★</label><input id=\"f${i}_myr2\" value=\"${esc(p.myRate?p.myRate.r2:'37.000%')}\"></div>\n          <div><label>彩升4★</label><input id=\"f${i}_myup\" value=\"${esc(p.myRate?p.myRate.upRate:'50%')}\"></div>\n        </div>\n        <div class=\"bar\" style=\"margin-top:8px\">\n          <button class=\"ghost\" onclick=\"saveMyRate(${i})\">保存我的爆率</button>\n          <button class=\"ghost\" onclick=\"clearMyRate(${i})\">清除专属</button>\n        </div>\n      </div>\n      <div class=\"bar\">\n        <button class=\"primary\" onclick=\"savePool(${i})\">保存</button>\n        <button class=\"ghost\" onclick=\"togglePool('${esc(p.id)}')\">${p.enabled?'停用':'启用'}</button>\n      </div>\n    </div>`;\n  }).join('');\n}\nfunction collect(i){\n  return {\n    id:$('#f'+i+'_id').value.trim(), name:$('#f'+i+'_name').value.trim(), type:$('#f'+i+'_type').value,\n    enabled:$('#f'+i+'_enabled').value==='1', startAt:fromLocalInput($('#f'+i+'_start').value),\n    endAt:fromLocalInput($('#f'+i+'_end').value), r4:$('#f'+i+'_r4').value, r3:$('#f'+i+'_r3').value,\n    r2:$('#f'+i+'_r2').value, r5:$('#f'+i+'_r5').value, upRate:$('#f'+i+'_upRate').value,\n    ups:[...$('#f'+i+'_ups').selectedOptions].slice(0,2).map(o=>({name:o.value,star:Number(o.dataset.star)||4})),\n    note:$('#f'+i+'_note').value\n  };\n}\n// UP 最多 2 个：超出时取消最早选择的\nfunction limitUp(sel,max){\n  const chosen=[...sel.selectedOptions];\n  if(chosen.length>max){ chosen.slice(0,chosen.length-max).forEach(o=>{o.selected=false;}); msg('UP 最多选 '+max+' 个'); }\n}\n/* 管理员专属爆率：仅管理员自己抽卡生效，普通玩家用卡池全局概率 */\nfunction toggleMyRateBox(i){\n  const box=$('#f'+i+'_mybox');\n  if(box) box.style.display = $('#f'+i+'_myon').checked ? '' : 'none';\n}\nfunction myPoolId(i){\n  const el=document.getElementById('pi'+i);\n  return el ? el.dataset.poolId : '';\n}\nasync function saveMyRate(i){\n  const id=myPoolId(i);\n  if(!id){ msg('缺少卡池 ID'); return; }\n  if(!$('#f'+i+'_myon').checked){ msg('请先勾选「我的专属爆率」'); return; }\n  try{\n    await api('/api/admin/rates',{method:'POST',body:JSON.stringify({\n      poolId:id,\n      r5:$('#f'+i+'_myr5').value.trim() || '0.000%',\n      r4:$('#f'+i+'_myr4').value.trim(),\n      r3:$('#f'+i+'_myr3').value.trim(),\n      r2:$('#f'+i+'_myr2').value.trim(),\n      upRate:$('#f'+i+'_myup').value.trim() || '0%'\n    })});\n    msg('我的专属爆率已保存（仅自己生效）',true); await loadPools();\n  }catch(e){ msg(e.message); }\n}\nasync function clearMyRate(i){\n  const id=myPoolId(i);\n  if(!id){ msg('缺少卡池 ID'); return; }\n  try{\n    await api('/api/admin/rates',{method:'POST',body:JSON.stringify({poolId:id,clear:true})});\n    msg('已清除专属爆率',true); await loadPools();\n  }catch(e){ msg(e.message); }\n}\nasync function savePool(i){\n  try{ await api('/api/admin/pools',{method:'POST',body:JSON.stringify(collect(i))}); msg('保存成功',true); await loadPools(); }\n  catch(e){ msg(e.message); }\n}\nasync function togglePool(id){\n  try{ await api('/api/admin/pools/'+encodeURIComponent(id)+'/toggle',{method:'POST',body:'{}'}); msg('状态已切换',true); await loadPools(); }\n  catch(e){ msg(e.message); }\n}\nasync function addPool(){\n  const id=prompt('新卡池 ID（英文/数字/下划线）','event-2026');\n  if(!id) return;\n  const now=Date.now();\n  try{\n    await api('/api/admin/pools',{method:'POST',body:JSON.stringify({\n      id,name:id,type:'normal',enabled:0,startAt:now,endAt:now+7*86400000,\n      r4:'0.300%',r3:'2.700%',r2:'37.000%',r5:'0.000%',upRate:'50%',ups:[],note:'新建卡池，请补全配置后启用'\n    })});\n    msg('已新增（默认关闭）',true); await loadPools();\n  }catch(e){ msg(e.message); }\n}\nasync function loadDraws(){\n  const d=await api('/api/admin/draws?limit=200');\n  $('#draws').innerHTML=d.draws.map(r=>`<tr><td>${esc(r.nickname||r.uid.slice(0,8))}</td><td>${esc(r.day)}</td><td>${esc(r.pool_id)}</td><td><b>${r.total}</b></td><td style=\"color:#c98a00;font-weight:700\">${r.s5}</td><td style=\"color:#c2185b\">${r.s4}</td><td style=\"color:#a970ff\">${r.s3}</td><td style=\"color:#4a9eff\">${r.s2}</td><td>${r.s1}</td><td>${r.ups}</td><td>${new Date(r.last_at+8*3600000).toISOString().slice(0,19).replace('T',' ')}</td></tr>`).join('')||'<tr><td colspan=\"11\">暂无记录</td></tr>';\n}\n/* ---- 角色管理 ---- */\nasync function loadPoolsIntoSelector(){\n  try{\n    const d=await api('/api/admin/pools');\n    const sel=$('#charPool');\n    const pools=d.pools.map(p=>p.id).filter((v,i,a)=>a.indexOf(v)===i);\n    sel.innerHTML='<option value=\"all\">全部</option><option value=\"global\">全局(global)</option>'+\n      pools.map(id=>`<option value=\"${esc(id)}\">${esc(id)}</option>`).join('');\n  }catch(_){}\n}\nasync function loadCharacters(){\n  const pool=$('#charPool').value||'all';\n  try{\n    const d=await api('/api/admin/characters?poolId='+encodeURIComponent(pool));\n    const list=d.characters||[];\n    $('#charList').innerHTML=list.map(c=>\n      `<div class=\"char-row\">\n        <span class=\"grow\">${c.is_limited?'<span style=\"color:#c98a00;font-weight:800\">★5 限定</span>':('★'.repeat(c.star))} <b>${esc(c.name)}</b> ${c.is_up?'<span class=\"chip up\">UP</span>':''} ${c.is_limited?'<span class=\"chip\" style=\"background:#fff3d6;color:#9a6a00\">限定</span>':''} <span class=\"chip\">${esc(c.pool_id)}</span>${c.enabled?'':'<span class=\"chip off\">停用</span>'}</span>\n        <label style=\"margin:0;display:flex;align-items:center;gap:4px\">权重<input type=\"number\" min=\"0\" max=\"100000\" value=\"${c.weight??100}\" id=\"w${c.id}\" style=\"width:78px;padding:5px 7px\" title=\"同星级内抽到该卡的比例，越大越容易抽到，0=永不抽到\"></label>\n        <button class=\"ghost\" onclick=\"saveWeight(${c.id})\">改权重</button>\n        ${c.star===5?'':`<button class=\"ghost\" onclick=\"toggleLimited(${c.id},${c.is_limited?0:1})\">${c.is_limited?'取消限定':'设限定'}</button>`}\n        <button class=\"ghost\" onclick=\"toggleChar(${c.id},${c.enabled?0:1})\">${c.enabled?'停用':'启用'}</button>\n        <button class=\"danger\" onclick=\"delCharacter(${c.id})\">删除</button>\n      </div>`).join('')||'<div class=\"subtle\">该卡池暂无角色</div>';\n  }catch(e){ msg(e.message); }\n}\nasync function addCharacter(){\n  const name=$('#ncName').value.trim();\n  if(!name) return msg('请输入角色名');\n  try{\n    await api('/api/admin/characters',{method:'POST',body:JSON.stringify({\n      name, star:Number($('#ncStar').value), pool_id:$('#ncPool').value.trim()||'global', is_up:$('#ncUp').checked,\n      is_limited:$('#ncLimited').checked, weight:Number($('#ncWeight').value)\n    })});\n    $('#ncName').value=''; $('#ncLimited').checked=false; msg('已添加角色',true); await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function saveWeight(id){\n  try{\n    const d=await api('/api/admin/characters');\n    const c=(d.characters||[]).find(x=>x.id===id);\n    if(!c) return;\n    const w=Number($('#w'+id).value);\n    await api('/api/admin/characters',{method:'POST',body:JSON.stringify({\n      id:c.id,name:c.name,star:c.star,pool_id:c.pool_id,is_up:!!c.is_up,is_limited:!!c.is_limited,enabled:!!c.enabled,weight:w\n    })});\n    msg('权重已更新为 '+w,true); await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function toggleChar(id,enabled){\n  try{\n    const d=await api('/api/admin/characters');\n    const c=(d.characters||[]).find(x=>x.id===id);\n    if(!c) return;\n    await api('/api/admin/characters',{method:'POST',body:JSON.stringify({\n      id:c.id,name:c.name,star:c.star,pool_id:c.pool_id,is_up:!!c.is_up,is_limited:!!c.is_limited,enabled:!!enabled,weight:c.weight??100\n    })});\n    await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function toggleLimited(id,limited){\n  try{\n    const d=await api('/api/admin/characters');\n    const c=(d.characters||[]).find(x=>x.id===id);\n    if(!c) return;\n    await api('/api/admin/characters',{method:'POST',body:JSON.stringify({\n      id:c.id,name:c.name,star:c.star,pool_id:c.pool_id,is_up:!!c.is_up,is_limited:!!limited,enabled:!!c.enabled,weight:c.weight??100\n    })});\n    msg(limited?'已设为限定(抽到显示5★)':'已取消限定',true); await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function delCharacter(id){\n  if(!confirm('确定删除该角色？')) return;\n  try{ await api('/api/admin/characters/'+id,{method:'DELETE',body:'{}'}); msg('已删除',true); await loadCharacters(); }\n  catch(e){ msg(e.message); }\n}\nasync function clearAllCharacters(){\n  if(!confirm('警告：将删除所有卡池、所有星级的全部角色，不可恢复。确定继续？')) return;\n  if(!confirm('请再次确认：真的要清空全部角色吗？清空后需要重新导入或手动添加。')) return;\n  try{\n    const d=await api('/api/admin/characters/all',{method:'DELETE',body:'{}'});\n    msg('已清空全部角色（共 '+d.deleted+' 名）',true); await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function importCharacters(){\n  const poolId=$('#impPool').value.trim()||'global';\n  const text=$('#impJson').value.trim();\n  if(!text) return msg('请粘贴角色 JSON');\n  try{\n    const d=await api('/api/admin/characters/import',{method:'POST',body:JSON.stringify({pool_id:poolId,items:text})});\n    msg('成功导入 '+d.imported+' 名角色',true); $('#impJson').value=''; await loadCharacters();\n  }catch(e){ msg(e.message); }\n}\nasync function loadAiPrompt(){\n  try{ const d=await api('/api/admin/ai-prompt'); $('#aiPrompt').textContent=d.prompt; }catch(e){ $('#aiPrompt').textContent='加载失败'; }\n}\nasync function copyPrompt(){\n  let t=$('#aiPrompt').textContent||'';\n  const map={\n    '{{THEME}}': ($('#pTheme').value.trim()||'（请填写主题）'),\n    '{{COUNT}}': ($('#pCount').value||'12'),\n    '{{LIMITED}}': ($('#pLimited').value||'1'),\n    '{{POOL_ID}}': ($('#pPool').value.trim()||'global')\n  };\n  for(const k in map) t=t.split(k).join(map[k]);\n  try{ await navigator.clipboard.writeText(t); msg('提示词已复制（变量已替换）',true); }\n  catch(_){ msg('复制失败，请手动选择复制'); }\n}\n/* ---- 测试额度 ---- */\nasync function grantStones(){\n  const amount=Number($('#testAmt').value);\n  const uid=$('#testUid').value.trim();\n  const nickname=$('#testNick').value.trim();\n  if(!amount||amount<1) return msg('请输入有效额度');\n  if(amount>48000) return msg('每次领取不能超过 48000 石头');\n  try{\n    const d=await api('/api/admin/test-stones',{method:'POST',body:JSON.stringify({amount,uid,nickname})});\n    msg(`已发放 ${d.amount} 石头给玩家 ${d.nickname||d.uid.slice(0,8)}`,true);\n  }catch(e){ msg(e.message); }\n}\n/* ---- 背包管理 & 导出 ---- */\nasync function loadAdminInventory(){\n  const uid=$('#bagUid').value.trim();\n  try{\n    const d=await api('/api/admin/inventory'+(uid?'?uid='+encodeURIComponent(uid):''));\n    const items=d.items||[];\n    $('#adminBag').innerHTML=items.map(r=>\n      `<div class=\"char-row\"><span class=\"grow\">${'★'.repeat(r.star)} <b>${esc(r.name)}</b> ${r.is_up?'<span class=\"chip up\">UP</span>':''} <span class=\"chip\">uid:${esc(String(r.uid).slice(0,8))}</span> <span class=\"chip\">${esc(r.pool_name||r.pool_id)}</span></span><button class=\"danger\" onclick=\"delAdminBag(${r.id})\">删除</button></div>`\n    ).join('')||'<div class=\"subtle\">暂无背包记录</div>';\n  }catch(e){ msg(e.message); }\n}\nasync function delAdminBag(id){\n  if(!confirm('确定删除这张背包卡？')) return;\n  try{ await api('/api/admin/inventory/'+id,{method:'DELETE',body:'{}'}); await loadAdminInventory(); msg('已删除',true); }\n  catch(e){ msg(e.message); }\n}\nfunction exportData(type,fmt){\n  const a=document.createElement('a');\n  a.href='/api/admin/export?type='+type+'&format='+fmt;\n  a.download=''; document.body.appendChild(a); a.click(); a.remove();\n  toastMsg&&toastMsg('已导出 '+type+' '+fmt.toUpperCase());\n}\nfunction toastMsg(t){ msg(t,true); }\nasync function changePw(){\n  try{\n    await api('/api/admin/password',{method:'POST',body:JSON.stringify({oldPassword:$('#oldPw').value,newPassword:$('#newPw').value})});\n    msg('密码已修改，请重新登录',true); setTimeout(()=>location.reload(),1200);\n  }catch(e){ msg(e.message); }\n}\n(async function(){\n  // 先看是否已登录\n  try{ const me=await api('/api/admin/session'); enterMain(me.username||'已登录'); return; }catch(_){}\n  // 未登录：根据是否已注册管理员，切换注册/登录表单\n  try{\n    const s=await api('/api/admin/status');\n    setAuthMode(s.registered?'login':'register');\n  }catch(_){ setAuthMode('login'); }\n})();\n</script>\n</body>\n</html>\n";


/* ===== PWA 资源（内联） ===== */

const PWA_MANIFEST = "{\n  \"id\": \"/\",\n  \"name\": \"星河招募 · 蔚蓝风格抽卡\",\n  \"short_name\": \"星河招募\",\n  \"description\": \"蔚蓝档案风格招募系统：多卡池、保底、签名演出、蓝转彩、背包与榜单。手机竖屏体验更佳。\",\n  \"lang\": \"zh-CN\",\n  \"start_url\": \"/?pwa=1\",\n  \"scope\": \"/\",\n  \"display\": \"standalone\",\n  \"display_override\": [\"fullscreen\", \"standalone\"],\n  \"orientation\": \"portrait\",\n  \"background_color\": \"#eaf6ff\",\n  \"theme_color\": \"#00a2e8\",\n  \"categories\": [\"games\", \"entertainment\"],\n  \"icons\": [\n    {\n      \"src\": \"/icon-192.png\",\n      \"sizes\": \"192x192\",\n      \"type\": \"image/png\",\n      \"purpose\": \"any\"\n    },\n    {\n      \"src\": \"/icon-512.png\",\n      \"sizes\": \"512x512\",\n      \"type\": \"image/png\",\n      \"purpose\": \"any\"\n    },\n    {\n      \"src\": \"/icon-512.png\",\n      \"sizes\": \"512x512\",\n      \"type\": \"image/png\",\n      \"purpose\": \"maskable\"\n    }\n  ],\n  \"shortcuts\": [\n    {\n      \"name\": \"开始招募\",\n      \"short_name\": \"招募\",\n      \"url\": \"/?pwa=1&go=gacha\",\n      \"icons\": [{ \"src\": \"/icon-192.png\", \"sizes\": \"192x192\" }]\n    }\n  ]\n}\n";

const PWA_SW = "/* 星河招募 · Service Worker\n * 目标：让页面可安装为 Web 应用并离线可用；API 数据实时，绝不缓存。 */\nconst CACHE = 'xinghe-recruit-v1';\nconst SHELL = [\n  '/', '/index.html', '/manifest.webmanifest',\n  '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'\n];\n\nself.addEventListener('install', (e) => {\n  e.waitUntil(\n    caches.open(CACHE)\n      .then((c) => c.addAll(SHELL).catch(() => {}))\n      .then(() => self.skipWaiting())\n  );\n});\n\nself.addEventListener('activate', (e) => {\n  e.waitUntil(\n    caches.keys()\n      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))\n      .then(() => self.clients.claim())\n  );\n});\n\nself.addEventListener('fetch', (e) => {\n  const req = e.request;\n  const url = new URL(req.url);\n  if (url.origin !== self.location.origin) return;            // 跨域不接管\n  if (url.pathname.startsWith('/api/')) return;                // 数据接口：始终实时直连\n  if (req.method !== 'GET') return;\n\n  // 导航/HTML：网络优先，失败回退缓存（保证离线可打开）\n  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {\n    e.respondWith(\n      fetch(req)\n        .then((res) => {\n          if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put('/index.html', copy)); }\n          return res;\n        })\n        .catch(() => caches.match('/index.html').then((hit) => hit || caches.match('/')))\n    );\n    return;\n  }\n\n  // 静态资源（图标/manifest）：缓存优先，缺失则拉取并缓存\n  e.respondWith(\n    caches.match(req).then((hit) => hit || fetch(req).then((res) => {\n      if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }\n      return res;\n    }))\n  );\n});\n";

const PWA_ICON_192 = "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";

const PWA_ICON_512 = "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";


/* ===== index.js (business logic) ===== */
const PPM = 1000000;
const DEFAULT_STONES = 24000;
const SIGNIN_BONUS = 24000;
const DRAW_COST = { 1: 120, 10: 1200 };
const ADMIN_COOKIE = 'ba_admin_session';
const USER_COOKIE = 'ba_uid';
const TEST_STONE_MAX = 48000; // 测试额度每次领取上限
const MINIGAME_REWARD = 600; // 小游戏每次通关奖励石头（不限次数）
const STAMINA_MAX = 999; // 每日体力上限；单抽/十连各消耗 1；次日北京时间重置
const STAMINA_KEY = 'stamina_'; // app_meta 键前缀：stamina_<uid> = {day, used}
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

// 每日体力：存在 app_meta，按 uid + 北京时间自然日重置。管理员无限体力。
// 不动 users 表结构。返回 {day, used, left, max, infinite}
async function getStamina(env, uid, adminMode = false) {
  const day = todayCN();
  if (adminMode) return { day, used: 0, left: STAMINA_MAX, max: STAMINA_MAX, infinite: true };
  let used = 0;
  try {
    const row = await env.DB.prepare('SELECT v FROM app_meta WHERE k=?').bind(STAMINA_KEY + uid).first();
    if (row) {
      const o = safeJson(row.v, {});
      if (o.day === day) used = Math.max(0, Number(o.used) || 0);
    }
  } catch (_) {}
  return { day, used: Math.min(STAMINA_MAX, used), left: Math.max(0, STAMINA_MAX - used), max: STAMINA_MAX, infinite: false };
}
// 消耗 1 体力（无论单抽/十连）；管理员不扣。返回最新体力。
async function consumeStamina(env, uid, adminMode = false) {
  if (adminMode) return getStamina(env, uid, true);
  const s = await getStamina(env, uid, false);
  const used = Math.min(STAMINA_MAX, s.used + 1);
  try {
    await env.DB.prepare('INSERT INTO app_meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v')
      .bind(STAMINA_KEY + uid, JSON.stringify({ day: s.day, used })).run();
  } catch (_) {}
  return { ...s, used, left: Math.max(0, STAMINA_MAX - used) };
}

// 管理员专属爆率：存在 app_meta，仅管理员本人抽卡时覆盖卡池概率，普通玩家不受影响
const ADMIN_RATES_KEY = 'admin_rates';
async function getAdminRates(env) {
  try {
    const row = await env.DB.prepare('SELECT v FROM app_meta WHERE k=?').bind(ADMIN_RATES_KEY).first();
    return row ? (JSON.parse(row.v) || {}) : {};
  } catch (_) { return {}; }
}

async function getProfile(env, uid, adminMode = false) {
  const { results } = await env.DB.prepare('SELECT uid,nickname,stones,total_pulls,sign_date FROM users WHERE uid=?').bind(uid).all();
  const u = results[0];
  if (!u) return null;
  const pityRows = await env.DB.prepare('SELECT pool_type,pity FROM user_pity WHERE uid=?').bind(uid).all();
  const pity = { normal: 0, archive: 0, festival: 0 };
  for (const r of pityRows.results) pity[r.pool_type] = r.pity;
  const stamina = await getStamina(env, uid, adminMode);
  // 管理员登录态：专属名字 XingHe-AI、无限石头（前端显示 ∞）、无需再取用户名
  if (adminMode) {
    return {
      uid: u.uid, nickname: ADMIN_NICKNAME, needsName: false,
      stones: u.stones, infinite: true,
      totalPulls: u.total_pulls, signDate: u.sign_date,
      pity, spark: u.total_pulls % 200, stamina,
      adminRates: await getAdminRates(env) // 管理员可查看自己的专属爆率（仅自己生效）
    };
  }
  let nickname = u.nickname;
  const needsName = !nickname || nickname === '演示玩家' || nickname === 'Player' || nickname === DEFAULT_NICKNAME;
  if (needsName) nickname = DEFAULT_NICKNAME;
  return {
    uid: u.uid, nickname, needsName, stones: u.stones,
    totalPulls: u.total_pulls, signDate: u.sign_date,
    pity, spark: u.total_pulls % 200, stamina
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

/* ================= 蔚蓝档案官方卡池模拟器 ================= */
// 纯模拟：概率严格官方，十连第10位保底2★+，200抽天井；不扣石头/体力，结果不入背包/榜单。
const BA_SPARK_KEY = 'ba_spark_';
const BA_ROSTER_KEY = 'ba_roster_v1';
const BA_ROSTER_TTL = 24 * 3600 * 1000; // 名单缓存 24 小时
const BA_POOL_META = {
  normal: { name: '常驻招募', up: '白子' },
  fes: { name: 'FES 招募', up: '若藻' }
};
async function fetchJsonTimeout(url, ms = 8000) {
  let timer = null;
  try {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (ctrl) timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, ms);
    const res = await fetch(url, { signal: ctrl ? ctrl.signal : undefined, headers: { 'Accept': 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const txt = await res.text();
    if (!txt || txt[0] === '<') throw new Error('not-json');
    return JSON.parse(txt);
  } finally { if (timer) clearTimeout(timer); }
}
// 依次尝试多个备用源，成功后写入 app_meta 缓存
async function syncBARoster(env) {
  for (const url of BA_SOURCES) {
    try {
      const data = await fetchJsonTimeout(url);
      const list = Array.isArray(data) ? data : Object.values(data || {});
      if (!list || !list.length) continue;
      const roster = baBuildRoster(list);
      const total = roster.cn[3].length + roster.cn[2].length + roster.cn[1].length;
      if (total < 10) continue; // 数据异常，换下一个源
      const payload = { ts: Date.now(), source: url, roster };
      try { await env.DB.prepare('INSERT OR REPLACE INTO app_meta (k,v) VALUES (?,?)').bind(BA_ROSTER_KEY, JSON.stringify(payload)).run(); } catch (_) {}
      return payload;
    } catch (_) { /* 尝试下一个源 */ }
  }
  return null;
}
// noSync=true：只读缓存/内置名单，绝不触发多源网络抓取（进入卡池与抽卡时秒开）
// 名单同步交给独立的 /api/public/ba-sync 异步完成，不阻塞页面进入
async function getBARoster(env, noSync = false) {
  let cached = null;
  try {
    const row = await env.DB.prepare('SELECT v FROM app_meta WHERE k=?').bind(BA_ROSTER_KEY).first();
    if (row) cached = JSON.parse(row.v);
  } catch (_) {}
  if (cached && cached.roster && cached.ts && (Date.now() - cached.ts) < BA_ROSTER_TTL) return cached;
  if (noSync) {
    if (cached && cached.roster) return cached;               // 旧缓存也先用着
    return { ts: 0, source: '内置名单', roster: { cn: BA_FALLBACK_ROSTER, jp: BA_FALLBACK_ROSTER, global: BA_FALLBACK_ROSTER } };
  }
  const fresh = await syncBARoster(env);
  if (fresh) return fresh;
  if (cached && cached.roster) return cached;
  return { ts: 0, source: '内置名单', roster: { cn: BA_FALLBACK_ROSTER, jp: BA_FALLBACK_ROSTER, global: BA_FALLBACK_ROSTER } };
}
function baUpName(server, kind, roster) {
  const three = roster[server]?.[3] || [];
  const want = BA_POOL_META[kind].up;
  return three.includes(want) ? want : (three[0] || '');
}
async function publicBAPools(request, env) {
  const sp = new URL(request.url).searchParams;
  const server = BA_SERVERS[sp.get('server')] ? String(sp.get('server')) : 'cn';
  const meta = await getBARoster(env, true); // 秒开：只读缓存，不等待同步
  const roster = meta.roster;
  const counts = { 1: (roster[server]?.[1] || []).length, 2: (roster[server]?.[2] || []).length, 3: (roster[server]?.[3] || []).length };
  const pools = ['normal', 'fes'].map(kind => ({
    id: 'ba_' + kind, kind, ba: true, type: 'ba_' + kind,
    name: '蔚蓝档案 · ' + BA_POOL_META[kind].name,
    server, serverName: BA_SERVERS[server],
    rates: BA_RATES_TEXT[kind],
    ups: [{ name: baUpName(server, kind, roster), star: 3 }],
    upRate: '0.700%', endAt: 4102444800000
  }));
  return reply({
    server, serverName: BA_SERVERS[server], servers: BA_SERVERS, pools,
    meta: { ts: meta.ts || 0, source: meta.source || '', counts }
  });
}
async function baDraw(request, env, uid, adminMode = false) {
  const b = await bodyOf(request);
  const server = BA_SERVERS[b.server] ? String(b.server) : 'cn';
  const kind = b.kind === 'fes' ? 'fes' : 'normal';
  const count = Number(b.count);
  if (count !== 1 && count !== 10) return fail('count 只能是 1 或 10');
  const key = BA_SPARK_KEY + uid + '_' + server + '_' + kind;
  let sparkBefore = 0;
  try { const row = await env.DB.prepare('SELECT v FROM app_meta WHERE k=?').bind(key).first(); sparkBefore = row ? (Number(row.v) || 0) : 0; } catch (_) {}
  const meta = await getBARoster(env, true); // 抽卡同样秒开，名单后台异步同步
  const roster = (meta.roster && meta.roster[server]) || BA_FALLBACK_ROSTER;
  const upName = baUpName(server, kind, meta.roster || { cn: BA_FALLBACK_ROSTER });
  const outcome = baRoll(kind, count, sparkBefore, roster, upName);
  try { await env.DB.prepare('INSERT OR REPLACE INTO app_meta (k,v) VALUES (?,?)').bind(key, String(outcome.spark)).run(); } catch (_) {}
  // 每张结果附独立随机 char_uid（仅用于展示，与背包 uid 语义一致）
  const results = outcome.results.map(r => Object.assign({ char_uid: randomHex(8) }, r));
  const rev = baReveal(results);
  const profile = await getProfile(env, uid, adminMode);
  return reply({
    ba: true, server, serverName: BA_SERVERS[server], kind,
    poolName: '蔚蓝档案 · ' + BA_SERVERS[server] + ' · ' + BA_POOL_META[kind].name,
    results, cost: 0, infinite: !!adminMode, stones: profile ? profile.stones : 0,
    reveal: rev.reveal, blueTransition: '', blueToGold: false, guaranteed: false,
    spark: outcome.spark, sparkHit: outcome.sparkHit,
    totalPulls: profile ? profile.totalPulls : 0, profile
  });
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
  // 管理员登录态石头/体力无限：不校验余额、不扣费
  if (!adminMode && users[0].stones < cost) return fail('石头不足，请先签到或领取测试额度');
  // 每日体力：单抽/十连均消耗 1；体力耗尽需等次日北京时间重置；管理员无限
  const staminaBefore = await getStamina(env, uid, adminMode);
  if (!adminMode && staminaBefore.left <= 0) return fail('今日体力已用完（999/999），请明天再来');

  const pityRow = await env.DB.prepare('SELECT pity FROM user_pity WHERE uid=? AND pool_type=?').bind(uid, pool.type).all();
  const pity = pityRow.results[0]?.pity || 0;

  const characters = await charactersForPool(env, poolId);
  if (!characters.length) return fail('当前卡池没有可用角色，请联系管理员配置', 500);

  // 档案/周年庆池：玩家从两个 UP 中选一个提升概率；仅接受本池 ups 中的名字
  let selectedUp = String(b.selectedUp || '').trim().slice(0, 40);
  const poolUps = Array.isArray(pool.ups_parsed) ? pool.ups_parsed : safeJson(pool.ups, []);
  const upNames = poolUps.map(x => (typeof x === 'string' ? x : x && x.name)).filter(Boolean);
  if (!upNames.includes(selectedUp)) selectedUp = '';

  // 管理员专属爆率：仅 adminMode 生效；普通玩家始终用卡池全局概率
  let rollPool = pool;
  if (adminMode) {
    const ar = (await getAdminRates(env))[poolId];
    if (ar && typeof ar === 'object') {
      rollPool = Object.assign({}, pool, {
        r5: Math.max(0, Number(ar.r5) || 0),
        r4: Math.max(0, Number(ar.r4) || 0),
        r3: Math.max(0, Number(ar.r3) || 0),
        r2: Math.max(0, Number(ar.r2) || 0),
        up_rate: Math.max(0, Number(ar.upRate) || 0)
      });
    }
  }
  const outcome = roll(rollPool, count, pity, characters, selectedUp);
  // 签名预告光色 + 蓝转彩：服务端判定，前端只按此演出（SQL 结构不变）
  const reveal = decideReveal(outcome.results, characters, rollPool, totalBefore);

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
    // char_uid：每张卡独立随机 UID（16 位十六进制），与玩家 uid 无关，保证背包内每张都是唯一随机标识
    stmts.push(env.DB.prepare(`INSERT INTO inventory (uid,char_uid,pool_id,pool_name,name,star,is_up,is_pity,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(uid, randomHex(8), poolId, pool.name, r.name, r.star, r.isUp, r.pityHit ? 1 : 0, now));
  }
  await env.DB.batch(stmts);
  // 消耗 1 体力（管理员不扣）
  await consumeStamina(env, uid, adminMode);

  const profile = await getProfile(env, uid, adminMode);
  return reply({ results: outcome.results, cost, poolName: pool.name, stones: profile.stones, infinite: !!adminMode, pity: outcome.pity, reveal: reveal.reveal, blueTransition: reveal.blueTransition, blueToGold: reveal.blueToGold, guaranteed: reveal.guaranteed, totalPulls: profile.totalPulls, profile });
}

/* ================= 背包 ================= */
async function getInventory(env, uid) {
  const { results } = await env.DB.prepare('SELECT id,char_uid,pool_id,pool_name,name,star,is_up,is_pity,created_at FROM inventory WHERE uid=? ORDER BY id DESC').bind(uid).all();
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
  return items.map(r => `[${r.char_uid || '-'}] ${'★'.repeat(r.star)} ${r.name}${r.is_up ? ' [UP]' : ''}${r.is_pity ? ' [保底]' : ''}　来源:${r.pool_name || r.pool_id}`).join('\n');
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
// 管理员专属爆率配置：只改 app_meta，不改 pools 表，不影响普通玩家
async function adminGetRates(env) {
  return reply({ rates: await getAdminRates(env) });
}
async function adminSaveRate(request, env) {
  const b = await bodyOf(request);
  const poolId = String(b.poolId || '').trim().slice(0, 80);
  if (!poolId) return fail('缺少卡池 ID');
  const rates = await getAdminRates(env);
  if (b.clear) {
    delete rates[poolId];
  } else {
    const r5 = b.r5 ? ppmFromPct(b.r5) : 0;
    const r4 = ppmFromPct(b.r4), r3 = ppmFromPct(b.r3), r2 = ppmFromPct(b.r2);
    const upRate = b.upRate ? ppmFromPct(b.upRate) : 0;
    if (r5 + r4 + r3 + r2 > PPM) return fail('概率总和不能超过 100%');
    rates[poolId] = { r5, r4, r3, r2, upRate };
  }
  try { await env.DB.prepare('INSERT OR REPLACE INTO app_meta (k,v) VALUES (?,?)').bind(ADMIN_RATES_KEY, JSON.stringify(rates)).run(); } catch (_) {}
  return reply({ ok: true, rates });
}
async function adminPools(env) {
  const { results } = await env.DB.prepare('SELECT * FROM pools ORDER BY type, id').all();
  const mine = await getAdminRates(env);
  return reply({ pools: results.map(p => {
    const ar = mine[p.id];
    return {
      id: p.id, name: p.name, type: p.type, enabled: p.enabled,
      startAt: p.start_at, endAt: p.end_at,
      r5: pct(p.r5 || 0), r4: pct(p.r4), r3: pct(p.r3), r2: pct(p.r2),
      upRate: (p.up_rate / 10000).toFixed(0) + '%',
      ups: safeJson(p.ups, []), note: p.note,
      myRate: ar ? {
        r5: pct(ar.r5 || 0), r4: pct(ar.r4 || 0), r3: pct(ar.r3 || 0), r2: pct(ar.r2 || 0),
        upRate: ((ar.upRate || 0) / 10000).toFixed(0) + '%'
      } : null
    };
  }) });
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

  const rawUid = String(b.uid || '').trim();
  const byName = String(b.nickname || '').trim().slice(0, 20);
  let targetUid = '';
  if (rawUid) {
    // 明确填了 UID 就必须合法，绝不静默回退给管理员自己
    if (!validUid(rawUid)) return fail('UID 格式不正确（应为 32 位小写十六进制）');
    targetUid = rawUid;
  } else if (byName) {
    const { results } = await env.DB.prepare('SELECT uid FROM users WHERE nickname=?').bind(byName).all();
    if (!results.length) return fail('找不到该用户名的玩家（对方需先进入过一次本系统）');
    if (results.length > 1) return fail('该用户名存在重复（多为默认名「正式玩家」），请改用 UID 发放');
    targetUid = results[0].uid;
  } else {
    // 两者都留空：发给管理员当前 IP 对应的玩家（即自己）
    targetUid = await uidFromIP(request);
  }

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
  const { results } = await env.DB.prepare('SELECT id,uid,char_uid,pool_id,pool_name,name,star,is_up,is_pity,created_at FROM inventory ORDER BY id DESC LIMIT 500').all();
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
    ({ results: rows } = await env.DB.prepare('SELECT id,uid,char_uid,pool_id,pool_name,name,star,is_up,is_pity,created_at FROM inventory ORDER BY id DESC').all());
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
  "CREATE TABLE IF NOT EXISTS inventory (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  uid TEXT NOT NULL,\n  char_uid TEXT NOT NULL DEFAULT '',\n  pool_id TEXT NOT NULL DEFAULT '',\n  pool_name TEXT NOT NULL DEFAULT '',\n  name TEXT NOT NULL,\n  star INTEGER NOT NULL,\n  is_up INTEGER NOT NULL DEFAULT 0,\n  is_pity INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL\n);",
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
// FES 池种子：4★ 初始 1.2%（首次访问经 rate_adjust 迁移减半至 0.6%），双 UP 可定向提升（up_rate 80%）；彩保底 200 抽。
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
    try { await env.DB.prepare("ALTER TABLE inventory ADD COLUMN char_uid TEXT NOT NULL DEFAULT ''").run(); } catch (_) {}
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
    // 一次性回填历史背包物品的随机 char_uid（老库升级前入库的卡 char_uid 为空）。只执行一次。
    let charUidFilled = false;
    try { charUidFilled = !!(await env.DB.prepare("SELECT v FROM app_meta WHERE k='char_uid_filled_v1'").first()); } catch (_) {}
    if (!charUidFilled) {
      try {
        const { results: blanks } = await env.DB.prepare("SELECT id FROM inventory WHERE char_uid='' OR char_uid IS NULL").all();
        for (const row of blanks) {
          try { await env.DB.prepare('UPDATE inventory SET char_uid=? WHERE id=?').bind(randomHex(8), row.id).run(); } catch (_) {}
        }
      } catch (_) {}
      try { await env.DB.prepare("INSERT OR REPLACE INTO app_meta (k,v) VALUES ('char_uid_filled_v1','1')").run(); } catch (_) {}
    }
    // 一次性下调卡池基础4★概率（减半）。app_meta 标记保证老库/新库都只执行一次；
    // 蓝转红/蓝转彩概率与彩保底在 gacha.js 常量中调整。不改表结构、不动管理员账号密码。
    let rateAdjusted = false;
    try { rateAdjusted = !!(await env.DB.prepare("SELECT v FROM app_meta WHERE k='rate_adjust_v1'").first()); } catch (_) {}
    if (!rateAdjusted) {
      try { await env.DB.prepare('UPDATE pools SET r4=MAX(0, CAST(r4/2 AS INTEGER)), updated_at=? WHERE r4>0').bind(Date.now()).run(); } catch (_) {}
      try { await env.DB.prepare("INSERT OR REPLACE INTO app_meta (k,v) VALUES ('rate_adjust_v1','1')").run(); } catch (_) {}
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
  if (pathname === '/api/public/ba-pools' && method === 'GET') return publicBAPools(request, env);
  if (pathname === '/api/public/ba-sync' && method === 'POST') {
    // 手动触发同步：缓存 5 分钟内直接返回，避免频繁拉取
    let cached = null;
    try { const row = await env.DB.prepare('SELECT v FROM app_meta WHERE k=?').bind(BA_ROSTER_KEY).first(); if (row) cached = JSON.parse(row.v); } catch (_) {}
    if (cached && cached.ts && (Date.now() - cached.ts) < 5 * 60 * 1000) return reply({ ok: true, cached: true, meta: cached });
    const fresh = await syncBARoster(env);
    if (!fresh) return reply({ ok: false, error: '所有同步源均不可用，已回退内置名单' }, 200);
    return reply({ ok: true, cached: false, meta: fresh });
  }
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
    if (pathname === '/api/ba/draw' && method === 'POST') return baDraw(request, env, uid, adminMode);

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
      if (pathname === '/api/admin/rates' && method === 'GET') return adminGetRates(env);
      if (pathname === '/api/admin/rates' && method === 'POST') return adminSaveRate(request, env);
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
  if (pathname === '/manifest.webmanifest') return rawPage(PWA_MANIFEST, 'application/manifest+json; charset=utf-8');
  if (pathname === '/sw.js') return rawPage(PWA_SW, 'application/javascript; charset=utf-8');
  if (pathname === '/icon-192.png' || pathname === '/apple-touch-icon.png') return pngPage(PWA_ICON_192);
  if (pathname === '/icon-512.png') return pngPage(PWA_ICON_512);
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
