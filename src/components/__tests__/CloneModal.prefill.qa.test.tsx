// @vitest-environment jsdom
/**
 * QA 独立复核（v0.3.4 第二轮）—— 克隆框「回程票」的**接线**。
 *
 * 为什么单开一条：工程师的用例断言了 store 里的 overlay 带 `prefill`，又**直接**
 * `<CloneModal prefill={...} />` 渲染了一遍 —— 中间那段「ModalHost 把 `overlay.prefill`
 * 传给 `CloneModal`」没有任何用例覆盖。接线断了（比如漏传 prop）两条用例都还是绿的，
 * 但用户保存完凭据回来看到的仍是一个空白的克隆框。
 *
 * 覆盖：
 * 1. `overlay = {kind:'clone', prefill}` → 两个输入框已经是刚才那份；
 * 2. `overlay = {kind:'clone'}`（`repoActions` 的入口，无 prefill）→ 不炸、地址为空；
 * 3. `overlay = {kind:'error', prefill}` → 登录表单里点「保存并重新克隆」后，
 *    overlay 变成 `{kind:'clone', prefill}`（端到端：错误弹窗 → 克隆框）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { AppError } from '../../lib/err';
import { useAppStore } from '../../store';

const URL = 'https://github.com/a/hello.git';
const DIR = 'D:/repo';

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
    stashList: [],
    overlay: null,
    authRetry: null,
    busy: null,
    bgSync: null,
    toasts: [],
    recentRepos: [],
  });
}

let mock: MockGit;

beforeEach(() => {
  reset();
  mock = installMockGit({});
});

/** 输入框的当前值（`CloneModal` 的两个字段是 id 定位，不是 label 关联）。 */
function inputValue(id: string): string {
  return (document.getElementById(id) as HTMLInputElement | null)?.value ?? '<不存在>';
}

describe('克隆框回程：ModalHost 的 prefill 接线', () => {
  it('overlay={kind:clone, prefill} → 地址与父目录都已预填', async () => {
    act(() => {
      useAppStore.setState({ overlay: { kind: 'clone', prefill: { url: URL, dir: DIR } } });
    });

    render(<ModalHost />);

    await waitFor(() => {
      expect(inputValue('cloneUrl')).toBe(URL);
    });
    expect(inputValue('cloneDir')).toBe(DIR);
  });

  it('overlay={kind:clone}（repoActions 的入口，无 prefill）→ 不炸，地址为空', async () => {
    act(() => {
      useAppStore.setState({ overlay: { kind: 'clone' } });
    });

    render(<ModalHost />);

    expect(await screen.findByLabelText('仓库地址')).toBeInTheDocument();
    expect(inputValue('cloneUrl')).toBe('');
    // 「克隆到」有默认值（最近一个仓库的父目录），至少不该是 undefined
    expect(inputValue('cloneDir')).not.toBe('undefined');
  });

  it('错误弹窗点「保存并重新克隆」→ overlay 变成带 prefill 的克隆框', async () => {
    act(() => {
      useAppStore.setState({
        overlay: {
          kind: 'error',
          error: new AppError('AUTH_REQUIRED', '需要凭据才能访问远端'),
          path: DIR,
          remoteUrl: URL,
          prefill: { url: URL, dir: DIR },
        },
      });
    });

    render(<ModalHost />);
    await userEvent.click(await screen.findByRole('button', { name: '登录' }));
    await userEvent.type(await screen.findByLabelText('访问令牌'), 'ghp_token');
    await userEvent.click(screen.getByRole('button', { name: '保存并重新克隆' }));

    await waitFor(() => {
      expect(mock.count('save_credential')).toBe(1);
    });
    // 存完立刻回到克隆框（同一个 ModalHost 会重渲染成 CloneModal），且两项都在
    await waitFor(() => {
      expect(inputValue('cloneUrl')).toBe(URL);
    });
    expect(inputValue('cloneDir')).toBe(DIR);
    // 没替用户自动克隆
    expect(mock.count('clone_repo')).toBe(0);
  });
});
