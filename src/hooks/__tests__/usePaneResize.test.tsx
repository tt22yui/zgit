// @vitest-environment jsdom
/**
 * 面板拖动改宽的**行为契约**（v0.4.0）。
 *
 * jsdom 没有布局：`getBoundingClientRect()` 一律返回 0，而拖动正是从「实测宽度」
 * 起步的 —— 所以这里把 `.sidebar` / `.detail` 的矩形假装成 220 / 400，
 * 再驱动 pointer 事件。要钉住的三件事，都是手写实现最容易漏的：
 *
 * 1. **起点是实测值**：用户没拖过时 `prefs.sidebarW === undefined`，
 *    起点必须来自 DOM，拿 0 或出厂常量当起点都会让第一次拖动「跳一下」；
 * 2. **只在 pointerup 落盘**（D-05）：拖动过程里 `localStorage` 不许被写；
 * 3. **Esc 放弃**：回到起点、不写盘 —— 拖错了要能撤。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';

import { usePaneResize } from '../usePaneResize';
import { PANE_MIN, loadUiPrefs, saveUiPrefs, cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

/** 把两块面板的实测宽度写死（jsdom 里没有布局）。 */
function stubRects(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const width = this.classList.contains('sidebar') ? 220 : this.classList.contains('detail') ? 400 : 0;
    return { width, height: 600, top: 0, left: 0, right: width, bottom: 600, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
}

/** 极简宿主：把 API 直接接在 `div` 上，省掉整页 App 的依赖。 */
function Harness(): import('react').ReactElement {
  const api = usePaneResize();
  return (
    <div>
      <div className="sidebar" />
      <div className="detail" />
      <div
        data-testid="res-sidebar"
        onPointerDown={(event) => {
          api.onPointerDown('sidebar', event);
        }}
        onDoubleClick={() => {
          api.onDoubleClick('sidebar');
        }}
      />
      <span data-testid="w">{String(api.widths.sidebar)}</span>
    </div>
  );
}

/** 拖一次：按下 → 位移 → 松手。 */
function drag(testId: string, from: number, to: number): void {
  const handle = document.querySelector(`[data-testid="${testId}"]`) as HTMLElement;
  act(() => {
    fireEvent.pointerDown(handle, { clientX: from, button: 0 });
  });
  act(() => {
    window.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: to }));
  });
  act(() => {
    window.dispatchEvent(new Event('pointerup'));
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  saveUiPrefs(cloneDefaults());
  useAppStore.setState({ prefs: cloneDefaults() });
  stubRects();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1600 });
});

describe('拖动左侧栏', () => {
  it('起点来自 DOM 实测值，落盘在 pointerup', () => {
    render(<Harness />);
    drag('res-sidebar', 500, 560);
    // 220 + 60
    expect(loadUiPrefs().sidebarW).toBe(280);
    expect(useAppStore.getState().prefs.sidebarW).toBe(280);
  });

  it('拖动过程中不写 localStorage（只在 pointerup 落盘）', () => {
    render(<Harness />);
    const handle = document.querySelector('[data-testid="res-sidebar"]') as HTMLElement;
    act(() => {
      fireEvent.pointerDown(handle, { clientX: 500, button: 0 });
    });
    act(() => {
      window.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: 640 }));
    });
    // 还没松手：磁盘上仍然是「没设过」
    expect(loadUiPrefs().sidebarW).toBeUndefined();
    act(() => {
      window.dispatchEvent(new Event('pointerup'));
    });
    expect(loadUiPrefs().sidebarW).toBe(360);
  });

  it('拖过头被钳在面板上限', () => {
    render(<Harness />);
    drag('res-sidebar', 500, 2000);
    expect(loadUiPrefs().sidebarW).toBe(360);
  });

  it('Esc 放弃：回到起点，不落盘', () => {
    render(<Harness />);
    const handle = document.querySelector('[data-testid="res-sidebar"]') as HTMLElement;
    act(() => {
      fireEvent.pointerDown(handle, { clientX: 500, button: 0 });
    });
    act(() => {
      window.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: 600 }));
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(loadUiPrefs().sidebarW).toBeUndefined();
  });

  it('双击复位：删掉偏好 + 提示', () => {
    useAppStore.getState().setPref('sidebarW', 300);
    render(<Harness />);
    act(() => {
      fireEvent.doubleClick(document.querySelector('[data-testid="res-sidebar"]') as HTMLElement);
    });
    expect(loadUiPrefs().sidebarW).toBeUndefined();
    expect(useAppStore.getState().toasts.some((toast) => toast.title.includes('恢复默认'))).toBe(true);
  });

  it('面板没渲染（实测宽度 0）时按下直接返回，不会把宽度写成 0', () => {
    vi.restoreAllMocks();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 0,
      height: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    render(<Harness />);
    drag('res-sidebar', 500, 560);
    expect(loadUiPrefs().sidebarW).toBeUndefined();
    expect(PANE_MIN.sidebar).toBe(148);
  });
});
