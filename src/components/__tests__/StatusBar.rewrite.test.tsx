// @vitest-environment jsdom
/**
 * v0.3.3：状态栏的「远端历史被改写」常驻标记。
 *
 * 三条判据：
 * 1. 有标记且是当前仓库 → 显示出来（`origin/main 被改写`）；
 * 2. 标记属于别的仓库 → 不显示（切标签不该挂着别人的告警）；
 * 3. 多个分支被改写 → 折成计数，不把状态栏撑长。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { StatusBar } from '../StatusBar';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    view: 'history',
    overlay: null,
    menu: null,
    busy: null,
    toasts: [],
    opState: null,
    bgSync: null,
    remoteRewrite: null,
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

beforeEach(() => {
  resetStore();
});

describe('状态栏 · 远端历史被改写', () => {
  it('当前仓库被改写 → 显示分支名', async () => {
    installMockGit({});
    await openRepo();
    const path = useAppStore.getState().repo?.path ?? '';
    act(() => {
      useAppStore.setState({ remoteRewrite: { path, refs: ['origin/main'] } });
    });
    render(<StatusBar />);

    expect(screen.getByText('origin/main 被改写')).toBeInTheDocument();
  });

  it('标记属于别的仓库 → 不显示', async () => {
    installMockGit({});
    await openRepo();
    act(() => {
      useAppStore.setState({
        remoteRewrite: { path: 'D:/tmp/another-repo', refs: ['origin/feat'] },
      });
    });
    render(<StatusBar />);

    expect(screen.queryByText(/被改写/)).toBeNull();
  });

  it('多个分支被改写 → 折成计数', async () => {
    installMockGit({});
    await openRepo();
    const path = useAppStore.getState().repo?.path ?? '';
    act(() => {
      useAppStore.setState({
        remoteRewrite: { path, refs: ['origin/main', 'origin/release'] },
      });
    });
    render(<StatusBar />);

    expect(screen.getByText('远端历史被改写 · 2')).toBeInTheDocument();
  });
});
