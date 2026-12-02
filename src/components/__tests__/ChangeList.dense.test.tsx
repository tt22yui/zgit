// @vitest-environment jsdom
/**
 * 「文件过多 → 自动树视图 + 全部收起」（v0.4.11，产品定的 50 行）。
 *
 * 背景：原来是**后端**把未跟踪文件降级隐藏（`--untracked-files=no`）+ 顶部橙色横幅，
 * 副作用是新建的文件在客户端里根本不存在（看不见、暂存不了、提交不了）。
 * 现在数据照常取全，改成**显示层**兜住：超过 50 行强制树视图并全部收起。
 *
 * 判据三条：
 * 1. 60 个文件 → 树视图，文件行不在 DOM 里（只有目录行）；
 * 2. 视图切换按钮被禁用（切回平铺等于把 60 行铺满两屏，正是要治的东西）；
 * 3. 点目录仍能展开 —— 收起只是默认态，不是把文件藏起来。
 * 另加一条反向断言：3 个文件时照旧平铺（别把 Git 的小仓库也改成树）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ChangeList } from '../ChangeList';
import { change, installMockGit } from '../../test/gitMock';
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
    hasMore: false,
    commitDetail: null,
    stashDetail: null,
    view: 'changes',
    commit: null,
    stash: null,
    filter: null,
    q: '',
    msg: '',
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
    // 折叠记账也要清：上一个用例收起的目录路径会串到下一个仓库
    chgCollapsed: { unstaged: [], staged: [] },
  });
}

async function openChanges(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    useAppStore.getState().setView('changes');
  });
}

/**
 * 造 `count` 个未暂存文件，均匀撒在三个**一级**目录里。
 *
 * 刻意只放一层：用例要验「点一级目录就能看到文件」，放两层就变成验树的两级展开
 * （那是 `chgTree` 的单测该管的事，这里只关心「收起/展开」这条主路径）。
 */
function manyFiles(count: number): ReturnType<typeof change>[] {
  const dirs = ['src', 'lib', 'tauri'];
  return Array.from({ length: count }, (_, index) =>
    change(`${dirs[index % dirs.length]}/f${index}.ts`, false),
  );
}

function fileRowOf(container: HTMLElement, path: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-path="${path}"]`);
}

function viewBtn(container: HTMLElement): HTMLButtonElement {
  const btn = container.querySelector<HTMLButtonElement>('.chg-view-btn[data-pane="unstaged"]');
  if (btn === null) {
    throw new Error('没找到「未暂存」框的视图切换按钮');
  }
  return btn;
}

beforeEach(() => {
  resetStore();
});

describe('文件过多 → 树视图 + 全部收起', () => {
  it('60 个文件：只剩目录行，文件行不在 DOM 里；切换按钮禁用', async () => {
    installMockGit({ files: manyFiles(60) });
    await openChanges();
    const { container } = render(<ChangeList />);

    // 计数照旧：收起不等于丢数据
    expect(container.querySelector('.chg-pane.is-unstaged')).toHaveTextContent('60');
    // 文件行被折起来（`data-path` 只挂在文件行上）
    expect(fileRowOf(container, 'src/f0.ts')).toBeNull();
    // 目录行还在，而且是收起的
    expect(screen.getAllByText('src').length).toBeGreaterThan(0);
    // 视图切换被锁住：切回平铺就是 60 行铺两屏，正是这次要治的
    expect(viewBtn(container)).toBeDisabled();
    // 横幅那一套已经删干净了
    expect(container.querySelector('.banner-hint')).toBeNull();
  });

  it('点目录仍能展开（收起只是默认态，不是把文件藏起来）', async () => {
    installMockGit({ files: manyFiles(60) });
    await openChanges();
    const { container } = render(<ChangeList />);

    expect(fileRowOf(container, 'src/f0.ts')).toBeNull();

    // 点一下「src」这个目录行
    const srcDir = screen
      .getAllByText('src')
      .find((node) => node.closest('.chg-row') !== null);
    expect(srcDir).toBeDefined();
    fireEvent.click(srcDir as Element);

    // 展开后文件行出现 —— 说明数据一直在，只是折起来了
    expect(fileRowOf(container, 'src/f0.ts')).not.toBeNull();
  });

  it('3 个文件照旧平铺（小仓库不受影响）', async () => {
    installMockGit({ files: [change('src/a.ts', false), change('src/b.ts', false)] });
    await openChanges();
    const { container } = render(<ChangeList />);

    expect(fileRowOf(container, 'src/a.ts')).not.toBeNull();
    expect(viewBtn(container)).not.toBeDisabled();
  });
});
