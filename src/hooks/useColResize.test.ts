// @vitest-environment jsdom
/**
 * 列宽拖动的**纯逻辑**（min 钳制），jsdom 没有布局，拖动本身只能手测。
 */
import { describe, expect, it } from 'vitest';

import { clampWidth, maxWidthOf, minWidthOf } from './useColResize';

describe('clampWidth / minWidthOf', () => {
  it('描述列最小 180，哈希 / 作者 / 时间最小 64，泳道最小 40', () => {
    expect(minWidthOf('desc')).toBe(180);
    expect(minWidthOf('hash')).toBe(64);
    expect(minWidthOf('author')).toBe(64);
    expect(minWidthOf('time')).toBe(64);
    expect(minWidthOf('graph')).toBe(40);
  });

  it('时间列可拖且没有上限（拖宽走横向滚动）', () => {
    expect(clampWidth(80, 40, 'time')).toBe(120);
    expect(clampWidth(80, -500, 'time')).toBe(64);
    expect(maxWidthOf('time')).toBe(Number.POSITIVE_INFINITY);
  });

  it('正常拖动按位移增长', () => {
    expect(clampWidth(240, 30, 'desc')).toBe(270);
    expect(clampWidth(92, -10, 'hash')).toBe(82);
    expect(clampWidth(66, 20, 'graph')).toBe(86);
  });

  it('低于最小宽 → 钳到最小宽', () => {
    expect(clampWidth(240, -200, 'desc')).toBe(180);
    expect(clampWidth(92, -80, 'hash')).toBe(64);
    expect(clampWidth(110, -500, 'author')).toBe(64);
    expect(clampWidth(66, -100, 'graph')).toBe(40);
  });

  it('泳道列有 320 上限（拖太宽会把提交信息挤没）', () => {
    expect(maxWidthOf('graph')).toBe(320);
    expect(clampWidth(300, 400, 'graph')).toBe(320);
  });

  it('其它列没有上限（超宽走横向滚动）', () => {
    expect(maxWidthOf('desc')).toBe(Number.POSITIVE_INFINITY);
    expect(maxWidthOf('hash')).toBe(Number.POSITIVE_INFINITY);
    expect(clampWidth(200, 5000, 'desc')).toBe(5200);
  });

  it('结果取整（不产生小数像素）', () => {
    expect(clampWidth(240.4, 10.3, 'desc')).toBe(251);
  });
});
