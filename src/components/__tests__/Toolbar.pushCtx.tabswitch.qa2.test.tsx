// @vitest-environment jsdom
/**
 * QA 复审（第二轮）· A / A2 / C 的**独立回归** —— 不引用工程师写的同名用例。
 *
 * 这三条守的是「上下文属于哪个仓库」这条主线：
 *
 * - **A**：切标签必须刷新 `push_context`。不刷的话 `pushCtxPath` 停在别的仓库上，
 *   工具栏退回 v0.3.18 之前的旧判据 —— `needsLink` 的仓库会被写成「发布分支」，
 *   点下去走 `git push`（只会回 Everything up-to-date，关联一条都建不上）。
 *   本文件的 A 组用 `pushCtxByPath` 让 A / B 两个仓库给出**不同** state：
 *   两边答案一样时，「刷新了」和「没刷新」长得一模一样，测不出东西。
 * - **A2**：单飞（`pushCtxInFlight`）必须**按 path** 判。只按「有没有在飞」判的话，
 *   切标签撞上旧仓库在飞的请求时，新仓库这次刷新会被直接吞掉 —— 于是 A 的修复
 *   在并发下失效。这条用「A 在飞时立刻切到 B」逼出那个窗口。
 * - **C**：`pushUi.disabled` 必须真的接到 DOM 上（detached / noRemote）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { Toolbar } from '../Toolbar';
import { hideTip, TooltipLayer } from '../Tooltip';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

const A = 'D:/tmp/a';
const B = 'D:/tmp/b';

function resetStore(): void {
  useAppStore.setState({
    openTabs: [],
    activeTab: null,
    perRepo: {},
    tabMeta: {},
    menu: null,
    sel: [],
    anchor: null,
    sideQ: '',
    fold: {},
    env: 'ready',
    repo: null,
    branches: { local: [], remote: [], tags: [] },
    log: [],
    status: null,
    stashList: [],
    commitDetail: null,
    stashDetail: null,
    view: 'history',
    commit: null,
    stash: null,
    filter: null,
    q: '',
    msg: '',
    pushAfter: true,
    overlay: null,
    busy: null,
    logLoading: false,
    moreLoading: false,
    statusLoading: false,
    detailLoading: false,
    repoError: null,
    activeFile: null,
    toasts: [],
    pendingStage: null,
    committing: false,
    bgSync: null,
    previewTarget: null,
    previewRev: 0,
    chgCollapsed: { unstaged: [], staged: [] },
    pushCtx: null,
    pushCtxPath: '',
  });
}

async function openRepo(path: string): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo(path);
  });
}

function pushButton(): HTMLElement {
  const node = document.querySelector<HTMLElement>('#pushBtn');
  if (node === null) {
    throw new Error('没有 #pushBtn');
  }
  return node;
}

/** `.tl-main` 里还嵌着 `.tl-n`，所以主行动词按第一个子文本节点取。 */
function mainLabel(): string {
  return pushButton().querySelector('.tl-main')?.firstChild?.textContent ?? '';
}

/** 遍历 `push_context` 的调用记录，按顺序取出仓库路径。 */
function pushCtxCallPaths(mock: MockGit): string[] {
  return mock.calls
    .filter((call) => call.cmd === 'push_context')
    .map((call) => String(call.args?.path ?? ''));
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
  hideTip();
});

describe('A · 切标签之后推送上下文跟着换（QA 独立复跑）', () => {
  it('A(needsLink) → B(synced) → 切回 A：按钮回到「关联远端」，且重新读过上下文', async () => {
    mock = installMockGit({
      hasUpstream: false,
      ahead: 0,
      pushCtxByPath: {
        [A]: { state: 'needsLink', ahead: 0, behind: 0, upstream: 'origin/main' },
        [B]: { state: 'synced', ahead: 0, behind: 0, upstream: 'origin/main' },
      },
    });
    await openRepo(A);
    // 开 B 时 activeTab 已经是 B
    await openRepo(B);
    render(<Toolbar />);

    const before = mock.count('push_context');
    // 前提自检：B 的上下文已经落位
    expect(useAppStore.getState().pushCtxPath).toBe(B);
    expect(useAppStore.getState().pushCtx?.state).toBe('synced');

    await act(async () => {
      useAppStore.getState().switchTab(A);
    });

    // 1) 真的重新读了一次（不是靠上一份）
    expect(mock.count('push_context')).toBe(before + 1);
    expect(useAppStore.getState().pushCtxPath).toBe(A);
    expect(useAppStore.getState().pushCtx?.state).toBe('needsLink');
    // 2) 由它推出的按钮文案回到「关联远端」，色调回到 link
    expect(mainLabel()).toBe('关联远端');
    expect(pushButton().parentElement?.getAttribute('data-tone')).toBe('link');
  });

  it('切回 A 之后点主按钮：只调 set_upstream，不发 push（A 的真价值在这儿）', async () => {
    mock = installMockGit({
      hasUpstream: false,
      ahead: 0,
      pushCtxByPath: {
        [A]: { state: 'needsLink', ahead: 0, behind: 0, upstream: 'origin/main' },
        [B]: { state: 'synced', ahead: 0, behind: 0, upstream: 'origin/main' },
      },
    });
    await openRepo(A);
    await openRepo(B);
    render(<Toolbar />);

    await act(async () => {
      useAppStore.getState().switchTab(A);
    });
    expect(mainLabel()).toBe('关联远端');

    await userEvent.click(pushButton());
    // 分派错了这里会是 1 次 push、0 次 set_upstream
    expect(mock.count('set_upstream')).toBe(1);
    expect(mock.count('push')).toBe(0);
    expect(mock.lastArgs('set_upstream')?.path).toBe(A);
  });
});

describe('A2 · 单飞按 path 判（切标签撞上在飞请求时不能吞掉新的那次）', () => {
  it('A 的请求在飞时切到 B：两次 IPC 都要发出去，最终落的是 B 的那份', async () => {
    mock = installMockGit({
      hasUpstream: false,
      ahead: 0,
      pushCtxByPath: {
        [A]: { state: 'needsLink', ahead: 0, behind: 0, upstream: 'origin/main' },
        [B]: { state: 'diverged', ahead: 2, behind: 1, upstream: 'origin/main' },
      },
    });
    await openRepo(A);
    await openRepo(B);

    const before = mock.count('push_context');
    await act(async () => {
      // 手工把 activeTab 拨到 A，起一次不 await 的 loadPushCtx（= 旧仓库的请求在飞）
      useAppStore.setState({ activeTab: A });
      const inFlight = useAppStore.getState().loadPushCtx();
      // 请求还没回来就切到 B —— 这一刻 A 仍在飞
      useAppStore.setState({ activeTab: B });
      const fresh = useAppStore.getState().loadPushCtx();
      await Promise.all([inFlight, fresh]);
    });

    // 两次都要真的发出去：只按「有没有在飞」判的实现这里只会发 1 次
    expect(mock.count('push_context')).toBe(before + 2);
    expect(pushCtxCallPaths(mock).slice(-2)).toEqual([A, B]);
    // 回写只留 active 那个仓库的（A 那份被 sameRepo 挡掉）
    expect(useAppStore.getState().pushCtxPath).toBe(B);
    expect(useAppStore.getState().pushCtx?.state).toBe('diverged');
  });

  it('同一个仓库连点两次只发一次（单飞本身还在）', async () => {
    mock = installMockGit({ ahead: 2 });
    await openRepo(A);

    const before = mock.count('push_context');
    await act(async () => {
      const one = useAppStore.getState().loadPushCtx();
      const two = useAppStore.getState().loadPushCtx();
      await Promise.all([one, two]);
    });
    expect(mock.count('push_context')).toBe(before + 1);
  });
});

describe('C · 不可用的局面必须真的 disabled 到 DOM 上', () => {
  it('游离 HEAD：主按钮 disabled，且气泡仍能解释「为什么不能点」', async () => {
    mock = installMockGit({ detached: true, hasUpstream: false });
    await openRepo(A);
    render(
      <>
        <Toolbar />
        <TooltipLayer />
      </>,
    );

    expect(pushButton().hasAttribute('disabled')).toBe(true);
    /*
     * 注意 `data-disabled` 这里**不该**是 1：它只表达「没有 remote」，用于给整颗
     * 分段按钮压灰；detached 时 caret（菜单）必须保持可用，菜单项各自给原因。
     * 真正要守的是「禁用之后仍能问出为什么」—— `tip()` 的 `onMouseOver` 兜底。
     */
    expect(pushButton().parentElement?.getAttribute('data-disabled')).toBe('0');

    fireEvent.mouseOver(pushButton());
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toBeTruthy();
    }, { timeout: 2000 });
    expect(screen.getByRole('tooltip').querySelector('.ti-d')?.textContent ?? '').toContain(
      '先切回一个分支',
    );
  });

  it('没有 remote：主按钮同样 disabled（这条不能因为新判据而回退）', async () => {
    mock = installMockGit({ hasRemote: false });
    await openRepo(A);
    render(<Toolbar />);

    expect(pushButton().hasAttribute('disabled')).toBe(true);
  });

  it('正常仓库（有上游、空闲）：主按钮**不**disabled（别把可用的也禁了）', async () => {
    mock = installMockGit({ ahead: 2 });
    await openRepo(A);
    render(<Toolbar />);

    expect(pushButton().hasAttribute('disabled')).toBe(false);
  });
});

/*
 * ============ 第三轮：刷新点收敛到 `activate()` 之后的三条新风险 ============
 *
 * 工程师把 `loadPushCtx()` 从 `switchTab` / `openRepo` / 懒加载分支挪进 `activate()`
 * （`store.ts:2316`）。这是一个「一个位置覆盖五个入口」的改动，赔率最高的三种翻车方式：
 *
 * 1. **覆盖漏了** —— 打开仓库这条路径一次都不刷（`addTab` 里 `perRepo[key]` 没写好
 *    时 `activate` 会提前 return，`push_context` 就是 0 次）；
 * 2. **重复** —— 旧的散点没删干净，打开一个仓库发两次；
 * 3. **时序** —— `loadPushCtx` 读的是 `activeTab`，若在 `set()` 之前发起就会拿到上一个仓库。
 *
 * 三种都用「IPC 次数 + 每次的 path」直接断，不靠 store 里的最终状态蒙。
 */
describe('第三轮 · 打开仓库：恰好一次，且 path 是刚打开的那个', () => {
  it('开一个仓库 = 1 次 push_context，path 正确（零次说明覆盖面漏了）', async () => {
    mock = installMockGit({ ahead: 1 });
    await openRepo(A);

    expect(mock.count('push_context')).toBe(1);
    expect(pushCtxCallPaths(mock)).toEqual([A]);
    expect(useAppStore.getState().pushCtxPath).toBe(A);
  });

  it('连开两个仓库 = 各一次，且第二次拿的是第二个仓库的 path（不是上一个）', async () => {
    mock = installMockGit({
      hasUpstream: false,
      ahead: 0,
      pushCtxByPath: {
        [A]: { state: 'needsLink', upstream: 'origin/main', ahead: 0, behind: 0 },
        [B]: { state: 'synced', upstream: 'origin/main', ahead: 0, behind: 0 },
      },
    });
    await openRepo(A);
    await openRepo(B);

    expect(mock.count('push_context')).toBe(2);
    expect(pushCtxCallPaths(mock)).toEqual([A, B]);
    expect(useAppStore.getState().pushCtxPath).toBe(B);
    expect(useAppStore.getState().pushCtx?.state).toBe('synced');
    expect(useAppStore.getState().activeTab).toBe(B);
  });
});

describe('第三轮 · 关掉当前标签落到邻居（上一轮那个洞）', () => {
  it('closeTab(B) → activeTab=A、上下文跟着换、按钮回到「关联远端」、点击只 set_upstream', async () => {
    mock = installMockGit({
      hasUpstream: false,
      ahead: 0,
      pushCtxByPath: {
        [A]: { state: 'needsLink', upstream: 'origin/main', ahead: 0, behind: 0 },
        [B]: { state: 'synced', upstream: 'origin/main', ahead: 0, behind: 0 },
      },
    });
    await openRepo(A);
    await openRepo(B);
    render(<Toolbar />);
    expect(mainLabel()).toBe('推送');

    const before = mock.count('push_context');
    await act(async () => {
      useAppStore.getState().closeTab(B);
    });

    expect(useAppStore.getState().activeTab).toBe(A);
    expect(useAppStore.getState().pushCtxPath).toBe(A);
    expect(mock.count('push_context')).toBe(before + 1);
    expect(useAppStore.getState().pushCtx?.state).toBe('needsLink');
    expect(mainLabel()).toBe('关联远端');

    await userEvent.click(pushButton());
    expect(mock.count('set_upstream')).toBe(1);
    expect(mock.count('push')).toBe(0);
    expect(mock.lastArgs('set_upstream')?.path).toBe(A);
  });
});

describe('第三轮 · 快速连切不能堆积 / 不能被前面的覆盖', () => {
  it('A→B→A→B 连切：最终说的是最后一个仓库，且每次刷新都指向当时激活的那个', async () => {
    mock = installMockGit({
      hasUpstream: false,
      ahead: 0,
      pushCtxByPath: {
        [A]: { state: 'needsLink', upstream: 'origin/main', ahead: 0, behind: 0 },
        [B]: { state: 'diverged', upstream: 'origin/main', ahead: 2, behind: 1 },
      },
    });
    await openRepo(A);
    await openRepo(B);
    const opened = mock.count('push_context');
    expect(opened).toBe(2);

    await act(async () => {
      // 中间不 await：模拟用户连点四张标签
      useAppStore.getState().switchTab(A);
      useAppStore.getState().switchTab(B);
      useAppStore.getState().switchTab(A);
      useAppStore.getState().switchTab(B);
      // 等到最后一个请求也落地
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const calls = pushCtxCallPaths(mock);
    // 每次刷新都指向「当时激活的仓库」：不允许出现查 A 却写着 B 的 path
    expect(calls.slice(0, 2)).toEqual([A, B]);
    expect(calls.length).toBeLessThanOrEqual(2 + 4);
    expect(calls.every((path) => path === A || path === B)).toBe(true);
    // 实测次数（写死在断言里，避免「不堆积」变成一句空话）
    expect(calls.length).toBe(6);
    // 最终状态由最后一个激活的仓库决定（前面的迟到响应不能把它盖回去）
    expect(useAppStore.getState().activeTab).toBe(B);
    expect(useAppStore.getState().pushCtxPath).toBe(B);
    expect(useAppStore.getState().pushCtx?.state).toBe('diverged');
  });
});

describe('第三轮 · 强制推送菜单项在「跟上上游」的仓库里可用', () => {
  it('state=ahead（context 现在会给出这个态）→ 菜单项可点，且标题是通用说明', async () => {
    mock = installMockGit({
      ahead: 2,
      pushCtx: { state: 'ahead', upstream: 'fork/main', targetBranch: 'main', ahead: 2, behind: 0 },
    });
    await openRepo(A);
    render(<Toolbar />);

    await userEvent.click(document.querySelector<HTMLElement>('#pushMenuBtn') as HTMLElement);
    const menu = document.querySelector<HTMLElement>('.menu.menu-tool');
    const row = Array.from(menu?.querySelectorAll<HTMLElement>('.menu-item') ?? []).find((item) =>
      (item.textContent ?? '').includes('强制推送'),
    );
    expect(row).toBeDefined();
    expect(row?.hasAttribute('disabled')).toBe(false);
    // 不是「这条分支已被删除，重新发布即可」那句（上一轮 upstreamDeleted 会命中它）
    expect(row?.getAttribute('data-tip') ?? '').toContain('用本地覆盖远端');
  });
});
