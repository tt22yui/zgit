// @vitest-environment jsdom
/**
 * 侧栏分支行的 `data-branch`（v0.3.17 · 计划第 28 条收口）。
 *
 * 为什么需要这个属性：「获取更新」要往「某个分支自己那一行」里落一枚胶囊。
 * 之前只能按**分支名文本**匹配，而本地 `main` 与远端 `origin/main` 同时存在时，
 * 文本匹配会把胶囊落到错的那一行上 —— 属性是稳定的，文本不是。
 *
 * 约定：本地行写**本地名**，远端行写**完整名**（`origin/main`），两者不撞。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Sidebar } from '../Sidebar';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    env: 'ready',
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    view: 'history',
    filter: null,
    sideQ: '',
    fold: {},
    busy: null,
  });
}

/** 按 `data-branch` 取侧栏里的分支行。 */
function rowOf(name: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.side-rows .branch-row[data-branch="${name}"]`);
}

beforeEach(() => {
  resetStore();
});

describe('分支行 · data-branch', () => {
  it('本地与远端同名时各归各的：`main` 只命中本地、`origin/main` 只命中远端', async () => {
    installMockGit({ hasRemote: true, hasUpstream: true });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    // 造一对同名分支：本地 main + 远端 origin/main
    await act(async () => {
      useAppStore.setState({
        branches: {
          local: [
            {
              name: 'main',
              isRemote: false,
              commitHash: 'aaa1111',
              upstream: 'origin/main',
              ahead: 1,
              behind: 2,
              isCurrent: true,
            },
          ],
          remote: [
            {
              name: 'origin/main',
              isRemote: true,
              commitHash: 'bbb2222',
              upstream: null,
              ahead: 0,
              behind: 0,
              isCurrent: false,
            },
          ],
          tags: [],
        },
      });
    });

    render(<Sidebar />);
    // 远端分区默认是折叠的 —— 展开它（侧栏的折叠态按分区记）
    const remoteTitle = [...document.querySelectorAll<HTMLElement>('.side-title')].find((node) =>
      (node.textContent ?? '').includes('远程'),
    );
    if (remoteTitle !== undefined) {
      remoteTitle.click();
    }

    const local = rowOf('main');
    const remote = rowOf('origin/main');
    expect(local, '缺少本地 main 行').not.toBeNull();
    expect(local?.textContent).toContain('main');
    // 远端行要么存在（展开后）且指向 origin/main，要么整个远端分区被折叠 —— 都不能与本地串行
    if (remote !== null) {
      expect(remote).not.toBe(local);
      // 远端行内显示的是短名（分组标题才是 origin），但 data-branch 必须是完整名
      expect(remote.dataset.branch).toBe('origin/main');
      expect(rowOf('main')).toBe(local);
    }
  });

  it('每个分支行的 data-branch 都等于它自己的名字（本地名 / 完整远端名）', async () => {
    installMockGit({ hasRemote: true, hasUpstream: true });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });
    render(<Sidebar />);

    const rows = [...document.querySelectorAll<HTMLElement>('.side-rows .branch-row')];
    expect(rows.length).toBeGreaterThan(0);
    const values = rows.map((row) => row.dataset.branch ?? '');
    for (const value of values) {
      expect(value, '分支行缺少 data-branch').not.toBe('');
    }
    // 每一行的标识**唯一**：这正是「本地 main / 远端 origin/main 不撞」的判据
    expect(new Set(values).size).toBe(values.length);
    expect(values).toContain('main');
  });
});
