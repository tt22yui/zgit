/**
 * `hooks/commitStuff.ts` 单测（v0.3.17 · 计划第 26 条）。
 *
 * 这些数字**全部来自原型**，而且每一条都能说出「改坏了会怎样」：
 * 摞的位置错了会压住输入框里的文案 / 盖死「全部暂存」；扇开少了 6 张卡看起来像 1 张；
 * 终态缩放大了会在页签上留一块方块；`flyCount` 与捆上的数字混了会谎报文件数。
 */
import { describe, expect, it } from 'vitest';

import {
  COMMIT_T,
  fanOffset,
  FILE_CARD,
  fileCardBox,
  flightPlan,
  flyCountOf,
  isMessageWrapped,
  MAX_FLY,
  needsBundle,
  pileHitsHead,
  planMs,
  raisePileAbove,
  rowsToDim,
  tabCentre,
} from '../commitStuff';
import { DOCK as DOCK_T } from '../motionDock';

/** 停留时长与统一聚集点那份常量的关系：提交**刻意**更慢（仪式感），不是抄错。 */
const DOCK_HOLD = DOCK_T.hold;

/**
 * 摞的锚点现在由 `hooks/motionDock.ts` 的 `dockAnchor` 给（底部消息提示正上方），
 * 这里只固定一个「窗口 1200×800、无消息」的位置，用来钉 `raisePileAbove` 那条兜底。
 * 视口 800 → 宿主下沿 756 → 预留一条 44 → 顶边 712 → 中心 712−12−14 = 686。
 */
const DOCK = { x: 600, y: 686 };

describe('raisePileAbove · 不许盖住「未暂存」组头', () => {
  it('3 个文件、组头在摞上方时不动（两者不相干）', () => {
    // 摞的扇开顶 = 686 − 14 − 2×3 = 666，所以组头底边要在 666 之上
    const head = { left: 464, top: 600, width: 409, height: 24 };
    expect(pileHitsHead(DOCK, head, 3)).toBe(false);
    expect(raisePileAbove(DOCK, head, 3)).toEqual(DOCK);
  });

  it('判据含扇开高度：3 个文件时组头压到摞顶边也会触发', () => {
    // 组头 650~674，与扇开顶 666 相交 —— 这正是「差一点就压住」的那种
    const head = { left: 464, top: 650, width: 409, height: 24 };
    expect(pileHitsHead(DOCK, head, 3)).toBe(true);
  });

  it('10 个文件、摞长到组头高度时整摞抬到组头之上（留 22px 倾角余量）', () => {
    const pile = { x: 600, y: 686 };
    // 摞高 = (10−1)×3 + 28 = 55 → 顶边 686−14−27 = 645，组头在 640~664 → 相交
    const head = { left: 464, top: 640, width: 409, height: 24 };
    expect(pileHitsHead(pile, head, 10)).toBe(true);
    const raised = raisePileAbove(pile, head, 10);
    expect(raised.x).toBe(600);
    expect(raised.y).toBe(640 - 22);
  });

  it('抬升只动 y，不动 x（水平位置由消息提示的居中决定，与组头无关）', () => {
    const pile = { x: 515, y: 686 };
    const head = { left: 464, top: 660, width: 409, height: 24 };
    expect(raisePileAbove(pile, head, 10).x).toBe(515);
  });
});

describe('扇开与卡片盒', () => {
  it('卡片 200×28，布局位置以摞为中心', () => {
    const box = fileCardBox({ x: 560, y: 342 });
    expect(box).toEqual({ left: 560 - 100, top: 342 - 14 });
    expect(FILE_CARD).toEqual({ w: 200, h: 28 });
  });

  it('扇开：左右各 2.5px、每张上错 3px、按序号转 ±1.1°', () => {
    expect(fanOffset(0, 3)).toEqual({ ox: -2.5, oy: 0, rot: -1.1 });
    expect(fanOffset(1, 3)).toEqual({ ox: 2.5, oy: -3, rot: 0 });
    expect(fanOffset(2, 3)).toEqual({ ox: -2.5, oy: -6, rot: 1.1 });
    // 6 张时第一张与最后一张对称（不是全都往一边倒）
    expect(fanOffset(0, 6).rot + fanOffset(5, 6).rot).toBeCloseTo(0, 10);
  });
});

describe('flightPlan · 两段目的地', () => {
  const pile = { x: 560, y: 342 };

  it('A → 「历史」页签：400ms，终态 sx 由页签高度推出来', () => {
    // 第 10 条落地后页签高 40 → sx = min(.20, 20/200) = .10？不，20/200 = .10
    const plan = flightPlan('tab', pile, { left: 700, top: 10, width: 74, height: 40 });
    expect(plan.dur).toBe(COMMIT_T.stuffTab);
    // (40/2)/200 = .10 → 被 0.20 之上限夹住，取 .10
    expect(plan.sx).toBeCloseTo(0.1, 10);
    expect(plan.sy).toBe(0.06);
    expect(plan.sxMid).toBe(0.42);
    expect(plan.dx).toBe(700 + 37 - 560);
    expect(plan.dy).toBe(10 + 20 - 342);
  });

  it('B → 推送按钮中心：340ms，中段比 A 更窄（要横穿 ~400px）', () => {
    const plan = flightPlan('push', pile, { left: 878, top: 8, width: 96, height: 40 });
    expect(plan.dur).toBe(COMMIT_T.stuffPush);
    expect(plan.sxMid).toBe(0.36);
    expect(plan.sx).toBe(0.18);
    expect(plan.lx).toBe(0.72);
    expect(plan.dx).toBe(878 + 48 - 560);
  });

  it('位移按落点中心算，不是落点左上角', () => {
    const plan = flightPlan('tab', pile, { left: 700, top: 10, width: 80, height: 40 });
    expect(plan.dx).toBe(700 + 40 - pile.x);
  });
});

describe('flyCountOf / planMs · 封顶与时长', () => {
  it('10 个文件只飞 8 张，捆上仍标真实总数（这里只管飞几张）', () => {
    expect(flyCountOf(3)).toBe(3);
    expect(flyCountOf(8)).toBe(8);
    expect(flyCountOf(10)).toBe(MAX_FLY);
    expect(flyCountOf(0)).toBe(0);
    expect(flyCountOf(-2)).toBe(0);
    expect(flyCountOf(2.7)).toBe(2);
  });

  it('A 支时长随文件数增长（3 < 6 < 10），整体落在 2.0~2.5s 的「仪式」量级', () => {
    const three = planMs('tab', 3);
    const six = planMs('tab', 6);
    const ten = planMs('tab', 10);
    expect(three).toBeLessThan(six);
    expect(six).toBeLessThan(ten);
    // 2026-11-27 调慢：3 个文件 2.03s / 10 个文件 2.42s（停留 240→460 是主体）
    expect(three).toBeGreaterThan(1900);
    expect(ten).toBeLessThan(2500);
  });

  it('仪式感主要来自「停留」：提交比同步类动作（DOCK.hold）慢一档，这是刻意的', () => {
    expect(COMMIT_T.hold).toBeGreaterThan(DOCK_HOLD);
    // 3 条与 2 条只差一张卡的错峰，停留不变
    expect(planMs('tab', 3) - planMs('tab', 2)).toBe(COMMIT_T.stagger);
  });

  it('B 支比 A 支短在飞行段（同文件数），但因为接推送，整体更长', () => {
    // B 到「可再次交互」= planMs('push', n) + 推送那一段（由真实 IPC 决定，不在本函数）
    expect(planMs('push', 6)).toBeLessThan(planMs('tab', 6) + COMMIT_T.tabRow);
  });

  it('11 个文件与 10 个文件同长（第 9 张起不飞）', () => {
    expect(planMs('tab', 10)).toBe(planMs('tab', 20));
  });
});

/*
 * 单条分支（v0.3.17 收口）：规范原话「聚集到某处（**如果是一条则没有此步骤**），
 * 并短暂停留」。一条时没有聚团 / 建捆 / 停留那三段，只剩一段直飞 —— 时长公式必须
 * 跟着分叉，否则按钮会在动画早就结束后还禁用几百毫秒（或反过来提前解锁）。
 */
describe('needsBundle / 单条时长', () => {
  it('只有「多于一条」才建捆', () => {
    expect(needsBundle(0)).toBe(false);
    expect(needsBundle(1)).toBe(false);
    expect(needsBundle(2)).toBe(true);
    expect(needsBundle(10)).toBe(true);
  });

  it('单条 = 按下 + 一段直飞（+ A 支那 120ms 的历史行呼吸）', () => {
    // 直飞已经把它送进目的地了，所以**没有**第二段「压入」
    expect(planMs('tab', 1)).toBe(COMMIT_T.press + COMMIT_T.singleFly + COMMIT_T.tabRow);
    expect(planMs('push', 1)).toBe(COMMIT_T.press + COMMIT_T.singleFly);
  });

  it('单条明显短于多条（两条以上仍在千毫秒量级）', () => {
    expect(planMs('tab', 1)).toBeLessThan(planMs('tab', 2));
    expect(planMs('push', 1)).toBeLessThan(planMs('push', 2));
    expect(planMs('tab', 2)).toBeGreaterThan(1000);
    // 直飞必须比「聚团 + 压入」两段短，否则「没有聚集步骤」就白省了
    expect(COMMIT_T.singleFly).toBeLessThan(COMMIT_T.gather + COMMIT_T.stuffTab);
  });
});

describe('tabCentre / rowsToDim', () => {
  it('页签落点取中心（宽度随字号变，必须实测）', () => {
    expect(tabCentre({ left: 700, top: 10, width: 74, height: 40 })).toEqual({ x: 737, y: 30 });
  });

  it('淡成占位的行是**全部**暂存行，不只是有卡片那 8 行', () => {
    expect(rowsToDim(10)).toHaveLength(10);
    expect(rowsToDim(0)).toEqual([]);
  });
});

/*
 * 折行判定（v0.3.17 · 计划第 26 条的收口）。
 *
 * 这条判据决定「演不演」：折行时卡片左缘的物理上限不够，任何压入路径都会切到
 * 第二行，所以按 C14③ 直接不演。判错了两个方向都疼 —— 误判成折行会让每一次
 * 多行文案的提交都白丢动效；漏判则会把卡片切进第二行（第 26 条那个已知上限）。
 */
describe('isMessageWrapped · 输入框是否折行', () => {
  it('滚动内容比可视区高 → 折行', () => {
    expect(isMessageWrapped(90, 42)).toBe(true);
    // 1px 是给亚像素取整留的余量，越过它才算真的多了一行
    expect(isMessageWrapped(43.5, 42)).toBe(true);
    expect(isMessageWrapped(44, 42)).toBe(true);
  });

  it('单行（相等，或只差取整余量内的不到 1px）→ 不算折行', () => {
    expect(isMessageWrapped(42, 42)).toBe(false);
    // Chromium 偶发返回 41.6 / 41.4 这类值：差 0.2 不该被当成折行
    expect(isMessageWrapped(42.2, 42)).toBe(false);
    expect(isMessageWrapped(43, 42)).toBe(false);
  });

  it('量不到（clientHeight ≤ 0 / NaN）时返回 false：那种情况由几何检查负责降级', () => {
    expect(isMessageWrapped(90, 0)).toBe(false);
    expect(isMessageWrapped(90, -1)).toBe(false);
    expect(isMessageWrapped(Number.NaN, 42)).toBe(false);
    expect(isMessageWrapped(90, Number.NaN)).toBe(false);
  });
});
