/**
 * 原生「全选文字」兜底（macOS ⌘A 菜单转发路径专用）。
 *
 * 背景：macOS 上 ⌘A 被自建菜单的 Select All 项截获后，不再触发系统的原生
 * `selectAll:`。那些本该把 ⌘A 让给文字的现场（输入框、弹窗正文、历史视图、
 * 对比窗口）必须由这里补一次原生全选，否则按 ⌘A 会毫无反应。
 *
 * 优先只选拿到焦点的可编辑控件自己的文字（别把整页一起拉蓝）；
 * 其余情况退回文档级全选 —— 和原先原生菜单的行为一致。
 */
export function selectAllTextNatively(): void {
  if (typeof document === 'undefined') {
    return;
  }
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    active.select();
    return;
  }
  if (active instanceof HTMLElement && isContentEditableHost(active)) {
    const range = document.createRange();
    range.selectNodeContents(active);
    const selection = window.getSelection();
    if (selection !== null) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
    return;
  }
  // 页面上没有焦点控件（详情 / 预览正文、弹窗文本等）：退回文档级全选
  if (typeof document.execCommand === 'function') {
    document.execCommand('selectAll');
  }
}

/** `contentEditable` 的真实判定（jsdom 不实现 `isContentEditable`，补看属性与祖先）。 */
function isContentEditableHost(element: HTMLElement): boolean {
  if (element.isContentEditable === true) {
    return true;
  }
  const host = element.closest('[contenteditable]');
  return host !== null && host.getAttribute('contenteditable') !== 'false';
}
