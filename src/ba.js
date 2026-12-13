// 蔚蓝档案（Blue Archive）官方卡池模拟器 · 服务端抽卡逻辑
// 概率严格对齐官方：常驻/UP 池 3★3% / 2★18.5% / 1★78.5%（UP 3★0.7%）
//                   FES 池      3★6% / 2★18.5% / 1★75.5%
// 十连第 10 位保底 2★+；200 抽天井必得 UP。
// 学生名单自动同步自 SchaleDB（多源备用，见 BA_SOURCES），失败时回退内置名单。

import { randInt } from './crypto.js';

const PPM = 1000000;

export const BA_SERVERS = { cn: '国服', jp: '日服', global: '国际服' };

export const BA_RATES_TEXT = {
  normal: { r3: '3.000%', r2: '18.500%', r1: '78.500%', up: '0.700%' },
  fes: { r3: '6.000%', r2: '18.500%', r1: '75.500%', up: '0.700%' }
};

// 多个备用源（按顺序尝试）：GitHub 原始 → jsDelivr 镜像 → SchaleDB 官方站
export const BA_SOURCES = [
  'https://raw.githubusercontent.com/lonqie/SchaleDB/main/data/cn/students.min.json',
  'https://cdn.jsdelivr.net/gh/lonqie/SchaleDB@main/data/cn/students.min.json',
  'https://schaledb.com/data/cn/students.json'
];

// 内置兜底名单（多源全部失败时使用；按星级互不重叠）
export const BA_FALLBACK_ROSTER = {
  3: ['白子', '星野', '日奈', '阿露', '泉奈', '未花', '优香', '时', '爱丽丝', '柚子', '宫子', '美咲', '纱织', '日富美', '花子', '和纱', '千世', '瞬', '伊织', '晴奈'],
  2: ['睦月', '佳代子', '遥香', '春香', '芹香', '爱理', '铃美', '美冬', '千寻', '真白', '小玉', '明日奈'],
  1: ['辉夜', '小满', '千代', '静流', '心', '灯', '蕾', '妮露', '花', '柚']
};

// 把 SchaleDB 的 students 列表转换为按服务器 + 星级分组的名单。
// IsReleased = [日服, 国际服, 国服]（SchaleDB 约定）。
export function baBuildRoster(list) {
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
export function baRoll(kind, count, sparkBefore, roster, upName) {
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
export function baReveal(results) {
  const has3 = results.some(r => r.star >= 3);
  return { reveal: has3 ? 'gold' : 'blue', blueTransition: '', blueToGold: false, guaranteed: false };
}
