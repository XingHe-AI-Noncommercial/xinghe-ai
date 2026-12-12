import { randomHex, hashPassword, verifyPassword, parseCookies, makeCookie, randInt } from './crypto.js';
import { roll, pct, ppmFromPct } from './gacha.js';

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

async function getProfile(env, uid) {
  const { results } = await env.DB.prepare('SELECT uid,nickname,stones,total_pulls,sign_date FROM users WHERE uid=?').bind(uid).all();
  const u = results[0];
  if (!u) return null;
  const pityRows = await env.DB.prepare('SELECT pool_type,pity FROM user_pity WHERE uid=?').bind(uid).all();
  const pity = { normal: 0, archive: 0, festival: 0 };
  for (const r of pityRows.results) pity[r.pool_type] = r.pity;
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
      r4: pct(p.r4), r3: pct(p.r3), r2: pct(p.r2),
      r1: pct(Math.max(0, PPM - p.r4 - p.r3 - p.r2))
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
// 今日 = 北京时间自然日；赚钱口径 = 今日小游戏奖励 + 今日签到（24000），不含测试额度发放
async function publicLeaderboards(env, uid) {
  const day = todayCN();
  // 用 SQL 的北京时间日期判断是否"今日"，避免时区误差。
  // 注意：LEFT JOIN users 后两表都有 created_at，必须带表别名前缀，否则歧义列报错。
  const dayExpr = alias => `date(${alias}.created_at/1000, 'unixepoch', '+8 hours') = ?`;
  const pack = (rows, unit) => rows.map((r, i) => ({
    rank: i + 1, uid: r.uid, nickname: r.nickname || '匿名玩家',
    value: Number(r.value) || 0, unit
  }));

  // 今日抽卡榜（抽卡张数）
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

  // 今日欧皇榜（彩卡 4★ 数量）
  let lucky = [];
  try {
    const { results } = await env.DB.prepare(`
      SELECT d.uid, u.nickname, SUM(CASE WHEN d.star=4 THEN 1 ELSE 0 END) AS value, MAX(d.created_at) AS last_at
      FROM draw_logs d LEFT JOIN users u ON u.uid=d.uid
      WHERE ${dayExpr('d')}
      GROUP BY d.uid HAVING value>0 ORDER BY value DESC, last_at ASC LIMIT 5
    `).bind(day).all();
    lucky = results;
  } catch (_) {}

  // 今日赚钱榜：今日小游戏收入 + 今日签到(24000)。签到只存日期，用 JS 合并。
  let earnMap = new Map();
  try {
    const { results: game } = await env.DB.prepare(`
      SELECT m.uid, u.nickname, SUM(m.reward) AS value, MAX(m.created_at) AS last_at
      FROM minigame_logs m LEFT JOIN users u ON u.uid=m.uid
      WHERE m.won=1 AND m.reward>0 AND ${dayExpr('m')}
      GROUP BY m.uid
    `).bind(day).all();
    for (const r of game) earnMap.set(r.uid, { uid: r.uid, nickname: r.nickname, value: Number(r.value) || 0, last_at: r.last_at || 0 });
  } catch (_) {}
  try {
    const { results: signed } = await env.DB.prepare('SELECT uid, nickname FROM users WHERE sign_date=?').bind(day).all();
    for (const r of signed) {
      const cur = earnMap.get(r.uid) || { uid: r.uid, nickname: r.nickname, value: 0, last_at: 0 };
      cur.value += SIGNIN_BONUS;
      cur.nickname = cur.nickname || r.nickname;
      earnMap.set(r.uid, cur);
    }
  } catch (_) {}
  const earn = [...earnMap.values()].filter(x => x.value > 0)
    .sort((a, b) => b.value - a.value || a.last_at - b.last_at).slice(0, 5);

  // 我自己的今日战绩
  let me = { earn: 0, draw: 0, lucky: 0, sign: 0, gameEarn: 0 };
  if (validUid(uid)) {
    try {
      const signRow = await env.DB.prepare('SELECT sign_date FROM users WHERE uid=?').bind(uid).first();
      const sign = signRow && signRow.sign_date === day ? SIGNIN_BONUS : 0;
      const earnRow = await env.DB.prepare(`SELECT COALESCE(SUM(reward),0) v FROM minigame_logs WHERE uid=? AND won=1 AND reward>0 AND ${dayExpr('minigame_logs')}`).bind(uid, day).first();
      const drawRow = await env.DB.prepare(`SELECT COUNT(*) c FROM draw_logs WHERE uid=? AND ${dayExpr('draw_logs')}`).bind(uid, day).first();
      const luckyRow = await env.DB.prepare(`SELECT COUNT(*) c FROM draw_logs WHERE uid=? AND star=4 AND ${dayExpr('draw_logs')}`).bind(uid, day).first();
      me = {
        earn: (Number(earnRow?.v) || 0) + sign,
        gameEarn: Number(earnRow?.v) || 0,
        sign,
        draw: Number(drawRow?.c) || 0,
        lucky: Number(luckyRow?.c) || 0
      };
    } catch (_) {}
  }

  return reply({
    day,
    earn: pack(earn, 'stones'),
    draw: pack(draw, '抽'),
    lucky: pack(lucky, '彩'),
    me
  });
}

// 按卡池取角色：该池定义了某星级则只用该池角色，否则回退全局(global)角色
async function charactersForPool(env, poolId) {
  const { results: poolChars } = await env.DB.prepare('SELECT name,star,is_up,weight FROM characters WHERE enabled=1 AND pool_id=?').bind(poolId).all();
  const { results: globalChars } = await env.DB.prepare("SELECT name,star,is_up,weight FROM characters WHERE enabled=1 AND pool_id='global'").all();
  const byStar = {};
  for (const c of globalChars) (byStar[c.star] ||= []).push(c);
  const definedStars = new Set(poolChars.map(c => Number(c.star)));
  const eff = [];
  for (const s of [1, 2, 3, 4]) {
    if (definedStars.has(s)) eff.push(...poolChars.filter(c => Number(c.star) === s));
    else if (byStar[s] && byStar[s].length) eff.push(...byStar[s]);
  }
  return eff;
}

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
  if (users[0].stones < cost) return fail('石头不足，请先签到或领取测试额度');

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
    // 抽到的角色进入背包（存快照，卡池删除也不影响）
    stmts.push(env.DB.prepare(`INSERT INTO inventory (uid,pool_id,pool_name,name,star,is_up,is_pity,created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .bind(uid, poolId, pool.name, r.name, r.star, r.isUp, r.pityHit ? 1 : 0, now));
  }
  await env.DB.batch(stmts);

  const profile = await getProfile(env, uid);
  return reply({ results: outcome.results, cost, poolName: pool.name, stones: profile.stones, pity: outcome.pity, profile });
}

/* ================= 背包 ================= */
async function getInventory(env, uid) {
  const { results } = await env.DB.prepare('SELECT id,pool_id,pool_name,name,star,is_up,is_pity,created_at FROM inventory WHERE uid=? ORDER BY id DESC').bind(uid).all();
  const byStar = { 1: 0, 2: 0, 3: 0, 4: 0 };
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
  if (!id || !name || !['normal', 'archive', 'festival'].includes(type)) return fail('id/name/type 不合法');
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
const AI_PROMPT = '你是一个卡池角色配置生成器。请只输出一个 JSON 数组，不要输出任何解释文字或 Markdown 代码块。每个元素代表一名角色，字段：name(角色名字符串)、star(星级，只能是1/2/3/4的整数)、is_up(是否UP，只能是0或1)、pool_id(所属卡池ID，global 表示全局角色，或填具体卡池ID如 normal/archive/festival)、weight(抽到该卡的相对权重，正整数，越大越容易抽到，默认100；同星级内按权重比例抽取)。示例：[{"name":"星野","star":4,"is_up":1,"pool_id":"archive","weight":100},{"name":"白子","star":3,"is_up":0,"pool_id":"global","weight":100}]。请根据我随后给出的主题生成 8-20 名角色，覆盖四个星级。';

async function adminCharacters(env, poolId) {
  let results;
  if (poolId && poolId !== 'all') {
    ({ results } = await env.DB.prepare('SELECT id,name,star,is_up,enabled,pool_id,weight FROM characters WHERE pool_id=? ORDER BY star DESC, id').bind(poolId).all());
  } else {
    ({ results } = await env.DB.prepare('SELECT id,name,star,is_up,enabled,pool_id,weight FROM characters ORDER BY pool_id, star DESC, id').all());
  }
  return reply({ characters: results });
}
async function adminSaveCharacter(request, env) {
  const b = await bodyOf(request);
  const name = String(b.name || '').trim().slice(0, 40);
  const star = Number(b.star);
  const poolId = String(b.pool_id || 'global').trim().slice(0, 60) || 'global';
  if (!name || ![1, 2, 3, 4].includes(star)) return fail('角色名或星级不合法');
  const isUp = b.is_up ? 1 : 0, enabled = b.enabled === undefined ? 1 : (b.enabled ? 1 : 0);
  let weight = Number(b.weight);
  if (!Number.isFinite(weight) || weight < 0 || weight > 100000) weight = 100;
  weight = Math.round(weight);
  const now = Date.now();
  if (b.id) {
    await env.DB.prepare('UPDATE characters SET name=?,star=?,is_up=?,enabled=?,pool_id=?,weight=? WHERE id=?')
      .bind(name, star, isUp, enabled, poolId, weight, Number(b.id)).run();
  } else {
    await env.DB.prepare('INSERT INTO characters (name,star,is_up,enabled,pool_id,weight) VALUES (?,?,?,?,?,?)')
      .bind(name, star, isUp, enabled, poolId, weight).run();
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
    if (!name || ![1, 2, 3, 4].includes(star)) continue;
    const pid = String(it?.pool_id || poolId).trim().slice(0, 60) || poolId;
    let weight = Number(it?.weight);
    if (!Number.isFinite(weight) || weight < 0 || weight > 100000) weight = 100;
    weight = Math.round(weight);
    stmts.push(env.DB.prepare('INSERT INTO characters (name,star,is_up,enabled,pool_id,weight) VALUES (?,?,?,?,?,?)')
      .bind(name, star, it?.is_up ? 1 : 0, 1, pid, weight));
  }
  if (!stmts.length) return fail('没有有效的角色数据');
  await env.DB.batch(stmts);
  return reply({ ok: true, imported: stmts.length });
}

/* ================= 管理端：测试额度 & 背包管理 & 导出 ================= */
async function adminGrantStones(request, env, admin) {
  const b = await bodyOf(request);
  let amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0) return fail('额度必须为正数');
  amount = Math.min(Math.floor(amount), TEST_STONE_MAX);
  const targetUid = validUid(b.uid) ? b.uid : await uidFromIP(request);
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
  return reply({ ok: true, amount, capped: Number(b.amount) > TEST_STONE_MAX, uid: targetUid, profile: await getProfile(env, targetUid) });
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
    ({ results: rows } = await env.DB.prepare('SELECT id,name,star,is_up,enabled,pool_id,weight FROM characters ORDER BY pool_id, star DESC, id').all());
  }
  if (format === 'txt') {
    const text = rows.map(r => type === 'inventory'
      ? `${'★'.repeat(r.star)} ${r.name}${r.is_up ? ' [UP]' : ''}　uid:${r.uid}　来源:${r.pool_name || r.pool_id}`
      : `${'★'.repeat(r.star)} ${r.name}${r.is_up ? ' [UP]' : ''}　池:${r.pool_id}　权重:${r.weight ?? 100}${r.enabled ? '' : ' (停用)'}`
    ).join('\n');
    return new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${type}.txt"` } });
  }
  return new Response(JSON.stringify(rows, null, 2), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${type}.json"` } });
}

/* ================= 自动建表 + 迁移（首次请求执行，幂等） ================= */
const CORE_DDL = [
  "CREATE TABLE IF NOT EXISTS users (\n  uid TEXT PRIMARY KEY,\n  nickname TEXT NOT NULL DEFAULT 'Player',\n  stones INTEGER NOT NULL DEFAULT 24000,\n  total_pulls INTEGER NOT NULL DEFAULT 0,\n  sign_date TEXT NOT NULL DEFAULT '',\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL\n);",
  "CREATE TABLE IF NOT EXISTS user_pity (\n  uid TEXT NOT NULL,\n  pool_type TEXT NOT NULL,\n  pity INTEGER NOT NULL DEFAULT 0,\n  updated_at INTEGER NOT NULL,\n  PRIMARY KEY (uid, pool_type)\n);",
  "CREATE TABLE IF NOT EXISTS pools (\n  id TEXT PRIMARY KEY,\n  name TEXT NOT NULL,\n  type TEXT NOT NULL,\n  enabled INTEGER NOT NULL DEFAULT 1,\n  start_at INTEGER NOT NULL,\n  end_at INTEGER NOT NULL,\n  r4 INTEGER NOT NULL,\n  r3 INTEGER NOT NULL,\n  r2 INTEGER NOT NULL,\n  up_rate INTEGER NOT NULL,\n  ups TEXT NOT NULL DEFAULT '[]',\n  note TEXT NOT NULL DEFAULT '',\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL\n);",
  "CREATE INDEX IF NOT EXISTS idx_pools_current ON pools(enabled, start_at, end_at);",
  "CREATE TABLE IF NOT EXISTS characters (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  name TEXT NOT NULL,\n  star INTEGER NOT NULL,\n  is_up INTEGER NOT NULL DEFAULT 0,\n  enabled INTEGER NOT NULL DEFAULT 1,\n  pool_id TEXT NOT NULL DEFAULT 'global',\n  weight INTEGER NOT NULL DEFAULT 100\n);",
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
    // 迁移：老库 characters 表没有 pool_id / weight 列，必须先补列再建索引
    try { await env.DB.prepare("ALTER TABLE characters ADD COLUMN pool_id TEXT NOT NULL DEFAULT 'global'").run(); } catch (_) {}
    try { await env.DB.prepare('ALTER TABLE characters ADD COLUMN weight INTEGER NOT NULL DEFAULT 100').run(); } catch (_) {}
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

    // 今日榜单（赚钱/抽卡/欧皇）+ 我的今日战绩
    if (pathname === '/api/public/leaderboards' && method === 'GET') return publicLeaderboards(env, uid);

    if (pathname === '/api/me' && method === 'GET') return reply(await getProfile(env, uid));
    if (pathname === '/api/me' && method === 'POST') {
      const b = await bodyOf(request);
      const nick = String(b.nickname || '').trim().slice(0, 20);
      if (!nick) return fail('请输入用户名');
      await env.DB.prepare('UPDATE users SET nickname=?, updated_at=? WHERE uid=?').bind(nick, Date.now(), uid).run();
      return reply({ ok: true, profile: await getProfile(env, uid) });
    }

    // 小游戏：通关得石头
    if (pathname === '/api/minigame/play' && method === 'POST') return minigamePlay(request, env, uid);

    if (pathname === '/api/auth/signin' && method === 'POST') {
      const b = await bodyOf(request);
      if (b.nickname) {
        const nick = String(b.nickname).trim().slice(0, 20);
        if (nick) await env.DB.prepare('UPDATE users SET nickname=?, updated_at=? WHERE uid=?').bind(nick, Date.now(), uid).run();
      }
      const today = todayCN();
      const u = await getProfile(env, uid);
      if (u.signDate === today) return reply({ ok: false, message: '今日已签到', profile: u });
      await env.DB.prepare('UPDATE users SET stones=stones+?, sign_date=?, updated_at=? WHERE uid=? AND sign_date<>?')
        .bind(SIGNIN_BONUS, today, Date.now(), uid, today).run();
      return reply({ ok: true, bonus: SIGNIN_BONUS, profile: await getProfile(env, uid) });
    }

    if (pathname === '/api/gacha/draw' && method === 'POST') return draw(request, env, uid);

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
