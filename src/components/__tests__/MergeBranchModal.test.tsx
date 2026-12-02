// @vitest-environment jsdom
/**
 * v0.1.0 · 合并分支确认弹窗（`MergeBranchModal`）。
 *
 * 弹窗的**价值全在预览行**：用户点「合并」之前必须知道这一下会进来几条、会不会多出
 * 一个合并提交。所以四种状态各有一条用例（含「算不出来就不画」），外加两个出口行为：
 * 冲突时关窗（否则冲突视图被盖住）、脏工作区时留在弹窗说明原因。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { ModalHost } from '../Modal';
import { useAppStore } from '../../store';
import type { Branch, RepoSnapshot, StatusSnapshot } from '../../lib/types';

const REPO = 'D:/a';

function branch(name: string, isCurrent = false): Branch {
  return {
    name,
    isRemote: false,
    commitHash: '9b43b16aa',
    upstream: null,
    ahead: 0,
    behind: 0,
    isCurrent,
  };
}

function repoOf(extra: Partial<RepoSnapshot> = {}): RepoSnapshot {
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
    worktreeClean: true,
    changeCount: 0,
    ...extra,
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
/** 被 `previewMerge` 的「计算中」用例临时替换掉的真动作（用后必须还原） */
const realPreviewMerge = useAppStore.getState().previewMerge;

function openModal(remote = false): void {
  useAppStore.setState({ overlay: { kind: 'mergeBranch', name: 'feat', remote } });
  render(<ModalHost />);
}

beforeEach(() => {
  useAppStore.setState({
    openTabs: [REPO],
    activeTab: REPO,
    perRepo: {},
    tabMeta: {},
    menu: null,
    overlay: null,
    busy: null,
    toasts: [],
    repo: repoOf(),
    view: 'changes',
    opState: null,
    status: cleanStatus(),
    branches: { local: [branch('main', true), branch('feat')], remote: [], tags: [] },
  });
});

afterEach(() => {
  // 「计算中」那条会替换 store 上的动作，还原给后面的用例
  useAppStore.setState({ previewMerge: realPreviewMerge });
  vi.restoreAllMocks();
});

describe('MergeBranchModal · 预览四态', () => {
  it('可以快进（behind = 0）', async () => {
    mock = installMockGit({ mergePreview: { ahead: 2, behind: 0 } });
    openModal();

    await waitFor(() => {
      expect(screen.getByText('feat 比 main 多 2 个提交')).not.toBeNull();
    });
    expect(screen.getByText('可以快进，不会生成合并提交')).not.toBeNull();
    expect(screen.getByRole('button', { name: '合并' })).not.toBeDisabled();
    expect(mock.lastArgs('merge_preview')).toEqual({ path: REPO, name: 'feat' });
  });

  it('双方都有提交 → 说明会生成合并提交', async () => {
    installMockGit({ mergePreview: { ahead: 2, behind: 1 } });
    openModal();

    await waitFor(() => {
      expect(screen.getByText('feat 比 main 多 2 个提交')).not.toBeNull();
    });
    expect(screen.getByText('main 有 1 个提交不在 feat 上，会生成一个合并提交')).not.toBeNull();
  });

  it('没有可合并的提交 → 合并按钮禁用', async () => {
    installMockGit({ mergePreview: { ahead: 0, behind: 3 } });
    openModal();

    await waitFor(() => {
      expect(screen.getByText('没有可合并的提交')).not.toBeNull();
    });
    expect(screen.getByRole('button', { name: '合并' })).toBeDisabled();
  });

  it('计算中 → 灰字提示，按钮保持可用', async () => {
    installMockGit({});
    // 永不 resolve：模拟 IPC 还没回来
    useAppStore.setState({ previewMerge: () => new Promise(() => undefined) });
    openModal();

    expect(screen.getByText('正在计算两边差异…')).not.toBeNull();
    expect(screen.getByRole('button', { name: '合并' })).not.toBeDisabled();
  });

  it('预览失败（null）→ 不画那一行，合并照样能点', async () => {
    installMockGit({});
    useAppStore.setState({ previewMerge: async () => null });
    openModal();

    await waitFor(() => {
      expect(useAppStore.getState().overlay).not.toBeNull();
    });
    expect(screen.queryByText('正在计算两边差异…')).toBeNull();
    expect(screen.queryByText('提交差额')).toBeNull();
    expect(screen.getByRole('button', { name: '合并' })).not.toBeDisabled();
  });
});

describe('MergeBranchModal · 远端分支的时点提示', () => {
  it('remote → 说明合的是「上次获取到的」，并给出相对时间', async () => {
    installMockGit({});
    const now = new Date();
    const iso = new Date(now.getTime() - 30 * 60 * 1000).toISOString();
    useAppStore.setState({ repo: repoOf({ lastFetchAt: iso }) });
    openModal(true);

    await waitFor(() => {
      expect(screen.getByText(/合并的是上次获取到的/)).not.toBeNull();
    });
    const line = screen.getByText(/合并的是上次获取到的/);
    // 分支名 + 一个相对时间（`shortTime` 给 HH:mm / 昨天 / N 天前 之一）
    expect(line.textContent).toContain('合并的是上次获取到的 feat');
    expect(line.textContent).toMatch(/\d{2}:\d{2}|昨天|天前|\d{2}-\d{2}/);
    expect(line.textContent).not.toContain('还没获取过');
  });

  it('remote 且从没获取过 → 写「还没获取过」', async () => {
    installMockGit({});
    openModal(true);
    await waitFor(() => {
      expect(screen.getByText(/还没获取过/)).not.toBeNull();
    });
  });

  it('本地分支（remote = false）没有这一行', async () => {
    installMockGit({});
    openModal(false);
    await waitFor(() => {
      expect(screen.getByText('feat 比 main 多 2 个提交')).not.toBeNull();
    });
    expect(screen.queryByText(/上次获取到的/)).toBeNull();
  });
});

describe('MergeBranchModal · 两个出口', () => {
  it('冲突 → 关窗（冲突视图要能操作）', async () => {
    mock = installMockGit({ mergePreview: { ahead: 1, behind: 1 } });
    mock.failOnce('merge_branch', 'OPERATION_CONFLICT');
    openModal();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '合并' })).not.toBeDisabled();
    });
    await userEvent.click(screen.getByRole('button', { name: '合并' }));

    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
    expect(mock.count('merge_branch')).toBe(1);
    expect(mock.lastArgs('merge_branch')).toEqual({ path: REPO, name: 'feat' });
  });

  it('工作区脏 → 留在弹窗并说明原因（不发请求）', async () => {
    mock = installMockGit({ mergePreview: { ahead: 1, behind: 0 } });
    useAppStore.setState({
      status: { ...cleanStatus(), changes: [change('a.txt', false)], unstagedCount: 1 },
    });
    openModal();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '合并' })).not.toBeDisabled();
    });
    await userEvent.click(screen.getByRole('button', { name: '合并' }));

    await waitFor(() => {
      expect(screen.getByText('工作区有未提交的改动，先提交或贮藏再合并')).not.toBeNull();
    });
    expect(useAppStore.getState().overlay).not.toBeNull();
    expect(mock.count('merge_branch')).toBe(0);
  });
});
