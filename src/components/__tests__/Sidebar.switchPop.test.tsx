// @vitest-environment jsdom
/**
 * 侧栏 ✓ 弹出必须是「切换驱动」而不是「挂载驱动」（v0.1.8 P3-2 返修，QA 终轮回归）。
 *
 * 这条最容易悄悄回退：只要动画重挂到 `.is-current .b-ico svg`（挂载即播），
 * 下面四个用例里的后三个就会立刻变红 —— 它们全都**不是**换分支：
 * - 开仓库（首次挂载）；
 * - 侧栏搜索把当前分支过滤掉再恢复（行卸载重挂）；
 * - 分区折叠再展开（`display:none` 恢复后动画会重启动）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Sidebar } from '../Sidebar';
import { installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';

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
    menu: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    env: 'ready',
    view: 'history',
    commit: null,
    stash: null,
    filter: null,
    q: '',
    busy: null,
    overlay: null,
    toasts: [],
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

/** jsdom 没有 `AnimationEvent`，react-dom 会退到前缀名 —— 两个都派才稳。 */
function fireAnimationEnd(target: Element): void {
  act(() => {
    target.dispatchEvent(new Event('animationend', { bubbles: true }));
    target.dispatchEvent(new Event('webkitAnimationEnd', { bubbles: true }));
  });
}

const currentRow = (container: HTMLElement): Element | null =>
  container.querySelector('.branch-row.is-current');

beforeEach(() => {
  reset();
});

describe('Sidebar · ✓ 弹出只由 switchEpoch 触发', () => {
  it('开仓库首次挂载不播（挂载驱动会在这里就闪一次）', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<Sidebar />);

    expect(currentRow(container)).not.toBeNull();
    expect(currentRow(container)?.className).not.toContain('is-switch-pop');
  });

  it('switchEpoch 递增 → 只有当前分支行挂 is-switch-pop，收尾后摘掉', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<Sidebar />);

    await act(async () => {
      useAppStore.setState({ switchEpoch: 1 });
    });
    expect(currentRow(container)?.className).toContain('is-switch-pop');
    // 非当前分支行不能跟着弹
    const others = Array.from(container.querySelectorAll('.branch-row')).filter(
      (row) => !row.classList.contains('is-current'),
    );
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((row) => !row.className.includes('is-switch-pop'))).toBe(true);

    // ✓ 自己的 animationend 收尾 → 类名摘掉
    const icon = currentRow(container)?.querySelector('.b-ico svg') as Element;
    fireAnimationEnd(icon);
    expect(currentRow(container)?.className).not.toContain('is-switch-pop');
  });

  it('侧栏搜索把当前分支过滤掉再恢复：行卸载重挂，但不许补播', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<Sidebar />);

    // 先真的播一次并收尾，把 poppedEpoch 推到当前 epoch
    await act(async () => {
      useAppStore.setState({ switchEpoch: 1 });
    });
    fireAnimationEnd(currentRow(container)?.querySelector('.b-ico svg') as Element);
    expect(currentRow(container)?.className).not.toContain('is-switch-pop');

    // 过滤到没有匹配 → main 行卸载；再清空 → 重新挂载
    await act(async () => {
      useAppStore.setState({ sideQ: 'zzz-no-such-branch' });
    });
    expect(container.querySelector('.branch-row.is-current')).toBeNull();

    await act(async () => {
      useAppStore.setState({ sideQ: '' });
    });
    expect(currentRow(container)).not.toBeNull();
    expect(currentRow(container)?.className).not.toContain('is-switch-pop');
  });

  it('分区折叠再展开不许补播', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<Sidebar />);

    await act(async () => {
      useAppStore.setState({ switchEpoch: 1 });
    });
    fireAnimationEnd(currentRow(container)?.querySelector('.b-ico svg') as Element);

    const foldHead = container.querySelector('[data-sec="local"][data-act="fold"]') as Element;
    expect(foldHead).not.toBeNull();
    fireEvent.click(foldHead);
    fireEvent.click(foldHead);

    expect(currentRow(container)?.className).not.toContain('is-switch-pop');
  });
});
