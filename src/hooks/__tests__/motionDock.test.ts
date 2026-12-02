/**
 * `hooks/motionDock.ts` 单测（三段式的第②段：统一聚集点）。
 *
 * 这些数字每一条都能说出「改坏了会怎样」：
 * - 聚集点没居中 → 五个动作各自歪一边，统一就没意义；
 * - 没预留那条 toast 的高度 → 结果消息一弹出来就压在摞上（用户原话：「不要和消息提示重叠」）；
 * - `gap` 归零 → 有消息时摞贴着消息的边，看起来还是叠着。
 */
import { describe, expect, it } from 'vitest';

import {
  bundleAt,
  DOCK,
  dockPoint,
  gatherFrames,
  stackOffset,
  TOAST_HOST_BOTTOM,
  toastTop,
} from '../motionDock';

/** 视口 1200×800。 */
const VIEWPORT = { width: 1200, height: 800 };

describe('toastTop · 消息提示的顶边（按预测位置算）', () => {
  it('空宿主：下沿再让出一条 toast 的高度', () => {
    const empty = { left: 600, top: 800 - TOAST_HOST_BOTTOM, width: 0, height: 0 };
    expect(toastTop(empty, VIEWPORT.height)).toBe(800 - TOAST_HOST_BOTTOM - DOCK.reserve);
  });

  it('有消息时也**不读**宿主 top：位置只取决于视口与预留高度', () => {
    const withToast = { left: 520, top: 700, width: 160, height: 36 };
    expect(toastTop(withToast, VIEWPORT.height)).toBe(800 - TOAST_HOST_BOTTOM - DOCK.reserve);
  });

  it('toast 消失后位置不变（这一条是 v0.4.10 的全部理由）', () => {
    // 宿主「正在显示一条 36px 的 toast」vs「已经空掉」—— 两种情况必须算出同一个顶边，
    // 否则那条 toast 3.5s 后自己消失时，已经站住的那一摞会突然悬空。
    const showing = { left: 520, top: 800 - TOAST_HOST_BOTTOM - 36, width: 160, height: 36 };
    const gone = { left: 600, top: 800 - TOAST_HOST_BOTTOM, width: 0, height: 0 };
    expect(toastTop(showing, VIEWPORT.height)).toBe(toastTop(gone, VIEWPORT.height));
  });

  it('预留高度放下限：reserveH 小于 DOCK.reserve 时仍按 reserve 留', () => {
    expect(toastTop(null, VIEWPORT.height, 20)).toBe(800 - TOAST_HOST_BOTTOM - DOCK.reserve);
  });

  it('双行 toast（60px）传进来时按实测高度预留，不会压到消息上', () => {
    const double = { left: 520, top: 800 - TOAST_HOST_BOTTOM - 60, width: 220, height: 60 };
    expect(toastTop(double, VIEWPORT.height, 60)).toBe(800 - TOAST_HOST_BOTTOM - 60);
    // 与「旧口径」（有消息时取 host.top）的差必须 ≤ 16：够保守，又不至于把摞甩到视口中段
    expect(double.top - toastTop(double, VIEWPORT.height, 60)).toBe(0);
    // 单行 36 时新口径比旧口径只高 8px（36 → 预留 44）
    const single = { left: 520, top: 800 - TOAST_HOST_BOTTOM - 36, width: 160, height: 36 };
    expect(single.top - toastTop(single, VIEWPORT.height, 36)).toBe(DOCK.reserve - 36);
  });

  it('没有宿主（null）时按空宿主口径算，绝不返回 NaN / undefined', () => {
    expect(toastTop(null, VIEWPORT.height)).toBe(800 - TOAST_HOST_BOTTOM - DOCK.reserve);
  });

  it('宿主被别的样式挪到视口下方也照旧：位置不再受宿主几何影响', () => {
    const stray = { left: 0, top: 5000, width: 100, height: 36 };
    expect(toastTop(stray, VIEWPORT.height)).toBe(800 - TOAST_HOST_BOTTOM - DOCK.reserve);
  });
});

describe('dockPoint · 聚集点', () => {
  it('水平居中（不是贴某一栏）', () => {
    expect(dockPoint(null, VIEWPORT, 28).x).toBe(600);
  });

  it('底边贴住预留高度上方 gap 处：中心 = 顶边 − gap − 半张卡', () => {
    // 顶边 = 800 − 44（宿主下沿）− 44（预留）＝ 712
    expect(dockPoint(null, VIEWPORT, 28).y).toBe(712 - DOCK.gap - 14);
    expect(dockPoint(null, VIEWPORT, 30).y).toBe(712 - DOCK.gap - 15);
  });

  it('reserveH 透传：双行 toast 时整体再高 16px', () => {
    expect(dockPoint(null, VIEWPORT, 28, 60).y).toBe(800 - TOAST_HOST_BOTTOM - 60 - DOCK.gap - 14);
  });

  it('有消息 / 没消息算出同一个点（消息来去时那一摞不跳）', () => {
    const empty = { left: 600, top: 800 - TOAST_HOST_BOTTOM, width: 0, height: 0 };
    const withToast = { left: 520, top: 800 - TOAST_HOST_BOTTOM - 36 - 8, width: 160, height: 36 };
    expect(dockPoint(empty, VIEWPORT, 28).y).toBe(dockPoint(withToast, VIEWPORT, 28).y);
  });
});

describe('stackOffset / bundleAt / gatherFrames', () => {
  it('错开：左右各 3px、每片再上错 2px，第一片不偏移', () => {
    expect(stackOffset(0).ox).toBeLessThan(0);
    expect(stackOffset(1).ox).toBeGreaterThan(0);
    expect(stackOffset(0).oy).toBe(0);
    expect(stackOffset(2).oy).toBe(-4);
  });

  it('捆压在聚集点正中（132×32）', () => {
    expect(bundleAt({ x: 600, y: 700 })).toEqual({ left: 600 - 66, top: 700 - 16 });
  });

  it('聚集帧的末帧正好落在位移终点、回到原尺寸（不留在半路）', () => {
    const frames = gatherFrames(120, -300, 1);
    const last = frames[frames.length - 1];
    expect(last?.transform).toContain('translate(120.00px,-300.00px)');
    expect(last?.transform).toContain('scale(1)');
    expect(last?.opacity).toBe(1);
    // 起手是透明的：副本刚从行上「剥下来」，直接实心出现会像凭空多了一个
    expect(frames[0]?.opacity).toBe(0);
  });
});
