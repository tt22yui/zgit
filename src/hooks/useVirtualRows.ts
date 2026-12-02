/**
 * 历史列表的虚拟滚动封装（R-10：> 500 行才启用）。
 *
 * 用 `@tanstack/react-virtual` 而不是自己算，原因是它已经处理了
 * 滚动容器的 padding / 动态高度 / overscan，且体积很小。
 */
import { useVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import type { RefObject } from 'react';

export interface UseVirtualRowsOptions {
  count: number;
  estimateSize: number;
  parentRef: RefObject<HTMLElement | null>;
  /** false = 不启用虚拟滚动（列表较短时直接全量渲染，DOM 更简单） */
  enabled: boolean;
}

/** 返回 virtualizer；未启用时 `getVirtualItems()` 为空，调用方应回退到全量渲染。 */
export function useVirtualRows(options: UseVirtualRowsOptions): Virtualizer<HTMLElement, Element> {
  return useVirtualizer({
    count: options.count,
    getScrollElement: () => options.parentRef.current,
    estimateSize: () => options.estimateSize,
    overscan: 10,
    enabled: options.enabled,
  });
}
