/**
 * ZGit · 欢迎页「最近打开的项目」的纯计算（v0.3.17 · 计划第 2 条）。
 *
 * 只有三件事值得抽出来单测：
 * 1. **条数**：v0.3.18 起**固定 8 条**（{@link RECENT_LIMIT_FIXED}），设置页不再给用户调；
 *    `RECENT_LIMIT_MAX` / `MIN` / `DEFAULT` 等常量只为 prefs 兼容与 `sanitizePrefs` 保留；
 * 2. **顺序**：按最近打开时间**倒序**。后端确实按记忆顺序返回，但那是「写入顺序」，
 *    而这一页的语义是「最近」—— 手改过 prefs、跨机器同步过来、时钟回拨都可能让两者不一致，
 *    所以这里按 `openedAt` 显式排一遍；
 * 3. **失效**：`exists` 由后端在 `list_recent_repos()` 里**顺带**刷新（`is_dir()` 一遍），
 *    前端不再逐个发 IPC 探测 —— 见 `recentVisible` 的注释。
 *
 * 渲染在 `components/Guard.tsx`（欢迎页），样式在 `styles.css` 的 `.first-run*` 段。
 */
import type { RecentRepo } from './types';

/**
 * 欢迎页固定显示的条数：**8**（v0.3.18 的产品决定）。
 *
 * 为什么不再给用户调：这一页只在「一个仓库都没开」时出现，是**过渡页**而不是工作区 ——
 * 多一条少一条没人真的在意，却要在设置里长期维护一个四档分段控件（外加一格说明文字）。
 * 8 条足够覆盖「昨天做的三个 + 上周那两个」，超过的部分依次往下排、记录不删。
 *
 * 相关的 `RECENT_LIMIT_*` 常量**保留**：`prefs.recentLimit` 还躺在老的 prefs.json 里，
 * `sanitizePrefs` 仍要把它夹成合法值（否则手改过的 999 会在别处炸），只是没有 UI 再写它。
 */
export const RECENT_LIMIT_FIXED = 8;

/** 上限：10。再多就不是「最近开过」而是一份没人维护的收藏夹了。 */
export const RECENT_LIMIT_MAX = 10;

/** 下限：1（设置项最小给 3，这里留 1 是为了 prefs 被手改时仍能给出一个合理值）。 */
export const RECENT_LIMIT_MIN = 1;

/** 默认 5（历史默认值，只为 `sanitizePrefs` 兼容旧 prefs 保留；界面用的是固定 8 条）。 */
export const RECENT_LIMIT_DEFAULT = 5;

/**
 * 把任意值夹成合法的条数。
 *
 * 非法（NaN / 负 / 字符串）一律回默认 5；合法但越界则夹到 `[MIN, MAX]`。
 * 为什么不直接 `pickNumber`：那个函数只保下限，`recentLimit: 999` 会让欢迎页
 * 一口气铺满整屏 —— 上限是这个功能自己的规则，写在它自己的模块里。
 */
export function clampRecentLimit(value: unknown): number {
  // `null` / `undefined` / 空串 / 纯空白都按「没设过」处理：
  // `Number(null)` 与 `Number('')` 都是 0，直接用会被夹成下限 1 ——
  // 于是「手删了 prefs 里的值」会变成「只显示 1 条」这种莫名其妙的结果
  if (value === null || value === undefined) {
    return RECENT_LIMIT_DEFAULT;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return RECENT_LIMIT_DEFAULT;
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) {
    return RECENT_LIMIT_DEFAULT;
  }
  return Math.min(RECENT_LIMIT_MAX, Math.max(RECENT_LIMIT_MIN, Math.round(num)));
}

/** 解析 `openedAt`；非法值当「很久以前」（排到最后），不抛错。 */
function openedValue(repo: RecentRepo): number {
  const parsed = Date.parse(repo.openedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * 这一页实际显示哪几条：**按最近打开时间倒序** → 取前 `limit` 条。
 *
 * 关于失效（`exists === false`）的处理：**不过滤掉**。
 * 用户会以为「应用弄丢了我的记录」—— 静默消失是最坏的一种诚实。这里照常返回，
 * 由渲染层标成失效态（次要色 + 「已失效」角标）并让点击走 toast。
 *
 * 也不在这里做 IPC 探测：后端 `list_recent_repos()` 已经对整表跑过一次 `is_dir()`
 * （`prefs.rs::refresh_exists`），一次 IPC 就把 10 条的存活性全带回来了；
 * 在渲染时逐条探测是 10 次多余的系统调用，还会拖慢首屏。
 * 代价：`exists` 是**读取那一刻**的快照 —— 开着欢迎页时把目录删掉，它仍然显示为可点，
 * 点下去会走 `openRepo` 的既有失败路径（行内提示「仓库路径不存在」），不会崩。
 *
 * @param repos  store 里的 `recentRepos`（可能是空数组）
 * @param limit  显示条数（会被 `clampRecentLimit` 夹一次）
 */
export function recentVisible(repos: readonly RecentRepo[], limit: unknown): RecentRepo[] {
  const count = clampRecentLimit(limit);
  // `Array.prototype.sort` 是稳定排序：同一时间戳的两条保持原有相对顺序
  return [...repos].sort((a, b) => openedValue(b) - openedValue(a)).slice(0, count);
}

/**
 * 列表里显示的名字：优先后端给的 `name`，为空则退到路径末段。
 *
 * 末段提取要兼容 `\` 与 `/`，并吃掉结尾分隔符（`D:/repo/alpha/` → `alpha`）。
 */
export function repoLabel(repo: RecentRepo): string {
  if (repo.name !== '') {
    return repo.name;
  }
  const segments = repo.path.split(/[\\/]/).filter((segment) => segment !== '');
  return segments[segments.length - 1] ?? repo.path;
}
