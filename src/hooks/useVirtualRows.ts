/**
 * 列表的虚拟滚动封装（R-10：行数超过调用方给的阈值才启用）。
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
  /**
   * 首帧的估算可见行数（v1.2.6，可选）。
   *
   * 渲染的那一刻 `parentRef.current` 还是 null，虚拟器量不到滚动容器，
   * `getVirtualItems()` 因此是空的 —— 调用方为了「不白屏」只能退回全量渲染，
   * 首屏 500 行（泳道 SVG + 多列）一帧就是几百毫秒。给了这个数就等于告诉虚拟器
   * 「先把容器当成一屏 N 行」，首帧直接产出可见窗口，第二帧真实尺寸到了再修正。
   *
   * 不传 = 保持旧行为（首帧空，调用方自己兜底全量渲染）。
   */
  initialRows?: number;
}

/** 首帧估算视口宽度（虚拟器只用高度算可见区间，宽度给个非零值更安全）。 */
const INITIAL_MIN_WIDTH = 640;

/** 返回 virtualizer；未启用时 `getVirtualItems()` 为空，调用方应回退到全量渲染。 */
export function useVirtualRows(options: UseVirtualRowsOptions): Virtualizer<HTMLElement, Element> {
  const { initialRows } = options;
  return useVirtualizer({
    count: options.count,
    getScrollElement: () => options.parentRef.current,
    estimateSize: () => options.estimateSize,
    overscan: 10,
    enabled: options.enabled,
    /*
     * 首帧视口（见 `initialRows`）。`enabled` 为假时虚拟器本来就不产出，不必给 ——
     * 也避免「不启用虚拟」的列表被一个假视口影响。
     */
    initialRect:
      options.enabled && initialRows !== undefined && initialRows > 0
        ? { width: INITIAL_MIN_WIDTH, height: options.estimateSize * initialRows }
        : undefined,
  });
}
