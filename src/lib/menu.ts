/**
 * ZGit · 浮层定位（纯函数，D-09 ⑥ / §5.5）
 *
 * 越界回收：把浮层拽回窗口内、距边缘至少 `padding` 像素。
 * 抽成纯函数是为了单测（jsdom 没有布局，只有数学）。
 */

/** 视口尺寸的最小可用形状（便于测试注入）。 */
export interface ViewportSize {
  width: number;
  height: number;
}

/** 定位结果。 */
export interface Position {
  left: number;
  top: number;
}

/**
 * 把 `(x, y)` 处的 `width × height` 浮层收进视口。
 *
 * - 右下越界 → 回收（`x` 最多到 `vw - width - padding`）；
 * - 左上越界（负数 / 距边不足）→ 抬到 `padding`；
 * - 浮层比视口还大时优先保证左上可见（`padding`）。
 */
export function clampToViewport(
  x: number,
  y: number,
  width: number,
  height: number,
  padding = 8,
  viewport: ViewportSize = { width: window.innerWidth, height: window.innerHeight },
): Position {
  const maxLeft = Math.max(padding, viewport.width - width - padding);
  const maxTop = Math.max(padding, viewport.height - height - padding);
  return {
    left: Math.min(Math.max(padding, x), maxLeft),
    top: Math.min(Math.max(padding, y), maxTop),
  };
}
