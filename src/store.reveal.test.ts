// @vitest-environment jsdom
/**
 * 「跳转到该标签」的 store 约定。
 *
 * 两件事必须分开：提交**已经在这段历史里**时只选中 + 发滚动信号，绝不动筛选器
 * （用户的空间感不被打断）；不在（更老的标签，只加载了 2000 条）才以它为起点重拉
 * 一段，并把选择器切成「标签 · x」。混成一条就会变成「点一下跳转，整个历史换了」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, type MockGit } from './test/gitMock';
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
    view: 'changes',
    commit: null,
    commitSel: [],
    commitAnchor: null,
    stash: null,
    filter: null,
    revealHash: null,
    revealAlign: 'center',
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

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

beforeEach(() => {
  reset();
  mock = installMockGit({});
});

describe('revealCommit · 跳转到该标签', () => {
  it('提交已在当前历史里：只选中 + 给滚动信号，筛选器不动', async () => {
    await openRepo();
    const hash = useAppStore.getState().log[0]?.hash ?? '';
    expect(hash).not.toBe('');

    const before = mock.count('get_log');
    const beforeFilter = useAppStore.getState().filter;
    await act(async () => {
      await useAppStore.getState().revealCommit(hash, 'v1.2.3');
    });

    const state = useAppStore.getState();
    expect(state.view).toBe('history');
    expect(state.commit).toBe(hash);
    expect(state.revealHash).toBe(hash);
    // 关键：没有为了「跳一下」去重拉历史，筛选器也没被换掉
    expect(state.filter).toBe(beforeFilter);
    expect(mock.count('get_log')).toBe(before);
  });

  it('提交不在当前历史里：以它为起点重拉，并把选择器切成标签', async () => {
    await openRepo();
    const older = 'deadbeef00000000000000000000000000000000';

    await act(async () => {
      await useAppStore.getState().revealCommit(older, 'v0.0.1');
    });

    const state = useAppStore.getState();
    // 重拉时用这条提交当起点，列表第一行就会是它
    expect(mock.lastArgs('get_log')?.['rev']).toBe(older);
    expect(state.filter).toMatchObject({ kind: 'tag', name: 'v0.0.1', hash: older });
    expect(state.commit).toBe(older);
    expect(state.revealHash).toBe(older);
  });

  it('标签跳转用居中（`revealAlign: center`）—— 不是「当前位置变了」', async () => {
    await openRepo();
    const hash = useAppStore.getState().log[0]?.hash ?? '';
    await act(async () => {
      await useAppStore.getState().revealCommit(hash, 'v1.2.3');
    });
    expect(useAppStore.getState().revealAlign).toBe('center');
  });

  it('hash 为空（标签还没加载出来）时什么都不做', async () => {
    await openRepo();
    const before = { view: useAppStore.getState().view, commit: useAppStore.getState().commit };
    await act(async () => {
      await useAppStore.getState().revealCommit('', 'v1');
    });
    expect(useAppStore.getState().view).toBe(before.view);
    expect(useAppStore.getState().commit).toBe(before.commit);
  });
});

describe('resetTo / checkoutCommit · 落点信号（v0.3.17，计划第 20 条）', () => {
  it('重置成功 → 发出 revealHash 且对齐方式是 auto（只在视口外才滚）', async () => {
    await openRepo();
    const target = useAppStore.getState().log[1]?.hash ?? '';
    expect(target).not.toBe('');

    await act(async () => {
      await useAppStore.getState().resetTo(target, 'hard');
    });

    const state = useAppStore.getState();
    expect(mock.lastArgs('reset_to')).toMatchObject({ hash: target, mode: 'hard' });
    expect(state.revealHash).toBe(target);
    expect(state.revealAlign).toBe('auto');
  });

  it('检出提交成功 → 同样落点（HEAD 也落到那条提交上）', async () => {
    await openRepo();
    const target = useAppStore.getState().log[2]?.hash ?? '';

    await act(async () => {
      await useAppStore.getState().checkoutCommit(target);
    });

    expect(useAppStore.getState().revealHash).toBe(target);
    expect(useAppStore.getState().revealAlign).toBe('auto');
  });

  it('回滚 / 拣选不发落点信号（它们生成的是新提交，原始 hash 不该被滚到）', async () => {
    await openRepo();
    const source = useAppStore.getState().log[1]?.hash ?? '';

    await act(async () => {
      await useAppStore.getState().revertCommit(source);
    });
    expect(useAppStore.getState().revealHash).toBeNull();

    await act(async () => {
      await useAppStore.getState().cherryPick(source);
    });
    expect(useAppStore.getState().revealHash).toBeNull();
  });
});
