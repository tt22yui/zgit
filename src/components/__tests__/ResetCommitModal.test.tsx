// @vitest-environment jsdom
/**
 * 「重置 <分支> 到此版本 (Reset)」弹窗（v0.3.1）。
 *
 * 三个判据：
 * 1. 默认 Mixed（**不**一上来就红字警告）；
 * 2. 切到 Hard 才出现红字，且确认时传 `mode: 'hard'`；
 * 3. 三行字段（当前分支 / 移动到 / Reset 类型）都渲染出来。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

const HASH = '9b43b16aa10';
const MSG = 'feat: 第三条提交';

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
  });
}

async function openModal(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
  await act(async () => {
    useAppStore.getState().setOverlay({ kind: 'resetCommit', hash: HASH, msg: MSG });
  });
}

let mock: MockGit;

beforeEach(() => {
  reset();
});

describe('ResetCommitModal', () => {
  it('标题与三行字段都在，默认 Mixed 且没有红字', async () => {
    mock = installMockGit({});
    await openModal();

    render(<ModalHost />);
    expect(screen.getByText('重置 main 到此版本 (Reset)')).toBeInTheDocument();
    // 三行字段
    expect(screen.getByText('当前分支')).toBeInTheDocument();
    expect(screen.getByText('移动到')).toBeInTheDocument();
    expect(screen.getByText('Reset 类型')).toBeInTheDocument();
    // 目标提交：7 位 hash + 首行信息
    expect(screen.getByText(HASH.slice(0, 7))).toBeInTheDocument();
    expect(screen.getByText(MSG)).toBeInTheDocument();
    // 默认 Mixed
    expect(screen.getByRole('button', { name: 'Reset 类型' })).toHaveTextContent('Mixed(');
    expect(screen.queryByText(/Hard 会丢弃工作区和暂存区的改动/)).toBeNull();
  });

  it('默认 Mixed 确认 → reset_to 收到 mode=mixed', async () => {
    mock = installMockGit({});
    await openModal();
    render(<ModalHost />);

    await userEvent.click(screen.getByRole('button', { name: '确定' }));
    await waitFor(() => {
      expect(mock.count('reset_to')).toBe(1);
    });
    expect(mock.lastArgs('reset_to')).toEqual({
      path: 'D:/tmp/fake-repo',
      hash: HASH,
      mode: 'mixed',
    });
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('切到 Hard → 出现红字，确认时传 mode=hard', async () => {
    mock = installMockGit({});
    await openModal();
    render(<ModalHost />);

    await userEvent.click(screen.getByRole('button', { name: 'Reset 类型' }));
    await userEvent.click(screen.getByRole('button', { name: 'Hard(放弃所有本地更改)' }));

    expect(screen.getByText(/Hard 会丢弃工作区和暂存区的改动（未跟踪的新文件不受影响）/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '确定' }));

    await waitFor(() => {
      expect(mock.count('reset_to')).toBe(1);
    });
    expect(mock.lastArgs('reset_to')?.['mode']).toBe('hard');
  });

  it('失败 → 弹窗留在原地并显示错误（不静默关掉）', async () => {
    mock = installMockGit({});
    await openModal();
    render(<ModalHost />);
    mock.failOnce('reset_to', 'GIT_FAILED', 'fatal: bad revision');

    await userEvent.click(screen.getByRole('button', { name: '确定' }));

    await waitFor(() => {
      expect(screen.getByText('重置失败，具体原因看右下角的提示')).toBeInTheDocument();
    });
    expect(useAppStore.getState().overlay).toEqual({ kind: 'resetCommit', hash: HASH, msg: MSG });
  });
});
