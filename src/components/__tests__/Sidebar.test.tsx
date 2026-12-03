// @vitest-environment jsdom
/**
 * 侧栏（S-32 / S-33）组件级测试。
 *
 * 覆盖：
 * 1. 贮藏空态文案是「点 + 收纳当前改动」（本轮修掉的错别字）；
 * 2. 区块头 `+` → 先出「新建贮藏」确认弹窗，确认后 `stash_push`，成功后列表多一条、选中新贮藏；
 * 3. 贮藏行右键菜单「恢复并删除」→ `stash_pop` 且 index 正确；
 * 4. 分支行双击 → `checkout_branch`。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Sidebar } from '../Sidebar';
import { ModalHost } from '../Modal';
import { TooltipLayer } from '../Tooltip';
import { change, idleOpState, installMockGit, unmergedOpState, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import type { BranchSet, Stash } from '../../lib/types';

const STASH: Stash = {
  index: 0,
  msg: 'WIP on main: 9b43b16 feat: ZGit 一期原型',
  branch: 'main',
  base: '9b43b16',
  ts: '2026-10-28T09:00:00+08:00',
  fileCount: 2,
};

function resetStore(): void {
  useAppStore.setState({
    // v0.3：多仓库会话字段也要清（否则上一个用例的标签会被「打开或激活」直接复用）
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
    switching: false,
    switchEpoch: 0,
    switchSeen: 0,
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

describe('Sidebar · 贮藏（S-33 / P0-11）', () => {
  it('空态文案是「没有贮藏 · 点 + 收纳当前改动」', async () => {
    mock = installMockGit({ files: [change('src/a.ts', false)] });
    await openRepo();

    render(<Sidebar />);
    expect(screen.getByText('没有贮藏 · 点 + 收纳当前改动')).toBeInTheDocument();
  });

  it('点区块头 + 先出确认弹窗，确认后才调用 stash_push', async () => {
    mock = installMockGit({ files: [change('src/a.ts', false), change('src/b.ts', false)] });
    await openRepo();

    render(
      <>
        <Sidebar />
        <ModalHost />
      </>,
    );
    // v0.3.2：`+` 不再直接贮藏（那会当场清空工作区），先弹确认框
    // v0.5：纯图标按钮的可访问名改由 `tipIcon` 的 `aria-label` 给（「新建贮藏」），
    //       「会先确认」这句退到气泡说明行
    await userEvent.click(screen.getByRole('button', { name: '新建贮藏' }));
    expect(await screen.findByText('新建贮藏')).toBeInTheDocument();
    expect(mock.count('stash_push')).toBe(0);

    await userEvent.click(screen.getByRole('button', { name: '贮藏' }));
    await waitFor(() => {
      expect(mock.count('stash_push')).toBe(1);
    });
    // 贮藏信息带分支与基础提交（git 风格 WIP on <branch>: <base>）
    const args = mock.lastArgs('stash_push');
    expect(args?.['path']).toBe('D:/tmp/fake-repo');
    expect(String(args?.['message'])).toMatch(/^WIP on main: 9b43b16/);

    await waitFor(() => {
      expect(useAppStore.getState().stashList).toHaveLength(1);
    });
    // 工作区被清空 → 贮藏 1 条，状态片里没有改动（v0.3 删掉了侧栏底部的「工作区干净」横条）
    expect(useAppStore.getState().stashList).toHaveLength(1);
    expect(useAppStore.getState().status?.changes ?? []).toHaveLength(0);
  });

  it('工作区没有改动时 + 是禁用的（NOTHING_TO_STASH 在 UI 层就被挡住）', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();

    render(
      <>
        <Sidebar />
        <TooltipLayer />
      </>,
    );
    // v0.5：可访问名是短名，「没什么可贮藏」的原因在气泡说明行
    const add = screen.getByRole('button', { name: '新建贮藏' });
    expect(add).toBeDisabled();
    fireEvent.mouseOver(add);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-d')).toHaveTextContent(
        '工作区没有改动，没什么可贮藏',
      );
    });
  });

  it('右键菜单「恢复并删除」调用 stash_pop，index 正确', async () => {
    mock = installMockGit({ files: [], stashes: [STASH] });
    await openRepo();

    const { container } = render(<Sidebar />);
    // v0.1.6：原来的「弹出」按钮没了，动作收进右键菜单
    const row = container.querySelector('.stash-row');
    expect(row).not.toBeNull();
    fireEvent.contextMenu(row as Element);
    await userEvent.click(await screen.findByRole('button', { name: '恢复并删除' }));

    await waitFor(() => {
      expect(mock.count('stash_pop')).toBe(1);
    });
    expect(mock.lastArgs('stash_pop')).toEqual({ path: 'D:/tmp/fake-repo', index: 0 });
  });

  it('STASH_CONFLICT → 直接切进冲突视图，toast 说「贮藏未删除」且不再让人去终端', async () => {
    /*
     * 贮藏弹出撞车不再把用户赶去终端。`git stash pop` 不写 `MERGE_HEAD`，
     * 后端靠 `git ls-files -u` 把它认成 `unmerged`，前端探到就把视图切进冲突视图。
     * 这条用例钉的是「视图真的切过去了」+「toast 指向冲突视图」两件事。
     */
    mock = installMockGit({
      files: [],
      stashes: [STASH],
      opState: unmergedOpState(['a.txt']),
    });
    await openRepo();
    mock.failOnce('stash_pop', 'STASH_CONFLICT');
    // 先退到「变更」页：用户是在那儿点「贮藏并更新」的
    act(() => {
      useAppStore.setState({ view: 'changes', opState: idleOpState() });
    });

    const { container } = render(<Sidebar />);
    fireEvent.contextMenu(container.querySelector('.stash-row') as Element);
    await userEvent.click(await screen.findByRole('button', { name: '恢复并删除' }));

    await waitFor(() => {
      expect(useAppStore.getState().view).toBe('conflict');
    });
    expect(useAppStore.getState().opState?.kind).toBe('unmerged');
    expect(useAppStore.getState().toasts[0]?.title).toContain('贮藏未删除');
    expect(useAppStore.getState().toasts[0]?.kind).toBe('warn');
    // 文案必须把人指向应用内的冲突视图，而不是终端
    expect(JSON.stringify(useAppStore.getState().toasts)).not.toContain('终端');
  });
});

describe('Sidebar · 分支（S-32 / P0-10）', () => {
  it('双击非当前分支调用 checkout_branch（菜单里的「切换」按钮已移除）', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();
    // 手工把 main 变成「非当前」，否则双击会被 isCurrent 挡掉
    const state = useAppStore.getState();
    const local = state.branches.local.map((branch) => ({ ...branch, isCurrent: false }));
    useAppStore.setState({ branches: { ...state.branches, local } });

    const { container } = render(<Sidebar />);
    // 分支行现在是双击切换，不再有 hover 出来的「切换」按钮
    expect(screen.queryByRole('button', { name: '切换' })).toBeNull();
    // ⚠️ 不能用 getByText('main')：远端分组里 origin/main 现在也显示成 `main`（v0.1.7 起剥前缀），
    // 会命中两个元素。本地分组排在最前，取第一个 branch-row 就行。
    const firstRow = container.querySelectorAll('.branch-row')[0];
    expect(firstRow?.textContent).toContain('main');
    await userEvent.dblClick(firstRow as Element);

    await waitFor(() => {
      expect(mock.count('checkout_branch')).toBe(1);
    });
    expect(mock.lastArgs('checkout_branch')).toEqual({ path: 'D:/tmp/fake-repo', branch: 'main' });
  });

  /*
   * v0.5：气泡不许说假话。当前分支双击是 early-return（`if (busyHere || branch.isCurrent) return`），
   * 原来那句「双击切换」对它就说不通 —— 必须改口成「当前分支，双击不会切换」。
   */
  it('气泡对当前分支说实话：不写「双击切换」', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();

    const { container } = render(
      <>
        <Sidebar />
        <TooltipLayer />
      </>,
    );
    const current = [...container.querySelectorAll('.branch-row')].find((row) =>
      row.className.includes('is-current'),
    ) as HTMLElement;
    expect(current).not.toBeUndefined();
    fireEvent.mouseOver(current);
    await waitFor(() => {
      const desc = screen.getByRole('tooltip').querySelector('.ti-d');
      expect(desc).toHaveTextContent('当前分支，双击不会切换');
      expect(desc?.textContent ?? '').not.toContain('双击切换');
    });
  });
});

/* ============ v0.6：标签行的「本地」徽标 ============ */

describe('Sidebar · 标签区分本地/远程', () => {
  /** 造一个带 3 个 tag、远端只有其中 2 个的场景。 */
  async function openWithRemoteTags(
    remoteTags: { names: string[]; ok: boolean } | null,
  ): Promise<void> {
    mock = installMockGit({ remoteTags: remoteTags ?? undefined });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    // mock 的 branches 由 liteRefs 提供，这里直接覆盖成三个 tag
    await act(async () => {
      useAppStore.setState({
        branches: {
          local: [
            { name: 'main', isRemote: false, commitHash: '9b43b16aa', upstream: 'origin/main', ahead: 0, behind: 0, isCurrent: true },
          ],
          remote: [],
          tags: [
            { name: 'v0.1.0', commitHash: '9b43b16aa', creatorDate: '2026-01-01T00:00:00+08:00' },
            { name: 'v0.1.1', commitHash: '9b43b16aa', creatorDate: '2026-02-01T00:00:00+08:00' },
            { name: 'v0.1.2', commitHash: '9b43b16aa', creatorDate: '2026-03-01T00:00:00+08:00' },
          ],
        },
        remoteTags,
      });
    });
  }

  it('远端缺 v0.1.1 / v0.1.2 → 只有这两行带「本地」，其余没有', async () => {
    await openWithRemoteTags({ names: ['v0.1.0'], ok: true });
    const { container } = render(
      <>
        <Sidebar />
        <TooltipLayer />
      </>,
    );

    const rows = [...container.querySelectorAll('.tag-row')];
    expect(rows).toHaveLength(3);
    const withBadge = rows
      .filter((row) => row.querySelector('.tag-local') !== null)
      .map((row) => row.querySelector('.tag-name')?.textContent);
    // 侧栏默认「时间 新→旧」（计划第 14 条），所以最新的 v0.1.2 在最前 ——
    // 这条断言看的是「哪几行带徽标」，顺序跟着默认排序走，别再按后端旧→新的老顺序写
    expect(withBadge).toEqual(['v0.1.2', 'v0.1.1']);
    // 远端有的那一个（v0.1.0）没有徽标，且它现在排在最后一行（时间最旧）
    const plain = rows.find((row) => row.querySelector('.tag-name')?.textContent === 'v0.1.0');
    expect(plain?.querySelector('.tag-local')).toBeNull();
    // 徽标文本与 tooltip
    const badge = rows[0]?.querySelector('.tag-local') as HTMLElement;
    expect(badge.textContent).toBe('本地');
    /*
     * v0.3.18：原生 `title` 换成自绘 tooltip（侧栏行不是 `memo` 组件，可以放心换），
     * 所以属性断言改成「悬停后读到气泡主行」。
     * 单行形式：`还没推送` 只有三个字，撑不起独立一行，括号并进主行更像一句人话。
     */
    expect(badge.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(badge);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent(
        '远端没有这个标签（还没推送）',
      );
    });
  });

  it('ok=false（无 remote / 离线）→ 一个徽标都不显示，也不弹 toast', async () => {
    await openWithRemoteTags({ names: [], ok: false });
    const { container } = render(<Sidebar />);

    expect(container.querySelectorAll('.tag-row')).toHaveLength(3);
    expect(container.querySelector('.tag-local')).toBeNull();
    expect(
      useAppStore.getState().toasts.some((toast) => toast.title.includes('远端')),
    ).toBe(false);
  });

  it('remoteTags 还没拿到（null）→ 同样不显示', async () => {
    await openWithRemoteTags(null);
    const { container } = render(<Sidebar />);
    expect(container.querySelector('.tag-local')).toBeNull();
  });

  it('侧栏过滤后，徽标仍跟着正确的标签走', async () => {
    await openWithRemoteTags({ names: ['v0.1.0'], ok: true });
    act(() => {
      useAppStore.getState().setSideQuery('v0.1.1');
    });
    const { container } = render(<Sidebar />);

    const rows = [...container.querySelectorAll('.tag-row')];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.querySelector('.tag-name')?.textContent).toBe('v0.1.1');
    expect(rows[0]?.querySelector('.tag-local')).not.toBeNull();
  });
});

/* ============ v0.6：分支 / 标签的右键菜单 ============ */

describe('Sidebar · 右键菜单（RefContextMenu）', () => {
  /** 造 2 个本地分支（main 当前、dev 无上游）+ 1 个远程分支 + 1 个标签。 */
  async function openWithRefs(): Promise<void> {
    mock = installMockGit({});
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    await act(async () => {
      useAppStore.setState({
        branches: {
          local: [
            { name: 'main', isRemote: false, commitHash: '9b43b16aa', upstream: 'origin/main', ahead: 0, behind: 0, isCurrent: true },
            { name: 'dev', isRemote: false, commitHash: '9b43b16aa', upstream: null, ahead: 0, behind: 0, isCurrent: false },
          ],
          remote: [
            { name: 'origin/feat', isRemote: true, commitHash: 'abc1234', upstream: null, ahead: 0, behind: 0, isCurrent: false },
          ],
          tags: [{ name: 'v1', commitHash: '9b43b16aa', creatorDate: '2026-01-01T00:00:00+08:00' }],
        },
        remoteTags: { names: [], ok: true },
      });
    });
  }

  it('右键标签 → 菜单带「检出 / 推送 / 删除 / 复制」，删除只剩一条入口', async () => {
    await openWithRefs();
    const { container } = render(<Sidebar />);

    const tagRow = container.querySelector('.tag-row') as HTMLElement;
    fireEvent.contextMenu(tagRow, { clientX: 120, clientY: 200 });

    expect(screen.getByText('标签 · v1')).toBeInTheDocument();
    expect(screen.getByText('检出标签 v1')).toBeInTheDocument();
    expect(screen.getByText('推送标签到远端')).toBeInTheDocument();
    expect(screen.getByText('复制标签名')).toBeInTheDocument();
    /*
     * v0.3.17（计划第 22 条）：两条删除入口合并成一条 —— 「删哪几处」在确认框里勾，
     * 不在菜单里选。旧的两条文案必须**彻底消失**，否则等于菜单里还留着第三条路。
     */
    expect(screen.getByText('删除标签 v1…')).toBeInTheDocument();
    expect(screen.queryByText('从本地删除标签 v1…')).toBeNull();
    expect(screen.queryByText('从远端删除标签 v1…')).toBeNull();
  });

  it('点「删除标签…」→ 只开确认弹窗，不直接删', async () => {
    await openWithRefs();
    const { container } = render(<Sidebar />);
    fireEvent.contextMenu(container.querySelector('.tag-row') as HTMLElement, { clientX: 120, clientY: 200 });

    await userEvent.click(screen.getByText('删除标签 v1…'));

    // v0.3.17：overlay 只剩一个 kind —— 「远端要不要一起删」由弹窗里的勾选框决定
    expect(useAppStore.getState().overlay).toEqual({ kind: 'deleteTag', name: 'v1' });
    expect(mock.count('delete_tag')).toBe(0);
    expect(mock.count('delete_remote_tag')).toBe(0);
    // 菜单自己收掉了
    expect(useAppStore.getState().menu).toBeNull();
  });

  it('当前分支：「切换」与「删除」都禁用；无上游的分支「更新」禁用', async () => {
    await openWithRefs();
    const { container } = render(<Sidebar />);

    const rows = [...container.querySelectorAll('.branch-row')];
    fireEvent.contextMenu(rows[0] as HTMLElement, { clientX: 100, clientY: 120 });
    // 菜单项的文字在 `<span class="mi-main">` 里，禁用属性在它的父 button 上
    expect(screen.getByRole('button', { name: '切换 main' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '删除 main…' })).toBeDisabled();

    fireEvent.contextMenu(rows[1] as HTMLElement, { clientX: 100, clientY: 140 });
    expect(screen.getByRole('button', { name: '切换 dev' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: '更新 dev' })).toBeDisabled();
  });

  it('本地分支菜单：两条分割线切成三组（只读 → 对它做的事 → 删除）', async () => {
    await openWithRefs();
    const { container } = render(<Sidebar />);

    fireEvent.contextMenu(container.querySelectorAll('.branch-row')[0] as HTMLElement, {
      clientX: 100,
      clientY: 120,
    });

    const menu = container.querySelector('.menu-ctx') as HTMLElement | null;
    expect(menu).not.toBeNull();
    const node = menu as HTMLElement;

    // 防回归：以后往菜单里加项，很容易把分割线位置弄乱
    const seps = [...node.querySelectorAll('.menu-sep')];
    expect(seps).toHaveLength(2);
    expect(seps.every((sep) => sep.getAttribute('role') === 'separator')).toBe(true);
    expect(within(node).getAllByRole('separator')).toHaveLength(2);

    const children = [...node.children];
    const first = children.indexOf(seps[0] as Element);
    const second = children.indexOf(seps[1] as Element);

    // v0.3.17（计划第 8 条）：组一改成「查看与复制」——只读项按口径必须排最前
    expect(children[first - 1]?.textContent).toBe('查看历史');
    expect(children[first + 1]?.textContent).toBe('切换 main');
    // 组二 → 分割线 → 组三（删除，不可逆单独成组）
    expect(children[second - 1]?.textContent).toBe('合并 main 到 main…');
    expect(children[second + 1]?.textContent).toBe('删除 main…');

    // 组标题后面不紧跟分割线（否则视觉上会变成两个空隙）
    expect(children[0]?.classList.contains('mb-group')).toBe(true);
    expect(children[0]?.textContent).toBe('本地分支 · main（当前）');
    expect(children[1]?.textContent).toBe('复制分支名');

    // 整串顺序一起钉住「分隔线位置」+「每组项数」：只数 separator 个数发现不了
    // 「组一里又塞了一项」或「复制分支名 / 查看历史 对调」这类改动。
    // 分隔线不渲染文字，textContent 是空串。
    expect([...node.children].map((el) => el.textContent)).toEqual([
      '本地分支 · main（当前）', // 组标题（右键的是当前分支 main）
      '复制分支名', // 组一：查看与复制（v0.3.17 起排最前）
      '查看历史',
      '', // 组一 → 组二 的分割线
      '切换 main',
      '更新 main',
      '创建分支…',
      '重命名 main…',
      // 分支级合并（右键的是当前分支，所以这一项此刻是禁用的，但仍然渲染）。
      // v0.3.17：它从「组一末尾」挪到「组二末尾」—— 组一现在是只读项，
      // 合并会动工作区内容，按「改得多 → 改坏」压在组二最后。
      '合并 main 到 main…',
      '', // 组二 → 组三 的分割线
      '删除 main…',
    ]);
  });

  it('右键远程分支 → 检出会走 checkout_remote_branch', async () => {
    await openWithRefs();
    const { container } = render(<Sidebar />);

    fireEvent.contextMenu(container.querySelectorAll('.branch-row')[2] as HTMLElement, {
      clientX: 100,
      clientY: 160,
    });
    await userEvent.click(screen.getByText('检出 origin/feat'));

    await waitFor(() => {
      expect(mock.count('checkout_remote_branch')).toBe(1);
    });
    expect(mock.lastArgs('checkout_remote_branch')).toEqual({
      path: 'D:/tmp/fake-repo',
      remoteRef: 'origin/feat',
    });
  });

  it('「重命名」「删除分支」只开弹窗，动作交给弹窗', async () => {
    await openWithRefs();
    const { container } = render(<Sidebar />);

    fireEvent.contextMenu(container.querySelectorAll('.branch-row')[1] as HTMLElement, {
      clientX: 100,
      clientY: 140,
    });
    await userEvent.click(screen.getByText('重命名 dev…'));
    expect(useAppStore.getState().overlay).toEqual({ kind: 'renameBranch', name: 'dev' });

    fireEvent.contextMenu(container.querySelectorAll('.branch-row')[1] as HTMLElement, {
      clientX: 100,
      clientY: 140,
    });
    await userEvent.click(screen.getByText('删除 dev…'));
    expect(useAppStore.getState().overlay).toEqual({ kind: 'deleteBranch', name: 'dev' });
    expect(mock.count('delete_branch')).toBe(0);
  });

  /* ============ v0.3.17（计划第 8 条）：三种 ref 的分组 ============ */

  /** 顶层菜单行 → 文本序列（分隔线记成 `---`，组标题也算一行）。 */
  function menuRows(node: HTMLElement): string[] {
    return [...node.children].map((el) => {
      if (el.classList.contains('menu-sep')) {
        return '---';
      }
      // 带子菜单的行要用自己的 `.mi-main`，否则 `textContent` 会把整串子项吃进来
      return el.querySelector(':scope > .mi-main')?.textContent ?? (el.textContent ?? '');
    });
  }

  /** 分隔线必须夹在两行之间：首行 / 末行都不是线，也不会两条线挨着。 */
  function expectSepsBetweenRows(node: HTMLElement): void {
    const rows = [...node.children];
    rows.forEach((el, index) => {
      if (!el.classList.contains('menu-sep')) {
        return;
      }
      expect(index).toBeGreaterThan(0);
      expect(index).toBeLessThan(rows.length - 1);
      expect(rows[index - 1]?.classList.contains('menu-sep')).toBe(false);
    });
  }

  it('标签菜单三组：查看与复制 → 让这个标签起作用 → 删除（danger 置底）', async () => {
    await openWithRefs();
    const { container } = render(<Sidebar />);
    fireEvent.contextMenu(container.querySelector('.tag-row') as HTMLElement, {
      clientX: 120,
      clientY: 200,
    });

    const node = container.querySelector('.menu-ctx') as HTMLElement;
    expect(menuRows(node)).toEqual([
      '标签 · v1',
      '跳转到该标签',
      '复制标签名',
      '---',
      // 「检出标签」在原型那一格里没画，按「不删条目」并进中组
      '检出标签 v1',
      '推送标签到远端',
      '---',
      '删除标签 v1…',
    ]);
    expect(node.querySelectorAll('.menu-sep')).toHaveLength(2);
    expectSepsBetweenRows(node);
    expect(([...node.children].at(-1) as HTMLElement).getAttribute('data-danger')).toBe('1');
  });

  it('远程分支菜单三组：只读 → 检出 / 合并 → 删除（不可逆单独一组压底）', async () => {
    await openWithRefs();
    const { container } = render(<Sidebar />);
    fireEvent.contextMenu(container.querySelectorAll('.branch-row')[2] as HTMLElement, {
      clientX: 100,
      clientY: 160,
    });

    const node = container.querySelector('.menu-ctx') as HTMLElement;
    expect(menuRows(node)).toEqual([
      '远程分支 · origin/feat',
      '复制分支名',
      '查看历史',
      '---',
      '检出 origin/feat',
      '合并 origin/feat 到 main…',
      '---',
      '删除 origin/feat…',
    ]);
    expect(node.querySelectorAll('.menu-sep')).toHaveLength(2);
    expectSepsBetweenRows(node);
    // 只有最后那一条是红色：删远端引用，git 不给 undo
    expect(node.querySelectorAll('[data-danger="1"]')).toHaveLength(1);
    expect(([...node.children].at(-1) as HTMLElement).getAttribute('data-danger')).toBe('1');
  });

  it('贮藏菜单三组：恢复 → 重命名 → 删除 / 删除所有（两条 danger 一起置底）', async () => {
    mock = installMockGit({ files: [], stashes: [STASH] });
    await openRepo();
    const { container } = render(<Sidebar />);
    fireEvent.contextMenu(container.querySelector('.stash-row') as Element);

    const node = container.querySelector('.menu-ctx') as HTMLElement;
    expect(menuRows(node)).toEqual([
      '恢复',
      '恢复并删除',
      '---',
      '重命名',
      '---',
      '删除',
      '删除所有的贮藏',
    ]);
    expect(node.querySelectorAll('.menu-sep')).toHaveLength(2);
    expectSepsBetweenRows(node);
    // 最后两条都是 danger：删除是唯一一处红（另一个也在末组里）
    const rows = [...node.children];
    expect((rows.at(-1) as HTMLElement).getAttribute('data-danger')).toBe('1');
    expect((rows.at(-2) as HTMLElement).getAttribute('data-danger')).toBe('1');
    expect((rows.at(-3) as HTMLElement).classList.contains('menu-sep')).toBe(true);
  });
});

describe('Sidebar · 当前分支 ✓ 的弹出动画（v0.1.8，只在切换时播）', () => {
  /**
   * jsdom 没有 `AnimationEvent`，react-dom 会退回前缀事件 `webkitAnimationEnd`，
   * 只派标准名在这里永远打不中（真实浏览器两者都有，不受影响）。
   */
  function fireAnimationEnd(target: Element): void {
    act(() => {
      target.dispatchEvent(new Event('animationend', { bubbles: true }));
      target.dispatchEvent(new Event('webkitAnimationEnd', { bubbles: true }));
    });
  }

  it('开仓库不播；switchEpoch 变了才挂 is-switch-pop，播完摘掉', async () => {
    installMockGit({});
    await openRepo();

    const { container } = render(<Sidebar />);
    const current = (): Element | null => container.querySelector('.branch-row.is-current');
    // 行本身还在（`className` 结构没被改坏），但开仓库这一下不该弹
    expect(current()).not.toBeNull();
    expect(current()?.className).not.toContain('is-switch-pop');

    await act(async () => {
      useAppStore.setState({ switchEpoch: 1 });
    });
    expect(current()?.className).toContain('is-switch-pop');

    fireAnimationEnd(current()?.querySelector('.b-ico svg') as Element);
    expect(current()?.className).not.toContain('is-switch-pop');
  });
});

/**
 * 分区默认折叠（v0.2.0）。
 *
 * 规则：某个分区里**超过 10 条**就默认收起来，四个分区（本地 / 远端 / 标签 / 贮藏）
 * 一视同仁。要点在「默认」二字 —— 用户点过一次标题之后规则就不该再插手，
 * 否则展开一个 30 条的分支列表，下次任何重渲染都会被折回去。
 */
describe('Sidebar · 超过 10 条默认折叠（v0.2.0）', () => {
  /** 造 n 条本地分支（首条是当前分支，跟真实仓库一致）。 */
  const manyLocal = (n: number): BranchSet['local'] =>
    Array.from({ length: n }, (_, i) => ({
      name: `feat/branch-${i}`,
      isRemote: false,
      commitHash: '9b43b16',
      upstream: null,
      ahead: 0,
      behind: 0,
      isCurrent: i === 0,
    }));

  const manyStash = (n: number): Stash[] =>
    Array.from({ length: n }, (_, i) => ({
      index: i,
      msg: `WIP on main: 第 ${i} 条`,
      branch: 'main',
      base: '9b43b16',
      ts: '2026-10-28T09:00:00+08:00',
      fileCount: 1,
    }));

  const sectionOf = (container: HTMLElement, section: string): Element =>
    container.querySelector(`[data-section="${section}"]`) as Element;

  it('11 条本地分支 → 默认收起，标题旁的 count 仍然可见', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();
    useAppStore.setState({ branches: { local: manyLocal(11), remote: [], tags: [] } });

    const { container } = render(<Sidebar />);
    const local = sectionOf(container, 'local');
    expect(local.className).toContain('is-folded');
    // 收起来不等于「不知道有几条」：徽标一直在
    expect(local.querySelector('.count')?.textContent).toBe('11');
  });

  it('正好 10 条 → 不收起（阈值是「超过」不是「达到」）', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();
    useAppStore.setState({ branches: { local: manyLocal(10), remote: [], tags: [] } });

    const { container } = render(<Sidebar />);
    expect(sectionOf(container, 'local').className).not.toContain('is-folded');
  });

  it('点一下标题就展开，并把「用户要展开」记进 store', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();
    useAppStore.setState({ branches: { local: manyLocal(11), remote: [], tags: [] } });

    const { container } = render(<Sidebar />);
    const local = sectionOf(container, 'local');
    expect(local.className).toContain('is-folded');

    await userEvent.click(local.querySelector('.side-title') as Element);

    expect(sectionOf(container, 'local').className).not.toContain('is-folded');
    // 显式记成 false（不是 undefined）—— 否则下次渲染又被默认规则折回去
    const path = useAppStore.getState().repo?.path ?? '';
    expect(useAppStore.getState().fold[path]?.local).toBe(false);
  });

  it('再点一次收回，同样记进 store', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();
    useAppStore.setState({ branches: { local: manyLocal(11), remote: [], tags: [] } });

    const { container } = render(<Sidebar />);
    await userEvent.click(sectionOf(container, 'local').querySelector('.side-title') as Element);
    await userEvent.click(sectionOf(container, 'local').querySelector('.side-title') as Element);

    expect(sectionOf(container, 'local').className).toContain('is-folded');
    const path = useAppStore.getState().repo?.path ?? '';
    expect(useAppStore.getState().fold[path]?.local).toBe(true);
  });

  it('贮藏超过 10 条也按同一规则收起（四个分区统一，不特判）', async () => {
    mock = installMockGit({ files: [], stashes: manyStash(11) });
    await openRepo();

    const { container } = render(<Sidebar />);
    const stashSection = sectionOf(container, 'stash');
    expect(stashSection.className).toContain('is-folded');
    expect(stashSection.querySelector('.count')?.textContent).toBe('11');
  });

  it('搜索把 25 条筛成 1 条 → 自动展开（折叠按过滤后的条数算）', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();
    // 24 条 `feat/*` + 一条 `hotfix/x`。要 25 条是因为过滤框只在总数 > 20 时才渲染
    const local = manyLocal(25);
    local[0] = { ...local[0], name: 'hotfix/x' } as BranchSet['local'][number];
    useAppStore.setState({ branches: { local, remote: [], tags: [] } });

    const { container } = render(<Sidebar />);
    expect(sectionOf(container, 'local').className).toContain('is-folded');

    fireEvent.change(container.querySelector('.side-filter input') as Element, {
      target: { value: 'hotfix' },
    });
    await waitFor(() => {
      expect(sectionOf(container, 'local').className).not.toContain('is-folded');
    });
  });
});

/* ============ v0.2.1：四个分区头都带左侧小图标 ============ */

describe('Sidebar · 分区头图标', () => {
  /**
   * 背景：本地 / 远端原本就有图标（显示器 / 云），标签和贮藏没有，四个标题一行看下来
   * 是「有图标、有图标、空、空」。这条用例把「四个都得有」钉住，避免以后再加分区时漏掉。
   *
   * 顺带钉住标题文字的类名：`> span:nth-of-type(1)` 取到的是第一个 span，一旦标题有图标
   * （`.side-ico` 也是 span），省略号就落到 14px 的图标上了。
   */
  it('本地 / 远端 / 标签 / 贮藏 的标题都有 .side-ico，文字在 .side-name 里', async () => {
    mock = installMockGit({ files: [], stashes: [STASH] });
    await openRepo();
    const branches = useAppStore.getState().branches;
    useAppStore.setState({
      branches: {
        ...branches,
        tags: [{ name: 'v0.1', commitHash: '9b43b16', creatorDate: '2026-01-01T00:00:00+08:00' }],
      },
    });

    const { container } = render(<Sidebar />);
    const expected: ReadonlyArray<[string, string]> = [
      ['local', '本地'],
      ['remote', '远端'],
      ['tags', '标签'],
      ['stash', '贮藏'],
    ];
    for (const [section, title] of expected) {
      const head = container.querySelector(`[data-section="${section}"] .side-title`) as Element;
      expect(head, section).not.toBeNull();
      expect(head.querySelector('.side-ico svg'), section).not.toBeNull();
      expect(head.querySelector('.side-name')?.textContent, section).toBe(title);
    }
  });
});

/* ============ v0.3.17：空列表默认收起（计划散条） ============ */

describe('Sidebar · 空分区默认收起', () => {
  const sectionOf = (container: HTMLElement, section: string): Element =>
    container.querySelector(`[data-section="${section}"]`) as Element;
  const titleOf = (container: HTMLElement, section: string): Element =>
    sectionOf(container, section).querySelector('.side-title') as Element;

  it('这一刻真的没有内容 → 四个分区都收起，但标题、计数 0、`+` 都还在', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();
    // 一个「什么都没有」的仓库：没有分支 / 远端 / 标签 / 贮藏
    await act(async () => {
      useAppStore.setState({
        branches: { local: [], remote: [], tags: [] },
        stashList: [],
      });
    });

    const { container } = render(<Sidebar />);
    for (const section of ['local', 'remote', 'tags', 'stash']) {
      const node = sectionOf(container, section);
      expect(node, `${section} 分区应渲染（空也要留标题）`).not.toBeNull();
      expect(node.className, `${section} 空时应默认收起`).toContain('is-folded');
      // 收起不等于「不知道有几条」
      expect(node.querySelector('.count')?.textContent).toBe('0');
    }
    // 「收起是视觉收起，不是隐藏能力」：标签 / 贮藏的 `+` 仍在标题行上
    expect(titleOf(container, 'tags').querySelector('.add-btn')).not.toBeNull();
    expect(titleOf(container, 'stash').querySelector('.add-btn')).not.toBeNull();
  });

  it('点一下标题就展开（看得见空态文案），并把这个选择记进 store', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();

    const { container } = render(<Sidebar />);
    expect(sectionOf(container, 'tags').className).toContain('is-folded');

    await userEvent.click(titleOf(container, 'tags'));

    expect(sectionOf(container, 'tags').className).not.toContain('is-folded');
    expect(screen.getByText('没有标签 · 点 + 在当前提交上打一个标签')).toBeInTheDocument();
    const path = useAppStore.getState().repo?.path ?? '';
    // 显式记成 false：下一帧的默认规则（空 → 收）不再插手
    expect(useAppStore.getState().fold[path]?.tags).toBe(false);
  });

  it('用户展开过的空分区，刷新之后不会再被收回去（会话内一直有效）', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();

    const { container } = render(<Sidebar />);
    await userEvent.click(titleOf(container, 'stash'));
    expect(sectionOf(container, 'stash').className).not.toContain('is-folded');

    // 模拟一轮刷新：`lastRefreshAt` 变了、数据仍然为空
    await act(async () => {
      useAppStore.setState((state) => ({ lastRefreshAt: state.lastRefreshAt + 1 }));
    });

    expect(sectionOf(container, 'stash').className).not.toContain('is-folded');
  });

  it('有内容（不超过 10 条）→ 一律展开，不因为「别的分区是空的」被牵连', async () => {
    mock = installMockGit({ files: [], stashes: [STASH] });
    await openRepo();

    const { container } = render(<Sidebar />);
    expect(sectionOf(container, 'stash').className).not.toContain('is-folded');
    expect(sectionOf(container, 'stash').querySelector('.count')?.textContent).toBe('1');
    // 同时刻的标签区仍然是空的 → 收起（四个分区各判各的）
    expect(sectionOf(container, 'tags').className).toContain('is-folded');
  });

  it('数据还没读过一轮（`lastRefreshAt === 0`）→ 不按「空」收，避免打开仓库时闪一下', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();

    // 回到「刚 addTab、请求还没回来」的那一刻
    await act(async () => {
      useAppStore.setState({ lastRefreshAt: 0 });
    });

    const { container } = render(<Sidebar />);
    expect(sectionOf(container, 'tags').className).not.toContain('is-folded');
  });

  it('筛选态命中 0 条 → 分区整段不渲染（不是收起），用户还在找东西', async () => {
    mock = installMockGit({ files: [] });
    await openRepo();
    // 25 条本地分支 → 过滤框出现（>20 才显示）；另给两个标签，筛掉它们
    const local = Array.from({ length: 25 }, (_, i) => ({
      name: `feat/branch-${i}`,
      isRemote: false,
      commitHash: '9b43b16',
      upstream: null,
      ahead: 0,
      behind: 0,
      isCurrent: i === 0,
    }));
    await act(async () => {
      useAppStore.setState({
        branches: {
          local,
          remote: [],
          tags: [
            { name: 'v1.0.0', commitHash: '9b43b16', creatorDate: '2026-01-01T00:00:00+08:00' },
            { name: 'v1.1.0', commitHash: '9b43b16', creatorDate: '2026-01-02T00:00:00+08:00' },
          ],
        },
      });
    });

    const { container } = render(<Sidebar />);
    expect(sectionOf(container, 'tags').className).not.toContain('is-folded');

    fireEvent.change(container.querySelector('.side-filter input') as Element, {
      target: { value: 'branch-1' },
    });
    await waitFor(() => {
      // 命中 0 的分区不渲染 —— 既不是展开也不是收起
      expect(container.querySelector('[data-section="tags"]')).toBeNull();
    });
  });
});
