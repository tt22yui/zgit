import { describe, expect, it } from 'vitest';

import { isEllipsized } from './ellipsis';

function widths(scrollWidth: number, clientWidth: number): { scrollWidth: number; clientWidth: number } {
  return { scrollWidth, clientWidth };
}

describe('isEllipsized · 悬停展开全文的唯一判据', () => {
  it('铺满但不溢出 → 不算截断', () => {
    expect(isEllipsized(widths(240, 240))).toBe(false);
  });

  it('多出 1px 以内（亚像素 / 取整误差）→ 仍不算截断', () => {
    expect(isEllipsized(widths(240.6, 240))).toBe(false);
    expect(isEllipsized(widths(241, 240))).toBe(false);
  });

  it('多出超过 1px → 截断', () => {
    expect(isEllipsized(widths(241.5, 240))).toBe(true);
    expect(isEllipsized(widths(900, 240))).toBe(true);
  });

  it('jsdom 里没有布局（两者都是 0）→ 判「没截断」，不会凭空弹气泡', () => {
    expect(isEllipsized(widths(0, 0))).toBe(false);
  });

  it('元素被挤到 0 宽但有文字 → 截断（列被拖到极窄时仍能看全文）', () => {
    expect(isEllipsized(widths(120, 0))).toBe(true);
  });
});
