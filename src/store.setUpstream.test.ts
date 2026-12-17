// @vitest-environment jsdom
/**
 * `store.setUpstream` —— 参数透传 + 成功副文案分档。
 *
 * 这个动作有两条出路，**后端做什么、前端该说什么都不一样**：
 * - 目标上游在本地已经存在（`refs/remotes/origin/main` 在）→ `git branch --set-upstream-to`，
 *   一个提交都不动 → 副文案必须指向「获取更新」，不能让用户以为已经推过了；
 * - 远端没有这条分支 → `git push -u`，分支真的建上去了 → 副文案才可以说「已经建立」。
 *
 * 判据只能用**后端回的数量**（`updatedCount` / `commitCount`），不能在前端按入参猜：
 * 「传了 upstream 就是纯改配置」这个猜法，在远端没有那条分支时正好猜反。
 *
 * 另一半是参数本身：`branch` / `upstream` 必须一路透传到 IPC。省略 `upstream`
 * 等于「在远端补一条同名分支」，那是另一件事（上游失效的现场里，用户要的往往是把
 * 本地 `master` 关联到远端的 `main`）。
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
    pushCtx: null,
    pushCtxPath: '',
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/** 最后一次成功 toast 的 title / sub（没有就返回 undefined） */
function lastToast(): { title: string; sub?: string } | undefined {
  const list = useAppStore.getState().toasts;
  return list[list.length - 1];
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

describe('store · setUpstream', () => {
  it('纯改跟踪关系（后端回 0/0）→ 副文案指向「获取更新」，不说已经推了', async () => {
    mock = installMockGit();
    await openRepo();

    let outcome = '';
    await act(async () => {
      outcome = await useAppStore.getState().setUpstream('master', 'origin/main');
    });

    expect(outcome).toBe('ok');
    expect(mock.lastArgs('set_upstream')).toEqual({
      path: 'D:/tmp/fake-repo',
      branch: 'master',
      upstream: 'origin/main',
    });
    const toast = lastToast();
    expect(toast?.title).toBe('已关联到 origin/main');
    expect(toast?.sub).toContain('获取更新');
    expect(toast?.sub).not.toContain('已在远端建立');
  });

  it('走了 push -u（后端回 updatedCount>0）→ 副文案说分支已建立并关联', async () => {
    mock = installMockGit({
      setUpstreamReply: {
        updatedCount: 1,
        commitCount: 3,
        message: '已发布并关联到 origin/master',
      },
    });
    await openRepo();

    let outcome = '';
    await act(async () => {
      outcome = await useAppStore.getState().setUpstream('master', 'origin/master');
    });

    expect(outcome).toBe('ok');
    expect(mock.lastArgs('set_upstream')?.['upstream']).toBe('origin/master');
    const toast = lastToast();
    expect(toast?.title).toBe('已发布并关联到 origin/master');
    expect(toast?.sub).toContain('已在远端建立');
    // 这条路上「获取更新」不是下一步，别把人往反方向指
    expect(toast?.sub).not.toContain('获取更新');
  });

  it('不传参（工具栏「关联远端」）→ IPC 收到的是两个 null，行为与旧版一致', async () => {
    mock = installMockGit();
    await openRepo();

    await act(async () => {
      await useAppStore.getState().setUpstream();
    });

    expect(mock.count('set_upstream')).toBe(1);
    expect(mock.lastArgs('set_upstream')).toEqual({
      path: 'D:/tmp/fake-repo',
      branch: null,
      upstream: null,
    });
  });
});
