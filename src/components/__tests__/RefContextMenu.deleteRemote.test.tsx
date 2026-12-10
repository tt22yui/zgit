// @vitest-environment jsdom
/**
 * 远端分支右键 →「删除 origin/xxx…」。
 *
 * 之前只有「删本地分支」弹窗里的一个勾选项能删远端，右键远端那行却没有入口 ——
 * 想删远端分支的人只能先找到一个本地同名分支、再从那张框里勾。这里守两件事：
 *
 * 1. 远端菜单有这一项，拆出的 `remote` / `branch` 与引用名一致（分支名自带 `/` 也要拆对）；
 * 2. 弹窗确认后调 `delete_remote_branch`，参数是 `{ remote, branch }`，成功后关窗。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, type MockGit } from '../../test/gitMock';
import { RefContextMenu } from '../RefContextMenu';
import { ModalHost } from '../Modal';
import { useAppStore } from '../../store';
import type { Branch, RepoSnapshot } from '../../lib/types';

const REPO = 'D:/a';
let mock: MockGit;

function branch(name: string, extra: Partial<Branch> = {}): Branch {
  return {
    name,
    isRemote: false,
    commitHash: '9b43b16aa',
    upstream: null,
    ahead: 0,
    behind: 0,
    isCurrent: false,
    ...extra,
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
    remoteUrls: { origin: 'git@example.com:team/a.git' },
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: true,
    changeCount: 0,
  };
}

function openMenu(refKind: 'local' | 'remote' | 'tag', name: string): void {
  render(<RefContextMenu x={20} y={30} refKind={refKind} name={name} onClose={() => undefined} />);
}

/** 顶层菜单里按文案取按钮（`…` 之类的全角字符按原样比对） */
function rowButton(label: string): HTMLButtonElement {
  const menu = document.querySelector('.menu-ctx') as HTMLElement;
  const found = Array.from(
    menu.querySelectorAll<HTMLButtonElement>(':scope > button.menu-item'),
  ).find((node) => node.querySelector('.mi-main')?.textContent === label);
  if (found === undefined) {
    throw new Error(`找不到菜单项：${label}`);
  }
  return found;
}

beforeEach(() => {
  mock = installMockGit({});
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
    opState: null,
    branches: {
      local: [branch('main', { isCurrent: true }), branch('feat', { commitHash: 'abc1234' })],
      remote: [
        branch('origin/feat', { isRemote: true, commitHash: 'abc1234' }),
        branch('origin/main', { isRemote: true }),
      ],
      tags: [],
    },
    remoteTags: null,
  });
});

describe('RefContextMenu · 远端分支的删除入口', () => {
  it('远端分支菜单里有「删除 origin/feat…」，并按命令做提示', () => {
    openMenu('remote', 'origin/feat');
    const row = rowButton('删除 origin/feat…');
    expect(row.disabled).toBe(false);
    expect(row.dataset.danger).toBe('1');
    expect(row.dataset['tip']).toBe('git push origin --delete feat');
  });

  it('点下去只开确认弹窗：remote / branch 两段拆对（分支名自带 / 也拆得对）', async () => {
    useAppStore.setState({
      branches: {
        local: [branch('main', { isCurrent: true })],
        remote: [branch('origin/feat/ime-switch', { isRemote: true })],
        tags: [],
      },
    });
    openMenu('remote', 'origin/feat/ime-switch');
    await userEvent.click(rowButton('删除 origin/feat/ime-switch…'));

    expect(useAppStore.getState().overlay).toEqual({
      kind: 'deleteRemoteBranch',
      ref: 'origin/feat/ime-switch',
      remote: 'origin',
      branch: 'feat/ime-switch',
    });
  });

  it('本地分支菜单的「删除 feat…」仍走本地删除，不受这条影响', async () => {
    openMenu('local', 'feat');
    await userEvent.click(rowButton('删除 feat…'));
    expect(useAppStore.getState().overlay).toEqual({ kind: 'deleteBranch', name: 'feat' });
  });

  it('本仓库有写操作在跑 → 删除项禁用（不给提示，与其它 busy 项一致）', () => {
    useAppStore.setState({ busy: { kind: 'pull', label: '拉取中', path: REPO } });
    openMenu('remote', 'origin/feat');
    const row = rowButton('删除 origin/feat…');
    expect(row.disabled).toBe(true);
    expect(row.dataset['tip']).toBeUndefined();
  });
});

describe('DeleteRemoteBranchModal', () => {
  it('确认后调 delete_remote_branch，参数拆对，成功关窗', async () => {
    await useAppStore.getState().openRepo(REPO);
    useAppStore.setState({ overlay: { kind: 'deleteRemoteBranch', ref: 'origin/feat', remote: 'origin', branch: 'feat' } });
    render(<ModalHost />);

    // 本地有同名、同一提交 → 说明「只是少一份副本」
    expect(await screen.findByText(/指向同一个提交/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '删除远端分支' }));
    await waitFor(() => {
      expect(mock.count('delete_remote_branch')).toBe(1);
    });
    expect(mock.lastArgs('delete_remote_branch')).toMatchObject({ remote: 'origin', branch: 'feat' });
    await waitFor(() => {
      expect(useAppStore.getState().overlay).toBeNull();
    });
  });

  it('本地没有同名分支：明说删掉之后只能靠别处找回，而不是「什么都不影响」', async () => {
    await useAppStore.getState().openRepo(REPO);
    useAppStore.setState({
      branches: {
        local: [branch('main', { isCurrent: true })],
        remote: [branch('origin/gone', { isRemote: true })],
        tags: [],
      },
      overlay: { kind: 'deleteRemoteBranch', ref: 'origin/gone', remote: 'origin', branch: 'gone' },
    });
    render(<ModalHost />);

    expect(await screen.findByText('没有同名分支')).toBeInTheDocument();
    expect(screen.getByText(/只能靠别的克隆或 reflog 找回/)).toBeInTheDocument();
  });
});
