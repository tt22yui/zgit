// @vitest-environment jsdom
/**
 * 全局快捷键 · 平台差异（M08）。
 *
 * 回归点：`Ctrl+L` 切主题在 mac 上完全没反应 —— 因为 mac 的「Ctrl 键位」是 ⌘，
 * 事件里落在 `metaKey` 而不是 `ctrlKey`。判定抽成纯函数 `isToggleThemeKey` 之后
 * 这里同时锁两件事：
 * 1. **纯函数口径**：⌘L / Ctrl+L 都算，带 Alt 的不算；
 * 2. **接线**：`metaKey` 真的能走到 `toggleTheme`（并 preventDefault），
 *    免得下次有人改了过滤条件、单测仍然绿。
 *
 * Windows 的 `Ctrl+L` 必须保持原样（`metaKey` 在 Windows 上恒为 false）。
 */
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const storeMock = vi.hoisted(() => ({
  toggleTheme: vi.fn(),
  refreshActiveTab: vi.fn<() => Promise<void>>(async () => undefined),
  setMenu: vi.fn(),
  setOverlay: vi.fn(),
  selectCommit: vi.fn<(hash: string) => Promise<void>>(async () => undefined),
}));

vi.mock('../../store', () => ({
  useAppStore: {
    getState: () => ({
      menu: null,
      overlay: null,
      view: 'history' as const,
      log: [],
      commit: null,
      toggleTheme: storeMock.toggleTheme,
      refreshActiveTab: storeMock.refreshActiveTab,
      setMenu: storeMock.setMenu,
      setOverlay: storeMock.setOverlay,
      selectCommit: storeMock.selectCommit,
    }),
  },
}));

import { isRefreshKey, isToggleThemeKey, useShortcuts } from '../useShortcuts';

/** 一个按键事件的形状（只列判定用得到的字段）。 */
function key(overrides: Partial<Parameters<typeof isToggleThemeKey>[0]> & { key: string }) {
  return {
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...overrides,
  };
}

/** 派发一次 `keydown`，返回事件本体（用于断言 `defaultPrevented`）。 */
function press(init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  storeMock.toggleTheme.mockClear();
  storeMock.refreshActiveTab.mockClear();
});

describe('isToggleThemeKey · Ctrl+L / ⌘L', () => {
  it('Windows 的 Ctrl+L 命中', () => {
    expect(isToggleThemeKey(key({ key: 'l', ctrlKey: true }))).toBe(true);
  });

  it('mac 的 ⌘L 命中（本轮修复的核心）', () => {
    expect(isToggleThemeKey(key({ key: 'l', metaKey: true }))).toBe(true);
  });

  it('大写 L 也算（CapsLock / Shift 不影响 toLowerCase 判定）', () => {
    expect(isToggleThemeKey(key({ key: 'L', metaKey: true }))).toBe(true);
    expect(isToggleThemeKey(key({ key: 'L', ctrlKey: true }))).toBe(true);
  });

  it('带 Alt 的组合不算（Alt+L 留给系统 / 输入法）', () => {
    expect(isToggleThemeKey(key({ key: 'l', ctrlKey: true, altKey: true }))).toBe(false);
    expect(isToggleThemeKey(key({ key: 'l', metaKey: true, altKey: true }))).toBe(false);
  });

  it('没有修饰键、或按键不是 L 都不算', () => {
    expect(isToggleThemeKey(key({ key: 'l' }))).toBe(false);
    expect(isToggleThemeKey(key({ key: 'k', metaKey: true }))).toBe(false);
    expect(isToggleThemeKey(key({ key: 'k', ctrlKey: true }))).toBe(false);
  });
});

describe('isRefreshKey · Ctrl+R / ⌘R', () => {
  it('Windows 的 Ctrl+R 命中，mac 的 ⌘R 也命中', () => {
    expect(isRefreshKey(key({ key: 'r', ctrlKey: true }))).toBe(true);
    expect(isRefreshKey(key({ key: 'r', metaKey: true }))).toBe(true);
  });

  it('大写 R 也算（CapsLock 不影响 toLowerCase 判定）', () => {
    expect(isRefreshKey(key({ key: 'R', ctrlKey: true }))).toBe(true);
  });

  it('Ctrl+Shift+R 不算：留给 WebView2 的强制重载', () => {
    expect(isRefreshKey(key({ key: 'r', ctrlKey: true, shiftKey: true }))).toBe(false);
  });

  it('带 Alt、没有修饰键、按键不是 R 都不算', () => {
    expect(isRefreshKey(key({ key: 'r', ctrlKey: true, altKey: true }))).toBe(false);
    expect(isRefreshKey(key({ key: 'r' }))).toBe(false);
    expect(isRefreshKey(key({ key: 'k', ctrlKey: true }))).toBe(false);
  });
});

describe('useShortcuts · Ctrl+R 接线', () => {
  it('Ctrl+R 刷新激活标签并 preventDefault（不让 WebView2 整页重载）', () => {
    renderHook(() => useShortcuts());
    const event = press({ key: 'r', ctrlKey: true });

    expect(storeMock.refreshActiveTab).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('⌘R 同样生效（mac）', () => {
    renderHook(() => useShortcuts());
    const event = press({ key: 'r', metaKey: true });

    expect(storeMock.refreshActiveTab).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('Ctrl+R 不会连带切主题', () => {
    renderHook(() => useShortcuts());
    press({ key: 'r', ctrlKey: true });

    expect(storeMock.toggleTheme).not.toHaveBeenCalled();
  });
});

describe('useShortcuts · 接线', () => {
  it('⌘L 真的切了主题并 preventDefault', () => {
    renderHook(() => useShortcuts());
    const event = press({ key: 'l', metaKey: true });

    expect(storeMock.toggleTheme).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('Ctrl+L 保持原样（Windows 零变化）', () => {
    renderHook(() => useShortcuts());
    const event = press({ key: 'l', ctrlKey: true });

    expect(storeMock.toggleTheme).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('⌘L 的判定不会被 Esc / `/` 抢走', () => {
    renderHook(() => useShortcuts());
    storeMock.toggleTheme.mockClear();

    const escape = press({ key: 'Escape' });
    expect(escape.defaultPrevented).toBe(false);
    expect(storeMock.toggleTheme).not.toHaveBeenCalled();
  });
});
