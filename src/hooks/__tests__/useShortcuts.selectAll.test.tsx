// @vitest-environment jsdom
/**
 * 变更视图 `Ctrl+A` / `⌘A` 全选文件（v1.2.12）。
 *
 * 回归点：在变更列表里按 Ctrl+A，之前没有任何处理器认领，事件落进 WebView2 的
 * 原生「全选」——被选上的是**提交信息框 / 日志里的文字**，不是列表里的文件。
 * 这里锁三件事：
 * 1. **纯函数口径** `isSelectAllKey`：⌘A / Ctrl+A 都算，带 Alt 的不算；
 * 2. **接线**：变更视图下真的调到 `selectAllChanges` 并 `preventDefault`；
 * 3. **闸门**：历史视图 / 输入态 / 弹窗 / 菜单开着时**一律放行**（保留原生行为），
 *    免得下次有人放宽条件、把输入框里的全选文字也吃掉。
 */
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const storeMock = vi.hoisted(() => ({
  selectAllChanges: vi.fn(),
  toggleTheme: vi.fn(),
  refreshActiveTab: vi.fn<() => Promise<void>>(async () => undefined),
  setMenu: vi.fn(),
  setOverlay: vi.fn(),
  selectCommit: vi.fn<(hash: string) => Promise<void>>(async () => undefined),
}));

/** 可变的 store 快照：每个用例只改自己关心的那几格。 */
const state = vi.hoisted(() => ({
  menu: null as unknown,
  overlay: null as unknown,
  view: 'changes' as 'changes' | 'history' | 'conflict',
  log: [] as unknown[],
  commit: null as string | null,
}));

vi.mock('../../store', () => ({
  useAppStore: {
    getState: () => ({
      ...state,
      selectAllChanges: storeMock.selectAllChanges,
      toggleTheme: storeMock.toggleTheme,
      refreshActiveTab: storeMock.refreshActiveTab,
      setMenu: storeMock.setMenu,
      setOverlay: storeMock.setOverlay,
      selectCommit: storeMock.selectCommit,
    }),
  },
}));

import { isSelectAllKey, useShortcuts } from '../useShortcuts';

/** 一个按键事件的形状（只列判定用得到的字段）。 */
function key(overrides: Partial<Parameters<typeof isSelectAllKey>[0]> & { key: string }) {
  return {
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  };
}

/** 派发一次 `keydown`（默认落在 window 上，模拟「焦点在列表 / 空白处」）。 */
function press(init: KeyboardEventInit, target: EventTarget = window): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  storeMock.selectAllChanges.mockClear();
  state.view = 'changes';
  state.overlay = null;
  state.menu = null;
});

describe('isSelectAllKey · Ctrl+A / ⌘A', () => {
  it('Windows 的 Ctrl+A 命中', () => {
    expect(isSelectAllKey(key({ key: 'a', ctrlKey: true }))).toBe(true);
  });

  it('mac 的 ⌘A 命中（本轮修复的核心）', () => {
    expect(isSelectAllKey(key({ key: 'a', metaKey: true }))).toBe(true);
  });

  it('大写 A 也算（CapsLock 等让 key 为大写时仍命中，判定走 toLowerCase）', () => {
    expect(isSelectAllKey(key({ key: 'A', ctrlKey: true }))).toBe(true);
  });

  it('带 Shift 的 Ctrl+Shift+A / ⌘⇧A 不算（对齐 isRefreshKey 口径，v1.2.12）', () => {
    expect(isSelectAllKey(key({ key: 'a', ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isSelectAllKey(key({ key: 'A', ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isSelectAllKey(key({ key: 'A', metaKey: true, shiftKey: true }))).toBe(false);
  });

  it('带 Alt 的组合不算（Alt+A 留给系统 / 输入法）', () => {
    expect(isSelectAllKey(key({ key: 'a', ctrlKey: true, altKey: true }))).toBe(false);
    expect(isSelectAllKey(key({ key: 'a', metaKey: true, altKey: true }))).toBe(false);
  });

  it('没有修饰键、或按键不是 A 都不算', () => {
    expect(isSelectAllKey(key({ key: 'a' }))).toBe(false);
    expect(isSelectAllKey(key({ key: 'k', ctrlKey: true }))).toBe(false);
  });
});

describe('useShortcuts · Ctrl+A 接线', () => {
  it('变更视图下 Ctrl+A 全选文件并 preventDefault', () => {
    renderHook(() => useShortcuts());
    const event = press({ key: 'a', ctrlKey: true });

    expect(storeMock.selectAllChanges).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('⌘A 同样生效（mac）', () => {
    renderHook(() => useShortcuts());
    const event = press({ key: 'a', metaKey: true });

    expect(storeMock.selectAllChanges).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('带 Alt 的 Ctrl+Alt+A 不拦截', () => {
    renderHook(() => useShortcuts());
    const event = press({ key: 'a', ctrlKey: true, altKey: true });

    expect(storeMock.selectAllChanges).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('带 Shift 的 Ctrl+Shift+A 不拦截（v1.2.12）', () => {
    renderHook(() => useShortcuts());
    const event = press({ key: 'A', ctrlKey: true, shiftKey: true });

    expect(storeMock.selectAllChanges).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('useShortcuts · Ctrl+A 的放行闸门', () => {
  it('历史视图不拦截（那里没有「全选文件」这回事）', () => {
    state.view = 'history';
    renderHook(() => useShortcuts());
    const event = press({ key: 'a', ctrlKey: true });

    expect(storeMock.selectAllChanges).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('冲突视图不拦截', () => {
    state.view = 'conflict';
    renderHook(() => useShortcuts());
    const event = press({ key: 'a', ctrlKey: true });

    expect(storeMock.selectAllChanges).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('输入框里不拦截：提交信息框 / 搜索框保留原生全选文本', () => {
    renderHook(() => useShortcuts());
    const textarea = document.createElement('textarea');
    document.body.append(textarea);
    try {
      const event = press({ key: 'a', ctrlKey: true }, textarea);

      expect(storeMock.selectAllChanges).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    } finally {
      textarea.remove();
    }
  });

  it('弹窗打开时不拦截（弹窗里的文本也要能全选复制）', () => {
    state.overlay = { kind: 'settings' };
    renderHook(() => useShortcuts());
    const event = press({ key: 'a', ctrlKey: true });

    expect(storeMock.selectAllChanges).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('右键菜单开着时不拦截（菜单描述的正是旧的这一批）', () => {
    state.menu = { kind: 'change' };
    renderHook(() => useShortcuts());
    const event = press({ key: 'a', ctrlKey: true });

    expect(storeMock.selectAllChanges).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });
});
