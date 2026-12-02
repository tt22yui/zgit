// @vitest-environment jsdom
/**
 * 历史列表的虚拟滚动**兜底**（与 `ChangeList` 同一口径）。
 *
 * 虚拟器在「还没有量到滚动容器」时 `getVirtualItems()` 返回空：
 * 首帧、面板隐藏、jsdom 无布局，三种情况都会命中。这时必须退回全量渲染 ——
 * 否则用户看到的是「高度 N×34px、一行都没有」的空白列表，而页脚还在报
 * 「已显示 501 个提交」。`ChangeList.test.tsx:340` 有一模一样的一条，这里补齐历史列表这一侧。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { HistoryList } from '../HistoryList';
import { installMockGit } from '../../test/gitMock';
import { cloneDefaults } from '../../lib/prefs';
import { VIRTUAL_THRESHOLD, useAppStore } from '../../store';
import type { Commit } from '../../lib/types';

const COUNT = VIRTUAL_THRESHOLD + 20;

/** 造一条 count 个提交的链。 */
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

async function openBigRepo(): Promise<void> {
  installMockGit({ log: chain(COUNT) });
  await act(async () => {
    await useAppStore.getState().openRepo('D:/tmp/fake-repo');
  });
}

/** jsdom 没有布局：把滚动容器高度改成「量得到」，模拟真机。 */
const heightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

function stubHeight(value: number): void {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value });
}

afterEach(() => {
  // 别把桩留给后面的用例（`switchAnim` 就是全文件共享桩，容易互相污染）
  if (heightDescriptor === undefined) {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)['clientHeight'];
  } else {
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', heightDescriptor);
  }
  delete (HTMLElement.prototype as unknown as Record<string, unknown>)['offsetHeight'];
});

beforeEach(() => {
  resetStore();
});

describe('HistoryList · 虚拟化兜底', () => {
  it('量不到尺寸（jsdom / 首帧）：退回全量渲染，一行都不许少', async () => {
    await openBigRepo();
    const { container } = render(<HistoryList />);

    const rows = container.querySelector('.hist-rows');
    expect(rows).not.toBeNull();
    expect(rows?.className ?? '').not.toContain('is-virtual');
    expect(container.querySelectorAll('.hist-row')).toHaveLength(COUNT);
  });

  it('量到高度：走虚拟渲染，只挂可见区间内的行', async () => {
    stubHeight(600);
    await openBigRepo();
    const { container } = render(<HistoryList />);

    const rows = container.querySelector('.hist-rows');
    expect(rows?.className ?? '').toContain('is-virtual');
    const rendered = container.querySelectorAll('.hist-row').length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(COUNT);
  });
});
