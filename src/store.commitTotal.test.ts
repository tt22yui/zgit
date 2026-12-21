// @vitest-environment jsdom
/**
 * v1.2.12 · `refreshCommitTotal()`（状态栏「共 M 个提交」的数据源）的 caching 契约：
 *
 * 1. 打开仓库会拉一次 `get_commit_total`，结果写进 `commitTotal`；
 * 2. 同一个 HEAD 再刷新 → 缓存命中，不再发 IPC（`rev-list --count` 是 O(全量提交)）；
 * 3. HEAD 变了（提交 / 重置 / 切分支 / amend / revert…）→ 重新查；
 * 4. 空仓库（HEAD 为空）→ 直接 0，不发 IPC；
 * 5. 失败静默（不抛、不弹错，保留 `null` / 旧值）；
 * 6. 非当前激活仓库的调用不改当前显示值。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';

function reset(): void {
  const prefs = cloneDefaults();
  useAppStore.setState({
    prefs,
    cols: { ...prefs.cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    commitTotal: null,
    busy: null,
    toasts: [],
  });
}

beforeEach(() => {
  reset();
});

describe('refreshCommitTotal · 缓存与刷新', () => {
  it('打开仓库拉一次总数并写入 commitTotal；同 HEAD 刷新不再发 IPC', async () => {
    const mock = installMockGit({ commitTotal: 42 });

    await useAppStore.getState().openRepo('D:/tmp/ct-a');
    expect(useAppStore.getState().commitTotal).toBe(42);
    const callsAfterOpen = mock.count('get_commit_total');
    expect(callsAfterOpen).toBe(1);

    // 同一个 HEAD 刷新两次：缓存命中，计数不变
    await useAppStore.getState().refreshActiveTab();
    await useAppStore.getState().refreshCommitTotal();
    expect(mock.count('get_commit_total')).toBe(callsAfterOpen);
    expect(useAppStore.getState().commitTotal).toBe(42);
  });

  it('HEAD 变了（提交 / 重置之后）→ 重新查一次', async () => {
    const mock = installMockGit({ commitTotal: 42 });
    await useAppStore.getState().openRepo('D:/tmp/ct-b');
    expect(mock.count('get_commit_total')).toBe(1);

    // 模拟写操作后分支与 repo 的 HEAD 都换成了新 commit
    const state = useAppStore.getState();
    useAppStore.setState({
      repo: state.repo === null ? null : { ...state.repo, headHash: 'newhead' },
      branches: {
        ...state.branches,
        local: state.branches.local.map((branch) =>
          branch.isCurrent ? { ...branch, commitHash: 'newhead-full' } : branch,
        ),
      },
    });
    await useAppStore.getState().refreshCommitTotal();

    expect(mock.count('get_commit_total')).toBe(2);
    expect(useAppStore.getState().commitTotal).toBe(42);
  });

  it('空仓库（HEAD 为空）→ 直接给 0，不发 IPC', async () => {
    const mock = installMockGit({});
    useAppStore.setState({
      openTabs: ['D:/tmp/ct-empty'],
      activeTab: 'D:/tmp/ct-empty',
      repo: {
        path: 'D:/tmp/ct-empty',
        name: 'ct-empty',
        gitVersion: 'git version test',
        currentBranch: 'main',
        detached: false,
        headHash: '',
        ahead: 0,
        behind: 0,
        hasRemote: false,
        remotes: [],
        remoteUrls: {},
        lastFetchAt: null,
        userConfigured: true,
        worktreeClean: true,
        changeCount: 0,
      },
      branches: { local: [], remote: [], tags: [] },
      commitTotal: 999,
    });

    await useAppStore.getState().refreshCommitTotal();

    expect(useAppStore.getState().commitTotal).toBe(0);
    expect(mock.count('get_commit_total')).toBe(0);
  });

  it('失败静默：commitTotal 保持 null，不抛错（下一轮刷新仍会重试）', async () => {
    const mock = installMockGit({ commitTotal: 7 });
    // 打开仓库期间 `activate` 与 refresh 的 `applyRepo` 都可能各发起一次查询（失败不进缓存），
    // 这里让这一整轮的调用全部失败 —— 断言的是「失败不抛错、不写假值」。
    mock.failTimes('get_commit_total', 9, 'GIT_FAILED');

    await expect(useAppStore.getState().openRepo('D:/tmp/ct-fail')).resolves.not.toThrow();
    expect(useAppStore.getState().commitTotal).toBeNull();
  });

  it('传入的不是当前激活仓库 → 不查、不改当前显示值', async () => {
    const mock = installMockGit({ commitTotal: 42 });
    await useAppStore.getState().openRepo('D:/tmp/ct-c');
    const calls = mock.count('get_commit_total');

    await useAppStore.getState().refreshCommitTotal('D:/tmp/some-other-repo');

    expect(mock.count('get_commit_total')).toBe(calls);
    expect(useAppStore.getState().commitTotal).toBe(42);
  });
});
