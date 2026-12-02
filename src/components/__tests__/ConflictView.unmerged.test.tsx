// @vitest-environment jsdom
/**
 * 冲突视图 · `unmerged` 那一态。
 *
 * 这一态不是任何多步操作的中途：`git stash pop` 撞车只往 index 写 stage 1/2/3，
 * 不写 `MERGE_HEAD`。所以它**没有** `--continue / --abort / --skip` 可言，
 * 收尾就是「把文件都 `git add` 完」。
 *
 * 这条用例挡的是三件具体的回归：
 * 1. 把「继续 / 放弃 / 跳过」渲染出来 —— 点了只会得到「当前没有进行中的合并或变基」；
 * 2. 顶部套用「正在合并 main ← feat」那套句式 —— 这里既没有源分支，也没有「正在做」什么；
 * 3. 最后一个文件标成已解决之后没有出口 —— 后端这时已经回到 `idle`，界面若继续渲染
 *    「继续操作」那套按钮，用户就被困在一屏点不动的按钮里（变更页也回不去）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { idleOpState, installMockGit, invokeMock, unmergedOpState } from '../../test/gitMock';
import { ConflictView } from '../ConflictView';
import { useAppStore } from '../../store';
import type { Branch, OpState, RepoSnapshot } from '../../lib/types';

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

/**
 * 有状态的假后端：`mark_resolved` 之后「索引就干净了」。
 *
 * 真后端正是如此 —— `mark_resolved` 内部回的就是 `get_op_state`，最后一个文件
 * `git add` 完那一态自己消失、直接变成 `idle`。假后端必须照着走，否则
 * 「解决完之后有没有出口」这条根本测不出来。
 */
let current: OpState = unmergedOpState(['a.txt']);

function serveOpState(initial: OpState): void {
  current = initial;
  const base = invokeMock.getMockImplementation() as
    | ((cmd: string, args?: unknown) => unknown)
    | undefined;
  invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'get_op_state') {
      return current;
    }
    if (cmd === 'mark_resolved' || cmd === 'save_resolution') {
      // 只有一个文件：标完就没未合并项了
      current = idleOpState();
      return current;
    }
    return base === undefined ? undefined : base(cmd, args);
  });
}

function boot(op: OpState): void {
  useAppStore.setState({
    openTabs: [REPO],
    activeTab: REPO,
    repo: repoOf(),
    branches: { local: [branch('main')], remote: [], tags: [] },
    opState: op,
    view: 'conflict',
    overlay: null,
    busy: null,
    toasts: [],
    status: null,
  });
}

beforeEach(() => {
  installMockGit({});
  current = unmergedOpState(['a.txt']);
});

describe('unmerged 态 · 没有收尾动作', () => {
  it('不渲染「继续 / 放弃 / 跳过」，只留「标记为已解决」这条路', async () => {
    serveOpState(unmergedOpState(['a.txt']));
    boot(unmergedOpState(['a.txt']));
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-blk')).not.toBeNull();
    });

    expect(screen.queryByRole('button', { name: /继续/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /放弃/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '跳过这个提交' })).toBeNull();
    // 真正的收尾动作还在：这个文件逐块解决完就能标成已解决
    expect(screen.getByRole('button', { name: '标记为已解决（git add）' })).not.toBeNull();
  });

  it('顶部说清这是「索引里的冲突」+ 怎么收尾，不套「正在合并 X ← Y」', async () => {
    serveOpState(unmergedOpState(['a.txt']));
    boot(unmergedOpState(['a.txt']));
    render(<ConflictView />);

    await waitFor(() => {
      expect(document.querySelector('.cf-blk')).not.toBeNull();
    });

    const title = document.querySelector('.cf-bar-title')?.textContent ?? '';
    expect(title).toContain('索引里有未解决的冲突');
    // 「解决完标记为已解决即可，不需要提交」—— 这一态没有提交可言
    expect(title).toContain('不需要提交');
    // 「传入的更改」在这里指的是贮藏里那一份，说明里必须点明，否则两边关系会读错
    expect(title).toContain('贮藏');
    // 没有任何中间态文件，所以也谈不上「正在做什么」
    expect(title).not.toContain('正在');
  });
});

describe('unmerged 态 · 解决完之后有出口', () => {
  it('最后一个文件标记为已解决 → 出现「返回变更」，点了回变更页并刷新读数', async () => {
    serveOpState(unmergedOpState(['a.txt']));
    boot(unmergedOpState(['a.txt']));

    const refreshStatus = vi.fn(async () => {});
    useAppStore.setState({ refreshStatus });
    render(<ConflictView />);

    await userEvent.click(await screen.findByRole('button', { name: '标记为已解决（git add）' }));

    /*
     * 后端这时已经回到 `idle`（没有未合并项了）。界面若继续渲染「继续操作 / 放弃操作」，
     * 用户就困在一屏点不动的按钮里 —— 这里必须换成一个明确的出口。
     */
    const back = await screen.findByRole('button', { name: '返回变更' });
    expect(document.querySelector('.cf-bar-title')?.textContent).toContain('冲突都处理完了');
    expect(screen.queryByRole('button', { name: /继续/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /放弃/ })).toBeNull();

    await userEvent.click(back);

    await waitFor(() => {
      expect(useAppStore.getState().view).toBe('changes');
    });
    // 那几个文件刚被 git add 过，「变更」页的清单还是旧的 —— 必须刷一遍
    expect(refreshStatus).toHaveBeenCalled();
  });
});
