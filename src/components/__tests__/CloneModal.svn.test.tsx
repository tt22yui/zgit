// @vitest-environment jsdom
/**
 * 克隆弹窗的 SVN 分支（v0.4.13）。
 *
 * 契约：**类型决定命令** —— `svn://` / `svn+ssh://` 自动判为 SVN；`http(s)` 两边都长一样，
 * 用户在「类型」里选了 SVN 就按 `svn checkout` 走（命令名必须是 `clone_svn`，
 * 不能拿 `clone_repo` 去撞一个工作副本地址）。按钮文案同步换成「开始检出」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { CloneModal } from '../CloneModal';
import { cloneDefaults } from '../../lib/prefs';
import type { RepoSnapshot, WcInfo } from '../../lib/types';
import { useAppStore } from '../../store';
import { invoke } from '@tauri-apps/api/core';

const invokeMock = vi.mocked(invoke);

const WC: WcInfo = {
  path: 'D:/tmp/parent/trunk',
  wcRoot: 'D:/tmp/parent/trunk',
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
  path: 'D:/tmp/parent/trunk',
  name: 'trunk',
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

const calls: { cmd: string; args: unknown }[] = [];

function reset(): void {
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
    overlay: { kind: 'clone' },
    busy: null,
    toasts: [],
    recentRepos: [],
  });
}

beforeEach(() => {
  reset();
  calls.length = 0;
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case 'clone_svn':
        return SNAPSHOT;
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
      default:
        return null;
    }
  });
});

describe('CloneModal · SVN 地址', () => {
  it('svn:// 自动识别：按钮变「开始检出」，走 clone_svn', async () => {
    render(<CloneModal />);
    await userEvent.type(
      document.getElementById('cloneUrl') as HTMLElement,
      'svn://example.com/repo/trunk',
    );
    await userEvent.type(document.getElementById('cloneDir') as HTMLElement, 'D:/tmp/parent');

    const submit = screen.getByRole('button', { name: '开始检出' });
    await userEvent.click(submit);

    await waitFor(() => {
      expect(calls.some((call) => call.cmd === 'clone_svn')).toBe(true);
    });
    const call = calls.find((entry) => entry.cmd === 'clone_svn');
    expect(call?.args).toMatchObject({
      url: 'svn://example.com/repo/trunk',
      parentDir: 'D:/tmp/parent',
      mergeNonEmpty: false,
    });
    expect(calls.some((entry) => entry.cmd === 'clone_repo')).toBe(false);
  });

  it('https 地址手动选 SVN → 同样走 clone_svn', async () => {
    render(<CloneModal />);
    await userEvent.click(screen.getByRole('button', { name: 'SVN' }));
    await userEvent.type(
      document.getElementById('cloneUrl') as HTMLElement,
      'https://svn.example.com/repo/trunk',
    );
    await userEvent.type(document.getElementById('cloneDir') as HTMLElement, 'D:/tmp/parent');

    await userEvent.click(screen.getByRole('button', { name: '开始检出' }));

    await waitFor(() => {
      expect(calls.some((call) => call.cmd === 'clone_svn')).toBe(true);
    });
    expect(calls.some((entry) => entry.cmd === 'clone_repo')).toBe(false);
  });

  it('SVN 类型下 ftp 地址被拦在本地，不发 IPC', async () => {
    render(<CloneModal />);
    await userEvent.click(screen.getByRole('button', { name: 'SVN' }));
    await userEvent.type(document.getElementById('cloneUrl') as HTMLElement, 'ftp://x/y');
    await userEvent.click(screen.getByRole('button', { name: '开始检出' }));

    expect(
      screen.getByText('SVN 地址要以 svn:// 、svn+ssh:// 、http:// 或 https:// 开头'),
    ).toBeInTheDocument();
    expect(calls.length).toBe(0);
  });
});
