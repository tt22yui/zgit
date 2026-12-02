// @vitest-environment jsdom
/**
 * SVN 模式的四处界面收窄（v0.4.11）——**只影响 svn，Git 模式逐字不变**。
 *
 * 1. 历史列表不画泳道：svn 的提交没有 parents（`computeGraph` 出来只有 lane 0 一条竖线），
 *    画出来零信息量。收窄方式是把列宽压到 0 + 不渲染 SVG，**格子仍在**（五列栅格不动）。
 * 2. 提交框不渲染「提交后立即推送」：svn 没有 push。
 * 3. 历史头不渲染分支筛选：svn 只显示工作副本挂着的那个目录，没有别的分支可筛。
 * 4. 顶部标签给 svn 打一枚 `SVN` 章：标签条里 git 与 svn 混排，看目录名分不出。
 *
 * 每条都带一半「Git 侧照旧」的断言：这类改动的风险从来不是 svn 少了什么，
 * 而是顺手把 git 也改没了。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { CommitBox } from '../CommitBox';
import { HistoryList } from '../HistoryList';
import { PanelHead } from '../PanelHead';
import { RepoTabs } from '../RepoTabs';
import { change, installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { WcInfo } from '../../lib/types';

const WC: WcInfo = {
  path: 'D:/tmp/fake-repo',
  wcRoot: 'D:/tmp/fake-repo',
  url: 'https://svn.example.com/repo/trunk',
  relativeUrl: '^/trunk',
  repoRoot: 'https://svn.example.com/repo',
  repoUuid: '00000000-0000-0000-0000-000000000000',
  revision: 7,
  lastChangedRev: 7,
  lastChangedAuthor: 'janedoe',
  lastChangedAt: '2026-11-30T01:00:00Z',
  versionRaw: '7',
  mixed: false,
  hasLocalMods: false,
  svnVersion: '1.14.5',
  branchDir: 'trunk',
  externalsDirs: [],
};

function resetStore(): void {
  const prefs = cloneDefaults();
  useAppStore.setState({
    prefs,
    cols: { ...prefs.cols },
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
    filter: null,
    q: '',
    msg: '',
    toasts: [],
    env: 'ready',
    busy: null,
    committing: false,
    pushAfter: true,
  });
}

/** 打开夹具仓库；`svn` 时把 store 掰成工作副本形状（不走 IPC 分叉）。 */
async function openRepo(vcs: 'git' | 'svn'): Promise<void> {
  installMockGit({ files: [change('a.txt', false)] });
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
  if (vcs === 'git') {
    return;
  }
  const repo = useAppStore.getState().repo;
  if (repo === null) {
    throw new Error('仓库还没打开');
  }
  act(() => {
    useAppStore.setState({ repo: { ...repo, vcs: 'svn', wc: WC, hasRemote: false } });
  });
}

beforeEach(() => {
  resetStore();
});

describe('SVN 模式 · 历史列表不画泳道', () => {
  it('svn：泳道列宽 0、SVG 不渲染、拖拽把手也不渲染（五格结构不变）', async () => {
    await openRepo('svn');
    const { container } = render(<HistoryList />);

    const head = container.querySelector<HTMLElement>('.hist-head');
    expect(head).not.toBeNull();
    // 格子还在（少一格会让后面的列整体左移），但宽度压到 0
    expect(head?.querySelectorAll(':scope > div')).toHaveLength(5);
    expect(head?.querySelector('.h-graph .col-res')).toBeNull();
    expect(container.querySelector('.hist-row .g svg')).toBeNull();
    // 内联变量压过偏好里的列宽（用户之前拖过泳道也不能把它撑开）
    const scroll = container.querySelector<HTMLElement>('.hist-scroll');
    expect(scroll?.parentElement?.style.getPropertyValue('--graph-w').trim()).toBe('0px');
  });

  it('git：泳道照旧（SVG + 拖拽把手都在）', async () => {
    await openRepo('git');
    const { container } = render(<HistoryList />);

    expect(container.querySelector('.hist-head .h-graph .col-res')).not.toBeNull();
    expect(container.querySelector('.hist-row .g svg')).not.toBeNull();
  });
});

describe('SVN 模式 · 提交框去掉「提交后立即推送」', () => {
  it('svn：整颗开关不渲染', async () => {
    await openRepo('svn');
    const { container } = render(<CommitBox />);

    expect(container.querySelector('.commit-actions [role="switch"]')).toBeNull();
  });

  it('git：开关照旧在', async () => {
    await openRepo('git');
    const { container } = render(<CommitBox />);

    expect(container.querySelector('.commit-actions [role="switch"]')).not.toBeNull();
  });
});

describe('SVN 模式 · 历史头去掉分支筛选', () => {
  it('svn：不渲染 branchFilter', async () => {
    await openRepo('svn');
    const { container } = render(<PanelHead />);

    expect(container.querySelector('#branchFilter')).toBeNull();
  });

  it('git：分支筛选照旧在', async () => {
    await openRepo('git');
    const { container } = render(<PanelHead />);

    expect(container.querySelector('#branchFilter')).not.toBeNull();
  });
});

describe('SVN 模式 · 顶部标签区分', () => {
  it('svn 标签带一枚 S 章，并挂 data-vcs 供样式/断言定位', async () => {
    await openRepo('svn');
    const { container } = render(<RepoTabs />);

    const tab = container.querySelector<HTMLElement>('.rt.is-on');
    expect(tab?.dataset.vcs).toBe('svn');
    // 一个字母（v0.4.11）：三个字母在小标签上抢名字的宽度
    expect(tab?.querySelector('.rt-vcs')?.textContent).toBe('S');
  });

  it('git 标签没有这枚章（不是所有标签都加）', async () => {
    await openRepo('git');
    const { container } = render(<RepoTabs />);

    const tab = container.querySelector<HTMLElement>('.rt.is-on');
    expect(tab?.dataset.vcs).toBeUndefined();
    expect(tab?.querySelector('.rt-vcs')).toBeNull();
  });
});
