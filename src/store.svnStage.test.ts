/**
 * SVN 影子暂存清单（M1）—— **store 层的四条动作**。
 *
 * ## 为什么单开一个文件
 *
 * `svnStage` 是**客户端概念**（svn 没有 index），这四个动作一条 svn 命令都不跑，
 * 只做三件事：改集合 → 用同一套规则重算两框 → 让 F 区计数跟上。
 * 它们全在 store 里、纯同步，用组件测试去覆盖反而要绕一大圈（要点行、要等 IPC mock）。
 *
 * ## 这个文件钉什么
 *
 * 1. `stageSvn` / `unstageSvn` 之后，`status.changes[].staged` **和**
 *    `status.stagedCount` / `status.unstagedCount` 三处同时正确。
 *    （回归：只重贴 `staged` 标记、把两个计数摊旧值，会让 `StatusBar` 的
 *    `countsLabel` 一直显示「已暂存 0」，直到下一次刷新才追平。）
 * 2. `stageAllSvn` **不碰冲突项**（`U`）：M1 不做冲突接管，把冲突塞进提交清单只会
 *    让后端在 commit 时回一句「remains in conflict」。
 * 3. `unstageAllSvn` 清空后一切回到「未暂存」。
 * 4. 目录行（`isDir`）不进框 —— 这条由 `svnToStatus` 保证，这里顺带锁一道。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { svnToStatus } from './lib/svnMap';
import { countsLabel } from './lib/paths';
import type { RepoSnapshot, SvnChange, SvnStatusSnapshot } from './lib/types';
import { useAppStore } from './store';

/** 一条最小可用的 `SvnChange`（只写测试关心的字段，其余给中性默认值）。 */
function change(path: string, status: string, isDir = false): SvnChange {
  return {
    path,
    item: status,
    props: '',
    revision: 7,
    status,
    staged: false,
    size: 12,
    mtimeMs: 1_700_000_000_000,
    isDir,
    treeConflicted: status === 'C',
    outOfDate: false,
    lock: null,
    conflictCopies: [],
    add: null,
    del: null,
    binary: false,
  };
}

/** 四条变更 + 一条目录行 + 一条冲突行，够覆盖分框的所有分支。 */
const RAW: SvnStatusSnapshot = {
  changes: [
    change('a.txt', 'M'),
    change('b.txt', 'M'),
    change('to-add.txt', 'A'),
    change('docs', 'M', true),
    change('conflict.txt', 'C'),
  ],
  wcVersion: '1.14.5',
  serverRevision: 7,
  pendingCount: 3,
  unversionedCount: 1,
  externalsBlocked: false,
};

/** svn 仓库概览（四个动作都按 `repo.vcs` 分流，得先有仓库）。 */
const REPO: RepoSnapshot = {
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
  worktreeClean: false,
  changeCount: 4,
  vcs: 'svn',
};

beforeEach(() => {
  useAppStore.setState({
    repo: REPO,
    // 真实流程就是这两件一起落：`refreshSvnStatus` 拿到 raw 后 `set({ svnRawStatus: raw, svnStage })`
    svnRawStatus: RAW,
    status: svnToStatus(RAW, []),
    svnStage: [],
    msg: '',
    busy: null,
    toasts: [],
  });
});

describe('SVN 影子暂存清单 · 单文件', () => {
  it('stageSvn 之后三个数一起变（标记 + 已暂存数 + 未暂存数）', () => {
    useAppStore.getState().stageSvn('a.txt');
    const status = useAppStore.getState().status;
    expect(status).not.toBeNull();
    expect(status?.changes.find((item) => item.path === 'a.txt')?.staged).toBe(true);
    // 4 个文件条目（`docs` 目录行不进框），暂存 1 条
    expect(status?.changes).toHaveLength(4);
    expect(status?.stagedCount).toBe(1);
    expect(status?.unstagedCount).toBe(3);
  });

  it('重复暂存同一条不会把它加两遍', () => {
    useAppStore.getState().stageSvn('a.txt');
    useAppStore.getState().stageSvn('a.txt');
    expect(useAppStore.getState().svnStage).toEqual(['a.txt']);
    expect(useAppStore.getState().status?.stagedCount).toBe(1);
  });

  it('unstageSvn 之后回落到未暂存，计数同步回退', () => {
    useAppStore.getState().stageSvn('a.txt');
    useAppStore.getState().unstageSvn('a.txt');
    const status = useAppStore.getState().status;
    expect(useAppStore.getState().svnStage).toEqual([]);
    expect(status?.changes.every((item) => !item.staged)).toBe(true);
    expect(status?.stagedCount).toBe(0);
    expect(status?.unstagedCount).toBe(4);
  });

  it('目录行永远不进变更列表（`svnToStatus` 的契约）', () => {
    const status = useAppStore.getState().status;
    expect(status?.changes.some((item) => item.path === 'docs')).toBe(false);
  });

  it('暂存之后 F 区文案**当场**就是「已暂存 1 · 未暂存 3」（不等下次刷新）', () => {
    /*
     * 这条是「两套算法并存」那个 bug 的唯一有效证据：
     * `StatusBar` 渲染的是 `countsLabel(status)`，它读 `status.stagedCount` /
     * `status.unstagedCount`。只重贴 `changes[].staged` 的旧实现会让这两个数保持
     * 「已暂存 0 · 未暂存 4」，用户点完暂存，底部一行字毫无反应。
     */
    expect(countsLabel(useAppStore.getState().status)).toBe('已暂存 0 · 未暂存 4');
    useAppStore.getState().stageSvn('a.txt');
    expect(countsLabel(useAppStore.getState().status)).toBe('已暂存 1 · 未暂存 3');
    useAppStore.getState().unstageSvn('a.txt');
    expect(countsLabel(useAppStore.getState().status)).toBe('已暂存 0 · 未暂存 4');
  });
});

describe('SVN 影子暂存清单 · 全部', () => {
  it('stageAllSvn 暂存除冲突项以外的全部文件', () => {
    useAppStore.getState().stageAllSvn();
    const state = useAppStore.getState();
    // `conflict.txt` 是 `C`（映射成 U）—— M1 不给暂存
    expect(state.svnStage).not.toContain('conflict.txt');
    expect(state.svnStage).toHaveLength(3);
    expect(state.status?.stagedCount).toBe(3);
    expect(state.status?.unstagedCount).toBe(1);
  });

  it('unstageAllSvn 清空清单，全部回到未暂存', () => {
    useAppStore.getState().stageAllSvn();
    useAppStore.getState().unstageAllSvn();
    const state = useAppStore.getState();
    expect(state.svnStage).toEqual([]);
    expect(state.status?.stagedCount).toBe(0);
    expect(state.status?.unstagedCount).toBe(4);
  });

  it('已暂存的不会因为再次「全部暂存」而重复入列', () => {
    useAppStore.getState().stageSvn('a.txt');
    useAppStore.getState().stageAllSvn();
    expect(useAppStore.getState().svnStage.filter((path) => path === 'a.txt')).toHaveLength(1);
  });
});

describe('SVN 提交入口 · 返回值口径（D-3 与 B 区共用）', () => {
  it('影子清单为空时点提交 → CommitOutcome 是 skip，**不是 ok**', async () => {
    /*
     * 回归：`commitSvn` 在「清单为空」时返回 `'skip'` 且**不抛错**，
     * 旧的 `commitChanges` 分支直接 `await` 完就 `return { result: 'ok' }` ——
     * D-3 会把这次什么都没发生的点击当成提交成功（清输入框、演完「入袋」动效）。
     */
    useAppStore.setState({ svnStage: [], msg: '写点什么' });
    const outcome = await useAppStore.getState().commitChanges();
    expect(outcome.result).toBe('skip');
  });

  it('提交信息为空时同样 skip（守的是 commitSvn 里那条「信息 trim 后为空」的判据）', async () => {
    useAppStore.setState({ svnStage: ['a.txt'], msg: '   ' });
    const outcome = await useAppStore.getState().commitChanges();
    expect(outcome.result).toBe('skip');
    // 清单与信息都**不该**被这次空提交动到
    expect(useAppStore.getState().svnStage).toEqual(['a.txt']);
  });
});
