import { randInt } from './crypto.js';

const PPM = 1000000;
const PITY_LIMIT = 100;

// 单抽：概率完全由服务端按卡池存储的 ppm 值计算，前端不参与任何计算。
export function rollOne(pool, pity) {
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
export function applyTenPullGuarantee(results) {
  if (results.length !== 10) return results;
  if (results.every(r => r.star === 1)) {
    results[9] = { ...results[9], star: 2, guaranteed: true };
  }
  return results;
}

// 按角色权重在同星级内加权随机：管理员可调整每张卡的权重来改变抽到它的概率。
// weight<=0 的角色不会被抽到；若整组权重都为 0，则退化为均匀随机兜底。
function pickWeighted(chars) {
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

export function roll(pool, count, pity, characters, selectedUp) {
  const byStar = {};
  for (const c of characters) {
    (byStar[c.star] ||= []).push(c);
  }
  const ups = Array.isArray(pool.ups) ? pool.ups.map(x => x.name) : [];
  const sel = selectedUp ? String(selectedUp) : '';
  // 档案/周年庆池：玩家从两个 UP 中选一个，被选中的角色获得 up_rate 概率提升（定向 UP）
  const boost = Number(pool.up_rate) || 0;
  const out = [];
  let curPity = pity;
  for (let i = 0; i < count; i++) {
    const one = rollOne(pool, curPity);
    curPity = one.pity;
    const poolChars = byStar[one.star] || byStar[1];
    let ch;
    const selHit = sel && poolChars.some(c => c.name === sel);
    if (one.star === 4 && selHit && randInt(PPM) < boost) {
      // 定向 UP 命中：直接给玩家选中的那个 UP
      ch = poolChars.find(c => c.name === sel);
    } else {
      // 同星级内按管理员设置的权重抽取（权重影响所有玩家抽到各卡的概率）
      ch = pickWeighted(poolChars);
    }
    out.push({
      star: one.star,
      name: ch.name,
      isUp: one.star === 4 && ups.includes(ch.name) ? 1 : 0,
      selectedUp: sel && ch.name === sel ? 1 : 0,
      pityHit: !!one.pityHit
    });
  }
  if (count === 10) applyTenPullGuarantee(out);
  return { results: out, pity: curPity };
}

// ppm → 前端展示字符串，前端只负责显示
export function pct(ppm) { return (ppm / 10000).toFixed(3) + '%'; }
export function ppmFromPct(value) {
  const m = String(value).trim().match(/^([\d.]+)\s*%$/);
  if (!m) throw new Error('概率格式应为 0.300% 这样的百分比');
  const ppm = Math.round(parseFloat(m[1]) * 10000);
  if (!Number.isFinite(ppm) || ppm < 0 || ppm > PPM) throw new Error('概率超出范围');
  return ppm;
}
