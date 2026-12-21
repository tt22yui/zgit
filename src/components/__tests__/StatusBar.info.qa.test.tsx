// @vitest-environment jsdom
/**
 * v1.2.12 · 状态栏方案 A「紧凑文本分段」的展示契约：
 *
 * 1. 已暂存 / 未暂存**永远显示**（含 0），不再被「工作区干净」结论顶掉；
 *    干净整段 `.ok`、有改动整段 `.warn`；
 * 2. 提交栏：「未推送 N · 共 M 个提交」；无上游分支显示「未关联上游」而不是「未推送 0」；
 *    总数未取回显示 `—`，不猜 0；
 * 3. 右侧原来那格 `log.length 个提交` 已删掉（真总数只在左侧出现一次）；
 * 4. 两条 `.sb-div` 竖线把状态栏分成三栏。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit } from '../../test/gitMock';
import { StatusBar } from '../StatusBar';
import { useAppStore } from '../../store';
import type { Branch, FileChange, RepoSnapshot, StatusSnapshot } from '../../lib/types';

const REPO = 'D:/tmp/fake-repo';

function branch(overrides: Partial<Branch> = {}): Branch {
  return {
    name: 'main',
    isRemote: false,
    commitHash: '9b43b16aa',
    upstream: 'origin/main',
    ahead: 2,
    behind: 1,
    isCurrent: true,
    ...overrides,
  };
}

function repoOf(overrides: Partial<RepoSnapshot> = {}): RepoSnapshot {
  return {
    path: REPO,
    name: 'fake-repo',
    gitVersion: 'git version test',
    currentBranch: 'main',
    detached: false,
    headHash: '9b43b16',
    ahead: 2,
    behind: 1,
    hasRemote: true,
    remotes: ['origin'],
    remoteUrls: {},
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: true,
    changeCount: 0,
    ...overrides,
  };
}

function file(path: string, staged: boolean): FileChange {
  return { path, origPath: null, status: 'M', add: 1, del: 0, binary: false, staged };
}

function statusOf(staged: number, unstaged: number): StatusSnapshot {
  const changes: FileChange[] = [];
  for (let i = 0; i < staged; i += 1) {
    changes.push(file(`staged-${i}.ts`, true));
  }
  for (let i = 0; i < unstaged; i += 1) {
    changes.push(file(`unstaged-${i}.ts`, false));
  }
  return { changes, stagedCount: staged, unstagedCount: unstaged, branch: null, countsPending: false };
}

/** 状态栏里所有 `.sb-item` 的文案（空白归一）。 */
function items(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.statusbar .sb-item')).map((el) =>
    (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
  );
}

beforeEach(() => {
  installMockGit({});
  useAppStore.setState({
    openTabs: [REPO],
    activeTab: REPO,
    repo: repoOf(),
    branches: { local: [branch()], remote: [], tags: [] },
    log: [
      {
        hash: '9b43b16aa',
        shortHash: '9b43b16',
        msg: 'c1',
        author: 't',
        authorEmail: 't@e.com',
        ts: '2026-01-01T00:00:00+08:00',
        parents: [],
        isMerge: false,
        unpushed: false,
      },
    ],
    commitTotal: 145,
    status: statusOf(0, 0),
    bgSync: null,
    opState: null,
    remoteRewrite: null,
    pushCtx: null,
    pushCtxPath: '',
    view: 'changes',
  });
});

describe('StatusBar · 方案 A 紧凑文本分段', () => {
  it('干净工作区：仍显示「已暂存 0 · 未暂存 0」（.ok），不再显示「工作区干净」', () => {
    const { container } = render(<StatusBar />);
    const list = items(container);

    expect(list.some((text) => text === '已暂存 0 · 未暂存 0')).toBe(true);
    // 不是被替换成结论
    expect(container.textContent).not.toContain('工作区干净');

    const counts = Array.from(container.querySelectorAll<HTMLElement>('.statusbar .sb-item')).find(
      (el) => (el.textContent ?? '').includes('已暂存'),
    );
    expect(counts?.classList.contains('ok')).toBe(true);
  });

  it('有改动：计数整段走 .warn，且显示两条竖线把三栏分开', () => {
    useAppStore.setState({ status: statusOf(1, 3) });
    const { container } = render(<StatusBar />);
    const list = items(container);

    expect(list.some((text) => text === '已暂存 1 · 未暂存 3')).toBe(true);
    const counts = Array.from(container.querySelectorAll<HTMLElement>('.statusbar .sb-item')).find(
      (el) => (el.textContent ?? '').includes('已暂存'),
    );
    expect(counts?.classList.contains('warn')).toBe(true);
    expect(container.querySelectorAll('.statusbar .sb-div').length).toBe(2);
  });

  it('有上游：显示「未推送 2 · 共 145 个提交」', () => {
    const { container } = render(<StatusBar />);
    expect(items(container)).toContain('未推送 2 · 共 145 个提交');
  });

  it('无上游分支：显示「未关联上游 · 共 145 个提交」，不写「未推送 0」', () => {
    useAppStore.setState({
      branches: { local: [branch({ upstream: null, ahead: 0, behind: 0 })], remote: [], tags: [] },
    });
    const { container } = render(<StatusBar />);
    const list = items(container);

    expect(list).toContain('未关联上游 · 共 145 个提交');
    expect(container.textContent).not.toContain('未推送');
  });

  it('游离 HEAD：按无上游处理（显示未关联上游）', () => {
    useAppStore.setState({
      repo: repoOf({ detached: true }),
      branches: { local: [], remote: [], tags: [] },
    });
    const { container } = render(<StatusBar />);
    expect(items(container)).toContain('未关联上游 · 共 145 个提交');
  });

  it('总数还没取回来 → 显示 `—`，不谎报 0', () => {
    useAppStore.setState({ commitTotal: null });
    const { container } = render(<StatusBar />);
    expect(items(container)).toContain('未推送 2 · 共 — 个提交');
  });

  it('右侧不再有「N 个提交」（真总数只在左侧出现一次）', () => {
    const { container } = render(<StatusBar />);
    const right = container.querySelector('.statusbar .right');
    expect(right?.textContent ?? '').not.toContain('个提交');
    const all = (container.textContent ?? '').match(/个提交/g) ?? [];
    expect(all).toHaveLength(1);
  });
});
