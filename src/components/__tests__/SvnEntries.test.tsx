// @vitest-environment jsdom
/**
 * SVN 模式下**入口与详情的收窄**（v0.4.13）。
 *
 * 判据只有一条：**工作副本上不许出现 git 独占的入口 / 说辞**。
 *
 * 1. 变更列表右键：贮藏 / 忽略 / 放弃三条背后都是 git 命令（`stash_push_paths` /
 *    `ignore_paths` / `restore`），svn 下整颗不渲染；「暂存」是客户端影子清单，保留。
 * 2. 历史行右键：11 项（建分支 / 回滚 / 重置 / 检出 / 拣选 / 合并 / 变基…）全不弹。
 * 3. 提交详情：「分支」「状态（无上游）」「父提交（初始提交）」三行对 svn 恒为假话，
 *    整行不渲染；「提交」标签改成「版本」（显示的是 `rN`）。
 * 4. 已暂存文件的预览：工作副本没有 index，不能去读 `git cat-file :path`，
 *    一律读磁盘那一份（`staged: false`）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ChangeContextMenu } from '../ChangeContextMenu';
import { DetailFileContextMenu } from '../DetailFileContextMenu';
import { DetailPanel } from '../DetailPanel';
import { FilePreview } from '../FilePreview';
import { HistoryList } from '../HistoryList';
import { TooltipLayer } from '../Tooltip';
import { change, installMockGit, invokeMock } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import type { Branch, Commit, WcInfo } from '../../lib/types';
import { useAppStore } from '../../store';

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

const TRUNK: Branch = {
  name: 'trunk',
  isRemote: false,
  commitHash: 'r7',
  upstream: null,
  ahead: 0,
  behind: 0,
  isCurrent: true,
};

const REV: Commit = {
  hash: 'r7',
  shortHash: 'r7',
  msg: '修正首页文案',
  author: 'janedoe',
  authorEmail: '',
  ts: '2026-11-30T01:00:00Z',
  parents: [],
  isMerge: false,
  unpushed: false,
  orphaned: false,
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
    menu: null,
    overlay: null,
    sel: [],
    anchor: null,
    commit: null,
    stash: null,
    commitDetail: null,
    chgCollapsed: { unstaged: [], staged: [] },
  });
}

/** 打开夹具仓库，再把 store 掰成工作副本形状（不走 IPC 分叉）。 */
async function openSvnRepo(): Promise<void> {
  installMockGit({ files: [change('a.txt', false)] });
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
  const repo = useAppStore.getState().repo;
  if (repo === null) {
    throw new Error('仓库还没打开');
  }
  act(() => {
    useAppStore.setState({
      repo: { ...repo, vcs: 'svn', wc: WC, hasRemote: false, currentBranch: 'trunk' },
      branches: { local: [TRUNK], remote: [], tags: [] },
    });
  });
}

beforeEach(() => {
  resetStore();
  invokeMock.mockReset();
});

describe('SVN 模式 · 变更列表右键只留「看 / 复制 / 暂存」', () => {
  it('svn：没有贮藏 / 忽略 / 放弃，暂存照旧在', async () => {
    await openSvnRepo();
    render(<ChangeContextMenu x={10} y={20} path="a.txt" onClose={() => undefined} />);

    expect(screen.queryByText(/贮藏/)).toBeNull();
    expect(screen.queryByText('忽略')).toBeNull();
    expect(screen.queryByText(/放弃/)).toBeNull();
    expect(screen.getByText('添加 1 个选中文件至「待提交」')).toBeInTheDocument();
  });
});

describe('SVN 模式 · 历史行右键不弹 git 菜单', () => {
  it('svn：右键后没有菜单（也没有「创建分支」那一套）', async () => {
    await openSvnRepo();
    const { container } = render(<HistoryList />);

    const row = container.querySelector<HTMLElement>('.hist-row');
    expect(row).not.toBeNull();
    act(() => {
      fireEvent.contextMenu(row as HTMLElement);
    });

    expect(document.querySelector('.menu-ctx')).toBeNull();
    expect(screen.queryByText('创建分支…')).toBeNull();
    expect(useAppStore.getState().menu).toBeNull();
  });
});

describe('SVN 模式 · 提交详情不出现 git 说辞', () => {
  it('没有「分支」「无上游」「（初始提交）」；标签是「版本」', async () => {
    await openSvnRepo();
    act(() => {
      useAppStore.setState({
        view: 'history',
        log: [REV],
        commit: 'r7',
        commitDetail: { commit: REV, files: [], body: '' },
      });
    });
    render(
      <>
        <DetailPanel />
        <TooltipLayer />
      </>,
    );

    expect(screen.queryByText('无上游')).toBeNull();
    expect(screen.queryByText('（初始提交）')).toBeNull();
    expect(screen.queryByText('分支')).toBeNull();
    expect(screen.getByText('版本')).toBeInTheDocument();
    expect(screen.getByText('r7')).toBeInTheDocument();
  });
});

describe('SVN 模式 · 已暂存文件读磁盘内容', () => {
  it('staged=true 时不走 git index（IPC 收到 staged:false）', async () => {
    await openSvnRepo();
    render(<FilePreview path="a.txt" staged onOpenDiff={() => undefined} />);

    const call = invokeMock.mock.calls.find((entry) => entry[0] === 'read_file_preview');
    expect(call?.[1]).toMatchObject({ filePath: 'a.txt', staged: false });
  });
});

describe('SVN 模式 · 详情文件菜单不收「查看历史」', () => {
  it('svn：没有「查看历史」，「打开目录 / 打开文件」照旧', async () => {
    await openSvnRepo();
    render(<DetailFileContextMenu x={10} y={20} path="a.txt" onClose={() => undefined} />);

    expect(screen.queryByText('查看历史')).toBeNull();
    expect(screen.getByText('打开目录')).toBeInTheDocument();
    expect(screen.getByText('打开文件')).toBeInTheDocument();
  });
});
