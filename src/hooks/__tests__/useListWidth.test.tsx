// @vitest-environment jsdom
/**
 * `--list-w` 单一宽度来源的**写入时机**（v0.2.4 表头 / 行体列错位修复）。
 *
 * jsdom 没有布局（`clientWidth` 恒为 0），所以这里不断言「多少像素才对得上」，
 * 只验最容易回退的那几条契约：
 * - 元素挂上就**立刻**写（`useLayoutEffect`，落在绘制之前），不等第一次 RO 回调；
 * - 宽度变了跟着改，量与写的是同一个元素；
 * - 量不到（0，例如面板折叠 / 没有布局的环境）时**删掉**变量，而不是写 `0px` ——
 *   CSS 那边靠 `var(--list-w, 100%)` 的兜底回落，写 0 会把列表压成一条线；
 * - 换元素 / 卸载时摘掉观察器，不留野回调；
 * - 没有 ResizeObserver 的运行时退化成 window resize。
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LIST_W_VAR, useListWidth, writeListWidth } from '../useListWidth';
import { FakeResizeObserver, makeMeasurable } from '../../test/resizeObserverMock';

beforeEach(() => {
  FakeResizeObserver.reset();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('writeListWidth · 量与写', () => {
  it('把 clientWidth 写成 px 变量，并返回这个值', () => {
    const { el } = makeMeasurable(1200);
    expect(writeListWidth(el)).toBe(1200);
    expect(el.style.getPropertyValue(LIST_W_VAR)).toBe('1200px');
  });

  it('宽度为 0 时删掉变量（交给 CSS 的 100% 兜底），绝不写 0px', () => {
    const { el, set } = makeMeasurable(900);
    writeListWidth(el);
    expect(el.style.getPropertyValue(LIST_W_VAR)).toBe('900px');

    set(0);
    expect(writeListWidth(el)).toBe(0);
    expect(el.style.getPropertyValue(LIST_W_VAR)).toBe('');
  });

  it('变量名是 --list-w（styles.css 读同一个名字）', () => {
    expect(LIST_W_VAR).toBe('--list-w');
  });
});

describe('useListWidth · 观察与同步', () => {
  it('挂上就写一次，并观察的是这个元素本身', () => {
    const { el } = makeMeasurable(1024);
    renderHook(() => useListWidth(el));

    // 还没 fire 过 RO 回调，变量已经就位（首帧不会先按 100% 排一遍）
    expect(el.style.getPropertyValue(LIST_W_VAR)).toBe('1024px');

    const observer = FakeResizeObserver.last;
    expect(observer).toBeDefined();
    expect(observer?.observed).toEqual([el]);
  });

  it('RO 回调把新宽度写进去；变 0 时删掉变量', () => {
    const { el, set } = makeMeasurable(1024);
    renderHook(() => useListWidth(el));
    const observer = FakeResizeObserver.last;

    set(1440);
    act(() => {
      observer?.fire();
    });
    expect(el.style.getPropertyValue(LIST_W_VAR)).toBe('1440px');

    set(0);
    act(() => {
      observer?.fire();
    });
    expect(el.style.getPropertyValue(LIST_W_VAR)).toBe('');
  });

  it('元素换了：旧观察器 disconnect，新元素立刻量到并观察', () => {
    const first = makeMeasurable(1200);
    const second = makeMeasurable(800);
    const { rerender } = renderHook((props: { el: HTMLDivElement | null }) => useListWidth(props.el), {
      initialProps: { el: first.el },
    });
    const firstObserver = FakeResizeObserver.last;

    rerender({ el: second.el });

    expect(firstObserver?.disconnected).toBe(true);
    expect(second.el.style.getPropertyValue(LIST_W_VAR)).toBe('800px');
    expect(FakeResizeObserver.last?.observed).toEqual([second.el]);
  });

  it('卸载时 disconnect（不留野回调）', () => {
    const { el } = makeMeasurable(1024);
    const { unmount } = renderHook(() => useListWidth(el));
    const observer = FakeResizeObserver.last;

    unmount();

    expect(observer?.disconnected).toBe(true);
  });

  it('元素是 null（加载中 / 空态分支）时什么都不做，也不炸', () => {
    expect(() => renderHook(() => useListWidth(null))).not.toThrow();
    expect(FakeResizeObserver.instances).toHaveLength(0);
  });

  it('节点被摘下（el 变 null）时摘掉观察器，不留野回调', () => {
    const { el } = makeMeasurable(1200);
    const { rerender } = renderHook((props: { el: HTMLDivElement | null }) => useListWidth(props.el), {
      initialProps: { el: el as HTMLDivElement | null },
    });
    const observer = FakeResizeObserver.last;

    rerender({ el: null });

    expect(observer?.disconnected).toBe(true);
    // 换回一个节点时要能重新挂上（空态 → 列表 的往返）
    const again = makeMeasurable(1000);
    rerender({ el: again.el });
    expect(again.el.style.getPropertyValue(LIST_W_VAR)).toBe('1000px');
    expect(FakeResizeObserver.last?.observed).toEqual([again.el]);
  });

  it('没有 ResizeObserver 的运行时退化成 window resize', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const { el, set } = makeMeasurable(640);
    const { unmount } = renderHook(() => useListWidth(el));

    expect(el.style.getPropertyValue(LIST_W_VAR)).toBe('640px');

    set(720);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(el.style.getPropertyValue(LIST_W_VAR)).toBe('720px');

    // 卸载后 window 上的监听也要摘掉：再派一次 resize 不会再写
    unmount();
    set(800);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(el.style.getPropertyValue(LIST_W_VAR)).toBe('720px');
  });
});
