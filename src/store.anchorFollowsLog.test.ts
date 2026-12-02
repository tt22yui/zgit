// @vitest-environment jsdom
/**
 * 回归：历史列表的「查询锚点」必须跟着**刚落地那一页的 rev**走。
 *
 * ## 用户报的现象
 *
 * > 焦点切回来它展示有未推送的提交，然后这些提交又消失了，然后我点击刷新按钮，
 * > 这些提交又回来了。
 *
 * ## 根因（这条用例要钉住的那一环）
 *
 * `filter.hash`（`short === 'current'` 时）的语义是「**这张列表是按哪个 rev 查出来的**」。
 * 一旦它落后于列表，下一次 `reloadLog` 就会拿更旧的 rev 去查，列表当场缩回那条提交的
 * 祖先链 —— 新提交（含「未推送」那几条）先出现、随即消失。
 *
 * 让两者分叉的入口正好有两条，缺一条都复现不出来：
 *
 * 1. `runRefresh` 的 **probe 分支**会用 `patchRepoFromStatus` 把 `repo.headHash` 改成
 *    探到的新 HEAD（`store.ts` 里那一步），但**不碰** `filter.hash`；
 * 2. probe 探到 HEAD 前移 → 升级 full：此时 `currentRev` 见「HEAD 不在列表里」就取 HEAD，
 *    拿回来的这一页是 HEAD 起算的；而 `applyRepo` 的对齐条件是「HEAD **不在**列表里」，
 *    此刻列表刚被换成这一页、HEAD 就在里面 → 它静默放行，锚点留在旧提交上。
 *
 * 于是留下中间态「列表已到 HEAD、锚点还在旧提交」，下一次查询按锚点走 → 新提交消失。
 *
 * ## 「点刷新又回来」到底是谁的功劳（**不是** `applyRepo`）
 *
 * 缩回之后 HEAD 确实已经不在列表里了，于是下一次刷新走的是 `currentRev` 的
 * 「HEAD 不在列表里 → **取 HEAD**」那条分支（`store.ts` 里 `currentRev` 的最后一个
 * `return head;`）—— 拿回来的这一页从 HEAD 起算，新提交自然回到列表顶部。
 *
 * **`applyRepo` 不参与这次恢复**：`applyLog` 永远先于 `applyRepo` 落地，等它判
 * `!headInLog` 时 HEAD 已经在刚拿到的那一页里了，那条对齐恒不触发。
 * 修复前锚点是 `reloadLog` 尾部那条**同样判 `!headInLog`** 的自愈收拾的 ——
 * 而 full 路径「先落地一页 HEAD 起算的结果、锚点留在旧提交」这个形态根本没有
 * 自愈入口，这正是 `alignAnchorToRev` 存在的理由。
 *
 * ## 为什么必须自造假后端
 *
 * `src/test/gitMock.ts` 的 `get_log` **完全忽略 `rev`**（不管传什么都返回同一份全量列表），
 * 拿它测「按旧锚点查会不会少几行」永远测不出来。所以这里按 `git log <rev>` 的真实语义作答：
 * 返回 `rev` 及其祖先闭包，并按后端 `mark_unpushed` 的口径
 * （`rev-list <分支> --not <上游>`）打 `unpushed`。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';
import type { InvokeArgs } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit, invokeMock, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';
import type { Branch, BranchSet, Commit, RepoSnapshot } from './lib/types';

const REPO_PATH = 'D:/tmp/fake-repo';

/* ============================ store 复位 ============================ */

function reset(): void {
  useAppStore.setState({
    prefs: cloneDefaults(),
    cols: { ...cloneDefaults().cols },
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    hasMore: false,
    commitDetail: null,
    stashDetail: null,
    opState: null,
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
    toasts: [],
    pendingStage: null,
    committing: false,
    logLoading: false,
    moreLoading: false,
  });
}

/* ====================== 「按 rev 作答、会真的动 HEAD」的假后端 ====================== */

/** 6 条互不为前缀的 7 位短 hash。 */
const SHORTS = ['a1b2c3d', 'b2c3d4e', 'c3d4e5f', 'd4e5f6a', 'e5f6a7b', 'f6a7b8c'] as const;

const shortAt = (index: number): string => SHORTS[index] ?? '';
const fullAt = (index: number): string => `${shortAt(index)}aa`;

/** 线性历史：`[0]` 最新，`parents` 指向下一条（与 `git log` 同序）。 */
function linearLog(): Commit[] {
  return SHORTS.map((short, index) => ({
    hash: `${short}aa`,
    shortHash: short,
    msg: `feat: 第 ${index + 1} 条提交`,
    author: 'tianlan',
    authorEmail: 'tianlan@example.com',
    ts: `2026-10-${String(28 - index).padStart(2, '0')}T10:00:00+08:00`,
    parents: index + 1 < SHORTS.length ? [`${SHORTS[index + 1] ?? ''}aa`] : [],
    isMerge: false,
    unpushed: false,
  }));
}

interface Fixture {
  mock: MockGit;
  commits: Commit[];
  /** 当前 HEAD 的完整 hash */
  head: () => string;
  /** 在 HEAD 之上造一条**本地新提交**（上游不动 → 它一定是 unpushed） */
  localCommit: (msg: string) => Commit;
  /** 让 `get_status` 的分支头跟上真实 HEAD（probe 靠它判「HEAD 前移」） */
  syncStatusBranch: () => void;
}

function installRevAwareGit(): Fixture {
  const commits = linearLog();
  const state = {
    head: commits[0]?.hash ?? '',
    tip: commits[0]?.hash ?? '',
    upstream: commits[0]?.hash ?? '',
    seq: 0,
  };
  const mock = installMockGit({
    log: commits.map((commit) => ({ ...commit })),
    files: [change('src/a.ts', true)],
  });
  const base = invokeMock.getMockImplementation();
  if (base === undefined) {
    throw new Error('假后端没装上');
  }

  const byHash = (hash: string): Commit | undefined => commits.find((item) => item.hash === hash);
  /** `rev` 可能是 7 位短 hash，也可能是完整 hash（真 git 两者都吃） */
  const match = (rev: string): Commit | undefined =>
    byHash(rev) ?? commits.find((item) => item.hash.startsWith(rev));

  /** `rev` 的祖先闭包（沿 `parents`，与真 git 的 `git log <rev>` 同语义）。 */
  const closure = (from: string): Set<string> => {
    const table = new Map(commits.map((item) => [item.hash, item]));
    const seen = new Set<string>();
    const stack = from === '' ? [] : [from];
    while (stack.length > 0) {
      const hash = stack.pop();
      if (hash === undefined || seen.has(hash)) {
        continue;
      }
      seen.add(hash);
      for (const parent of table.get(hash)?.parents ?? []) {
        stack.push(parent);
      }
    }
    return seen;
  };

  /** 后端 `mark_unpushed` 的口径：`rev-list <分支> --not <上游>` */
  const unpushedOf = (): Set<string> => {
    const reach = closure(state.tip);
    const covered = closure(state.upstream);
    const out = new Set<string>();
    for (const hash of reach) {
      if (!covered.has(hash)) {
        out.add(hash);
      }
    }
    return out;
  };

  const localCommit = (msg: string): Commit => {
    state.seq += 1;
    const short = `n${state.seq}a${state.seq}b${state.seq}c`.slice(0, 7);
    const created: Commit = {
      hash: `${short}bb`,
      shortHash: short,
      msg,
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: `2026-11-0${state.seq}T10:00:00+08:00`,
      parents: state.head === '' ? [] : [state.head],
      isMerge: false,
      unpushed: true,
    };
    commits.unshift(created);
    state.head = created.hash;
    state.tip = created.hash;
    return created;
  };

  invokeMock.mockImplementation(async (cmd: string, args?: InvokeArgs) => {
    // 先走默认实现：它负责把这次调用记进 `mock.calls`（断言 rev 用得上）
    const value = await base(cmd, args);
    const argv = (args ?? {}) as Record<string, unknown>;
    switch (cmd) {
      case 'get_log': {
        const rev = String(argv['rev'] ?? '');
        const skip = Number(argv['skip'] ?? 0);
        const limit = Number(argv['limit'] ?? 2000);
        // rev 为空 = 「所有分支」视图，不按可达性收窄
        const list = rev === '' ? [...commits] : commits.filter((item) => closure(match(rev)?.hash ?? '').has(item.hash));
        const unpushed = unpushedOf();
        const rows = list
          .slice(skip, skip + limit)
          .map((commit) => ({ ...commit, unpushed: unpushed.has(commit.hash) }));
        return { commits: rows, totalLoaded: skip + rows.length, hasMore: list.length > skip + rows.length };
      }
      case 'refresh_repo': {
        const short = byHash(state.head)?.shortHash ?? state.head.slice(0, 7);
        return { ...(value as RepoSnapshot), headHash: short, ahead: unpushedOf().size } as RepoSnapshot;
      }
      case 'get_refs': {
        const local: Branch[] = [
          {
            name: 'main',
            isRemote: false,
            commitHash: state.tip,
            upstream: 'origin/main',
            ahead: unpushedOf().size,
            behind: 0,
            isCurrent: true,
          },
        ];
        return { local, remote: [], tags: [] } satisfies BranchSet;
      }
      case 'reset_to': {
        /*
         * 真 git 的 `reset --hard <hash>` 把**当前分支**一起挪过去。
         * 假后端必须真的动 HEAD，否则「锚点故意落后」这一态根本造不出来。
         */
        const target = match(String(argv['hash'] ?? ''));
        if (target === undefined) {
          throw new Error(`假后端不认识这个提交：${String(argv['hash'] ?? '')}`);
        }
        state.head = target.hash;
        state.tip = target.hash;
        mock.setStatusBranch({
          oid: state.head,
          head: 'main',
          upstream: 'origin/main',
          ahead: 0,
          behind: 0,
        });
        return undefined;
      }
      default:
        return value;
    }
  });

  return {
    mock,
    commits,
    head: () => state.head,
    localCommit,
    syncStatusBranch: () => {
      mock.setStatusBranch({
        oid: state.head,
        head: 'main',
        upstream: 'origin/main',
        ahead: unpushedOf().size,
        behind: 0,
      });
    },
  };
}

/* ============================== 公共动作 ============================== */

let fx: Fixture;

beforeEach(() => {
  reset();
  fx = installRevAwareGit();
});

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo(REPO_PATH);
  });
}

/** 「焦点切回来」：`refreshActiveTab()` 走 full；切页签 / 双通道抖动走 probe。 */
async function focusRefresh(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().refreshActiveTab();
  });
}

async function probeRefresh(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().refreshTab(REPO_PATH, 'probe');
  });
}

async function reloadLog(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().reloadLog();
  });
}

/** 当前列表里所有 `unpushed` 提交的短 hash。 */
function unpushedShorts(): string[] {
  return useAppStore
    .getState()
    .log.filter((commit) => commit.unpushed)
    .map((commit) => commit.shortHash);
}

/** 所有 `get_log` 用过的 rev（按调用顺序）。 */
function logRevs(): string[] {
  return fx.mock.calls.filter((call) => call.cmd === 'get_log').map((call) => String(call.args?.['rev'] ?? ''));
}

/* ================================ 用例 ================================ */

describe('查询锚点必须跟着「这一页的 rev」走（focus 刷新闪现 / 消失的根因）', () => {
  /**
   * 第一环：probe 探到 HEAD 前移 → 升级 full。
   * 这一轮结束时锚点必须等于**这一页的 rev**（新 HEAD），不许留在旧提交上。
   */
  it('probe 探到 HEAD 前移并升级 full 后，锚点跟着新 HEAD（不许停在旧提交）', async () => {
    await openRepo();
    expect(useAppStore.getState().filter?.hash).toBe(shortAt(0));

    // 窗口在后台期间：本地多了一条没推的提交
    const created = fx.localCommit('feat: 后台期间的本地提交');
    fx.syncStatusBranch();

    await probeRefresh();

    const after = useAppStore.getState();
    // 列表已经换成 HEAD 起算的一页，新提交在上面、且标着未推送
    expect(after.log[0]?.hash).toBe(created.hash);
    expect(after.log[0]?.unpushed).toBe(true);
    expect(after.repo?.headHash).toBe(created.shortHash);
    // 关键断言：锚点 = 这一页的 rev
    expect(after.filter?.hash).toBe(created.shortHash);
  });

  /**
   * 第二环：用户看到的那个现象。
   * 上一步之后只要再来一次「按当前分支」的查询（focus 的第二通道 / 切页签 / F5），
   * 那条未推送提交**不许**消失。
   */
  it('焦点刷新后再来一次 reloadLog：未推送提交不许消失', async () => {
    await openRepo();
    const created = fx.localCommit('feat: 后台期间的本地提交');
    fx.syncStatusBranch();

    await probeRefresh();
    expect(unpushedShorts()).toEqual([created.shortHash]);

    await reloadLog();

    expect(useAppStore.getState().log.map((commit) => commit.hash)).toContain(created.hash);
    expect(unpushedShorts()).toEqual([created.shortHash]);
    // 每一次查询都该拿新 HEAD 当 rev —— 拿旧锚点的那一次就是「提交消失」的那一刻
    expect(logRevs().every((rev) => rev === created.shortHash || rev === shortAt(0))).toBe(true);
    expect(logRevs()[logRevs().length - 1]).toBe(created.shortHash);
  });

  /**
   * 整条链上**任何一帧**都不许出现「行先出现、随后又没了」。
   * 只断言终态是抓不到闪现的 —— 用户报的正是中间态。
   */
  it('整条刷新链上不出现「未推送提交闪现后又消失」的中间态', async () => {
    await openRepo();
    const created = fx.localCommit('feat: 后台期间的本地提交');
    fx.syncStatusBranch();

    /** 每一帧里这条提交在不在列表里。 */
    const frames: boolean[] = [];
    const snapshot = (): void => {
      frames.push(useAppStore.getState().log.some((commit) => commit.hash === created.hash));
    };
    const unsubscribe = useAppStore.subscribe(snapshot);

    await probeRefresh();
    await reloadLog();
    // 对应「点刷新按钮」那一手（以及焦点刷新可能有的第二通道）
    await focusRefresh();
    await reloadLog();
    unsubscribe();

    // 一旦出现过，就不许再消失：true 之后不允许出现 false
    const firstSeen = frames.indexOf(true);
    expect(firstSeen, '整条链上一次都没出现 → 测的就不是这个 bug 了').toBeGreaterThanOrEqual(0);
    expect(
      frames.slice(firstSeen).every((present) => present),
      `出现之后又消失了：${frames.map((present) => (present ? '1' : '0')).join('')}`,
    ).toBe(true);
    expect(unpushedShorts()).toEqual([created.shortHash]);
  });

  /**
   * 焦点刷新的**真实形态**：`useFocusRefresh` 有两条通道（原生 `WindowEvent::Focused`
   * 与 DOM `focus` 兜底），`schedule()` 里 800ms 节流 + 300ms 防抖之后「窗口内的多次
   * 信号合并成一次，窗口外的那次补跑一次」—— 所以一次 alt-tab 在真实环境里
   * **可能排两次 full**（`hooks/useFocusRefresh.ts` 的 `MIN_INTERVAL_MS` / `DEBOUNCE_MS`）。
   *
   * 这条要钉的是：第二次 full 不许按**旧锚点**去查（那就会再闪一次）。
   *
   * ## 顺带记录一个边界：这个形态**单独**不会复现 bug
   *
   * 第一页是按旧锚点起算的（HEAD 不在里面），所以 `applyRepo` 那条「HEAD 不在列表里
   * 才对齐锚点」正好成立，锚点在第一轮就自己跟上了。真正把锚点甩下、让列表与锚点
   * 分叉的入口是 **probe 分支**（`patchRepoFromStatus` 只改 `repo.headHash`）——
   * 见下一条用例。这里先按真实形态钉住「连刷两次也不许闪」。
   */
  it('焦点刷新的真实形态：双通道连续两次 full，两次落地锚点都跟得上、未推送提交不消失', async () => {
    await openRepo();
    // 窗口在后台期间：本地多了一条没推的提交
    const created = fx.localCommit('feat: 后台期间的本地提交');
    fx.syncStatusBranch();

    /** 每一帧里这条提交在不在列表里。 */
    const frames: boolean[] = [];
    const unsubscribe = useAppStore.subscribe(() => {
      frames.push(useAppStore.getState().log.some((commit) => commit.hash === created.hash));
    });

    // 第一次 full（原生通道落地）
    await focusRefresh();
    const afterFirst = useAppStore.getState();
    expect(afterFirst.filter?.hash, '第一次落地后锚点必须等于这一页的 rev').toBe(created.shortHash);
    expect(unpushedShorts()).toEqual([created.shortHash]);

    // 第二次 full（另一条通道在节流窗口后补跑）
    await focusRefresh();
    unsubscribe();

    const after = useAppStore.getState();
    // 第二次落地后锚点仍是新 HEAD —— 不许退回旧提交，否则下一次查询就少一行
    expect(after.filter?.hash).toBe(created.shortHash);
    expect(after.log.map((commit) => commit.hash)).toContain(created.hash);
    expect(unpushedShorts()).toEqual([created.shortHash]);

    const firstSeen = frames.indexOf(true);
    expect(firstSeen, '整条链上一次都没出现 → 测的就不是这个 bug 了').toBeGreaterThanOrEqual(0);
    expect(
      frames.slice(firstSeen).every((present) => present),
      `出现之后又消失了：${frames.map((present) => (present ? '1' : '0')).join('')}`,
    ).toBe(true);
    // 两次 full 都该拿新 HEAD 当 rev（旧锚点那一次就是「又闪一次」）
    expect(logRevs().slice(-2)).toEqual([created.shortHash, created.shortHash]);
  });

  /**
   * 双通道 + 前置一次 probe —— **真实世界里复现这个 bug 的完整形态**：
   * 窗口切回 zgit 之前，用户往往刚刚切过页签 / 视图（`scheduleProbe` 打的那一手），
   * `patchRepoFromStatus` 已经把 `repo.headHash` 探成新 HEAD，而 `filter.hash` 没动。
   * 之后每一次 full 都必须把锚点收拾回来，第二次也不许按旧锚点查。
   */
  it('前置 probe + 双通道两次 full：第二次 full 不许按旧锚点查', async () => {
    await openRepo();
    const created = fx.localCommit('feat: 后台期间的本地提交');
    fx.syncStatusBranch();

    // 切页签的 probe：探到 HEAD 前移 → 升级 full，锚点被甩在旧提交上（本 bug 的入口）
    await probeRefresh();
    expect(unpushedShorts()).toEqual([created.shortHash]);

    /** probe 那一段之后才开始计的调用位置。 */
    const mark = fx.mock.calls.length;

    const frames: boolean[] = [];
    const unsubscribe = useAppStore.subscribe(() => {
      frames.push(useAppStore.getState().log.some((commit) => commit.hash === created.hash));
    });
    await focusRefresh();
    await focusRefresh();
    unsubscribe();

    const revsAfterProbe = fx.mock.calls
      .slice(mark)
      .filter((call) => call.cmd === 'get_log')
      .map((call) => String(call.args?.['rev'] ?? ''));
    // 两次 full 的每一次 `get_log` 都必须用新 HEAD —— 一次旧锚点就够闪一下
    expect(revsAfterProbe.length).toBeGreaterThan(0);
    expect(revsAfterProbe.every((rev) => rev === created.shortHash)).toBe(true);

    const after = useAppStore.getState();
    expect(after.filter?.hash).toBe(created.shortHash);
    expect(after.log.map((commit) => commit.hash)).toContain(created.hash);
    expect(unpushedShorts()).toEqual([created.shortHash]);
    expect(
      frames.every((present) => present),
      `出现之后又消失了：${frames.map((present) => (present ? '1' : '0')).join('')}`,
    ).toBe(true);
  });

  /**
   * 反向红线（保住「重置 / 切回老提交」那个特性）：
   * 锚点**故意**落后于 HEAD 时，一次刷新不许把锚点抬到 HEAD、也不许让列表缩水。
   *
   * 分界线就是「这一页的 rev」：那条路径 rev 本来就等于锚点，写入等于没动。
   */
  it('HEAD 退回列表内（锚点故意落后）时：刷新不抬锚点、列表不缩', async () => {
    await openRepo();
    const before = useAppStore.getState().log.map((commit) => commit.hash);
    expect(before).toHaveLength(6);

    // 模拟「reset 回列表第 3 行」之后的落点：HEAD 退到中间，锚点仍停在原 HEAD
    await act(async () => {
      await useAppStore.getState().resetTo(fullAt(2), 'hard');
    });
    const afterReset = useAppStore.getState();
    expect(afterReset.repo?.headHash).toBe(shortAt(2));
    expect(afterReset.filter?.hash).toBe(shortAt(0));
    expect(afterReset.log).toHaveLength(6);

    // 焦点刷新 / 手动刷新都不许把它抬走
    await focusRefresh();
    await reloadLog();

    const after = useAppStore.getState();
    expect(after.filter?.hash).toBe(shortAt(0));
    expect(after.log).toHaveLength(6);
    expect(after.repo?.headHash).toBe(shortAt(2));
    // 查询也一直用锚点（用 HEAD 会当场缩成 4 条）
    expect(logRevs().every((rev) => rev === shortAt(0))).toBe(true);
  });
});
