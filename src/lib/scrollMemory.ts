/**
 * ZGit · 历史列表的滚动位置记忆（v0.9 T05b，PRD C-6）。
 *
 * 为什么单独一个模块而不是塞进 store：
 * 1. 滚动是**每帧都可能发生**的事件，写进 zustand 会让整棵订阅树重算 ——
 *    这正是我们要避免的那类开销（PERF-02「不跳一下」的另一面）；
 * 2. 它只是「标签 → 一个数字」，没有派生逻辑、没有订阅者，放在 store 里纯属污染；
 * 3. 内存里的弱数据：进程退出即丢，不该进 `perRepo`（那会被 `saveCurrent` 序列化思路带偏）。
 *
 * key 用**仓库规范键**（`lib/paths.ts::repoKey`：正斜杠 + 去尾斜杠 + 按平台折叠大小写，
 * Win/mac 折、Linux 不折）：`openTabs` 里同一个仓库是原样拼写，但别处传进来的可能是
 * 另一种拼写；不归一化就会出现「走了再回来位置丢了」。
 *
 * v0.3.17：以前这里自带一份 `replace(/\\/g, '/').toLowerCase()`，注释写着
 * 「不能 import store，会成环」。现在实现落在 `lib/paths.ts`（只依赖 `./types` 与
 * `./platform`，不碰 store / React / Tauri），没有环 —— 三份重复实现由此合一。
 */

import { repoKey } from './paths';

/** 标签路径 → 上次滚动位置（px）。 */
const positions = new Map<string, number>();

/**
 * 记下某个标签的滚动位置。
 *
 * 只在 `off` 为 false 时写：调用方（`HistoryList` 的 `onScroll`）用 rAF 节流，
 * 每帧最多写一次 —— 这个函数本身不做节流，它必须便宜到随便调。
 */
export function rememberScroll(path: string, offset: number): void {
  if (!Number.isFinite(offset) || offset < 0) {
    return;
  }
  positions.set(repoKey(path), offset);
}

/**
 * 取某个标签的滚动位置（`null` = 没记过，调用方保持现状）。
 *
 * **不删除**记录：切走 → 切回 → 再切走时位置仍然有效（用户会来回看同一个仓库）。
 * 唯一的清理点是标签关闭（`forgetScroll`），避免关掉的仓库一直占一个表项。
 */
export function takeScroll(path: string): number | null {
  return positions.get(repoKey(path)) ?? null;
}

/** 忘掉某个标签的位置（标签关闭 / 移除时调）。 */
export function forgetScroll(path: string): void {
  positions.delete(repoKey(path));
}

/** 清空全部（测试与「重置界面」用）。 */
export function clearScrollMemory(): void {
  positions.clear();
}
