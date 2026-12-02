// @vitest-environment jsdom
/**
 * store 的**异步回写守卫**（§5.6 不变量 1：任何异步回写前校验 `activeTab`）。
 *
 * 这两条都是「请求还在飞、用户已经换了个仓库 / 换了份列表」的竞态，组件测试测不出来
 * （弹窗与列表各自看起来都正常），只能在 store 层用闸门把响应卡住再放行。
 *
 * 1. `refreshOpState`：A 的「停在合并中间」不能落到 B 上 —— 落了会把 B 强行切进冲突视图，
 *    而 B 一个冲突文件都没有；
 * 2. `loadMore`：翻页结果必须在「接的还是当初那份列表」时才 append —— 否则行数变多、
 *    「已丢弃」标记错位、skip 也对不上。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import type { InvokeArgs } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, mergingOpState, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';

const A = 'D:/tmp/fake-repo';
const B = 'D:/tmp/other-repo';

let mock: MockGit;
const invokeMock = vi.mocked(invoke);

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    hasMore: false,
    commitDetail: null,
    stashDetail: null,
    opState: null,
    view: 'history',
    commit: null,
    stash: null,
    filter: null,
    q: '',
    msg: '',
    pushAfter: false,
    overlay: null,
    menu: null,
    busy: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    toasts: [],
    pendingStage: null,
    committing: false,
    logLoading: false,
    moreLoading: false,
  });
}

beforeEach(() => {
  reset();
});

/** 取假后端当前的实现（后面要包一层闸门）。 */
function baseImpl(): (cmd: string, args?: InvokeArgs) => Promise<unknown> {
  const base = invokeMock.getMockImplementation();
  if (base === undefined) {
    throw new Error('假后端没装上');
  }
  return base as (cmd: string, args?: InvokeArgs) => Promise<unknown>;
}

describe('store.refreshOpState · 慢响应不落到切走后的仓库上', () => {
  it('A 的中间态在切到 B 之后才回来 → 不写 opState、不把 B 切进冲突视图', async () => {
    mock = installMockGit({});
    await act(async () => {
      await useAppStore.getState().openRepo(A);
    });
    await act(async () => {
      await useAppStore.getState().openRepo(B);
    });
    act(() => {
      useAppStore.getState().switchTab(A);
    });
    expect(useAppStore.getState().activeTab).toBe(A);

    // 闸门：这一次 `get_op_state` 卡住，直到手动放行（模拟「A 的答案晚到」）
    const base = baseImpl();
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gated = false;
    invokeMock.mockImplementation(async (cmd: string, args?: InvokeArgs) => {
      if (cmd === 'get_op_state' && !gated) {
        gated = true;
        await gate;
        return mergingOpState();
      }
      return base(cmd, args);
    });

    let pending: Promise<void> | null = null;
    act(() => {
      pending = useAppStore.getState().refreshOpState();
    });
    await vi.waitFor(() => {
      expect(gated).toBe(true);
    });

    // 期间用户切到 B
    act(() => {
      useAppStore.getState().switchTab(B);
    });
    expect(useAppStore.getState().activeTab).toBe(B);

    (release as unknown as () => void)();
    await act(async () => {
      await pending;
    });

    const state = useAppStore.getState();
    // 关键：B 不该背 A 的中间态，也不该被拉进冲突视图
    expect(state.opState?.kind ?? 'idle').not.toBe('merging');
    expect(state.view).not.toBe('conflict');
    // 反向确认闸门真的生效过（否则这条用例什么都没测）
    expect(mock.count('get_op_state')).toBeGreaterThan(0);
  });
});

describe('store.loadMore · 翻页响应晚于列表替换时丢弃', () => {
  it('响应回来时列表已被换掉 → 不 append、并放开 moreLoading', async () => {
    mock = installMockGit({});
    await act(async () => {
      await useAppStore.getState().openRepo(A);
    });
    // 假装还有下一页（假后端的 `get_log` 恒 `hasMore:false`，这里只测守卫本身）
    act(() => {
      useAppStore.setState({ hasMore: true });
    });

    const base = baseImpl();
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gated = false;
    invokeMock.mockImplementation(async (cmd: string, args?: InvokeArgs) => {
      if (cmd === 'get_log' && !gated) {
        gated = true;
        await gate;
      }
      return base(cmd, args);
    });

    let pending: Promise<void> | null = null;
    act(() => {
      pending = useAppStore.getState().loadMore();
    });
    await vi.waitFor(() => {
      expect(gated).toBe(true);
    });

    // 期间换了筛选：列表被另一份结果整体替换（新数组 = 换了引用）
    const replaced = useAppStore.getState().log.slice(0, 1);
    act(() => {
      useAppStore.setState({
        log: replaced,
        filter: { kind: 'local', name: 'other', hash: 'fffffff' },
      });
    });

    (release as unknown as () => void)();
    await act(async () => {
      await pending;
    });

    // 引用没变 = 这一页被丢掉（append 一定会造新数组）
    expect(useAppStore.getState().log).toBe(replaced);
    // 丢掉之后必须放开 moreLoading，否则「加载更多」永久卡住
    expect(useAppStore.getState().moreLoading).toBe(false);
  });
});
