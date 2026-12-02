/**
 * ZGit · 侧栏「标签 / 贮藏」排序（纯函数，计划第 14 条）
 *
 * 为什么放在前端：两个列表本来就在内存里（`branches.tags` / `stashList`），排序是纯展示层
 * 的事。后端保持「一次 `for-each-ref` 拿全量」不变，不为排序多加一次 IPC，也不让后端记
 * 偏好 —— 同一份 refs 数据在不同窗口 / 不同仓库标签页可以各有各的排法。
 *
 * 两条硬规则：
 * 1. **名称一律走 `Intl.Collator('zh', {numeric:true})`**。裸 `localeCompare` 会把
 *    `v0.1.10` 排到 `v0.1.2` 前面 —— 这正是当初后端改成按时间排的原因，别把它引回来。
 * 2. **不就地排序**：入参是 store 里的数组，`sort()` 会改到 store 的原数组（React 看不出
 *    变化，别处的引用也会跟着变）。一律先 `slice()`。
 */
import { parseTime } from './time';

/** 四种排序：名称升 / 降、时间新→旧、时间旧→新。 */
export type SortMode = 'name-asc' | 'name-desc' | 'time-desc' | 'time-asc';

/** 出厂默认：时间新→旧（最近打的标签 / 最新的贮藏先看到）。 */
export const DEFAULT_SORT: SortMode = 'time-desc';

/** 全部合法取值，供偏好校验使用（顺序即菜单顺序）。 */
export const SORT_MODES: readonly SortMode[] = ['name-asc', 'name-desc', 'time-desc', 'time-asc'];

/**
 * 名称比较器。
 *
 * `numeric: true` 让 `v0.1.2` < `v0.1.10`；`sensitivity: 'base'` 让 `main` 与 `Main`
 * 排在同一个位置（tiebreak 再按原序，结果稳定）。
 */
const COLLATOR = new Intl.Collator('zh', { numeric: true, sensitivity: 'base' });

/** 是否是时间类排序（决定标签行要不要在行尾补时间）。 */
export function isTimeSort(mode: SortMode): boolean {
  return mode === 'time-asc' || mode === 'time-desc';
}

/**
 * 排序一个 ref 列表（标签 / 贮藏都适用）。
 *
 * @param list 原始列表（不会被修改）
 * @param mode 排序方式
 * @param keys 取「名称」与「时间」的访问器；`time` 给 ISO 字符串
 * @returns 新数组
 */
export function sortRefs<T>(
  list: readonly T[],
  mode: SortMode,
  keys: { name: (item: T) => string; time: (item: T) => string },
): T[] {
  const copy = list.slice();
  if (copy.length < 2) {
    return copy;
  }
  const byName = (left: T, right: T): number =>
    COLLATOR.compare(keys.name(left), keys.name(right));
  /*
   * 时间排序的比较：**未知时间（空串 / 非法）永远排最后**，不管方向。
   *
   * 反过来的话「时间 旧→新」会把没有时间的条目排到最前面 —— 那是列表里最不可信的一档，
   * 却占着最显眼的位置。`parseTime` 返回 null 即未知。
   */
  const timeOf = (item: T): number | null => {
    const date = parseTime(keys.time(item));
    return date === null ? null : date.getTime();
  };
  switch (mode) {
    case 'name-asc':
      copy.sort((left, right) => byName(left, right));
      return copy;
    case 'name-desc':
      copy.sort((left, right) => byName(right, left));
      return copy;
    case 'time-asc':
    case 'time-desc': {
      const dir = mode === 'time-asc' ? 1 : -1;
      copy.sort((left, right) => {
        const a = timeOf(left);
        const b = timeOf(right);
        if (a === null && b === null) {
          return byName(left, right);
        }
        if (a === null) {
          return 1;
        }
        if (b === null) {
          return -1;
        }
        // 同一秒的两个标签 / 两条贮藏：用名称自然序做 tiebreak，顺序不随刷新抖动
        return a === b ? byName(left, right) : (a - b) * dir;
      });
      return copy;
    }
    default:
      return copy;
  }
}
