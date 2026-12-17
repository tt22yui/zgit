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
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { Toolbar } from '../Toolbar';
import { change, installMockGit, unmergedOpState, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import type { Branch } from '../../lib/types';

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
    /*
     * 推送上下文也是状态的一部分：`syncPush` 在「上游已失效」时会读它
     * （`pushCtx.state === 'upstreamDeleted'` 且 `pushCtxPath` 是本仓库才放行）。
     * 不重置的话，上一条用例留下的上下文会决定这一条发不发 `push` —— 靠声明顺序
     * 才对，早晚会踩。
     */
    pushCtx: null,
    pushCtxPath: '',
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

/**
 * 上游已经失效（`NO_UPSTREAM`）：`branch.master.remote = origin` 还配着，但远处那条
 * `origin/master` 已经没了（被改名成 `main` / 被删）。
 *
 * 这一组的四条契约，正是原来那版错的地方：
 * 1. **不报假数字**：`%(upstream:track)` 在上游 `gone` 时恒为 `0/0`，那不是「本地没有
 *    未推送的提交」，只是查不到 —— 所以既没有「本地未推送 0 个提交」，也没有
 *    「把本地 0 个提交推上去」这种自相矛盾的话；
 * 2. **「关联到远端现有分支」真的能用**：选中的候选要一路透传到 `set_upstream` 的
 *    `upstream` 参数（`git branch --set-upstream-to`，不动提交、不推送）；
 * 3. **「重新建立」不再空转**：原先走 `syncPush`，而 `syncPush` 在
 *    `!noUpstream && ahead === 0` 时直接 return（gone 的 ahead 恒为 0、upstream 又非
 *    null）—— 按钮 100% 空转。现在走 `set_upstream`，本态永远不会被那个 0 拦下；
 * 4. 远端一条分支都不剩时，只剩「重新建立」这一条路（且是推荐项）。
 */
describe('拉取受阻 · 上游已失效（upstreamGone）', () => {
  /** 本地 master：upstream 还指着 origin/master，但远端已经没有它了（ahead 被归零） */
  const goneLocal = (): Branch => ({
    name: 'master',
    isRemote: false,
    commitHash: '9b43b16aa',
    upstream: 'origin/master',
    ahead: 0,
    behind: 0,
    isCurrent: true,
  });

  const originBranch = (name: string): Branch => ({
    name,
    isRemote: true,
    commitHash: '21f0e08aa',
    upstream: null,
    ahead: 0,
    behind: 0,
    isCurrent: false,
  });

  /** 打开仓库 → 让 pull 报 NO_UPSTREAM → 点拉取 → 等决策框出现 */
  async function openGone(remote: Branch[]): Promise<void> {
    mock = installMockGit({ branches: { local: [goneLocal()], remote } });
    await openRepo();
    mock.failOnce('pull', 'NO_UPSTREAM', 'fatal: no upstream configured for branch master');
    renderSync();
    await userEvent.click(pullButton());
    await waitFor(() => {
      expect(screen.getByText('远端分支已经不在了')).toBeInTheDocument();
    });
  }

  /** 决策框内部（Toolbar 也在同一棵树上，断言一律限定在框里，免得撞上工具栏文案） */
  function dialog(): ReturnType<typeof within> {
    return within(screen.getByRole('dialog'));
  }

  it('事实区只说名字：不报「本地未推送 0 个提交」，也不说「把本地 0 个提交推上去」', async () => {
    await openGone([originBranch('origin/main')]);

    // 名字说得清楚
    expect(dialog().getByText('origin/master（已失效）')).toBeInTheDocument();
    expect(dialog().getByText('本地分支')).toBeInTheDocument();
    // 假数字与自相矛盾的文案一颗都不出现
    expect(dialog().queryByText('本地未推送')).toBeNull();
    expect(dialog().queryByText(/个提交/)).toBeNull();
    expect(screen.queryByText(/把本地 0 个提交推上去/)).toBeNull();
  });

  it('远端还有 origin/main：默认选中它，并给出「关联到 origin/main」这条推荐出路', async () => {
    await openGone([originBranch('origin/main')]);

    const radio = dialog().getByRole('radio', { name: 'origin/main' });
    expect(radio).toHaveAttribute('aria-checked', 'true');
    expect(dialog().getByRole('button', { name: /关联到 origin\/main/ })).toBeInTheDocument();
    expect(dialog().getByRole('button', { name: /重新建立 master/ })).toBeInTheDocument();
    expect(dialog().getByText('推荐')).toBeInTheDocument();
  });

  it('点「关联到 origin/main」→ 调 set_upstream(master, origin/main)，不推送', async () => {
    await openGone([originBranch('origin/main')]);

    await userEvent.click(dialog().getByRole('button', { name: /关联到 origin\/main/ }));

    await waitFor(() => {
      expect(mock.count('set_upstream')).toBe(1);
    });
    expect(mock.lastArgs('set_upstream')).toEqual({
      path: 'D:/tmp/fake-repo',
      branch: 'master',
      upstream: 'origin/main',
    });
    // 关联是「纯改 config」：既没 push，也没把这条已经没了的 origin/master 设回去
    expect(mock.count('push')).toBe(0);
    // 完事关掉决策框（结果由 toast 说）
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('点「重新建立 master」→ 调 set_upstream(master, origin/master)，不再被 ahead=0 拦下', async () => {
    await openGone([originBranch('origin/main')]);

    await userEvent.click(dialog().getByRole('button', { name: /重新建立 master/ }));

    await waitFor(() => {
      expect(mock.count('set_upstream')).toBe(1);
    });
    expect(mock.lastArgs('set_upstream')).toEqual({
      path: 'D:/tmp/fake-repo',
      branch: 'master',
      upstream: 'origin/master',
    });
    /*
     * 原来走 syncPush：本态 ahead 恒为 0 → 只弹一句「没有需要推送的提交」就 return，
     * 一次 push / set_upstream 都不会发。这两条断言就是那件事的回归锁。
     */
    expect(mock.count('push')).toBe(0);
    expect(useAppStore.getState().toasts.some((item) => item.title === '没有需要推送的提交')).toBe(
      false,
    );
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('远端有多条候选时可以改投：选中的那条决定 set_upstream 的 upstream 参数', async () => {
    await openGone([originBranch('origin/main'), originBranch('origin/dev')]);

    // 默认是排序后的第一条，选项卡片标题写的就是它 —— 用户看得见「会关联到哪」
    expect(dialog().getByRole('radio', { name: 'origin/dev' })).toHaveAttribute('aria-checked', 'true');
    expect(dialog().getByRole('button', { name: /关联到 origin\/dev/ })).toBeInTheDocument();

    await userEvent.click(dialog().getByRole('radio', { name: 'origin/main' }));

    expect(dialog().getByRole('radio', { name: 'origin/main' })).toHaveAttribute('aria-checked', 'true');
    expect(dialog().getByRole('radio', { name: 'origin/dev' })).toHaveAttribute(
      'aria-checked',
      'false',
    );

    await userEvent.click(dialog().getByRole('button', { name: /关联到 origin\/main/ }));

    await waitFor(() => {
      expect(mock.count('set_upstream')).toBe(1);
    });
    expect(mock.lastArgs('set_upstream')?.['upstream']).toBe('origin/main');
  });

  /*
   * 候选清单的两条防御规则，选错就是「点了必然失败」：
   * - 失效的 upstream **自己**不能进候选 —— 那等于让用户把它原样设回去，
   *   `--set-upstream-to` 指着一个不存在的 ref 必报错；
   * - 以 `HEAD` 结尾的符号引用（`origin/HEAD`）也不能进（后端 `for-each-ref` 已经滤过
   *   一遍，这里防别的来源）。
   *
   * `origin/master` 不是假想输入：分支被改名之后，本地那条 `refs/remotes/origin/master`
   * 有可能还留着（没 prune 过），而 track 已经报 `gone` —— 鬼影正好长得像候选。
   */
  it('候选过滤：失效的 upstream 自己与 */HEAD 符号引用都不进候选', async () => {
    await openGone([
      originBranch('origin/master'), // 就是那个已经失效的 upstream
      originBranch('origin/HEAD'), // 符号引用
      originBranch('origin/main'),
    ]);

    expect(
      dialog()
        .getAllByRole('radio')
        .map((node: HTMLElement) => node.textContent),
    ).toEqual(['origin/main']);
    // 默认选中项只能是真正可用的那条，不能是把用户送进死路的 origin/master
    expect(dialog().getByRole('radio', { name: 'origin/main' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(dialog().queryByRole('radio', { name: 'origin/master' })).toBeNull();
    expect(dialog().queryByRole('button', { name: /关联到 origin\/master/ })).toBeNull();
  });

  it('远端一条分支都不剩：只剩「重新建立」这一条路（且是推荐项）', async () => {
    await openGone([]);

    // 没有候选 → 没有可点的胶囊，也不该摆出一条「关联到 ∅」的空选项
    expect(dialog().queryAllByRole('radio')).toHaveLength(0);
    expect(dialog().queryByRole('button', { name: /关联到/ })).toBeNull();

    const recreate = dialog().getByRole('button', { name: /重新建立 master/ });
    expect(recreate).toBeInTheDocument();
    expect(dialog().getByText('推荐')).toBeInTheDocument();

    await userEvent.click(recreate);
    await waitFor(() => {
      expect(mock.count('set_upstream')).toBe(1);
    });
    expect(mock.lastArgs('set_upstream')?.['upstream']).toBe('origin/master');
  });
});
