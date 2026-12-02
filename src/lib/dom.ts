/**
 * ZGit · 极小的 DOM 判定工具（纯函数，浏览器与 jsdom 行为一致）
 *
 * 只有一条规则值得单独放：**这个事件源是不是"正在输入"**。
 * 全局快捷键（菜单方向键、冲突视图的 Ctrl+Z / Esc）都要先问它一句，
 * 否则用户在输入框里按键会被应用抢走。
 */

/**
 * 事件源是否是可编辑控件（输入框 / 多行文本 / 下拉 / contentEditable）。
 *
 * 这类元素自己要用方向键与撤销栈（移动光标、上下调值、Ctrl+Z 回退自己敲的字），
 * 全局快捷键不能抢。
 *
 * `contentEditable` 用 `isContentEditable` 读取真实状态 —— 只看属性会漏掉
 * 从祖先继承来的可编辑区域。
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (target.isContentEditable === true) {
    return true;
  }
  // jsdom 不实现 `isContentEditable`（恒为 undefined），单测里只能看属性；
  // 顺带把「祖先上声明 contenteditable」的情况也覆盖掉（真实浏览器同样需要）。
  const host = target.closest('[contenteditable]');
  return host !== null && host.getAttribute('contenteditable') !== 'false';
}
