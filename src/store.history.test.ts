// @vitest-environment jsdom
/**
 * 「提交后切回历史，列表不更新」的回归用例（问题 2）。
 *
 * 根因：默认筛选器「当前分支」在创建时把 HEAD 哈希快照进 `filter.hash`，
 * 写操作后 HEAD 前移但没人同步它，于是 `get_log` 一直拿旧 rev 查。
 *
 * 覆盖：
 * 1. 提交后 `currentRev` 用**新** head（断言 `get_log` 收到的 `rev`）；
 * 2. 按 tag 筛选保留筛选器自己的哈希；按分支筛选改用 refs 里的**活哈希**
 *    （分支被 amend/rebase 后，旧快照会变成仓库里不存在的幽灵对象）；
 * 3. 并发 `reloadLog` 只发一次请求（单飞）；
 * 4. 切回历史时若 head 变了会补一次刷新，且加载期间不清空 `log`。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, waitFor } from '@testing-library/react';
import type { InvokeArgs } from '@tauri-apps/api/core';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { change, installMockGit, invokeMock, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { isHeadCommit, useAppStore } from './store';
import type { Commit, RepoSnapshot } from './lib/types';

let mock: MockGit;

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
    commitSel: [],
    commitAnchor: null,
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

/** 打开假仓库；`filter` 会变成 `{ short: 'current', hash: HEAD }`。 */
async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/** 把「当前分支」筛选器弄旧（模拟 HEAD 已前移但快照没跟上）。 */
function staleCurrentFilter(): void {
  const state = useAppStore.getState();
  const repo = state.repo as RepoSnapshot;
  act(() => {
    useAppStore.setState({
      repo: { ...repo, headHash: 'newhead1234' },
      filter: { kind: 'local', name: 'main', hash: '9b43b16aa', short: 'current' },
    });
  });
}

beforeEach(() => {
  reset();
  mock = installMockGit({ files: [change('src/a.ts', true)] });
});

describe('currentRev · 「当前分支」跟着实时 HEAD 走', () => {
  it('提交后 `get_log` 收到的是新 head，而不是创建筛选器时的旧快照', async () => {
    await openRepo();
    // 新标签的默认筛选器：当前分支 + 旧 HEAD（`headHash` 与后端同形，是 7 位短 hash）
    expect(useAppStore.getState().filter).toMatchObject({ short: 'current', hash: '9b43b16' });

    act(() => {
      useAppStore.getState().setMsg('feat: 新提交');
    });
    await act(async () => {
      await useAppStore.getState().commitChanges();
    });

    // 提交后 HEAD 前移，筛选器快照也跟着同步（`headHash` 是短 hash，与后端同形）
    expect(useAppStore.getState().repo?.headHash).toBe('newcomm');
    expect(useAppStore.getState().filter?.hash).toBe('newcomm');
    // 关键断言：最后一次 get_log 的 rev 是新提交，否则新提交永远查不到
    expect(mock.lastArgs('get_log')?.['rev']).toBe('newcomm');
  });

  it('按 tag 筛选时 rev 用 tag 指向的提交；按分支筛选时用 refs 里的活哈希', async () => {
    await openRepo();

    // tag 不在 refs 里（被删 / 强推掉）：仍以筛选器记的那个提交为准，语义不突变
    act(() => {
      useAppStore.setState({ filter: { kind: 'tag', name: 'v1.0', hash: 'taghash0000' } });
    });
    await act(async () => {
      await useAppStore.getState().reloadLog();
    });
    expect(mock.lastArgs('get_log')?.['rev']).toBe('taghash0000');

    /*
     * 分支是「活引用」：`filter.hash` 只是点它那一刻的快照。这里把快照弄成一个
     * 早已不在仓库里的哈希（真机现场：main 被 amend/rebase 过），rev 必须回到
     * refs 里的活哈希 —— 否则每次刷新都是 `git log <幽灵>` → 128 → 弹
     * 「部分数据刷新失败」，而且永远不自愈。
     */
    act(() => {
      useAppStore.setState({
        filter: { kind: 'local', name: 'main', hash: 'ghosthash' },
      });
    });
    await act(async () => {
      await useAppStore.getState().reloadLog();
    });
    // refs 里是后端 `for-each-ref` 给的完整哈希（7 位短 hash 是 repo 快照的口径）
    expect(mock.lastArgs('get_log')?.['rev']).toBe('9b43b16aa');
    // 锚点同步到活哈希：可达集合高亮 / 选择框展示都读它
    expect(useAppStore.getState().filter?.hash).toBe('9b43b16aa');

    // `applyRepo` 只同步 `short === 'current'`，显式分支筛选不许被 HEAD 改
    const repo = useAppStore.getState().repo as RepoSnapshot;
    act(() => {
      useAppStore.getState().applyRepo({ ...repo, headHash: 'anotherhead' });
    });
    expect(useAppStore.getState().filter?.hash).toBe('9b43b16aa');
  });

  it('筛选的分支被删掉后，rev 退回 HEAD（不再拿死哈希反复失败）', async () => {
    await openRepo();

    act(() => {
      useAppStore.setState({
        branches: { local: [], remote: [], tags: [] },
        filter: { kind: 'local', name: 'gone-branch', hash: 'ghosthash' },
      });
    });
    await act(async () => {
      await useAppStore.getState().reloadLog();
    });
    expect(mock.lastArgs('get_log')?.['rev']).toBe(useAppStore.getState().repo?.headHash);
  });
});

describe('full 刷新 · 外部 HEAD 前进后的补查', () => {
  /** 让 `refresh_repo` 报一个「已经前进」的 HEAD（模拟终端里刚提交完）。 */
  function moveHeadExternally(next: string): void {
    const base = invokeMock.getMockImplementation();
    if (base === undefined) {
      throw new Error('mock 未安装');
    }
    invokeMock.mockImplementation(async (cmd: string, args?: InvokeArgs) => {
      if (cmd === 'refresh_repo') {
        const snapshot = (await base(cmd, args)) as RepoSnapshot;
        return { ...snapshot, headHash: next };
      }
      return base(cmd, args);
    });
  }

  it('applyRepo 发现 HEAD 变了 → 用新 head 补一次 get_log', async () => {
    await openRepo();
    // 打开时的 full：`rev` 是当时的 HEAD 快照
    expect(mock.lastArgs('get_log')?.['rev']).toBe('9b43b16');

    moveHeadExternally('external1');
    await act(async () => {
      await useAppStore.getState().refreshActiveTab();
    });

    // 第一页仍用旧 head（设计如此：不阻塞历史先落地），但必须补一页新的
    await waitFor(() => {
      const revs = mock.calls
        .filter((call) => call.cmd === 'get_log')
        .map((call) => call.args?.['rev']);
      expect(revs).toContain('external1');
    });
    // 筛选器也跟着对齐，下一轮切页签不会白刷
    expect(useAppStore.getState().filter?.hash).toBe('external1');
  });

  it('HEAD 没变时不补第二次查询', async () => {
    await openRepo();
    const before = mock.count('get_log');

    await act(async () => {
      await useAppStore.getState().refreshActiveTab();
    });

    expect(mock.count('get_log')).toBe(before + 1);
  });
});

describe('reloadLog · 单飞与切页签兜底', () => {
  it('同一份查询并发两次只发一次 get_log，且 logLoading 不被卡住', async () => {
    await openRepo();
    const before = mock.count('get_log');

    await act(async () => {
      const state = useAppStore.getState();
      const first = state.reloadLog();
      const second = state.reloadLog();
      await Promise.all([first, second]);
    });

    expect(mock.count('get_log')).toBe(before + 1);
    expect(useAppStore.getState().logLoading).toBe(false);
  });

  it('切回历史时 head 变了 → 补一次刷新，且不清空现有列表', async () => {
    await openRepo();
    act(() => {
      useAppStore.getState().setView('changes');
    });
    staleCurrentFilter();
    const beforeLog = useAppStore.getState().log;
    expect(beforeLog.length).toBeGreaterThan(0);
    const before = mock.count('get_log');

    act(() => {
      useAppStore.getState().setView('history');
    });

    // 加载期间保留旧行（不清空、不闪白）
    expect(useAppStore.getState().log).toBe(beforeLog);
    expect(mock.count('get_log')).toBe(before + 1);
    expect(mock.lastArgs('get_log')?.['rev']).toBe('newhead1234');

    await waitFor(() => {
      expect(useAppStore.getState().logLoading).toBe(false);
    });
  });

  it('刷新成功后把筛选器的快照哈希对齐到新 head：再切页签不会重复刷新', async () => {
    await openRepo();
    act(() => {
      useAppStore.getState().setView('changes');
    });
    staleCurrentFilter();
    const before = mock.count('get_log');

    act(() => {
      useAppStore.getState().setView('history');
    });
    await waitFor(() => {
      expect(useAppStore.getState().logLoading).toBe(false);
    });

    // 自愈：筛选器只剩「语义」（当前分支），哈希已对齐到新 HEAD
    const filter = useAppStore.getState().filter;
    expect(filter?.hash).toBe('newhead1234');
    expect(filter).toMatchObject({ kind: 'local', name: 'main', short: 'current' });

    // 再切一轮：条件已不成立 → 不该再发一次同样的查询
    act(() => {
      useAppStore.getState().setView('changes');
    });
    act(() => {
      useAppStore.getState().setView('history');
    });
    expect(mock.count('get_log')).toBe(before + 1);
  });

  it('head 没变时不补刷新（切页签不打多余的 get_log）', async () => {
    await openRepo();
    act(() => {
      useAppStore.getState().setView('changes');
    });
    const before = mock.count('get_log');

    act(() => {
      useAppStore.getState().setView('history');
    });

    expect(mock.count('get_log')).toBe(before);
  });
});

/**
 * 重置回列表内的提交：**列表不缩、锚点不动、只有 HEAD 标记换行**。
 *
 * 用户原话：「我重置后，历史列表不需要大动，只是把当前位置退到我重置的那个地方。」
 * 之前的做法是 `currentRev` 实时取 `repo.headHash`，hard reset 从 merge 提交退到
 * `530fbe5` 之后 `git log <新 HEAD>` 只走祖先链，15 条立刻缩成 4 条 —— 被丢弃的提交
 * 连看都看不到，用户彻底失去空间感。
 *
 * 现在的口径（见 `store.ts::currentRev` / `headInLog`）：锚点（`filter.hash`）与 HEAD
 * 位置解耦 —— HEAD 退回列表里时钉住锚点，只有「当前」竖条/徽标换成目标行；
 * HEAD 跑出列表（提交 / amend / 切分支 / 重置到列表外）时照样对齐，新提交不能藏。
 */
describe('resetTo · 重置回列表内的提交：列表不缩，只挪「当前」标记', () => {
  /** 每条提交的前 7 位（= 短 hash）。必须互不相同，否则前缀判定会撞车。 */
  const SHORTS = ['9b43b16', '21f0e08', 'e73d7aa', '5c1d2f4', '7a8b9c0', 'd1e2f3a'];

  /** 6 条线性提交（`[0]` 最新），形状与 `git log` 一致：parents 指向下一条。 */
  function linearLog(): Commit[] {
    return SHORTS.map((short, index) => ({
      hash: `${short}aa`,
      shortHash: short,
      msg: `feat: 第 ${index + 1} 条提交`,
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: `2026-10-2${9 - index}T10:00:00+08:00`,
      parents: index + 1 < SHORTS.length ? [`${SHORTS[index + 1]}aa`] : [],
      isMerge: false,
      unpushed: false,
    }));
  }

  /** 短 hash 与完整 hash 的前缀比较（`repo.headHash` 是 7 位、`log[].hash` 是完整 hash）。 */
  function samePrefix(a: string, b: string): boolean {
    if (a === '' || b === '') {
      return false;
    }
    const len = Math.min(a.length, b.length);
    return a.slice(0, len) === b.slice(0, len);
  }

  let commits: Commit[] = [];
  let headIndex = 0;

  /**
   * 装一个**会真的重置**、且 `get_log` 按 `git log <rev>` 语义作答的假后端。
   *
   * 默认的 `gitMock` 里 `reset_to` 不改状态、`get_log` 完全忽略 `rev` ——
   * 拿它测「重置后列表会不会缩水」是测不出来的（列表永远不会变短，用例形同虚设）。
   * 这里补上两件事：
   * 1. `reset_to` 移动「HEAD 指针」（`headIndex`），`refresh_repo` / `get_refs` 跟着报；
   * 2. `get_log` 只返回 `rev` 及其祖先，且**每页固定 3 条**（制造「还有更多」的场景）。
   */
  function installResetableGit(): void {
    commits = linearLog();
    headIndex = 0;
    mock = installMockGit({ log: commits, files: [change('src/a.ts', true)] });
    const base = invokeMock.getMockImplementation();
    if (base === undefined) {
      throw new Error('mock 未安装');
    }
    invokeMock.mockImplementation(async (cmd: string, args?: InvokeArgs) => {
      // 先走默认实现（它同时负责把这次调用记进 `calls`，`lastArgs` 才读得到），再按需改答案
      const value = await base(cmd, args);
      const argv = (args ?? {}) as Record<string, unknown>;
      switch (cmd) {
        case 'reset_to': {
          const target = commits.findIndex((commit) => samePrefix(commit.hash, String(argv['hash'] ?? '')));
          if (target < 0) {
            throw new Error(`假后端不认识这个提交：${String(argv['hash'] ?? '')}`);
          }
          headIndex = target;
          return undefined;
        }
        case 'refresh_repo': {
          // 与真后端同形：`headHash` 是 `rev-parse --short HEAD` 的 7 位短 hash
          return { ...(value as RepoSnapshot), headHash: commits[headIndex]?.shortHash ?? '' };
        }
        case 'get_refs':
          // 重置改的是当前分支指向 → 分支集合必须跟着报新 HEAD（「当前」竖条读的就是它）
          return {
            local: [
              {
                name: 'main',
                isRemote: false,
                commitHash: commits[headIndex]?.hash ?? '',
                upstream: 'origin/main',
                ahead: 0,
                behind: 0,
                isCurrent: true,
              },
            ],
            remote: [],
            tags: [],
          };
        case 'get_log': {
          const rev = String(argv['rev'] ?? '');
          const skip = Number(argv['skip'] ?? 0);
          // 假后端自己定页大小（3 条），才能造出「还有下一页」
          const limit = Math.min(Number(argv['limit'] ?? 3), 3);
          const start = rev === '' ? 0 : commits.findIndex((commit) => samePrefix(commit.hash, rev));
          const rest = start < 0 ? [] : commits.slice(start);
          const rows = rest.slice(skip, skip + limit);
          return {
            commits: rows,
            totalLoaded: skip + rows.length,
            hasMore: rest.length > skip + rows.length,
          };
        }
        default:
          return value;
      }
    });
  }

  it('列表条数不变、锚点不变、headHash 变了、标记落到重置目标行；切页签 / 刷新 / 翻页都不缩', async () => {
    installResetableGit();
    await openRepo();
    // 打开时：首屏一页 3 条，锚点 = 当时的 HEAD
    expect(useAppStore.getState().log).toHaveLength(3);
    expect(useAppStore.getState().filter?.hash).toBe(SHORTS[0]);

    // 退到列表里的第 3 条（模拟 hard reset 回 merge 之前那个提交）
    await act(async () => {
      const outcome = await useAppStore.getState().resetTo(`${SHORTS[2]}aa`, 'hard');
      expect(outcome).toBe('ok');
    });

    const after = useAppStore.getState();
    // 1) HEAD 真的退到了重置点
    expect(after.repo?.headHash).toBe(SHORTS[2]);
    // 2) 查询锚点**没动**（还是重置前的 HEAD）
    expect(after.filter?.hash).toBe(SHORTS[0]);
    // 3) 列表一条不少：被丢弃的提交还在，仍可点开看详情
    expect(after.log).toHaveLength(3);
    expect(after.log.some((commit) => commit.hash === `${SHORTS[0]}aa`)).toBe(true);
    // 4) 重拉历史用的是锚点，不是新 HEAD（这正是「缩水」的唯一入口）
    expect(mock.lastArgs('get_log')?.['rev']).toBe(SHORTS[0]);
    // 5) 「当前」标记落到重置目标行 —— `HistoryList` 的竖条与徽标都用 isHeadCommit 判
    expect(isHeadCommit(after.repo, after.branches, `${SHORTS[2]}aa`)).toBe(true);
    expect(isHeadCommit(after.repo, after.branches, `${SHORTS[0]}aa`)).toBe(false);

    // 6) 切到「变更」再切回「历史」：列表不缩，且不该为「锚点故意落后」白打一次 get_log
    const beforeSwitch = mock.count('get_log');
    act(() => {
      useAppStore.getState().setView('changes');
    });
    act(() => {
      useAppStore.getState().setView('history');
    });
    expect(useAppStore.getState().log).toHaveLength(3);
    expect(mock.count('get_log')).toBe(beforeSwitch);

    // 7) 点刷新（full 路径）：rev 仍取锚点，列表还是那一页
    await act(async () => {
      await useAppStore.getState().refreshActiveTab();
    });
    expect(useAppStore.getState().log).toHaveLength(3);
    expect(mock.lastArgs('get_log')?.['rev']).toBe(SHORTS[0]);

    // 8) 继续翻页：skip 从锚点算，接上的是老链的后 3 条（不会跳到新 HEAD 的祖先链）
    await act(async () => {
      await useAppStore.getState().loadMore();
    });
    expect(useAppStore.getState().log).toHaveLength(6);
    expect(mock.lastArgs('get_log')?.['rev']).toBe(SHORTS[0]);
    expect(mock.lastArgs('get_log')?.['skip']).toBe(3);
  });

  /**
   * 「详情对着列表外的提交渲染」这条路径到底存不存在 —— 我一开始以为是「换链后选中态保留」，
   * 实测**不是**：`applyLog` 的 AC-1 会在选中项离开新列表时重选首行（下面的断言钉住它）。
   *
   * 所以真正能进入「详情里的提交不在 `log`」的入口只有**直接选中列表外的 hash**：
   * 详情面板里点「父提交」跳到更老的、还没加载出来的提交。那条路径上 `listEntry` 命中不了，
   * 唯一的判据就是后端 `get_commit_detail` 自己带的 `orphaned`
   * （渲染侧见 `components/__tests__/DetailPanel.test.tsx`）。
   */
  it('换链不会留下「列表外的选中态」：AC-1 会把选中项重选到新列表首行', async () => {
    installResetableGit();
    await openRepo();
    // 先选中第一行 —— 重置之后它就是「被摘下来」的那条
    await act(async () => {
      await useAppStore.getState().selectCommit(`${SHORTS[0]}aa`);
    });
    await act(async () => {
      await useAppStore.getState().resetTo(`${SHORTS[2]}aa`, 'hard');
    });
    // 重置后列表还宽（锚点没动），选中的那条仍在列表里 —— 详情有 listEntry 可用
    expect(useAppStore.getState().log.some((commit) => commit.hash === `${SHORTS[0]}aa`)).toBe(true);

    // 用户点选择器里的「当前分支」→ 锚点重建为 HEAD，列表变回窄视图
    act(() => {
      useAppStore.getState().setFilter({
        kind: 'local',
        name: 'main',
        hash: `${SHORTS[2]}`,
        short: 'current',
      });
    });
    await waitFor(() => {
      expect(useAppStore.getState().log.some((commit) => commit.hash === `${SHORTS[0]}aa`)).toBe(
        false,
      );
    });
    // 关键：选中态被重选成新列表首行（= 重置目标），而不是留在列表外那条上
    const after = useAppStore.getState();
    expect(after.commit).toBe(`${SHORTS[2]}aa`);
    expect(after.log.some((commit) => commit.hash === after.commit)).toBe(true);
  });

  it('HEAD 跑到列表外（提交 / amend / 切分支）→ 锚点照样对齐，新提交不能被藏起来', async () => {
    await openRepo();
    const repo = useAppStore.getState().repo as RepoSnapshot;

    act(() => {
      useAppStore.getState().applyRepo({ ...repo, headHash: 'brandnew' });
    });
    // 新 HEAD 不在列表里 → 锚点跟上去（旧行为，提交/amend 的回归红线）
    expect(useAppStore.getState().filter?.hash).toBe('brandnew');

    await act(async () => {
      await useAppStore.getState().reloadLog();
    });
    expect(mock.lastArgs('get_log')?.['rev']).toBe('brandnew');
  });
});
