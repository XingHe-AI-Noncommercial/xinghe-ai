import { randomHex, hashPassword, verifyPassword, parseCookies, makeCookie } from './crypto.js';
import { roll, pct, ppmFromPct } from './gacha.js';

const PPM = 1000000;
const DEFAULT_STONES = 24000;
const SIGNIN_BONUS = 24000;
const DRAW_COST = { 1: 120, 10: 1200 };
const ADMIN_COOKIE = 'ba_admin_session';
const USER_COOKIE = 'ba_uid';
// 内置默认管理员校验：兼容线上数据库尚未初始化/种子不一致的情况
const DEFAULT_ADMIN_USER = 'admin';
const DEFAULT_ADMIN_HASH = 'pbkdf2$100000$8019eab352008b086765e7b087f56723$182adce78f3f2c3b7555e75e3815000e7d6d78b1f4e27fc4e799644174cc6f25';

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

async function adminLogin(request, env) {
  const b = await bodyOf(request);
  const username = String(b.username || '');
  const password = String(b.password || '');
  const { results } = await env.DB.prepare('SELECT id,username,password_hash FROM admins WHERE username=?').bind(username).all();
  const dbOk = results.length && (await verifyPassword(password, results[0].password_hash));
  // 数据库无此管理员、或哈希不匹配时，回退校验内置默认凭据；用户改过密码后仍以数据库为准。
  const defaultOk = username === DEFAULT_ADMIN_USER && (await verifyPassword(password, DEFAULT_ADMIN_HASH));
  if (!dbOk && !defaultOk) return fail('账号或密码错误', 401);
  // 数据库里没有 admin 记录时补建一条，保证 session 外键与改密流程正常。
  let adminId = results.length ? results[0].id : null;
  if (!adminId) {
    await env.DB.prepare('INSERT INTO admins (id,username,password_hash,created_at) VALUES (1,?,?,0)')
      .bind(DEFAULT_ADMIN_USER, DEFAULT_ADMIN_HASH).run();
    adminId = 1;
  }
  const token = randomHex(32);
  await env.DB.prepare('INSERT INTO admin_sessions (token,admin_id,expires_at) VALUES (?,?,?)')
    .bind(token, adminId, Date.now() + 86400 * 7 * 1000).run();
  return reply({ ok: true, username: username }, 200,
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

    // 管理端接口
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
