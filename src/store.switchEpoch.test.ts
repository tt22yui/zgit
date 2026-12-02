// @vitest-environment jsdom
/**
 * 分支切换动画的信号（v0.1.8）。
 *
 * 动画本身写在 CSS 里，能测的只有「什么时候该播、什么时候不该播」：
 * 1. `checkout` 期间 `switching === true`（旧内容压暗），成功后归 false 且 `switchEpoch` +1；
 * 2. 切换失败：epoch 不动（没有新内容，播了就是骗人），`switching` 必须清掉，否则列表会一直灰着；
 * 3. 游离 HEAD（`checkoutTag`）与聚焦刷新 / 重新拉日志都不递增 —— 它们不是「换分支」，
 *    这条是需求 4 的钉子：不能靠「log 变了就 animate」推断。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit, invokeMock, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';

let mock: MockGit;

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
    view: 'history',
    commit: null,
    stash: null,
    filter: null,
    q: '',
    msg: '',
    pushAfter: true,
    overlay: null,
    menu: null,
    busy: null,
    switching: false,
    switchTarget: null,
    switchEpoch: 0,
    switchSeen: 0,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    toasts: [],
    pendingStage: null,
    committing: false,
    recentRepos: [],
  });
}

/** 打开一个仓库：`checkout` 要求 `repo !== null`，否则直接 return。 */
async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/repo-a');
  });
}

beforeEach(() => {
  reset();
  mock = installMockGit({ files: [change('src/a.ts', false)] });
});

describe('store · 分支切换动画信号', () => {
  it('checkout 期间 switching=true，成功后 switchEpoch+1 且 switching 归 false', async () => {
    await openRepo();
    expect(useAppStore.getState().switchEpoch).toBe(0);

    await act(async () => {
      const pending = useAppStore.getState().checkout('feature/x');
      // `set` 在第一个 await 之前就落地了：这一刻渲染层应该已经把旧内容压暗
      expect(useAppStore.getState().switching).toBe(true);
      await pending;
    });

    const state = useAppStore.getState();
    expect(state.switching).toBe(false);
    expect(state.switchEpoch).toBe(1);
    expect(state.busy).toBeNull();
    expect(mock.count('checkout_branch')).toBe(1);
  });

  it('checkout 失败：不递增 epoch，但 switching 必须清掉', async () => {
    await openRepo();
    mock.failOnce('checkout_branch', 'GIT_FAILED');

    await act(async () => {
      await useAppStore.getState().checkout('feature/x');
    });

    const state = useAppStore.getState();
    expect(state.switchEpoch).toBe(0);
    expect(state.switching).toBe(false);
    expect(state.busy).toBeNull();
  });

  it('checkoutRemote 也算换分支：成功后递增', async () => {
    await openRepo();

    await act(async () => {
      await useAppStore.getState().checkoutRemote('origin/feature/y');
    });

    expect(useAppStore.getState().switchEpoch).toBe(1);
    expect(useAppStore.getState().switching).toBe(false);
  });

  it('游离 HEAD 与日常刷新都不触发动画（epoch 不动）', async () => {
    await openRepo();

    // `checkoutTag` 是游离 HEAD，不走换分支动画
    await act(async () => {
      await useAppStore.getState().checkoutTag('v1.0.0');
    });
    expect(useAppStore.getState().switchEpoch).toBe(0);

    // 聚焦刷新走的是 refreshActiveTab（内部 reloadLog），同样不该动 epoch
    await act(async () => {
      await useAppStore.getState().refreshActiveTab();
    });
    expect(useAppStore.getState().switchEpoch).toBe(0);
    expect(useAppStore.getState().switching).toBe(false);
  });

  it('markSwitchSeen 只前进不后退：迟到的 animationend 不能把标记往回拨', () => {
    useAppStore.getState().markSwitchSeen(3);
    expect(useAppStore.getState().switchSeen).toBe(3);

    // 侧栏 ✓ 和列表的收尾先后不定，旧的那个晚到也不许把已播过的 epoch 当成没播
    useAppStore.getState().markSwitchSeen(1);
    expect(useAppStore.getState().switchSeen).toBe(3);

    useAppStore.getState().markSwitchSeen(4);
    expect(useAppStore.getState().switchSeen).toBe(4);
  });

  it('切换期间 switchTarget 指向目标分支，成功与失败都要归 null', async () => {
    await openRepo();

    await act(async () => {
      const pending = useAppStore.getState().checkout('feature/x');
      // 慢切换的浮标要写「正在切换到 feature/x…」，这一刻就得有名字
      expect(useAppStore.getState().switchTarget).toBe('feature/x');
      await pending;
    });
    expect(useAppStore.getState().switchTarget).toBeNull();

    // 失败路径同样要清：不清的话浮标会永远停在一个没切过去的分支上
    mock.failOnce('checkout_branch', 'GIT_FAILED');
    await act(async () => {
      await useAppStore.getState().checkout('feature/y');
    });
    expect(useAppStore.getState().switchTarget).toBeNull();
  });

  it('git status 不再挡在切换收尾前：它被调用时 epoch 已经递增', async () => {
    await openRepo();

    // 大仓库上一次 `git status` 就是秒级，它挡在 `switching` 后面等于把入场动画一起推后。
    // 这里用「调用 get_status 那一刻 epoch 是几」来钉住顺序：
    // 哪天有人把 refreshStatus 挪回 `await Promise.all([...])`，这里会掉成 0。
    const base = invokeMock.getMockImplementation() as
      | ((cmd: string, args?: unknown) => Promise<unknown>)
      | undefined;
    let epochWhenStatusStarted: number | null = null;
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'get_status') {
        epochWhenStatusStarted = useAppStore.getState().switchEpoch;
      }
      return base?.(cmd, args);
    });

    await act(async () => {
      await useAppStore.getState().checkout('feature/x');
    });

    expect(epochWhenStatusStarted).toBe(1);
    expect(useAppStore.getState().switchEpoch).toBe(1);
  });
});
