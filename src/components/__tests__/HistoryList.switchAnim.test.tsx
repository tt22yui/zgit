// @vitest-environment jsdom
/**
 * 分支切换入场动画的**渲染层**回归（v0.1.8，QA 补充）。
 *
 * `store.switchEpoch.test.ts` 只验信号（什么时候递增），这里验「信号到了 DOM 上会怎样」，
 * 专挑现有用例没覆盖、且最容易悄悄回归的四条：
 * 1. **连续快切两次**（A→B→C）：第二轮的容器必须再重建一次并重新挂上动画类 ——
 *    只靠 `playEnter` 不换 `key` 的话，第二轮会复用上一轮的动画（或干脆不播）；
 * 2. **子元素的 animationend 冒泡不能提前消耗本轮标记**：行内有 svg / ref chip，
 *    将来任何一个子级加动画，都可能让收尾提前触发，动画还没播就把类名摘掉；
 * 3. **空历史**（`rows.length === 0` 的 early return 分支）切换时不能崩，也不该空挂动画类；
 * 4. **虚拟滚动路径**（> 500 行）：`key` 换掉虚拟容器后仍要重建 + 挂类名，且行还在。
 *
 * jsdom 不跑 CSS，`animationend` 永远不会有原生派发 —— 这也顺带覆盖了
 * 「reduced-motion 把 animation 关掉、收尾不派发」时状态会不会卡死（见用例 1 的收尾断言）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { HistoryList } from '../HistoryList';
import { installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { Commit } from '../../lib/types';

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
    commit: null,
    q: '',
    logLoading: false,
    moreLoading: false,
    hasMore: false,
    switching: false,
    switchTarget: null,
    switchEpoch: 0,
    switchSeen: 0,
  });
}

async function openRepo(): Promise<void> {
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/** 造 501 条提交，逼列表走虚拟滚动那条渲染路径。 */
function manyCommits(): Commit[] {
  return Array.from({ length: 501 }, (_unused, index) => ({
    hash: `hash${String(index).padStart(4, '0')}`,
    shortHash: `hash${String(index).padStart(4, '0').slice(0, 7)}`,
    msg: `chore: 第 ${index} 条提交`,
    author: 'tianlan',
    authorEmail: 'tianlan@example.com',
    ts: '2026-10-26T19:43:00+08:00',
    parents: [],
    isMerge: false,
    unpushed: false,
  }));
}

/**
 * 派发一次 `animationend`（React 19 挂在根节点上代理，从目标元素冒泡即可命中）。
 *
 * 为什么要连 `webkitAnimationEnd` 一起派：jsdom **没有** `AnimationEvent` 构造函数，
 * `react-dom` 于是退回前缀探测（`WebkitAnimation in style` 在 jsdom 里为真），
 * 最终把 `onAnimationEnd` 挂在 `webkitAnimationEnd` 上 —— 只派标准名在 jsdom 里永远打不中。
 * 真实浏览器两者都有 `AnimationEvent`，走的是标准名，所以这不是源码问题。
 */
function fireAnimationEnd(target: Element): void {
  act(() => {
    target.dispatchEvent(new Event('animationend', { bubbles: true }));
    target.dispatchEvent(new Event('webkitAnimationEnd', { bubbles: true }));
  });
}

beforeEach(() => {
  reset();
});

describe('HistoryList · 分支切换动画（渲染层回归）', () => {
  it('连续快切两次：每轮都重建容器并重新挂 is-switch-in，收尾后类名摘掉', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<HistoryList />);

    const rows = (): Element | null => container.querySelector('.hist-rows');
    const first = rows();
    expect(first?.className).not.toContain('is-switch-in');

    // 第一轮（A→B）
    await act(async () => {
      useAppStore.setState({ switchEpoch: 1 });
    });
    const second = rows();
    expect(second).not.toBe(first);
    expect(second?.className).toContain('is-switch-in');

    // 动画播完的收尾
    fireAnimationEnd(second as Element);
    expect(rows()?.className).not.toContain('is-switch-in');

    // 第二轮（B→C）：这一轮同样要重建 + 重新挂类名，不能因为上一轮播过就哑掉
    await act(async () => {
      useAppStore.setState({ switchEpoch: 2 });
    });
    const third = rows();
    expect(third).not.toBe(second);
    expect(third?.className).toContain('is-switch-in');
  });

  it('行内子元素的 animationend 冒泡不会提前消耗本轮标记', async () => {
    installMockGit({});
    await openRepo();
    const { container } = render(<HistoryList />);

    await act(async () => {
      useAppStore.setState({ switchEpoch: 1 });
    });
    const rows = container.querySelector('.hist-rows') as Element;
    expect(rows.className).toContain('is-switch-in');

    // 模拟行内 svg / ref chip 将来加了个动画：它的 animationend 会冒到容器上
    const row = rows.querySelector('.hist-row') as Element;
    fireAnimationEnd(row);
    expect(container.querySelector('.hist-rows')?.className).toContain('is-switch-in');

    // 容器自己的 animationend 才算数
    fireAnimationEnd(rows);
    expect(container.querySelector('.hist-rows')?.className).not.toContain('is-switch-in');
  });

  it('空历史（还没提交的仓库）切换时走空态分支，不崩也不空挂动画类', async () => {
    installMockGit({ log: [] });
    await openRepo();
    const { container } = render(<HistoryList />);

    await act(async () => {
      useAppStore.setState({ switching: true, switchEpoch: 1 });
    });
    await act(async () => {
      useAppStore.setState({ switching: false });
    });

    // 空态是 early return，没有行容器；关键是别抛错、别把动画类挂到空态上
    expect(container.querySelector('.hist-rows')).toBeNull();
    expect(container.textContent).not.toBe('');
  });

  it('停在「变更」视图切分支：HistoryList 首挂载就要播（switchSeen 存在 store 里）', async () => {
    installMockGit({});
    await openRepo();

    // checkout 完成那次 set：view 切回 history 且 epoch+1，此刻 HistoryList 还没挂载
    // （变更视图下 App 渲染的是 ChangeList）。收尾标记必须还是旧值，入场才会播。
    await act(async () => {
      useAppStore.setState({ switching: false, switchEpoch: 1, view: 'history' });
    });
    expect(useAppStore.getState().switchSeen).toBe(0);

    const { container } = render(<HistoryList />);
    expect(container.querySelector('.hist-rows')?.className).toContain('is-switch-in');

    // 播完记账，之后任何重挂载（清搜索 / 折叠）都不该再闪
    fireAnimationEnd(container.querySelector('.hist-rows') as Element);
    expect(useAppStore.getState().switchSeen).toBe(1);
  });

  it('虚拟滚动路径（501 行）：epoch 变化后虚拟容器重建并挂动画类，行仍然渲染', async () => {
    // jsdom 里滚动容器高度是 0，虚拟器算不出可见区间 → 先给一个像样的高度
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 600 });

    installMockGit({ log: manyCommits() });
    await openRepo();
    const { container } = render(<HistoryList />);

    const rows = (): Element | null => container.querySelector('.hist-rows.is-virtual');
    const first = rows();
    expect(first).not.toBeNull();
    expect(first?.className).not.toContain('is-switch-in');

    await act(async () => {
      useAppStore.setState({ switchEpoch: 1 });
    });

    const second = rows();
    expect(second).not.toBe(first);
    expect(second?.className).toContain('is-switch-in');
    // 容器重建不能把虚拟列表的行弄丢
    expect(container.querySelector('.hist-row')).not.toBeNull();
  });

  it('走完整 checkout（不是造 setState）：变更视图下切分支，首挂载就播', async () => {
    // 上一条用人工 setState 验收尾标记的语义，这条验**真实链路**：
    // 用户停在「变更」视图 → 侧栏双击分支 → checkout 全程 → 面板才第一次挂载。
    installMockGit({});
    await openRepo();
    await act(async () => {
      useAppStore.setState({ view: 'changes' });
    });

    await act(async () => {
      await useAppStore.getState().checkout('feature/qa');
    });

    const state = useAppStore.getState();
    expect(state.switchEpoch).toBe(1);
    expect(state.view).toBe('history');
    // 面板当时没挂载，所以没人记账 —— 这正是「首挂载要补播」的前提
    expect(state.switchSeen).toBe(0);

    const { container, unmount } = render(<HistoryList />);
    const rows = container.querySelector('.hist-rows') as Element;
    expect(rows.className).toContain('is-switch-in');

    // 播完记账；此后同一 epoch 下重挂载不能再闪（清搜索 / 折叠都走这条）
    fireAnimationEnd(rows);
    expect(useAppStore.getState().switchSeen).toBe(1);

    // reduced-motion 下动画被压到 0.01ms，事件照发、标记照推进 ——
    // 所以「卸载再挂回来」这条路径跟普通模式没有区别，不许二次补播。
    unmount();
    const again = render(<HistoryList />);
    expect(again.container.querySelector('.hist-rows')?.className).not.toContain('is-switch-in');
  });

  it('慢切换（>500ms）才浮出进度浮标，切完立刻收起', async () => {
    installMockGit({});
    await openRepo();
    const { unmount } = render(<HistoryList />);

    vi.useFakeTimers();
    try {
      act(() => {
        useAppStore.setState({
          switching: true,
          switchTarget: 'feature/slow',
          busy: { kind: 'checkout', label: '切换中…', path: 'D:/tmp/fake-repo' },
        });
      });

      // 500ms 之前绝不能出现：本地切换 100~200ms 就结束了，提前浮出来等于闪一下
      expect(screen.queryByRole('status')).toBeNull();

      act(() => {
        vi.advanceTimersByTime(520);
      });

      const note = screen.getByRole('status');
      // 光说「切换中」没用，得写清切到哪个分支、已经耗了多久
      expect(note.textContent).toContain('正在切换到');
      expect(note.textContent).toContain('feature/slow');
      expect(note.textContent).toMatch(/\d+\.\ds/);

      // 切完：浮标收起，不留残影
      act(() => {
        useAppStore.setState({ switching: false, switchTarget: null, busy: null });
      });
      expect(screen.queryByRole('status')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    unmount();
  });
});
