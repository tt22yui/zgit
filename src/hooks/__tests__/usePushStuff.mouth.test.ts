// @vitest-environment jsdom
/**
 * 推送动效的**落点几何**（v0.3.17 · 计划第 29 条）。
 *
 * 删掉按钮上沿的槽口之后，「摞塞到哪儿」只剩一个参照物：**主按钮中心**。
 * jsdom 没有布局、也没有 WAAPI（`Element.prototype.animate` 不存在 → 整段动效降级），
 * 所以这里量不到真实 rect，只能钉住那条几何公式 —— 它正是这次会被改坏的地方
 * （原来取的是 `btnRect.top - 4`，为了不压住槽口亮线）。
 */
import { describe, expect, it } from 'vitest';

import { stuffMouth } from '../usePushStuff';

describe('stuffMouth · 落点 = 主按钮中心', () => {
  it('落点取 rect 的正中（不是上沿，也没有 -4px 的外偏）', () => {
    // 主按钮 96×40，左上角在 (100, 200)
    const mouth = stuffMouth({ left: 100, top: 200, width: 96, height: 40 });
    expect(mouth.x).toBe(148);
    expect(mouth.y).toBe(220);
  });

  it('与「按钮中心」的偏差为 0（≤1px 的验收线）', () => {
    const rect = { left: 37.5, top: 12, width: 96, height: 40 };
    const centre = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const mouth = stuffMouth(rect);
    expect(Math.abs(mouth.x - centre.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(mouth.y - centre.y)).toBeLessThanOrEqual(1);
    // 再明确一遍：y 不再有上沿方向的偏移（旧的 `- 4` 会让这里差 4px）
    expect(mouth.y).toBe(rect.top + rect.height / 2);
  });

  it('分段按钮里只取主按钮的 rect：caret 不参与（32px 的箭头区不该把中心拉偏）', () => {
    // 主按钮 96 宽 + caret 32 宽；整颗是 128 —— 若按整颗算，中心会右移 16px
    const main = stuffMouth({ left: 100, top: 200, width: 96, height: 40 });
    const whole = stuffMouth({ left: 100, top: 200, width: 128, height: 40 });
    expect(main.x).toBe(148);
    expect(whole.x).toBe(164);
    // 落点必须跟着主按钮（这是「16px 偏差」那条留档的代码侧对照）
    expect(main.x).not.toBe(whole.x);
  });

  it('分数像素也不取整（取整会让不同缩放下落点抖动 0.5px）', () => {
    const mouth = stuffMouth({ left: 10.5, top: 20.5, width: 95, height: 39 });
    expect(mouth).toEqual({ x: 58, y: 40 });
  });
});
