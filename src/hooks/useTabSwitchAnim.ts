/**
 * 切仓库标签时的内容过渡（v0.4.0，原型 `prototype/tab-switch.html` 的 **C 版**）。
 *
 * 选 C（交叉淡入 + 0.985 → 1 微缩放，180ms）的理由：
 * 切仓库更像是「换了一块屏幕」而不是「翻页」，所以不做方向位移。B/E 那种横滑在连续
 * 切换时会一直往一个方向飞，D 的指示条又和「选中底色 + 描边」抢同一个语义。
 *
 * ## 为什么用 Web Animations API，而不是加个 class
 *
 * 同一张标签连点两次、或者在 `prefers-reduced-motion` 下反复开关时，class 方案要求
 * 「摘掉 → 强制重排（`offsetWidth`）→ 再加回来」那一套，而 `.body` 是整个应用的布局根，
 * 强制重排一次就是一次全树 layout。`element.animate()` 直接把动画推进合成器，
 * 不碰样式表、不需要 reflow，也不会和 `.is-*` 状态类互相打架。
 *
 * ## 为什么只动 `.body`
 *
 * 标题栏（含标签条本身）与状态栏是**外壳**：切标签时它们不该跟着淡，
 * 否则读起来像「整个窗口重开了」。`.body` 正好是「这个仓库的内容」的边界
 * （B 区工具行也在 `.body` 之上，属于外壳）。
 *
 * ## 两个必须守住的边界
 *
 * 1. **首帧不演**：`prev` 初始化为当前标签，冷启动/恢复会话时不会闪一下；
 * 2. **尊重 `prefers-reduced-motion`**：CSS 那段 `@media` 归零管不到 WAAPI，
 *    必须自己判一次 —— 对前庭敏感的用户，这 180ms 的缩放是实打实的困扰。
 */
import { useEffect, useRef } from 'react';

/** 动画时长（毫秒）。与原型 C 版一致。 */
export const TAB_SWITCH_MS = 180;
/** 起始缩放。再小就有「镜头拉近」的错觉，切仓库不需要运镜。 */
export const TAB_SWITCH_SCALE = 0.985;

/**
 * 标签变化时给目标元素放一段「淡入 + 微缩放」。
 *
 * @param target 要动画的元素（主窗口是 `main.body`；为 null 时什么也不做）
 * @param tabKey 当前标签的标识（`activeTab`）。引用不变就不演
 */
export function useTabSwitchAnim(
  target: React.RefObject<HTMLElement | null>,
  tabKey: string | null,
): void {
  /** 上一次见过的标签。初始化成当前值 = 首帧不演。 */
  const prev = useRef<string | null>(tabKey);

  useEffect(() => {
    if (prev.current === tabKey) {
      return;
    }
    prev.current = tabKey;
    const node = target.current;
    if (node === null || typeof node.animate !== 'function') {
      return;
    }
    // 系统设了「减少动态效果」就只做一次极短的淡入（不做缩放），连闪都不闪
    const reduce =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    node.animate(
      reduce
        ? [{ opacity: 0.6 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: `scale(${TAB_SWITCH_SCALE})` },
            { opacity: 1, transform: 'none' },
          ],
      {
        duration: TAB_SWITCH_MS,
        easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
        // 不加 `fill`：动画结束要回到样式表里的终态，留着 `forwards` 会和
        // 之后的 transform（比如面板拖动、弹层）抢同一个属性
        fill: 'none',
      },
    );
  }, [target, tabKey]);
}
