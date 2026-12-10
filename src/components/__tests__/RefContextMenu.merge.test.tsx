// @vitest-environment jsdom
/**
 * v0.1.0 · 侧栏右键「合并 <分支> 到 <当前分支>…」（`RefContextMenu`）。
 *
 * 覆盖四件事：
 * 1. **文案里必须有当前分支名** —— 同一个 `feat`，在 `main` 上右键和在 `dev` 上右键
 *    结果完全不同，而菜单头部只写「本地分支 · feat」；
 * 2. 五条禁用条件与各自的原因（busy / 自己 / 游离 HEAD / 空仓库 / 停在合并中间）；
 * 3. 点下去只开确认弹窗（不直接合），且远端分支带上 `remote: true`；
 * 4. 标签菜单**不**出现合并项（合一个标签没有意义）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, mergingOpState } from '../../test/gitMock';
import { RefContextMenu } from '../RefContextMenu';
import { useAppStore } from '../../store';
import type { Branch, RepoSnapshot } from '../../lib/types';

const REPO = 'D:/a';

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
    remoteUrls: { origin: 'git@example.com:team/a.git' },
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: true,
    changeCount: 0,
    ...extra,
  };
}

function openMenu(refKind: 'local' | 'remote' | 'tag', name: string): void {
  render(<RefContextMenu x={20} y={30} refKind={refKind} name={name} onClose={() => undefined} />);
}

/** 顶层菜单里按文案取按钮（`…` 之类的全角字符按原样比对）。 */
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
  installMockGit({});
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
      local: [branch('main', { isCurrent: true }), branch('feat')],
      remote: [branch('origin/feat', { isRemote: true }), branch('origin/main', { isRemote: true })],
      tags: [],
    },
    remoteTags: null,
  });
});

describe('RefContextMenu · 合并分支的文案', () => {
  it('本地分支：文案里带上当前分支名', () => {
    openMenu('local', 'feat');
    const row = rowButton('合并 feat 到 main…');
    expect(row.disabled).toBe(false);
  });

  it('当前分支换了，文案跟着换（同一个 feat，合到 dev）', () => {
    useAppStore.setState({
      branches: {
        local: [branch('main'), branch('dev', { isCurrent: true }), branch('feat')],
        remote: [],
        tags: [],
      },
    });
    openMenu('local', 'feat');
    expect(rowButton('合并 feat 到 dev…').disabled).toBe(false);
  });

  it('远端分支同样有合并项（合的是本地那份远端跟踪引用）', () => {
    openMenu('remote', 'origin/feat');
    expect(rowButton('合并 origin/feat 到 main…').disabled).toBe(false);
  });

  it('标签菜单没有合并项', () => {
    openMenu('tag', 'v1');
    expect(screen.queryByRole('button', { name: /合并 v1 到/ })).toBeNull();
  });
});

describe('RefContextMenu · 五条禁用条件', () => {
  it('本仓库有写操作在跑 → 禁用，且不给提示（与其它 busy 项一致）', () => {
    useAppStore.setState({ busy: { kind: 'pull', label: '拉取中', path: REPO } });
    openMenu('local', 'feat');
    const row = rowButton('合并 feat 到 main…');
    expect(row.disabled).toBe(true);
    expect(row.dataset['tip']).toBeUndefined();
  });

  it('右键的就是当前分支 → 禁用 + 原因', () => {
    openMenu('local', 'main');
    const row = rowButton('合并 main 到 main…');
    expect(row.disabled).toBe(true);
    expect(row.dataset['tip']).toBe('已经在这个分支上，不用合并');
  });

  it('游离 HEAD → 禁用 + 原因', () => {
    useAppStore.setState({
      repo: repoOf({ detached: true, currentBranch: 'HEAD' }),
      branches: {
        local: [branch('feat')],
        remote: [],
        tags: [],
      },
    });
    openMenu('local', 'feat');
    const row = rowButton('合并 feat 到 HEAD…');
    expect(row.disabled).toBe(true);
    expect(row.dataset['tip']).toBe('游离 HEAD 上不能合并：先切到一个分支');
  });

  it('空仓库（headHash 为空）→ 禁用 + 原因', () => {
    useAppStore.setState({ repo: repoOf({ headHash: '' }) });
    openMenu('local', 'feat');
    const row = rowButton('合并 feat 到 main…');
    expect(row.disabled).toBe(true);
    expect(row.dataset['tip']).toBe('这个仓库还没有提交');
  });

  it('仓库停在合并中间 → 禁用 + 原因（Esc 退出冲突视图后最容易踩这一条）', () => {
    useAppStore.setState({ opState: mergingOpState(['a.txt']) });
    openMenu('local', 'feat');
    const row = rowButton('合并 feat 到 main…');
    expect(row.disabled).toBe(true);
    expect(row.dataset['tip']).toBe('仓库停在合并/变基中间，先在冲突视图里收尾');
  });
});

describe('RefContextMenu · 点下去只开确认弹窗', () => {
  it('本地分支 → overlay = { mergeBranch, remote: false }', async () => {
    openMenu('local', 'feat');
    await userEvent.click(rowButton('合并 feat 到 main…'));
    expect(useAppStore.getState().overlay).toEqual({
      kind: 'mergeBranch',
      name: 'feat',
      remote: false,
    });
  });

  it('远端分支 → overlay = { mergeBranch, remote: true }', async () => {
    openMenu('remote', 'origin/feat');
    await userEvent.click(rowButton('合并 origin/feat 到 main…'));
    expect(useAppStore.getState().overlay).toEqual({
      kind: 'mergeBranch',
      name: 'origin/feat',
      remote: true,
    });
  });
});

/*
 * 标签右键「跳转到该标签」：只是定位，不改仓库状态。
 * 菜单项必须排在最前（最轻、最常用），并且把「标签名 + 它指向的 commit」一起交给 store。
 */
describe('标签 · 跳转到该标签', () => {
  it('菜单里有这一项，点下去把 hash 与标签名交给 store', async () => {
    const reveal = vi.fn(async () => {});
    useAppStore.setState({
      branches: {
        local: [branch('main', { isCurrent: true })],
        remote: [],
        tags: [{ name: 'v1.2.3', commitHash: 'abc1234def', creatorDate: '2026-01-01T00:00:00+08:00' }],
      },
      revealCommit: reveal,
    });

    openMenu('tag', 'v1.2.3');
    const row = rowButton('跳转到该标签');
    expect(row.disabled).toBe(false);
    // 排在最前：检出标签会进游离 HEAD，不该抢在「只是看一眼」前面
    const menu = document.querySelector('.menu-ctx') as HTMLElement;
    const first = menu.querySelector(':scope > button.menu-item .mi-main');
    expect(first?.textContent).toBe('跳转到该标签');

    await userEvent.click(row);
    expect(reveal).toHaveBeenCalledWith('abc1234def', 'v1.2.3');
  });
});
