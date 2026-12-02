/**
 * 「仓库停在哪种中间态」→ 一个能直接塞进句子的中文动词。
 *
 * 为什么单独一个文件：同一个词要在**三处**出现，且必须一模一样 —— 冲突视图的按钮
 * （`完成合并` / `放弃合并`）、状态栏的入口（`合并中 · 2 个未解决`）、
 * 放弃确认弹窗的标题（`放弃这次合并？`）。三处各写一份 switch 的必然结果是
 * 「变基」在某处被写成「rebase」，用户在同一个操作里看到两种叫法。
 *
 * `kind` 用 `string` 而不是 `OpState['kind']`：状态栏与弹窗只拿到后端回传的字符串，
 * 认不出来的值统一落到「操作」，绝不因为一个陌生的 kind 让界面炸掉。
 */
export function opVerb(kind: string): string {
  switch (kind) {
    case 'merging':
      return '合并';
    case 'rebasing':
      return '变基';
    case 'cherryPicking':
      return '拣选';
    case 'reverting':
      return '反转';
    /*
     * `unmerged`（索引里有未合并项，但不是多步操作的中途 —— 典型是「贮藏并更新」
     * 恢复改动撞车）：没有属于它的收尾动作，但状态栏仍要给它一个词
     * （「解冲突中 · 2 个未解决」），否则会退化成「操作中」。
     */
    case 'unmerged':
      return '解冲突';
    default:
      // `idle` / 未知值：调用方本不该在这里渲染，给它一个中性词兜底
      return '操作';
  }
}
