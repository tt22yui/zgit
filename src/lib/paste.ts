/**
 * 粘贴文本的「去前后空白」处理（v1.2.x）。
 *
 * 为什么需要：从聊天窗口、网页、Excel 里复制令牌 / 密码，常常会把前后空白和换行一起带走。
 * 这些字符在密码框里**看不出来**（`type=password` 只显示圆点），却会让服务端核对失败 ——
 * 用户只会以为「密码错了」，然后一遍遍重输同一个值。
 *
 * 为什么不直接在 `onChange` 里 trim：那会把用户**正在输入**的内容也改掉（比如先粘一段带缩进
 * 的文本再手动补字），光标会跳。只处理 paste 这一次事件，副作用最小。
 */

/** 只取 `applyTrimmedPaste` 真正用到的三样东西（React 的 ClipboardEvent 结构上满足它）。 */
export interface PasteLikeEvent {
  clipboardData: { getData(format: string): string } | null;
  currentTarget: HTMLInputElement;
  preventDefault(): void;
}

/**
 * 判定粘贴文本要不要干预：返回 `null` 表示原样即可（放行浏览器默认粘贴，
 * 保留撤销栈、光标位置与富文本转换）。
 */
export function trimPaste(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed === raw ? null : trimmed;
}

/**
 * 把「去掉前后空白」的粘贴结果写回输入框。
 *
 * 返回 `true` 表示这次粘贴被接管（调用方可以顺手清掉校验错误）；
 * 返回 `false` 表示交给浏览器默认行为，什么也没做。
 *
 * 光标处理：受控输入重渲染后光标会跑到末尾，这里把它放回插入点之后 ——
 * 否则「粘在已有内容中间」会被挪到最右边，用户还得手动挪回去。
 */
export function applyTrimmedPaste(
  event: PasteLikeEvent,
  apply: (value: string) => void,
): boolean {
  const trimmed = trimPaste(event.clipboardData?.getData('text') ?? '');
  if (trimmed === null) {
    return false;
  }
  event.preventDefault();
  const el = event.currentTarget;
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? start;
  apply(el.value.slice(0, start) + trimmed + el.value.slice(end));
  const caret = start + trimmed.length;
  const restore = (): void => {
    el.setSelectionRange(caret, caret);
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(restore);
  } else {
    restore();
  }
  return true;
}
