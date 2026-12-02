// @vitest-environment jsdom
/**
 * QA 独立验证（Edward）—— 需求 A：「重置后历史列表不缩，只挪『当前』标记」。
 *
 * ## 为什么要自己造一套假后端
 *
 * `src/test/gitMock.ts` 的 `get_log` **完全忽略 `rev`**：不管传什么 rev 都返回同一份
 * 全量列表。拿它测「重置后列表会不会缩水」，列表在任何实现下都不会变短 —— 用例永远绿，
 * 也就永远抓不到回归。所以这里补一层**按 `git log <rev>` 语义作答**的假后端：
 *
 * - `get_log(rev)` 返回「rev 及其祖先闭包」（沿 `parents` 求，与真 git 同语义）；
 * - `get_log` 同时按 `src-tauri/src/log.rs::orphaned_set` 的口径给本页打
 *   `orphaned`（= `rev` 可达 **且** 任何 ref / HEAD 都不可达），因为前端契约就是
 *   消费这个字段、而不是自己猜（后端那条 git 命令本身用真仓库另行验证过）；
 * - `reset_to` 真的挪 HEAD，`refresh_repo` / `get_refs` 跟着报新值；
 * - `commit` / `amend_message` / `pull` 真的**新增**提交（新 hash 不在旧列表里）。
 *
 * ## 覆盖
 *
 * 1. 重置到列表中部 / 最后一行 / 第一行（= 原 HEAD）后：条数、顺序、`filter.hash`、
 *    `get_log` 的 rev、「当前」落点；
 * 2. 重置后再 `reloadLog` / `refreshActiveTab` / 切页签往返，列表仍不缩；
 * 3. 反例红线：HEAD 跑出列表的四个动作（commit / amend / 快进 pull / 重置到未加载的提交）
 *    必须让锚点跟上，新提交不能被藏；
 * 4. 边界：空仓库、游离 HEAD；
 * 5. 需求 B 的数据前提：重置后**被丢弃的那几行**必须拿到 `orphaned=true`，
 *    且它们的 `unpushed` 仍是 `false`（= 光看 unpushed 永远发现不了这个 bug）。
 *
 * 本文件**只读**源码行为，不改任何实现；发现 Bug 报给 team-lead 由工程师修。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';
import type { InvokeArgs } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit, invokeMock, type MockGit } from './test/gitMock';
import { computeGraph, graphGeometry } from './lib/graph';
import { cloneDefaults } from './lib/prefs';
import { isHeadCommit, useAppStore } from './store';
import type { Branch, BranchSet, Commit, RepoSnapshot, SyncOutcome } from './lib/types';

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

const REPO_PATH = 'D:/tmp/fake-repo';

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo(REPO_PATH);
  });
}

/* ====================== 「会真的动 HEAD」的假后端 ====================== */

/** 6 条互不相同的 7 位短 hash（前缀判定会用到，必须两两不互为前缀）。 */
const SHORTS = ['a1b2c3d', 'b2c3d4e', 'c3d4e5f', 'd4e5f6a', 'e5f6a7b', 'f6a7b8c'] as const;

function shortAt(index: number): string {
  return SHORTS[index] ?? '';
}

function fullAt(index: number): string {
  return `${shortAt(index)}aa`;
}

/** 一条提交（`ts` 递减，与 `git log` 的先后一致）。 */
function commitOf(short: string, index: number, parents: string[]): Commit {
  return {
    hash: `${short}aa`,
    shortHash: short,
    msg: `feat: 第 ${index + 1} 条提交`,
    author: 'tianlan',
    authorEmail: 'tianlan@example.com',
    ts: `2026-10-${String(28 - index).padStart(2, '0')}T10:00:00+08:00`,
    parents,
    isMerge: false,
    unpushed: false,
  };
}

/** 线性历史：`[0]` 最新，`parents` 指向下一条（与 `git log` 同序）。 */
function linearLog(shorts: readonly string[]): Commit[] {
  return shorts.map((short, index) =>
    commitOf(short, index, index + 1 < shorts.length ? [`${shorts[index + 1] ?? ''}aa`] : []),
  );
}

interface Fixture {
  mock: MockGit;
  /** 假后端的完整提交表（新→旧） */
  commits: Commit[];
  /** 当前 HEAD 的完整 hash */
  head: () => string;
  /** 当前分支尖端的完整 hash */
  tip: () => string;
  /** 绕过 store 直接把 HEAD / 当前分支挪到某条提交（模拟终端里 `git checkout <老提交>`） */
  moveHead: (fullHash: string) => void;
}

/**
 * 装一个**按 `git log <rev>` 语义作答**的假后端。
 *
 * @param shorts 线性历史的短 hash（新的在前）
 * @param options.detached 是否游离 HEAD
 * @param options.files 是否带一个已暂存文件（提交用例需要）
 * @param options.pageSize 假后端自己的页大小（造「还有下一页 / 有提交没加载」的场景）
 */
function installRevAwareGit(
  shorts: readonly string[],
  options: { detached?: boolean; files?: boolean; pageSize?: number } = {},
): Fixture {
  const commits = linearLog(shorts);
  const state = {
    head: commits[0]?.hash ?? '',
    branchTip: commits[0]?.hash ?? '',
    detached: options.detached ?? false,
    seq: 0,
  };
  /*
   * 交给 `installMockGit` 的是**深拷贝**：它的 `amend_message` / `commit` 会就地改自己那份
   * 提交对象，若与 `commits` 共享引用，改写会「凭空」改掉本应保留在列表里的旧提交 ——
   * 那样就再也测不出「新 hash 不在旧列表里」这件事。
   */
  const mock = installMockGit({
    log: commits.map((commit) => ({ ...commit })),
    files: options.files === false ? [] : [change('src/a.ts', true)],
    detached: state.detached,
  });
  const base = invokeMock.getMockImplementation();
  if (base === undefined) {
    throw new Error('假后端没装上');
  }
  const pageSize = options.pageSize ?? 2000;

  const byHash = (hash: string): Commit | undefined => commits.find((item) => item.hash === hash);
  /** `rev` 可能是 7 位短 hash，也可能是完整 hash（真 git 两者都吃） */
  const match = (rev: string): Commit | undefined =>
    byHash(rev) ?? commits.find((item) => item.hash.startsWith(rev));

  /** `rev` 的祖先闭包（沿 `parents`，与真 git 的 `git log <rev>` 同语义）。 */
  const closure = (from: string): Set<string> => {
    const table = new Map(commits.map((item) => [item.hash, item]));
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const hash = stack.pop();
      if (hash === undefined || seen.has(hash)) {
        continue;
      }
      seen.add(hash);
      const found = table.get(hash);
      if (found === undefined) {
        continue;
      }
      for (const parent of found.parents) {
        stack.push(parent);
      }
    }
    return seen;
  };

  /**
   * `git rev-list <rev> --not --all` 的等价物（`src-tauri/src/log.rs::orphaned_set`）。
   *
   * `--all` = 所有 ref + HEAD，所以这里把「当前分支尖端」和「HEAD」都算进覆盖集合：
   * 被丢弃的提交之所以算「谁都不认识」，正因为 reset 之后**没有任何 ref 再指着它**。
   */
  const orphanedOf = (rev: string): Set<string> => {
    if (rev === '') {
      return new Set<string>();
    }
    const anchor = match(rev);
    if (anchor === undefined) {
      return new Set<string>();
    }
    const reach = closure(anchor.hash);
    const covered = new Set<string>([...closure(state.branchTip), ...closure(state.head)]);
    const out = new Set<string>();
    for (const hash of reach) {
      if (!covered.has(hash)) {
        out.add(hash);
      }
    }
    return out;
  };

  /** 造一条新提交挂在 `parent` 之上，并把它设为 HEAD（返回新提交）。 */
  const pushCommit = (parent: string, msg: string): Commit => {
    state.seq += 1;
    const short = `n${state.seq}a${state.seq}b${state.seq}c`.slice(0, 7);
    const created: Commit = {
      hash: `${short}bb`,
      shortHash: short,
      msg,
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: `2026-11-0${(state.seq % 9) + 1}T10:00:00+08:00`,
      parents: parent === '' ? [] : [parent],
      isMerge: false,
      unpushed: true,
    };
    commits.unshift(created);
    state.head = created.hash;
    state.branchTip = created.hash;
    return created;
  };

  /** `amend` 会重写 hash：新 hash 必须落在**前 7 位**上，否则短 hash 不变、测不出回归。 */
  const rewrittenOid = (commit: Commit): { hash: string; shortHash: string } => {
    const flip = (ch: string): string => (ch === 'f' ? 'e' : 'f');
    const first = `${commit.hash.slice(0, 6)}${flip(commit.hash[6] ?? '0')}${commit.hash.slice(7)}`;
    const full = `${first.slice(0, -1)}${flip(first.slice(-1))}`;
    return { hash: full, shortHash: full.slice(0, 7) };
  };

  invokeMock.mockImplementation(async (cmd: string, args?: InvokeArgs) => {
    // 先走默认实现：它负责把这次调用记进 `mock.calls`（断言 `rev` 用得上），我们再改答案
    const value = await base(cmd, args);
    const argv = (args ?? {}) as Record<string, unknown>;
    switch (cmd) {
      case 'get_log': {
        const rev = String(argv['rev'] ?? '');
        const skip = Number(argv['skip'] ?? 0);
        const limit = Math.min(Number(argv['limit'] ?? pageSize), pageSize);
        let list: Commit[];
        if (rev === '') {
          // 全部分支：不按可达性收窄
          list = [...commits];
        } else {
          const anchor = match(rev);
          const reach = anchor === undefined ? new Set<string>() : closure(anchor.hash);
          list = commits.filter((commit) => reach.has(commit.hash));
        }
        const orphaned = orphanedOf(rev);
        const rows = list
          .slice(skip, skip + limit)
          .map((commit) => ({ ...commit, orphaned: orphaned.has(commit.hash) }));
        return {
          commits: rows,
          totalLoaded: skip + rows.length,
          hasMore: list.length > skip + rows.length,
        };
      }
      case 'reset_to': {
        const target = match(String(argv['hash'] ?? ''));
        if (target === undefined) {
          throw new Error(`假后端不认识这个提交：${String(argv['hash'] ?? '')}`);
        }
        state.head = target.hash;
        state.branchTip = target.hash;
        return undefined;
      }
      case 'commit': {
        const created = pushCommit(state.head, 'feat: 重置之后的新提交');
        return { hash: created.hash, subject: created.msg, filesCommitted: 1 };
      }
      case 'amend_message': {
        const target = byHash(String(argv['hash'] ?? '')) ?? byHash(state.head);
        if (target === undefined) {
          throw new Error('假后端没有 HEAD 可改写');
        }
        /*
         * 真 git 的 amend 是**生成一条新提交**：旧提交对象仍在（reflog 里），
         * 新提交的父与被改写的提交相同。照这个语义造，列表里那份旧提交就该原样留着。
         */
        const next: Commit = {
          ...target,
          ...rewrittenOid(target),
          msg: String(argv['message'] ?? ''),
        };
        commits.unshift(next);
        state.head = next.hash;
        state.branchTip = next.hash;
        return undefined;
      }
      case 'pull': {
        pushCommit(state.head, 'feat: 远端带来的提交 A');
        pushCommit(state.head, 'feat: 远端带来的提交 B');
        return {
          kind: 'pull',
          updatedCount: 2,
          commitCount: 2,
          message: '已更新 2 个提交',
          upstreamCreated: false,
        } satisfies SyncOutcome;
      }
      case 'refresh_repo': {
        const short = byHash(state.head)?.shortHash ?? state.head.slice(0, 7);
        return { ...(value as RepoSnapshot), headHash: short, detached: state.detached };
      }
      case 'get_refs': {
        const local: Branch[] = [
          {
            name: 'main',
            isRemote: false,
            commitHash: state.branchTip,
            upstream: 'origin/main',
            ahead: 0,
            behind: 0,
            isCurrent: true,
          },
        ];
        return { local, remote: [], tags: [] } satisfies BranchSet;
      }
      default:
        return value;
    }
  });

  return {
    mock,
    commits,
    head: () => state.head,
    tip: () => state.branchTip,
    moveHead: (fullHash: string) => {
      state.head = fullHash;
      state.branchTip = fullHash;
    },
  };
}

let fixture: Fixture;

beforeEach(() => {
  reset();
  fixture = installRevAwareGit(SHORTS);
});

/** 当前 store 里所有 `get_log` 用过的 rev（按调用顺序）。 */
function logRevs(): string[] {
  return fixture.mock.calls
    .filter((call) => call.cmd === 'get_log')
    .map((call) => String(call.args?.['rev'] ?? ''));
}

/** 走一遍重置（`resetTo` 的成功路径：refresh_repo → applyRepo → reloadLog）。 */
async function resetToRow(index: number): Promise<void> {
  await act(async () => {
    const outcome = await useAppStore.getState().resetTo(fullAt(index), 'hard');
    expect(outcome, `重置到第 ${index + 1} 行应该成功`).toBe('ok');
  });
}

/* ============================== 需求 A ============================== */

describe('需求 A · 重置到列表内已有的提交：列表不缩，只挪「当前」标记', () => {
  it('重置到列表中部（第 3 行）：条数 / 顺序 / 锚点全不动，HEAD 与「当前」落点换行', async () => {
    await openRepo();
    const before = useAppStore.getState().log.map((commit) => commit.hash);
    expect(before).toHaveLength(6);
    // 打开时：默认筛子是「当前分支」，锚点 = 当时的 HEAD
    expect(useAppStore.getState().filter?.hash).toBe(shortAt(0));

    await resetToRow(2);

    const after = useAppStore.getState();
    // 1) 一条不少、顺序不变
    expect(after.log.map((commit) => commit.hash)).toEqual(before);
    // 2) HEAD 退到重置点
    expect(after.repo?.headHash).toBe(shortAt(2));
    // 3) 查询锚点没动（这就是「不缩」的唯一机制）
    expect(after.filter?.hash).toBe(shortAt(0));
    // 4) 「当前」标记落在重置目标行，不再停在第一行
    expect(isHeadCommit(after.repo, after.branches, fullAt(2))).toBe(true);
    expect(isHeadCommit(after.repo, after.branches, fullAt(0))).toBe(false);
    // 5) 重置全过程中**没有任何一次** `get_log` 拿新 HEAD 当 rev
    //    （否则 `git log <新 HEAD>` 只走祖先链，6 条会当场缩成 4 条）
    expect(logRevs().every((rev) => rev === shortAt(0))).toBe(true);
    // 6) 被丢弃的提交仍在列表里 —— 这是「可点开详情 / 可右键找回」的前提
    expect(after.log.some((commit) => commit.hash === fullAt(0))).toBe(true);
    expect(after.log.some((commit) => commit.hash === fullAt(1))).toBe(true);
  });

  it('重置之后再 reloadLog / refreshActiveTab / 切页签往返：列表仍不缩，且不白发 get_log', async () => {
    await openRepo();
    await resetToRow(2);

    await act(async () => {
      await useAppStore.getState().reloadLog();
    });
    expect(useAppStore.getState().log).toHaveLength(6);
    expect(fixture.mock.lastArgs('get_log')?.['rev']).toBe(shortAt(0));

    await act(async () => {
      await useAppStore.getState().refreshActiveTab();
    });
    expect(useAppStore.getState().log).toHaveLength(6);
    expect(fixture.mock.lastArgs('get_log')?.['rev']).toBe(shortAt(0));

    // 切走再切回：列表不缩，且「锚点故意落后」不该触发补救查询
    const beforeSwitch = fixture.mock.count('get_log');
    act(() => {
      useAppStore.getState().setView('changes');
    });
    act(() => {
      useAppStore.getState().setView('history');
    });
    expect(useAppStore.getState().log).toHaveLength(6);
    expect(useAppStore.getState().log[0]?.hash).toBe(fullAt(0));
    expect(fixture.mock.count('get_log')).toBe(beforeSwitch);
  });

  it('重置到列表最后一行（最老那条）：列表仍 6 条，「当前」落到末行', async () => {
    await openRepo();
    await resetToRow(5);

    const after = useAppStore.getState();
    expect(after.log).toHaveLength(6);
    expect(after.repo?.headHash).toBe(shortAt(5));
    expect(isHeadCommit(after.repo, after.branches, fullAt(5))).toBe(true);
    expect(isHeadCommit(after.repo, after.branches, fullAt(0))).toBe(false);
    // 最坏情况：只有末行还在链上，其余 5 行都该被后端标成「不在任何 ref 上」
    const orphaned = after.log.filter((commit) => commit.orphaned === true);
    expect(orphaned.map((commit) => commit.hash)).toEqual([
      fullAt(0),
      fullAt(1),
      fullAt(2),
      fullAt(3),
      fullAt(4),
    ]);
  });

  it('重置到列表第一行（= 原 HEAD）：无害 —— 列表、锚点、HEAD 全不变，一条都不标「已丢弃」', async () => {
    await openRepo();
    const before = useAppStore.getState().log.map((commit) => commit.hash);
    const beforeFilter = useAppStore.getState().filter?.hash;

    await resetToRow(0);

    const after = useAppStore.getState();
    expect(after.log.map((commit) => commit.hash)).toEqual(before);
    expect(after.filter?.hash).toBe(beforeFilter);
    expect(after.repo?.headHash).toBe(shortAt(0));
    expect(isHeadCommit(after.repo, after.branches, fullAt(0))).toBe(true);
    expect(after.log.some((commit) => commit.orphaned === true)).toBe(false);
    expect(logRevs().every((rev) => rev === shortAt(0))).toBe(true);
  });

  it('重置到深处再重置回原 HEAD：列表恢复 6 条，「已丢弃」清空', async () => {
    await openRepo();
    await resetToRow(4);
    expect(useAppStore.getState().log).toHaveLength(6);
    expect(useAppStore.getState().log.filter((commit) => commit.orphaned === true)).toHaveLength(4);

    await resetToRow(0);
    const after = useAppStore.getState();
    expect(after.log).toHaveLength(6);
    expect(after.repo?.headHash).toBe(shortAt(0));
    expect(after.log.some((commit) => commit.orphaned === true)).toBe(false);
  });
});

/* ====================== 反例红线：新提交不能被藏 ====================== */

describe('反例红线 · HEAD 跑出列表后锚点必须跟上（新提交不能被藏）', () => {
  it('重置之后再提交：列表立刻切到新 HEAD 链，新提交在第 1 行', async () => {
    await openRepo();
    await resetToRow(2);

    act(() => {
      useAppStore.getState().setMsg('feat: 重置之后的新提交');
    });
    await act(async () => {
      await useAppStore.getState().commitChanges();
    });

    const after = useAppStore.getState();
    const created = fixture.head();
    expect(after.log[0]?.hash).toBe(created);
    expect(after.log.map((commit) => commit.hash)).toEqual([
      created,
      fullAt(2),
      fullAt(3),
      fullAt(4),
      fullAt(5),
    ]);
    // 锚点跟着新 HEAD 走（否则下一轮又用旧锚点查，新提交会再次消失）
    expect(after.filter?.hash).toBe(created.slice(0, 7));
    expect(after.repo?.headHash).toBe(created.slice(0, 7));
    // 被丢弃的两条确实已经不在新 HEAD 链上
    expect(after.log.some((commit) => commit.hash === fullAt(0))).toBe(false);
  });

  it('amend：列表显示改写后的提交（新 hash + 新消息）', async () => {
    await openRepo();
    const oldHead = fixture.head();

    await act(async () => {
      const outcome = await useAppStore.getState().amendMessage(oldHead, 'chore: 改写后的信息');
      expect(outcome).toBe('ok');
    });

    const after = useAppStore.getState();
    const newHead = fixture.head();
    expect(newHead).not.toBe(oldHead);
    expect(after.log[0]?.hash).toBe(newHead);
    expect(after.log[0]?.msg).toBe('chore: 改写后的信息');
    expect(after.repo?.headHash).toBe(newHead.slice(0, 7));
    expect(after.filter?.hash).toBe(newHead.slice(0, 7));
  });

  it('快进拉取：列表显示远端带回来的新提交', async () => {
    await openRepo();

    await act(async () => {
      await useAppStore.getState().syncPull();
    });

    const after = useAppStore.getState();
    const newHead = fixture.head();
    expect(after.log[0]?.hash).toBe(newHead);
    expect(after.log).toHaveLength(8);
    expect(after.repo?.headHash).toBe(newHead.slice(0, 7));
    expect(after.filter?.hash).toBe(newHead.slice(0, 7));
  });

  it('重置到**不在当前页**里的提交（更老的、没加载进来）：锚点必须对齐', async () => {
    // 假后端每页只给 3 条 → 列表里看不到第 5 行
    fixture = installRevAwareGit(SHORTS, { pageSize: 3 });
    await openRepo();
    expect(useAppStore.getState().log).toHaveLength(3);
    expect(useAppStore.getState().log.map((commit) => commit.hash)).toEqual([
      fullAt(0),
      fullAt(1),
      fullAt(2),
    ]);

    await resetToRow(4);

    const after = useAppStore.getState();
    // HEAD 不在列表里 → 锚点必须对齐（旧行为），列表按新 HEAD 重查
    expect(after.repo?.headHash).toBe(shortAt(4));
    expect(after.filter?.hash).toBe(shortAt(4));
    expect(fixture.mock.lastArgs('get_log')?.['rev']).toBe(shortAt(4));
    expect(after.log.map((commit) => commit.hash)).toEqual([fullAt(4), fullAt(5)]);
  });
});

/* ============================ 边界 ============================ */

describe('边界 · 空仓库与游离 HEAD', () => {
  it('空仓库：没有 HEAD / 没有历史 / 没有「当前分支」筛子，重置相关路径全部空转', async () => {
    fixture = installRevAwareGit([], { files: false });
    await openRepo();

    const state = useAppStore.getState();
    expect(state.repo?.headHash).toBe('');
    expect(state.log).toHaveLength(0);
    // 空仓库没有可指向的提交 → 默认筛子是 null（全部分支口径）
    expect(state.filter).toBeNull();

    await act(async () => {
      await useAppStore.getState().reloadLog();
    });
    expect(useAppStore.getState().log).toHaveLength(0);
    expect(useAppStore.getState().logLoading).toBe(false);
    // 空仓库用 null rev 查，不能拿空串去查（`git log ''` 会报错）
    expect(fixture.mock.lastArgs('get_log')?.['rev']).toBeNull();
  });

  it('游离 HEAD：筛子是 null、查询 rev 是 null（锚点逻辑根本没被调用）', async () => {
    fixture = installRevAwareGit(SHORTS, { detached: true });
    await openRepo();

    const state = useAppStore.getState();
    expect(state.repo?.detached).toBe(true);
    expect(state.filter).toBeNull();
    expect(fixture.mock.lastArgs('get_log')?.['rev']).toBeNull();
    expect(state.log.length).toBeGreaterThan(0);
    // 游离 HEAD 下没有「当前分支」，重置不会在列表内发生 —— 锚点逻辑不参与
    expect(logRevs().every((rev) => rev === '')).toBe(true);
    // 也不该凭空多出「已丢弃」（`--all` 含 HEAD，整条链都被覆盖）
    expect(state.log.some((commit) => commit.orphaned === true)).toBe(false);
  });
});

/* ============ 需求 B 的数据前提：丢弃行必须拿到 orphaned=true ============ */

describe('需求 B 的数据前提 · 被丢弃的那几行拿到 orphaned=true 且 unpushed=false', () => {
  it('重置到第 3 行：前两行 orphaned=true、unpushed 仍为 false', async () => {
    await openRepo();
    await resetToRow(2);

    const log = useAppStore.getState().log;
    const flags = log.map((commit) => ({
      hash: commit.hash,
      orphaned: commit.orphaned === true,
      unpushed: commit.unpushed,
    }));
    expect(flags).toEqual([
      // 关键：这两行 unpushed=false —— 前端若只看 unpushed 就会画成「已推送」的实心圆
      { hash: fullAt(0), orphaned: true, unpushed: false },
      { hash: fullAt(1), orphaned: true, unpushed: false },
      { hash: fullAt(2), orphaned: false, unpushed: false },
      { hash: fullAt(3), orphaned: false, unpushed: false },
      { hash: fullAt(4), orphaned: false, unpushed: false },
      { hash: fullAt(5), orphaned: false, unpushed: false },
    ]);
  });

  it('翻页接上来的更老提交也不带标记（第 2 页不能凭空多出「已丢弃」）', async () => {
    fixture = installRevAwareGit(SHORTS, { pageSize: 3 });
    await openRepo();
    await resetToRow(1);
    await act(async () => {
      await useAppStore.getState().loadMore();
    });

    const log = useAppStore.getState().log;
    expect(log.map((commit) => commit.hash)).toEqual([
      fullAt(0),
      fullAt(1),
      fullAt(2),
      fullAt(3),
      fullAt(4),
      fullAt(5),
    ]);
    // 第 2 页（3~5 行）全部是 HEAD 的祖先 → 一条都不该标
    expect(log.filter((commit) => commit.orphaned === true).map((commit) => commit.hash)).toEqual([
      fullAt(0),
    ]);
  });
});

/* ============================ 性能粗测 ============================ */

describe('性能 · 2000 条历史', () => {
  /*
   * 「已丢弃」这一档在前端只剩两处成本：
   * 1. `HistoryList` 里把 `log` 摊成 `orphanedSet`（一次 O(n)，与既有的 `pushSet` 同形）；
   * 2. 每行 `graphGeometry` 里几次 `Set.has`（常数次）。
   * 判据本身（`rev-list <rev> --not --all`）在后端，那是**一次 git 进程**，
   * 已用真仓库单独量过（见 QA 报告，不在 JS 单测范围内）。
   */
  it('2000 行：摊成 orphanedSet + 逐行 graphGeometry 的总耗时', () => {
    const count = 2000;
    const commits: Commit[] = [];
    for (let index = 0; index < count; index += 1) {
      const short = `q${String(index).padStart(6, '0')}`;
      commits.push({
        hash: `${short}aa`,
        shortHash: short,
        msg: `feat: 第 ${index} 条`,
        author: 'tianlan',
        authorEmail: 'tianlan@example.com',
        ts: '2026-10-29T10:00:00+08:00',
        parents: index + 1 < count ? [`q${String(index + 1).padStart(6, '0')}aa`] : [],
        isMerge: false,
        unpushed: false,
        orphaned: index < count / 2,
      });
    }

    const rounds = 3;
    let perRound = 0;
    for (let round = 0; round < rounds; round += 1) {
      const startedAt = performance.now();
      // ① 组件里那段等价聚合
      const orphanedSet = new Set<string>();
      for (const commit of commits) {
        if (commit.orphaned === true) {
          orphanedSet.add(commit.hash);
        }
      }
      // ② 逐行几何（含泳道线按两端判 orphaned 的那几次 Set.has）
      const rows = computeGraph(commits);
      rows.forEach((row, index) => {
        graphGeometry(
          row,
          false,
          'var(--row-bg)',
          30,
          undefined,
          rows[index - 1]?.commit.hash ?? null,
          orphanedSet,
        );
      });
      perRound += performance.now() - startedAt;
    }
    const average = perRound / rounds;
    console.log(`[perf] 2000 行 · orphanedSet + graphGeometry 平均 ${average.toFixed(2)}ms / 次`);
    expect(average).toBeLessThan(100);
  });
});


describe('已知取舍 · 判据是「HEAD 在不在列表里」，不区分「谁把 HEAD 挪回去的」', () => {
  /*
   * 下面两条**不是**需求要求的场景，但它们是同一个判据（`headInLog`）的直接后果。
   * 记在这里是为了让取舍可见：将来若有人觉得「终端里切分支后列表也该收敛」，
   * 这两条用例会立刻告诉他要动的是哪一条规则。
   */
  it('终端里把 HEAD 切到列表内的更老提交：列表保持原样，不收敛到新分支', async () => {
    await openRepo();
    // 模拟终端 `git checkout -B side <老提交>`：HEAD 与当前分支都退到第 3 行
    act(() => {
      fixture.moveHead(fullAt(2));
    });
    await act(async () => {
      await useAppStore.getState().refreshActiveTab();
    });

    const after = useAppStore.getState();
    expect(after.repo?.headHash).toBe(shortAt(2));
    // 现状：锚点故意没跟上（HEAD 在列表里），列表仍是原来那 6 条
    expect(after.filter?.hash).toBe(shortAt(0));
    expect(after.log).toHaveLength(6);
    // 「当前」标记确实挪到了第 3 行
    expect(isHeadCommit(after.repo, after.branches, fullAt(2))).toBe(true);
  });

  it('搜索态下 log 被 grep 截断到不含 HEAD 时，锚点会跟上（源码注释声明的取舍）', async () => {
    await openRepo();
    act(() => {
      // 模拟 `get_log --grep 第 6 条`：列表只剩最老那条，HEAD（第 1 行）不在其中
      const only = useAppStore.getState().log[5];
      useAppStore.setState({ q: '第 6 条', log: only === undefined ? [] : [only] });
    });

    await resetToRow(4);

    // HEAD 不在（被截断的）列表里 → `headInLog` 为假 → 锚点对齐到新 HEAD
    expect(useAppStore.getState().filter?.hash).toBe(shortAt(4));
  });
});


/* ============ applyLog 的「内容相同就不换引用」不能吃掉 orphaned ============ */

describe('applyLog 复用判据 · 标记变了必须换数组，没变必须复用', () => {
  /*
   * `applyLog` 有个性能优化：内容逐字段相同时保持旧数组引用（否则 `computeGraph`
   * 与所有行都会重算重渲，后台刷新会让列表「跳一下」）。
   * 判据里漏掉 `orphaned` 的后果很隐蔽：reset 之后 flag 从 false 翻成 true，
   * 但 hash 序列一模一样 → 判定「没变化」→ 复用旧数组 → 「已丢弃」永远不出现。
   */
  it('同一份数据再拉一次：数组引用复用（不触发整表重渲），标记保持', async () => {
    await openRepo();
    await resetToRow(2);
    const afterReset = useAppStore.getState().log;
    expect(afterReset.filter((commit) => commit.orphaned === true)).toHaveLength(2);

    await act(async () => {
      await useAppStore.getState().reloadLog();
    });
    // 内容逐字段相同 → 引用必须复用（这正是那个优化的目的）
    expect(useAppStore.getState().log).toBe(afterReset);
    expect(useAppStore.getState().log.filter((commit) => commit.orphaned === true)).toHaveLength(2);
  });

  it('标记翻了（重置回顶部）→ 必须换数组，否则「已丢弃」永远擦不掉', async () => {
    await openRepo();
    await resetToRow(2);
    const afterReset = useAppStore.getState().log;
    expect(afterReset.filter((commit) => commit.orphaned === true)).toHaveLength(2);

    await resetToRow(0);
    const afterRestore = useAppStore.getState().log;
    // hash 序列与重置后完全一样，只有 orphaned 翻了 → 必须换引用
    expect(afterRestore.map((commit) => commit.hash)).toEqual(afterReset.map((commit) => commit.hash));
    expect(afterRestore).not.toBe(afterReset);
    expect(afterRestore.some((commit) => commit.orphaned === true)).toBe(false);
  });
});
