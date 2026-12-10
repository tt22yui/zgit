// @vitest-environment jsdom
/**
 * `hooks/pullStuff.ts` 单测（v0.3.17 · 计划第 27 条）。
 *
 * 三条路线的难点全在几何与顺序上，而 jsdom 量不出像素 —— 只能在这里钉死：
 * 落点 y 怎么随 index 长、页签徽标为什么必须绝对定位、卡片缩放为什么是 28%/6%、
 * 飞行中段为什么要抬弧、以及「只演新来的」这条差集规则。
 */
import { describe, expect, it } from 'vitest';

import {
  badgeAnchor,
  CARD_SCALE,
  centreOf,
  collapseRow,
  flyFrames,
  freshItems,
  freshLog,
  landRow,
  landingY,
  planMs,
  PULL_T,
  ROW_H,
  routeFor,
  rowCardPlan,
  TAB_SCALE,
  tabCardPlan,
  tagCardPlan,
  tagLandingY,
} from '../pullStuff';

describe('landingY · 落一条、插一条、长一条', () => {
  it('第 i 条落在「列表顶 + i×行高 + 半个行高」', () => {
    expect(landingY(200, 0)).toBe(217); // 列表顶 200 + 半行高 17（行高 34）
    expect(landingY(200, 1)).toBe(251);
    expect(landingY(200, 2)).toBe(285);
    // 三条各自的落点正好隔一行，落地时上面那条已经占住了位置
    expect(landingY(200, 2) - landingY(200, 1)).toBe(ROW_H);
  });

  it('行高可由调用方覆盖（万一以后 --row-h 变了，公式不用改）', () => {
    expect(landingY(100, 1, 40)).toBe(160);
  });
});

describe('tagLandingY · 标签列的落点', () => {
  it('顶部往下 14px 起，每片间隔 26px（原型实测值）', () => {
    expect(tagLandingY(300, 0)).toBe(314);
    expect(tagLandingY(300, 1)).toBe(340);
  });
});

describe('badgeAnchor · 徽标必须绝对定位', () => {
  it('锚在页签右上角内侧（内联会把页签撑宽，飞行目标中途就漂）', () => {
    const tab = { left: 700, top: 8, width: 74, height: 40 };
    expect(badgeAnchor(tab)).toEqual({ x: 768, y: 14 });
  });
});

describe('routeFor · 焦点在不在历史', () => {
  it('历史视图且列表可见 → 落行；否则飞页签', () => {
    expect(routeFor('history', true)).toBe('list');
    // 历史视图但列表被滚没了 / 还没渲染 → 不往一个看不见的位置飞
    expect(routeFor('history', false)).toBe('tab');
    expect(routeFor('changes', true)).toBe('tab');
    expect(routeFor('conflict', true)).toBe('tab');
  });
});

describe('卡片缩放与飞行帧', () => {
  const from = { x: 900, y: 20 };
  const to = { x: 400, y: 300 };

  it('列表路线：整行缩到 28%，落定前放大回 1', () => {
    const plan = rowCardPlan(from, to, 0);
    expect(plan.fromScale).toBe(CARD_SCALE);
    expect(plan.toScale).toBe(1);
    expect(plan.fadeEnd).toBe(false);
  });

  it('页签路线：更小起手 + 更小终态 + 结束淡出', () => {
    const plan = tabCardPlan(from, to, 0);
    expect(plan.fromScale).toBeCloseTo(0.16, 10);
    expect(plan.toScale).toBe(TAB_SCALE);
    expect(plan.fadeEnd).toBe(true);
    // 奇偶交替的旋转：几条一起飞时读成「一把撒出去」，不是整齐平移
    expect(tabCardPlan(from, to, 0).rot).toBeLessThan(0);
    expect(tabCardPlan(from, to, 1).rot).toBeGreaterThan(0);
  });

  it('标签路线：保持原尺寸跑完全程（落成标签片）', () => {
    const plan = tagCardPlan(from, to, 0);
    expect(plan.toScale).toBe(1);
    expect(plan.fadeEnd).toBe(false);
  });

  it('弧顶随 index 抬高：顺序读得出来', () => {
    expect(rowCardPlan(from, to, 0).arc).toBe(56);
    expect(rowCardPlan(from, to, 3).arc).toBe(56 + 18);
  });

  it('四帧：起点缩着透明 → 12% 亮起 → 62% 抬弧 → 终点落定', () => {
    const frames = flyFrames(rowCardPlan(from, to, 0));
    expect(frames).toHaveLength(4);
    expect(frames[0]?.opacity).toBe(0);
    expect(frames[0]?.offset).toBe(0);
    expect(frames[1]?.opacity).toBe(1);
    expect(frames[1]?.offset).toBe(0.12);
    expect(frames[2]?.offset).toBe(0.62);
    expect(String(frames[3]?.transform)).toContain('scale(1.000)');
    expect(frames[3]?.opacity).toBe(1);
  });

  it('淡出路线：终点帧 opacity 为 0（进页签 / 进标签列要消失）', () => {
    const frames = flyFrames(tabCardPlan(from, to, 0));
    expect(frames[3]?.opacity).toBe(0);
  });
});

describe('planMs · 三条路线的总时长', () => {
  it('列表路线多条：与条数解耦（v0.4.9 改「一束展开」后不再随 n 线性增长）', () => {
    // 单条仍然是「直飞」，比多条短
    expect(planMs('list', 1)).toBeLessThan(planMs('list', 3));
    // 3 条与 10 条只差那一层很薄的展开错峰（10ms/片），不再是 150ms/条
    expect(planMs('list', 10) - planMs('list', 3)).toBeLessThan(120);
    // 上限之外不再增长（MAX_SPREAD 封顶）
    expect(planMs('list', 40)).toBe(planMs('list', 16));
    expect(planMs('list', 0)).toBe(PULL_T.press + PULL_T.lead + PULL_T.flyRow + PULL_T.tailRow);
  });

  it('页签 / 标签路线仍随条数增长，且各自留着尾巴', () => {
    expect(planMs('tab', 1)).toBeLessThan(planMs('tab', 3));
    expect(planMs('tags', 2)).toBeGreaterThan(0);
  });
});

describe('freshItems · 只演新来的', () => {
  it('按 key 取差集，保持「最新在最前」的顺序', () => {
    const before = [{ hash: 'a' }, { hash: 'b' }];
    const after = [{ hash: 'c' }, { hash: 'a' }, { hash: 'b' }];
    expect(freshItems(before, after, (item) => item.hash)).toEqual([{ hash: 'c' }]);
  });

  it('没有新增时返回空数组（这一轮不演）', () => {
    const same = [{ hash: 'a' }];
    expect(freshItems(same, same, (item) => item.hash)).toEqual([]);
  });

  it('标签路线同理（按名字取差集）', () => {
    expect(freshItems(['v1'], ['v2', 'v1'], (name) => name)).toEqual(['v2']);
  });
});

/* ==========================================================================
   freshLog · 锚点法（v1.2.6）
   纯差集在「列表还在加载」时会把整页历史当成刚拉回来的，这里逐条钉住
   ========================================================================== */
describe('freshLog · 只认 HEAD 之上的提交', () => {
  /** 拉取后读到的一整页历史（最新在最前） */
  const page = [{ hash: 'n2' }, { hash: 'n1' }, { hash: 'old-head' }, { hash: 'h1' }, { hash: 'h2' }];

  it('列表还在加载（before 为空）时，只演 HEAD 之上的那几条，不是整页', () => {
    expect(freshLog([], page, 'old-head')).toEqual([{ hash: 'n2' }, { hash: 'n1' }]);
  });

  it('一条都没带回来（HEAD 就在最顶上）→ 空数组，这一轮不演', () => {
    expect(freshLog([], page, 'n2')).toEqual([]);
  });

  it('正常增量与差集口径一致', () => {
    expect(freshLog(['old-head', 'h1'], page, 'old-head')).toEqual([{ hash: 'n2' }, { hash: 'n1' }]);
  });

  it('锚点找不到（变基 / force push 改写了 hash）→ 退回差集', () => {
    expect(freshLog(['h1', 'h2'], page, 'gone')).toEqual([
      { hash: 'n2' },
      { hash: 'n1' },
      { hash: 'old-head' },
    ]);
  });

  it('快照完全不可信（HEAD 与历史都没到手）→ 一条都不演', () => {
    expect(freshLog([], page, null)).toEqual([]);
  });
});

/* ==========================================================================
   落行（第 28 条复用）：jsdom 里只能验「样式与类写对了」，长高本身要真机
   ========================================================================== */
describe('collapseRow / landRow · 共用落行工具', () => {
  function makeRow(): HTMLElement {
    const row = document.createElement('div');
    row.className = 'hist-row';
    document.body.appendChild(row);
    return row;
  }

  it('collapseRow 记下原高度并压成 0（恢复时用记下的值，不写死 30）', () => {
    const row = makeRow();
    collapseRow(row);
    expect(row.style.height).toBe('0px');
    expect(row.style.opacity).toBe('0');
    expect(row.dataset.landHeight).toBe(String(ROW_H)); // jsdom 量不到高度 → 回落 ROW_H
    row.remove();
  });

  it('landRow 长回记下的高度、加 is-landed + is-fresh，并把内联高度清掉（交给 CSS）', async () => {
    const row = makeRow();
    collapseRow(row);
    const timers: number[] = [];
    landRow(row, false, timers);
    expect(row.style.height).toBe(`${ROW_H}px`);
    expect(row.style.opacity).toBe('1');
    expect(row.className).toContain('is-landed');
    expect(row.className).toContain('is-fresh');
    // 定时器登记在调用方的表里：卸载时必须能一起清掉
    expect(timers).toHaveLength(2);
    timers.forEach((id) => window.clearTimeout(id));
    row.remove();
  });

  it('reduced-motion：直接到终态（不留内联高度、只加 is-landed）', () => {
    const row = makeRow();
    collapseRow(row);
    landRow(row, true);
    expect(row.style.height).toBe('');
    expect(row.className).toContain('is-landed');
    expect(row.className).not.toContain('is-fresh');
    row.remove();
  });
});

describe('centreOf', () => {
  it('取矩形中心（三条路线的按钮起点都用它）', () => {
    expect(centreOf({ left: 10, top: 20, width: 96, height: 40 })).toEqual({ x: 58, y: 40 });
  });
});
