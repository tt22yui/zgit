/**
 * ZGit · 横向标签条上的「竖向滚轮 → 横向滚动」（纯函数，**一处实现**）。
 *
 * 起因：Windows / Linux 的鼠标只有一颗竖轮，标签条（`.rt-scroll`、`.diff-tabs`）
 * 溢出之后只能去拖那条 6px 的滚动条 —— 一行标签能有十几张，拖滚动条是最慢的走法。
 *
 * 三条**不接管**的规则（每一条都对应一个真会踩的坑）：
 * 1. **没溢出**（`scrollWidth - clientWidth <= 1`）：没有可滚的东西，滚轮该原样交给外层。
 *    阈值不是 0 而是 1：亚像素缩放下 `scrollWidth` 会比 `clientWidth` 多出 0.x，
 *    按 `> 0` 判会把「刚好铺满」的标签条也劫持掉。
 * 2. **带 `deltaX`**（触控板横滑 / 倾斜滚轮）：浏览器对 `overflow-x: auto` 的容器本来
 *    就会横向滚，再叠一次就是双倍速。
 * 3. **`deltaY === 0`**：没有纵向位移，无处可转。
 *
 * `deltaMode`：0 = 像素、1 = 行、2 = 页（Firefox 在部分设备 / 部分鼠标驱动上报「行」）。
 * 行按 16px 折算 —— 不跟着某个标签的行高走，它只是「一格」的通用估计。
 *
 * 为什么不在这里 `preventDefault()`：两处容器都是 `overflow-x: auto / overflow-y: hidden`，
 * 纵向滚轮在它们身上本来就没有默认效果，冒到根节点也没有可滚的祖先；
 * 而 React 把 `onWheel` 注册成 passive，`preventDefault()` 在这个通道上本来就不生效
 * （同 `DiffRail` 的滚轮转发注释）。所以这里的契约是「加多少、往哪加」，
 * 拦截交给调用方自己的判定。
 */
export interface ScrollableX {
  scrollWidth: number;
  clientWidth: number;
  scrollLeft: number;
}

export interface WheelLike {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
}

/** 把一次竖向滚轮折算成横向位移；返回**是否接管**（false = 调用方什么都不用做）。 */
export function wheelToScrollX(el: ScrollableX, event: WheelLike): boolean {
  if (el.scrollWidth - el.clientWidth <= 1) {
    return false;
  }
  if (event.deltaX !== 0) {
    return false;
  }
  if (event.deltaY === 0) {
    return false;
  }
  el.scrollLeft += event.deltaMode === 0 ? event.deltaY : event.deltaY * 16;
  return true;
}
