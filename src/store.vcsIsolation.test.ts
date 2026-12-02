/**
 * **VCS 隔离契约**：svn 仓库只走 svn 命令，一条 git 命令都不许打到后端。
 *
 * ## 为什么要有这个文件
 *
 * 「svn 仓库走 svn 代码、git 仓库走 git 代码」这句话，散在 store 的十几个动作里
 * 各写一遍 `if (repo.vcs === 'svn') return <svn 动作>()`。写的时候都对，**漏一个**就
 * 变成：svn 标签页在后台悄悄起一个 git 子进程，git 回一句「不是 Git 仓库」，
 * 被 catch 吞掉只写进日志 —— 界面上一切正常，只有 CPU 和日志知道出事了。
 *
 * 所以判据不写成「每个动作都有了 isSvn 分支」，而写成**行为**：
 * 走完 svn 的主流程（打开 → 刷新 → 历史 → 选中 → 比对 → 暂存 → 提交 → 更新 → 切标签），
 * 记录所有 IPC 命令名，断言它们**全部落在 SVN 白名单内**。
 *
 * 回退即变红：把 `loadPushCtx` 的 svn 守卫删掉，`push_context` 会出现在记录里，本文件失败。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import type { FileChange, RepoSnapshot, SvnLogPage, SvnStatusSnapshot, WcInfo } from './lib/types';
import { useAppStore } from './store';

const invokeMock = vi.mocked(invoke);

/**
 * svn 模式**允许**出现的全部命令。
 *
 * 加新命令必须先想一遍「它是不是 git 语义」，再往这里加 —— 这份清单本身就是
 * 「svn 只做更新、提交、看历史」的可执行版本。
 */
const SVN_CMDS = new Set([
  'probe_vcs',
  'open_svn_wc',
  'get_svn_status',
  'get_svn_log',
  'get_svn_revision',
  'svn_diff',
  'svn_update',
  'svn_commit',
]);

/** 记录到的调用（命令名 + 入参）。 */
const calls: { cmd: string; args: unknown }[] = [];

/**
 * **与版本库无关**的命令：偏好、最近仓库、窗口、数据目录这类。
 *
 * 它们不碰仓库内容，svn / git 两边都会调，所以既不算「git 泄漏」也不算 svn 能力。
 * `list_recent_repos` 就是打开仓库后刷新「最近打开」那一格。
 */
const NEUTRAL_CMDS = new Set(['list_recent_repos']);

const WC: WcInfo = {
  path: 'D:/wc',
  wcRoot: 'D:/wc',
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

const SNAPSHOT: RepoSnapshot = {
  path: 'D:/wc',
  name: 'wc',
  gitVersion: '1.14.5',
  currentBranch: 'trunk',
  detached: false,
  headHash: 'r7',
  ahead: null,
  behind: null,
  hasRemote: false,
  remotes: [],
  remoteUrls: {},
  lastFetchAt: null,
  userConfigured: true,
  worktreeClean: true,
  changeCount: 0,
  vcs: 'svn',
  wc: WC,
};

const STATUS: SvnStatusSnapshot = {
  changes: [],
  wcVersion: '7',
  serverRevision: null,
  pendingCount: 0,
  unversionedCount: 0,
  externalsBlocked: false,
};

const LOG: SvnLogPage = { revisions: [], totalLoaded: 0, hasMore: false, oldestLoaded: 0 };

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
    toasts: [],
    repoError: null,
    onboard: null,
    lastPickPath: null,
    svnStage: [],
    pushCtx: null,
    pushCtxPath: '',
    opState: null,
    view: 'history',
    q: '',
    msg: '',
    filter: null,
    env: 'ready',
    busy: null,
    committing: false,
    diffFloat: null,
  });
}

beforeEach(() => {
  resetStore();
  calls.length = 0;
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case 'probe_vcs':
        return {
          vcs: 'svn',
          gitRoot: '',
          svnRoot: 'D:/wc',
          alsoGit: false,
          alsoSvn: false,
          needsUpgrade: false,
        };
      case 'open_svn_wc':
        return SNAPSHOT;
      case 'get_svn_status':
        return STATUS;
      case 'get_svn_log':
        return LOG;
      case 'get_svn_revision':
        return { revision: { revision: 7, author: 'a', ts: '2026-11-30T01:00:00Z', msg: 'm', files: [] }, body: '' };
      case 'svn_diff':
        return { windowOpened: false, label: 'diff', tabId: 'tab-1', payload: null };
      case 'svn_update':
        return {
          fromRevision: '7',
          toRevision: 7,
          upToDate: true,
          updated: 0,
          added: 0,
          deleted: 0,
          conflicted: 0,
          conflicts: [],
          touched: [],
          currentFile: '',
          done: 0,
        };
      case 'svn_commit':
        return { revision: 8, filesCommitted: 0, conflicts: [] };
      default:
        // 非 svn 命令：记下来让断言去挑，不在这里炸（炸了看不到全貌）
        return null;
    }
  });
});

/** 打开一个 svn 工作副本（走 store 的真实分派，不走 IPC 分叉）。 */
async function openWc(): Promise<void> {
  await useAppStore.getState().openRepo('D:/wc');
}

/**
 * 记录里出现的**非 svn** 命令。
 *
 * 报错信息里带上命令名与入参，读日志的人一眼能定位是哪条动作漏了守卫。
 */
function gitCmds(): string[] {
  return calls
    .filter((call) => !SVN_CMDS.has(call.cmd) && !NEUTRAL_CMDS.has(call.cmd))
    .map((call) => `${call.cmd} ${JSON.stringify(call.args)}`);
}

const CHANGE: FileChange = {
  path: 'a.txt',
  origPath: null,
  status: 'M',
  add: null,
  del: null,
  binary: false,
  staged: false,
};

describe('VCS 隔离 · svn 模式下不出现任何 git 命令', () => {
  it('打开工作副本（含 activate 里的推送上下文 / 中间态探测）', async () => {
    await openWc();

    expect(useAppStore.getState().repo?.vcs).toBe('svn');
    expect(gitCmds()).toEqual([]);
  });

  it('刷新状态 + 历史 + 翻页 + 选中提交 + 单文件比对', async () => {
    await openWc();
    calls.length = 0;

    const store = useAppStore.getState();
    await store.refreshStatus(true);
    await store.reloadLog();
    await store.loadMore();
    await store.selectCommit('r7');
    await store.openFileDiff({
      path: 'a.txt',
      status: 'M',
      source: 'worktreeUnstaged',
      object: null,
      contextLabel: '工作区',
    });

    expect(gitCmds()).toEqual([]);
  });

  it('刷新整页（F5 / 定时 probe 走的是同一条 refreshActiveTab）', async () => {
    await openWc();
    calls.length = 0;

    await useAppStore.getState().refreshActiveTab();

    expect(gitCmds()).toEqual([]);
    // 至少要真的刷了点什么，否则这条用例可能因为「什么都没发生」而假绿
    expect(calls.some((call) => call.cmd === 'get_svn_status')).toBe(true);
  });

  it('暂存 → 提交 → 更新（svn 的三个写入口）', async () => {
    await openWc();
    calls.length = 0;

    const store = useAppStore.getState();
    store.stageFile(CHANGE);
    await store.commitChanges({});
    await store.syncPull();

    expect(gitCmds()).toEqual([]);
  });

  it('切标签 / 切回来不重新打开（也不打 git 命令）', async () => {
    await openWc();
    calls.length = 0;

    const store = useAppStore.getState();
    await store.switchTab('D:/wc');

    expect(gitCmds()).toEqual([]);
  });
});
