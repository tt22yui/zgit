/**
 * 窗口「任意空白处拖动」（v0.2.0）。
 *
 * 背景：窗口是 `decorations: false`，能拖的地方只有 `.titlebar` 里带
 * `data-tauri-drag-region` 的几块 —— 全屏看历史时想挪窗口，得先把鼠标甩回顶上。
 *
 * 为什么不用 `data-tauri-drag-region="deep"` 一把梭：`deep` 让**子树全都可拖**，
 * 按钮会点不动、提交信息也选不中。Tauri 的注入脚本只认元素上的属性，不会替我们
 * 判断「这里是不是内容」。所以这一层自己判，判完调 `startDragging()`。
 *
 * 判定必须是**保守**的：漏掉一块空白，用户只是少一个能拖的地方；误判一处内容，
 * 用户就点不动按钮、选不中文字。所以下面所有规则都是「拿不准就当内容」。
 *
 * 不处理的情形（交给别的机制）：
 * - Tauri 的 drag.js **真的会处理**的那一处 → 别重复 startDragging（判定见 `tauriOwnsDrag`）；
 * - 双击 → 只在 `detail === 1` 时拖，空白处双击保持"什么都不发生"
 *   （内容区不像标题栏，没有双击最大化的惯例）；
 * - **窗口已最大化** → 只放行标题栏（见下）。
 *
 * 最大化时为什么限制拖动（v0.4.x）：Windows 上最大化窗口一旦进入 caption 拖动
 * 循环，指针移动几个像素系统就会先把窗口**还原**再跟手 —— 内容区本来空地就多，
 * 想点空白 / 想取消选中时手一抖，窗口就从最大化掉下来，非常容易被当成误触。
 * 标题栏仍保留拖动（按住标题栏把窗口拖下来是用户预期动作）。
 * 判定读 `data-window-max`（`useWindowMaxAttr` 维护的同一份状态），不额外订阅。
 */
import type { MouseEvent as ReactMouseEvent, MouseEventHandler } from 'react';

import { PLATFORM } from '../lib/platform';
import { startDraggingWindow } from '../lib/window';
import { isDomWindowMax } from './useWindowMaxAttr';

/**
 * 落在这些元素（或其后代）上就**不是**空白：
 * 能点、能输入、能展开、能拖拽、或者显式声明了 `data-no-drag`。
 *
 * 列表行在本仓库里都是 `role="button"`（历史行 / 变更行 / 侧栏行），
 * 所以点行内空白不会拖窗口 —— 拖动会吞掉 mouseup，行的 click 就没了。
 */
const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'input',
  'select',
  'textarea',
  'option',
  'label',
  'summary',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="treeitem"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="slider"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[draggable="true"]',
  '[data-no-drag]',
].join(', ');

const DRAG_ATTR = 'data-tauri-drag-region';

/**
 * 这一下归谁管。
 *
 * - `tauri`：Tauri 的 drag.js 会自己 startDragging，我们让路；
 * - `blocked`：`data-tauri-drag-region="false"` 显式封死，谁都不许拖；
 * - `none`：Tauri 不管，由下面的空白判定接手。
 */
type DragOwner = 'tauri' | 'blocked' | 'none';

/**
 * 判定这一下归谁管。
 *
 * 必须复刻 tauri 2.x `drag.js` 的 `isDragRegion()`，不能简化成
 * `target.closest('[data-tauri-drag-region]') !== null` —— 那个写法曾经让
 * 「祖先带属性」等价于「Tauri 会处理」，而真相是：
 *
 * - 裸属性（`""` 或 `"true"`）是 **self-only**：脚本里是
 *   `return el === composedPath[0]`，只有鼠标**正点在它身上**才算拖拽区；
 *   点在它的子元素上返回 `false`，而且这里是 `return` 不是 `continue`，
 *   再往上的祖先也不会被再看一眼；
 * - `"deep"` 才是整棵子树；
 * - `"false"` 显式封死，并阻断祖先。
 *
 * 后果：`.titlebar` 是裸属性，标签栏（`.repotabs` / `.rt-scroll`）里的空白
 * 点下去 Tauri 判 `false`，所以那块必须由下面自己接手 —— 否则两边互相让路，
 * 标签条中间一大片空白谁都拖不动（v0.3.6 修的就是这个）。
 *
 * 只认**最近**那个带属性的祖先：Tauri 是从 target 往外逐层扫、遇到第一个非 null
 * 的取值就下结论，嵌套的 deep / false 谁在内谁赢。
 */
function dragOwner(target: HTMLElement): DragOwner {
  for (let el: Element | null = target; el !== null; el = el.parentElement) {
    const attr = el.getAttribute(DRAG_ATTR);
    // 没有属性 → 继续往外找（Tauri 的 `attr === null` 分支）
    if (attr === null) {
      continue;
    }
    // 显式禁用：连祖先一起封死
    if (attr === 'false') {
      return 'blocked';
    }
    // 整棵子树都归 Tauri
    if (attr === 'deep') {
      return 'tauri';
    }
    // 裸属性 / "true"：只有落点就是它自己时 Tauri 才接
    return el === target ? 'tauri' : 'none';
  }
  return 'none';
}

/**
 * 元素**自己**有没有可见文本。
 *
 * 只看直接子文本节点，不看后代：`.hist-rows` 里全是行元素、自己一个字的文本都没有，
 * 所以它下方的空白算"空白"；而 `<span>提交信息…</span>` 自己就是文本宿主，算内容。
 * 这条是整个判定里最关键的一条 —— 用它把「容器背景」和「文字」分开，
 * 不必维护一张「哪些类名可拖」的白名单（那种名单一定会漏）。
 */
function hasOwnText(element: Element): boolean {
  for (const node of Array.from(element.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '') {
      return true;
    }
  }
  return false;
}

/**
 * 这个点是不是"窗口空白"。
 *
 * 导出是为了单测：判定规则是这个功能的全部，值得逐条钉住。
 *
 * @param target 鼠标落点元素（`event.target`）
 * @param offsetX 相对 `target` 内边距原点的 x（`event.offsetX`）
 * @param offsetY 同上，y
 */
export function isDragSurface(
  target: EventTarget | null,
  offsetX = 0,
  offsetY = 0,
): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) {
    return false;
  }
  if (target.closest(INTERACTIVE_SELECTOR) !== null) {
    return false;
  }
  /*
   * 这一下归 Tauri 管的（或落在 `="false"` 封死区里的），我们一律不碰：
   * 前者重复调用会走两条 startDragging，后者是「这里明确不许拖」。
   */
  const owner = dragOwner(target);
  if (owner !== 'none') {
    return false;
  }
  /*
   * 滚动条：`clientWidth` 不含滚动条宽度，落点越过它就是压在条上。
   * 先判 `> 0` 是因为 jsdom 不排版，`clientWidth` 恒为 0 —— 不加这个守卫，
   * 单测里所有落点都会被当成"在滚动条上"，规则就没法验了。
   */
  if (
    target.clientWidth > 0 &&
    (offsetX > target.clientWidth || offsetY > target.clientHeight)
  ) {
    return false;
  }
  return !hasOwnText(target);
}

/**
 * 挂到根容器（`.app`）上的 `onMouseDown`。
 *
 * 用冒泡而不是捕获：某个子组件若主动 `stopPropagation`，说明它自己要处理这次按下，
 * 我们就不该再抢一层。拖动交给系统，JS 这边发完 IPC 就结束。
 */
export function useWindowDrag(): MouseEventHandler<HTMLElement> {
  return (event: ReactMouseEvent<HTMLElement>): void => {
    // 只认左键的第一下（第二下属于双击，空白处双击不做任何事）
    if (event.button !== 0 || event.detail > 1) {
      return;
    }
    // 带修饰键的按下多半是在多选 / 强制选择文本
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    if (event.defaultPrevented) {
      return;
    }
    /*
     * 最大化时只放行标题栏。
     *
     * 判据是「祖先里有没有 `data-tauri-drag-region`」：标题栏里的空隙
     * （`.titlebar` / `.diff-win-bar` 的裸属性只认 self）走到这里时
     * `dragOwner()` 已经判成 none，正是该由 hook 接手的落点；内容区空白
     * 没有任何 drag-region 祖先 → 不拖。
     *
     * mac 不加这条：那边 `isMaximized` 报的是 zoom 状态，拖动不会还原窗口，
     * 限制了反而让「内容区空白也能拖」平白失效。
     */
    if (PLATFORM !== 'mac' && isDomWindowMax()) {
      const inTitlebar =
        event.target instanceof Element && event.target.closest(`[${DRAG_ATTR}]`) !== null;
      if (!inTitlebar) {
        return;
      }
    }
    if (!isDragSurface(event.target, event.nativeEvent.offsetX, event.nativeEvent.offsetY)) {
      return;
    }
    startDraggingWindow();
  };
}
