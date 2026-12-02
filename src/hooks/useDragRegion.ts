/**
 * 无边框窗口的「标题栏拖拽区」行为（主窗口 `.titlebar` 与 diff 子窗口 `.diff-win-bar` 共用）。
 *
 * 两件事：
 * 1. **拖动**：由 Tauri 注入的 drag 脚本负责——元素带 `data-tauri-drag-region` 时，
 *    `mousedown`（左键、单击）会调用 `plugin:window|start_dragging`（需要
 *    `core:window:allow-start-dragging` 权限）。本 hook 不重复实现拖动。
 * 2. **双击最大化**：Tauri 的脚本在 `mousedown(detail === 2)` 时**也会**自己 toggle 一次最大化。
 *    如果这里再调一次 `toggleMaximize()`，一次双击就会 toggle 两次（等于没有反应）。
 *    所以 `onMouseDown` 里把「双击的第一下 mousedown」从原生事件链上掐断
 *    （React 的监听挂在 `#root` 上，早于 Tauri 挂在 `document` 上的监听），
 *    统一改由 `onDoubleClick` 处理，语义只有一次 toggle。
 *
 * 判定规则：点中的元素（或祖先）带 `data-tauri-drag-region`，且不在任何可点元素内部。
 * 这样仓库下拉 / 主题 / 帮助 / 三键这些按钮上双击，既不会拖动也不会误最大化。
 *
 * `[role="tab"]`（v0.3.9）：对比窗口的多文件标签搬进标题栏之后，标签本身就是可点元素，
 * 不加这条守卫的话，点一下标签会先被拖拽区当成「按住拖动窗口」。
 */
import type { MouseEvent as ReactMouseEvent, MouseEventHandler } from 'react';

import { toggleMaximizeWindow } from '../lib/window';

/** 拖拽区属性名（与 Tauri 的注入脚本一致）。 */
const DRAG_ATTR = 'data-tauri-drag-region';

/** 这些元素（及其内部）永远不当作拖拽区，保证按钮可点。 */
const CLICKABLE_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [role="menuitem"], [role="tab"]';

/**
 * 事件目标是否落在拖拽区上。
 *
 * 用 `closest` 而不是直接读 `target` 的属性：双击品牌文字 / 图标时，`target` 是内层
 * `<span>` 或 `<svg><path>`，直接读属性会漏掉；向上找祖先才能与「空白处可拖」一致。
 */
export function isDragRegionTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  if (target.closest(CLICKABLE_SELECTOR) !== null) {
    return false;
  }
  return target.closest(`[${DRAG_ATTR}]`) !== null;
}

/** 拖拽区需要挂到标题栏元素上的两个事件处理器。 */
export interface DragRegionHandlers {
  onMouseDown: MouseEventHandler<HTMLElement>;
  onDoubleClick: MouseEventHandler<HTMLElement>;
}

/** 返回标题栏拖拽区的事件处理器（拖动交给 Tauri，双击最大化由这里接管）。 */
export function useDragRegion(): DragRegionHandlers {
  const onMouseDown: MouseEventHandler<HTMLElement> = (event: ReactMouseEvent<HTMLElement>): void => {
    if (event.button !== 0 || event.detail !== 2) {
      return;
    }
    if (!isDragRegionTarget(event.target)) {
      return;
    }
    // 掐断到 document 的冒泡，阻止 Tauri drag.js 的 `internal_toggle_maximize`
    event.nativeEvent.stopPropagation();
  };

  const onDoubleClick: MouseEventHandler<HTMLElement> = (
    event: ReactMouseEvent<HTMLElement>,
  ): void => {
    if (!isDragRegionTarget(event.target)) {
      return;
    }
    toggleMaximizeWindow();
  };

  return { onMouseDown, onDoubleClick };
}
