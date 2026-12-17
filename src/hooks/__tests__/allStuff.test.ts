// @vitest-environment jsdom
/**
 * `hooks/allStuff.ts` 单测（v0.3.17 · 计划第 28 条）。
 *
 * 一对多动效最容易错的是「单位」：获取更新的单位是**分支**，推送所有的单位是
 * 「一摞提交 + 几片标签」。单位错了，动作画得再顺也是谎话 —— 这里把单位与几何钉死。
 */
import { describe, expect, it } from 'vitest';

import {
  ALL_T,
  branchAnchor,
  branchesToFly,
  bundlePlungeFrames,
  chipCountOf,
  chipFrames,
  listLeftAnchor,
  planPushMs,
  planUpdateMs,
  pruneFrames,
  singleRowFrames,
  tagChipFrames,
} from '../allStuff';

describe('branchesToFly · 已经同步的分支不飞', () => {
  const branches = [
    { name: 'main', behind: 3, isCurrent: true },
    { name: 'feature', behind: 0, isCurrent: false },
    { name: 'docs', behind: 2, isCurrent: false },
  ];

  it('只飞「落后上游 > 0」的分支（让它飞一趟等于谎报一次操作）', () => {
    expect(branchesToFly(branches).map((branch) => branch.name)).toEqual(['main', 'docs']);
  });

  it('全同步时一枚都不飞，计数为 0（这一轮不演）', () => {
    const synced = branches.map((branch) => ({ ...branch, behind: 0 }));
    expect(chipCountOf(synced)).toBe(0);
  });

  it('当前分支也在里面 —— 它落定后要把列表撑开', () => {
    expect(branchesToFly(branches)[0]?.isCurrent).toBe(true);
  });
});

describe('落点几何', () => {
  it('当前分支落在列表**左端**（不是行中心：行有七八百像素宽，中心会显得飘在右上）', () => {
    expect(listLeftAnchor({ left: 100, top: 200, width: 780, height: 400 })).toEqual({
      x: 204,
      y: 215,
    });
  });

  it('侧栏分支落在自己那行的中心', () => {
    expect(branchAnchor({ left: 0, top: 100, width: 240, height: 24 })).toEqual({ x: 120, y: 112 });
  });
});

describe('飞行帧', () => {
  it('胶囊：.34 起手 → 抬弧 → 落定回到 1，奇偶交替 ±2°', () => {
    const frames = chipFrames(500, -300, 0);
    expect(frames).toHaveLength(4);
    expect(String(frames[0]?.transform)).toContain('scale(0.34)');
    expect(frames[0]?.opacity).toBe(0);
    expect(frames[2]?.offset).toBe(0.62);
    // 62% 处抬弧：y = dy×0.58 − arc（用 dy=100 反推成 32，好断言）
    const arcFrame = chipFrames(0, 100, 0)[2];
    expect(String(arcFrame?.transform)).toContain(`translate(0.00px,${(100 * 0.58 - ALL_T.chipArc).toFixed(2)}px)`);
    expect(String(frames[3]?.transform)).toContain('scale(1)');
    expect(String(chipFrames(0, 0, 1)[2]?.transform)).toContain('rotate(2deg)');
  });

  it('轻收：只轻缩到 .98、**不降透明**（v1.2.12 不再「黑一下」），且不隐藏', () => {
    const frames = pruneFrames(10, -6);
    expect(frames).toHaveLength(2);
    expect(frames[0]?.opacity).toBe(1);
    expect(String(frames[1]?.transform)).toContain('scale(0.98)');
    expect(frames[1]?.opacity).toBe(1);
  });

  it('捆压入：中段 .9/.7，终态压扁成 .6/.08 并淡出', () => {
    const frames = bundlePlungeFrames(400, -200);
    expect(String(frames[1]?.transform)).toContain('scale(0.9,0.7)');
    expect(String(frames[2]?.transform)).toContain('scale(0.6,0.08)');
    expect(frames[2]?.opacity).toBe(0);
  });

  it('标签片：全程保持原尺寸（62% 处是 .46×2≈.92），贴近按钮才收进去', () => {
    const frames = tagChipFrames(-300, -200, 0);
    expect(String(frames[0]?.transform)).toContain('scale(1)');
    expect(String(frames[2]?.transform)).toContain('scale(0.92)');
    expect(String(frames[3]?.transform)).toContain('scale(0.46)');
    expect(frames[3]?.opacity).toBe(0);
  });
});

describe('planUpdateMs / planPushMs · 规模', () => {
  it('更新：3 条 ≈1.5s、6 条更长（实测 1.54s / 1.83s 同量级）', () => {
    const three = planUpdateMs(2, 3);
    const six = planUpdateMs(2, 6);
    expect(three).toBeLessThan(six);
    expect(three).toBeGreaterThan(1100);
    expect(six).toBeLessThan(2200);
  });

  it('更新：分支越多、错峰越多', () => {
    expect(planUpdateMs(1, 3)).toBeLessThan(planUpdateMs(4, 3));
  });

  it('推送：标签越多越长，单标签时落在 1.4s 量级（v1.2.12 轻收缩短后 ≈1.38s）', () => {
    const one = planPushMs(1);
    expect(one).toBeGreaterThan(1300);
    expect(one).toBeLessThan(1800);
    expect(planPushMs(3)).toBeGreaterThan(one);
  });

  it('推送：只有一条提交时没有「轻收 + 站住 + 压入」三段（单条直飞）', () => {
    // 规范：「聚集到某处（如果是一条则没有此步骤）」→ 只剩一段直飞 + 标签段
    expect(planPushMs(1, 1)).toBe(ALL_T.singleFly + ALL_T.tagFly + ALL_T.tail);
    expect(planPushMs(1, 1)).toBeLessThan(planPushMs(1));
    // `commits` 默认 2 = 多条：既有调用与既有数字都不许变
    expect(planPushMs(1, 2)).toBe(planPushMs(1));
  });
});

describe('singleRowFrames · 单条推送', () => {
  it('起点就是那一行（0,0、透明），终点落进按钮并压扁淡出', () => {
    const frames = singleRowFrames(-300, -200);
    expect(frames).toHaveLength(4);
    expect(String(frames[0]?.transform)).toContain('translate(0px,0px)');
    expect(frames[0]?.opacity).toBe(0);
    expect(String(frames[3]?.transform)).toContain('translate(-300.00px,-200.00px)');
    expect(String(frames[3]?.transform)).toContain('scale(0.2,0.08)');
    expect(frames[3]?.opacity).toBe(0);
  });
});
