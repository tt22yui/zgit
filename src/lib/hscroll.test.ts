/**
 * `wheelToScrollX` 单测（v0.4.5）。
 *
 * 这个函数同时被主窗口仓库标签条（`.rt-scroll`）和对比窗口标签条（`.diff-tabs`）使用，
 * 三条「不接管」的判定各自都能单独坏掉，所以逐条钉住：
 * 溢出阈值（含 1px 亚像素容差）、触控板 `deltaX`、`deltaY === 0`，以及 `deltaMode` 折算。
 */
import { describe, expect, it } from 'vitest';

import { wheelToScrollX, type ScrollableX } from './hscroll';

/** 造一个「溢出 / 不溢出」由参数说了算的滚动容器替身。 */
function box(scrollWidth: number, clientWidth: number, scrollLeft = 0): ScrollableX {
  return { scrollWidth, clientWidth, scrollLeft };
}

/** 一次滚轮（默认像素模式、纯竖向）。 */
function wheel(deltaY: number, extra: Partial<{ deltaX: number; deltaMode: number }> = {}) {
  return { deltaX: 0, deltaY, deltaMode: 0, ...extra };
}

describe('wheelToScrollX', () => {
  it('溢出时把竖向滚轮折成横向位移，并返回「已接管」', () => {
    const el = box(600, 200, 0);
    expect(wheelToScrollX(el, wheel(120))).toBe(true);
    expect(el.scrollLeft).toBe(120);
    // 连续滚是累加，不是每次从 0 起算
    wheelToScrollX(el, wheel(40));
    expect(el.scrollLeft).toBe(160);
  });

  it('向上滚 → 负方向（夹到 0 是浏览器的事，这里只负责给对符号）', () => {
    const el = box(600, 200, 100);
    wheelToScrollX(el, wheel(-30));
    expect(el.scrollLeft).toBe(70);
  });

  it('没有溢出 → 不接管，scrollLeft 原地不动', () => {
    const el = box(200, 200, 0);
    expect(wheelToScrollX(el, wheel(120))).toBe(false);
    expect(el.scrollLeft).toBe(0);
  });

  it('差 1px 也算「刚好铺满」→ 不接管（亚像素缩放下会多出 0.x）', () => {
    const el = box(201, 200, 0);
    expect(wheelToScrollX(el, wheel(120))).toBe(false);
    expect(el.scrollLeft).toBe(0);
  });

  it('差 2px 就接管（阈值是 1，不是「有差就劫持」）', () => {
    const el = box(202, 200, 0);
    expect(wheelToScrollX(el, wheel(10))).toBe(true);
    expect(el.scrollLeft).toBe(10);
  });

  it('带 deltaX（触控板横滑）→ 不接管，避免双倍速', () => {
    const el = box(600, 200, 0);
    expect(wheelToScrollX(el, wheel(0, { deltaX: 60 }))).toBe(false);
    expect(el.scrollLeft).toBe(0);
  });

  it('deltaY 为 0（纯纵向无位移）→ 不接管', () => {
    const el = box(600, 200, 0);
    expect(wheelToScrollX(el, wheel(0))).toBe(false);
    expect(el.scrollLeft).toBe(0);
  });

  it('deltaMode = 1（行）按 16px 折算', () => {
    const el = box(600, 200, 0);
    wheelToScrollX(el, wheel(3, { deltaMode: 1 }));
    expect(el.scrollLeft).toBe(48);
  });

  it('deltaMode = 2（页）同样按格折算，不会因为「页」把一格算成 0', () => {
    const el = box(600, 200, 0);
    wheelToScrollX(el, wheel(2, { deltaMode: 2 }));
    expect(el.scrollLeft).toBe(32);
  });
});
