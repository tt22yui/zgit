// @vitest-environment jsdom
/**
 * `syncPush` 的返回值（v0.3.10）。
 *
 * 这个返回值是推送动效唯一的「结果信号」：`syncPush` 自己把错误吞进 toast / 弹窗，
 * 调用方从外面看不到成没成，而动效在失败时必须把卡片收回来、把数字交还给 ahead。
 *
 * 三态各钉一条，顺带守住「skip 不能真的发命令」—— 动效是拿 ahead > 0 当前置条件的，
 * 一旦 skip 也发 push，两边对同一次点击的理解就不一致了。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, type MockGit } from './test/gitMock';
import { useAppStore } from './store';

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    env: 'ready',
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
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
    busy: null,
    logLoading: false,
    moreLoading: false,
    statusLoading: false,
    detailLoading: false,
    repoError: null,
    activeFile: null,
    toasts: [],
    pendingStage: null,
    committing: false,
    bgSync: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

describe('store · syncPush 的结局', () => {
  it('成功 → "ok"', async () => {
    installMockGit({ ahead: 2 });
    await openRepo();

    let outcome = '';
    await act(async () => {
      outcome = await useAppStore.getState().syncPush();
    });

    expect(outcome).toBe('ok');
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('被拒 → "fail"（错误已经交给弹窗，返回值只回答「成没成」）', async () => {
    mock = installMockGit({ ahead: 1 });
    await openRepo();
    mock.failOnce('push', 'NON_FAST_FORWARD', 'fatal: failed to push some refs');

    let outcome = '';
    await act(async () => {
      outcome = await useAppStore.getState().syncPush();
    });

    expect(outcome).toBe('fail');
    expect(useAppStore.getState().busy).toBeNull();
  });

  it('ahead=0 → "skip"，并且一条 push 都不发', async () => {
    mock = installMockGit({ ahead: 0 });
    await openRepo();

    let outcome = '';
    await act(async () => {
      outcome = await useAppStore.getState().syncPush();
    });

    expect(outcome).toBe('skip');
    expect(mock.count('push')).toBe(0);
  });
});
