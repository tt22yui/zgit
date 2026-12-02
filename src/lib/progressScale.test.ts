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

describe('progressScale · 跨阶段不倒退', () => {
  it('阶段内线性插值到区间', () => {
    // 接收对象占 20-70：50% → 20 + 50*0.5 = 45
    expect(overallPercent(tick('接收对象', 50), 0)).toBe(45);
    // 解析增量占 70-88：100% → 88
    expect(overallPercent(tick('解析增量', 100), 0)).toBe(88);
  });

  /*
   * 这条是整个模块存在的理由：`Receiving objects` 走满之后，
   * `Resolving deltas` 会从 0% 重新开始。直接透传的话，进度条会从 70 掉回 70
   * —— 看起来像「满了又归零」。映射之后它应该是继续往前。
   */
  it('接收 100% → 解析 0% 时条不归零', () => {
    const atReceiveEnd = overallPercent(tick('接收对象', 100), 0); // 70
    const atResolveStart = overallPercent(tick('解析增量', 0), atReceiveEnd);
    expect(atReceiveEnd).toBe(70);
    expect(atResolveStart).toBe(70); // 起步就在 70，不退
  });

  it('同一阶段的缓冲抖动被单调化吃掉', () => {
    const first = overallPercent(tick('接收对象', 60), 0); // 50
    const jitter = overallPercent(tick('接收对象', 40), first); // 本该 40
    expect(first).toBe(50);
    expect(jitter).toBe(50); // 保持 50，不退回 40
  });

  it('认不出的阶段退回 percent，但仍受单调约束', () => {
    expect(overallPercent(tick('Frobnicating objects', 30), 0)).toBe(30);
    expect(overallPercent(tick('Frobnicating objects', 10), 30)).toBe(30);
  });

  it('换一个操作（path / kind 变了）从头算，不继承上一轮', () => {
    const prev = tick('接收对象', 100, { path: 'D:/a', kind: 'pull' });
    prev.overall = 70;
    const next = tick('接收对象', 10, { path: 'D:/b', kind: 'pull' });
    expect(nextOverall(next, prev)).toBe(25); // 20 + 50*0.1，不是 max(70, 25)
    const otherKind = tick('写入对象', 10, { path: 'D:/a', kind: 'push' });
    expect(nextOverall(otherKind, prev)).toBe(25);
  });

  it('阶段内百分比越界也被夹住', () => {
    // 接收对象占 20-70：满格也只到 70，不是 100（后面还有解析和检出）
    expect(overallPercent(tick('接收对象', 999), 0)).toBe(70);
    // 负数按 0 处理 → 落在区间起点
    expect(overallPercent(tick('接收对象', -5), 0)).toBe(20);
  });
});
