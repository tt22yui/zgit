/**
 * svn 的比对**真的开独立窗口**（v0.4.12）。
 *
 * 之前 `svn_diff` 恒返回 `windowOpened: false`，用户只能在主窗口里看一层浮层，
 * 而窗口里那两颗「忽略空白 / 整份文件」开关根本没有实现对象。现在后端走
 * `diff_window::open_resolved`（与 git 同一条路），前端只要**别多此一举**：
 * `windowOpened: true` 时不要再设 `diffFloat`，否则同一个文件会被显示两遍
 * （窗口一份 + 主窗口浮层一份）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import type { DiffPayload, RepoSnapshot, WcInfo } from './lib/types';
import { useAppStore } from './store';

const invokeMock = vi.mocked(invoke);
const calls: { cmd: string; args: unknown }[] = [];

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

function payload(): DiffPayload {
  return {
    label: 'diff',
    tabId: 'tab-1',
    path: 'a.txt',
    status: 'M',
    source: 'worktreeUnstaged',
    contextLabel: '工作区',
    diffText: '@@ -1 +1 @@\n-a\n+b\n',
    binary: false,
    byteSize: 12,
    lineCount: 8,
    truncated: false,
    oldLabel: 'BASE',
    newLabel: '工作副本',
    ignoreWs: false,
    fullContext: true,
    vcs: 'svn',
  };
}

beforeEach(() => {
  calls.length = 0;
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
    calls.push({ cmd, args });
    if (cmd === 'svn_diff') {
      // 默认：窗口开成功
      return { windowOpened: true, label: 'diff', tabId: 'tab-1', payload: payload() };
    }
    return null;
  });

  useAppStore.setState({
    openTabs: ['D:/wc'],
    activeTab: 'D:/wc',
    perRepo: {},
    tabMeta: {},
    repo: SNAPSHOT,
    diffFloat: null,
    toasts: [],
    busy: null,
  });
});

describe('svn 比对 · 独立窗口', () => {
  it('windowOpened: true → 不再设 diffFloat（否则同一文件显示两遍）', async () => {
    await useAppStore.getState().openSvnFileDiff({
      path: 'a.txt',
      status: 'M',
      source: 'worktreeUnstaged',
      object: null,
      contextLabel: '工作区',
    });

    const call = calls.find((item) => item.cmd === 'svn_diff');
    expect(call, '必须真的打 svn_diff').toBeDefined();
    expect(useAppStore.getState().diffFloat).toBeNull();
  });

  it('windowOpened: false（建窗失败）→ 退回应用内浮层', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'svn_diff') {
        return { windowOpened: false, label: 'diff', tabId: 'tab-1', payload: payload() };
      }
      return null;
    });

    await useAppStore.getState().openSvnFileDiff({
      path: 'a.txt',
      status: 'M',
      source: 'worktreeUnstaged',
      object: null,
      contextLabel: '工作区',
    });

    expect(useAppStore.getState().diffFloat?.path).toBe('a.txt');
  });
});
