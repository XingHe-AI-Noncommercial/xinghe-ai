import { randInt } from './crypto.js';

const PPM = 1000000;
const PITY_LIMIT = 100;

// 单抽：概率完全由服务端按卡池存储的 ppm 值计算，前端不参与任何计算。
// pity = 连续未抽到 UP 的抽数（旧版是"连续未出3★"，现在只在抽到 UP 时清零）。
// 是否清零由 roll() 依据"最终抽到的角色是否为 UP"决定，因为星级命中 UP 要看 is_up / selectedUp。
export function rollOne(pool, pity) {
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

export function roll(pool, count, pity, characters, selectedUp) {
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

// ppm → 前端展示字符串，前端只负责显示
export function pct(ppm) { return (ppm / 10000).toFixed(3) + '%'; }
export function ppmFromPct(value) {
  const m = String(value).trim().match(/^([\d.]+)\s*%$/);
  if (!m) throw new Error('概率格式应为 0.300% 这样的百分比');
  const ppm = Math.round(parseFloat(m[1]) * 10000);
  if (!Number.isFinite(ppm) || ppm < 0 || ppm > PPM) throw new Error('概率超出范围');
  return ppm;
}
