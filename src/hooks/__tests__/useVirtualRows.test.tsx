// @vitest-environment jsdom
/**
 * `useVirtualRows` 的首帧契约（v1.2.6）。
 *
 * 虚拟器在渲染那一刻 `parentRef.current` 还是 null（ref 要等 commit 之后才有值），
 * 量不到容器 → `getVirtualItems()` 为空。旧行为下 `HistoryList` 为了不白屏只能
 * 退回**全量渲染**：首屏一页 500 行、加载更多后 1000 行，每行都是泳道 SVG + 五列文本。
 *
 * `initialRows` 就是给这一帧用的估算视口：有它首帧就能产出可见窗口，
 * 真实尺寸到了再修正。这两条（有/无）都要钉住，否则以后有人"顺手删掉"参数时
 * 性能会静默退回旧样子。
 */
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';

import { useVirtualRows, type UseVirtualRowsOptions } from '../useVirtualRows';

function probe(options: Omit<UseVirtualRowsOptions, 'parentRef'>): {
  items: () => VirtualItem[];
  virtualizer: () => Virtualizer<HTMLElement, Element>;
} {
  // 永远为 null：模拟「render 期间 ref 还没赋值」这一帧
  const parentRef = { current: null };
  let latest: Virtualizer<HTMLElement, Element> | null = null;
  function Probe(): null {
    latest = useVirtualRows({ ...options, parentRef });
    return null;
  }
  render(<Probe />);
  return {
    items: () => (latest === null ? [] : latest.getVirtualItems()),
    virtualizer: () => {
      if (latest === null) {
        throw new Error('虚拟器还没挂载');
      }
      return latest;
    },
  };
}

describe('useVirtualRows · 首帧视口', () => {
  it('给了 initialRows：没有滚动容器也能产出可见窗口（不全量、不空白）', () => {
    const { items } = probe({ count: 1000, estimateSize: 34, enabled: true, initialRows: 40 });
    const visible = items();
    expect(visible.length).toBeGreaterThan(0);
    // 一屏 40 行 + overscan 10，远小于 1000 —— 这就是「没有退回全量」的证明
    expect(visible.length).toBeLessThan(200);
    expect(visible[0]?.index).toBe(0);
  });

  it('不给 initialRows：保持旧行为（首帧空，调用方自己兜底）', () => {
    const { items } = probe({ count: 1000, estimateSize: 34, enabled: true });
    expect(items()).toHaveLength(0);
  });

  it('总高按估算视口算出来，滚动条不会从 0 开始长', () => {
    const { virtualizer } = probe({ count: 1000, estimateSize: 34, enabled: true, initialRows: 40 });
    expect(virtualizer().getTotalSize()).toBe(34000);
  });
});
