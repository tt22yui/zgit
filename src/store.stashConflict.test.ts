// @vitest-environment jsdom
/**
 * 贮藏恢复撞车 → **进冲突视图**。
 *
 * 用户报告：「更新代码遇到冲突了，似乎不会进入编辑冲突窗口」（有时出现）。
 * 三条「更新」入口里，变基 / 合并两条本来就探中间态；坏的是第三条 ——
 * 「贮藏并更新」→ 恢复改动（`pullStashAndGo` → `syncPull` → `stashPop`）。
 *
 * 两层根因，这条用例把两层都钉住：
 * 1. **前端**：`stashPop` / `stashApply` 的 `STASH_CONFLICT` 分支是老 R-8 口径
 *    （切到变更页 + 「请在终端处理冲突」），压根没调 `refreshOpState()`；
 * 2. **后端**：`git stash pop` 撞车**不写** `MERGE_HEAD`，`op_kind` 判成 `idle`，
 *    `get_op_state` 于是空手返回 —— 前端就算探了也拿不到一个冲突文件。
 *    现在后端多一种 `unmerged` 判据（`git ls-files -u` 非空），这条用例的假后端
 *    （`unmergedOpState`）就是照它造的形状。
 *
 * 为什么在 store 层钉而不是组件层：真正的判据是「store 有没有探中间态、有没有把
 * 视图切过去」。组件测试里视图是直接 setState 摆出来的，改回旧实现也能绿。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import {
  change,
  idleOpState,
  installMockGit,
  invokeMock,
  unmergedOpState,
  type MockGit,
} from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';
import type { Stash } from './lib/types';

const REPO = 'D:/tmp/fake-repo';

const STASH: Stash = {
  index: 0,
  msg: 'WIP on main: 9b43b16 feat: ZGit 一期原型',
  branch: 'main',
  base: '9b43b16',
  ts: '2026-10-28T09:00:00+08:00',
  fileCount: 1,
};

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

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo(REPO);
  });
}

/** 把界面摆回「用户正停在变更页、仓库此刻看起来是干净的」。 */
function backToChanges(): void {
  act(() => {
    useAppStore.setState({ view: 'changes', opState: idleOpState() });
  });
}

/** 这一次的全部 toast 文案（标题 + 说明），用来断言「有没有让人去终端」。 */
function toastText(): string {
  return JSON.stringify(useAppStore.getState().toasts);
}

let mock: MockGit;

beforeEach(() => {
  reset();
  invokeMock.mockClear();
  mock = installMockGit({ stashes: [STASH], opState: unmergedOpState(['a.txt']) });
});

describe('贮藏弹出撞车 · 进冲突视图', () => {
  it('STASH_CONFLICT → view 切到 conflict，opState 带非空冲突清单', async () => {
    await openRepo();
    backToChanges();
    mock.failOnce('stash_pop', 'STASH_CONFLICT');

    await act(async () => {
      await useAppStore.getState().stashPop(0);
    });

    const state = useAppStore.getState();
    expect(state.view).toBe('conflict');
    expect(state.opState?.kind).toBe('unmerged');
    expect(state.opState?.files.length).toBeGreaterThan(0);
    expect(state.opState?.files[0]?.path).toBe('a.txt');
    expect(state.opState?.unresolved).toBe(1);
    // 这一态没有任何收尾动作：界面据此不渲染继续 / 放弃 / 跳过
    expect(state.opState?.supports).toEqual({
      continueOp: false,
      abortOp: false,
      skipOp: false,
    });
    // 它一定是被「探出来的」—— 少了这次探测，视图只能停在变更页
    expect(mock.count('get_op_state')).toBeGreaterThan(0);
  });

  it('toast 说清「贮藏未删除」+ 指向冲突视图，不再让人去终端', async () => {
    await openRepo();
    backToChanges();
    mock.failOnce('stash_pop', 'STASH_CONFLICT');

    await act(async () => {
      await useAppStore.getState().stashPop(0);
    });

    const first = useAppStore.getState().toasts[0];
    expect(first?.kind).toBe('warn');
    expect(first?.title).toContain('贮藏未删除');
    expect(`${first?.title}${first?.sub ?? ''}`).toContain('冲突视图');
    // 老文案「请在终端处理冲突」必须消失：这句话正是用户被赶出应用的证据
    expect(toastText()).not.toContain('终端');
  });

  it('贮藏不会因为撞车被删掉（真值以刷新后的列表为准）', async () => {
    await openRepo();
    backToChanges();
    mock.failOnce('stash_pop', 'STASH_CONFLICT');

    await act(async () => {
      await useAppStore.getState().stashPop(0);
    });

    // 假后端的 stash_pop 失败时不改列表；store 必须重新拉一次贮藏列表
    expect(mock.count('get_stash_list')).toBeGreaterThan(0);
    expect(useAppStore.getState().stashList).toHaveLength(1);
  });
});

describe('贮藏恢复撞车 · 同一条路', () => {
  it('stash_apply 冲突 → 同样切进冲突视图（贮藏保留着）', async () => {
    await openRepo();
    backToChanges();
    mock.failOnce('stash_apply', 'STASH_CONFLICT');

    await act(async () => {
      await useAppStore.getState().stashApply(0);
    });

    const state = useAppStore.getState();
    expect(state.view).toBe('conflict');
    expect(state.opState?.kind).toBe('unmerged');
    expect(state.opState?.files.length).toBeGreaterThan(0);
    expect(state.toasts[0]?.title).toContain('贮藏保留着');
    expect(toastText()).not.toContain('终端');
  });
});

/**
 * 退化路径：后端**没有** `unmerged` 判据（老版本 exe / 更旧的中间态实现）时报 idle。
 *
 * 这时不该硬把视图切去冲突视图 —— 那边一个文件都没有，用户只会看到一屏空白、
 * 无从下手。视图留在原处，toast 至少把「贮藏还在」说清楚。
 */
describe('退化路径 · 后端报 idle', () => {
  it('opState 是 idle 时视图不切，但 toast 照样说清贮藏未删除', async () => {
    mock = installMockGit({ stashes: [STASH] }); // 默认 opState = idle
    await openRepo();
    backToChanges();
    mock.failOnce('stash_pop', 'STASH_CONFLICT');

    await act(async () => {
      await useAppStore.getState().stashPop(0);
    });

    expect(useAppStore.getState().view).toBe('changes');
    expect(useAppStore.getState().opState?.kind).toBe('idle');
    expect(useAppStore.getState().toasts[0]?.title).toContain('贮藏未删除');
  });
});

/**
 * 「贮藏并更新」**整链**（`pullStashAndGo` → `stashCreate` → `syncPull` → `stashPop`）。
 *
 * 为什么要单独一条链级用例：`applyRepo` 末尾自己也会探中间态，所以假后端若**一开始**
 * 就报 `unmerged`，这条链早在 `stashPush` / `pull` 之后的 `applyRepo` 里就把视图切进
 * conflict 了 —— 那时把 `stashPop` 里的 `refreshOpState()` 摘掉，用例照样绿（假绿）。
 * 所以这里按**真实时序**造数据：`stash_pop` 之前一律 `idle`，抛过 `STASH_CONFLICT`
 * 之后才报 `unmerged`。也就是说：pop 之前视图必须还在变更页，之后只能靠
 * `stashPop` 自己那一次探测把它切过去。
 */
describe('「贮藏并更新」整链 · 冲突只可能来自 stash_pop 那一步', () => {
  it('stash_push → pull → stash_pop：pop 之前停在变更页，pop 之后才进冲突视图', async () => {
    mock = installMockGit({ files: [change('a.txt', false)], stashes: [] });
    await openRepo();
    backToChanges();

    /*
     * 包一层假后端：`get_op_state` 的答案取决于 `stash_pop` 有没有发生过 ——
     * 真后端就是这样（冲突是 pop 那一刻才写进 index 的）。
     * 顺带记下 `stash_pop` 那一刻的视图，用来证明「链的前半段确实没进冲突视图」。
     */
    const base = invokeMock.getMockImplementation() as
      | ((cmd: string, args?: unknown) => unknown)
      | undefined;
    let conflicted = false;
    let viewAtPop: string | null = null;
    let opKindAtPop: string | null = null;
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'stash_pop') {
        viewAtPop = useAppStore.getState().view;
        opKindAtPop = useAppStore.getState().opState?.kind ?? null;
        conflicted = true;
      }
      if (cmd === 'get_op_state') {
        return conflicted ? unmergedOpState(['a.txt']) : idleOpState();
      }
      return base === undefined ? undefined : base(cmd, args);
    });
    mock.failOnce('stash_pop', 'STASH_CONFLICT');

    await act(async () => {
      await useAppStore.getState().pullStashAndGo();
    });

    const order = invokeMock.mock.calls.map((call) => String(call[0]));
    const pushAt = order.indexOf('stash_push');
    const pullAt = order.indexOf('pull');
    const popAt = order.indexOf('stash_pop');
    expect(pushAt).toBeGreaterThanOrEqual(0);
    expect(pullAt).toBeGreaterThan(pushAt);
    expect(popAt).toBeGreaterThan(pullAt);

    // 链的前半段没有把视图切进冲突视图（否则「pop 之后进冲突」就证明不了任何事）
    expect(viewAtPop).toBe('changes');
    expect(opKindAtPop ?? 'idle').toBe('idle');

    const state = useAppStore.getState();
    expect(state.view).toBe('conflict');
    expect(state.opState?.kind).toBe('unmerged');
    expect(state.opState?.files.length).toBeGreaterThan(0);
  });
});
