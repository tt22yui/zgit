// @vitest-environment jsdom
/**
 * v0.9 T05b · 切换性能（probe / full 分级、请求去重、详情缓存、引用保持、滚动记忆）。
 *
 * 这一组用例的核心是**数 IPC 调用**：切回已加载的标签必须只发 1 个 `get_status(fast)`，
 * 不调 `refresh_repo` / `get_log` / `get_refs` / `get_stash_list`；
 * 只有 HEAD 变了 / stale / 超 15s TTL 才升级成 full。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';
import type { InvokeArgs } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit, invokeMock, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { clearScrollMemory, forgetScroll, rememberScroll, takeScroll } from './lib/scrollMemory';
import { mergeCounts, REFRESH_TTL_MS } from './lib/tabs';
import { useAppStore } from './store';
import type { RepoSnapshot, StatusSnapshot } from './lib/types';

let mock: MockGit;

const A = 'D:/tmp/repo-a';
const B = 'D:/tmp/repo-b';

function reset(): void {
  localStorage.clear();
  clearScrollMemory();
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
    env: 'ready',
    git: null,
    dataDir: null,
    recentRepos: [],
    sessionRestored: true,
    openTabs: [],
    activeTab: null,
    activeEpoch: 0,
    perRepo: {},
    tabMeta: {},
    groups: [],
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
    toasts: [],
  });
}

/** 从 `mark` 之后开始数某条命令的调用次数（用来做「这一段里只调了什么」的断言）。 */
function countSince(mark: number, cmd: string): number {
  return mock.calls.slice(mark).filter((call) => call.cmd === cmd).length;
}

function mark(): number {
  return mock.calls.length;
}

/** `mark` 之后 `get_status` 里带 `fast: true` 的次数。 */
function fastStatusSince(markFrom: number): number {
  return mock.calls
    .slice(markFrom)
    .filter((call) => call.cmd === 'get_status' && call.args?.['fast'] === true).length;
}

async function open(path: string): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo(path);
  });
}

/** 切到某标签并等 probe 的 150ms 合并窗口过去（用真实计时器，避免与 IPC 微任务打架）。 */
async function switchAndSettle(path: string): Promise<void> {
  await act(async () => {
    useAppStore.getState().switchTab(path);
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
}

beforeEach(() => {
  reset();
  mock = installMockGit({ files: [change('src/a.ts', false)] });
});

/* ==================== 1~3：probe / full 分级 ==================== */

describe('refreshTab · 缓存命中只走 probe', () => {
  it('切回已加载标签：只调 1 次 get_status(fast)，不调 refresh_repo / get_log / get_refs / get_stash_list', async () => {
    await open(A);
    // 首个标签是 full（无缓存），把它的 lastRefreshAt 留在「刚刚」
    expect(useAppStore.getState().lastRefreshAt).toBeGreaterThan(0);

    const start = mark();
    await act(async () => {
      await useAppStore.getState().refreshTab(A, 'probe');
    });

    // 探针只有 1 次 fast（第三参 true）：后端据此跳过 numstat 与未跟踪逐个 diff
    expect(fastStatusSince(start)).toBe(1);
    // 由于 fixture 里确实有改动（`countsPending`），会额外补 1 次 full status 拿行数 ——
    // 这是 L3 的「后台补一次」，不影响收敛时间，也不碰其它命令
    expect(countSince(start, 'get_status') - fastStatusSince(start)).toBeLessThanOrEqual(1);
    expect(countSince(start, 'refresh_repo')).toBe(0);
    expect(countSince(start, 'get_log')).toBe(0);
    expect(countSince(start, 'get_refs')).toBe(0);
    expect(countSince(start, 'get_stash_list')).toBe(0);
  });

  it('probe 命中后 repo 的分支 / ahead / changeCount 由 status 回填（不跑 refresh_repo）', async () => {
    await open(A);
    const headHash = useAppStore.getState().repo?.headHash ?? '';
    // oid 以缓存的短 hash 开头 → 不算「HEAD 变了」→ 留在 probe 路径
    mock.setStatusBranch({
      oid: `${headHash}${'0'.repeat(40 - headHash.length)}`,
      head: 'feature/x',
      upstream: 'origin/feature/x',
      ahead: 3,
      behind: 1,
    });

    const start = mark();
    await act(async () => {
      await useAppStore.getState().refreshTab(A, 'probe');
    });
    // 只回填、不升级 full
    expect(countSince(start, 'refresh_repo')).toBe(0);

    const state = useAppStore.getState();
    expect(state.repo?.currentBranch).toBe('feature/x');
    expect(state.repo?.ahead).toBe(3);
    expect(state.repo?.behind).toBe(1);
    expect(state.repo?.changeCount).toBe(1);
    expect(state.repo?.worktreeClean).toBe(false);
  });

  it('HEAD 变了 → 升级 full，且 refresh_repo 的第二参是 false（不再重复跑 status）', async () => {
    await open(A);
    // 后端说 HEAD 已经是另一个 oid → headMoved
    mock.setStatusBranch({
      oid: 'abcdef0000000000000000000000000000000000',
      head: 'main',
      upstream: null,
      ahead: 0,
      behind: 0,
    });

    /*
     * 真实后端在 HEAD 前进后，`refresh_repo` 也会返回新 HEAD；假后端默认仍给
     * `log[0].hash`。不覆盖的话会走到「full 落地后发现 HEAD 变了 → 补查一页」，
     * 那是另一条用例（store.history.test.ts）的行为，这里只数 probe 升级 full 的请求。
     */
    const base = invokeMock.getMockImplementation();
    if (base === undefined) {
      throw new Error('mock 未安装');
    }
    invokeMock.mockImplementation(async (cmd: string, args?: InvokeArgs) => {
      if (cmd === 'refresh_repo') {
        return { ...((await base(cmd, args)) as RepoSnapshot), headHash: 'abcdef0' };
      }
      return base(cmd, args);
    });

    const start = mark();
    await act(async () => {
      await useAppStore.getState().refreshTab(A, 'probe');
    });

    expect(countSince(start, 'refresh_repo')).toBe(1);
    // withStatus=false：切标签路径不重复跑完整 status（L2）
    expect(mock.lastArgs('refresh_repo')).toMatchObject({ withStatus: false });
    // 1 次 fast probe + 1 次 full 路径的 fast 快照（v0.41 起 full 也先上屏）
    // + 1 次后台补行数（mock 的 status 带 countsPending → topUpCounts）
    expect(countSince(start, 'get_status')).toBe(3);
    expect(countSince(start, 'get_log')).toBe(1);
    expect(countSince(start, 'get_refs')).toBe(1);
    expect(countSince(start, 'get_stash_list')).toBe(1);
  });

  it('超过 15s TTL → 升级 full', async () => {
    await open(A);
    act(() => {
      useAppStore.setState({ lastRefreshAt: Date.now() - REFRESH_TTL_MS - 1000 });
    });

    const start = mark();
    await act(async () => {
      await useAppStore.getState().refreshTab(A, 'probe');
    });

    expect(countSince(start, 'refresh_repo')).toBe(1);
    expect(countSince(start, 'get_log')).toBe(1);
  });

  /**
   * 回归（QA 第四轮）：**probe 不能续期 full TTL**。
   *
   * 曾经的 bug：`finishRefresh` 无条件写 `lastRefreshAt = now`，于是「来回切标签的间隔
   * 只要 < 15s」时 TTL 永远不到期 → `get_refs` / `get_log` / `get_stash_list` 永远不刷新
   * （用户体感：切了十次，分支列表还是刚启动时那几条）。
   *
   * 这里用「把 lastRefreshAt 往回拨」来表达「时间过去了 16s」——比 fake timer 稳
   * （probe 本身走 150ms 的真实定时器，混用两套时钟容易互相打架）。
   */
  it('probe 只收敛、不续期 full TTL：连切多次后跨过 15s 仍会补一次 full', async () => {
    await open(A);
    const fullAt = useAppStore.getState().lastRefreshAt;
    expect(fullAt).toBeGreaterThan(0);

    // 连续 3 次 probe（每次间隔远小于 15s）
    for (let round = 0; round < 3; round += 1) {
      const start = mark();
      await act(async () => {
        await useAppStore.getState().refreshTab(A, 'probe');
      });
      expect(countSince(start, 'refresh_repo')).toBe(0);
      // 关键断言：probe **没有**动 lastRefreshAt
      expect(useAppStore.getState().lastRefreshAt).toBe(fullAt);
    }

    // 把「上次 full」推到 16s 前 → 下一次切回来必须补 full
    act(() => {
      useAppStore.setState({ lastRefreshAt: Date.now() - REFRESH_TTL_MS - 1000 });
    });
    const after = mark();
    await act(async () => {
      await useAppStore.getState().refreshTab(A, 'probe');
    });
    expect(countSince(after, 'refresh_repo')).toBe(1);
    expect(countSince(after, 'get_log')).toBe(1);
    // full 之后 TTL 重新计时
    expect(useAppStore.getState().lastRefreshAt).toBeGreaterThan(Date.now() - 1000);
  });

  /**
   * `stale` 的唯一清除点是 `finishRefresh('full')` 成功那一刻。
   *
   * 这一组盯的是「谁顺手把 stale 抹了」——`applyStatus`（probe 分支必经）与
   * `saveCurrent`（切走时的快照）都曾经写死 `stale: false`，一个让 probe 变相清了标记，
   * 一个让「在别处写完」的信号在切走那一刻凭空消失。
   */
  it('stale 的标签只 probe（写操作中不升 full）→ stale 必须原样保留', async () => {
    await open(A);
    await open(B);
    await switchAndSettle(A);
    // 在 A 上标 stale，再切回「写操作进行中」的 A：此时 `needFull` 因 busy 被压住，
    // 走的是纯 probe 路径 —— 正好用来验证 `applyStatus` 不再清 stale
    act(() => {
      useAppStore.getState().markStale(A);
      useAppStore.setState({ busy: { kind: 'pull', label: '拉取中', path: A } });
    });
    expect(useAppStore.getState().tabMeta[A]?.stale).toBe(true);

    const start = mark();
    await act(async () => {
      await useAppStore.getState().refreshTab(A, 'probe');
    });
    expect(countSince(start, 'refresh_repo')).toBe(0); // 确实是纯 probe
    expect(useAppStore.getState().tabMeta[A]?.stale).toBe(true);

    act(() => {
      useAppStore.setState({ busy: null });
    });
  });

  it('full 失败：stale 保留、lastRefreshAt 不更新（失败不该重置 TTL）', async () => {
    await open(A);
    act(() => {
      useAppStore.getState().markStale(A);
    });
    const ttlBefore = useAppStore.getState().lastRefreshAt;
    expect(useAppStore.getState().tabMeta[A]?.stale).toBe(true);

    mock.failOnce('refresh_repo', 'GIT_FAILED', '仓库被删了');

    const start = mark();
    await act(async () => {
      await useAppStore.getState().refreshTab(A, 'probe');
    });

    // stale 一定会升级 full，full 里的 refresh_repo 失败了
    expect(countSince(start, 'refresh_repo')).toBe(1);
    expect(useAppStore.getState().tabMeta[A]?.stale).toBe(true);
    expect(useAppStore.getState().lastRefreshAt).toBe(ttlBefore);
  });

  it('full 成功才清 stale（对照组）', async () => {
    await open(A);
    act(() => {
      useAppStore.getState().markStale(A);
    });
    expect(useAppStore.getState().tabMeta[A]?.stale).toBe(true);

    await act(async () => {
      await useAppStore.getState().refreshTab(A, 'probe');
    });
    expect(useAppStore.getState().tabMeta[A]?.stale).toBe(false);
  });

  it('markStale(当前标签) 后切走：快照不能把 stale 抹掉', async () => {
    await open(A);
    await open(B);
    await switchAndSettle(A);

    act(() => {
      useAppStore.getState().markStale(A);
    });
    expect(useAppStore.getState().tabMeta[A]?.stale).toBe(true);

    // 切走会先 `saveCurrent()`（把 A 的现场写进 perRepo + tabMeta）
    await switchAndSettle(B);
    expect(useAppStore.getState().tabMeta[A]?.stale).toBe(true);
    expect(useAppStore.getState().perRepo[A]?.meta.stale).toBe(true);
  });

  it('probe 不清 stale（只有 full 才算真正重读过元数据）', async () => {
    await open(A);
    act(() => {
      const tabMeta = useAppStore.getState().tabMeta;
      const meta = tabMeta[A];
      if (meta !== undefined) {
        useAppStore.setState({ tabMeta: { ...tabMeta, [A]: { ...meta, stale: true } } });
      }
    });
    // stale 一定升级 full → 被清掉
    await act(async () => {
      await useAppStore.getState().refreshTab(A, 'probe');
    });
    expect(useAppStore.getState().tabMeta[A]?.stale).toBe(false);
  });

  it('tabMeta.stale 为 true → 升级 full 并清掉标记', async () => {
    await open(A);
    act(() => {
      const tabMeta = useAppStore.getState().tabMeta;
      const meta = tabMeta[A];
      if (meta !== undefined) {
        useAppStore.setState({ tabMeta: { ...tabMeta, [A]: { ...meta, stale: true } } });
      }
    });

    const start = mark();
    await act(async () => {
      await useAppStore.getState().refreshTab(A, 'probe');
    });

    expect(countSince(start, 'refresh_repo')).toBe(1);
    expect(useAppStore.getState().tabMeta[A]?.stale).toBe(false);
  });
});

/* ==================== 3.5：full 撞上在飞的 probe ==================== */

describe('refreshTab · 等级感知的去重', () => {
  it('probe 在飞时请求 full → 等 probe 收尾后补跑 full（不静默丢掉）', async () => {
    await open(A);

    // 把 probe 的 `get_status(fast)` 扣在闸门上，制造「probe 正在跑」
    const base = invokeMock.getMockImplementation();
    if (base === undefined) {
      throw new Error('mock 未安装');
    }
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gated = false;
    invokeMock.mockImplementation(async (cmd: string, args?: InvokeArgs) => {
      if (
        cmd === 'get_status' &&
        (args as Record<string, unknown> | undefined)?.['fast'] === true &&
        !gated
      ) {
        gated = true;
        await gate;
      }
      return base(cmd, args);
    });

    const start = mark();
    await act(async () => {
      const probe = useAppStore.getState().refreshTab(A, 'probe');
      await vi.waitFor(() => {
        expect(gated).toBe(true);
      });
      // 这时再要 full：旧实现会直接 await probe 然后返回 → 一次 full 都没有
      const full = useAppStore.getState().refreshTab(A, 'full');
      release!();
      await Promise.all([probe, full]);
    });

    // probe 本身不跑 full；这次 full 是「补跑」出来的
    expect(countSince(start, 'refresh_repo')).toBe(1);
    expect(countSince(start, 'get_log')).toBe(1);
  });
});

/* ==================== 4：A→B→A 的旧响应 ==================== */

describe('refreshTab · epoch 拦截', () => {
  it('A 的响应在切到 B 之后到岸 → 丢弃（不污染 B 的切片）', async () => {
    await open(A);
    await open(B);
    await switchAndSettle(A);
    const epochBefore = useAppStore.getState().activeEpoch;

    // 起一个 A 的 probe（不 await），立刻切到 B
    let pending: Promise<void>;
    act(() => {
      pending = useAppStore.getState().refreshTab(A, 'probe');
      useAppStore.getState().switchTab(B);
    });
    await act(async () => {
      await pending;
    });

    const state = useAppStore.getState();
    expect(state.activeTab).toBe(B);
    expect(state.activeEpoch).toBeGreaterThan(epochBefore);
    // 切片仍是 B 的（A 的结果被 epoch 拦掉）
    expect(state.repo?.path).toBe(B);
  });
});

/* ==================== 5：详情缓存 ==================== */

describe('详情缓存（L5）', () => {
  it('切回标签不重拉 get_commit_detail；写操作后缓存失效、再切回会重拉', async () => {
    await open(A);
    await open(B);
    await switchAndSettle(A);

    const hash = useAppStore.getState().log[0]?.hash as string;
    await act(async () => {
      await useAppStore.getState().selectCommit(hash);
    });
    expect(useAppStore.getState().commitDetail?.commit.hash).toBe(hash);

    // 切到 B 再切回 A：详情缓存命中，不该再拉
    await switchAndSettle(B);
    const start = mark();
    await switchAndSettle(A);
    expect(countSince(start, 'get_commit_detail')).toBe(0);
    expect(useAppStore.getState().commitDetail?.commit.hash).toBe(hash);

    // 在别的仓库里写完（`markStale` 等价）→ 缓存失效；此时人还在 A 上
    act(() => {
      useAppStore.getState().markStale(A);
    });
    expect(useAppStore.getState().commitDetail).toBeNull();

    // 切走再切回来 → 详情必须重拉（缓存已被清掉）
    await switchAndSettle(B);
    const afterWrite = mark();
    await switchAndSettle(A);
    expect(countSince(afterWrite, 'get_commit_detail')).toBe(1);
  });
});

/* ==================== 6：远端 tag ==================== */

describe('远端 tag（L4）', () => {
  it('切标签不额外调 get_remote_tags（TTL 内）；超过 5 分钟才补查', async () => {
    await open(A);
    await open(B);
    await switchAndSettle(A);

    const start = mark();
    await switchAndSettle(B);
    await switchAndSettle(A);
    expect(countSince(start, 'get_remote_tags')).toBe(0);

    // 把时间戳推到 5 分钟前 → 下一次 full / 显式补查才会打
    act(() => {
      useAppStore.setState({ remoteTagsAt: Date.now() - 300_000 - 1000 });
    });
    const afterTtl = mark();
    await act(async () => {
      await useAppStore.getState().refreshTagsIfStale();
    });
    expect(countSince(afterTtl, 'get_remote_tags')).toBe(1);
  });

  it('没有 remote 的仓库不查（避免必然失败的请求）', async () => {
    mock = installMockGit({ files: [], hasRemote: false });
    await open(A);
    const start = mark();
    await act(async () => {
      await useAppStore.getState().refreshTagsIfStale();
    });
    expect(countSince(start, 'get_remote_tags')).toBe(0);
  });
});

/* ==================== 7~8：引用保持与行数合并 ==================== */

describe('applyLog · 引用保持（L8①）', () => {
  it('内容相同的事件不换 log 数组引用；顺序变了才换', async () => {
    await open(A);
    const before = useAppStore.getState().log;
    expect(before.length).toBeGreaterThan(0);

    // 同一批提交的**新对象**（IPC 每次都会反序列化出新对象）→ 引用不变
    const sameContent = before.map((commit) => ({ ...commit }));
    act(() => {
      useAppStore.getState().applyLog(
        { commits: sameContent, totalLoaded: sameContent.length, hasMore: false },
        false,
      );
    });
    expect(useAppStore.getState().log).toBe(before);

    // 顺序变了 → 换引用
    const reordered = [...before].reverse();
    act(() => {
      useAppStore.getState().applyLog(
        { commits: reordered, totalLoaded: reordered.length, hasMore: false },
        false,
      );
    });
    expect(useAppStore.getState().log).toBe(reordered);
    expect(useAppStore.getState().log).not.toBe(before);
  });

  it('只有 unpushed 变了 → 必须换（否则推送完底色一直挂着）', async () => {
    await open(A);
    const before = useAppStore.getState().log;
    const flipped = before.map((commit) => ({ ...commit, unpushed: !commit.unpushed }));
    act(() => {
      useAppStore.getState().applyLog(
        { commits: flipped, totalLoaded: flipped.length, hasMore: false },
        false,
      );
    });
    expect(useAppStore.getState().log).not.toBe(before);
  });
});

describe('mergeCounts（L3）', () => {
  it('同一路径 + 同一状态字母 → 沿用旧行数；新文件保持 null', () => {
    const prev: StatusSnapshot = {
      changes: [
        { path: 'a.ts', origPath: null, status: 'M', add: 3, del: 1, binary: false, staged: false },
      ],
      stagedCount: 0,
      unstagedCount: 1,
    };
    const probe: StatusSnapshot = {
      changes: [
        { path: 'a.ts', origPath: null, status: 'M', add: null, del: null, binary: false, staged: false },
        { path: 'b.ts', origPath: null, status: 'A', add: null, del: null, binary: false, staged: false },
      ],
      stagedCount: 0,
      unstagedCount: 2,
      countsPending: true,
    };

    const merged = mergeCounts(prev, probe);
    expect(merged.changes[0]).toMatchObject({ path: 'a.ts', add: 3, del: 1 });
    // 新文件没有旧值可继承 → 保持 null（前端显示 `+?`，不编造）
    expect(merged.changes[1]).toMatchObject({ path: 'b.ts', add: null, del: null });
    expect(merged.countsPending).toBe(true);
  });

  it('状态字母变了 → 不沿用旧行数（内容已经不是同一件事）', () => {
    const prev: StatusSnapshot = {
      changes: [
        { path: 'a.ts', origPath: null, status: 'M', add: 3, del: 1, binary: false, staged: false },
      ],
      stagedCount: 0,
      unstagedCount: 1,
    };
    const probe: StatusSnapshot = {
      changes: [
        { path: 'a.ts', origPath: null, status: 'D', add: null, del: null, binary: false, staged: false },
      ],
      stagedCount: 0,
      unstagedCount: 1,
    };
    expect(mergeCounts(prev, probe).changes[0]?.add).toBeNull();
  });
});

/* ==================== 10：首次打开（full）的三条新契约 ==================== */

/**
 * 「首次打开很慢、历史一直转圈」的三条回归钉子。
 *
 * 改动前的三处病灶：
 * 1. full 路径**先跑一次 fast probe 再跑一次完整 status** —— 最贵的命令白跑两遍；
 * 2. 五条请求串在一个 `Promise.all` 里：`git status` 秒级 → 历史得陪它等；
 *    且 `allSettled` 之前是「一失败全作废」，status 超时会把已经拿到的 log 丢掉；
 * 3. 失败分支只清 `statusLoading`，`logLoading` 永远停在 true → 列表永久转圈。
 */
describe('首次打开 · full 路径（历史与工作区解耦）', () => {
  it('打开仓库只用 fast 快照上屏，完整 status 只在后台补一次行数', async () => {
    await open(A);

    // v0.41：full 路径也不再同步跑完整 status —— 首屏等的是 1 个进程的 fast 快照，
    // 行数（`+N`）由 `countsPending` 触发的 `topUpCounts` 后台补，补不上就是 `+?`。
    expect(fastStatusSince(0)).toBe(1);
    expect(countSince(0, 'get_status')).toBe(2); // 1 次 fast 上屏 + 1 次后台补行数
    // 首开该拿的数据一条都不能少
    expect(countSince(0, 'refresh_repo')).toBe(1);
    expect(countSince(0, 'get_log')).toBe(1);
    expect(countSince(0, 'get_refs')).toBe(1);
    expect(countSince(0, 'get_stash_list')).toBe(1);
    expect(useAppStore.getState().log.length).toBeGreaterThan(0);
  });

  it('历史在 status 完成之前就落地（不被最慢的那条拖住）', async () => {
    await open(A);

    // 把 `get_status` 扣在闸门上：它不返回，历史也必须已经到位
    const base = invokeMock.getMockImplementation() as (
      cmd: string,
      args?: unknown,
    ) => Promise<unknown>;
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'get_status') {
        await gate;
      }
      return base(cmd, args);
    });

    act(() => {
      useAppStore.setState({ log: [], logLoading: true, statusLoading: true, lastRefreshAt: 1 });
    });
    const pending = useAppStore.getState().refreshTab(A, 'full');

    await vi.waitFor(() => {
      expect(useAppStore.getState().log.length).toBeGreaterThan(0);
    });
    // 历史到手 = 转圈必须停（这一条在改动前只有等 status 回来才成立）
    expect(useAppStore.getState().logLoading).toBe(false);
    expect(useAppStore.getState().statusLoading).toBe(true);

    release!();
    await act(async () => {
      await pending;
    });
    // 全量成功后 TTL 才续期
    expect(useAppStore.getState().lastRefreshAt).toBeGreaterThan(1);
  });

  it('status 失败：logLoading 落下来、历史仍然可用、TTL 不续期', async () => {
    // 用 repo-b：错误 toast 是按仓库 5s 限流的，前面那条「full 失败」用例占的是 repo-a
    await open(B);
    act(() => {
      useAppStore.getState().markStale(B);
      useAppStore.setState({ log: [], logLoading: true, statusLoading: true, lastRefreshAt: 1 });
    });
    const ttlBefore = useAppStore.getState().lastRefreshAt;
    mock.failOnce('get_status', 'GIT_FAILED', 'git status 超时');

    await act(async () => {
      await useAppStore.getState().refreshTab(B, 'full');
    });

    const state = useAppStore.getState();
    expect(state.logLoading).toBe(false); // ← 不再永久转圈
    expect(state.statusLoading).toBe(false);
    expect(state.log.length).toBeGreaterThan(0); // ← 历史没被 status 连坐
    // 半成功不算成功：TTL 与 stale 都不能动
    expect(state.lastRefreshAt).toBe(ttlBefore);
    expect(state.tabMeta[B]?.stale).toBe(true);
    expect(state.toasts.map((toast) => toast.title)).toContain('部分数据刷新失败');
  });

  /**
   * 竞态回归：full 还在飞的时候用户改了搜索词。
   *
   * `reloadLog` 会 `set({ logLoading: true })` 并发起一次**新**的 `get_log`；如果旧 full
   * 收尾时无条件 `logLoading: false`，新查询的转圈会被提前掐掉 —— 列表先停在旧结果上、
   * 没有任何加载提示，等新结果回来才跳变（用户看到的是「先闪一下全量再变成筛选结果」）。
   *
   * 契约：`logLoading` 由**最新那次** log 查询收尾，旧 full 只管 `statusLoading`。
   */
  it('full 在飞时改了搜索词：新查询的转圈不被旧 full 的 finally 掐掉，最终列表是新 q 的结果', async () => {
    await open(A);
    const newest = useAppStore.getState().log[0];
    expect(newest).toBeDefined();

    const base = invokeMock.getMockImplementation() as (
      cmd: string,
      args?: unknown,
    ) => Promise<unknown>;
    let releaseStatus: (() => void) | null = null;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    let releaseFilteredLog: (() => void) | null = null;
    const filteredLogGate = new Promise<void>((resolve) => {
      releaseFilteredLog = resolve;
    });
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      const record = (args ?? {}) as Record<string, unknown>;
      if (cmd === 'get_status') {
        await statusGate;
      }
      // 只扣住「带搜索词」的那一次（= reloadLog 发起的新查询）；full 那条照常回来
      if (cmd === 'get_log' && record['q'] === 'fix') {
        await filteredLogGate;
        return { commits: [newest], totalLoaded: 1, hasMore: false };
      }
      return base(cmd, args);
    });

    // 起一个 full 刷新：status 被扣住 → 它一定还没结束
    act(() => {
      useAppStore.setState({ log: [], logLoading: true });
    });
    const pending = useAppStore.getState().refreshTab(A, 'full');
    await vi.waitFor(() => {
      expect(useAppStore.getState().log.length).toBeGreaterThan(0);
    });

    // 期间用户改了搜索词 → 新查询被另一个闸门扣住，转圈重新立起来
    act(() => {
      useAppStore.setState({ q: 'fix' });
    });
    const reload = useAppStore.getState().reloadLog();
    await vi.waitFor(() => {
      expect(useAppStore.getState().logLoading).toBe(true);
    });

    releaseStatus!();
    await act(async () => {
      await pending;
    });
    // 旧 full 收尾：statusLoading 落下来，但**新查询的转圈还在**
    expect(useAppStore.getState().statusLoading).toBe(false);
    expect(useAppStore.getState().logLoading).toBe(true);

    releaseFilteredLog!();
    await act(async () => {
      await reload;
    });
    const state = useAppStore.getState();
    expect(state.logLoading).toBe(false);
    // 列表是**新 q 的结果**（1 条），不是 full 那份全量
    expect(state.log).toHaveLength(1);
    expect(state.log[0]?.hash).toBe(newest?.hash);
  });

  /**
   * QA 实测到的真实竞态（方向与上一条相反）：**早发起、晚返回**的全量 log 会盖掉
   * 用户刚改的筛选结果。
   *
   * 复现顺序：扣住 full 那条「无 q」的 `get_log` → 用户改 q 触发 `reloadLog`（1 条，立刻回来）
   * → 放行 full 的旧 log（3 条全量）→ 旧实现里 `log` 变成 3 条，而搜索框仍写着 `fix`：
   * 用户看到「搜索 fix，列表却是全部提交」。
   *
   * 契约：**后发起的查询赢**（不是「后返回的赢」），被超越的那次结果直接丢弃。
   */
  it('早发起、晚返回的全量 log 不能覆盖后来的筛选结果（后发起者赢）', async () => {
    await open(A);
    const fullLog = useAppStore.getState().log;
    const newest = fullLog[0];
    expect(fullLog.length).toBeGreaterThan(1); // 全量确实不止 1 条，区别看得见

    const base = invokeMock.getMockImplementation() as (
      cmd: string,
      args?: unknown,
    ) => Promise<unknown>;
    let releaseStaleLog: (() => void) | null = null;
    const staleLogGate = new Promise<void>((resolve) => {
      releaseStaleLog = resolve;
    });
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      const record = (args ?? {}) as Record<string, unknown>;
      // 只扣住 full 那条「无 q」的查询（它会最早发起、最晚返回）
      if (cmd === 'get_log' && (record['q'] ?? null) === null) {
        await staleLogGate;
      }
      // 带搜索词的那次立刻回 1 条（= 筛选结果）
      if (cmd === 'get_log' && record['q'] === 'fix') {
        return { commits: [newest], totalLoaded: 1, hasMore: false };
      }
      return base(cmd, args);
    });

    act(() => {
      useAppStore.setState({ log: [], logLoading: true });
    });
    const pending = useAppStore.getState().refreshTab(A, 'full');

    // 期间用户改了搜索词：这条查询先回来、先落地
    act(() => {
      useAppStore.setState({ q: 'fix' });
    });
    await act(async () => {
      await useAppStore.getState().reloadLog();
    });
    expect(useAppStore.getState().log).toHaveLength(1);

    // 放行那条「早发起、晚到」的全量结果 → 必须被丢弃
    releaseStaleLog!();
    await act(async () => {
      await pending;
    });

    const state = useAppStore.getState();
    expect(state.q).toBe('fix');
    expect(state.log).toHaveLength(1); // ← 旧实现会变成 3（全量盖掉筛选结果）
    expect(state.log[0]?.hash).toBe(newest?.hash);
  });
});

/* ==================== 9：滚动记忆 ==================== */

describe('滚动记忆（C-6）', () => {
  it('写入 → 读回；路径归一化（大小写 / 分隔符）也能命中', () => {
    rememberScroll('D:/Repo/A', 320);
    expect(takeScroll('D:/Repo/A')).toBe(320);
    // 归一化：反斜杠 / 大小写视为同一个标签
    expect(takeScroll('d:\\repo\\a')).toBe(320);

    forgetScroll('D:/Repo/A');
    expect(takeScroll('D:/Repo/A')).toBeNull();
  });

  it('没记过返回 null；非法值不写入', () => {
    expect(takeScroll('D:/never/seen')).toBeNull();
    rememberScroll('D:/x', -1);
    expect(takeScroll('D:/x')).toBeNull();
    rememberScroll('D:/x', Number.NaN);
    expect(takeScroll('D:/x')).toBeNull();
  });
});
