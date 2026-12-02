/**
 * 会话恢复：**svn 标签不该在重启后消失**（v0.4.11 的真 bug）。
 *
 * 现场：`loadLazyTab` 里写的是 `ipc.openRepo(key)` —— 只认 git。恢复会话时每个 svn
 * 标签都会以「不是 Git 仓库」失败，`loadLazyTab` 的失败分支顺手 `dropTab(key)` 把它
 * 从 `openTabs` 里删掉：用户看到的就是「顶部标签还在，重启就没了」，而且完全没有提示
 * 说「这个工作副本打不开了」。
 *
 * 修法：懒加载和 `openRepo` 走同一条分派（先 `probe_vcs`，工作副本走 `open_svn_wc`）。
 * 本文件钉两件事：
 * 1. svn 路径下**一次 `open_repo` 都不许发**；
 * 2. 标签必须还在（`openTabs` 不被删）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import type { RepoSnapshot, WcInfo } from './lib/types';
import { useAppStore } from './store';

const invokeMock = vi.mocked(invoke);
const calls: string[] = [];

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

beforeEach(() => {
  calls.length = 0;
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string) => {
    calls.push(cmd);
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
        return {
          changes: [],
          wcVersion: '7',
          serverRevision: null,
          pendingCount: 0,
          unversionedCount: 0,
          externalsBlocked: false,
        };
      case 'get_svn_log':
        return { revisions: [], totalLoaded: 0, hasMore: false, oldestLoaded: 0 };
      case 'list_recent_repos':
        return [];
      case 'open_repo':
        // 真出事时这条会被记下来，断言会指名道姓
        return null;
      default:
        return null;
    }
  });

  useAppStore.setState({
    sessionRestored: true,
    openTabs: ['D:/wc'],
    activeTab: null,
    // 跨重启恢复出来的标签只有占位 meta（`loaded: false`）
    tabMeta: {
      'D:/wc': {
        name: 'wc',
        dirty: false,
        changeCount: 0,
        loaded: false,
        loading: false,
        alias: null,
        group: null,
        pin: null,
      },
    },
    perRepo: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    toasts: [],
    repoError: null,
    svnStage: [],
    svnUpdatedAt: {},
    env: 'ready',
    busy: null,
  });
});

describe('会话恢复 · svn 标签', () => {
  it('懒加载走 open_svn_wc，不打 open_repo，标签也不会被删', async () => {
    const error = await useAppStore.getState().openLazyTab('D:/wc');

    expect(error).toBeNull();
    expect(calls).toContain('open_svn_wc');
    expect(calls).not.toContain('open_repo');
    // 标签还在（原来这里会因为它「打不开」被 dropTab 掉）
    expect(useAppStore.getState().openTabs).toContain('D:/wc');
    expect(useAppStore.getState().repo?.vcs).toBe('svn');
  });
});
