/**
 * ZGit · 多仓库会话的**纯函数**（v0.3 §5.3 / §5.4 + 增量架构 09 §2.1）
 *
 * 这里只放「不碰 store、不碰 IPC」的东西，便于单测：
 * - `defaultUi(prefs)`：新标签的默认界面现场；
 * - `snapshotUi(state)`：把当前界面现场拍成快照；
 * - `restorePatch(snap, pushAfter)`：把快照还原成 `set()` 的补丁（开关取当前偏好）；
 * - `neighborAfterClose(visual, closed, active)`：关标签后该激活谁；
 * - `tabTitleMeta(snap)`：标题栏标签上要显示的 `{name, dirty, changeCount}`；
 * - v0.9 标签排序与关闭规则：`visualOrder` / `zoneOf` / `closableToRight` /
 *   `closableOthers` / `showsCloseButton`；
 * - v0.9 元数据归一化：`normalizeAlias` / `normalizeGroups` / `renumberPins`
 *   （规则表见架构 09 §1.5，**Rust 侧 `prefs.rs` 是落盘侧的同一张表**）。
 *
 * 说明（与架构文档的一处**实现差异**）：文档里 `TabSnapshot.data` 写作
 * `Pick<AppStore, …>`，但 `store.ts` 要 import 本文件，写成 `Pick<AppStore>`
 * 会形成循环依赖。这里用显式的数据片类型表达同一集合，字段名与方法签名完全一致。
 */
import type { RefFilter } from './refs';
import type { UiPrefs } from './prefs';
import type {
  BranchSet,
  Commit,
  CommitDetail,
  RemoteTags,
  RepoSnapshot,
  Stash,
  StashDetail,
  StatusSnapshot,
} from './types';

/** 别名长度上限（**字符**数，不是字节数；PRD ALS-02③）。 */
export const MAX_ALIAS_CHARS = 20;
/** 分组名长度上限（字符数；PRD GRP-01①）。 */
export const MAX_GROUP_CHARS = 16;
/** 会话里能登记多少个分组（与 Rust `MAX_GROUPS` 同值）。 */
export const MAX_GROUPS = 24;
/**
 * `pin` 的上限（= `u32::MAX`，与 Rust `de_lenient_pin` 的 clamp 同值）。
 *
 * 为什么要 clamp：JSON 里 `1e21` 这种「整数值但超出 u32」的 pin，Rust 侧必须落到
 * `u32::MAX`（否则序列化不回去），前端若不 clamp，两个超大 pin 的相对顺序就和 Rust
 * 不一致 —— 同一份 `prefs.json` 在两边排出两种标签顺序。
 */
export const MAX_PIN = 4294967295;
/** 分组色条的颜色种数（GRP-03③：超出后循环复用，不生成随机色）。 */
export const GROUP_COLORS = 6;

/** 每个仓库各自的界面现场（**只存内存**，Q-7 不做持久化）。 */
export interface UiSnapshot {
  view: 'history' | 'changes';
  filter: RefFilter | null;
  q: string;
  sideQ: string;
  /**
   * 单文件历史的范围（v0.3.17，计划第 5 条）：`null` = 看整条历史。
   *
   * 进界面现场（per-tab）而不是全局：每个仓库各自「正在看哪个文件的历史」，
   * 切回来应该还原；跨仓库共用一个值只会得到「切过去发现列表被别的仓库的文件过滤着」。
   */
  fileScope: string | null;
  commit: string | null;
  stash: number | null;
  file: string | null;
  msg: string;
  /**
   * 「提交后立即推送」在拍快照时的值。
   *
   * **恢复时不采用它**：这个开关是全局偏好（`prefs.pushAfter`），
   * `restorePatch(snap, pushAfter)` 由调用方传入当时的最新偏好值。
   * 保留字段只是为了快照结构完整 / 调试可读。
   */
  pushAfter: boolean;
}

/** 每个标签的轻量元信息（标题栏脏点 / 角标 / 懒加载态 / v0.9 的别名·分组·固定）。 */
export interface TabMeta {
  name: string;
  dirty: boolean;
  changeCount: number;
  /** 数据片是否已加载（跨重启恢复出来的标签先是 `false`，点开才 `true`） */
  loaded: boolean;
  /** 正在 `open_repo`（懒加载中，标签条显示加载态） */
  loading: boolean;
  /**
   * 数据可能过期（在**别的仓库**里完成了针对本仓库的写操作）。
   *
   * `loaded` 仍是 true —— 标签能正常浏览，只是快照停留在写操作之前；
   * 切回这个标签时 `activate()` 会立刻 `refreshActiveTab()` 收敛并清掉该标记。
   */
  stale?: boolean;
  /** 别名（`null` = 无别名，标签显示 `name`）；与 `SessionTab.alias` 同值 */
  alias: string | null;
  /** 所属分组名（`null` = 未分组）；与 `SessionTab.group` 同值 */
  group: string | null;
  /** 固定序号（`null` = 未固定）；与 `SessionTab.pin` 同值 */
  pin: number | null;
}

/** 非激活标签的数据片集合（数组引用直接共享，不复制 2000 条日志）。 */
export interface TabData {
  repo: RepoSnapshot | null;
  branches: BranchSet;
  log: Commit[];
  hasMore: boolean;
  status: StatusSnapshot | null;
  stashList: Stash[];
  /** 远端 tag 集合（`ok=false` / null = 未知 → 不打「本地」标）；随标签切换保留 */
  remoteTags: RemoteTags | null;
  /**
   * 详情缓存（v0.9 L5）。
   *
   * 为什么进数据片：`activate` 原来无条件把 `commitDetail` / `stashDetail` 置 null，
   * 于是每次切回来都要「清空 → 重拉」—— 详情面板**闪白**一帧，正是 PERF-03 要治的。
   * 失效规则三条：`markStale` / 写操作成功 / `lastRefreshAt` 归零。
   */
  commitDetail: CommitDetail | null;
  stashDetail: StashDetail | null;
  /** 上次 **full** 刷新完成的时刻（ms）；`0` = 从未 full 过 → 下次一定走 full */
  lastRefreshAt: number;
  /** 远端 tag 集合的取得时刻（ms）；前端 5 分钟 TTL 用它判断要不要重查 */
  remoteTagsAt: number;
}

/** 一个标签的完整现场。 */
export interface TabSnapshot {
  ui: UiSnapshot;
  meta: TabMeta;
  data: TabData;
}

/** 空的分支集合（模块级常量，避免每次新建对象导致引用变化）。 */
export const EMPTY_BRANCHES: BranchSet = { local: [], remote: [], tags: [] };

/** 新标签的默认界面现场（`pushAfter` 取偏好的默认值）。 */
export function defaultUi(prefs: Pick<UiPrefs, 'pushAfter'>): UiSnapshot {
  return {
    view: 'history',
    filter: null,
    q: '',
    sideQ: '',
    fileScope: null,
    commit: null,
    stash: null,
    file: null,
    msg: '',
    pushAfter: prefs.pushAfter,
  };
}

/** 当前 store 里与「界面现场」相关的字段（用结构化类型，避免 import store）。 */
export interface UiSource {
  view: 'history' | 'changes';
  filter: RefFilter | null;
  q: string;
  sideQ: string;
  fileScope: string | null;
  commit: string | null;
  stash: number | null;
  activeFile: string | null;
  msg: string;
  pushAfter: boolean;
}

/** 把当前界面现场拍成快照（同步、无副本）。 */
export function snapshotUi(state: UiSource): UiSnapshot {
  return {
    view: state.view,
    filter: state.filter,
    q: state.q,
    sideQ: state.sideQ,
    fileScope: state.fileScope,
    commit: state.commit,
    stash: state.stash,
    file: state.activeFile,
    msg: state.msg,
    pushAfter: state.pushAfter,
  };
}

/**
 * 快照 → `set()` 用的补丁（`activeFile` 是 store 里的字段名）。
 *
 * `pushAfter` 不由快照决定：它是**偏好**（`prefs.pushAfter`），所有标签共用一份。
 * 第 2 个参数是「切回去这一刻」的偏好值 —— 快照里那份可能已经因为用户在别的标签
 * 改过开关而过期，用它会把刚改过的偏好悄悄改回去。
 */
export function restorePatch(snap: UiSnapshot, pushAfter: boolean): {
  view: 'history' | 'changes';
  filter: RefFilter | null;
  q: string;
  sideQ: string;
  fileScope: string | null;
  commit: string | null;
  stash: number | null;
  activeFile: string | null;
  msg: string;
  pushAfter: boolean;
} {
  return {
    view: snap.view,
    filter: snap.filter,
    q: snap.q,
    sideQ: snap.sideQ,
    fileScope: snap.fileScope,
    commit: snap.commit,
    stash: snap.stash,
    activeFile: snap.file,
    msg: snap.msg,
    pushAfter,
  };
}

/**
 * 关掉 `closed` 之后该激活哪个标签（CLS-04 / 架构 09 §2.1）：
 * 优先右邻居，没有右邻居就用左邻居；只剩 1 张（或找不到）时返回 `null`。
 *
 * **参数是视觉顺序**（`visualOrder()` 的结果），不是 `openTabs`：
 * 引入固定区 / 分组区之后，用户看到的顺序和 `openTabs` 不再一致，
 * 按 `openTabs` 算邻居会出现「关了中间那张，跳到别处去了」（PRD C-3 / F-3）。
 */
export function neighborAfterClose(
  visual: readonly string[],
  closed: string,
  active: string | null,
): string | null {
  if (visual.length <= 1) {
    return null;
  }
  const index = visual.indexOf(closed);
  if (index < 0) {
    return null;
  }
  const rest = visual.filter((tab) => tab !== closed);
  if (rest.length === 0) {
    return null;
  }
  // 关的不是当前标签 → 当前标签不变
  if (active !== null && active !== closed) {
    return active;
  }
  return rest[Math.min(index, rest.length - 1)] ?? null;
}

/** 标题栏标签要显示的元信息。 */
export function tabTitleMeta(snap: { name: string; status: StatusSnapshot | null }): TabMeta {
  const changeCount = snap.status?.changes.length ?? 0;
  return {
    name: snap.name,
    dirty: changeCount > 0,
    changeCount,
    loaded: true,
    loading: false,
    stale: false,
    alias: null,
    group: null,
    pin: null,
  };
}

/**
 * 尚未加载的标签（跨重启恢复时先占位）。
 *
 * `meta` 必须传：会话里存着别名 / 分组 / 固定序号，占位 meta 若不继承它们，
 * **跨重启恢复后元数据就全没了**（D-3 / PIN-01「重启保留」）。
 * 省略时按「无元数据」处理（新标签 / 测试里的简易构造）。
 */
export function pendingTabMeta(
  name: string,
  meta?: Pick<TabMeta, 'alias' | 'group' | 'pin'>,
): TabMeta {
  return {
    name,
    dirty: false,
    changeCount: 0,
    loaded: false,
    loading: false,
    stale: false,
    alias: meta?.alias ?? null,
    group: meta?.group ?? null,
    pin: meta?.pin ?? null,
  };
}

/* ==================== v0.9 排序 / 分区 / 关闭规则（架构 09 §2.1） ==================== */

/** `visualOrder` / `zoneOf` / 关闭族只看这三个字段，不必传整个 `TabMeta`。 */
export type TabMetaLike = Pick<TabMeta, 'group' | 'pin'>;

/** 分区（渲染用，同时给出分组色条要用的分区键）。 */
export type TabZone =
  | { kind: 'fixed' }
  | { kind: 'ungrouped' }
  | { kind: 'group'; name: string; color: number };

/** 取某个标签的元数据（缺失时按「未分组 / 未固定」处理）。 */
function metaOf(
  meta: Readonly<Record<string, TabMetaLike>>,
  path: string,
): { group: string | null; pin: number | null } {
  const item = meta[path];
  return { group: item?.group ?? null, pin: item?.pin ?? null };
}

/**
 * 视觉顺序（PRD 4.3 / T-03）：
 * 固定区（`pin` 升序）→ 未分组（`openTabs` 序）→ 各分组（`groups` 序，组内 `openTabs` 序）。
 *
 * 为什么 `openTabs` 继续当唯一真值：视觉顺序是**派生量**。若把固定/分组写进
 * `openTabs` 的顺序，取消固定时得记住「原来排第几」（而 PRD 要求「回到未分组区末尾」
 * 而非原位），一旦丢失只能猜。派生方案里 `openTabs` 从不被重排，改一个 `pin` 值即可。
 *
 * 固定标签**脱离分组区**的视觉呈现（不显示色条），但它的 `group` 归属仍保留：
 * 取消固定后就回到该组（PRD 4.3 末条）。
 *
 * @param openTabs 打开顺序（旧的在前）
 * @param meta 每个标签的分组 / 固定序号
 * @param groups 分组名（数组顺序 = 创建顺序）
 */
export function visualOrder(
  openTabs: readonly string[],
  meta: Readonly<Record<string, TabMetaLike>>,
  groups: readonly string[],
): string[] {
  const fixed: string[] = [];
  const ungrouped: string[] = [];
  const byGroup = new Map<string, string[]>();
  for (const name of groups) {
    byGroup.set(name, []);
  }

  for (const path of openTabs) {
    const { group, pin } = metaOf(meta, path);
    if (pin !== null) {
      fixed.push(path);
      continue;
    }
    // 分组名不在 `groups` 里（脏数据）→ 当未分组，不能让它从标签条上消失
    const bucket = group === null ? undefined : byGroup.get(group);
    if (bucket === undefined) {
      ungrouped.push(path);
      continue;
    }
    bucket.push(path);
  }

  // `pin` 升序；`Array.prototype.sort` 在 ES2019 起是稳定排序，同号保持 `openTabs` 原序
  fixed.sort((a, b) => (metaOf(meta, a).pin ?? 0) - (metaOf(meta, b).pin ?? 0));

  const result: string[] = [...fixed, ...ungrouped];
  for (const name of groups) {
    result.push(...(byGroup.get(name) ?? []));
  }
  return result;
}

/**
 * 分区（渲染用，同时给出分组色条要用的分区键）。
 *
 * `color = groups.indexOf(name) % GROUP_COLORS`：分组数 > 6 时颜色循环复用
 * （GRP-03③），不新增随机色 —— 随机色会让同一分组在不同会话里变色。
 */
export function zoneOf(
  path: string,
  meta: Readonly<Record<string, TabMetaLike>>,
  groups: readonly string[],
): TabZone {
  const { group, pin } = metaOf(meta, path);
  if (pin !== null) {
    return { kind: 'fixed' };
  }
  if (group === null) {
    return { kind: 'ungrouped' };
  }
  const index = groups.indexOf(group);
  if (index < 0) {
    return { kind: 'ungrouped' };
  }
  return { kind: 'group', name: group, color: index % GROUP_COLORS };
}

/**
 * 两个标签是否属于同一个「可排序区」。
 *
 * 分区是派生的（`zoneOf`），所以「同区」只能这么比：
 * 固定区只跟固定区、未分组只跟未分组、分组要连**组名**一起相等。
 * 拖动排序与菜单的「向左/向右移动」都用它当门槛 —— 跨区一律不算一次合法移动。
 */
export function sameZone(a: TabZone, b: TabZone): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === 'group' && b.kind === 'group') {
    return sameGroupName(a.name, b.name);
  }
  return true;
}

/**
 * 标签条的一段（渲染用）：散标签各自一段，同组连续标签合成一段。
 */
export type TabSegment =
  | { kind: 'solo'; path: string }
  | { kind: 'group'; name: string; color: number; paths: string[] };

/**
 * 把视觉顺序切成**渲染分段**（v0.1.0 GRP-03）。
 *
 * 为什么要分段：让「同组」一眼可辨，靠的是**组内 0 间距 / 组间留白**这级结构差，
 * 而 `visualOrder()` 给的是扁平序列 —— 扁平序列上写不出「这两个之间不留空」。
 * 分组在视觉顺序里天然连续（同组标签都由同一个桶按序 push），所以顺序扫一遍、
 * 合并相邻同名即可，不用再查表，也不用改 `openTabs`。
 *
 * 固定标签不在这里出现（它有独立的 `.rt-fixed` 区），真混进来也只会退化成散标签。
 *
 * @param visual 视觉顺序（`visualOrder()` 去掉固定区后的结果）
 */
export function segmentsOf(
  visual: readonly string[],
  meta: Readonly<Record<string, TabMetaLike>>,
  groups: readonly string[],
): TabSegment[] {
  const out: TabSegment[] = [];
  for (const path of visual) {
    const zone = zoneOf(path, meta, groups);
    if (zone.kind !== 'group') {
      out.push({ kind: 'solo', path });
      continue;
    }
    const last = out[out.length - 1];
    if (last !== undefined && last.kind === 'group' && last.name === zone.name) {
      last.paths.push(path);
      continue;
    }
    out.push({ kind: 'group', name: zone.name, color: zone.color, paths: [path] });
  }
  return out;
}

/**
 * 「关闭右侧标签页」要关哪些（CLS-03）：视觉顺序里 `closed` 之后、且**非固定**的标签。
 *
 * @param visual 视觉顺序（`visualOrder()` 的结果）
 */
export function closableToRight(
  visual: readonly string[],
  closed: string,
  meta: Readonly<Record<string, TabMetaLike>>,
): string[] {
  const index = visual.indexOf(closed);
  if (index < 0) {
    return [];
  }
  return visual.slice(index + 1).filter((path) => metaOf(meta, path).pin === null);
}

/**
 * 「关闭其他标签页」要关哪些（CLS-02）：除 `target` 与**所有固定标签**外的全部。
 *
 * @param openTabs 打开顺序（旧的在前）
 */
export function closableOthers(
  openTabs: readonly string[],
  target: string,
  meta: Readonly<Record<string, TabMetaLike>>,
): string[] {
  return openTabs.filter((path) => path !== target && metaOf(meta, path).pin === null);
}

/**
 * `×` 是否渲染（v0.3.18 收窄后的规则，架构 09 §2.4 / PRD F-4）。
 *
 * **唯一条件：非固定标签恒显 `×`。**
 *
 * 为什么不再看「只剩几张」：v0.3.18 删掉了右键菜单里的「关闭 / 关闭其他 / 关闭右侧 / 移除」
 * （本应用不是浏览器，见 `TabContextMenu.tsx` 文件头），`×` 从此是**唯一**的关闭入口 ——
 * 若继续沿用旧规则「只剩 1 张就不画 ×」，用户关到只剩一个仓库时**再也关不掉它**，
 * 只能去改 `prefs.json`。旧规则里的「关闭后进空态由右键承担」那条前提已经不存在了。
 *
 * 固定标签仍然永不渲染 `×`：固定 = 不会误关，留一颗最可能被误点的入口在标签上，
 * 等于给「误关」留了一条路（取消固定后 `×` 立刻回来）。
 *
 * @param _openTabsLength **参数保留以兼容既有调用点**；标签数量不再参与判定。
 * @param pin 固定序号（`null` = 未固定 → 渲染 `×`）
 */
export function showsCloseButton(_openTabsLength: number, pin: number | null): boolean {
  return pin === null;
}

/* ==================== v0.9 切换性能（架构 09 §3.2 L1/L2/L3） ==================== */

/** probe → full 的兜底间隔：超过这个时间没 full 过，即使 HEAD 没变也补一次（15s）。 */
export const REFRESH_TTL_MS = 15_000;
/** 远端 tag 集合的前端 TTL（5 分钟；与后端 `REMOTE_TAGS_TTL` 同值）。 */
export const REMOTE_TAGS_TTL_MS = 300_000;
/** probe 的合并窗口：快速连点标签时把多次刷新折叠成一次。 */
export const PROBE_DEBOUNCE_MS = 150;

/**
 * probe（fast status）与上一份完整 status 合并（L3）。
 *
 * `fast` 模式不算行数（`add/del = null`），直接上屏会让文件行数从「+3 −1」闪成「+?」——
 * 那就是 PERF-02 说的「再跳一次」。规则：**同一路径、同一状态字母、同一暂存侧**就沿用
 * 旧行数；新出现的文件没有旧值可继承，老老实实给 `null`（前端显示 `+?`，诚实优于编造）。
 */
export function mergeCounts(prev: StatusSnapshot | null, next: StatusSnapshot): StatusSnapshot {
  if (prev === null) {
    return next;
  }
  const known = new Map<string, { add: number | null; del: number | null; binary: boolean }>();
  for (const change of prev.changes) {
    known.set(`${change.path}\u0000${change.status}\u0000${change.staged ? '1' : '0'}`, {
      add: change.add,
      del: change.del,
      binary: change.binary,
    });
  }
  const changes = next.changes.map((change) => {
    if (change.add !== null || change.del !== null) {
      return change;
    }
    const hit = known.get(`${change.path}\u0000${change.status}\u0000${change.staged ? '1' : '0'}`);
    return hit === undefined ? change : { ...change, ...hit };
  });
  return { ...next, changes };
}

/**
 * 用 status 的 `branch.*` 头补 `repo` 快照（L2）。
 *
 * 切标签路径上 `refresh_repo` 传 `withStatus=false`（省掉一次完整 status），
 * 于是 `changeCount` / `worktreeClean` / 分支 / ahead-behind 得由 `get_status` 的结果回填 ——
 * 这就是「status 每次切换只跑一次」的落地方式。
 *
 * `headHash` 取 `oid` 前 7 位：与后端 `rev-parse --short` 的默认宽度一致
 * （`repo.headHash` 一直是 7 位，不一致会让 `headMoved` 判断永远为真）。
 */
export function patchRepoFromStatus(
  repo: RepoSnapshot,
  branch: StatusSnapshot['branch'] | null | undefined,
  changeCount: number,
): RepoSnapshot {
  const next: RepoSnapshot = {
    ...repo,
    changeCount,
    worktreeClean: changeCount === 0,
  };
  if (branch === null || branch === undefined) {
    return next;
  }
  const head = branch.head ?? '';
  const detached = head === '(detached)' || head === '';
  next.detached = detached;
  if (head !== '') {
    next.currentBranch = detached ? 'HEAD' : head;
  }
  const oid = branch.oid;
  if (oid !== null && oid !== '') {
    next.headHash = oid.slice(0, 7);
  }
  // 没有 upstream → ahead/behind 是「未知」而不是「齐平」：后端也是这么给的（None）
  next.ahead = branch.upstream === null ? null : branch.ahead;
  next.behind = branch.upstream === null ? null : branch.behind;
  return next;
}

/* ============ v0.9 元数据归一化（架构 09 §1.5 规则 5~8，Rust 侧同表） ============ */

/**
 * 按**码点**（不是字节、也不是 UTF-16 码元）截断，与 Rust `truncate_chars` 同口径。
 *
 * 导出给输入框用：HTML 的 `maxlength` 属性按 **UTF-16 码元**计数，一个 emoji 占 2，
 * 于是 `maxlength={20}` 实际只能输 10 个 emoji —— 而 `normalizeAlias` 是按码点算 20 的。
 * 两者不一致时用户会遇到「明明没到 20 个字符却打不进去」（v0.9 回归修复）。
 */
export function limitChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

/**
 * `busy.label`（「拉取中」）→ 能拼进句子的动词（「拉取」）。
 *
 * 两个后缀都剥：`中` 是现在的写法（v0.3.1 起 `busy.label` 不再带句尾省略号），
 * `…` 是历史写法（旧会话 / 旧快照里可能还残留 `拉取中…`），两种都必须能读。
 *
 * `TabContextMenu` 的禁用原因（「这个仓库正在拉取，完成后再关闭」）与
 * `store::closeBlockedByBusy` 的 toast 是同一句话：两处各拼一遍字符串，
 * 改文案时必然只改一边，用户就会看到「菜单说拉取、toast 说获取」。
 */
export function busyVerb(label: string): string {
  const trimmed = label.replace(/…$/, '').replace(/中$/, '');
  return trimmed === '' ? label : trimmed;
}

/**
 * 标签文案（别名 / 分组名）的裁剪口径，**与 Rust `prefs.rs::trim_label` 逐字符对齐**。
 *
 * 不能用 `String.prototype.trim()`：JS 的 `trim` 会去掉 U+FEFF（BOM）却**保留** U+0085（NEL），
 * 而 Rust 的 `char::is_whitespace` 正好相反。差异虽小，但会让「截 20/16 字符」与
 * 「同名分组去重」在同一份数据上得出两种结果。
 *
 * 显式写成「`\s` + `\uFEFF`，两端」：`\s` 本身不含 NEL，所以 NEL 天然被保留，
 * 与 Rust 侧 `c.is_whitespace() && c !== '\u{0085}'` 的集合完全一致。
 */
export function trimLabel(text: string): string {
  return text.replace(/^[\s\uFEFF]+|[\s\uFEFF]+$/g, '');
}

/** 分组名是否同名（忽略大小写；两侧都已 trim）。 */
export function sameGroupName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * 别名归一化（架构 09 §1.5 规则 5）：trim → 空归 `null` → 按字符截 {@link MAX_ALIAS_CHARS}。
 *
 * 按字符而不是字节：中英混排时按字节截会把一个汉字砍成半个，落盘后出现替换符。
 */
export function normalizeAlias(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const text = trimLabel(raw);
  if (text === '') {
    return null;
  }
  return limitChars(text, MAX_ALIAS_CHARS);
}

/**
 * `groups` 归一化（规则 6）：trim、丢空、**忽略大小写去重保留首次拼写**、
 * 每项截 {@link MAX_GROUP_CHARS} 字符、总上限 {@link MAX_GROUPS}。
 */
export function normalizeGroups(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      continue;
    }
    const text = trimLabel(item);
    if (text === '') {
      continue;
    }
    const truncated = limitChars(text, MAX_GROUP_CHARS);
    if (result.some((existing) => sameGroupName(existing, truncated))) {
      continue;
    }
    if (result.length >= MAX_GROUPS) {
      break;
    }
    result.push(truncated);
  }
  return result;
}

/**
 * `pin` 归一化（与 Rust `de_lenient_pin` 同口径）：只接受**有限、整数值、≥1** 的 number，
 * 并 clamp 到 {@link MAX_PIN}；`0` / 负数 / 小数 / `NaN` / `Infinity` / 非数字 → `null`。
 *
 * `1.0` / `1e2` / `1e21` 都算「整数值」（`Number.isInteger` 为真），Rust 侧用
 * `as_f64().fract() == 0` 表达同一件事 —— 双端必须对同一份数据给出同一个结果。
 */
export function normalizePin(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1) {
    return null;
  }
  return Math.min(raw, MAX_PIN);
}

/**
 * 固定序号重编号（规则 8）：按 `(pin 升序, 原序)` 稳定排序后重新编号 `1..n`，
 * 未固定的保持 `null`。非法值先经 {@link normalizePin} 落成 `null`。
 *
 * 重复值不报错，按出现顺序依次给号 —— 用户看到的是「固定区里还是这几张，顺序没变」。
 */
export function renumberPins(pins: readonly (number | null)[]): (number | null)[] {
  const valid = pins.map((pin) => normalizePin(pin));
  const order = valid
    .map((pin, index) => ({ pin, index }))
    .filter((item): item is { pin: number; index: number } => item.pin !== null)
    .sort((a, b) => (a.pin === b.pin ? a.index - b.index : a.pin - b.pin));
  const result: (number | null)[] = valid.map(() => null);
  order.forEach((item, rank) => {
    result[item.index] = rank + 1;
  });
  return result;
}

/**
 * 一条标签的 `group` 归一化 + **孤儿补登记**（规则 7，会就地改 `groups`）。
 *
 * 命中已登记的分组时用**登记的拼写**（忽略大小写匹配）：前端色条按
 * `groups.indexOf(name)` 取色，拼写不一致就取不到色。
 */
export function normalizeTabGroup(raw: unknown, groups: string[]): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const text = trimLabel(raw);
  if (text === '') {
    return null;
  }
  const truncated = limitChars(text, MAX_GROUP_CHARS);
  const existing = groups.find((item) => sameGroupName(item, truncated));
  if (existing !== undefined) {
    return existing;
  }
  if (groups.length >= MAX_GROUPS) {
    // 登记不进去就别硬塞归属，否则会出现「指向不存在分组的标签」
    return null;
  }
  groups.push(truncated);
  return truncated;
}
