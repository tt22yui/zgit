// @vitest-environment jsdom
/**
 * v0.3.3：拉取受阻的决策框（`PullBlockedModal`）。
 *
 * 覆盖四条契约：
 * 1. 分叉 → 打开决策框（不是普通错误弹窗），并给出「变基更新 / 强制更新」两条路；
 * 2. **危险项第一次点只展开确认句**，不执行 —— 行内二次确认的全部意义就在这一条；
 * 3. 工作区挡住 → 事实区把挡路的文件列出来（后端把清单放在 `detail`，逐行）；
 * 4. detached HEAD → 拉取按钮直接禁用（不再点下去才报「不在任何分支上」）。
 *
 * 认证失败、纯网络错误故意**不在**这张表里：它们没有可选的「路」，仍走普通错误弹窗。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { Toolbar } from '../Toolbar';
import { change, installMockGit, unmergedOpState, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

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

function renderSync(): void {
  render(
    <>
      <Toolbar />
      <ModalHost />
    </>,
  );
}

function pullButton(): HTMLElement {
  const node = document.querySelector('#syncAllBtn');
  if (node === null) {
    throw new Error('没有 #syncAllBtn');
  }
  return node as HTMLElement;
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

describe('拉取受阻 · 分叉', () => {
  it('DIVERGED → 打开决策框，给出变基与强制两条路', async () => {
    mock = installMockGit({ ahead: 3 });
    await openRepo();
    mock.failOnce('pull', 'DIVERGED', 'fatal: Not possible to fast-forward, aborting.');
    renderSync();

    await userEvent.click(pullButton());

    await waitFor(() => {
      expect(screen.getByText('本地和远端都有新提交')).toBeInTheDocument();
    });
    // 事实区用数字说话
    expect(screen.getByText('本地未推送')).toBeInTheDocument();
    expect(screen.getByText('3 个提交')).toBeInTheDocument();
    // 两条出路 + 推荐标签
    expect(screen.getByRole('button', { name: /变基更新/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /强制更新/ })).toBeInTheDocument();
    expect(screen.getByText('推荐')).toBeInTheDocument();
    // 不能同时冒出那个只说「去终端」的错误弹窗
    expect(screen.queryByText('本地与远端已分叉，需要手动合并')).toBeNull();
  });

  it('危险项第一次点只展开确认句，不执行动作', async () => {
    mock = installMockGit({ ahead: 3 });
    await openRepo();
    mock.failOnce('pull', 'DIVERGED', 'fatal: Not possible to fast-forward, aborting.');
    renderSync();
    await userEvent.click(pullButton());
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /强制更新/ })).toBeInTheDocument();
    });

    await userEvent.click(screen.getByRole('button', { name: /强制更新/ }));

    // 确认句出现，且弹窗仍是这一个（没有跳到 forceUpdate）
    expect(screen.getByText(/确定丢弃这 3 个提交/)).toBeInTheDocument();
    const overlay = useAppStore.getState().overlay;
    expect(overlay !== null && typeof overlay === 'object' && overlay.kind).toBe('pullBlocked');
  });
});

describe('拉取受阻 · 工作区挡住', () => {
  it('WORKTREE_DIRTY → 事实区列出挡路文件（detail 逐行）', async () => {
    mock = installMockGit({ ahead: 0 });
    await openRepo();
    mock.failOnce('pull', 'WORKTREE_DIRTY', 'a.txt\nsrc/b.ts');
    renderSync();

    await userEvent.click(pullButton());

    await waitFor(() => {
      expect(screen.getByText('有 2 个文件的改动会被覆盖')).toBeInTheDocument();
    });
    expect(screen.getByText('a.txt、src/b.ts')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /贮藏并更新/ })).toBeInTheDocument();
  });

  /*
   * 有些拦截只给一句话、不带文件名 —— 典型是 rebase 路径的
   * `cannot pull with rebase: You have unstaged changes`。
   *
   * 这时候清单只能从工作区状态里补：弹窗要回答的正是「哪些文件挡住了」，
   * 空着等于没回答，用户还得自己去变更页里数。
   */
  it('报错没带文件名时，从工作区状态里补出清单', async () => {
    mock = installMockGit({ files: [change('a.txt', false), change('src/b.ts', false)] });
    await openRepo();
    expect(useAppStore.getState().status?.changes.length).toBe(2);
    mock.failOnce('pull', 'WORKTREE_DIRTY', '');
    renderSync();

    await userEvent.click(pullButton());

    await waitFor(() => {
      expect(screen.getByText('有 2 个文件的改动会被覆盖')).toBeInTheDocument();
    });
    expect(screen.getByText('a.txt、src/b.ts')).toBeInTheDocument();
  });
});

describe('拉取 · detached HEAD', () => {
  it('游离 HEAD 时拉取按钮禁用', async () => {
    mock = installMockGit({ detached: true });
    await openRepo();
    renderSync();
    expect(pullButton()).toBeDisabled();
  });
});

/**
 * 第二类「停在半路」：索引里有未合并项，但**不是**任何多步操作的中途
 * （`unmerged`，典型是「贮藏并更新」恢复改动撞车）。
 *
 * 它与合并 / 变基的关键差异是**没有 `--abort` 可跑**：`git stash pop` 早已把改动写进
 * 工作区与 index，没有「回到开始之前」这回事。所以弹窗里不能出现「放弃」——
 * 那是必然失败的选项，点了只会多一条错误。也不该说「继续解冲突」（没有这个动作）。
 */
describe('拉取受阻 · 索引里有未合并项', () => {
  it('只给「打开冲突视图」一条路，不出现「放弃」', async () => {
    mock = installMockGit({ opState: unmergedOpState(['a.txt', 'src/b.ts']) });
    await openRepo();
    act(() => {
      useAppStore.setState({ view: 'changes' });
    });
    mock.failOnce('pull', 'OPERATION_CONFLICT', 'fatal: 有未解决的冲突');
    renderSync();

    await userEvent.click(pullButton());

    await waitFor(() => {
      expect(screen.getByText('还有 2 个冲突文件没解决')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /打开冲突视图/ })).toBeInTheDocument();
    // 必然失败的选项一颗都不给
    expect(screen.queryByRole('button', { name: /放弃/ })).toBeNull();
    // 也不能说「继续解冲突」：这一态没有 continue 动作
    expect(screen.queryByRole('button', { name: /继续/ })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: /打开冲突视图/ }));
    await waitFor(() => {
      expect(useAppStore.getState().view).toBe('conflict');
    });
  });
});
