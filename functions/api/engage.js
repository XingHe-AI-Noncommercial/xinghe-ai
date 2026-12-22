import { json, fail, DAILY, KINDS, todayStartIso, isVoteOpen, isFastVote, isBannedNow, safe } from '../_lib.js';

// POST /api/engage —— 播放 / 点赞 / 收藏 / 投币（每人每天限额）
// body: { track_id, player_id, kind: 'play'|'like'|'collect'|'coin' }
async function _post({ env, request }) {
  let body;
  try { body = await request.json(); } catch { return fail('无效请求'); }
  const track_id = String(body.track_id || '').trim();
  const player_id = String(body.player_id || '').trim();
  const kind = String(body.kind || '').trim();
  if (!KINDS.includes(kind)) return fail('无效互动类型');
  if (!player_id || player_id.length > 64) return fail('缺少玩家标识');

  const track = await env.DB.prepare('SELECT id,status,vote_banned,vote_ban_until FROM tracks WHERE id=?').bind(track_id).first();
  if (!track) return fail('曲目不存在', 404);
  if (track.status !== 'approved') return fail('曲目尚未上架', 403);
  if (isBannedNow(track.vote_banned, track.vote_ban_until)) return json({ ok: false, banned: true, error: '该曲目因违规无法投稿' }, 403);

  // 投票开关：关闭时所有互动（含播放）禁止
  if (!(await isVoteOpen(env))) {
    return json({ ok: false, vote_closed: true, error: '投票已关闭' }, 403);
  }

  const dayStart = todayStartIso();
  const usedRow = await env.DB.prepare(
    'SELECT COUNT(*) c FROM events WHERE player_id=? AND kind=? AND created_at>=?'
  ).bind(player_id, kind, dayStart).first();
  const used = usedRow && usedRow.c ? usedRow.c : 0;
  const limit = DAILY[kind];
  if (used >= limit) {
    return json({ ok: false, limited: true, used, limit, error: '今日额度已用完' }, 429);
  }

  const now = new Date().toISOString();
  const mult = isFastVote() ? 3 : 1;
  try {
    await env.DB.prepare('INSERT INTO events(track_id,player_id,kind,created_at,mult) VALUES(?,?,?,?,?)')
      .bind(track_id, player_id, kind, now, mult).run();
  } catch (e) {
    // 兼容：迁移 0006 未跑（缺 mult 列）时退回不含 mult 的插入
    await env.DB.prepare('INSERT INTO events(track_id,player_id,kind,created_at) VALUES(?,?,?,?)')
      .bind(track_id, player_id, kind, now).run();
  }
  await env.DB.prepare('INSERT OR IGNORE INTO players(id,created_at) VALUES(?,?)').bind(player_id, now).run();

  return json({ ok: true, used: used + 1, limit, left: limit - used - 1, mult: isFastVote() ? 3 : 1 });
}

export const onRequestPost = safe(_post);
