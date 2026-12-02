// @vitest-environment jsdom
/**
 * `HistoryList` 把「列表宽度」接到 `--list-w` 上的方式（v0.2.4 列错位修复）。
 *
 * 这里验的是**接线**，不是像素：jsdom 没有布局，`.hist-scroll` 的 clientWidth 恒为 0。
 * 所以断言三件事：
 * 1. `--list-w` 写在 `.hist-scroll` 上，而表头与行体都是它的**直接子元素** ——
 *    一个读数同时继承给两边，这是「结构上不可能错位」的全部依据；
 * 2. 量到宽度就写、量不到就删（CSS 回落到 `100%`）；
 * 3. JS 不再给表头 / 行体 / 虚拟包装层单独写 `width`，宽度只从这个变量来。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { HistoryList } from '../HistoryList';
import { installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { LIST_W_VAR } from '../../hooks/useListWidth';
import { FakeResizeObserver } from '../../test/resizeObserverMock';
import { useAppStore } from '../../store';
import type { Commit } from '../../lib/types';

/** 造一条 count 个提交的链（> `VIRTUAL_THRESHOLD` 就会走虚拟列表分支）。 */
function chain(count: number): Commit[] {
  return Array.from({ length: count }, (_, index) => {
    const hash = `${(0x1000000 + index).toString(16)}aa`;
    const parent = index + 1 < count ? `${(0x1000000 + index + 1).toString(16)}aa` : null;
    return {
      hash,
      shortHash: hash.slice(0, 7),
      msg: `feat: 第 ${index} 条提交`,
      author: 'tianlan',
      authorEmail: 'tianlan@example.com',
      ts: '2026-10-26T19:43:00+08:00',
      parents: parent === null ? [] : [parent],
      isMerge: false,
      unpushed: false,
    };
  });
}

function resetStore(): void {
  const prefs = cloneDefaults();
  useAppStore.setState({
    prefs,
    cols: { ...prefs.cols },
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
    switchEpoch: 0,
    switchSeen: 0,
  });
}

/** 让 jsdom 里的元素报出一个宽度（没有布局，读真实值永远是 0）。 */
function stubWidth(el: Element, width: number): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => width });
}

beforeEach(() => {
  resetStore();
  FakeResizeObserver.reset();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

describe('HistoryList · 宽度单一来源', () => {
  it('表头与行体是同一个 .hist-scroll 的直接子元素（一个变量同时继承给两边）', async () => {
    installMockGit({});
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });

    const { container } = render(<HistoryList />);
    const scroll = container.querySelector('.hist-scroll');
    const head = container.querySelector('.hist-head');
    const rows = container.querySelector('.hist-rows');

    expect(scroll).not.toBeNull();
    expect(head?.parentElement).toBe(scroll);
    expect(rows?.parentElement).toBe(scroll);
    // 观察器盯的就是这个元素
    expect(FakeResizeObserver.last?.observed).toEqual([scroll]);
  });

  it('量到宽度就写 --list-w，量不到就删掉变量（回落到 100%）', async () => {
    installMockGit({});
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });

    const { container } = render(<HistoryList />);
    const scroll = container.querySelector('.hist-scroll') as HTMLElement;
    const observer = FakeResizeObserver.last;

    // jsdom 里 clientWidth 恒为 0 → 不写变量，CSS 用 100% 兜底
    expect(scroll.style.getPropertyValue(LIST_W_VAR)).toBe('');

    stubWidth(scroll, 1180);
    act(() => {
      observer?.fire();
    });
    expect(scroll.style.getPropertyValue(LIST_W_VAR)).toBe('1180px');

    // 面板被折叠 / 隐藏后宽度归零：变量必须撤掉，不能留个 0px 把列表压扁
    stubWidth(scroll, 0);
    act(() => {
      observer?.fire();
    });
    expect(scroll.style.getPropertyValue(LIST_W_VAR)).toBe('');
  });

  it('JS 不给表头 / 行体写 width（宽度只从 `--list-w` 来，别在 JS 里再算一遍）', async () => {
    installMockGit({ log: chain(520) });
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });

    const { container } = render(<HistoryList />);
    // 520 条 → 想走虚拟列表分支，但 jsdom 量不到可视高度，按兜底退回全量渲染
    // （兜底本身由 `HistoryList.virtualFallback.test.tsx` 守）。两种形态都不许在 JS 里写 width：
    // 虚拟包装层的宽度由 CSS 契约测试钉住（`.hist-rows.is-virtual > div`）。
    const rows = container.querySelector('.hist-rows');
    expect(rows?.className ?? '').not.toContain('is-virtual');

    expect((container.querySelector('.hist-head') as HTMLElement).style.width).toBe('');
    expect((rows as HTMLElement).style.width).toBe('');
  });

  it('列表切到空态时摘掉观察器（state 与 DOM 一一对应，不留悬空的观察）', async () => {
    installMockGit({});
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });

    const { container } = render(<HistoryList />);
    const observer = FakeResizeObserver.last;
    expect(container.querySelector('.hist-scroll')).not.toBeNull();
    expect(observer?.disconnected).toBe(false);

    // 搜不到结果 / 换到空仓库 → 列表分支整块卸载，`.hist-scroll` 不在 DOM 里了
    await act(async () => {
      useAppStore.setState({ log: [] });
    });

    expect(container.querySelector('.hist-scroll')).toBeNull();
    expect(observer?.disconnected).toBe(true);
  });

  it('非虚拟分支同样不吃 JS 的宽度', async () => {
    installMockGit({});
    await act(async () => {
      await useAppStore.getState().openRepo('D:/tmp/fake-repo');
    });

    const { container } = render(<HistoryList />);
    const rows = container.querySelector('.hist-rows');
    expect(rows?.className).not.toContain('is-virtual');
    expect((rows as HTMLElement).style.width).toBe('');
    expect((container.querySelector('.hist-row') as HTMLElement).style.width).toBe('');
  });
});
