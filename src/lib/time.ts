/**
 * ZGit · 时间格式化（纯函数）
 *
 * 移植自 `prototype/app.js:shortTime/fullTime`（56~71 行）。
 * 后端一律传 ISO 8601 带时区字符串（git `%aI` 原样），格式化只在这里做一次，
 * 所以**不要**在组件里再 `new Date().toLocaleString()`。
 */

/** 两位补零。 */
export function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 解析 ISO 字符串；非法输入返回 null（非法时组件显示空串而不是 `Invalid Date`）。 */
export function parseTime(ts: string): Date | null {
  if (typeof ts !== 'string' || ts.trim() === '') {
    return null;
  }
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 当天零点的时间戳，用于按「自然日」算天数差（避免 23:59 → 00:01 被算成 1 天）。 */
function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

const DAY_MS = 86_400_000;

/**
 * 列表里的短时间：今天 → `HH:mm`；昨天 → `昨天`；7 天内 → `N 天前`；更早 → `MM-DD`。
 *
 * @param ts ISO 8601 字符串
 * @param now 参考时间（测试注入，默认取当前时间）
 */
export function shortTime(ts: string, now: Date = new Date()): string {
  const date = parseTime(ts);
  if (date === null) {
    return '';
  }
  const dayDiff = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (dayDiff === 0) {
    return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }
  if (dayDiff === 1) {
    return '昨天';
  }
  if (dayDiff > 1 && dayDiff < 7) {
    return `${dayDiff} 天前`;
  }
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * 详情面板的完整时间：`YYYY-MM-DD HH:mm`（本地时区）。
 *
 * @param ts ISO 8601 字符串
 * @param now 保留参数以保持签名一致（完整时间不需要相对参考）
 */
export function fullTime(ts: string, now: Date = new Date()): string {
  void now;
  const date = parseTime(ts);
  if (date === null) {
    return '';
  }
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    ` ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  );
}

/**
 * `lastFetchAt` 的展示文案（P1-3）。
 *
 * @param ts ISO 8601 字符串；null = 从未获取
 * @param now 参考时间
 */
export function fetchHint(ts: string | null, now: Date = new Date()): string {
  if (ts === null || ts.trim() === '') {
    return '从未获取';
  }
  const relative = shortTime(ts, now);
  return relative === '' ? '从未获取' : `上次获取 ${relative}`;
}

/**
 * 工具行副标题的「相对时间」（R-1：**不带「上次获取」前缀**）。
 *
 * `4 分钟前` / `刚刚` / `从未获取`。完整时间只进 `title`（`fullTime`）。
 */
export function fetchRelative(ts: string | null, now: Date = new Date()): string {
  if (ts === null || ts.trim() === '') {
    return '从未获取';
  }
  const date = parseTime(ts);
  if (date === null) {
    return '从未获取';
  }
  const diffMs = Math.max(0, now.getTime() - date.getTime());
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) {
    return '刚刚';
  }
  if (minutes < 60) {
    return `${minutes} 分钟前`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours} 小时前`;
  }
  const days = Math.floor(hours / 24);
  if (days < 30) {
    return `${days} 天前`;
  }
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 时间显示方式（来自 `UiPrefs.time`）。 */
export type TimeDisplay = 'relative' | 'absolute';

/**
 * 历史列表的时间列（D-06 之后的统一入口）。
 *
 * - `relative` → 与 `shortTime` 一致（今天 `HH:mm` / 昨天 / N 天前 / `MM-DD`）；
 * - `absolute` → `10-28 15:42`（跨年时带年份 `2025-10-28 15:42`）。
 */
export function fmtListTime(
  ts: string,
  mode: TimeDisplay = 'relative',
  now: Date = new Date(),
): string {
  if (mode === 'relative') {
    return shortTime(ts, now);
  }
  const date = parseTime(ts);
  if (date === null) {
    return '';
  }
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const md = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (date.getFullYear() !== now.getFullYear()) {
    return `${date.getFullYear()}-${md} ${clock}`;
  }
  return `${md} ${clock}`;
}
