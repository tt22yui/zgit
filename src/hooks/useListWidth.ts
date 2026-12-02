/**
 * 历史列表的「单一宽度来源」——修「表头与数据行的列对不上」（v0.2.4）。
 *
 * ## 为什么需要它
 *
 * 表头与行体的栅格定义是完全一致的（同一条 `grid-template-columns`），但描述列是
 * `minmax(160px, 1fr)`，而 **`1fr` 的基准是「各自容器」的可用宽度**：表头是
 * `.hist-scroll` 的直接子元素，行体却嵌在 `.hist-rows` 里。只要这两条链路算出来的
 * 可用宽度差一点点（滚动条出现的时机、小数像素、将来谁给某一层补了 padding…），
 * 描述列就先错，它右边的哈希 / 作者 / 时间整体跟着平移，越靠右偏移越明显。
 *
 * 而「拖一下描述列的把手就好了」只是假象：拖完 `desc` 变成固定 px，吃剩余宽度的是
 * **最后一列**，误差被挪到最右端、挪出视野，并没有消失。
 *
 * ## 做法
 *
 * `ResizeObserver` 观察 `.hist-scroll`，把它的 `clientWidth` 写成 CSS 变量
 * `--list-w`（挂在被观察的元素**自己**身上）；`styles.css` 里让 `.hist-head` 与
 * `.hist-rows` 都取 `width: var(--list-w, 100%)`。宽度不再是「各自求解」的结果，
 * 而是同一个读数的拷贝 —— 结构上不可能不同。
 *
 * ## 三个不能改的细节
 *
 * 1. **量不到就不写**（`clientWidth === 0`，例如面板被折叠、jsdom 里没有布局）：
 *    删掉变量，CSS 回落到 `100%`，即改动之前的行为 —— 绝不能写 `0px` 把列表压扁；
 * 2. **变量挂在 `.hist-scroll` 而不是 `.panel-body`**：表头 / 行体都是它的子元素，
 *    继承即可；而 `.panel-body` 的 `style` 每帧由 React 重写（列宽那几个变量），
 *    少一处交集就少一处被覆盖的可能；
 * 3. **`.hist-scroll` 不能有 padding / border**：`clientWidth` 是 padding box 的宽度，
 *    没有内边距 / 边框时才正好等于子元素的可用宽度（`styles.css` 那边也写了这条）。
 */
import { useLayoutEffect } from 'react';

/** CSS 变量名：列表的实际可用宽度。`styles.css` 必须读同一个名字（CSS 契约测试会比对这个常量）。 */
export const LIST_W_VAR = '--list-w';

/**
 * 量一次宽度并写进 CSS 变量（纯 DOM 操作，jsdom 下可直接测）。
 *
 * @param el 被打量的元素（`.hist-scroll`）
 * @param name CSS 变量名
 * @returns 量到的宽度；`0` 表示还没有布局（此时变量被删掉，CSS 回落 `100%`）
 */
export function writeListWidth(el: HTMLElement, name: string = LIST_W_VAR): number {
  const width = el.clientWidth;
  if (width > 0) {
    el.style.setProperty(name, `${width}px`);
    return width;
  }
  el.style.removeProperty(name);
  return 0;
}

/**
 * 让 `el` 的宽度持续同步到 CSS 变量。
 *
 * `useLayoutEffect` 是必须的：宽度要在**绘制之前**落到实处，否则首帧会先按
 * `100%` 排一遍再跳到量到的值（肉眼就是闪一下）。节点变化（加载中 / 空态 / 列表
 * 三个分支互相切换）时自动重挂观察器。
 *
 * @param el 目标元素；`null` 表示「当前没有这个节点」（加载中 / 空态分支，或节点
 *   刚被摘下）—— 此时立刻早退，上一次的观察器会由 deps 变化触发的 cleanup 摘掉
 * @param name CSS 变量名
 */
export function useListWidth(el: HTMLElement | null, name: string = LIST_W_VAR): void {
  useLayoutEffect(() => {
    if (el === null) {
      return;
    }
    // 挂上就先写一次，不依赖第一次 RO 回调（它是异步的，可能落在下一帧）
    writeListWidth(el, name);

    if (typeof ResizeObserver === 'undefined') {
      // 没有 RO 的运行时（含未实现它的测试环境）兜底：至少跟着窗口尺寸走
      const onResize = (): void => {
        writeListWidth(el, name);
      };
      window.addEventListener('resize', onResize);
      return () => {
        window.removeEventListener('resize', onResize);
      };
    }

    const observer = new ResizeObserver(() => {
      // 回调里只写变量、不读布局 → 不会和 RO 形成互相触发的循环
      // （同值 setProperty 不改样式，等于立刻收敛）
      writeListWidth(el, name);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [el, name]);
}
