import { json, fail, DAILY, todayStartIso, safe } from '../_lib.js';

// GET /api/me?player_id=xxx —— 今日各互动已用 / 限额 / 剩余
async function _get({ env, request }) {
  const url = new URL(request.url);
  const player_id = (url.searchParams.get('player_id') || '').trim();
  if (!player_id || player_id.length > 64) return fail('缺少玩家标识');

  const dayStart = todayStartIso();
  const daily = {};
  let any = false;
  for (const kind of Object.keys(DAILY)) {
    const r = await env.DB.prepare(
      'SELECT COUNT(*) c FROM events WHERE player_id=? AND kind=? AND created_at>=?'
    ).bind(player_id, kind, dayStart).first();
    const used = r && r.c ? r.c : 0;
    daily[kind] = { used, limit: DAILY[kind], left: Math.max(0, DAILY[kind] - used) };
    if (used) any = true;
  }
  return json({ ok: true, used: any, daily });
}

export const onRequestGet = safe(_get);
