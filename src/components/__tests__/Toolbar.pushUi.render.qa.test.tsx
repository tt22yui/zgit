// @vitest-environment jsdom
/**
 * 推送按钮的**渲染细节**：数字位（`.tl-n`）与气泡内容 —— QA 独立补测（v0.3.18）。
 *
 * 与 `Toolbar.pushContext.qa.test.tsx` 分工不同：那份守「按 state 换文案 / 点下去调哪条
 * IPC」，这份守两件它没测的事：
 *
 * 1. **`count === null` 时那个 `<span class="tl-n">` 到底渲不渲染**。
 *    判定表说「零不该占位」，但 `null` 与 `0` 在 JSX 里长得一样（都是「不渲染」），
 *    写成 `{pushUi.count}` 也会绿 —— 只有按**元素**断言才能分辨「没渲染」和「渲染了 0」。
 * 2. **`derivePushUi` 产出的 `tip` 真的被铺到气泡上了**。纯函数的断言证明不了这根线。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Toolbar } from '../Toolbar';
import { hideTip, TooltipLayer } from '../Tooltip';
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
    pushCtx: null,
    pushCtxPath: '',
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

function pushButton(): HTMLElement {
  const node = document.querySelector<HTMLElement>('#pushBtn');
  if (node === null) {
    throw new Error('没有 #pushBtn');
  }
  return node;
}

/** 把上下文清成「还没取到」（模拟首帧 / IPC 失败），不走网络。 */
function clearPushCtx(): void {
  act(() => {
    useAppStore.setState({ pushCtx: null, pushCtxPath: '' });
  });
}

function renderAll(): void {
  render(
    <>
      <Toolbar />
      <TooltipLayer />
    </>,
  );
}

beforeEach(() => {
  resetStore();
  /*
   * 气泡状态是模块级单例：上一个用例 `mouseOver` 出来没 `mouseLeave` 就结束的话，
   * 下一个用例的 `TooltipLayer` 会立刻把它渲染出来（跨用例的假绿 / 假红）。
   */
  hideTip();
});

describe('推送按钮 · 数字位（零不该占位）', () => {
  it('ahead=3 → 渲染 .tl-n 且写 3', async () => {
    installMockGit({ ahead: 3, pushCtx: { state: 'ahead', ahead: 3, behind: 0 } });
    await openRepo();
    renderAll();

    const badge = pushButton().querySelector('.tl-n');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe('3');
  });

  it('state=ahead 但 ahead=0 → 不渲染 .tl-n（退化的默认分支）', async () => {
    installMockGit({ ahead: 0, pushCtx: { state: 'ahead', ahead: 0, behind: 0 } });
    await openRepo();
    renderAll();

    expect(pushButton().querySelector('.tl-main')?.textContent).toBe('推送');
    expect(pushButton().querySelector('.tl-n')).toBeNull();
  });

  it('synced → 不渲染 .tl-n', async () => {
    installMockGit({ ahead: 0, pushCtx: { state: 'synced', ahead: 0, behind: 0 } });
    await openRepo();
    renderAll();

    expect(pushButton().querySelector('.tl-n')).toBeNull();
  });

  it('behind → 不渲染 .tl-n（落后的数字不该挂在「推送」后面）', async () => {
    installMockGit({ ahead: 0, pushCtx: { state: 'behind', ahead: 0, behind: 2 } });
    await openRepo();
    renderAll();

    expect(pushButton().querySelector('.tl-n')).toBeNull();
  });

  it('diverged → 渲染 .tl-n，值是 ahead 而不是 behind', async () => {
    installMockGit({ ahead: 2, pushCtx: { state: 'diverged', ahead: 2, behind: 5 } });
    await openRepo();
    renderAll();

    expect(pushButton().querySelector('.tl-n')?.textContent).toBe('2');
  });

  it('关联远端 / 发布分支 → 不渲染 .tl-n', async () => {
    installMockGit({ ahead: 2, pushCtx: { state: 'needsLink', ahead: 0, behind: 0 } });
    await openRepo();
    renderAll();
    expect(pushButton().querySelector('.tl-n')).toBeNull();
  });
});

describe('推送按钮 · tip 真的被铺到气泡上', () => {
  it('behind → 气泡说明行写「先拉取」，命令行是 git push', async () => {
    installMockGit({ ahead: 0, pushCtx: { state: 'behind', ahead: 0, behind: 2 } });
    await openRepo();
    renderAll();

    fireEvent.mouseOver(pushButton());
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toBeTruthy();
    }, { timeout: 2000 });

    const bubble = screen.getByRole('tooltip');
    expect(bubble.querySelector('.ti-t')?.textContent).toBe('推送');
    expect(bubble.querySelector('.ti-d')?.textContent).toBe('远端有 2 个新提交，先拉取');
    expect(bubble.querySelector('.ti-c')?.textContent).toBe('git push');
  });

  it('无 remote → 气泡第二段就是「没有配置远程地址」那句，且整颗按钮结构上不可用', async () => {
    installMockGit({ hasRemote: false });
    await openRepo();
    renderAll();

    // `data-disabled` 挂在 `.tool-split` 上（CSS 靠它压灰）
    expect(pushButton().parentElement?.getAttribute('data-disabled')).toBe('1');

    fireEvent.mouseOver(pushButton());
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toBeTruthy();
    }, { timeout: 2000 });
    expect(screen.getByRole('tooltip').querySelector('.ti-d')?.textContent ?? '').toContain(
      '没有配置远程地址',
    );
  });
});

describe('推送按钮 · 上下文还没取到（ctx === null）时的兜底', () => {
  it('有上游 + 领先 2 → 写「推送」+ 数字 2（不是「发布分支」）', async () => {
    installMockGit({ ahead: 2 });
    await openRepo();
    clearPushCtx();
    renderAll();

    // `.tl-main` 里还嵌着 `.tl-n`，所以主行动词按「第一个子文本节点」取，不能整段比
    const main = pushButton().querySelector('.tl-main');
    expect(main?.firstChild?.textContent).toBe('推送');
    expect(pushButton().querySelector('.tl-cap')?.textContent).toBe('origin/main');
    expect(main?.querySelector('.tl-n')?.textContent).toBe('2');
  });

  it('没有上游 → 退回旧逻辑的「发布分支」，且不显示数字', async () => {
    installMockGit({ ahead: 2, hasUpstream: false });
    await openRepo();
    clearPushCtx();
    renderAll();

    expect(pushButton().querySelector('.tl-main')?.textContent).toBe('发布分支');
    expect(pushButton().querySelector('.tl-cap')?.textContent).toBe('main');
    expect(pushButton().querySelector('.tl-n')).toBeNull();
  });
});
