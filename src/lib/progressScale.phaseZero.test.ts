/**
 * `progressScale` · 枚举阶段 0% 也要看得见条宽。
 *
 * 背景：后端现在会把 `remote: Enumerating objects: 12, done.` 这类**没有百分号**
 * 的行也上报成 tick（`percent: 0`）—— 那正是「点完拉取后最长的静默」。
 * 如果「枚举对象」的 overall 起点仍是 0，第一帧的条宽就是 0%，
 * 和「还没开始」在视觉上完全一样，这条改动就白做了。
 *
 * 同时必须保住：区间终点不变（枚举满格仍只到 8）、单调化不变、
 * 其他阶段的区间不变 —— 抬高起点不能顺手改了整张映射表。
 */
import { describe, expect, it } from 'vitest';

import { nextOverall, overallPercent } from './progressScale';
import type { GitProgress } from '../store';

const tick = (phase: string, percent: number, over: Partial<GitProgress> = {}): GitProgress => ({
  path: 'D:/a',
  kind: 'pull',
  phase,
  percent,
  detail: '',
  overall: 0,
  ...over,
});

describe('progressScale · 枚举 0% 时条宽非 0', () => {
  it('枚举对象 0% → overall ≥ 3（否则第一帧和「还没开始」一样）', () => {
    expect(overallPercent(tick('枚举对象', 0), 0)).toBeGreaterThanOrEqual(3);
  });

  it('抬高起点没有改终点：枚举 100% 仍只到 8', () => {
    expect(overallPercent(tick('枚举对象', 100), 0)).toBe(8);
  });

  it('其他阶段的区间不受影响（接收 50% 仍是 45，解析 100% 仍是 88）', () => {
    expect(overallPercent(tick('接收对象', 50), 0)).toBe(45);
    expect(overallPercent(tick('解析增量', 100), 0)).toBe(88);
    expect(overallPercent(tick('统计对象', 0), 0)).toBe(8);
  });

  it('跨阶段仍然只进不退：枚举 0%（3）→ 统计 0%（8）', () => {
    const atEnum = overallPercent(tick('枚举对象', 0), 0);
    const atCount = overallPercent(tick('统计对象', 0), atEnum);
    expect(atEnum).toBe(3);
    expect(atCount).toBe(8);
  });

  it('枚举阶段的抖动仍被单调化吃掉', () => {
    // 枚举从 0% 爬到 50% 再回退到 0%（同阶段重绘），条不能往回走
    const first = overallPercent(tick('枚举对象', 50), 0); // 3 + 5*0.5 = 5.5
    const back = overallPercent(tick('枚举对象', 0), first);
    expect(first).toBe(5.5);
    expect(back).toBe(5.5);
  });

  it('换一个操作时第一帧同样是 ≥3，不是 0', () => {
    const prev = tick('接收对象', 100, { path: 'D:/a', kind: 'pull' });
    prev.overall = 70;
    const next = tick('枚举对象', 0, { path: 'D:/b', kind: 'pull' });
    expect(nextOverall(next, prev)).toBeGreaterThanOrEqual(3);
  });
});
