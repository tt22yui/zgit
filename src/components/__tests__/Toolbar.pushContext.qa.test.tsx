// @vitest-environment jsdom
/**
 * 推送上下文驱动的按钮文案 / 可点性（v0.3.18 · QA）。
 *
 * 这四个用例守的是**判定表与按钮之间的连线**，不是 `derivePushUi` 本身
 * （那张表在 `lib/pushUi.test.ts` 里逐行测过）。所以断言方式刻意换了一套：
 *
 * - 对「点下去发生了什么」一律断言**调用参数**（`lastArgs('set_upstream')`、
 *   `count('push')`），不断言 store 里的状态 —— 假后端顺手算对的状态会让用例在
 *   坏实现下也绿（见 `ai/02-lessons.md` 里 amend 那条）；
 * - 对「界面写了什么」断言 `.ti-t`（主行）而不是整段 `textContent`：
 *   后者是子串匹配，「推送」二字在「一键推送」「强制推送」里都有。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { ModalHost } from '../Modal';
import { StatusBar } from '../StatusBar';
import { Toolbar } from '../Toolbar';
import { TooltipLayer } from '../Tooltip';
import { installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';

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
    // v0.3.18
    pushCtx: null,
    pushCtxPath: '',
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/** 按 id 取控件：主按钮的可读名字里带「推送」，caret 的 `aria-label` 也带，没法用 role 区分。 */
function byId(id: string): HTMLElement {
  const node = document.querySelector(`#${id}`);
  if (node === null) {
    throw new Error(`没有 #${id}`);
  }
  return node as HTMLElement;
}

function renderAll(withStatusBar = false): void {
  render(
    <>
      <Toolbar />
      {withStatusBar ? <StatusBar /> : null}
      <ModalHost />
      <TooltipLayer />
    </>,
  );
}

let mock: MockGit;

beforeEach(() => {
  resetStore();
});

describe('v0.3.18 · 推送按钮按 push_context 分流', () => {
  it('needsLink → 「关联远端」+ data-tone="link"，点它只调 set_upstream、不发 push', async () => {
    mock = installMockGit({ ahead: 0, pushCtx: { state: 'needsLink', ahead: 0, behind: 0 } });
    await openRepo();

    renderAll();
    const push = byId('pushBtn');
    expect(push.querySelector('.tl-main')?.textContent).toBe('关联远端');
    // 副标题写的是那条**将要关联上的**上游，不是本地分支名
    expect(push.querySelector('.tl-cap')?.textContent).toBe('origin/main');
    // 色调挂在整颗 `.tool-split` 上（CSS 靠它上强调色）
    expect(push.parentElement?.getAttribute('data-tone')).toBe('link');

    await userEvent.click(push);
    await waitFor(() => {
      expect(mock.count('set_upstream')).toBe(1);
    });
    // 核心断言：走的是「建关联」，不是「推一次」
    expect(mock.count('push')).toBe(0);
    expect(mock.lastArgs('set_upstream')?.['path']).toBe('D:/tmp/fake-repo');
  });

  it('newBranch → 「发布分支」，副标题是本地分支名且不显示数字', async () => {
    mock = installMockGit({ ahead: 2, hasUpstream: false });
    await openRepo();

    renderAll();
    const push = byId('pushBtn');
    expect(push.querySelector('.tl-main')?.textContent).toBe('发布分支');
    expect(push.querySelector('.tl-cap')?.textContent).toBe('main');
    expect(push.querySelector('.tl-n')).toBeNull();
  });

  it('rewrite.source="push" → 按钮仍写「推送」，状态栏出现「强推过」', async () => {
    mock = installMockGit({
      ahead: 0,
      pushCtx: {
        state: 'synced',
        ahead: 0,
        behind: 0,
        rewrite: {
          source: 'push',
          at: '2026-10-29T09:12:00+08:00',
          from: '21f0e08aa0',
          to: '9b43b16aa0',
        },
      },
    });
    await openRepo();

    renderAll(true);
    // 「远端被强推过」**不改变**主行动词：两侧一致，能做的还是「推送」
    expect(byId('pushBtn').querySelector('.tl-main')?.textContent).toBe('推送');

    await waitFor(() => {
      expect(screen.getByText(/强推过/)).toBeInTheDocument();
    });
    /*
     * 时间按 `HH:MM` 上屏。**只断格式**，不断具体时刻：
     * `rewrite.at` 是 ISO 字符串，`getHours()` 走的是运行机器的时区 ——
     * 写死 `09:12` 在 UTC 或美西的机器上必红，而它测的本来也不是时区换算。
     */
    expect(screen.getByText(/强推过/).textContent).toMatch(/^\d{2}:\d{2} 强推过$/);

    /*
     * QA 复审 F：这条改成自绘 tooltip 了，顺手成为 `tone: 'warn'` 的第一个生产调用点 ——
     * 断言 `data-tone="warn"` 是为了让「危险变体」不再只有测试在用（QA 提的 G 那条）。
     * 主行说「发生了什么」，说明行交代影响面（不影响当前操作）。
     */
    const entry = screen.getByText(/强推过/);
    expect(entry.getAttribute('data-tip')).toBeNull();
    fireEvent.mouseOver(entry);
    await waitFor(() => {
      const bubble = screen.getByRole('tooltip');
      expect(bubble.getAttribute('data-tone')).toBe('warn');
      expect(bubble.querySelector('.ti-t')).toHaveTextContent('远端被强推覆盖过');
      expect(bubble.querySelector('.ti-d')).toHaveTextContent('不影响你现在的操作');
    });
  });

  it('菜单里有「强制推送」，且 synced 时它是 disabled', async () => {
    mock = installMockGit({ ahead: 0, pushCtx: { state: 'synced', ahead: 0, behind: 0 } });
    await openRepo();

    renderAll();
    await userEvent.click(byId('pushMenuBtn'));
    const menu = document.querySelector<HTMLElement>('.menu.menu-tool');
    expect(menu?.textContent).toContain('强制推送');

    const row = Array.from(menu?.querySelectorAll<HTMLElement>('.menu-item') ?? []).find((item) =>
      (item.textContent ?? '').includes('强制推送'),
    );
    expect(row).toBeDefined();
    // synced 时没有可覆盖的东西（远端就是本地）→ 灰掉
    // （`FloatingMenu` 的禁用项就是原生 `disabled` 的 button，没有额外的 data 属性）
    expect(row?.hasAttribute('disabled')).toBe(true);
    // 禁用原因写在 title 里（D-10 ③），不是一句话的「不可用」
    expect(row?.getAttribute('data-tip') ?? '').toContain('没有需要覆盖的东西');
  });

  it('needsLink 时「强制推送」也不可用（只缺关联，不需要覆盖）', async () => {
    mock = installMockGit({ ahead: 0, pushCtx: { state: 'needsLink', ahead: 0, behind: 0 } });
    await openRepo();

    renderAll();
    await userEvent.click(byId('pushMenuBtn'));
    const menu = document.querySelector<HTMLElement>('.menu.menu-tool');
    const row = Array.from(menu?.querySelectorAll<HTMLElement>('.menu-item') ?? []).find((item) =>
      (item.textContent ?? '').includes('强制推送'),
    );
    expect(row?.hasAttribute('disabled')).toBe(true);
    expect(row?.getAttribute('data-tip') ?? '').toContain('只需要建立关联');
  });

  it('点「强制推送」打开的是强推弹窗（不是强更弹窗）', async () => {
    mock = installMockGit({ ahead: 2, pushCtx: { state: 'diverged', ahead: 2, behind: 1 } });
    await openRepo();

    renderAll();
    await userEvent.click(byId('pushMenuBtn'));
    const menu = document.querySelector<HTMLElement>('.menu.menu-tool');
    const row = Array.from(menu?.querySelectorAll<HTMLElement>('.menu-item') ?? []).find((item) =>
      (item.textContent ?? '').includes('强制推送'),
    );
    expect(row?.hasAttribute('disabled')).toBe(false);
    await userEvent.click(row as HTMLElement);

    await waitFor(() => {
      expect(document.querySelector('[data-region="force-push"]')).not.toBeNull();
    });
    // 弹窗打开时先算计划（fetch + 数会丢几个远端提交）
    expect(mock.count('prepare_force_push')).toBe(1);
    expect(mock.count('prepare_force_update')).toBe(0);
  });

  it('状态栏「强推过」→ 说明框 → 「恢复到 <sha>」要再确认一次才真的推', async () => {
    mock = installMockGit({
      ahead: 0,
      pushCtx: {
        state: 'synced',
        ahead: 0,
        behind: 0,
        rewrite: {
          source: 'push',
          at: '2026-10-29T09:12:00+08:00',
          from: '21f0e08aa0',
          to: '9b43b16aa0',
        },
      },
    });
    await openRepo();

    renderAll(true);
    const entry = await screen.findByText(/强推过/);
    await userEvent.click(entry);

    // 说明框先只说事实，**不进任何确认**
    const note = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-region="force-push-note"]');
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(note.textContent).toContain('两侧一致，没有需要处理的事');

    const restore = within(note).getByRole('button', { name: /恢复到 21f0e08/ });
    await userEvent.click(restore);

    // 第一次点只是进二次确认：一个字节都还没推
    expect(mock.count('force_push')).toBe(0);
    const confirm = await within(note).findByRole('button', { name: /^恢复到 21f0e08$/ });

    await userEvent.click(confirm);
    await waitFor(() => {
      expect(mock.count('force_push')).toBe(1);
    });
    /*
     * 参数是这条链路的全部意义：lease 钉在**当前远端值**（to）上，
     * 推上去的是**被覆盖前**那个提交（from）—— 顺序搞反就会把远端推到它自己身上。
     */
    expect(mock.lastArgs('force_push')).toMatchObject({
      path: 'D:/tmp/fake-repo',
      expectRemoteHead: '9b43b16aa0',
      // 远端那条 ref 的名字，不是本地分支名 —— 本地 main 关联到 origin/dev 时是 dev
      targetBranch: 'main',
      pushSha: '21f0e08aa0',
    });
  });
});

/*
 * ─────────────── QA 复审 A 的回归用例（v0.3.18） ───────────────
 *
 * `switchTab` 过去不刷新推送上下文：`pushCtxPath` 停在**上一个**仓库上，
 * 工具栏的 `pushCtxHere` 判 `sameRepo` 失败 → 退回 `legacyUi` → 一个 `needsLink`
 * 的仓库被写成「发布分支」。点下去走的是 `git push`，`branch.main.merge` 一行都没建上，
 * 也就是说「关联远端」这个功能**切一次标签就消失**。
 *
 * 夹具必须让 A / B 给出**不同**的 state —— 两边一样时，「刷新了」和「没刷新」看不出区别。
 */
describe('v0.3.18 · 切标签后推送上下文跟着换（QA 复审 A）', () => {
  it('A(needsLink) → B → 切回 A：按钮又变回「关联远端」，且上下文重新读过一次', async () => {
    const A = 'D:/tmp/repo-a';
    const B = 'D:/tmp/repo-b';
    mock = installMockGit({
      ahead: 0,
      hasUpstream: false,
      pushCtxByPath: {
        [A]: { state: 'needsLink', upstream: 'origin/main', upstreamConfigured: false, ahead: 0, behind: 0 },
        [B]: { state: 'synced', upstream: 'origin/dev', targetBranch: 'dev', ahead: 0, behind: 0 },
      },
    });

    // 打开 A：`openRepo` 成功后会拉一次上下文
    await act(async () => {
      await useAppStore.getState().openRepo(A);
    });
    // 再打开 B（新标签，也会拉一次）
    await act(async () => {
      await useAppStore.getState().openRepo(B);
    });
    await waitFor(() => {
      expect(useAppStore.getState().pushCtxPath).toBe(B);
    });
    expect(useAppStore.getState().pushCtx?.state).toBe('synced');

    renderAll();
    // 当前是 B：synced → 「推送」
    expect(byId('pushBtn').querySelector('.tl-main')?.textContent).toBe('推送');

    const before = mock.count('push_context');
    await act(async () => {
      useAppStore.getState().switchTab(A);
    });

    // 核心判据：切回去之后按钮必须重新是「关联远端」
    await waitFor(() => {
      expect(byId('pushBtn').querySelector('.tl-main')?.textContent).toBe('关联远端');
    });
    await waitFor(() => {
      expect(useAppStore.getState().pushCtxPath).toBe(A);
    });
    // 上下文真的重新读过（不是靠旧值蒙对的）
    expect(mock.count('push_context')).toBe(before + 1);
    expect(useAppStore.getState().pushCtx?.state).toBe('needsLink');
  });

  it('切回 A 之后点主按钮：调的是 set_upstream，不是 push', async () => {
    const A = 'D:/tmp/repo-a';
    const B = 'D:/tmp/repo-b';
    mock = installMockGit({
      ahead: 0,
      hasUpstream: false,
      pushCtxByPath: {
        [A]: { state: 'needsLink', upstream: 'origin/main', upstreamConfigured: false, ahead: 0, behind: 0 },
        [B]: { state: 'synced', ahead: 0, behind: 0 },
      },
    });
    await act(async () => {
      await useAppStore.getState().openRepo(A);
    });
    await act(async () => {
      await useAppStore.getState().openRepo(B);
    });
    await waitFor(() => {
      expect(useAppStore.getState().pushCtxPath).toBe(B);
    });

    renderAll();
    await act(async () => {
      useAppStore.getState().switchTab(A);
    });
    await waitFor(() => {
      expect(byId('pushBtn').querySelector('.tl-main')?.textContent).toBe('关联远端');
    });

    await userEvent.click(byId('pushBtn'));
    await waitFor(() => {
      expect(mock.count('set_upstream')).toBe(1);
    });
    expect(mock.count('push')).toBe(0);
  });
});

/*
 * QA 复审 C 的回归用例（v0.3.18）：`derivePushUi().disabled` 曾经是**死字段**。
 *
 * `derivePushUi` 在 `detached` 时给 `disabled: true`，但按钮只看了 `syncDisabled`
 * （= `!idle || !hasRemote`，不含 detached）→ 游离 HEAD 上按钮照样能点，
 * 点了才由后端回一句「当前不在任何分支上」。
 */
describe('v0.3.18 · 游离 HEAD：推送主按钮按 pushUi.disabled 禁用（QA 复审 C）', () => {
  it('detached 时主按钮禁用，菜单 caret 仍可用（caret 里的项各自给原因）', async () => {
    mock = installMockGit({ detached: true, hasUpstream: false });
    await openRepo();

    renderAll();
    const push = byId('pushBtn');
    expect(push).toBeDisabled();
    // caret 不跟着禁：它要能打开，让用户看到每一项「为什么不能点」
    expect(byId('pushMenuBtn')).not.toBeDisabled();
  });
});

/*
 * ─────────────── QA 复审 A2 的回归用例（v0.3.18） ───────────────
 *
 * 关标签落到邻居上是「切标签」的**第二个入口**：`closeTab` / `closeOthers` /
 * `closeToRight` / 批量关之后的 `settleActive` 都走 `activateKey`，而不是 `switchTab`。
 * 第一版只在 `switchTab` 里刷上下文，于是 关掉 B 落到 A 之后 `pushCtxPath` 还停在 B：
 * A 是 `needsLink` 却被写成「发布分支」，点下去走 `git push`、关联一行都没建。
 *
 * 修法是把刷新收进 `activate()`（五个入口的公共汇合点），这条用例守住它。
 */
describe('v0.3.18 · 关标签落到邻居也刷推送上下文（QA 复审 A2）', () => {
  it('A(needsLink) + B(synced) → 关掉 B 落到 A：按钮变回「关联远端」，上下文重读一次', async () => {
    const A = 'D:/tmp/repo-a';
    const B = 'D:/tmp/repo-b';
    mock = installMockGit({
      ahead: 0,
      hasUpstream: false,
      pushCtxByPath: {
        [A]: { state: 'needsLink', upstream: 'origin/main', upstreamConfigured: false, ahead: 0, behind: 0 },
        [B]: { state: 'synced', upstream: 'origin/main', ahead: 0, behind: 0 },
      },
    });

    await act(async () => {
      await useAppStore.getState().openRepo(A);
    });
    await act(async () => {
      await useAppStore.getState().openRepo(B);
    });
    await waitFor(() => {
      expect(useAppStore.getState().pushCtxPath).toBe(B);
    });

    renderAll();
    expect(byId('pushBtn').querySelector('.tl-main')?.textContent).toBe('推送');

    const before = mock.count('push_context');
    let closed = false;
    await act(async () => {
      closed = useAppStore.getState().closeTab(B);
    });
    expect(closed).toBe(true);
    expect(useAppStore.getState().activeTab).toBe(A);

    // 核心判据：落到 A 之后按钮必须重新是「关联远端」
    await waitFor(() => {
      expect(byId('pushBtn').querySelector('.tl-main')?.textContent).toBe('关联远端');
    });
    await waitFor(() => {
      expect(useAppStore.getState().pushCtxPath).toBe(A);
    });
    // 上下文真的重新读过（不是靠旧值蒙对的）
    expect(mock.count('push_context')).toBe(before + 1);
  });

  it('关掉 B 落到 A 之后点主按钮：调 set_upstream，不发 push', async () => {
    const A = 'D:/tmp/repo-a';
    const B = 'D:/tmp/repo-b';
    mock = installMockGit({
      ahead: 0,
      hasUpstream: false,
      pushCtxByPath: {
        [A]: { state: 'needsLink', upstream: 'origin/main', upstreamConfigured: false, ahead: 0, behind: 0 },
        [B]: { state: 'synced', ahead: 0, behind: 0 },
      },
    });
    await act(async () => {
      await useAppStore.getState().openRepo(A);
    });
    await act(async () => {
      await useAppStore.getState().openRepo(B);
    });
    await waitFor(() => {
      expect(useAppStore.getState().pushCtxPath).toBe(B);
    });

    renderAll();
    await act(async () => {
      useAppStore.getState().closeTab(B);
    });
    await waitFor(() => {
      expect(byId('pushBtn').querySelector('.tl-main')?.textContent).toBe('关联远端');
    });

    await userEvent.click(byId('pushBtn'));
    await waitFor(() => {
      expect(mock.count('set_upstream')).toBe(1);
    });
    expect(mock.count('push')).toBe(0);
  });
});
