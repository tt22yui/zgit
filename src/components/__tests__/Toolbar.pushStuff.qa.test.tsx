// @vitest-environment jsdom
/**
 * 「把待推送提交整束塞进按钮」的结构与降级（v0.3.10）。
 *
 * jsdom 没有 WAAPI（`Element.prototype.animate`），也没有真实布局 —— 这正是要钉的
 * 那一半：**动效拿不到几何时，推送必须照常发出**，且不能在 DOM 里留下半截浮层。
 * 视觉那一半（卡片怎么飞、槽口怎么亮）在 `prototype/push-stuff-anim.html` 里评审，
 * CSS 的层级与状态钩子由 `Toolbar.pushStuff.css.test.ts` 守着。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { Toolbar } from '../Toolbar';
import { TooltipLayer } from '../Tooltip';
import { installMockGit, type MockGit } from '../../test/gitMock';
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
      <TooltipLayer />
    </>,
  );
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
  // 浮层挂在 body 上：用例之间必须收干净，否则下一个用例会看见上一个的残留
  document.querySelectorAll('.push-stuff').forEach((node) => node.remove());
});

describe('Toolbar · 推送「整束塞入」的结构与降级', () => {
  it('分段按钮里已经没有「槽口」那类装饰节点（v0.3.17：用户明确说过不要那条亮线）', async () => {
    installMockGit({ ahead: 1 });
    await openRepo();
    renderSync();

    /*
     * 回执改成「整颗按钮泛光」（CSS 契约在 `Toolbar.pushStuff.css.test.ts`），
     * DOM 这边只需要守「按钮里不再挂装饰节点」：
     * 动效卡片 / 捆都挂在 body 下的浮层里，名字带 `ps-` 前缀；分段按钮内部
     * 不该出现任何 `ps-` 系节点。用前缀而不是写死类名 —— 这样再往按钮里加
     * 装饰也不会漏网。
     */
    const pushSplit = document.querySelector('#pushBtn')?.closest('.tool-split');
    const decorated = [...(pushSplit?.querySelectorAll('*') ?? [])].filter((node) =>
      [...node.classList].some((name) => name.startsWith('ps-')),
    );
    expect(decorated).toHaveLength(0);
  });

  it('没有 WAAPI 时点击推送：命令照发一次，不创建浮层、不留动效态', async () => {
    mock = installMockGit({ ahead: 3 });
    await openRepo();
    renderSync();

    await userEvent.click(document.querySelector('#pushBtn') as HTMLElement);

    await waitFor(() => {
      expect(mock.count('push')).toBe(1);
    });
    expect(document.querySelector('.push-stuff')).toBeNull();
    expect(document.querySelector('.tool-split.is-stuffing')).toBeNull();
  });

  it('推送结束后按钮不会卡在「动效态」，数字交还给 store 的 ahead', async () => {
    mock = installMockGit({ ahead: 2 });
    await openRepo();
    renderSync();

    await userEvent.click(document.querySelector('#pushBtn') as HTMLElement);

    await waitFor(() => {
      expect(useAppStore.getState().busy).toBeNull();
    });
    /*
     * 动效期间数字是 hook 的 `shown` 说了算；结束后必须回到 store 的值。
     * 这里 mock 的 snapshot 不会把 ahead 归零，所以按钮上应该仍是 2 ——
     * 要紧的是「没有卡在动效态」（is-stuffing / is-pop 都不在）。
     */
    expect(document.querySelector('.tool-split.is-stuffing')).toBeNull();
    expect(document.querySelector('.tl-n')?.textContent).toBe('2');
    expect(document.querySelector('.tl-n.is-pop')).toBeNull();
  });
});
