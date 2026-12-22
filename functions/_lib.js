// 曲目投稿 · 音乐大厅 —— 共享工具与业务逻辑
// 规则：每次点击 = 1 万该互动（显示值）；总分直接累加，不乘系数
// 1播放=10000 · 1点赞=20000 · 1收藏=30000 · 1投币=40000
// 总分 = 播放次数×10000 + 点赞次数×20000 + 收藏次数×30000 + 投币次数×40000

export const UNIT = { play: 10000, like: 20000, collect: 30000, coin: 40000, cheer: 10000, stick: 20000, fire: 30000 };
export const WEIGHT = { play: 1, like: 1, collect: 1, coin: 1, cheer: 1, stick: 1, fire: 1 };
export const COUNT_UNIT = 10000;  // 每 1 次互动 = 1 万次该互动
export const DAILY = { play: 10, like: 5, collect: 3, coin: 1, cheer: 10, stick: 5, fire: 3 };
export const KINDS = ['play', 'like', 'collect', 'coin', 'cheer', 'stick', 'fire'];
export const TOP_N = 20;

// 快速投票：每天北京时间 12:00–12:02，所有道具得分 ×3
export function isFastVote() {
  const n = new Date();
  const min = ((n.getUTCHours() + 8) % 24) * 60 + n.getUTCMinutes();
  return min >= 720 && min < 722;
}

export function json(data, status = 200, cookie = null) {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  if (cookie) headers.append('set-cookie', cookie);
  return new Response(JSON.stringify(data), { status, headers });
}
export function fail(message, status = 400) {
  return json({ ok: false, error: message }, status);
}

const KEYMAP = { play: 'plays', like: 'likes', collect: 'collects', coin: 'coins', cheer: 'cheer', stick: 'stick', fire: 'fire' };
export function pointsOf(o) {
  let p = 0;
  for (const k of KINDS) p += (o[KEYMAP[k]] || 0) * UNIT[k] * WEIGHT[k];
  return p;
}

// ---- 周计算（周一 00:00 UTC 为一周起点） ----
export function mondayStart(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const day = d.getUTCDay();               // 0=周日..6=周六
  const diff = day === 0 ? -6 : 1 - day;   // 到本周一的天数
  d.setUTCDate(d.getUTCDate() + diff);
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}
export function addDays(iso, days) {
  const d = new Date(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString();
}
export function todayStartIso() {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

// ---- 历史周结算：把当前周之前、尚未结算的周写入 weekly_stats ----
export async function settle(env) {
  const cur = mondayStart(new Date().toISOString());
  const firstRow = await env.DB.prepare('SELECT MIN(created_at) m FROM events WHERE created_at < ?').bind(cur).first();
  const doneRows = await env.DB.prepare('SELECT DISTINCT week_start FROM weekly_stats').all();
  const done = new Set((doneRows.results || []).map(r => r.week_start));
  if (firstRow && firstRow.m) {
    let w = mondayStart(firstRow.m);
    while (w && w < cur) {
      if (!done.has(w)) {
        const end = addDays(w, 7);
        const agg = await env.DB.prepare(
          `SELECT track_id,
             SUM(CASE WHEN kind='play' THEN mult ELSE 0 END) plays,
             SUM(CASE WHEN kind='like' THEN mult ELSE 0 END) likes,
             SUM(CASE WHEN kind='collect' THEN mult ELSE 0 END) collects,
             SUM(CASE WHEN kind='coin' THEN mult ELSE 0 END) coins,
             SUM(CASE WHEN kind='cheer' THEN mult ELSE 0 END) cheer,
             SUM(CASE WHEN kind='stick' THEN mult ELSE 0 END) stick,
             SUM(CASE WHEN kind='fire' THEN mult ELSE 0 END) fire
           FROM events
           WHERE created_at >= ? AND created_at < ?
           GROUP BY track_id`
        ).bind(w, end).all();
        let arr = (agg.results || []).map(r => ({
          track_id: r.track_id,
          plays: r.plays || 0, likes: r.likes || 0,
          collects: r.collects || 0, coins: r.coins || 0,
          cheer: r.cheer || 0, stick: r.stick || 0, fire: r.fire || 0,
          points: pointsOf({ plays: r.plays || 0, likes: r.likes || 0, collects: r.collects || 0, coins: r.coins || 0, cheer: r.cheer || 0, stick: r.stick || 0, fire: r.fire || 0 }),
        }));
        arr.sort((a, b) => b.points - a.points);
        for (let i = 0; i < arr.length; i++) {
          const rank = arr[i].points > 0 ? i + 1 : null;
          await env.DB.prepare(
            `INSERT INTO weekly_stats(track_id,week_start,plays,likes,collects,coins,cheer,stick,fire,points,rank)
             VALUES(?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(track_id,week_start) DO UPDATE SET
               plays=excluded.plays, likes=excluded.likes, collects=excluded.collects,
               coins=excluded.coins, cheer=excluded.cheer, stick=excluded.stick, fire=excluded.fire,
               points=excluded.points, rank=excluded.rank`
          ).bind(arr[i].track_id, w, arr[i].plays, arr[i].likes, arr[i].collects, arr[i].coins, arr[i].cheer, arr[i].stick, arr[i].fire, arr[i].points, rank).run();
        }
        done.add(w);
      }
      w = addDays(w, 7);
    }
  }
  return cur;
}

// ---- 本周聚合（实时，来自 events） ----
export async function thisWeekAgg(env, weekStart) {
  const end = addDays(weekStart, 7);
  const agg = await env.DB.prepare(
    `SELECT track_id,
       SUM(CASE WHEN kind='play' THEN mult ELSE 0 END) plays,
       SUM(CASE WHEN kind='like' THEN mult ELSE 0 END) likes,
       SUM(CASE WHEN kind='collect' THEN mult ELSE 0 END) collects,
       SUM(CASE WHEN kind='coin' THEN mult ELSE 0 END) coins,
       SUM(CASE WHEN kind='cheer' THEN mult ELSE 0 END) cheer,
       SUM(CASE WHEN kind='stick' THEN mult ELSE 0 END) stick,
       SUM(CASE WHEN kind='fire' THEN mult ELSE 0 END) fire
     FROM events
     WHERE created_at >= ? AND created_at < ?
     GROUP BY track_id`
  ).bind(weekStart, end).all();
  const map = {};
  for (const r of agg.results || []) {
    map[r.track_id] = {
      plays: r.plays || 0, likes: r.likes || 0,
      collects: r.collects || 0, coins: r.coins || 0,
      cheer: r.cheer || 0, stick: r.stick || 0, fire: r.fire || 0,
      points: pointsOf({ plays: r.plays || 0, likes: r.likes || 0, collects: r.collects || 0, coins: r.coins || 0, cheer: r.cheer || 0, stick: r.stick || 0, fire: r.fire || 0 }),
    };
  }
  return map;
}

// ---- 管理员认证：签名密钥直接用 ADMIN_PASSWORD，只需配置这一个 Secret ----
export async function readBody(request) {
  try { return await request.json(); } catch { return null; }
}

export function cookieValue(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function base64Url(bytes) {
  let binary = '';
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function hmac(value, secret) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64Url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)));
}

export async function makeAdminCookie(env) {
  if (!env.ADMIN_PASSWORD) throw new Error('后台密码未配置：请在 Pages 设置 Secrets 中添加 ADMIN_PASSWORD。');
  const expiry = String(Math.floor(Date.now() / 1000) + 12 * 60 * 60);
  const token = `${expiry}.${await hmac(expiry, env.ADMIN_PASSWORD)}`;
  return `xh_admin=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200`;
}

export async function isAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const token = cookieValue(request, 'xh_admin');
  if (!token) return false;
  const dot = token.indexOf('.');
  if (dot < 1) return false;
  const expiry = token.slice(0, dot);
  if (!/^\d+$/.test(expiry) || Number(expiry) < Math.floor(Date.now() / 1000)) return false;
  const expected = await hmac(expiry, env.ADMIN_PASSWORD);
  const actual = token.slice(dot + 1);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// ---- 站点设置 ----
export async function getSetting(env, key) {
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind(key).first();
  return r ? r.value : null;
}
export async function setSetting(env, key, value) {
  await env.DB.prepare(
    "INSERT INTO settings(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at"
  ).bind(key, String(value), new Date().toISOString()).run();
}
export async function isVoteOpen(env) {
  return (await getSetting(env, 'vote_open')) !== '0';
}


// 统一错误处理：DB 未绑定 / 表不存在等异常 → 返回 JSON 500，而不是非 JSON 的 500
export function safe(handler) {
  return async (ctx) => {
    try {
      if (!ctx.env || !ctx.env.DB) {
        return fail('数据库未连接：请在 Pages Settings → Functions → D1 database bindings 添加绑定，变量名填 DB，然后重新部署', 503);
      }
      return await handler(ctx);
    }
    catch (e) { return fail((e && e.message) || '内部错误', 500); }
  };
}

// ---- 共享榜单计算：本周聚合 + 排名 + 周环比/升降/在榜/最高（大厅与管理端通用） ----
export async function boardRows(env) {
  const cur = await settle(env);
  const prev = addDays(cur, -7);
  const agg = await thisWeekAgg(env, cur);
  const tracks = (await env.DB.prepare('SELECT * FROM tracks').all()).results || [];
  const rows = tracks.map(t => ({ ...t, ...(agg[t.id] || { plays: 0, likes: 0, collects: 0, coins: 0, points: 0 }) }));
  rows.forEach(r => { r.points = r.points + (r.adjust_points || 0); });
  // 禁票曲目不参与本周排名（管理端仍可查看/管理）
  const normal = rows.filter(r => !r.vote_banned);
  const bannedRows = rows.filter(r => !!r.vote_banned);
  normal.sort((a, b) => b.points - a.points || String(a.created_at).localeCompare(String(b.created_at)));
  let rank = 0;
  normal.forEach((r) => { if (r.points > 0) r.week_rank = ++rank; else r.week_rank = null; });
  bannedRows.forEach((r) => { r.week_rank = null; });
  rows.length = 0;
  rows.push(...normal, ...bannedRows);
  const prevRows = (await env.DB.prepare('SELECT track_id, points, rank FROM weekly_stats WHERE week_start=?').bind(prev).all()).results || [];
  const prevMap = new Map(prevRows.map(r => [r.track_id, r]));
  const histRows = (await env.DB.prepare('SELECT track_id, COUNT(*) c, MIN(rank) m FROM weekly_stats WHERE rank IS NOT NULL AND rank<=? GROUP BY track_id').bind(TOP_N).all()).results || [];
  const histMap = new Map(histRows.map(r => [r.track_id, r]));
  for (const r of rows) {
    const last = prevMap.get(r.id);
    const lastPoints = last ? last.points : 0;
    const lastRank = last ? last.rank : null;
    const pct = lastPoints > 0 ? Math.round(((r.points - lastPoints) / lastPoints) * 100) : (r.points > 0 ? 100 : 0);
    const hist = histMap.get(r.id);
    r.weeks_on = (hist && hist.c ? hist.c : 0) + 1;
    r.best_rank = hist && hist.m ? Math.min(hist.m, r.week_rank || Infinity) : r.week_rank;
    let change;
    if (r.points === 0) change = 'none';
    else if (lastRank === null) change = 'new';
    else if (r.week_rank < lastRank) change = 'up';
    else if (r.week_rank > lastRank) change = 'down';
    else change = 'same';
    r.last_rank = lastRank;
    r.week_change_pct = pct;
    r.change = change;
    r.rank = r.week_rank;
    r.ord = r.week_rank;
  }
  return { cur, prev, rows };
}
