// @vitest-environment jsdom
/**
 * 切标签过渡（v0.4.0，原型 C 版）的行为契约。
 *
 * jsdom 不跑动画，所以这里把 `Element.prototype.animate` 换成探针，只看三件事：
 * 1. **首帧不演**（冷启动 / 恢复会话时不该闪一下）；
 * 2. 换标签时放的是「淡入 + 0.985 → 1」，时长 180ms；
 * 3. `prefers-reduced-motion: reduce` 时降级成纯淡入（不做缩放）——
 *    CSS 那段 `@media` 归零管不到 WAAPI，这一条只能自己判。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { useRef } from 'react';

import { TAB_SWITCH_MS, useTabSwitchAnim } from '../useTabSwitchAnim';

/** 探针：记录每次 `animate` 的入参。 */
const animateSpy = vi.fn();

function Harness({ tab }: { tab: string | null }): import('react').ReactElement {
  const ref = useRef<HTMLDivElement | null>(null);
  useTabSwitchAnim(ref, tab);
  return <div ref={ref} className="body" />;
}

/** 让 `matchMedia` 返回指定结果（只关心 reduced-motion 这一条）。 */
function mockReducedMotion(reduce: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: reduce && query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

beforeEach(() => {
  animateSpy.mockReset();
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    value: animateSpy.mockImplementation(() => ({ cancel: () => undefined })),
  });
  mockReducedMotion(false);
});

describe('useTabSwitchAnim', () => {
  it('首帧不演（挂载时的 tabKey 只是起点）', () => {
    render(<Harness tab="D:/repo/a" />);
    expect(animateSpy).not.toHaveBeenCalled();
  });

  it('换标签：淡入 + 0.985 → 1，180ms', () => {
    const view = render(<Harness tab="D:/repo/a" />);
    view.rerender(<Harness tab="D:/repo/b" />);
    expect(animateSpy).toHaveBeenCalledTimes(1);
    const [frames, options] = animateSpy.mock.calls[0] as [
      Array<Record<string, unknown>>,
      { duration: number },
    ];
    expect(frames[0]).toMatchObject({ opacity: 0 });
    expect(String(frames[0]?.['transform'])).toContain('scale(0.985)');
    expect(frames[1]).toMatchObject({ opacity: 1, transform: 'none' });
    expect(options.duration).toBe(TAB_SWITCH_MS);
    expect(TAB_SWITCH_MS).toBe(180);
  });

  it('同一个标签重复渲染不重放', () => {
    const view = render(<Harness tab="D:/repo/a" />);
    view.rerender(<Harness tab="D:/repo/a" />);
    expect(animateSpy).not.toHaveBeenCalled();
  });

  it('reduced-motion 降级成纯淡入（不缩放）', () => {
    mockReducedMotion(true);
    const view = render(<Harness tab="D:/repo/a" />);
    view.rerender(<Harness tab="D:/repo/b" />);
    const [frames] = animateSpy.mock.calls[0] as [Array<Record<string, unknown>>];
    expect(frames.every((frame) => frame['transform'] === undefined)).toBe(true);
  });

  it('目标元素不在（例如冲突视图里没有 .body）时安静跳过', () => {
    function NoTarget(): import('react').ReactElement {
      const ref = useRef<HTMLDivElement | null>(null);
      useTabSwitchAnim(ref, 'x');
      return <div />;
    }
    const view = render(<NoTarget />);
    view.rerender(<NoTarget />);
    expect(animateSpy).not.toHaveBeenCalled();
  });
});
