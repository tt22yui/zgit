// @vitest-environment jsdom
/**
 * `runRefresh('probe')` 的 **`probe` 判空守卫**。
 *
 * 病根不在生产代码，而在测试环境：`scheduleProbe` / `activate` 发出去的刷新会活过用例
 * 本身，用例结束时 `restoreMocks` 已经把 `invoke` 还原成**没有实现**的 `vi.fn()`，
 * 那条还在飞的 `get_status` 于是兑现成 `undefined`。老实现紧接着读 `probe.branch`，
 * 在 promise 链里抛 TypeError —— 那一刻用例早已结束，Vitest 只能报
 * 「Unhandled Rejection（caught after test environment was torn down）」，
 * 整轮 CI 的 exit code 变成 1（`Toolbar.pushContext*` 那几个文件偶发就是这个现象）。
 *
 * 三条断言缺一不可：
 * 1. **不抛**（`refreshTab` 的 promise 正常兑现）—— 守卫本身；
 * 2. **真的探了**（`get_status` 至少一次）—— 否则下面几条是空转的假绿；
 * 3. **不白升 full** —— 这是「必须早退」的判据。若写成
 *    `const oid = probe?.branch?.oid ?? null` 再往下走，读不到 HEAD 就当「没动」，
 *    但 `lastRefreshAt` 超了 TTL 照样会把这一轮升级成 full：白跑 `get_log` +
 *    `refresh_repo`，`applyStatus(mergeCounts(...))` 还会拿到 `undefined`。
 *
 * 实现说明（别踩）：本用例把 `invoke` 的**整个实现**换掉了（只让 `get_status` 坏掉），
 * 因此 `gitMock` 内部那份 `calls` 记账不再增长 —— 数调用一律走 `invokeMock.mock.calls`；
 * 用 `mock.count()` 会恒得 0，断言就成了空转。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit, invokeMock } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';

const A = 'D:/tmp/repo-a';

function reset(): void {
  localStorage.clear();
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
    openTabs: [],
    activeTab: null,
    activeEpoch: 0,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    remoteTags: null,
    remoteTagsAt: 0,
    hasMore: false,
    commitDetail: null,
    stashDetail: null,
    opState: null,
    lastRefreshAt: 0,
    view: 'history',
    commit: null,
    stash: null,
    filter: null,
    q: '',
    msg: '',
    pushAfter: false,
    overlay: null,
    menu: null,
    busy: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    pendingStage: null,
    committing: false,
    logLoading: false,
    statusLoading: false,
    toasts: [],
  });
}

async function open(path: string): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo(path);
  });
}

/**
 * 等「首刷彻底落定」。
 *
 * `openRepo` 不 await 首刷（`activate` 只 `void` 发出去），此刻 `inflightRefresh` 里还
 * 挂着它；而 `refreshTab('probe')` 命中在飞的那一个会**复用、不再探** —— 不先等干净，
 * 本用例会在「什么都没探」的前提下断言 loading 落下来，测的就不是这条守卫了。
 */
async function settle(): Promise<void> {
  await vi.waitFor(() => {
    expect(useAppStore.getState().statusLoading).toBe(false);
    expect(useAppStore.getState().logLoading).toBe(false);
  });
  // 再放一个宏任务：`inflightRefresh` 的清理挂在 `runRefresh` 的 finally 之后
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** `from` 之后某条命令的调用次数（数 `invokeMock`，不是 `gitMock` 的内部记账）。 */
function callsSince(from: number, cmd: string): number {
  return invokeMock.mock.calls.slice(from).filter((call) => String(call[0]) === cmd).length;
}

/**
 * 让 `get_status` 兑现成 `undefined` —— 复现「mock 已被 restore，promise 才落地」。
 *
 * 其它命令仍然转交给 `installMockGit` 装好的实现（这里只需要 status 坏掉）。
 */
function serveUndefinedStatus(): void {
  const base = invokeMock.getMockImplementation() as
    | ((cmd: string, args?: unknown) => unknown)
    | undefined;
  invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'get_status') {
      return undefined;
    }
    return base === undefined ? undefined : base(cmd, args);
  });
}

beforeEach(() => {
  reset();
  vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  installMockGit({ files: [change('src/a.ts', false)] });
});

describe('runRefresh(probe) · status 兑现成 undefined', () => {
  it('不抛异常、两个 loading 都落下来、且不白升一次 full', async () => {
    await open(A);
    await settle();
    serveUndefinedStatus();

    /*
     * 把 `lastRefreshAt` 推到 TTL 之外：这是「白升 full」的触发条件。
     * 若守卫写成「可选链 + 继续往下走」，`needFull` 就会因为超时而为真。
     */
    act(() => {
      useAppStore.setState({
        statusLoading: true,
        logLoading: true,
        lastRefreshAt: Date.now() - 60_000,
      });
    });
    const statusBefore = useAppStore.getState().status;
    const from = invokeMock.mock.calls.length;

    // 断言 1：promise 正常兑现（老实现这里会 reject：
    // `Cannot read properties of undefined (reading 'branch')`）
    await expect(useAppStore.getState().refreshTab(A, 'probe')).resolves.toBeUndefined();

    // 断言 2：这一轮**真的探了**
    expect(callsSince(from, 'get_status')).toBeGreaterThan(0);

    // 断言 3：没有白升 full —— full 路径的两个特征命令一次都没发
    expect(callsSince(from, 'get_log')).toBe(0);
    expect(callsSince(from, 'refresh_repo')).toBe(0);

    // 断言 4：两个 loading 都落下来（否则列表与状态栏永远转圈）
    await vi.waitFor(() => {
      expect(useAppStore.getState().statusLoading).toBe(false);
      expect(useAppStore.getState().logLoading).toBe(false);
    });

    // 断言 5：既有缓存保留（不清屏、不清数据）
    expect(useAppStore.getState().status).toBe(statusBefore);
  });
});
