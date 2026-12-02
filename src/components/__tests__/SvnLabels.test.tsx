// @vitest-environment jsdom
/**
 * SVN 模式下工具栏 / 侧栏的**文案与入口契约**。
 *
 * 判据只有一条：**svn 下不许出现 Git 专属说辞，也不许出现 Git 专属入口**。
 *
 * 1. 「更新」副标题：Git 侧是 `fetchRelative(lastFetchAt)`，svn 没有 fetch，
 *    永远算成「从未获取」；svn 下应为工作副本 BASE —— `r1230`。
 * 2. 「提交」副标题：Git 侧是上游名，svn 无上游时算成「无上游」（旧分支还可能落到
 *    「HEAD（游离）」，因为 `pushCtx === null` 走 legacyUi）；svn 下应为相对 URL
 *    `^/trunk` —— 它回答的是「这批路径提交到哪」。
 * 3. 侧栏「远端」空态卡：文案是「没有远程分支（还没有配置 remote 或从未 fetch）」，
 *    对工作副本是假消息。**有远端**那条分支早就挡了 `isSvn`，**空态**这条漏了，
 *    结果 svn 下反而必现一张假卡。
 * 4. 侧栏「分支 / 标签」：**元素保留、功能不做**。分区标题与当前目录行在，但
 *    「新建分支 / 新建标签」的 `+` 整颗不渲染，分支行不冒充按钮、不弹右键菜单。
 *
 * 回退即变红：把 `isSvn ? svnRevCap : relative` 改回 `relative`、把
 * `!isSvn && q === ''` 改回 `q === ''`、把 `isSvn ? undefined : <button…>` 改回
 * 原样，本文件对应用例失败。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Toolbar } from '../Toolbar';
import { Sidebar } from '../Sidebar';
import { hideTip, TooltipLayer } from '../Tooltip';
import { installMockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import { fetchRelative } from '../../lib/time';
import type { Branch, WcInfo } from '../../lib/types';

const WC: WcInfo = {
  path: 'D:/work/wc',
  wcRoot: 'D:/work/wc',
  url: 'https://svn.example.com/repo/proj-001/main',
  relativeUrl: '^/trunk',
  repoRoot: 'https://svn.example.com/repo',
  repoUuid: '00000000-0000-0000-0000-000000000000',
  revision: 1230,
  lastChangedRev: 1229,
  lastChangedAuthor: 'janedoe',
  lastChangedAt: '2026-11-30T01:00:00Z',
  versionRaw: '1230M',
  mixed: false,
  hasLocalMods: true,
  svnVersion: '1.14.5',
  branchDir: 'trunk',
  externalsDirs: [],
};

const TRUNK: Branch = {
  name: 'trunk',
  isRemote: false,
  commitHash: 'r1230',
  upstream: null,
  ahead: 0,
  behind: 0,
  isCurrent: true,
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
    overlay: null,
    busy: null,
    toasts: [],
    pushCtx: null,
    pushCtxPath: '',
    svnStage: [],
  });
}

/** 先按 Git 打开（复用夹具），再把 store 掰成 svn 的形状 —— 不走 IPC。 */
async function openSvnRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
  const repo = useAppStore.getState().repo;
  if (repo === null) {
    throw new Error('仓库还没打开');
  }
  act(() => {
    useAppStore.setState({
      repo: { ...repo, vcs: 'svn', wc: WC, detached: false, hasRemote: false, currentBranch: 'trunk' },
      branches: { local: [TRUNK], remote: [], tags: [] },
      stashList: [],
    });
  });
}

function capOf(buttonId: string): string {
  const node = document.querySelector<HTMLElement>(`#${buttonId} .tl-cap`);
  if (node === null) {
    throw new Error(`没有 #${buttonId} .tl-cap`);
  }
  return node.textContent ?? '';
}

beforeEach(() => {
  resetStore();
  hideTip();
  installMockGit({});
});

describe('SVN 模式 · 工具栏两颗按钮的第二行', () => {
  /*
   * v0.4.11：原来这里写的是 `r1230`（工作副本 BASE）和 `^/trunk`（相对 URL）——
   * 两个都是内部表示法，用户看不出意义。现在统一成 Git 拉取按钮那套「相对时间」。
   */
  it('「更新」显示相对时间：没更新过就是「尚未更新」，更新过就是「刚刚」', async () => {
    await openSvnRepo();
    const { unmount } = render(
      <>
        <Toolbar />
        <TooltipLayer />
      </>,
    );

    expect(capOf('syncAllBtn')).toBe('尚未更新');
    unmount();

    // 本次会话点过一次更新 → 立刻变成「刚刚」
    act(() => {
      useAppStore.setState({ svnUpdatedAt: { 'D:/tmp/fake-repo': new Date().toISOString() } });
    });
    render(
      <>
        <Toolbar />
        <TooltipLayer />
      </>,
    );
    expect(capOf('syncAllBtn')).toBe('刚刚');
    // 内部表示法一个都不许露出来
    expect(document.body.textContent).not.toContain('r1230');
  });

  it('「提交」显示最新一条历史的相对时间，且不出现「无上游」「HEAD（游离）」', async () => {
    await openSvnRepo();
    render(
      <>
        <Toolbar />
        <TooltipLayer />
      </>,
    );

    const logTs = useAppStore.getState().log[0]?.ts ?? null;
    expect(capOf('pushBtn')).toBe(fetchRelative(logTs));
    expect(document.body.textContent).not.toContain('^/trunk');
    expect(document.body.textContent).not.toContain('无上游');
    expect(document.body.textContent).not.toContain('HEAD（游离）');
  });

  it('左上角的分支控件不渲染（工作副本没有「当前分支」可切）', async () => {
    await openSvnRepo();
    const { container } = render(
      <>
        <Toolbar />
        <TooltipLayer />
      </>,
    );
    expect(container.querySelector('.branch-pick')).toBeNull();
  });
});

describe('SVN 模式 · 侧栏分区', () => {
  it('不渲染「远端」空态卡（那句「没有配置 remote 或从未 fetch」对工作副本是假消息）', async () => {
    await openSvnRepo();
    render(<Sidebar />);

    expect(screen.queryByText(/没有远程分支/)).toBeNull();
    // 「分支」分区照旧（标题在，且带着当前分支）
    expect(screen.getByText('分支')).toBeInTheDocument();
  });

  it('svn 下没有「新建分支 / 新建标签」入口，也不留「点 + …」的空指引', async () => {
    await openSvnRepo();
    render(<Sidebar />);

    /* 分区标题与当前分支行照旧（元素保留），但两颗 `+` 整颗不渲染 —— 不是禁用。
       svn 的分支就是目录，建分支 = `svn copy`，本轮不做。 */
    expect(document.querySelectorAll('.add-btn')).toHaveLength(0);
    expect(screen.getByText('分支')).toBeInTheDocument();
    expect(screen.queryByText(/点 \+/)).toBeNull();
  });

  it('分支行是只读信息：不冒充按钮、不弹右键菜单', async () => {
    await openSvnRepo();
    render(<Sidebar />);

    const row = document.querySelector('.branch-row');
    expect(row).not.toBeNull();
    // svn 下这一行只是「工作副本挂在哪个目录」，点不出任何 git 动作
    expect(row?.getAttribute('role')).toBeNull();
    expect(row?.getAttribute('tabindex')).toBe('-1');

    act(() => {
      fireEvent.contextMenu(row as Element);
    });
    // 右键菜单整块不出现：svn 没有切换 / 合并 / 删除这些动作，菜单里没有可点的项
    expect(screen.queryByText('复制分支名')).toBeNull();
    expect(screen.queryByText('查看历史')).toBeNull();
  });
});
