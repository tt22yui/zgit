// @vitest-environment jsdom
/**
 * QA 独立复核（v0.3.4 第二轮）—— `probe_credential_helper` **失败**时的降级边界。
 *
 * 历史：第一轮复核时这里钉的是「现状」——实现里 `openLogin()` 的 `catch` 是
 * `setProbe(null)`，而 `null` 正是「还在探测中」的初值，于是界面永远停在
 * 「正在检查凭据助手…」、提交按钮永远禁用，只剩取消 / 打开终端。QA 当时把这句
 * 边界记为 P3-1，并写明「改降级策略时这里会变红」。
 *
 * **现已按 P3-1 修复**（`probeFailed` 独立成状态）：探测失败有自己的界面与「重新检查」出口，
 * 这条用例随之改成锁**修复后的行为**（变红是提醒，不是回归）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { AppError } from '../../lib/err';
import { useAppStore } from '../../store';

let mock: MockGit;

beforeEach(() => {
  useAppStore.setState({
    repo: null,
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    overlay: null,
    authRetry: null,
    busy: null,
    bgSync: null,
    toasts: [],
    recentRepos: [],
  });
  mock = installMockGit({});
});

describe('probe 失败时的降级（P3-1 修复后）', () => {
  it('探测 IPC 报错 → 不渲染令牌表单，给出「重新检查」与「打开终端」', async () => {
    mock.failOnce('probe_credential_helper', 'GIT_FAILED', 'boom');
    act(() => {
      useAppStore.setState({
        repo: null,
        overlay: {
          kind: 'error',
          error: new AppError('AUTH_REQUIRED', '需要凭据才能访问远端'),
          path: 'D:/repo',
          remoteUrl: 'https://github.com/a/hello.git',
        },
      });
    });

    render(<ModalHost />);
    await userEvent.click(screen.getByRole('button', { name: '登录' }));

    await waitFor(() => {
      expect(mock.count('probe_credential_helper')).toBe(1);
    });
    // 修复后：失败的界面与「探测中」的界面**不再是同一屏**
    expect(await screen.findByText('没能检查本机的凭据助手（探测失败）。')).toBeInTheDocument();
    expect(screen.queryByText('正在检查凭据助手…')).toBeNull();
    // 不知道能不能存 → 输入框一个都不给（否则就是无助手机器上的假成功）
    expect(screen.queryByLabelText('访问令牌')).toBeNull();
    expect(screen.queryByLabelText('用户名')).toBeNull();
    expect(mock.count('save_credential')).toBe(0);
    // 出路：重新检查 / 打开终端（取消还在）
    expect(screen.getByRole('button', { name: '重新检查' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '打开终端' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();
  });

  it('点「重新检查」→ 再探一次，成功即回到令牌表单', async () => {
    mock.failOnce('probe_credential_helper', 'GIT_FAILED', 'boom');
    act(() => {
      useAppStore.setState({
        repo: null,
        overlay: {
          kind: 'error',
          error: new AppError('AUTH_REQUIRED', '需要凭据才能访问远端'),
          path: 'D:/repo',
          remoteUrl: 'https://github.com/a/hello.git',
        },
      });
    });

    render(<ModalHost />);
    await userEvent.click(screen.getByRole('button', { name: '登录' }));
    await screen.findByText('没能检查本机的凭据助手（探测失败）。');

    await userEvent.click(screen.getByRole('button', { name: '重新检查' }));

    await waitFor(() => {
      expect(mock.count('probe_credential_helper')).toBe(2);
    });
    expect(await screen.findByLabelText('访问令牌')).toBeInTheDocument();
    expect(screen.queryByText('没能检查本机的凭据助手（探测失败）。')).toBeNull();
  });
});
