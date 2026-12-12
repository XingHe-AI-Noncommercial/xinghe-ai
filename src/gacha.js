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

/* ============ 签名预告光色 + 蓝转红 / 蓝转彩（BA 风格） ============
 * 签名阶段背景光色预示本轮结果：
 *   gold（彩光）= 本轮有 4★/5★；blue（蓝光）= 本轮无高星。
 * 蓝转场：签名先给蓝光，签完字后仍有概率"翻盘"：
 *   - 蓝转红（red）：翻盘出 4★（红卡）
 *   - 蓝转彩（gold）：翻盘出 5★（彩卡 / 限定）
 * 保底：累计抽数每跨过一个 100 的倍数，必触发一次蓝转彩（最高级，5★）。
 * 说明：蓝转场属额外赠送，不改 roll 已算好的 pity（不重置、不计保底）。
 */
const BTR_RATE = 180000;   // 蓝转红概率 18%（翻盘 4★）
const BTG_RATE = 70000;    // 蓝转彩概率 7%（翻盘 5★）， rarer
const BTG_STEP = 100;      // 每 100 抽必出一次蓝转彩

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
export function decideReveal(results, characters, pool, totalBefore) {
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
    if (r < BTG_RATE) blueTransition = upgradeLast(results, characters, pool, 'gold');       // 彩 7%
    else if (r < BTG_RATE + BTR_RATE) blueTransition = upgradeLast(results, characters, pool, 'red'); // 红 18%
  }
  return { reveal, blueTransition, blueToGold: blueTransition === 'gold', guaranteed };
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
