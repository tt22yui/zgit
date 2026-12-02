// @vitest-environment jsdom
/**
 * v0.1.0 · 冲突视图的「放弃合并…」改成**先确认**。
 *
 * 病根：`git merge --abort` 把工作区退回操作开始之前 —— 已经逐块解决过的文件一起作废，
 * 且无法撤销。原来那个按钮点一下就执行，误点等于白干。
 *
 * 两条断言：
 * 1. 点「放弃」只开确认弹窗，**不发** `abort_op`；
 * 2. 在确认弹窗里点「放弃合并」才真的调 `abort_op`，并把视图退回变更页。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, mergingOpState, type MockGit } from '../../test/gitMock';
import { ConflictView } from '../ConflictView';
import { ModalHost } from '../Modal';
import { useAppStore } from '../../store';
import type { Branch, RepoSnapshot } from '../../lib/types';

const REPO = 'D:/a';

function branch(name: string): Branch {
  return {
    name,
    isRemote: false,
    commitHash: '9b43b16aa',
    upstream: null,
    ahead: 0,
    behind: 0,
    isCurrent: true,
  };
}

function repoOf(): RepoSnapshot {
  return {
    path: REPO,
    name: 'repo-a',
    gitVersion: 'git version test',
    currentBranch: 'main',
    detached: false,
    headHash: '9b43b16',
    ahead: 0,
    behind: 0,
    hasRemote: true,
    remotes: ['origin'],
    remoteUrls: {},
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: false,
    changeCount: 1,
  };
}

let mock: MockGit;

beforeEach(() => {
  // 收尾（abort_op）后后端报 idle
  mock = installMockGit({ opState: mergingOpState(['a.txt']) });
  useAppStore.setState({
    openTabs: [REPO],
    activeTab: REPO,
    repo: repoOf(),
    branches: { local: [branch('main')], remote: [], tags: [] },
    opState: mergingOpState(['a.txt']),
    view: 'conflict',
    overlay: null,
    busy: null,
    toasts: [],
    status: null,
  });
});

describe('ConflictView · 放弃前的确认', () => {
  it('点「放弃合并…」只开确认弹窗（动词随 overlay 一起带进去），不发 abort_op', async () => {
    render(<ConflictView />);

    await userEvent.click(screen.getByRole('button', { name: /放弃合并/ }));

    expect(useAppStore.getState().overlay).toEqual({ kind: 'confirmAbortOp', verb: '合并' });
    expect(mock.count('abort_op')).toBe(0);
  });

  it('确认弹窗的文案指向「已经解决的冲突内容会一起丢掉」', async () => {
    render(<ConflictView />);
    await userEvent.click(screen.getByRole('button', { name: /放弃合并/ }));
    render(<ModalHost />);

    expect(screen.getByText('放弃这次合并？')).not.toBeNull();
    expect(screen.getByText(/已经解决的冲突内容会一起丢掉/)).not.toBeNull();
    expect(screen.getByRole('button', { name: '放弃合并' })).not.toBeNull();
  });

  it('在确认弹窗里点「放弃合并」才真的 abort，并回到变更视图', async () => {
    render(<ConflictView />);
    await userEvent.click(screen.getByRole('button', { name: /放弃合并/ }));
    render(<ModalHost />);

    // 按钮有两处同名（冲突视图被 ModalHost 盖住但仍在 DOM 里），取弹窗里那个
    const confirm = screen
      .getAllByRole('button', { name: '放弃合并' })
      .find((node) => node.closest('[data-region="confirm"]') !== null);
    expect(confirm).toBeDefined();
    await userEvent.click(confirm as HTMLButtonElement);

    await waitFor(() => {
      expect(mock.count('abort_op')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().view).toBe('changes');
    });
    expect(mock.lastArgs('abort_op')).toEqual({ path: REPO });
  });

  it('点「取消」→ 不发 abort_op，overlay 关闭（中间态原样留着）', async () => {
    render(<ConflictView />);
    await userEvent.click(screen.getByRole('button', { name: /放弃合并/ }));
    render(<ModalHost />);

    await userEvent.click(screen.getByRole('button', { name: '取消' }));

    expect(mock.count('abort_op')).toBe(0);
    expect(useAppStore.getState().overlay).toBeNull();
    // 仓库还在合并中间 —— 取消不该动它
    expect(useAppStore.getState().opState?.kind).toBe('merging');
  });
});

/**
 * 弹窗生存期内**动词不许变**。
 *
 * 病根（QA 实测）：`abortOp()` 成功后先 `set({ opState: idle })` 再 `await refreshOpState()`，
 * 而弹窗是异步关闭的（200ms 退场动画）。旧实现渲染时读活的 `opState`，于是那 200ms 里
 * 标题从「放弃这次合并？」闪成「放弃这次操作？」、主按钮「放弃合并」→「放弃操作」。
 *
 * 修法是把动词固化进 overlay。这条用例就是护栏：把实现改回去必挂。
 */
describe('确认放弃弹窗 · 动词在生存期内不变', () => {
  it('opState 变 idle 之后，标题仍然是「放弃这次合并？」', async () => {
    useAppStore.setState({
      overlay: { kind: 'confirmAbortOp', verb: '合并' },
      opState: mergingOpState(['a.txt']),
    });
    render(<ModalHost />);
    expect(screen.getByText('放弃这次合并？')).not.toBeNull();

    // 这一刻等价于「abort 已经成功、opState 已归 idle，但弹窗还在淡出」
    act(() => {
      useAppStore.setState({ opState: { ...mergingOpState([]), kind: 'idle', unresolved: 0 } });
    });

    expect(screen.getByText('放弃这次合并？')).not.toBeNull();
    expect(screen.queryByText('放弃这次操作？')).toBeNull();
    expect(screen.getByRole('button', { name: '放弃合并' })).not.toBeNull();
  });
});
