// @vitest-environment jsdom
/**
 * 历史列表 · 重置后的「当前位置」（v0.3.17，计划第 20 条）。
 *
 * 原型 `prototype/head-reset-anim.html` 定了三条形态，这里守其中能在 jsdom 里成立的两条
 * （第三条是纯 CSS 观感，由 `theme.tokens.test.ts` 的令牌契约 + 真机验）：
 *
 * 1. **上方提交退后**：`Commit.offChain` 的行挂 `.is-off`，并按「到 HEAD 的距离」拿到
 *    90 / 116 / 142… 的错开时间；HEAD 下面的离链行（别的分支）延迟一律 0。
 *    判据来自后端字段，不是行序 —— 所以这里专门造一个「行序在 HEAD 下面、
 *    但同样不在链上」的提交，确认它退后、但不参与涟漪。
 * 2. **落点脉冲**：`revealHash` + `revealAlign: 'auto'`（重置 / 检出）才挂 `.is-landing`，
 *    900ms 后自己摘掉；标签跳转（`center`）不挂。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { HistoryList } from '../HistoryList';
import { cloneDefaults } from '../../lib/prefs';
import { useAppStore } from '../../store';
import type { Commit } from '../../lib/types';

const REPO = 'D:/tmp/fake-repo';

const commit = (hash: string, parents: string[], msg = `提交 ${hash}`, offChain = false): Commit => ({
  hash,
  shortHash: hash.slice(0, 7),
  parents,
  msg,
  author: 'tester',
  authorEmail: 'tester@example.com',
  ts: '2026-11-01T10:00:00+08:00',
  unpushed: false,
  isMerge: false,
  offChain,
});

/**
 * 一条「重置过」的历史：
 *
 * ```
 *   d4 (off)   ← 留在上面的那一条（还挂在别的分支上 → orphaned=false）
 *   d3 (off)
 *   d2 ─────── HEAD（on chain）
 *   d1         ← 链上，正常
 *   x1 (off)   ← 另一条分支的一条，行序在 HEAD **下面**，同样不在 HEAD 链上
 * ```
 */
function seedLog(): void {
  useAppStore.setState({
    repo: {
      path: REPO,
      name: 'fake-repo',
      headHash: 'd2',
      branch: 'main',
      detached: false,
    } as never,
    log: [
      commit('d4c0ffee', ['d3'], '留在上面的一条', true),
      commit('d3c0ffee', ['d2'], '留在上面的另一条', true),
      commit('d2c0ffee', ['d1']),
      commit('d1c0ffee', []),
      commit('x1c0ffee', [], '别的分支', true),
    ],
  });
}

function reset(): void {
  const prefs = cloneDefaults();
  useAppStore.setState({
    prefs,
    cols: { ...prefs.cols },
    openTabs: [],
    activeTab: REPO,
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
    filter: null,
    view: 'history',
    revealHash: null,
    revealAlign: 'center',
  });
}

function rowOf(container: HTMLElement, hash: string): HTMLElement {
  const row = container.querySelector<HTMLElement>(`[data-hash="${hash}"]`);
  if (row === null) {
    throw new Error(`没有 ${hash} 这一行`);
  }
  return row;
}

/**
 * jsdom 没实现 `scrollIntoView`（调用会抛 "is not a function"），换成可断言的桩。
 * 顺便把「对齐方式」也钉住：`auto` 走 `nearest`（已在视口就不动），`center` 才居中。
 */
const scrollSpy = vi.fn();

beforeEach(() => {
  reset();
  document.body.innerHTML = '';
  scrollSpy.mockClear();
  Element.prototype.scrollIntoView = scrollSpy as unknown as typeof Element.prototype.scrollIntoView;
});

describe('上方提交退后（is-off + 逐行错开）', () => {
  it('离链的行挂 is-off，链上的行不挂', () => {
    seedLog();
    const { container } = render(<HistoryList />);

    expect(rowOf(container, 'd4c0ffee').classList.contains('is-off')).toBe(true);
    expect(rowOf(container, 'd3c0ffee').classList.contains('is-off')).toBe(true);
    expect(rowOf(container, 'd2c0ffee').classList.contains('is-off')).toBe(false);
    expect(rowOf(container, 'd1c0ffee').classList.contains('is-off')).toBe(false);
  });

  it('上方行按到 HEAD 的距离错开：最近 90ms、再往上 116ms；HEAD 下面那条不参与', () => {
    seedLog();
    const { container } = render(<HistoryList />);

    // HEAD 是 index 2 → 上一行 90ms、再上一行 116ms
    expect(rowOf(container, 'd3c0ffee').style.getPropertyValue('--off-delay')).toBe('90ms');
    expect(rowOf(container, 'd4c0ffee').style.getPropertyValue('--off-delay')).toBe('116ms');
    // HEAD 自己与链上的行：0ms（不参与涟漪）
    expect(rowOf(container, 'd2c0ffee').style.getPropertyValue('--off-delay')).toBe('0ms');
    // 行序在 HEAD 下面、但同样离链的那条：退后了，但延迟 0（不是涟漪的一环）
    const other = rowOf(container, 'x1c0ffee');
    expect(other.classList.contains('is-off')).toBe(true);
    expect(other.style.getPropertyValue('--off-delay')).toBe('0ms');
  });

  it('退后的判据是后端字段，不是行序：把 offChain 关掉后同一行不再退后', () => {
    seedLog();
    const { container, rerender } = render(<HistoryList />);
    expect(rowOf(container, 'd4c0ffee').classList.contains('is-off')).toBe(true);

    // 只改数据（模拟「这条又被合回当前链」）→ 类名必须跟着消失
    useAppStore.setState((state) => ({
      log: state.log.map((item) =>
        item.hash === 'd4c0ffee' ? { ...item, offChain: false } : item,
      ),
    }));
    rerender(<HistoryList />);

    expect(rowOf(container, 'd4c0ffee').classList.contains('is-off')).toBe(false);
  });
});

describe('落点脉冲（is-landing）', () => {
  it('revealAlign=auto（重置 / 检出）→ 目标行挂 is-landing，900ms 后自己摘掉', async () => {
    vi.useFakeTimers();
    try {
      seedLog();
      const { container } = render(<HistoryList />);
      expect(container.querySelector('.is-landing')).toBeNull();

      await act(async () => {
        useAppStore.setState({ revealHash: 'd2c0ffee', revealAlign: 'auto' });
      });
      expect(rowOf(container, 'd2c0ffee').classList.contains('is-landing')).toBe(true);
      // 「只在不在视口时滚」在 jsdom 里没法量布局，但能钉住用的是最近对齐
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });
      // 一次性信号已被消费（不会在下次渲染里重播）
      expect(useAppStore.getState().revealHash).toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(900);
      });
      expect(container.querySelector('.is-landing')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('revealAlign=center（标签跳转）→ 只滚动，不播落点脉冲', async () => {
    seedLog();
    const { container } = render(<HistoryList />);

    await act(async () => {
      useAppStore.setState({ revealHash: 'd1c0ffee', revealAlign: 'center' });
    });
    expect(container.querySelector('.is-landing')).toBeNull();
    expect(useAppStore.getState().revealHash).toBeNull();
    // 标签跳转仍然居中（这是既有的「去那儿」语义，不改）
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'center' });
  });
});
