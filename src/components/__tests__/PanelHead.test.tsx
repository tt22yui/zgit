// @vitest-environment jsdom
/**
 * D 区头部（v0.3 T11 / D-01 / D-02）。
 *
 * 覆盖：没有页签（`role="tablist"` 不存在）、摘要文案逐字、
 * 历史视图有分支选择框、变更视图选择框消失且不占位。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { PanelHead } from '../PanelHead';
import { installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    view: 'history',
    q: '',
    menu: null,
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

beforeEach(() => {
  reset();
});

describe('PanelHead', () => {
  it('历史视图：选择框 + 摘要 + 搜索框，且没有页签与筛选芯片', async () => {
    installMockGit({});
    await openRepo();

    const { container } = render(<PanelHead />);
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector('.filter-chip')).toBeNull();
    expect(container.querySelector('.branch-select')).not.toBeNull();
    // 默认筛选是**当前分支**（打开仓库即「当前分支」，不是「所有分支」）
    expect(container.querySelector('.branch-select')?.textContent).toContain('当前分支');
    expect(screen.getByText('提交历史 · 3 条')).toBeInTheDocument();
    expect(container.querySelector('#searchInput')).not.toBeNull();
  });

  it('加载状态不改变头部结构：搜索框不会被「读取中…」挤走', async () => {
    installMockGit({});
    await openRepo();

    const { container } = render(<PanelHead />);
    const head = container.querySelector('.panel-head') as HTMLElement;
    /*
     * v0.3.17（计划第 1 条）：搜索框外面多了一层**预留槽** `.search-grow`
     * （占住最大宽、内层 `.search` 自己变宽，见 `styles.css`）。所以「头部最后
     * 一个子节点」现在是那个槽 —— 这条用例真正要守的东西没变：
     * **进加载态不能多出兄弟节点**，否则搜索框会被挤走。
     */
    const grow = container.querySelector('.search-grow') as HTMLElement;
    const search = container.querySelector('.search') as HTMLElement;

    // 空闲态：搜索框的槽是头部最后一个子节点，槽里就是搜索框本身
    expect(head.lastElementChild).toBe(grow);
    expect(grow.lastElementChild).toBe(search);
    expect(grow.nextElementSibling).toBeNull();
    expect(search.querySelector('.search-slot kbd')).not.toBeNull();

    // 进入加载态：**结构不变**（不能多出兄弟节点），槽内换成转圈
    await act(async () => {
      useAppStore.setState({ logLoading: true });
    });

    expect(head.lastElementChild).toBe(grow);
    expect(grow.lastElementChild).toBe(search);
    expect(grow.nextElementSibling).toBeNull();
    expect(search.querySelector('.search-slot .search-busy')).not.toBeNull();
    // kbd 与转圈共用同一个定宽槽 → 输入区可用宽度恒定
    expect(search.querySelectorAll('.search-slot')).toHaveLength(1);
  });

  it('变更视图：选择框消失，摘要换成「工作区改动 · N 个文件」', async () => {
    installMockGit({
      files: [
        { path: 'a.ts', origPath: null, status: 'M', add: 1, del: 0, binary: false, staged: false },
        { path: 'b.ts', origPath: null, status: 'A', add: 2, del: 0, binary: false, staged: true },
      ],
    });
    await openRepo();
    await act(async () => {
      useAppStore.getState().setView('changes');
    });

    const { container } = render(<PanelHead />);
    expect(container.querySelector('.branch-select')).toBeNull();
    expect(screen.getByText('工作区改动 · 2 个文件')).toBeInTheDocument();
    expect(container.querySelector('[role="tablist"]')).toBeNull();
  });
});
