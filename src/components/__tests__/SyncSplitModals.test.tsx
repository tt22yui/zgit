// @vitest-environment jsdom
/**
 * 同步区的两个 split 弹窗（v0.3.1）：强制更新 / 撤销最近一次提交。
 *
 * 判据：
 * 1. `ForceUpdateModal` 打开即调 `prepare_force_update`，把计划的数字写在屏幕上；
 * 2. plan 失败 → 弹窗里显示原因，主按钮**禁用**（不让人在不知道后果时按下）；
 * 3. `UndoCommitModal` 把「要撤销 / 撤销后 / 改动去向」写清楚，确认后调 `undo_last_commit`；
 * 4. 已推送的提交在菜单层就禁用（不在弹窗里做红字分支）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { Toolbar } from '../Toolbar';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

function reset(): void {
  useAppStore.setState({
    repo: null,
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    overlay: null,
    busy: null,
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

let mock: MockGit;

beforeEach(() => {
  reset();
});

describe('ForceUpdateModal', () => {
  it('打开时算计划，并把「丢几条 / 落后几条 / 三类文件数」写清楚', async () => {
    mock = installMockGit({});
    await openRepo();
    await act(async () => {
      useAppStore.getState().setOverlay({ kind: 'forceUpdate' });
    });

    render(<ModalHost />);
    await waitFor(() => {
      expect(screen.getByText('将丢弃的本地提交')).toBeInTheDocument();
    });
    expect(mock.count('prepare_force_update')).toBe(1);
    // 默认计划：丢 1 条、落后 2 条、1 个已修改 / 2 个已暂存 / 3 个未跟踪
    expect(screen.getByText('1 个')).toBeInTheDocument();
    expect(screen.getByText('2 个已暂存 · 1 个已修改')).toBeInTheDocument();
    expect(screen.getByText('3 个')).toBeInTheDocument();
    expect(screen.getByText('origin/main')).toBeInTheDocument();
    // 红字后果说明必须在
    expect(screen.getByText(/会用远端覆盖本地/)).toBeInTheDocument();
  });

  it('plan 失败 → 显示原因且主按钮禁用', async () => {
    mock = installMockGit({});
    await openRepo();
    // `failTimes` 而不是 `failOnce`：`usePresence` 可能让弹窗挂载两次（入场动画前的
    // 一次空渲染），只挡一次会被第二次调用绕过
    mock.failTimes('prepare_force_update', 5, 'NO_UPSTREAM', 'fatal: no upstream configured');
    await act(async () => {
      useAppStore.getState().setOverlay({ kind: 'forceUpdate' });
    });

    render(<ModalHost />);
    // 先等「原因」出现，再断言按钮状态：按钮在 plan 还没回来时就已经是禁用的，
    // 反过来等会立刻通过（全量跑时尤其明显），断言就失去了意义
    await waitFor(() => {
      expect(screen.getByText('模拟失败')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '强制更新' })).toBeDisabled();
  });

  it('确认 → 调 force_update，成功后关窗', async () => {
    mock = installMockGit({});
    await openRepo();
    await act(async () => {
      useAppStore.getState().setOverlay({ kind: 'forceUpdate' });
    });

    render(<ModalHost />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '强制更新' })).not.toBeDisabled();
    });
    await userEvent.click(screen.getByRole('button', { name: '强制更新' }));

    await waitFor(() => {
      expect(mock.count('force_update')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });
});

describe('UndoCommitModal', () => {
  it('三行字段 + 正文都在，确认后调 undo_last_commit', async () => {
    mock = installMockGit({});
    await openRepo();
    await act(async () => {
      useAppStore.getState().setOverlay({ kind: 'undoCommit' });
    });

    render(<ModalHost />);
    expect(screen.getByText('要撤销')).toBeInTheDocument();
    expect(screen.getByText('撤销后')).toBeInTheDocument();
    expect(screen.getByText('留在「已暂存」框')).toBeInTheDocument();
    expect(screen.getByText(/远端不受影响/)).toBeInTheDocument();
    // 要撤销的是 HEAD（默认 mock 日志的第一条）
    expect(screen.getByText('9b43b16')).toBeInTheDocument();
    expect(screen.getByText('21f0e08')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '撤销这次提交' }));
    await waitFor(() => {
      expect(mock.count('undo_last_commit')).toBe(1);
    });
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('已推送的提交：菜单里就是禁用的（弹窗不出现红字分支）', async () => {
    // 默认 mock 的 HEAD 未标 unpushed → 视为已推送
    mock = installMockGit({ ahead: 0 });
    await openRepo();

    render(<Toolbar />);
    await userEvent.click(document.querySelector('#pushMenuBtn') as HTMLElement);
    const item = screen.getByRole('button', { name: '撤销提交' });
    expect(item).toBeDisabled();
    expect(item.getAttribute('data-tip')).toBe(
      '这条提交已经推送，撤销会改写远端历史，本版本不支持',
    );
  });

  /**
   * 回归：`branches.local` 还没加载（标签刚恢复 / `get_refs` 未回）时，
   * `current` 是 `null`。原来写成 `current?.upstream !== null`，左边 `undefined`
   * 与 `null` 不全等 → 被判成「已推送」→ 撤销被误禁用。
   */
  it('branches 还没加载（current=null）→ 不能误判为「已推送」', async () => {
    mock = installMockGit({});
    await openRepo();
    // 模拟「log 已经有数据、branches 还在路上」
    await act(async () => {
      useAppStore.setState({
        branches: { local: [], remote: [], tags: [] },
        log: [
          {
            hash: '9b43b16aa',
            shortHash: '9b43b16',
            msg: 'feat: 提交',
            author: 'tianlan',
            authorEmail: 't@example.com',
            ts: '2026-10-26T19:43:00+08:00',
            parents: ['21f0e08aa'],
            isMerge: false,
            unpushed: false,
          },
        ],
      });
    });

    render(<Toolbar />);
    await userEvent.click(document.querySelector('#pushMenuBtn') as HTMLElement);
    const item = screen.getByRole('button', { name: '撤销提交' });
    expect(item).not.toBeDisabled();
    expect(item.getAttribute('data-tip')).toContain('把最近一次提交撤回');
  });
});
