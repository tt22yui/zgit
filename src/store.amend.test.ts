// @vitest-environment jsdom
/**
 * amend 之后「未推送」状态不对 —— **回归用例**（v0.3.9，计划第 15 条）。
 *
 * ## 用户报的现象
 *
 * 改一条**已推送**提交的提交信息（amend）之后，历史列表里那条提交不再显示「未推送」，
 * 整页看起来像全都推过了。可实际上 amend 会重写提交，本地和远端已经分叉。
 *
 * ## 根因
 *
 * `amendMessage` 成功后只做了 `reloadRefs / reloadLog / refreshStatus`，
 * **没有重拉仓库概览** —— `repo.headHash` 还停在旧值。而默认筛选是
 * `{ short: 'current', hash: repo.headHash }`，于是：
 *
 * - 前端拿**旧** hash 去请求 log；
 * - 后端 `mark_unpushed` 是按**分支名**算的新 hash 集合；
 *
 * 两边对不上，那条提交就被判成「已推送」。
 *
 * ## 这个文件钉什么
 *
 * 1. amend 之后 `repo.headHash` 必须**跟着换**（概览被重拉）；
 * 2. 列表首条必须**立刻**变 `unpushed`（不是等下一次刷新）。
 *
 * 假后端配合改了 `amend_message`（重写 hash + 打 unpushed 标记），
 * 因为真实 git 的 amend 本来就会换 hash —— 不改的话这类回归永远测不出来。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { installMockGit, type MockGit } from './test/gitMock';
import { cloneDefaults } from './lib/prefs';
import { useAppStore } from './store';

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
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

beforeEach(() => {
  reset();
});

describe('amendMessage · 已推送的 HEAD 被改写后必须立刻变未推送', () => {
  it('headHash 跟着换、首条变 unpushed', async () => {
    // 有上游、领先 0、且没有任何提交被标未推送 → 打开时是「全部已推送」
    mock = installMockGit({ hasUpstream: true, ahead: 0, unpushed: [] });
    await openRepo();

    const before = useAppStore.getState();
    const head = before.log[0];
    expect(head).toBeDefined();
    // 前提：改之前这条是**已推送**的（否则这条用例证明不了任何事）
    expect(head?.unpushed).toBe(false);
    const oldHeadHash = before.repo?.headHash ?? '';
    expect(oldHeadHash).not.toBe('');

    await act(async () => {
      const outcome = await useAppStore.getState().amendMessage(head?.hash ?? '', 'feat: 换个标题');
      expect(outcome).toBe('ok');
    });

    const after = useAppStore.getState();
    // 1) 概览被重拉：headHash 换成了新提交
    expect(after.repo?.headHash).not.toBe(oldHeadHash);
    // 2) 列表首条立刻是未推送（旧实现这里会是 false —— 正是这个 bug）
    expect(after.log[0]?.unpushed).toBe(true);
    /*
     * 2.5) 真正的机制（QA 补）：重拉历史时用的是**新** headHash。
     *
     * 上面那条 `unpushed` 断言其实**区分不出**新旧实现 —— 假后端的 `get_log` 是按
     * 「未推送标记集合」算 unpushed 的，amend 本身就把新 hash 打进了标记集合，
     * 所以哪怕前端还在拿旧 hash 去查，列表首条照样是 unpushed（我实测过）。
     * 真正失效的是「查询用的 rev」：`currentRev()` 取 `repo.headHash`，
     * headHash 不刷新的话它一直是旧值 —— 真实后端按旧 commit 查 log，
     * 新提交根本不在结果里。所以这里直接钉住请求参数。
     */
    expect(mock.lastArgs('get_log')?.['rev']).toBe(after.repo?.headHash);
    // 3) 真的打到了后端，且消息是新写的那句
    expect(mock.count('amend_message')).toBe(1);
    expect(after.log[0]?.msg).toBe('feat: 换个标题');
  });

  it('消息没变也照样重拉概览（不改文案只改作者这类场景同样要刷新）', async () => {
    mock = installMockGit({ hasUpstream: true, ahead: 0, unpushed: [] });
    await openRepo();

    const visitsBefore = mock.count('refresh_repo');
    const head = useAppStore.getState().log[0];
    await act(async () => {
      await useAppStore.getState().amendMessage(head?.hash ?? '', head?.msg ?? '');
    });

    // 只要 amend 真的执行了，概览就必须重拉
    // （不能用 headHash 差异当证据：mock 的 amend 不改 hash，且 headHash 是 7 位短 hash，
    //  与 `head.hash` 的完整哈希形状不同，比了也说明不了「重拉过」）
    expect(mock.count('refresh_repo')).toBeGreaterThan(visitsBefore);
  });
});
