// @vitest-environment jsdom
/**
 * v0.1.0 · 状态栏的「合并中 · N 个未解决」回程入口。
 *
 * 背景（这是这个按钮存在**唯一**的理由）：冲突视图按 Esc 只切 `view`，
 * 退出之后界面里没有任何入口能再回去，而仓库还停在 `MERGE_HEAD` 里。
 *
 * 三条断言：出现条件（非 idle 且不在冲突视图）、文案按 kind 变、点它重探中间态。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, mergingOpState, type MockGit } from '../../test/gitMock';
import { StatusBar } from '../StatusBar';
import { TooltipLayer } from '../Tooltip';
import { useAppStore } from '../../store';
import type { Branch, RepoSnapshot, StatusSnapshot } from '../../lib/types';

const REPO = 'D:/a';

function branch(name: string): Branch {
  return {
    name,
    isRemote: false,
    commitHash: '9b43b16aa',
    upstream: null,
    ahead: 1,
    behind: 2,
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
    ahead: 1,
    behind: 2,
    hasRemote: true,
    remotes: ['origin'],
    remoteUrls: {},
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: true,
    changeCount: 0,
  };
}

function cleanStatus(): StatusSnapshot {
  return {
    changes: [],
    stagedCount: 0,
    unstagedCount: 0,
    branch: null,
    countsPending: false,
  };
}

let mock: MockGit;

beforeEach(() => {
  mock = installMockGit({});
  useAppStore.setState({
    openTabs: [REPO],
    activeTab: REPO,
    repo: repoOf(),
    branches: { local: [branch('main')], remote: [], tags: [] },
    log: [],
    logLoading: false,
    status: cleanStatus(),
    bgSync: null,
    opState: null,
    view: 'changes',
  });
});

describe('StatusBar · 合并中入口', () => {
  it('停在合并中间且不在冲突视图 → 出现「合并中 · 2 个未解决」，气泡写「回到冲突视图」', async () => {
    useAppStore.setState({ opState: mergingOpState(['a.txt', 'b.txt']) });
    // v0.3.18：说明改成自绘 tooltip，要把气泡宿主一起挂上才读得到文案
    render(
      <>
        <StatusBar />
        <TooltipLayer />
      </>,
    );

    const button = screen.getByRole('button', { name: /合并中 · 2 个未解决/ });
    expect(button.textContent).toContain('合并中 · 2 个未解决');

    /*
     * 断**实际文案**而不是「属性已让位」：后者在文案写错时照样绿（`ai/02-lessons.md`
     * 的「断言调用参数，不断言状态」同一套道理 —— 这里能断内容就别断类 Shape）。
     */
    expect(button.getAttribute('title')).toBeNull();
    fireEvent.mouseOver(button);
    await waitFor(() => {
      expect(screen.getByRole('tooltip').querySelector('.ti-t')).toHaveTextContent('回到冲突视图');
    });
  });

  it('点击 → 重探中间态（refreshOpState 会自己把视图切回冲突）', async () => {
    // 后端此刻仍报 merging：重探之后 view 必须被切回冲突
    mock = installMockGit({ opState: mergingOpState(['a.txt']) });
    useAppStore.setState({ opState: mergingOpState(['a.txt']) });
    render(<StatusBar />);

    await userEvent.click(screen.getByRole('button', { name: /合并中 · 1 个未解决/ }));

    await waitFor(() => {
      expect(mock.count('get_op_state')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().view).toBe('conflict');
    });
  });

  it('已经在冲突视图里 → 不显示（那里本来就有操作条）', () => {
    useAppStore.setState({ opState: mergingOpState(['a.txt']), view: 'conflict' });
    render(<StatusBar />);
    expect(screen.queryByRole('button', { name: /合并中/ })).toBeNull();
  });

  it('没有进行中的操作 → 不显示', () => {
    render(<StatusBar />);
    expect(screen.queryByRole('button', { name: /未解决/ })).toBeNull();
  });

  it('动词跟着 kind 变（变基 / 拣选），不是写死「合并」', () => {
    useAppStore.setState({ opState: { ...mergingOpState(['a.txt']), kind: 'rebasing' } });
    render(<StatusBar />);
    expect(screen.getByRole('button', { name: /变基中 · 1 个未解决/ })).not.toBeNull();
  });
});
