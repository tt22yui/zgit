// @vitest-environment jsdom
/**
 * `useWindowMaxAttr` —— 最大化状态 → `data-window-max`（问题 4）。
 *
 * 覆盖：
 * 1. 启动读一次：最大化 → `'1'`，还原态 → `'0'`；
 * 2. 原生 resize 事件驱动更新（最大化 ↔ 还原）；
 * 3. DOM `resize` 兜底（跨显示器 / 缩放变化）；
 * 4. 卸载时退订原生监听、移除 DOM 监听并清掉属性。
 */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const winMock = vi.hoisted(() => {
  const off = vi.fn();
  return {
    off,
    isMaximized: vi.fn(async () => false),
    /** 测试里手动触发的原生 resize 回调 */
    handler: null as (() => void) | null,
    onResized: vi.fn(async (handler: () => void) => {
      winMock.handler = handler;
      return off;
    }),
  };
});

vi.mock('../../lib/window', () => ({
  isWindowMaximized: winMock.isMaximized,
  onWindowResized: winMock.onResized,
}));

import { useWindowMaxAttr } from '../useWindowMaxAttr';

/** 读当前属性（`undefined` = 未设置）。 */
function attr(): string | undefined {
  return document.documentElement.dataset['windowMax'];
}

/** 冲刷 `isWindowMaximized()` 的微任务。 */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  delete document.documentElement.dataset['windowMax'];
  winMock.handler = null;
  winMock.isMaximized.mockReset();
  winMock.onResized.mockClear();
  winMock.off.mockClear();
  winMock.onResized.mockImplementation(async (handler: () => void) => {
    winMock.handler = handler;
    return winMock.off;
  });
});

describe('useWindowMaxAttr', () => {
  it('启动时最大化 → 写入 "1"；原生 resize 还原后再变 "0"', async () => {
    winMock.isMaximized.mockResolvedValue(true);
    const { unmount } = renderHook(() => useWindowMaxAttr());

    await flush();
    expect(attr()).toBe('1');

    // 模拟用户点「向下还原」→ 原生 resize 回调
    winMock.isMaximized.mockResolvedValue(false);
    act(() => {
      winMock.handler?.();
    });
    await flush();
    expect(attr()).toBe('0');

    unmount();
  });

  it('非最大化启动 → "0"；DOM resize 兜底也能更新（跨显示器 / 缩放）', async () => {
    winMock.isMaximized.mockResolvedValue(false);
    const { unmount } = renderHook(() => useWindowMaxAttr());

    await flush();
    expect(attr()).toBe('0');

    // 不依赖 Tauri 原生事件：窗口 resize（浏览器兜底通道）也能纠正状态
    winMock.isMaximized.mockResolvedValue(true);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    await flush();
    expect(attr()).toBe('1');

    unmount();
  });

  it('卸载时退订原生监听、移除 DOM 监听并清掉属性', async () => {
    winMock.isMaximized.mockResolvedValue(true);
    const { unmount } = renderHook(() => useWindowMaxAttr());
    await flush();
    expect(attr()).toBe('1');

    unmount();

    expect(winMock.off).toHaveBeenCalledTimes(1);
    expect(attr()).toBeUndefined();

    // DOM 监听已移除：卸载后再触发 resize 不会再把属性写回来
    winMock.isMaximized.mockResolvedValue(true);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    await flush();
    expect(attr()).toBeUndefined();
  });
});
