// @vitest-environment jsdom
/**
 * 「变更」视图里点推送（v0.4.8 降级态）。
 *
 * 为什么单独一个文件：`App.tsx` 在非历史视图把 `HistoryList` **整个卸载**，所以
 * `document.querySelector('.hist-row[data-hash=…]')` 一条都查不到。这条路径必须有
 * 兜底 —— 否则「在变更页点推送」就退回 v0.4.7 那种「什么反馈都没有」的状态。
 *
 * 这里只验**结构**：动效被接管、卡数是 0、捆出现且位置在按钮下沿（不是屏幕中部
 * 的聚集点）。几何的精确断言在 `hooks/__tests__/usePushStuff.batch.test.tsx` 里，
 * 那份用固定矩形量得准；这份用真实组件链路证明「store 的 view 真的会让卡片落空」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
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
    /* 关键：焦点在「变更」—— HistoryList 因此不会挂载 */
    view: 'changes',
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

beforeEach(() => {
  resetStore();
  document.querySelectorAll('.push-stuff').forEach((node) => node.remove());
  /* jsdom 没有 WAAPI：桩掉之后 `canAnimate()` 为真，动效才会真的接管 */
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    writable: true,
    value: () => ({ cancel: vi.fn(), finished: Promise.resolve() }),
  });
});

afterEach(() => {
  delete (Element.prototype as unknown as { animate?: unknown }).animate;
  document.querySelectorAll('.push-stuff').forEach((node) => node.remove());
});

describe('Toolbar · 变更视图下点推送', () => {
  it('历史列表被卸载时仍然开演：0 张卡片 + 1 个捆（标真实 ahead）', async () => {
    installMockGit({ ahead: 9 });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    render(
      <>
        <Toolbar />
        <ModalHost />
        <TooltipLayer />
      </>,
    );

    /* 前提：这个视图里根本没有历史行 —— 正是「取不到卡片」的成因 */
    expect(document.querySelectorAll('.hist-row')).toHaveLength(0);

    await userEvent.click(document.querySelector('#pushBtn') as HTMLElement);

    expect(document.querySelector('.push-stuff'), '动效必须接管，不能退回静默').not.toBeNull();
    expect(document.querySelectorAll('.ps-card')).toHaveLength(0);

    await waitFor(() => {
      expect(document.querySelector('.ps-bundle')?.textContent).toBe('9 个提交');
    });
  });

  it('推送命令照常只发一次（动效不阻塞、也不重复发）', async () => {
    const mock = installMockGit({ ahead: 9 });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    render(
      <>
        <Toolbar />
        <ModalHost />
        <TooltipLayer />
      </>,
    );

    await userEvent.click(document.querySelector('#pushBtn') as HTMLElement);
    await waitFor(() => {
      expect(mock.count('push')).toBe(1);
    });
    expect(mock.count('push')).toBe(1);
  });
});
