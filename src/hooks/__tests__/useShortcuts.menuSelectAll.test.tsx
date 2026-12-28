// @vitest-environment jsdom
/**
 * macOS ⌘A 菜单转发（`menu:select-all`）。
 *
 * 背景：macOS 上 Tauri 默认菜单的 Edit → Select All 绑的是原生 `selectAll:`，
 * NSMenu 会在按键进入 webview 之前吃掉 ⌘A，前端的 keydown 永远收不到。
 * 现在 Rust 自建菜单把它换成普通菜单项并转发 `menu:select-all` 事件。这里锁三件事：
 * 1. **接线**：`useShortcuts` 订阅 `menu:select-all`，卸载时退订；
 * 2. **接管**：变更视图 + 非输入态 → 调 `selectAllChanges()`，不再补原生全选；
 * 3. **放行**：历史视图 / 弹窗 / 右键菜单 / 输入框 → 不动选中集合，
 *    改补一次原生「全选文字」（按键已被菜单吞掉，不补就什么都不会发生）。
 */
import { act, renderHook, waitFor } from '@testing-library/react';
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

const menuListeners = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
const nativeSelectMock = vi.hoisted(() => vi.fn());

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

vi.mock('../../lib/selectAllText', () => ({
  selectAllTextNatively: nativeSelectMock,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    menuListeners.set(name, handler);
    return (): void => {
      menuListeners.delete(name);
    };
  }),
}));

import { handleMenuSelectAll, shouldSelectAllChanges, useShortcuts } from '../useShortcuts';

/** 挂一次 useShortcuts 并等菜单事件订阅落地。 */
async function mountShortcuts() {
  const view = renderHook(() => useShortcuts());
  await waitFor(() => expect(menuListeners.has('menu:select-all')).toBe(true));
  return view;
}

/** 模拟 Rust 侧菜单事件到达。 */
function fireMenuSelectAll(): void {
  act(() => {
    menuListeners.get('menu:select-all')?.({ payload: null });
  });
}

beforeEach(() => {
  storeMock.selectAllChanges.mockClear();
  nativeSelectMock.mockClear();
  state.view = 'changes';
  state.overlay = null;
  state.menu = null;
  menuListeners.clear();
  document.body.innerHTML = '';
});

describe('shouldSelectAllChanges · 三道闸门', () => {
  it('只有「变更视图 + 无弹窗 + 无右键菜单」才接管', () => {
    expect(shouldSelectAllChanges({ view: 'changes', overlay: null, menu: null })).toBe(true);
  });

  it('历史视图 / 弹窗 / 右键菜单任一成立都放行', () => {
    expect(shouldSelectAllChanges({ view: 'history', overlay: null, menu: null })).toBe(false);
    expect(shouldSelectAllChanges({ view: 'conflict', overlay: null, menu: null })).toBe(false);
    expect(shouldSelectAllChanges({ view: 'changes', overlay: {}, menu: null })).toBe(false);
    expect(shouldSelectAllChanges({ view: 'changes', overlay: null, menu: {} })).toBe(false);
  });
});

describe('useShortcuts · macOS 菜单 Select All（menu:select-all）', () => {
  it('变更视图 + 非输入态：全选变更文件，不补原生全选', async () => {
    const view = await mountShortcuts();

    fireMenuSelectAll();

    expect(storeMock.selectAllChanges).toHaveBeenCalledTimes(1);
    expect(nativeSelectMock).not.toHaveBeenCalled();
    view.unmount();
  });

  it('卸载时退订菜单事件（不留悬挂监听）', async () => {
    const view = await mountShortcuts();
    expect(menuListeners.has('menu:select-all')).toBe(true);

    view.unmount();

    expect(menuListeners.has('menu:select-all')).toBe(false);
  });

  it('焦点在输入框：不接管列表，补一次原生全选文字', async () => {
    const input = document.createElement('input');
    input.value = '提交信息';
    document.body.appendChild(input);
    input.focus();
    const view = await mountShortcuts();

    fireMenuSelectAll();

    expect(storeMock.selectAllChanges).not.toHaveBeenCalled();
    expect(nativeSelectMock).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('历史视图：放行给原生全选文字', async () => {
    state.view = 'history';
    const view = await mountShortcuts();

    fireMenuSelectAll();

    expect(storeMock.selectAllChanges).not.toHaveBeenCalled();
    expect(nativeSelectMock).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('弹窗开着：弹窗里的文字仍能 ⌘A，不抢去全选文件', async () => {
    state.overlay = { kind: 'error' };
    const view = await mountShortcuts();

    fireMenuSelectAll();

    expect(storeMock.selectAllChanges).not.toHaveBeenCalled();
    expect(nativeSelectMock).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('右键菜单开着：全选会换一批后端菜单，不接管', async () => {
    state.menu = { items: [] };
    const view = await mountShortcuts();

    fireMenuSelectAll();

    expect(storeMock.selectAllChanges).not.toHaveBeenCalled();
    expect(nativeSelectMock).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('handleMenuSelectAll 直接调用与事件路径同口径', () => {
    handleMenuSelectAll();
    expect(storeMock.selectAllChanges).toHaveBeenCalledTimes(1);

    state.view = 'history';
    handleMenuSelectAll();
    expect(storeMock.selectAllChanges).toHaveBeenCalledTimes(1);
    expect(nativeSelectMock).toHaveBeenCalledTimes(1);
  });
});
