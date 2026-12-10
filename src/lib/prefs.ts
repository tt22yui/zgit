/**
 * ZGit · 界面偏好层（v0.3，`localStorage['zgit.prefs.v1']` 是**唯一权威**）
 *
 * 设计要点（架构文档 §5.2 / D2）：
 * 1. **不读也不写 Rust `Prefs.theme`**：主题只认这里，避免「设置里改了、重启又变回去」的双源残留；
 * 2. **逐项校验**：`sanitizePrefs` 对每个字段做白名单 / 数值范围校验，任何非法值静默回默认；
 * 3. **损坏兜底**：`JSON.parse` 包在 `try/catch` 里，非法 JSON → `DEFAULT_PREFS` 深拷贝（不抛）；
 * 4. **写盘时机**：每个设置项改动当场写（S-06）；列宽只在 `pointerup` 写（D-05）。
 *
 * 首帧防闪：`index.html` 里的内联脚本会先读 `zgit.theme`（镜像键）把 `data-theme` 打上，
 * 这里解析出真实主题后再校正一次，并把结果镜像回 `zgit.theme`。
 *
 * ## 跨平台（v0.8）：默认值与迁移
 *
 * - `DEFAULT_PREFS` 由 `defaultsFor(PLATFORM)` 生成，工具类字段（editor / filesMgr / shell）
 *   取**本平台**表的默认项；
 * - `sanitizePrefs(raw, platform)` 是「Windows 老 prefs 在 mac 上打开」的**唯一**修复点：
 *   key 不在本平台表里 → key + path 一起换成默认；key 合法但 path 是别平台的形态 →
 *   只重置 path（用户选的程序没错，只是路径不属于这个系统）。
 * - `v` **保持 1**：升到 v2 会让 `source['v'] !== 1` 命中「整体回默认」，
 *   把用户的主题 / 列宽 / SSH 私钥全部清空 —— 迁移不需要新版本号，逐字段校验已经够了。
 *
 * ## v0.3.17（三段式）：两个设置项被移除
 *
 * 「列表密度」（`density`）与「每行最多显示标记」（`refLimit`）连同界面上的两行一起去掉了：
 * 默认密度本来就是唯一合理的那个，每行 3 个标记也够用 —— 留着两个几乎没人改的开关只是
 * 以后每次改列表都要多考虑一档。
 *
 * 老 `prefs.json` / localStorage 里那两条**不需要迁移**：`sanitizePrefs` 只读下面这份
 * 白名单里的键，多出来的键自然被忽略（用户不会看到报错，也不会被清空别的字段）。
 * 也**不提供**隐藏开关（`?density=compact` 之类）：留一层暗门等于两条代码路径，
 * 而「删掉」的价值恰恰是不再需要维护第二档。
 */
import { PLATFORM, type Platform } from './platform';
import { clampRecentLimit, RECENT_LIMIT_DEFAULT } from './recent';
import { DEFAULT_SORT, SORT_MODES, type SortMode } from './sort';
import {
  CUSTOM_KEY,
  defaultKeyOf,
  defaultPathOf,
  isCustomKey,
  isForeignPath,
  isSamePath,
  isStandardPath,
  toolKeys,
  type ToolKind,
} from './tools';

/**
 * 主题四态：`auto` = 跟随系统。
 *
 * `light` / `warm` 是两套浅色（石墨 / 暖沙），见 `ResolvedTheme`。
 * 新增 `warm` 时三处必须同步，否则会出现「设置里能选、重启又变回去」或首帧闪色：
 * 本类型的白名单（`sanitizePrefs`）、`ResolvedTheme`、`index.html` 的首帧脚本。
 */
export type ThemeMode = 'dark' | 'light' | 'warm' | 'auto';
/** 时间显示方式。 */
export type TimeMode = 'relative' | 'absolute';
/** 实际生效的主题（`auto` 解析后只有这三种）。 */
export type ResolvedTheme = 'dark' | 'light' | 'warm';

/** 历史列表列宽（`desc` 缺省 = 自动撑满）。 */
export interface ColWidths {
  /** 泳道列宽；undefined = 用 CSS 兜底（66px），语义同 `desc` */
  graph?: number;
  desc?: number;
  hash: number;
  author: number;
  /** 时间列；可选是为了兼容「这一列还不存在」的老 prefs（读到 undefined 走默认 80） */
  time?: number;
}

/** `zgit.prefs.v1` 的完整结构。 */
export interface UiPrefs {
  v: 1;
  theme: ThemeMode;
  time: TimeMode;
  pushAfter: boolean;
  editor: string;
  editorPath: string;
  filesMgr: string;
  filesMgrPath: string;
  shell: string;
  shellPath: string;
  /**
   * SSH 私钥路径（空串 = 用系统 `~/.ssh` 的默认规则）。
   *
   * 这里只是**界面镜像**：真正生效的是 Rust 的 `prefs.json.sshKey`，
   * 启动时由 `bootstrap` 同步过去（见 store.bootstrap 第 1 步）。
   */
  sshKey: string;
  /**
   * Git 可执行文件路径（空串 = 用 PATH 里的 `git`）。
   *
   * 与 [`sshKey`] 同款：UI 侧只是**镜像**，真正生效的是 Rust 的 `prefs.json.gitPath`，
   * 写入后由 `bootstrap` 重新探测一次（`set_git_path` 会顺带清掉探测缓存）。
   * 存在的理由：有人把 Git 装在非默认路径，PATH 里没有它就永远探测不到。
   */
  gitPath: string;
  cols: ColWidths;
  /**
   * 「未暂存」框是否用**树视图**（v0.3.1）。
   *
   * 两个框**各自独立**记忆（允许上树下平铺）：文件少时平铺更直观，
   * 目录深时树更省地方，同一个仓库里两种需求常常同时存在。
   * `false` = 平铺（默认，保持老行为）。
   */
  changeTreeUnstaged: boolean;
  /** 「已暂存」框是否用树视图（语义同 [`changeTreeUnstaged`]）。 */
  changeTreeStaged: boolean;
  /**
   * 右侧详情里的「变更文件清单」是否用树视图（v0.3.17 散条完整版）。
   *
   * 与上面两个同构：只是**展示方式**，跟仓库 / 标签无关，所以进偏好而不是进快照。
   * 默认平铺 —— 详情里的文件通常只有一两个，树是给「一次改了十几个文件」那种提交用的。
   */
  detailTree: boolean;
  /**
   * 侧栏「标签 / 贮藏」的排序方式（计划第 14 条）。
   *
   * 按**分区**各存一份，**不按仓库**：这是「我怎么看列表」的展示偏好，跟开哪个仓库无关
   * （折叠态 `fold[path][section]` 按仓库记，是因为分支名天然按仓库不同，两者不是一回事）。
   * 缺字段 / 非法值一律回 `DEFAULT_SORT`（时间新→旧）。
   */
  sort: SortPrefs;
  /**
   * 欢迎页「最近打开的项目」最多显示几条（v0.3.17 · 计划第 2 条）。
   *
   * 默认 5、上限 10（`lib/recent.ts` 的 `RECENT_LIMIT_*`）。缺字段 / 非法值走同一条
   * 夹取规则 —— 读取和写入口径一致，才不会出现「设置里能选、重启又变回去」。
   */
  recentLimit: number;
  /**
   * 左侧栏宽度（v0.4.0，拖动改宽）。
   *
   * `undefined` = 用户没拖过，走 CSS 出厂值（220 / 窄屏 196·180·152）。
   * 一旦拖过就记住绝对值 —— 这是「我就要这么宽」，比跟着断点走更符合预期。
   */
  sidebarW?: number;
  /** 右侧详情面板宽度（同上；出厂 400 / 窄屏 340·300·260）。 */
  detailW?: number;
}

/** 两个分区各自的排序方式。 */
export interface SortPrefs {
  tags: SortMode;
  /** 这里的「名称」是贮藏消息的首行 */
  stash: SortMode;
}

/* ==================== 侧栏 / 详情面板宽度（拖动改宽，v0.4.0） ==================== */

/**
 * 可以拖动改宽的两块面板。
 *
 * 只有这两块：中间 D 区永远吃剩余宽度（它是列表 + 详情的主要阅读区，定宽没有意义）。
 */
export type ResizablePane = 'sidebar' | 'detail';

/**
 * 面板最小宽度。
 *
 * `sidebar` 148：比出厂 220 窄 72，仍装得下「泳道 40 + 名字 + 徽标」三段的行；
 * `detail` 240：`d-meta` 那两列（56px 标签 + 内容）加起来的最小可用宽度。
 * 窄屏媒体查询里给的是 152 / 260 —— 那是**出厂值**，不是下限，所以下限再低一档。
 */
export const PANE_MIN = { sidebar: 148, detail: 240 } as const;

/**
 * 面板最大宽度。
 *
 * 不设上限的话，拖到 1200px 会把中间的列表挤成一条 —— 用户很难自己拖回来
 * （把手就在边缘，看不见中间还剩多少）。360 / 640 是「再多也没有信息量」的位置：
 * 侧栏一行的内容是「图标 + 分支名 + 徽标」，详情是「提交信息 + 文件清单」。
 */
export const PANE_MAX = { sidebar: 360, detail: 640 } as const;

/** 中间 D 区的最小宽度：拖动时给它留够，别让列表被两侧压成一条。 */
export const PANEL_MIN = 240;

/**
 * 把手与边距的固定开销（两个 10px 热区的一半 + 一点余量）。
 *
 * 拖动时算可用宽度要扣掉它，否则「刚好拖到头」时中间那一栏还会差几个像素。
 */
const PANE_RESERVE = 16;

/**
 * 把「想拖到的宽度」钳进合法范围（纯函数，可直接单测）。
 *
 * 三重约束，取最紧的那个：
 * 1. 面板自己的 `PANE_MIN` / `PANE_MAX`；
 * 2. **视口预算**：`视口宽 - 另一块面板 - PANEL_MIN - 固定开销` —— 窗口只有 1000px 时
 *    右侧详情不该还占 640；
 * 3. 预算是负的（窗口极窄）时退回 `PANE_MIN`，至少保证拖出来的值是个正数。
 *
 * @param pane 哪块面板
 * @param raw 期望宽度（起始宽度 + 位移）
 * @param viewportW 视口宽度（`window.innerWidth`）
 * @param otherW 另一块面板的实测宽度（`null` = 没渲染，按 0 算）
 */
export function clampPaneWidth(
  pane: ResizablePane,
  raw: number,
  viewportW: number,
  otherW: number | null,
): number {
  const budget = viewportW - (otherW ?? 0) - PANEL_MIN - PANE_RESERVE;
  const max = Math.max(PANE_MIN[pane], Math.min(PANE_MAX[pane], budget));
  return Math.round(Math.min(max, Math.max(PANE_MIN[pane], raw)));
}

/**
 * 从原始 prefs 里取面板宽度。
 *
 * 非法值（缺失 / 非数字 / 负数 / 超出硬上限）一律当成 `undefined` = 「用户没拖过」，
 * 走 CSS 的出厂值（含窄屏媒体查询）—— 这比钳到一个莫名的数字更符合直觉：
 * 手改坏了 prefs 的人应该看到默认界面，而不是「窄了一条缝的侧栏」。
 */
function pickPaneWidth(value: unknown, pane: ResizablePane): number | undefined {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num < PANE_MIN[pane] || num > PANE_MAX[pane]) {
    return undefined;
  }
  return Math.round(num);
}

/** 权威键（唯一允许写的地方就是本模块）。 */
export const PREF_KEY = 'zgit.prefs.v1';
/** 主题镜像键：只给 `index.html` 首帧防闪用。 */
export const THEME_MIRROR_KEY = 'zgit.theme';

/** 列宽默认值与最小值（`desc` / `graph` 没有默认值 = 用 CSS 兜底）。 */
export const COL_MIN = { graph: 40, desc: 180, hash: 64, author: 64, time: 64 } as const;
/** 列宽上限：只给泳道列设，避免把手动太宽把提交信息挤没。 */
export const COL_MAX: Partial<Record<keyof ColWidths, number>> = { graph: 320 };
/**
 * 三列元数据（哈希 / 作者 / 时间）的**统一出厂宽度**，与 `styles.css` 的
 * `--c-meta` 必须是同一个数（那边取不了 TS 常量，改这里记得同步改那边）。
 *
 * 为什么是 80：7 位短 sha 约 50px、相对时间「10-28 15:42」约 79px（等宽 12px × 0.6em），
 * 刚好装得下——已经贴着临界线，再窄就不行。代价：`absolute` 模式跨年
 * （`2025-10-28 15:42`，约 115px）必然省略号，时间列又不可拖，
 * 想看完整时间只能去详情面板。
 */
export const META_COL_W = 80;
export const COL_DEFAULT = {
  graph: 66,
  hash: META_COL_W,
  author: META_COL_W,
  time: META_COL_W,
} as const;

/**
 * 上一版的出厂列宽（hash 92 / author 110）。
 *
 * 读到这两个值就当作「用户从没拖过这一列」，跟着新出厂值走 —— 否则老用户的
 * localStorage 里存着 92/110，改完默认值他们看到的还是旧的，这次统一等于没生效。
 * 用户亲手拖出来的其它任何值都原样保留。
 */
const LEGACY_COL_DEFAULT = { hash: 92, author: 110 } as const;

/**
 * 按平台生成一份默认值（照原型 `app.js:2747` 的 `DEFAULT_PREFS`，工具项按平台分叉）。
 *
 * @param platform 目标平台
 */
export function defaultsFor(platform: Platform = PLATFORM): UiPrefs {
  const editor = defaultKeyOf('editor', platform);
  const filesMgr = defaultKeyOf('filesMgr', platform);
  const shell = defaultKeyOf('shell', platform);
  return {
    v: 1,
    // 计划第 11 条：默认跟随系统深浅（'auto'），不再硬编 dark
    theme: 'auto',
    time: 'relative',
    // 计划第 10 条：默认**不**在提交后自动推送（推上去就删不掉，交给用户显式点）
    pushAfter: false,
    editor,
    editorPath: defaultPathOf('editor', editor, platform),
    filesMgr,
    filesMgrPath: defaultPathOf('filesMgr', filesMgr, platform),
    shell,
    shellPath: defaultPathOf('shell', shell, platform),
    sshKey: '',
    gitPath: '',
    // 两个框都默认**平铺**：老用户升级上来看到的列表必须和以前逐行一致
    changeTreeUnstaged: false,
    changeTreeStaged: false,
    // 详情面板的文件清单同样默认平铺（同上：升级后观感不变）
    detailTree: false,
    // 计划第 14 条：两个分区都默认「时间 新→旧」
    sort: { tags: DEFAULT_SORT, stash: DEFAULT_SORT },
    // 计划第 2 条：欢迎页最多显示 5 条最近项目（上限 10，见 `lib/recent.ts`）
    recentLimit: RECENT_LIMIT_DEFAULT,
    cols: { hash: COL_DEFAULT.hash, author: COL_DEFAULT.author, time: COL_DEFAULT.time },
  };
}

/**
 * 全部默认值（当前平台）。
 *
 * 保持「模块级常量」的形态：`store.ts` 把它当初始状态、`SettingsModal` 的
 * 「恢复默认」也读它，改成函数会牵动一批调用点。
 */
export const DEFAULT_PREFS: UiPrefs = defaultsFor(PLATFORM);

/**
 * 深拷贝默认值（避免调用方拿到同一个 `cols` 对象）。
 *
 * @param platform 目标平台；默认当前平台（既有调用零改动）
 */
export function cloneDefaults(platform: Platform = PLATFORM): UiPrefs {
  const defaults = defaultsFor(platform);
  // `cols` / `sort` 都是嵌套对象，必须逐层复制 —— 否则两个调用方共用同一个对象，
  // 一边改排序另一边静默跟着变（`setPref('sort', …)` 是整对象替换，但 `resetPrefs`
  // 可能被调用方就地改）。
  return { ...defaults, cols: { ...defaults.cols }, sort: { ...defaults.sort } };
}

function pickOne<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function pickNumber(value: unknown, fallback: number, min: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num < min) {
    return fallback;
  }
  return Math.round(num);
}

/**
 * 校验 / 迁移一类工具（`key` + 对应路径）。
 *
 * 四条规则（顺序不能换）：
 * 1. key 不在**本平台**表里、也不是 `custom`（典型场景：`cmd` / `explorer` 这些
 *    Windows-only key 跟着老 prefs 落到了 mac）→ key 与 path **一起**换成该平台默认项：
 *    程序本身都不存在了，旧路径必然也无效；
 * 2. path 是**别平台形态**（`C:\...` / `*.exe`）→ **只**重置 path，保留 key：
 *    用户选的程序没错，只是这台机器上它装在别处；
 * 3. `custom` → 原样保留（路径就是用户资产），只有规则 2 才动它；
 * 4. key 合法、path 在家 → 收敛成「预设」；path 跑到别处 → **改判 `custom`、路径照旧**。
 *
 * 规则 4 是 v1.3 的核心：新规则下「预设」的语义是「这个程序装在该在的地方」，
 * 用户改不了预设的路径（见设置 → 工具）。所以老 prefs 里「预设 + 非默认路径」
 * 这个组合必须有个落点 —— 判成 `custom` 能让用户的行为**一点不变**
 * （还是那个 exe），只是下拉里从「VS Code」变成「自定义」。
 * 硬按预设走会把路径丢掉（用户会突然发现「用编辑器打开」换了个程序），那条不做。
 */
function migrateTool(
  kind: ToolKind,
  source: Record<string, unknown>,
  platform: Platform,
): { key: string; path: string } {
  const rawKey = source[kind];
  const rawPath = source[`${kind}Path`];
  const known =
    typeof rawKey === 'string' && (isCustomKey(rawKey) || toolKeys(kind, platform).includes(rawKey));
  if (!known) {
    const key = defaultKeyOf(kind, platform);
    return { key, path: defaultPathOf(kind, key, platform) };
  }
  const key = rawKey as string;
  /*
   * 路径字段缺失（老版本没存过 / 被手改坏）时才需要回填 —— 但 `custom` **没有**默认路径可回填。
   *
   * 为什么不能对 custom 走 `defaultPathOf`：它是 `progOf(list, key).p`，找不到 key 就兜底到
   * 表里第一项（编辑器 = VS Code）。于是 `{editor:'custom'}` 缺路径会变成
   * `/Applications/Visual Studio Code.app` —— 一个用户从没选过的路径，还带着 VS Code 的名字
   * 冒到提示气泡 / toast 里（与 `toolName` 修掉的是同一个谎，只是藏在迁移层）。
   * 留空才诚实：前端会提示重新选一个（同下面「别平台形态」那条的口径）。
   */
  const stored = typeof rawPath === 'string' ? rawPath : isCustomKey(key) ? '' : defaultPathOf(kind, key, platform);
  if (isForeignPath(stored, platform)) {
    // 自定义档没有「默认路径」可回填：清空比塞一个别的平台的路径诚实（前端会提示重选）
    return { key, path: isCustomKey(key) ? '' : defaultPathOf(kind, key, platform) };
  }
  if (isCustomKey(key)) {
    return { key, path: stored };
  }
  if (isSamePath(stored, defaultPathOf(kind, key, platform)) || isStandardPath(kind, key, stored, platform)) {
    return { key, path: stored };
  }
  return { key: CUSTOM_KEY, path: stored };
}

/**
 * 逐字段校验一份「可能来自 localStorage 的任意值」。
 *
 * 任何字段非法都只回退该字段，不影响其它字段；`v !== 1` 时整体回默认（S-06 ③）。
 *
 * @param raw 反序列化后的任意值
 * @param platform 目标平台；默认当前平台（既有调用零改动）。
 *   显式传参只为单测：想验「Windows 老 prefs 在 mac 上打开」不必真的跑在 mac 上。
 */
export function sanitizePrefs(raw: unknown, platform: Platform = PLATFORM): UiPrefs {
  if (raw === null || typeof raw !== 'object') {
    return cloneDefaults(platform);
  }
  const source = raw as Record<string, unknown>;
  if (source['v'] !== 1) {
    return cloneDefaults(platform);
  }

  const defaults = cloneDefaults(platform);

  // 工具三项走「key 白名单 + 跨平台迁移」两步（见 `migrateTool`）
  const editor = migrateTool('editor', source, platform);
  const filesMgr = migrateTool('filesMgr', source, platform);
  const shell = migrateTool('shell', source, platform);

  const colsRaw = (source['cols'] ?? {}) as Record<string, unknown>;
  // 旧出厂值视为「没设过」，跟着新默认走（见 `LEGACY_COL_DEFAULT`）
  const rawHash = pickNumber(colsRaw['hash'], COL_DEFAULT.hash, COL_MIN.hash);
  const rawAuthor = pickNumber(colsRaw['author'], COL_DEFAULT.author, COL_MIN.author);
  const cols: ColWidths = {
    hash: rawHash === LEGACY_COL_DEFAULT.hash ? COL_DEFAULT.hash : rawHash,
    author: rawAuthor === LEGACY_COL_DEFAULT.author ? COL_DEFAULT.author : rawAuthor,
    time: pickNumber(colsRaw['time'], COL_DEFAULT.time, COL_MIN.time),
  };
  const descNum = Number(colsRaw['desc']);
  if (Number.isFinite(descNum) && descNum >= COL_MIN.desc) {
    cols.desc = Math.round(descNum);
  }
  const graphNum = Number(colsRaw['graph']);
  if (Number.isFinite(graphNum) && graphNum >= COL_MIN.graph) {
    cols.graph = Math.min(COL_MAX.graph ?? graphNum, Math.round(graphNum));
  }

  /*
   * 排序偏好：逐分区校验，缺字段 / 非法值各自回默认。
   *
   * 老 prefs（这一版之前写出来的）没有 `sort` 字段 —— 不能整段丢成默认，
   * 否则用户以后新增的第三个分区也会跟着回默认；按分区取，缺哪个补哪个。
   */
  const sortRaw = (source['sort'] ?? {}) as Record<string, unknown>;
  const sortMode = (value: unknown): SortMode =>
    typeof value === 'string' && (SORT_MODES as readonly string[]).includes(value)
      ? (value as SortMode)
      : DEFAULT_SORT;
  const sort: SortPrefs = { tags: sortMode(sortRaw['tags']), stash: sortMode(sortRaw['stash']) };

  return {
    v: 1,
    theme: pickOne(source['theme'], ['dark', 'light', 'warm', 'auto'] as const, defaults.theme),
    time: pickOne(source['time'], ['relative', 'absolute'] as const, defaults.time),
    pushAfter: typeof source['pushAfter'] === 'boolean' ? source['pushAfter'] : defaults.pushAfter,
    editor: editor.key,
    editorPath: editor.path,
    filesMgr: filesMgr.key,
    filesMgrPath: filesMgr.path,
    shell: shell.key,
    shellPath: shell.path,
    sshKey: typeof source['sshKey'] === 'string' ? source['sshKey'] : defaults.sshKey,
    gitPath: typeof source['gitPath'] === 'string' ? source['gitPath'] : defaults.gitPath,
    // 布尔字段统一走「不是 true 就是 false」：缺字段 / 手改坏的类型都回落默认（平铺）
    changeTreeUnstaged:
      typeof source['changeTreeUnstaged'] === 'boolean'
        ? source['changeTreeUnstaged']
        : defaults.changeTreeUnstaged,
    changeTreeStaged:
      typeof source['changeTreeStaged'] === 'boolean'
        ? source['changeTreeStaged']
        : defaults.changeTreeStaged,
    detailTree:
      typeof source['detailTree'] === 'boolean' ? source['detailTree'] : defaults.detailTree,
    sort,
    cols,
    /*
     * 欢迎页最近项目条数：夹取规则与 `lib/recent.ts::clampRecentLimit` 同一份实现，
     * 免得「载入时夹一次、保存时夹一次」两套逻辑各自漂移。
     */
    recentLimit: clampRecentLimit(source['recentLimit']),
    // 面板宽度：非法值 → undefined（走 CSS 出厂值），见 `pickPaneWidth`
    sidebarW: pickPaneWidth(source['sidebarW'], 'sidebar'),
    detailW: pickPaneWidth(source['detailW'], 'detail'),
  };
}

/** 读偏好：任何异常（含非法 JSON）静默回默认。 */
export function loadUiPrefs(): UiPrefs {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (raw === null || raw.trim() === '') {
      return cloneDefaults();
    }
    return sanitizePrefs(JSON.parse(raw));
  } catch {
    return cloneDefaults();
  }
}

/** 写偏好：隐私模式下写不进去也不算错（静默）。 */
export function saveUiPrefs(prefs: UiPrefs): void {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  } catch {
    /* 忽略：无痕 / 存储配额用尽 */
  }
}

/** 系统是否是深色（`matchMedia` 不可用时按深色处理，与默认主题一致）。 */
export function systemPrefersDark(): boolean {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return true;
  }
}

/** `theme` 三态 → 实际色（`auto` 跟随系统）。 */
export function resolveTheme(mode: ThemeMode, systemDark: boolean = systemPrefersDark()): ResolvedTheme {
  if (mode === 'auto') {
    return systemDark ? 'dark' : 'light';
  }
  return mode;
}

/**
 * 把偏好作用到 DOM：`data-theme` + `zgit.theme` 镜像。
 *
 * v0.3.17：原来这里还会 `toggle('is-compact')`，密度设置删掉后不再有第二个外观维度 ——
 * 顺带清掉了 `body.is-compact` 那一整套 CSS，所以这里也不该再写这个类
 * （留着会让人以为还有隐藏的紧凑模式）。
 *
 * 第一个参数因此不再被读取，但仍然**留在签名里**：它属于调用方的既有形状
 * （`DiffWindow.tsx` 等 8 处），同批改那些文件的不是本次改动，收掉参数只会平白
 * 扩大 diff。下划线前缀是给 `noUnusedParameters` 看的。
 */
export function applyPrefsToDom(_prefs: UiPrefs, resolved: ResolvedTheme): void {
  document.documentElement.dataset['theme'] = resolved;
  try {
    localStorage.setItem(THEME_MIRROR_KEY, resolved);
  } catch {
    /* 隐私模式下不可写 */
  }
}

/**
 * 订阅系统主题变化。
 *
 * @returns 取消订阅函数（`matchMedia` 不可用时是空函数）
 */
export function subscribeSystemTheme(onChange: (dark: boolean) => void): () => void {
  try {
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (event: MediaQueryListEvent): void => {
      onChange(event.matches);
    };
    query.addEventListener('change', handler);
    return () => {
      query.removeEventListener('change', handler);
    };
  } catch {
    return () => undefined;
  }
}

/**
 * 订阅「**别的窗口**改了偏好」（v0.7）。
 *
 * 为什么需要它：主窗口和 `?win=diff` 对比窗口是**两个 WebView**，共用一份
 * localStorage。主窗口切主题只会改自己的 `data-theme`，已经在开着的对比窗口
 * 会一直停在旧配色（它自己没有主题入口）。`storage` 事件只在「别的文档写入」时
 * 触发，正好是这两者之间唯一现成的通道。
 *
 * 回调拿到的偏好已经过 `loadUiPrefs()` 的逐字段校验，主题也解析成具体色，
 * 调用方直接 `applyPrefsToDom()` / 落 store 即可，不用再解析一遍。
 *
 * @returns 取消订阅函数（`localStorage` 不可用时是空函数）
 */
export function subscribeCrossWindowPrefs(
  onChange: (prefs: UiPrefs, resolved: ResolvedTheme) => void,
): () => void {
  try {
    const handler = (event: StorageEvent): void => {
      // `key === null`：别的窗口调了 `localStorage.clear()`，按「全部重读」处理
      if (event.key !== null && event.key !== PREF_KEY && event.key !== THEME_MIRROR_KEY) {
        return;
      }
      const next = loadUiPrefs();
      onChange(next, resolveTheme(next.theme));
    };
    window.addEventListener('storage', handler);
    return () => {
      window.removeEventListener('storage', handler);
    };
  } catch {
    return () => undefined;
  }
}
