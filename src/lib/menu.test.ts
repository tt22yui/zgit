// @vitest-environment jsdom
/**
 * v0.3 浮层定位（`clampToViewport`）：四边越界都回收到距边 8px。
 */
import { describe, expect, it } from 'vitest';

import { clampToViewport } from './menu';

const VIEW = { width: 1000, height: 700 };

describe('clampToViewport', () => {
  it('正常范围内不移动', () => {
    expect(clampToViewport(100, 120, 240, 300, 8, VIEW)).toEqual({ left: 100, top: 120 });
  });

  it('右下越界 → 回收', () => {
    expect(clampToViewport(980, 690, 240, 300, 8, VIEW)).toEqual({ left: 752, top: 392 });
  });

  it('左上越界（负数）→ 抬到 padding', () => {
    expect(clampToViewport(-40, -10, 240, 300, 8, VIEW)).toEqual({ left: 8, top: 8 });
  });

  it('浮层比视口还大 → 优先保证左上可见', () => {
    expect(clampToViewport(50, 50, 2000, 2000, 8, VIEW)).toEqual({ left: 8, top: 8 });
  });

  it('padding 可自定义', () => {
    expect(clampToViewport(0, 0, 100, 100, 20, VIEW)).toEqual({ left: 20, top: 20 });
  });
});
