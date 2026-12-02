/**
 * 历史列表的列宽拖动（v0.3 T11 / D-04 / D-05）。
 *
 * 三条实现要点（架构文档 D5）：
 * 1. **读表头单元格的实际宽度**（`getBoundingClientRect().width`），
 *    **不解析** `getComputedStyle().gridTemplateColumns` —— 原型那么做，
 *    在 `minmax()` 列上会拿到 `"minmax(160px, 1fr)"` 这种字符串，`parseFloat` 得到 160，是错的；
 * 2. 拖动只改内存（`setCols`），**`pointerup` 才落盘**（`persistCols`）；
 * 3. 双击分隔线只复位那一列（`resetCol`）。
 *
 * 纯逻辑（最小宽钳制）抽成 `clampWidth`，可在 jsdom 下单测（没有布局也能算）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { COL_MAX, COL_MIN, type ColWidths } from '../lib/prefs';
import { useAppStore } from '../store';

/** 可拖动的列。 */
export type ResizableCol = 'graph' | 'desc' | 'hash' | 'author' | 'time';

/** 列名 → 表头单元格选择器（实测宽度用，必须与 `HistoryList` 的 DOM 一致）。 */
const COL_SELECTOR: Record<ResizableCol, string> = {
  graph: '.h-graph',
  desc: '.h-desc',
  hash: '.h-hash',
  author: '.h-author',
  time: '.h-time',
};

/** 该列的最小宽度（泳道 40，描述列 180，哈希 / 作者 / 时间 64）。 */
export function minWidthOf(col: ResizableCol): number {
  return COL_MIN[col];
}

/** 该列的最大宽度（只有泳道列设上限；其余列超宽走横向滚动）。 */
export function maxWidthOf(col: ResizableCol): number {
  return COL_MAX[col] ?? Number.POSITIVE_INFINITY;
}

/**
 * 把「起始宽度 + 位移」钳到合法范围（纯函数）。
 *
 * @param start 起始宽度（来自表头单元格的实测值）
 * @param delta 横向位移
 * @param col 列名
 */
export function clampWidth(start: number, delta: number, col: ResizableCol): number {
  const raw = Math.round(start + delta);
  return Math.min(maxWidthOf(col), Math.max(minWidthOf(col), raw));
}

export interface ColResizeApi {
  /** 正在拖的列（null = 没在拖） */
  dragging: ResizableCol | null;
  /** 挂到 `.col-res` 的 `onPointerDown` */
  onPointerDown: (col: ResizableCol, event: { clientX: number; currentTarget: EventTarget | null }) => void;
  /** 挂到 `.col-res` 的 `onDoubleClick` */
  onDoubleClick: (col: ResizableCol) => void;
}

/**
 * 列宽拖动 hook。
 *
 * @param headRef 表头容器（用来实测各列宽度）
 */
export function useColResize(headRef: React.RefObject<HTMLElement | null>): ColResizeApi {
  const [dragging, setDragging] = useState<ResizableCol | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  /*
   * 卸载时把拖动状态一起收掉。
   *
   * 拖到一半切标签（`HistoryList` 会被卸载）时，那两个 `pointermove` / `pointerup`
   * 监听还挂在 `window` 上：move 里会继续 `setCols`，而 `up` 里的 `setDragging(null)`
   * 打在不存在的组件上；`body.is-col-resizing`（全局光标 + 禁选）也不会被摘掉 ——
   * 整个窗口会一直停在「拖列宽」的手感里，直到下一次拖列或重启。
   */
  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  /** 实测某一列的表头单元格宽度。 */
  const measure = useCallback(
    (col: ResizableCol): number => {
      const head = headRef.current;
      if (head === null) {
        return minWidthOf(col);
      }
      const selector = COL_SELECTOR[col];
      const cell = head.querySelector<HTMLElement>(selector);
      if (cell === null) {
        return minWidthOf(col);
      }
      const width = cell.getBoundingClientRect().width;
      return width > 0 ? width : minWidthOf(col);
    },
    [headRef],
  );

  const onPointerDown = useCallback<ColResizeApi['onPointerDown']>(
    (col, event) => {
      cleanupRef.current?.();
      const startX = event.clientX;
      const startWidth = measure(col);
      setDragging(col);
      document.body.classList.add('is-col-resizing');

      const move = (moveEvent: PointerEvent): void => {
        const next: ColWidths = { ...useAppStore.getState().cols };
        const width = clampWidth(startWidth, moveEvent.clientX - startX, col);
        next[col] = width;
        // 拖动过程只写内存（D-05：不在 pointermove 里写 localStorage）
        useAppStore.getState().setCols(next);
      };

      const up = (): void => {
        setDragging(null);
        document.body.classList.remove('is-col-resizing');
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        cleanupRef.current = null;
        // 落盘（唯一写盘时机）
        useAppStore.getState().persistCols();
      };

      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      cleanupRef.current = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        document.body.classList.remove('is-col-resizing');
      };
    },
    [measure],
  );

  const onDoubleClick = useCallback<ColResizeApi['onDoubleClick']>((col) => {
    useAppStore.getState().resetCol(col);
    useAppStore.getState().pushToast('info', '列宽已恢复默认');
  }, []);

  return { dragging, onPointerDown, onDoubleClick };
}
