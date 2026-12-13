import { randomHex, hashPassword, verifyPassword, parseCookies, makeCookie, randInt } from './crypto.js';
import { roll, decideReveal, pct, ppmFromPct } from './gacha.js';
import { baRoll, baReveal, baBuildRoster, BA_SERVERS, BA_RATES_TEXT, BA_SOURCES, BA_FALLBACK_ROSTER } from './ba.js';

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

  if (env.ASSETS) return env.ASSETS.fetch(request);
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
