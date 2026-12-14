/**
 * ZGit · 引用（分支 / 远程 / 标签）与可达集合（纯函数）
 *
 * 对应原型 `app.js:refsFor`（188~201 行）与 `reachable`（72~84 行）：
 * - `buildRefChips` 把 `BranchSet` 摊平成「每个提交该挂哪些 ref chip」；
 * - `reachableFrom` 求某提交的祖先闭包，用于「点 ref 只看可达提交」（S-26）。
 */
import type { BranchSet, Commit } from './types';
import type { TipSpec } from '../components/Tooltip';

/**
 * 「已丢弃」提交的气泡文案（历史行角标与详情面板状态一栏**共用这一份**）。
 *
 * 起因（2026-12-11）：两处各写了一段 45~48 字的说明，同一件事两套措辞 ——
 * 改一处必然漏另一处，而且都长到在 300px 气泡里折四行。
 * 现在只留「后果 + 怎么找回来」两个信息点；「已不在任何分支上」由主行直说，不再复述。
 */
export const ORPHANED_TIP: TipSpec = {
  title: '已丢弃',
  desc: '重置后只剩 reflog（30 天后清理），右键「重置…到此版本」可放回',
};

/** chip 类型，对应 CSS `.ref.head / .ref.local / .ref.remote / .ref.tag`。 */
export type RefKind = 'head' | 'local' | 'remote' | 'tag';

/** 挂在某个提交上的一个引用标签。 */
export interface RefChip {
  kind: RefKind;
  /** 完整名（`main` / `origin/main` / `v0.1.0`） */
  name: string;
  /** 展示名（远程分支去掉 remote 前缀，过长时由组件截断） */
  label: string;
}

/** 筛选条件（点侧栏某行 / D 区选择框后写入 store.filter）。 */
export interface RefFilter {
  /** local | remote | tag，与 `Branch.isRemote` 对应 */
  kind: 'local' | 'remote' | 'tag';
  /** 展示名（`main` / `origin/main` / `v0.1.0`；当前分支为 `当前分支`） */
  name: string;
  /** 该 ref 指向的提交 hash，用于算可达集合 */
  hash: string;
  /**
   * v0.3：选择框里「当前分支」这一档的标记。
   *
   * 它只是**展示层的区别**：`name` 仍然是真实分支名（筛选逻辑不变），
   * 但选择框上要显示「当前分支」而不是分支名（D-02）。
   */
  short?: 'current';
}

/**
 * chip 的分组权重：本地分支组 → 远程分支组 → 标签组（2026-12-14 改序，前身 D-07）。
 *
 * 历史行一行里最先要回答的是「这条提交在我哪条线上」：本地分支（含当前分支）
 * 权重最高，其次是它对应的远程分支，最后才是标签 —— 标签只是时间刻度，不是泳道。
 */
function chipGroup(kind: RefKind): number {
  switch (kind) {
    case 'head':
    case 'local':
      return 0;
    case 'remote':
      return 1;
    case 'tag':
      return 2;
    default:
      return 3;
  }
}

/** 名称比较器：与 `lib/sort.ts` 同一规则（`numeric` 让 `v1.2.9` < `v1.2.10`）。 */
const CHIP_COLLATOR = new Intl.Collator('zh', { numeric: true, sensitivity: 'base' });

/** 分支名去掉 remote 前缀后是否是 main（`origin/main` 也算）。 */
function isMainBranch(chip: RefChip): boolean {
  const short = chip.kind === 'remote' ? remoteShortName(chip.name) : chip.name;
  return short === 'main';
}

/**
 * 组内比较（调用前两者同组）：当前分支 → main → 按名称。
 *
 * - 当前分支（`head`）永远排本地组第一：泳道名条摘的就是它（见 `splitPrimaryBranch`），
 *   若它按名称让位给 main，名条会指到别的分支上去；
 * - 其余分支 main 优先，再按名称自然序 —— 用户要的是「一眼看到主干，再看活分支」；
 * - 标签组不排（返回 0），保持后端 `for-each-ref` 的顺序（稳定排序不会打乱）。
 */
function compareInGroup(a: RefChip, b: RefChip): number {
  if (a.kind === 'head' || b.kind === 'head') {
    return (a.kind === 'head' ? 0 : 1) - (b.kind === 'head' ? 0 : 1);
  }
  if (a.kind === 'tag' || b.kind === 'tag') {
    return 0;
  }
  const aMain = isMainBranch(a);
  const bMain = isMainBranch(b);
  if (aMain !== bMain) {
    return aMain ? -1 : 1;
  }
  return CHIP_COLLATOR.compare(a.name, b.name);
}

/** chip 的稳定排序：先按分组权重，再按组内规则（见 {@link compareInGroup}）。 */
function compareChips(a: RefChip, b: RefChip): number {
  const group = chipGroup(a.kind) - chipGroup(b.kind);
  return group !== 0 ? group : compareInGroup(a, b);
}

/**
 * 提交行每行最多显示几个 ref 标记（固定 3 个）。
 *
 * v0.3.17：原来是设置项 `prefs.refLimit`（1 / 2 / 3）。三档里几乎没人选 1 或 2，
 * 而多一档就要让「+N 收几个」在设置页、列表、单测三处各解释一遍 —— 收成常量。
 * 选 3 的理由：一行里能同时看见「当前分支 + 一个业务分支 + 一个远程」，再多就挤掉
 * 提交信息了；超出的照旧收成 `+N`，`title` 里给全量名单。
 */
export const REF_CHIP_LIMIT = 3;

/**
 * 折叠 chip 列表（D-07 / 极端情况 ①）。
 *
 * @param chips 该提交的全部 chip（已排序）
 * @returns 要渲染的 chip + 被折叠的数量（上限见 {@link REF_CHIP_LIMIT}）
 */
export function capChips(chips: readonly RefChip[]): {
  shown: RefChip[];
  hidden: number;
  hiddenNames: string[];
} {
  const max = REF_CHIP_LIMIT;
  if (chips.length <= max) {
    return { shown: [...chips], hidden: 0, hiddenNames: [] };
  }
  const shown = chips.slice(0, max);
  const rest = chips.slice(max);
  return { shown, hidden: rest.length, hiddenNames: rest.map((chip) => chip.name) };
}

/** 名条（`primary`）与被它占用后剩下的 chip（v0.3.17，计划第 21 条「泳道名条」）。 */
export interface PrimaryBranchSplit {
  /** 该提交上优先级最高的**分支**；没有分支（只有标签 / 什么都没有）时为 `null` */
  primary: RefChip | null;
  /** 去掉 `primary` 之后剩下的 chip —— 名条占掉的那条不再出 chip（一行只说一次） */
  rest: RefChip[];
}

/**
 * 把「这一行的第一个分支」摘出来给泳道名条用。
 *
 * 判据：`chips` 是 `buildRefChips` 的产物（已按 `compareChips` 排好 本地 → 远程 → 标签），
 * 所以**第一个 `kind !== 'tag'`** 就是优先级最高的分支。
 *
 * 三条边界（都由调用方的用例钉住）：
 * - **tag 永远不出名条**：标签不是一条会前进的线，把它挂到泳道上会让人以为「这条线叫 v1.0」；
 * - 没有分支（只有 tag，或这行本来就没有 ref）→ `primary = null`，`rest` 原样返回；
 * - 一行有多个分支 → 只摘第一个，其余仍走 chip（`+N` 也按剩余算，见调用方）。
 *
 * 不改入参：返回新数组。调用方把它直接喂给 `capChips`，而 `capChips` 也已经是纯函数。
 */
export function splitPrimaryBranch(chips: readonly RefChip[]): PrimaryBranchSplit {
  const index = chips.findIndex((chip) => chip.kind !== 'tag');
  const primary = index < 0 ? null : (chips[index] ?? null);
  if (primary === null) {
    return { primary: null, rest: [...chips] };
  }
  return { primary, rest: chips.filter((_chip, at) => at !== index) };
}

/** 远程分支去掉 remote 前缀（`origin/feature/x` → `feature/x`）。 */
export function remoteShortName(name: string): string {
  const slash = name.indexOf('/');
  return slash > 0 && slash < name.length - 1 ? name.slice(slash + 1) : name;
}

/**
 * `BranchSet` → `Map<commitHash, RefChip[]>`。
 *
 * 同一个提交可能同时被本地分支、远程分支、标签引用，返回顺序固定为
 * 本地分支组（当前分支 → main → 名称）→ 远程分支组（main → 名称）→ 标签组（原序），
 * 见 `compareChips`。
 */
export function buildRefChips(branches: BranchSet): Map<string, RefChip[]> {
  const map = new Map<string, RefChip[]>();
  const push = (hash: string, chip: RefChip): void => {
    if (hash === '') {
      return;
    }
    const list = map.get(hash);
    if (list === undefined) {
      map.set(hash, [chip]);
    } else {
      list.push(chip);
    }
  };

  for (const branch of branches.local) {
    push(branch.commitHash, {
      kind: branch.isCurrent ? 'head' : 'local',
      name: branch.name,
      label: branch.name,
    });
  }
  for (const branch of branches.remote) {
    push(branch.commitHash, {
      kind: 'remote',
      name: branch.name,
      /*
       * 历史行的 remote chip 用**完整名**（`origin/main`）。
       * 原型 `refsFor()` 也是 `text: b.name`；若这里改回 `remoteShortName`，
       * 当本地 main 与 origin/main 指向不同提交时，两行都会显示成「main」，
       * 看起来像同一个 ref 被重复挂载（T5 排查确认是显示名歧义，不是重复挂载）。
       * 侧栏仍用短名，见 `remoteShortName` 的调用点。
       */
      label: branch.name,
    });
  }
  for (const tag of branches.tags) {
    push(tag.commitHash, { kind: 'tag', name: tag.name, label: tag.name });
  }

  for (const list of map.values()) {
    list.sort(compareChips);
  }
  return map;
}

/**
 * 求祖先闭包（含起点）。
 *
 * @param heads 起点 hash（通常 1 个）
 * @param commits 已加载的提交列表（按 hash 建索引）
 */
export function reachableFrom(heads: readonly string[], commits: readonly Commit[]): Set<string> {
  const byHash = new Map<string, Commit>();
  for (const commit of commits) {
    byHash.set(commit.hash, commit);
  }

  const seen = new Set<string>();
  const stack: string[] = heads.filter((hash) => hash !== '');
  while (stack.length > 0) {
    const hash = stack.pop();
    if (hash === undefined || seen.has(hash)) {
      continue;
    }
    seen.add(hash);
    const commit = byHash.get(hash);
    if (commit === undefined) {
      continue;
    }
    for (const parent of commit.parents) {
      stack.push(parent);
    }
  }
  return seen;
}

/**
 * 按 ref 筛选提交（只保留该 ref 的可达提交）。
 *
 * @param commits 全部已加载提交
 * @param filter null = 不筛选
 */
export function filterByRef(
  commits: readonly Commit[],
  filter: RefFilter | null,
): readonly Commit[] {
  if (filter === null) {
    return commits;
  }
  const visible = reachableFrom([filter.hash], commits);
  return commits.filter((commit) => visible.has(commit.hash));
}

/** 顶部筛选 chip 的文案（`只看 main`）。 */
export function filterLabel(filter: RefFilter | null): string {
  return filter === null ? '' : `只看 ${filter.name}`;
}

/** 侧栏行尾的领先/落后角标；当前分支返回空串（B 区已有 ↑↓）。 */
export function branchFlag(branch: {
  isCurrent: boolean;
  isRemote: boolean;
  ahead: number;
  behind: number;
}): string {
  if (branch.isCurrent || branch.isRemote) {
    return '';
  }
  if (branch.behind > 0) {
    return `↓${branch.behind}`;
  }
  if (branch.ahead > 0) {
    return `↑${branch.ahead}`;
  }
  return '';
}
