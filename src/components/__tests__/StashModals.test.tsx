// @vitest-environment jsdom
/**
 * 贮藏右键菜单的三个弹窗（v0.1.9）。
 *
 * 这三处原来分别是 `window.confirm`（删除 / 全部删除）和 `window.prompt`（重命名）：
 * WebView 原生对话框不跟主题走，`confirm` 还会**阻塞渲染线程**（弹窗期间动画全停）。
 * 改成 store 的 `overlay` + `ModalHost` 之后，这里钉住整条链：
 * 点菜单项 → 出应用内弹窗（且没有真的调命令）→ 确认后才调。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { Sidebar } from '../Sidebar';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import type { Stash } from '../../lib/types';

const STASH: Stash = {
  index: 0,
  msg: 'WIP on main: 9b43b16 feat: ZGit 一期原型',
  branch: 'main',
  base: '9b43b16',
  ts: '2026-10-28T09:00:00+08:00',
  fileCount: 2,
};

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
    switching: false,
    switchEpoch: 0,
    switchSeen: 0,
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/** 打开某条贮藏的右键菜单并点某一项（`Sidebar` + `ModalHost` 一起渲染）。 */
async function pickStashMenu(label: string): Promise<HTMLElement> {
  const { container } = render(
    <>
      <Sidebar />
      <ModalHost />
    </>,
  );
  fireEvent.contextMenu(container.querySelector('.stash-row') as Element);
  await userEvent.click(await screen.findByRole('button', { name: label }));
  return container;
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

describe('贮藏弹窗 · 删除（v0.1.9 取代 window.confirm）', () => {
  it('点「删除」只弹应用内确认框，先不调 stash_drop', async () => {
    mock = installMockGit({ files: [], stashes: [STASH] });
    await openRepo();
    await pickStashMenu('删除');

    expect(await screen.findByText('删除 stash@{0}？')).toBeInTheDocument();
    // 关键：弹窗出来时命令**还没**发
    expect(mock.count('stash_drop')).toBe(0);
    expect(useAppStore.getState().overlay).toEqual({ kind: 'confirmStash', action: 'drop', index: 0 });
  });

  it('确认后才真的 stash_drop，并关掉弹窗', async () => {
    mock = installMockGit({ files: [], stashes: [STASH] });
    await openRepo();
    await pickStashMenu('删除');

    await userEvent.click(await screen.findByRole('button', { name: '删除这条' }));
    await waitFor(() => {
      expect(mock.count('stash_drop')).toBe(1);
    });
    expect(mock.lastArgs('stash_drop')).toEqual({ path: 'D:/tmp/fake-repo', index: 0 });
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('取消 → 不调命令，弹窗关闭', async () => {
    mock = installMockGit({ files: [], stashes: [STASH] });
    await openRepo();
    await pickStashMenu('删除');

    await userEvent.click(await screen.findByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
    expect(mock.count('stash_drop')).toBe(0);
  });
});

describe('贮藏弹窗 · 全部删除（v0.1.9 取代 window.confirm）', () => {
  it('确认后调 stash_clear（无 index）', async () => {
    mock = installMockGit({ files: [], stashes: [STASH] });
    await openRepo();
    await pickStashMenu('删除所有的贮藏');

    expect(await screen.findByText('删除所有贮藏？')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '全部删除' }));
    await waitFor(() => {
      expect(mock.count('stash_clear')).toBe(1);
    });
  });
});

describe('贮藏弹窗 · 重命名（v0.1.9 取代 window.prompt）', () => {
  it('输入框预填旧消息，改完提交 → stash_rename 收到新名字', async () => {
    mock = installMockGit({ files: [], stashes: [STASH] });
    await openRepo();
    await pickStashMenu('重命名');

    const input = (await screen.findByDisplayValue(STASH.msg)) as HTMLInputElement;
    expect(input).toBeInTheDocument();
    // 一个字都没改时按钮禁用（`stashRename` 对空名 / 同名是静默 return，点了会像没反应）
    expect(screen.getByRole('button', { name: '重命名' })).toBeDisabled();

    await userEvent.clear(input);
    await userEvent.type(input, 'fix: 收起临时改动');
    await userEvent.click(screen.getByRole('button', { name: '重命名' }));

    await waitFor(() => {
      expect(mock.count('stash_rename')).toBe(1);
    });
    expect(mock.lastArgs('stash_rename')).toEqual({
      path: 'D:/tmp/fake-repo',
      index: 0,
      message: 'fix: 收起临时改动',
    });
  });

  it('清空输入后按钮禁用（空名不能提交）', async () => {
    mock = installMockGit({ files: [], stashes: [STASH] });
    await openRepo();
    await pickStashMenu('重命名');

    const input = (await screen.findByDisplayValue(STASH.msg)) as HTMLInputElement;
    await userEvent.clear(input);
    expect(screen.getByRole('button', { name: '重命名' })).toBeDisabled();
  });
});
