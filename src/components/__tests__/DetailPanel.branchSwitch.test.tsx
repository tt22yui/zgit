// @vitest-environment jsdom
/**
 * E 区详情面板：**同一次挂载**里在「变更 / 贮藏 / 提交详情」三个分支之间切换（v0.3.17 回归）。
 *
 * ## 这条用例守的是什么
 *
 * 2026-xx 的线上事故：应用启动后**整个窗口空白**，日志里只有一句
 * `Uncaught Error: Rendered more hooks than during the previous render.`
 * 根因是 `DetailPanel` 里三个 hook（`prefs.detailTree` 订阅、`setPref` 订阅、
 * 目录折叠态的 `useState`）写在「提交详情」分支里 —— 也就是本组件**三处提前 `return`
 * 之后**。停在变更页 / 贮藏页时组件提前返回、少调用这三个 hook；一选中提交就多调用
 * 三个 → React 判定 hook 数量变了 → 卸载整棵树 → 窗口空白。
 *
 * ## 为什么原来的用例一条都没抓到
 *
 * 既有 `DetailPanel*.test.tsx` 每条都是「装好 store → `render()` 一次 → 断言」：
 * 单次挂载、单次渲染，hook 数在一条用例内部**始终一致**，永远不会触发这个检查。
 * 要抓到它，必须让**同一棵已挂载的组件**先后渲染两个 hook 数不同的分支 ——
 * 也就是下面 `rerender` 出来的这些用例。
 *
 * 反向（详情 → 变更）同样要钉：那次是「hook 变少」，React 抛的是
 * `Rendered fewer hooks than expected`，症状一样（整窗空白），只是报错文案不同。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { DetailPanel } from '../DetailPanel';
import { change, installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { CommitDetail } from '../../lib/types';

const REPO = 'D:/tmp/fake-repo';
const HEAD_HASH = '9b43b16aa';
const HEAD_MSG = 'feat: ZGit 一期原型（可交互 HTML）';

/**
 * 复位 store。
 *
 * 与 `DetailPanel.fileMenu.test.tsx` 的 `reset()` 同一套：`prefs` 也要复位，
 * 否则上一条用例点开的「树状视图」（`prefs.detailTree`）会漏到下一条里，
 * 让详情分支的文件行结构悄悄变样。
 */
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
    stashList: [],
    view: 'changes',
    commit: null,
    stash: null,
    sel: [],
    anchor: null,
    activeFile: null,
    busy: null,
    bgSync: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    menu: null,
    overlay: null,
    toasts: [],
    commitDetail: null,
    stashDetail: null,
    detailLoading: false,
  });
}

/** 打开假仓库并停在**变更**分支（`view === 'changes'`、没有选中提交 / 贮藏）。 */
async function mountInChanges(): Promise<void> {
  installMockGit({ files: [change('src/a.ts', false)] });
  await act(async () => {
    await useAppStore.getState().openRepo(REPO);
    useAppStore.getState().setView('changes');
  });
}

/** 把 store 切到**提交详情**分支（历史视图 + 选中 HEAD）。 */
async function goCommitDetail(): Promise<void> {
  await act(async () => {
    useAppStore.getState().setView('history');
    await useAppStore.getState().selectCommit(HEAD_HASH);
  });
}

/** 把 store 切回**变更**分支。 */
async function goChanges(): Promise<void> {
  await act(async () => {
    useAppStore.getState().setView('changes');
  });
}

/** 变更分支已在屏：提交框是 `.detail` 的第一个子元素。 */
function expectChangesBranch(container: HTMLElement): void {
  expect(container.querySelector('.detail > .commit-box')).not.toBeNull();
  expect(container.querySelector('#msgBox')).not.toBeNull();
  // 提交详情的头部不该出现（两个分支互斥）
  expect(container.querySelector('.d-head')).toBeNull();
}

/** 提交详情已在屏：消息头 + 推送状态行 + 文件清单。 */
function expectCommitDetailBranch(container: HTMLElement): void {
  expect(container.querySelector('.d-head .d-msg')?.textContent).toBe(HEAD_MSG);
  expect(container.querySelector('[data-push-state]')).not.toBeNull();
  expect(container.querySelectorAll('.d-files .d-file')).toHaveLength(1);
  // 变更分支的提交框不该出现
  expect(container.querySelector('#msgBox')).toBeNull();
}

beforeEach(() => {
  reset();
});

describe('DetailPanel · 分支切换不改变 hook 数量（v0.3.17）', () => {
  /**
   * 事故现场：启动停在变更页 → 历史里点一条提交。
   *
   * 旧实现里这次切换是「hook 从 N 变到 N+3」，React 直接抛
   * `Rendered more hooks than during the previous render` —— `act()` 会把渲染错误
   * 原样抛出，所以这条用例在旧代码上必红、不会假装通过。
   */
  it('变更 → 提交详情：同一棵挂载不抛错，详情正常出现', async () => {
    await mountInChanges();
    const { container } = render(<DetailPanel />);
    expectChangesBranch(container);

    await goCommitDetail();

    expectCommitDetailBranch(container);
    expect(screen.getByText('已推送')).toBeInTheDocument();
  });

  /**
   * 反向：详情 → 变更。这次 hook 是**变少**，React 抛
   * `Rendered fewer hooks than expected`（症状一样：整窗空白）。
   *
   * 独立成一条而不是并在上一条里：两条方向不同的回归各自都能单独红，
   * 将来谁把 hook 又挪回分支里，报错位置立刻指得出来。
   */
  it('提交详情 → 变更：反向切换同样不抛错，变更分支正常出现', async () => {
    await mountInChanges();
    await goCommitDetail();
    const { container } = render(<DetailPanel />);
    expectCommitDetailBranch(container);

    await goChanges();

    expectChangesBranch(container);
    expect(screen.getByText('点左侧文件行预览内容，双击在新窗口比对')).toBeInTheDocument();
  });

  /**
   * 贮藏分支也带提前 `return`（`item === undefined` 时的「这条贮藏已经不存在」+ 正常贮藏详情），
   * 而且它**优先于** `view` —— 事故里「停在贮藏页再选提交」是一条同样能复现的路径，
   * 只测变更页等于只守两条 return 里的一条。
   */
  it('贮藏 → 提交详情：贮藏分支的提前 return 之后切到详情也不抛错', async () => {
    installMockGit({
      stashes: [
        {
          index: 0,
          msg: 'WIP: 试试贮藏',
          branch: 'main',
          base: '9b43b16a',
          ts: '2024-05-01T10:00:00+08:00',
          fileCount: 1,
        },
      ],
    });
    await act(async () => {
      await useAppStore.getState().openRepo(REPO);
      await useAppStore.getState().selectStash(0);
    });
    const { container } = render(<DetailPanel />);
    expect(screen.getByText('弹出到工作区')).toBeInTheDocument();

    // 先退出贮藏分支（此时仍在变更视图），再选提交 —— 三步挂在同一棵树上
    await act(async () => {
      await useAppStore.getState().selectStash(null);
    });
    await goCommitDetail();

    expectCommitDetailBranch(container);
    expect(screen.queryByText('弹出到工作区')).toBeNull();
  });
});

/* ==================== v0.3.17：被移动的那两个状态（树状视图）仍然能用 ==================== */

/**
 * 这三个 hook 被从「提交详情」分支提到函数顶部，**取值位置变了、行为不能变**。
 *
 * 之前详情面板的树状视图（`prefs.detailTree` 开关 + `foldedDirs` 目录折叠）一条用例都没有，
 * 所以「把 `setFoldedDirs` 提上去之后还能不能折叠」没有任何东西把守。这一组补上：
 * 它既证明搬迁没有改变语义，也让「树状视图」这个当初引入 bug 的功能本身有回归网。
 */
describe('DetailPanel · 详情文件清单的树状视图（hook 上移后仍生效）', () => {
  /** 把提交详情的文件清单换成三份、两个目录。 */
  function setCommitFiles(paths: readonly string[]): void {
    const detail = useAppStore.getState().commitDetail;
    if (detail === null) {
      throw new Error('详情还没读回来');
    }
    const next: CommitDetail = {
      ...detail,
      files: paths.map((path) => change(path, false) as CommitDetail['files'][number]),
    };
    useAppStore.setState({ commitDetail: next });
  }

  /** 进详情分支、清单一共三份文件（`src/` 两份 + `docs/` 一份）。 */
  async function mountDetailWithFiles(): Promise<HTMLElement> {
    await mountInChanges();
    await goCommitDetail();
    setCommitFiles(['src/a.ts', 'src/b.ts', 'docs/c.md']);
    const { container } = render(<DetailPanel />);
    expect(container.querySelectorAll('.d-files .d-file')).toHaveLength(3);
    return container;
  }

  it('点「树状」→ 写进 prefs.detailTree，文件按目录分组；再点回「平铺」恢复平铺', async () => {
    const container = await mountDetailWithFiles();
    // 默认平铺：没有目录行
    expect(container.querySelectorAll('.d-dir-row')).toHaveLength(0);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '切换为树视图' }));
    });

    // 开关写的是偏好（与两个 `changeTree*` 同构）
    expect(useAppStore.getState().prefs.detailTree).toBe(true);
    /*
     * v0.3.20：目录名不再有自己的类（`.d-dir-name` 已随「两棵树共用一颗 DirRow」一起
     * 撤掉 —— 它只会给左侧变更树的 DOM 串进一个详情的 `d-` 类），改按共用的
     * `.d-dir-row .p > .dir` 取文字。断言强度不变：仍然是「两个目录、名字与顺序」。
     */
    expect(
      [...container.querySelectorAll('.d-dir-row .p > .dir')].map((node) => node.textContent),
    ).toEqual(['src', 'docs']);
    // 文件行数量不变，只是被分到了目录组里
    expect(container.querySelectorAll('.d-files .d-file')).toHaveLength(3);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '切换为平铺视图' }));
    });
    expect(useAppStore.getState().prefs.detailTree).toBe(false);
    expect(container.querySelectorAll('.d-dir-row')).toHaveLength(0);
  });

  /**
   * `foldedDirs` 是提上来的那个 `useState`：折叠态**只在本次展示里有效**（不写偏好），
   * 点目录行收起该组文件、再点展开。
   */
  it('点目录行收起该组文件、再点展开（折叠态不写进偏好）', async () => {
    const container = await mountDetailWithFiles();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '切换为树视图' }));
    });

    const srcRow = container.querySelector('.d-dir-group .d-dir-row');
    expect(srcRow).not.toBeNull();
    expect(container.querySelectorAll('.d-files .d-file')).toHaveLength(3);

    // 收起 src/ → 只少掉它的两份文件
    await act(async () => {
      fireEvent.click(srcRow as Element);
    });
    expect(container.querySelector('.d-dir-row.is-folded')).not.toBeNull();
    expect(container.querySelectorAll('.d-files .d-file')).toHaveLength(1);
    expect(container.querySelector('.d-file .p')?.textContent).toContain('docs/c.md');
    // 折叠态不进偏好（只有本次展示状态）
    expect(useAppStore.getState().prefs.detailTree).toBe(true);

    // 再点一次展开
    await act(async () => {
      fireEvent.click(container.querySelector('.d-dir-row') as Element);
    });
    expect(container.querySelector('.d-dir-row.is-folded')).toBeNull();
    expect(container.querySelectorAll('.d-files .d-file')).toHaveLength(3);
  });

  it('只有一个文件时不显示树状 / 平铺切换按钮（建不出目录树）', async () => {
    await mountInChanges();
    await goCommitDetail();
    const { container } = render(<DetailPanel />);
    expect(container.querySelectorAll('.d-files .d-file')).toHaveLength(1);
    expect(container.querySelector('.d-tree-btn')).toBeNull();
  });
});
