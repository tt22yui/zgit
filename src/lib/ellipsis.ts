/**
 * ZGit · 「这段文字被 CSS 截断了吗」—— 悬停展开全文的判据（一处实现）。
 *
 * 起因（2026-12-10）：历史行的提交信息是 `white-space: nowrap` + `text-overflow: ellipsis`，
 * 长的那几行只剩前半截。悬停本该把全文给人看，但**没被截断的行不需要**——弹出来只是
 * 把行里已有的字重复一遍，还挡住下面几行。
 *
 * 判据只有一条：`scrollWidth` 比 `clientWidth` 多出 1px 以上。
 *
 * 阈值取 1 而不是 0，理由与 `lib/hscroll.ts` 完全相同：亚像素缩放下 `scrollWidth`
 * 会比 `clientWidth` 多出 0.x，按 `> 0` 判会把「正好铺满」的行也当成截断。
 *
 * 用法前提：目标元素必须真的在跑「`overflow: hidden` + `text-overflow: ellipsis`」
 * 那套样式（`.hist-row .msg`），否则 `scrollWidth` 恒等于 `clientWidth`，永远判「没截断」。
 * 反过来，`display: inline` 的元素（`overflow` 不生效）也一样恒等 —— 这条判据只对
 * 「会被祖先宽度压窄的块 / flex item」成立。
 */
export interface TextWidths {
  scrollWidth: number;
  clientWidth: number;
}

/** 文字是否被截断（超出可视宽度 1px 以上）。 */
export function isEllipsized(el: TextWidths): boolean {
  return el.scrollWidth - el.clientWidth > 1;
}
