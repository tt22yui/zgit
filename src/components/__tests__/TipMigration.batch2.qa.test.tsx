// @vitest-environment jsdom
/**
 * 第二批悬停提示迁移（动态 `title={...}` → `tip()`）的独立验收 —— QA 补测。
 *
 * 与已有用例的分工：
 * - `Tooltip.specC.qa.test.tsx` 守 `tip()` 本身（三段各自的出现条件 / `aria-label`）；
 * - 工程师改过的 `CommitBox.test.tsx` / `SidebarAddEntries.test.tsx` / `RepoTabs.test.tsx`
 *   各守自己那一处；
 * - **这份守的是「换过去之后信息还在不在」**：同一颗按钮的四支文案是否各自说清原因、
 *   气泡是否被外层容器顶掉、拖拽会不会被 spread 盖掉、嵌套气泡谁赢。
 *
 * 为什么值得单列：`title` → `tip()` 是**无损迁移**，但断言从「一个字符串」变成了
 * 「主行 / 说明行 / 命令行三选几」，最容易被悄悄改掉的是**说明行**（原来那条 `title`
 * 里最有信息量的「为什么不能点」「会丢什么」全在说明行）。只断言主行的话，
 * 说明行整段丢掉也不会红。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { CommitBox } from '../CommitBox';
import { ModalHost } from '../Modal';
import { RepoTabs } from '../RepoTabs';
import { Sidebar } from '../Sidebar';
import { hideTip, tip, tipIcon, TooltipLayer } from '../Tooltip';
import { change, installMockGit, type MockGit } from '../../test/gitMock';
import { useAppStore } from '../../store';
import type { TabMeta } from '../../lib/tabs';
import type { RepoSnapshot } from '../../lib/types';

/* ==================================================================
 * 公共脚手架
 * ================================================================== */

/** store 的完整复位（照 `CommitBox.test.tsx` 的口径，多仓库会话字段也要清）。 */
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
    view: 'changes',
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
    switching: false,
    switchEpoch: 0,
    switchSeen: 0,
  });
}

async function openRepo(path = 'D:/tmp/fake-repo'): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo(path);
  });
}

/**
 * 悬停并返回气泡节点。
 *
 * `mouseOver` 而不是 `mouseEnter`：`tip()` 的 `onMouseEnter` 在 `disabled` 元素上会被
 * React 整颗跳过（`getListener` 对 disabled 的 button/input/select/textarea 只放过
 * `onMouseOver`），所以**只有 `mouseOver` 能同时覆盖「能点」和「不能点」两种情况**。
 */
async function hoverTip(el: Element): Promise<HTMLElement> {
  fireEvent.mouseOver(el);
  await waitFor(() => {
    expect(screen.getByRole('tooltip')).toBeTruthy();
  }, { timeout: 2000 });
  return screen.getByRole('tooltip');
}

/** 气泡的三段文本（缺哪段就是空串），断言时逐段对比比拼一长串好读。 */
function tipParts(bubble: HTMLElement): { t: string; d: string; c: string } {
  return {
    t: bubble.querySelector('.ti-t')?.textContent ?? '',
    d: bubble.querySelector('.ti-d')?.textContent ?? '',
    c: bubble.querySelector('.ti-c')?.textContent ?? '',
  };
}

beforeEach(() => {
  // `tip()` 的状态是模块级单例，上一个用例没收掉的气泡会被下一个用例读到
  hideTip();
  resetStore();
});

/* ==================================================================
 * 一、提交按钮的四支（用户点名处）
 * ================================================================== */

describe('提交按钮 · 四支文案各自说清「为什么现在不能点」', () => {
  function submitButton(): HTMLButtonElement {
    return screen.getByRole('button', { name: '提交' }) as HTMLButtonElement;
  }

  async function renderCommitBox(): Promise<void> {
    render(
      <>
        <CommitBox />
        <TooltipLayer />
      </>,
    );
  }

  it('身份未配置（R-6）：主行仍是「提交」，说明行指路 R-6 并给配置命令', async () => {
    installMockGit({ files: [change('src/a.ts', true)], userConfigured: false });
    await openRepo();
    await renderCommitBox();
    // 暂存有、信息有 —— 唯一挡住提交的就是身份，四支里这一支必须排在最前面
    await userEvent.type(document.getElementById('msgBox') as HTMLTextAreaElement, 'feat: x');
    expect(submitButton()).toBeDisabled();

    const parts = tipParts(await hoverTip(submitButton()));
    expect(parts.t).toBe('提交');
    // 原 `title` 的信息（「请先配置 Git 用户名与邮箱（R-6）」）一个字都不能少
    expect(parts.d).toContain('请先配置 Git 用户名与邮箱（R-6）');
    expect(parts.d).toContain('拒绝');
    expect(parts.c).toContain('git config --global');
  });

  it('暂存区为空：说明行说清「先暂存」，命令行是 git add', async () => {
    installMockGit({ files: [change('src/a.ts', false)] });
    await openRepo();
    await renderCommitBox();
    expect(submitButton()).toBeDisabled();

    const parts = tipParts(await hoverTip(submitButton()));
    expect(parts.t).toBe('提交');
    expect(parts.d).toContain('暂存区为空');
    expect(parts.d).toContain('暂存');
    expect(parts.c).toContain('git add');
  });

  it('没写提交信息：说明行说清缺什么（不是兜底一句「不能提交」）', async () => {
    installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    await renderCommitBox();
    expect(submitButton()).toBeDisabled();

    const parts = tipParts(await hoverTip(submitButton()));
    expect(parts.t).toBe('提交');
    expect(parts.d).toContain('提交信息');
    expect(parts.d).not.toBe('暂存区为空，先把要提交的文件暂存起来');
  });

  it('可提交：主行仍固定「提交」，说明行保住快捷键 Ctrl + Enter', async () => {
    installMockGit({ files: [change('src/a.ts', true)] });
    await openRepo();
    await renderCommitBox();
    await userEvent.type(document.getElementById('msgBox') as HTMLTextAreaElement, 'feat: x');
    expect(submitButton()).toBeEnabled();

    const parts = tipParts(await hoverTip(submitButton()));
    expect(parts.t).toBe('提交');
    expect(parts.d).toContain('Ctrl + Enter');
    expect(parts.c).toContain('git commit');
  });

  it('四支的说明行两两不同（没有一句兜底复用）', async () => {
    const descs: string[] = [];
    const cases = [
      { files: [change('src/a.ts', true)], userConfigured: false, msg: 'feat: x' },
      { files: [change('src/a.ts', false)], msg: '' },
      { files: [change('src/a.ts', true)], msg: '' },
      { files: [change('src/a.ts', true)], msg: 'feat: x' },
    ];
    for (const one of cases) {
      hideTip();
      resetStore();
      installMockGit({ files: one.files, userConfigured: one.userConfigured ?? true });
      await openRepo();
      const { unmount } = render(
        <>
          <CommitBox />
          <TooltipLayer />
        </>,
      );
      if (one.msg !== '') {
        await userEvent.type(document.getElementById('msgBox') as HTMLTextAreaElement, one.msg);
      }
      descs.push(tipParts(await hoverTip(submitButton())).d);
      unmount();
    }
    expect(descs).toHaveLength(4);
    expect(new Set(descs).size).toBe(4);
  });
});

/* ==================================================================
 * 二、侧栏：三个 disabled 的 `+` 不能被分区标题的气泡顶掉
 * ================================================================== */

describe('侧栏分区头 · disabled 的 `+` 弹出的是自己的原因，不是「收起」', () => {
  let mock: MockGit;

  /** 侧栏 + 弹窗宿主 + 气泡层（`+` 会开弹窗，气泡层要挂上才断言得到） */
  function renderSidebar(): HTMLElement {
    return render(
      <>
        <Sidebar />
        <ModalHost />
        <TooltipLayer />
      </>,
    ).container;
  }

  function addBtn(container: HTMLElement, section: string): HTMLButtonElement {
    const button = container.querySelector(`[data-section="${section}"] .add-btn:not(.sort-btn)`);
    expect(button, `${section} 分区头没有 + 按钮`).not.toBeNull();
    return button as HTMLButtonElement;
  }

  beforeEach(() => {
    // 三个 `+` 同时处于 disabled：没有任何提交（分支 / 标签）+ 工作区干净（贮藏）
    mock = installMockGit({ files: [], log: [] });
    expect(mock).toBeTruthy();
  });

  it('新建分支 `+`：气泡主行是「新建分支」、说明行是「还没有提交」（不是「收起」）', async () => {
    await openRepo();
    useAppStore.setState({ branches: { local: [], remote: [], tags: [] } });
    const container = renderSidebar();
    const button = addBtn(container, 'local');
    expect(button.disabled).toBe(true);

    const parts = tipParts(await hoverTip(button));
    expect(parts.t).toBe('新建分支');
    expect(parts.d).toContain('建不了分支');
    // 这一条就是「坑 1」的判据：被祖先顶掉时弹出的是「收起 / 展开」
    expect(parts.t).not.toBe('收起');
    expect(parts.t).not.toBe('展开');
  });

  it('新建标签 `+`：气泡说的是「无处打标签」，不是分区文案', async () => {
    await openRepo();
    useAppStore.setState({ branches: { local: [], remote: [], tags: [] } });
    const container = renderSidebar();
    const button = addBtn(container, 'tags');
    expect(button.disabled).toBe(true);

    const parts = tipParts(await hoverTip(button));
    expect(parts.t).toBe('新建标签');
    expect(parts.d).toContain('无处打标签');
    expect(parts.t).not.toMatch(/收起|展开/);
  });

  it('新建贮藏 `+`：气泡说的是「没什么可贮藏」，不是分区文案', async () => {
    await openRepo();
    useAppStore.setState({ branches: { local: [], remote: [], tags: [] }, stashList: [] });
    const container = renderSidebar();
    const button = addBtn(container, 'stash');
    expect(button.disabled).toBe(true);

    const parts = tipParts(await hoverTip(button));
    expect(parts.t).toBe('新建贮藏');
    expect(parts.d).toContain('没什么可贮藏');
    expect(parts.t).not.toMatch(/收起|展开/);
  });

  /*
   * 这一条**不是**复述上面三条，而是把「坑 1」的机制钉成契约：
   * 只要有人再把气泡挂回 `.side-title` 那种「包着一堆子按钮」的容器上，
   * 上面三条就会红；而这条说明红的原因（祖先赢），免得下次被当成用例写错。
   *
   * 实测（React 19 + jsdom）：
   * - 容器带 tip + 内部**可用**按钮带 tip → 内层赢（进/出的派发顺序：内层最后）；
   * - 容器带 tip + 内部**disabled**按钮带 tip → **外层赢**（React 对 disabled 的
   *   button/input/select/textarea 整颗跳过 `onMouseEnter`，只剩祖先那一支在跑）；
   * - tip 挪到兄弟节点（`.side-name` 就是这种结构）→ 内层赢。
   */
  it('坑 1 的机制：容器带 tip 会顶掉 disabled 子按钮；挪到兄弟节点才不顶', async () => {
    const { unmount } = render(
      <>
        <div {...tip('外层容器')}>
          <button type="button" disabled {...tipIcon({ title: '内层按钮', desc: '原因' })}>
            内
          </button>
        </div>
        <TooltipLayer />
      </>,
    );
    expect(tipParts(await hoverTip(screen.getByText('内'))).t).toBe('外层容器');
    unmount();
    hideTip();

    render(
      <>
        <div>
          <span {...tip('收起')}>分区名</span>
          <button type="button" disabled {...tipIcon({ title: '内层按钮', desc: '原因' })}>
            内
          </button>
        </div>
        <TooltipLayer />
      </>,
    );
    const parts = tipParts(await hoverTip(screen.getByText('内')));
    expect(parts.t).toBe('内层按钮');
    expect(parts.d).toBe('原因');
  });

  it('分区名不再挂「收起 / 展开」气泡（标题本身就是文字，气泡零增量）', async () => {
    await openRepo();
    useAppStore.setState({ branches: { local: [], remote: [], tags: [] } });
    const container = renderSidebar();
    const name = container.querySelector('[data-section="tags"] .side-name');
    expect(name).not.toBeNull();

    act(() => {
      hideTip();
    });
    fireEvent.mouseOver(name as Element);
    // 过掉 480ms 的排期窗口：真有气泡的话这时已经弹了
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

/* ==================================================================
 * 三、可访问名：排序按钮与「没有分支排序按钮」这个说法
 * ================================================================== */
describe('排序按钮 · 可访问名带分区主语', () => {
  it('标签分区是「排序标签」、贮藏分区是「排序贮藏」', async () => {
    installMockGit({ files: [change('src/a.ts', false)] });
    await openRepo();
    const container = render(
      <>
        <Sidebar />
        <ModalHost />
      </>,
    ).container;

    const labels = [...container.querySelectorAll('[data-section] .sort-btn')].map((node) =>
      node.getAttribute('aria-label'),
    );
    expect(labels).toContain('排序标签');
    expect(labels).toContain('排序贮藏');
    // 分区主语跟着分区走，不会出现「标签分区里念成排序贮藏」
    const tagSort = container.querySelector('[data-section="tags"] .sort-btn');
    expect(tagSort?.getAttribute('aria-label')).toBe('排序标签');
    const stashSort = container.querySelector('[data-section="stash"] .sort-btn');
    expect(stashSort?.getAttribute('aria-label')).toBe('排序贮藏');
  });

  it('本地 / 远程分区没有排序按钮（`排序${what}` 只服务标签与贮藏）', async () => {
    installMockGit({ files: [change('src/a.ts', false)] });
    await openRepo();
    const container = render(
      <>
        <Sidebar />
        <ModalHost />
      </>,
    ).container;
    for (const section of ['local', 'remote']) {
      expect(
        container.querySelectorAll(`[data-section="${section}"] .sort-btn`).length,
        `${section} 分区不该有排序按钮`,
      ).toBe(0);
    }
  });
});

/* ==================================================================
 * 四、仓库标签：信息完整性 + 拖拽没被 spread 盖掉 + 嵌套气泡谁赢
 * ================================================================== */

function repoOf(path: string, name: string): RepoSnapshot {
  return {
    path,
    name,
    gitVersion: 'git version test',
    currentBranch: 'main',
    detached: false,
    headHash: '9b43b16',
    ahead: 0,
    behind: 0,
    hasRemote: false,
    remotes: [],
    remoteUrls: {},
    lastFetchAt: null,
    userConfigured: true,
    worktreeClean: true,
    changeCount: 0,
  };
}

function meta(name: string, extra: Partial<TabMeta> = {}): TabMeta {
  return {
    name,
    dirty: false,
    changeCount: 0,
    loaded: true,
    loading: false,
    alias: null,
    group: null,
    pin: null,
    ...extra,
  };
}

const TAB_A = 'D:/a';
const TAB_B = 'D:/b';

describe('仓库标签 · 主行是名字、说明行是路径 + 加载状态', () => {
  beforeEach(() => {
    useAppStore.setState({
      openTabs: [TAB_A, TAB_B],
      activeTab: TAB_A,
      repo: repoOf(TAB_A, 'repo-a'),
      status: { changes: [], stagedCount: 0, unstagedCount: 0 },
      tabMeta: {
        [TAB_A]: meta('repo-a', { alias: 'payment-api' }),
        [TAB_B]: meta('repo-b', { loaded: false }),
      },
      groups: [],
      perRepo: {},
    });
  });

  function renderTabs(): HTMLElement {
    return render(
      <>
        <RepoTabs />
        <TooltipLayer />
      </>,
    ).container;
  }

  it('别名优先：主行是别名，完整路径在说明行（信息没丢）', async () => {
    const container = renderTabs();
    const tab = container.querySelector(`[data-tab="${TAB_A}"]`) as HTMLElement;
    const parts = tipParts(await hoverTip(tab));
    expect(parts.t).toBe('payment-api');
    expect(parts.d).toBe(TAB_A);
  });

  it('未加载的标签：「未加载，点击打开」这句状态说明还在', async () => {
    const container = renderTabs();
    const tab = container.querySelector(`[data-tab="${TAB_B}"]`) as HTMLElement;
    const parts = tipParts(await hoverTip(tab));
    expect(parts.d).toContain(TAB_B);
    expect(parts.d).toContain('未加载，点击打开');
  });

  it('`onPointerDown` 拖拽仍能起动（`tip()` 不注入 onPointerDown）', async () => {
    const container = renderTabs();
    const tab = container.querySelector(`[data-tab="${TAB_B}"]`) as HTMLElement;
    fireEvent.pointerDown(tab, { button: 0, clientX: 100, clientY: 100 });
    // 超过 DRAG_THRESHOLD(4) 才算真的开始拖：浮层是 cloneNode 出来的 `.rt-ghost`
    fireEvent.pointerMove(window, { clientX: 130, clientY: 100 });
    await waitFor(() => {
      expect(document.querySelector('.rt-ghost')).not.toBeNull();
    });
    fireEvent.pointerUp(window);
  });

  it('悬停 `×` 弹出的是「关闭标签」，不会被标签自己的气泡顶掉', async () => {
    const container = renderTabs();
    const close = container.querySelector(`[data-tab="${TAB_A}"] .rt-x`) as HTMLElement;
    expect(close).not.toBeNull();
    const parts = tipParts(await hoverTip(close));
    expect(parts.t).toBe('关闭标签');
    expect(parts.t).not.toBe('payment-api');
  });
});

/* ==================================================================
 * 五、分支行：上游名没丢、且不写假话
 * ================================================================== */

describe('分支行 · 说明行保住了上游名，也不再对当前分支说「双击切换」', () => {
  async function openWithBranches(): Promise<HTMLElement> {
    installMockGit({ files: [] });
    await openRepo();
    await act(async () => {
      useAppStore.setState({
        branches: {
          local: [
            {
              name: 'main',
              isRemote: false,
              commitHash: '9b43b16aa',
              upstream: 'origin/main',
              ahead: 0,
              behind: 0,
              isCurrent: true,
            },
            {
              name: 'dev',
              isRemote: false,
              commitHash: '9b43b16aa',
              upstream: null,
              ahead: 0,
              behind: 0,
              isCurrent: false,
            },
          ],
          remote: [],
          tags: [],
        },
      });
    });
    return render(
      <>
        <Sidebar />
        <TooltipLayer />
      </>,
    ).container;
  }

  it('当前分支：主行是分支名，说明行留着「上游 origin/main」前缀', async () => {
    const container = await openWithBranches();
    const row = [...container.querySelectorAll('.branch-row')].find((node) =>
      node.className.includes('is-current'),
    ) as HTMLElement | undefined;
    expect(row).not.toBeUndefined();

    const parts = tipParts(await hoverTip(row as HTMLElement));
    expect(parts.t).toBe('main');
    // 原 `title` 里的上游名（`main → origin/main`）不能丢
    expect(parts.d).toContain('上游 origin/main');
    expect(parts.d).toContain('当前分支，双击不会切换');
    expect(parts.d).not.toContain('双击切换到这个分支');
  });

  it('非当前且无上游：不编一个「上游」，只说双击切换', async () => {
    const container = await openWithBranches();
    const dev = [...container.querySelectorAll('.branch-row')].find((node) =>
      (node.textContent ?? '').includes('dev'),
    ) as HTMLElement | undefined;
    expect(dev).not.toBeUndefined();

    const parts = tipParts(await hoverTip(dev as HTMLElement));
    expect(parts.t).toBe('dev');
    expect(parts.d).toBe('双击切换到这个分支');
    expect(parts.d).not.toContain('上游');
  });
});
