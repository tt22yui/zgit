// @vitest-environment jsdom
/**
 * `usePresence`：给条件渲染的浮层补"退场"，值清空后先留一帧再卸载。
 *
 * 覆盖三条：有值直通 / 清空后延迟卸载 / 退场中途重新打开要取消卸载
 * （这条最容易写错：定时器没清，会把刚重新出现的浮层又卸载掉）。
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PRESENCE_EXIT_MS, usePresence } from './usePresence';

describe('usePresence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('有值时直接透传，closing 为 false', () => {
    const { result } = renderHook(() => usePresence<string>('a'));
    expect(result.current.value).toBe('a');
    expect(result.current.closing).toBe(false);
  });

  it('值清空后先保留最后一帧，超时才卸载', () => {
    const { result, rerender } = renderHook(
      ({ value }: { value: string | null }) => usePresence(value),
      { initialProps: { value: 'a' as string | null } },
    );

    rerender({ value: null });
    // 还在屏上：宿主据此挂 `.is-closing` 跑退场动画
    expect(result.current.value).toBe('a');
    expect(result.current.closing).toBe(true);

    act(() => {
      vi.advanceTimersByTime(PRESENCE_EXIT_MS);
    });
    expect(result.current.value).toBeNull();
    expect(result.current.closing).toBe(false);
  });

  it('退场过程中重新打开：取消卸载，值立刻跟上新的', () => {
    const { result, rerender } = renderHook(
      ({ value }: { value: string | null }) => usePresence(value),
      { initialProps: { value: 'a' as string | null } },
    );

    rerender({ value: null });
    expect(result.current.closing).toBe(true);

    rerender({ value: 'b' });
    expect(result.current.value).toBe('b');
    expect(result.current.closing).toBe(false);

    // 旧定时器必须已被清掉，否则这里会把 b 也卸载掉
    act(() => {
      vi.advanceTimersByTime(PRESENCE_EXIT_MS * 3);
    });
    expect(result.current.value).toBe('b');
  });

  it('从来就没有值时不排定时器（列表空态不该多一次 setState）', () => {
    const { result } = renderHook(() => usePresence<string>(null));
    act(() => {
      vi.advanceTimersByTime(PRESENCE_EXIT_MS);
    });
    expect(result.current.value).toBeNull();
    expect(result.current.closing).toBe(false);
  });
});
