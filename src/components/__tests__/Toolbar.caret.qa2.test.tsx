// @vitest-environment jsdom
/**
 * QA 二轮增量复核（v0.3.1）：两个 caret 的菜单收敛 + 「已推送」判定的空 `branches.local` 回归点。
 *
 * 本文件只钉三件工程师自称已修、但现有用例**没有钉住**的事：
 *
 * 1. `Toolbar.tsx:142` `menuItems` 按 `menu.which` 选菜单 —— 现有用例分别点了两个
 *    caret 各开一次，但没验「开着 A 直接点 B」这条切换路径（关旧 + 开新是同一次点击）；
 * 2. `Toolbar.tsx:217/271` 两个 caret 的 `title` 各自收窄（`更新选项` / `推送选项`），
 *    之前两个都是「更多操作」，光看 aria-label 分不出来；
 * 3. `Toolbar.tsx:104-105` 的判据必须写成 `current !== null && current.upstream !== null`。
 *    回归场景：标签刚恢复、`branches.local` 还是空数组而 `log` 已经回来了 —— 这时
 *    `current` 是 `null`，旧写法 `current?.upstream !== null` 得到 `undefined !== null`
 *    = `true`，会把「撤销提交」误判成「已推送」并灰掉。现有用例（`Toolbar.undo.test.tsx`）
 *    全部从 `openRepo()` 之后**非空**的 `branches.local` 出发，绕不到这个角落。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Toolbar } from '../Toolbar';
import { TooltipLayer } from '../Tooltip';
import { installMockGit } from '../../test/gitMock';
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
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    overlay: null,
    busy: null,
    bgSync: null,
    toasts: [],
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

function byId(id: string): HTMLElement {
  const node = document.querySelector(`#${id}`);
  if (node === null) {
    throw new Error(`没有 #${id}`);
  }
  return node as HTMLElement;
}

beforeEach(() => {
  resetStore();
});

describe('两个 caret 各挂自己那一项', () => {
  it('气泡文案各自收窄：更新 =「拉取选项」、推送 =「推送选项」（不再是同一个「更多操作」）', async () => {
    installMockGit({});
    await openRepo();
    render(
      <>
        <Toolbar />
        <TooltipLayer />
      </>,
    );

    /*
     * v0.3.18：`title` 换成自绘 tooltip —— 断言从「读属性」改成「悬停读气泡主行」。
     * 判据一个字没变：两颗 caret 的提示必须**不一样**，一样就说明又退回
     * 「一颗按钮两种菜单」的写法了。
     */
    fireEvent.mouseOver(byId('syncMenuBtn'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('拉取选项');
    });
    fireEvent.mouseOver(byId('pushMenuBtn'));
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('推送选项');
    });
    // 原生属性已经不再挂（挂着就有两套气泡）
    expect(byId('syncMenuBtn').getAttribute('title')).toBeNull();
    expect(byId('pushMenuBtn').getAttribute('title')).toBeNull();
  });

  it('开着「获取更新」菜单直接点推送 caret → 换成撤销项，且不残留强制更新', async () => {
    installMockGit({});
    await openRepo();
    render(<Toolbar />);

    await userEvent.click(byId('syncMenuBtn'));
    expect(screen.getByText('强制更新')).toBeInTheDocument();
    expect(byId('syncMenuBtn').getAttribute('aria-expanded')).toBe('true');

    // 同一次点击既关旧菜单又开新菜单：两个 caret 共用一份 `menu` 状态
    await userEvent.click(byId('pushMenuBtn'));

    expect(screen.getByText('撤销提交')).toBeInTheDocument();
    expect(screen.queryByText('强制更新')).toBeNull();
    expect(byId('pushMenuBtn').getAttribute('aria-expanded')).toBe('true');
    expect(byId('syncMenuBtn').getAttribute('aria-expanded')).toBe('false');
  });
});

describe('「已推送」判定：branches.local 还没回来时不能误判', () => {
  it('branches.local=[] + log[0].unpushed=false → 撤销项仍可用（本次修复的回归点）', async () => {
    installMockGit({});
    await openRepo();
    // 前提：HEAD 是「已推送」状态（mock 默认 log[0].unpushed = false）
    expect(useAppStore.getState().log[0]?.unpushed).toBe(false);

    // 关键一步：把分支列表清空（= 标签刚恢复、refs 还没回来时的形状）
    act(() => {
      useAppStore.setState({ branches: { local: [], remote: [], tags: [] } });
    });

    render(<Toolbar />);
    await userEvent.click(byId('pushMenuBtn'));
    const item = screen.getByRole('button', { name: '撤销提交' });

    expect(item).not.toBeDisabled();
    await userEvent.click(item);
    expect(useAppStore.getState().overlay).toEqual({ kind: 'undoCommit' });
  });
});
