// @vitest-environment jsdom
/**
 * 强制推送弹窗的**落点**契约 —— QA 复审第二轮补测。
 *
 * 为什么单列一份：`targetBranch`（远端那条分支）是 B 修复带进来的新参数，
 * 它有三条出口，任何一条接错都会把「覆盖 dev」变成「覆盖 main」：
 *
 * 1. 命令预览（用户拿去终端复现的唯一凭据）—— 必须写 `main:refs/heads/dev`；
 * 2. `force_push` 的 IPC 入参 —— 必须传 `dev` 而不是本地分支名 `main`；
 * 3. 状态栏「恢复到 <sha>」那条复用同一路径 —— 它的 `targetBranch` 从
 *    `PushContext` 来，不是 plan。
 *
 * 原有用例一条都没有断言过命令预览，所以这条线此前是**无覆盖**的。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { StatusBar } from '../StatusBar';
import { Toolbar } from '../Toolbar';
import { installMockGit, type MockGit } from '../../test/gitMock';
import type { ForcePushPlan } from '../../lib/types';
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

/** 一份「本地 main 关联到 origin/dev」的计划：branch=main，targetBranch=dev。 */
const DEV_PLAN: ForcePushPlan = {
  branch: 'main',
  remote: 'origin',
  upstream: 'origin/dev',
  targetBranch: 'dev',
  leaseRef: 'refs/heads/dev',
  localHead: '9b43b16aa0',
  remoteHead: '21f0e08aa0',
  aheadCommits: 2,
  lostCommits: 1,
  fastForward: false,
};

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/** 打开强推弹窗并等计划回来。 */
async function openForcePush(): Promise<HTMLElement> {
  await act(async () => {
    useAppStore.getState().setOverlay({ kind: 'forcePush' });
  });
  return waitFor(() => {
    const node = document.querySelector<HTMLElement>('[data-region="force-push"]');
    expect(node).not.toBeNull();
    return node as HTMLElement;
  });
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

describe('强制推送弹窗 · 落点是远端那条分支（不是本地分支名）', () => {
  it('命令预览写 main:refs/heads/dev，且不出现 refs/heads/main', async () => {
    mock = installMockGit({ ahead: 2, forcePushPlan: DEV_PLAN });
    await openRepo();
    render(<ModalHost />);

    const modal = await openForcePush();
    const preview = Array.from(modal.querySelectorAll('.mono'))
      .map((node) => node.textContent ?? '')
      .find((text) => text.startsWith('git push'));
    expect(preview, '弹窗里应有命令预览').toBeDefined();
    // 左值仍是本地源（main），右值与 lease 的键必须是远端那条（dev）
    expect(preview).toContain('--force-with-lease=refs/heads/dev:21f0e08aa0');
    expect(preview).toContain('main:refs/heads/dev');
    expect(preview).not.toContain('refs/heads/main');
  });

  it('点「强制推送」→ IPC 入参 targetBranch 是 dev，expectRemoteHead 是弹窗里那个 hash', async () => {
    mock = installMockGit({ ahead: 2, forcePushPlan: DEV_PLAN });
    await openRepo();
    render(<ModalHost />);

    await openForcePush();
    const confirm = await screen.findByRole('button', { name: '强制推送' });
    await userEvent.click(confirm);

    await waitFor(() => {
      expect(mock.count('force_push')).toBe(1);
    });
    expect(mock.lastArgs('force_push')).toMatchObject({
      path: 'D:/tmp/fake-repo',
      expectRemoteHead: '21f0e08aa0',
      targetBranch: 'dev',
    });
  });

  it('fastForward=true 时主按钮禁用、文案说明「无需强推」', async () => {
    mock = installMockGit({ ahead: 1, forcePushPlan: { ...DEV_PLAN, fastForward: true, lostCommits: 0 } });
    await openRepo();
    render(<ModalHost />);

    await openForcePush();
    const blocked = await screen.findByRole('button', { name: '无需强推，直接推送即可' });
    expect(blocked.hasAttribute('disabled')).toBe(true);
    expect(mock.count('force_push')).toBe(0);
  });
});

describe('状态栏「强推过」· 恢复路径的 targetBranch 来自上下文', () => {
  it('恢复时传的 targetBranch 是 context 的 targetBranch（dev），不是本地分支名', async () => {
    mock = installMockGit({
      ahead: 0,
      // 本地 main 关联到 origin/dev 的仓库：context 的 targetBranch = dev
      pushCtx: {
        state: 'synced',
        ahead: 0,
        behind: 0,
        upstream: 'origin/dev',
        targetBranch: 'dev',
        rewrite: { source: 'push', at: '2026-10-29T09:12:00+08:00', from: 'aaa1111bb', to: 'ccc3333dd' },
      },
    });
    await openRepo();
    render(
      <>
        <Toolbar />
        <StatusBar />
        <ModalHost />
      </>,
    );

    const entry = await screen.findByText(/强推过/);
    await userEvent.click(entry);

    const note = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-region="force-push-note"]');
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    // 两次点击：先「恢复到 <from>」进二次确认，再确认
    await userEvent.click(await screen.findByRole('button', { name: /恢复到 aaa1111/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^恢复到 aaa1111$/ }));

    await waitFor(() => {
      expect(mock.count('force_push')).toBe(1);
    });
    expect(mock.lastArgs('force_push')).toMatchObject({
      expectRemoteHead: 'ccc3333dd',
      targetBranch: 'dev',
      pushSha: 'aaa1111bb',
    });
    expect(note).toBeDefined();
  });
});
