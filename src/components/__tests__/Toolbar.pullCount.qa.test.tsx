// @vitest-environment jsdom
/**
 * 拉取按钮上的「待拉取条数」角标（`.tl-n`）—— 渲染口径契约。
 *
 * 与推送那颗同一个视觉插座（`.tl-n`），但数字来源不同：推送读 `pushCtx`，
 * 拉取读分支列表里的 `Branch.behind`。这里只守**渲染判定表**，不碰 IPC：
 *
 * | remote | detached | upstream | behind | 期望        |
 * |--------|----------|----------|--------|-------------|
 * | 有     | 否       | 有       | > 0    | 渲染，值=behind |
 * | 有     | 否       | 有       | 0      | 不渲染      |
 * | 有     | 否       | 无       | > 0    | 不渲染      |
 * | 无     | 否       | 有       | > 0    | 不渲染      |
 * | 有     | 是       | 有       | > 0    | 不渲染      |
 *
 * 为什么按**元素**断言而不是文本：`0` 与 `null` 在 JSX 里长得一样（都不渲染），
 * 写成 `{pullCount}` 也会绿 —— 只有 `querySelector('.tl-n')` 能分辨
 * 「没渲染」和「渲染了 0」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Toolbar } from '../Toolbar';
import { hideTip, TooltipLayer } from '../Tooltip';
import { installMockGit } from '../../test/gitMock';
import type { Branch } from '../../lib/types';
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
    stashList: [],
    commitDetail: null,
    stashDetail: null,
    view: 'history',
    commit: null,
    stash: null,
    filter: null,
    q: '',
    msg: '',
    overlay: null,
    busy: null,
    toasts: [],
    pushCtx: null,
    pushCtxPath: '',
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/**
 * 直接改 store 里的分支表。
 *
 * 不走 `installMockGit` 的原因：夹具的 `behind` 是写死的 0（真后端才会算出非零值），
 * 为这一个字段去改共享夹具会牵动所有用到它的用例。
 */
function setWorkingBranch(patch: Partial<Branch>): void {
  const branch: Branch = {
    name: 'main',
    isRemote: false,
    commitHash: '',
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    isCurrent: true,
    ...patch,
  };
  act(() => {
    useAppStore.setState({ branches: { local: [branch], remote: [], tags: [] } });
  });
}

function setRepoFlag(patch: { hasRemote?: boolean; detached?: boolean }): void {
  const repo = useAppStore.getState().repo;
  if (repo === null) {
    throw new Error('仓库还没打开');
  }
  act(() => {
    useAppStore.setState({ repo: { ...repo, ...patch } });
  });
}

function pullButton(): HTMLElement {
  const node = document.querySelector<HTMLElement>('#syncAllBtn');
  if (node === null) {
    throw new Error('没有 #syncAllBtn');
  }
  return node;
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
  // 气泡是模块级单例：漏掉会跨用例污染
  hideTip();
});

describe('拉取按钮 · 待拉取条数', () => {
  it('behind=3 且有上游 → 渲染 .tl-n 且写 3', async () => {
    installMockGit({});
    await openRepo();
    setWorkingBranch({ behind: 3 });
    renderAll();

    expect(pullButton().querySelector('.tl-n')?.textContent).toBe('3');
  });

  it('behind=0 → 不渲染 .tl-n（右侧只留箭头一个元素）', async () => {
    installMockGit({});
    await openRepo();
    setWorkingBranch({ behind: 0 });
    renderAll();

    expect(pullButton().querySelector('.tl-n')).toBeNull();
  });

  it('没有上游 → 不渲染（数字相对的不是任何地方）', async () => {
    installMockGit({});
    await openRepo();
    setWorkingBranch({ behind: 3, upstream: null });
    renderAll();

    expect(pullButton().querySelector('.tl-n')).toBeNull();
  });

  it('仓库没有 remote → 不渲染', async () => {
    installMockGit({});
    await openRepo();
    setWorkingBranch({ behind: 3 });
    setRepoFlag({ hasRemote: false });
    renderAll();

    expect(pullButton().querySelector('.tl-n')).toBeNull();
  });

  it('游离 HEAD → 不渲染', async () => {
    installMockGit({});
    await openRepo();
    setWorkingBranch({ behind: 3 });
    setRepoFlag({ detached: true });
    renderAll();

    expect(pullButton().querySelector('.tl-n')).toBeNull();
  });

  it('裸数字有气泡兜底：悬停读成「3 个待拉取提交」', async () => {
    installMockGit({});
    await openRepo();
    setWorkingBranch({ behind: 3 });
    renderAll();

    const badge = pullButton().querySelector('.tl-n');
    expect(badge).not.toBeNull();
    fireEvent.mouseOver(badge as Element);
    await waitFor(
      () => {
        expect(screen.getByRole('tooltip')).toHaveTextContent('3 个待拉取提交');
      },
      { timeout: 2000 },
    );
  });
});
