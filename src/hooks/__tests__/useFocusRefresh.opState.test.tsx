// @vitest-environment jsdom
/**
 * `useFocusRefresh` 的**中间态兜底**：窗口重新获得焦点、真的刷新了一次之后，
 * 再探一次 `get_op_state`。
 *
 * 为什么需要它（不是"顺手多加一条 IPC"）：`applyRepo` 的探测已经条件化成
 * 「工作区脏 / 已知停在中间态」，而存在**工作区干净却仍在中间态**的现场 ——
 * 合并冲突后在终端 `git checkout --ours -- a.txt && git add a.txt`：
 * `git status --porcelain` 为空，`.git/MERGE_HEAD` 还在。这次合并若不是在应用里发起的
 * （`opState` 仍是 idle），那两个条件一个都不成立，界面永远不会提示「完成合并」。
 * 焦点回归正是「外部世界可能刚动过仓库」的那个信号。
 *
 * 两条断言互为反面，缺一不可：
 * 1. 真刷了一次 → 探了，且视图被正确接管（`view === 'conflict'`）；
 * 2. 失焦事件（`focused=false`）/ 没刷新 → **不探**（否则等于每次 focus 都无脑探，
 *    把条件化省下来的开销原样还回去）。
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MIN_INTERVAL_MS = 800;
const DEBOUNCE_MS = 300;
const REPO_PATH = 'D:/repo/my/zgit';

/** 原生焦点监听的注册点（与真实 hook 的依赖同形）。 */
const winMock = vi.hoisted(() => ({
  onFocusChanged: vi.fn(
    async (_handler: (event: { payload: boolean }) => void): Promise<() => void> => () => undefined,
  ),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => winMock,
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { useFocusRefresh } from '../useFocusRefresh';
import { installMockGit, mergingOpState, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import type { RepoSnapshot } from '../../lib/types';

type NativeFocusHandler = (event: { payload: boolean }) => void;

/**
 * 一份**工作区干净**的快照 —— 这正是本用例的关键：任何「靠 worktreeClean 判断」的
 * 探测都发现不了这种中间态。
 */
const repoSnapshot: RepoSnapshot = {
  path: REPO_PATH,
  name: 'zgit',
  gitVersion: '2.45.0.windows.1',
  currentBranch: 'main',
  detached: false,
  headHash: 'abc1234',
  ahead: 0,
  behind: 0,
  hasRemote: true,
  remotes: ['origin'],
  remoteUrls: { origin: 'git@example.com:some/repo.git' },
  lastFetchAt: null,
  userConfigured: true,
  worktreeClean: true,
  changeCount: 0,
};

let nativeHandlers: NativeFocusHandler[] = [];
let mock: MockGit;

/** 只摆本 hook 读到的字段 + 一份**不真的刷新**的 `refreshActiveTab`。 */
function setupStore(): ReturnType<typeof vi.fn> {
  const refreshSpy = vi.fn(async () => undefined);
  useAppStore.setState({
    repo: repoSnapshot,
    busy: null,
    activeTab: REPO_PATH,
    refreshActiveTab: refreshSpy,
    // 起点：应用自己不知道停在中间态（合并是在终端里发起的）
    opState: null,
    view: 'changes',
    toasts: [],
  });
  return refreshSpy;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

async function passThrottle(): Promise<void> {
  await advance(MIN_INTERVAL_MS + 100);
}

async function fireNativeFocus(focused: boolean): Promise<void> {
  const handler = nativeHandlers[0];
  if (handler === undefined) {
    throw new Error('原生焦点监听还没订阅上（先 await flushMicrotasks()）');
  }
  await act(async () => {
    handler({ payload: focused });
  });
}

async function mountHook(): Promise<ReturnType<typeof renderHook>> {
  const view = renderHook(() => useFocusRefresh());
  await flushMicrotasks();
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  nativeHandlers = [];
  winMock.onFocusChanged.mockImplementation(async (handler: NativeFocusHandler) => {
    nativeHandlers.push(handler);
    return () => undefined;
  });
  vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  // 后端说「仓库停在合并中间」，而且一个冲突文件都没解决
  mock = installMockGit({ opState: mergingOpState(['a.txt']) });
  setupStore();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useFocusRefresh · 中间态兜底', () => {
  it('真刷了一次之后探中间态：工作区干净也会切进冲突视图', async () => {
    const refreshSpy = setupStore();
    await mountHook();

    await passThrottle();
    await fireNativeFocus(true);
    await advance(DEBOUNCE_MS);
    await flushMicrotasks();

    // 前置：这一轮确实刷新了（否则下面测的是另一条路径）
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    // 真的探了 —— `get_op_state` 走的是 gitMock 的实现，计数可信
    expect(mock.count('get_op_state')).toBeGreaterThan(0);

    const state = useAppStore.getState();
    expect(state.opState?.kind).toBe('merging');
    // 关键：工作区是干净的，靠 `applyRepo` 的 worktreeClean 条件永远发现不了这一态
    expect(state.repo?.worktreeClean).toBe(true);
    expect(state.view).toBe('conflict');
  });

  it('失焦事件（focused=false）不刷新，也就不探', async () => {
    const refreshSpy = setupStore();
    await mountHook();

    await passThrottle();
    await fireNativeFocus(false);
    await advance(DEBOUNCE_MS * 3);
    await flushMicrotasks();

    expect(refreshSpy).not.toHaveBeenCalled();
    expect(mock.count('get_op_state')).toBe(0);
    expect(useAppStore.getState().view).toBe('changes');
  });
});
