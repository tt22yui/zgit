// @vitest-environment jsdom
/**
 * 合并更新 / 变基更新的**返回结局**（v0.4.7）。
 *
 * 为什么这条要在 store 层钉：菜单里这两项现在也走拉取那套三段式动效，
 * 动效靠 `run()` 的返回值决定「飞不飞 / 是不是失败」。以前它们返回 `void`，
 * 于是只能各写一份 `void xxx()` —— 下拉里两项就成了全站唯一没有动效的同步操作。
 *
 * 三个结局的口径（与 `syncPull` 一致）：
 * - `'ok'`：真的动了（远端有新东西，或本地提交被重放/合并）；
 * - `'skip'`：什么都没发生（忙碌 / 无 remote / 工作区脏 / 用户切走 / **冲突停在半路**）；
 * - `'fail'`：真的失败（认证、超时、git 报错），动效要把按钮泛红。
 *
 * 冲突归 `'skip'` 而不是 `'fail'` 是关键：停在半路时界面由冲突视图接管，
 * 这时候飞一摞卡片、把按钮刷成红的，都是在给用户讲错故事。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, invokeMock } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';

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

/** 这一段里调过哪些拉取命令（用来证明「走的是 rebase / merge，不是 ff」）。 */
function pullCommands(): string[] {
  return invokeMock.mock.calls.map((call) => String(call[0])).filter((cmd) => cmd.startsWith('pull'));
}

function toastTitles(): string[] {
  return useAppStore.getState().toasts.map((toast) => toast.title);
}

beforeEach(() => {
  reset();
  invokeMock.mockClear();
});

describe('变基更新 · 返回结局', () => {
  it('真的重放了提交 → ok，且调的是 pull_rebase（不是 pull）', async () => {
    installMockGit({ files: [] });
    await openRepo();
    invokeMock.mockClear();

    let outcome: string | null = null;
    await act(async () => {
      outcome = await useAppStore.getState().syncPullRebase();
    });

    expect(outcome).toBe('ok');
    expect(pullCommands()).toContain('pull_rebase');
    expect(pullCommands()).not.toContain('pull');
    // 结局由 store 自己播报（动效那边是 quiet，不重复弹）
    expect(toastTitles().some((title) => title.includes('变基'))).toBe(true);
  });

  it('没有 remote → skip，一条 IPC 都不发', async () => {
    installMockGit({ files: [], hasRemote: false });
    await openRepo();
    invokeMock.mockClear();

    let outcome: string | null = null;
    await act(async () => {
      outcome = await useAppStore.getState().syncPullRebase();
    });

    expect(outcome).toBe('skip');
    expect(pullCommands()).toHaveLength(0);
    expect(toastTitles().some((title) => title.includes('没有配置远程地址'))).toBe(true);
  });

  it('有已跟踪的改动 → skip（变基自己那条约等于 git 的预检）', async () => {
    installMockGit({
      files: [
        { path: 'src/a.ts', origPath: null, status: 'M', add: 1, del: 0, binary: false, staged: false },
      ],
    });
    await openRepo();
    invokeMock.mockClear();

    let outcome: string | null = null;
    await act(async () => {
      outcome = await useAppStore.getState().syncPullRebase();
    });

    expect(outcome).toBe('skip');
    expect(pullCommands()).toHaveLength(0);
    expect(toastTitles().some((title) => title.includes('先提交或贮藏'))).toBe(true);
  });

  it('守护 busy：另一件事在跑时 → skip', async () => {
    installMockGit({ files: [] });
    await openRepo();
    act(() => {
      useAppStore.setState({ busy: { kind: 'push', label: '推送中', path: 'D:/tmp/fake-repo' } });
    });
    invokeMock.mockClear();

    let outcome: string | null = null;
    await act(async () => {
      outcome = await useAppStore.getState().syncPullRebase();
    });

    expect(outcome).toBe('skip');
    expect(pullCommands()).toHaveLength(0);
  });
});

describe('合并更新 · 返回结局', () => {
  it('真的合并了 → ok，且调的是 pull_merge', async () => {
    installMockGit({ files: [] });
    await openRepo();
    invokeMock.mockClear();

    let outcome: string | null = null;
    await act(async () => {
      outcome = await useAppStore.getState().syncPullMerge();
    });

    expect(outcome).toBe('ok');
    expect(pullCommands()).toContain('pull_merge');
    expect(toastTitles().length).toBeGreaterThan(0);
  });

  it('没有 remote → skip', async () => {
    installMockGit({ files: [], hasRemote: false });
    await openRepo();
    invokeMock.mockClear();

    let outcome: string | null = null;
    await act(async () => {
      outcome = await useAppStore.getState().syncPullMerge();
    });

    expect(outcome).toBe('skip');
    expect(pullCommands()).toHaveLength(0);
  });
});
