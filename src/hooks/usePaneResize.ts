/**
 * 左右两块面板的**拖动改宽**（v0.4.0）。
 *
 * 与历史列表的列宽拖动（`useColResize`）同一套手感，但三处不同：
 *
 * 1. **读实测宽度**：`prefs.sidebarW` 可能是 `undefined`（用户没拖过，宽度由 CSS
 *    出厂值 + 窄屏断点决定）。所以起始宽度一律从 DOM 量，不能拿 prefs 里的值当起点；
 * 2. **拖动方向相反**：左侧栏向右拖变宽（`+dx`），右侧详情向右拖变**窄**（`-dx`）；
 * 3. **落盘在 `pointerup`**（同 D-05）：拖动过程只改 React state，`pointermove` 里写
 *    `localStorage` 会在 60fps 下把主线程写满，表现是拖动发滞。
 *
 * 宽度存哪：`prefs.sidebarW` / `prefs.detailW`（`undefined` = 没拖过）。
 * 渲染层拿到的也是这两个值 —— 组件内的 state 只是拖动过程中的预览。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { clampPaneWidth, type ResizablePane } from '../lib/prefs';
import { useAppStore } from '../store';

/** 两块面板的 DOM 选择器（实测宽度用，必须与 `App` 的 DOM 一致）。 */
const PANE_SELECTOR: Record<ResizablePane, string> = {
  sidebar: '.sidebar',
  detail: '.detail',
};

/** 面板宽度的渲染值：`null` = 走 CSS 出厂值（含窄屏断点）。 */
export type PaneWidths = Record<ResizablePane, number | null>;

export interface PaneResizeApi {
  /** 正在拖哪块面板（null = 没在拖） */
  dragging: ResizablePane | null;
  /** 两块面板的显式宽度（`null` 表示不写内联变量） */
  widths: PaneWidths;
  /** 挂到 `.pane-res` 的 `onPointerDown` */
  onPointerDown: (pane: ResizablePane, event: { clientX: number }) => void;
  /** 挂到 `.pane-res` 的 `onDoubleClick`：复位成出厂宽度 */
  onDoubleClick: (pane: ResizablePane) => void;
  /**
   * 挂到 `.pane-res` 的 `onKeyDown`：←/→ 微调（8px，Shift 32px）。
   *
   * 键盘可达性是硬要求（同 `.col-res` 那套焦点文化）：只给鼠标的「拖宽」
   * 等于键盘用户永远改不了布局。方向语义与拖动一致 —— 左侧栏按 →
   * 变宽、右侧详情按 ← 变宽（都是「朝中间挤」）。
   */
  onKeyDown: (pane: ResizablePane, event: { key: string; shiftKey: boolean; preventDefault: () => void }) => void;
}

/** 量某块面板的当前宽度（没渲染 / 宽度为 0 时返回 0，调用方自己兜底）。 */
function measurePane(pane: ResizablePane): number {
  const node = document.querySelector<HTMLElement>(PANE_SELECTOR[pane]);
  if (node === null) {
    return 0;
  }
  const width = node.getBoundingClientRect().width;
  return width > 0 ? width : 0;
}

/** 另一块面板的宽度（拖动时算视口预算用）。 */
function measureOther(pane: ResizablePane): number | null {
  const other: ResizablePane = pane === 'sidebar' ? 'detail' : 'sidebar';
  return measurePane(other) || null;
}

/**
 * 面板拖动 hook。
 *
 * 返回值里的 `widths` 直接写进 `.body` 的 CSS 变量（`--side-w` / `--detail-w`），
 * 面板自己的 `width` / `flex-basis` 在样式表里读这两个变量 —— 这样**拖宽与断点**
 * 只有一处真相：内联变量赢，没内联就落到媒体查询给的出厂值。
 */
export function usePaneResize(): PaneResizeApi {
  const prefs = useAppStore((state) => state.prefs);
  const setPref = useAppStore((state) => state.setPref);

  const [widths, setWidths] = useState<PaneWidths>({
    sidebar: prefs.sidebarW ?? null,
    detail: prefs.detailW ?? null,
  });
  const [dragging, setDragging] = useState<ResizablePane | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  /*
   * 偏好变了（设置页「恢复默认」/ 别的入口改了宽度）就跟着走。
   *
   * 依赖只取这两个字段：`prefs` 对象每次 `setPref` 都会换新引用，整对象进依赖会让
   * 拖动落盘那一刻又反过来覆盖一次 —— 值一样，但会白跑一次 state 更新。
   */
  useEffect(() => {
    setWidths({ sidebar: prefs.sidebarW ?? null, detail: prefs.detailW ?? null });
  }, [prefs.sidebarW, prefs.detailW]);

  /*
   * 卸载时收掉拖动。
   *
   * 拖到一半切到冲突视图（`.body` 整个被替换掉，本 hook 随之卸载）时，
   * `pointermove` 还挂在 window 上：继续 setState 打到不存在的组件上，
   * `body.is-pane-resizing`（全局光标 + 禁选）也不会被摘掉 —— 窗口会一直停在
   * 「拖宽度」的手感里。同 `useColResize` 的清理。
   */
  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const onPointerDown = useCallback<PaneResizeApi['onPointerDown']>(
    (pane, event) => {
      cleanupRef.current?.();
      const startX = event.clientX;
      /*
       * 起始宽度从 DOM 量：用户没拖过时 prefs 里是 `undefined`，而此刻真正生效的
       * 宽度是「出厂值」或「窄屏断点值」—— 拿 0 或 220 当起点都会让第一次拖动跳一下。
       */
      const measured = measurePane(pane);
      const startWidth = measured > 0 ? measured : (widths[pane] ?? 0);
      if (startWidth <= 0) {
        return;
      }
      setDragging(pane);
      document.body.classList.add('is-pane-resizing');
      /*
       * 拖动过程中的最新宽度。
       *
       * 不能读闭包里的 `widths`：它在 pointerdown 那一刻就被固定住了，之后每次
       * `setWidths` 都不会更新这个闭包 —— 落盘时会存成**拖动前**的宽度（拖完看起来
       * 回到了原位，重启后又变回来）。用局部变量跟着 move 走。
       */
      let current = Math.round(startWidth);

      const move = (moveEvent: PointerEvent): void => {
        // 左侧栏向右变宽、右侧详情向右变窄 —— 同一句 `clientX` 差值的符号不同
        const delta = pane === 'sidebar' ? moveEvent.clientX - startX : startX - moveEvent.clientX;
        const width = clampPaneWidth(pane, startWidth + delta, window.innerWidth, measureOther(pane));
        current = width;
        setWidths((prev) => (prev[pane] === width ? prev : { ...prev, [pane]: width }));
      };

      const finish = (commit: boolean): void => {
        setDragging(null);
        document.body.classList.remove('is-pane-resizing');
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('keydown', onKey);
        cleanupRef.current = null;
        if (!commit) {
          return;
        }
        // 落盘（唯一写 localStorage 的时机，同 D-05）
        setPref(pane === 'sidebar' ? 'sidebarW' : 'detailW', current);
      };

      const up = (): void => {
        finish(true);
      };
      /** Esc 放弃本次拖动：回到起点宽度，不落盘。 */
      const onKey = (keyEvent: KeyboardEvent): void => {
        if (keyEvent.key !== 'Escape') {
          return;
        }
        setWidths((prev) => ({ ...prev, [pane]: Math.round(startWidth) }));
        finish(false);
      };

      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('keydown', onKey);
      cleanupRef.current = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('keydown', onKey);
        document.body.classList.remove('is-pane-resizing');
      };
    },
    [setPref, widths],
  );

  const onDoubleClick = useCallback<PaneResizeApi['onDoubleClick']>(
    (pane) => {
      // 双击复位 = 删掉这条偏好，回到 CSS 出厂值（含窄屏断点），而不是「复位到 220」
      setWidths((prev) => ({ ...prev, [pane]: null }));
      setPref(pane === 'sidebar' ? 'sidebarW' : 'detailW', undefined);
      useAppStore.getState().pushToast('info', pane === 'sidebar' ? '左侧栏宽度已恢复默认' : '详情面板宽度已恢复默认');
    },
    [setPref],
  );

  const onKeyDown = useCallback<PaneResizeApi['onKeyDown']>(
    (pane, event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
        return;
      }
      event.preventDefault();
      // 起点同样是实测值：没拖过时 prefs 里没有宽度，只能从 DOM 量
      const measured = measurePane(pane) || (widths[pane] ?? 0);
      if (measured <= 0) {
        return;
      }
      const step = event.shiftKey ? 32 : 8;
      // 「朝中间挤」= 变宽：左侧栏按右、右侧详情按左
      const widen = pane === 'sidebar' ? event.key === 'ArrowRight' : event.key === 'ArrowLeft';
      const next = clampPaneWidth(pane, measured + (widen ? step : -step), window.innerWidth, measureOther(pane));
      setWidths((prev) => ({ ...prev, [pane]: next }));
      setPref(pane === 'sidebar' ? 'sidebarW' : 'detailW', next);
    },
    [setPref, widths],
  );

  return { dragging, widths, onPointerDown, onDoubleClick, onKeyDown };
}
