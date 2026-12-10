/**
 * ZGit · 「拉取散落」动效的**几何、时序与落行**（纯函数优先，v0.3.17 · 计划第 27 条）。
 *
 * 原型：`prototype/pull-stuff-anim.html`（899 行）。三条路线共用同一套「从按钮里散出去」
 * 的读法，差别只在落点（v0.4.7 起中间多了一站：先聚到统一聚集点、打捆、站住，见 `planMs`）：
 *
 * 1. **焦点在历史列表** → 记录飞向列表顶部，落一条、插一条、长一条；
 * 2. **焦点不在历史** → 记录飞进「历史」页签并缩到消失，页签角上的数字逐个累加；
 * 3. **带回标签** → 标签片飞进左栏标签列，落成一片、计数 +1。
 *
 * 三个必须照做的细节（这条的全部难点，都抽在这里用单测钉住）：
 * - 卡片是**整行缩到 28%** 的副本，落定前放大回 1，文字列与最终行重合（交叉淡出看不出位移）；
 * - 新行**按落点 index 插入**（一律插顶部会把先落的挤下去，看起来像倒放）；
 * - 页签徽标**绝对定位**（内联会把页签撑宽，飞行目标中途就漂）。
 *
 * 与第 28 条的关系：`landRow` / `collapseRow` / `landingY` 是**共用**的落行工具 ——
 * 「获取更新」也走同一套「0 高 → 长出来」，所以这里是纯函数 + 两个极薄的 DOM 助手，
 * 第 28 条直接调用，不要再复制一份。
 */
import { needsBundle } from './commitStuff';
import { DOCK } from './motionDock';

/** 一次拉取动效的固定时长（ms，原型实测值）。 */
export const PULL_T = {
  /** 主按钮按下回执 */
  press: 110,
  /** 「记录是从它身上散出去的」那道泛光 */
  glow: 340,
  /** 起手到真正开始撒卡片之间的呼吸 */
  lead: 120,
  /** 相邻两条的错峰（列表路线）—— v0.4.9 起只服务「单条」那支与页签路线 */
  rowGap: 150,
  /** 单条飞进列表 */
  flyRow: 600,
  /** 段③（列表路线·多条）：一束从聚集点飞到列表顶部 */
  spread: 200,
  /** 段③：所有副本同一帧散到各自的行 */
  unfold: 260,
  /** 展开时相邻两片的微错峰（只为读成「展开」而不是「闪现」） */
  unfoldGap: 10,
  /** 落定发生在飞行的 94%（最后 6% 只用来淡出副本） */
  landAt: 0.94,
  /** 相邻两条的错峰（页签路线） */
  tabGap: 64,
  /** 单条飞进页签 */
  flyTab: 480,
  /** 相邻两片的错峰（标签路线） */
  tagGap: 90,
  /** 单片飞进标签列 */
  flyTag: 560,
  /** 尾部停顿（三条路线各留一口气，再弹 toast） */
  tailRow: 620,
  tailTab: 520,
  tailTag: 560,
  /** 失败：按钮红底 */
  fail: 900,
} as const;

/** 历史列表的行高（与 `--row-h-hist` 一致；落点 y 全靠它算）。 */
export const ROW_H = 34;

/**
 * 一次最多聚几片到聚集点（再多错峰会把「聚」这一步拖成一秒以上，而且根本看不清）。
 * `planMs` 与编排（`usePullStuff`）共用这一个数。
 */
export const MAX_GATHER = 8;

/**
 * 一次最多展开几片（v0.4.9）。
 *
 * 与 `MAX_GATHER` 分开：聚集是「打成一捆」，8 片就够读；展开要落到真实的行上，
 * 所以按理该跟**可见行数**走（1440×900 约 13~18 行）。这个数只做防御，
 * 挡的是「列表量不到高度」时算出离谱的行数。
 */
export const MAX_SPREAD = 16;

/** 卡片是一行的缩小版：初始缩放。 */
export const CARD_SCALE = 0.28;

/** 页签路线的终态缩放（要「进到标签里」，不是停在标签上）。 */
export const TAB_SCALE = 0.06;

/** 三路线。 */
export type PullRoute = 'list' | 'tab' | 'tags';

/** 一个点（元素中心）。 */
export interface Point {
  x: number;
  y: number;
}

/** 一个矩形（直接吃 `DOMRect`）。 */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 元素中心。 */
export function centreOf(box: Box): Point {
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

/**
 * 第 `index` 条要落到哪一行（**中心点**）。
 *
 * 「落点不预先插占位行」是原型定下来的：第 i 条的目标 y 恒等于「列表顶 + i×行高 + 半个行高」，
 * 因为上面那 i 条落地时已经各占了一行 —— 落一条、插一条、列表自然往下长。
 */
export function landingY(listTop: number, index: number, rowHeight = ROW_H): number {
  return listTop + index * rowHeight + rowHeight / 2;
}

/** 标签列的落点 y：顶部往下 14px 起，每片 26px。 */
export function tagLandingY(listTop: number, index: number): number {
  return listTop + 14 + index * 26;
}

/**
 * 页签徽标的锚点：页签**右上角内侧** 4px。
 *
 * 为什么徽标必须绝对定位：内联会让页签变宽，而飞行目标是在起飞前量的 ——
 * 页签一宽，正在飞的那几张卡就会朝着一个「已经不存在的位置」飞。
 */
export function badgeAnchor(tab: Box): Point {
  return { x: tab.left + tab.width - 6, y: tab.top + 6 };
}

/**
 * 选路线：**焦点在历史列表** 才走落行，否则飞页签。
 *
 * 判据是「历史列表此刻真的看得见、且这一屏就是历史视图」，不是「用户点过列表」——
 * 变更视图里列表根本不渲染，往一个 `display:none` 的位置飞等于什么都没演。
 */
export function routeFor(view: string, listVisible: boolean): 'list' | 'tab' {
  return view === 'history' && listVisible ? 'list' : 'tab';
}

/** 一条要飞的记录（列表路线用它的文字，飞行路线用它的落点）。 */
export interface PullCardSpec {
  /** 落点中心（列表路线是那一行，页签路线是页签中心） */
  to: Point;
  /** 起始缩放 */
  fromScale: number;
  /** 终态缩放 */
  toScale: number;
  /** 弧顶抬高（每条错开一点，避免几张卡叠成一条） */
  arc: number;
  /** 旋转角度（奇偶交替，读起来是「一把撒出去」） */
  rot: number;
  /** 结束帧是否淡出（进页签 / 进标签列要淡出，落行不用） */
  fadeEnd: boolean;
  /** 时长 */
  dur: number;
}

/** 列表路线里第 `index` 条卡片的飞行参数。 */
export function rowCardPlan(from: Point, to: Point, index: number): PullCardSpec & { from: Point } {
  return {
    from,
    to,
    fromScale: CARD_SCALE,
    toScale: 1,
    // 弧顶逐条抬高：6px 的差就够让「一把撒出去」读成有序，再多会散
    arc: 56 + index * 6,
    rot: 0,
    fadeEnd: false,
    dur: PULL_T.flyRow,
  };
}

/** 页签路线里第 `index` 条卡片的飞行参数。 */
export function tabCardPlan(from: Point, to: Point, index: number): PullCardSpec & { from: Point } {
  return {
    from,
    to,
    fromScale: 0.16,
    toScale: TAB_SCALE,
    arc: 18 * (index % 2 === 0 ? -1 : 1),
    rot: index % 2 === 0 ? -3 : 3,
    fadeEnd: true,
    dur: PULL_T.flyTab,
  };
}

/** 标签路线里第 `index` 片的飞行参数。 */
export function tagCardPlan(from: Point, to: Point, index: number): PullCardSpec & { from: Point } {
  return {
    from,
    to,
    fromScale: 0.3,
    toScale: 1,
    arc: 20,
    rot: index === 0 ? -2 : 2,
    fadeEnd: false,
    dur: PULL_T.flyTag,
  };
}

/**
 * 从按钮「散出去」那一段的 keyframes（纯数字，喂给 WAAPI）。
 *
 * 0% 在按钮中心、缩到 `fromScale`；12% 就亮到 1（不然前几帧看不见）；
 * 62% 走掉大半距离并把弧顶抬到位；100% 落到目标、回到 `toScale`。
 */
/** 一帧 keyframe（只用到 transform / opacity / offset / easing）。 */
export interface FlyFrame {
  /** 索引签名只为满足 `Keyframe` 的类型要求 —— 实际只写下面这四个键 */
  [property: string]: string | number | undefined;
  transform: string;
  opacity: number;
  offset: number;
  easing?: string;
}

export function flyFrames(plan: PullCardSpec & { from: Point }): FlyFrame[] {
  const dx = plan.to.x - plan.from.x;
  const dy = plan.to.y - plan.from.y;
  return [
    {
      transform: `translate(0px,0px) scale(${plan.fromScale})`,
      opacity: 0,
      offset: 0,
    },
    {
      transform: `translate(${(dx * 0.08).toFixed(2)}px,${(dy * 0.08).toFixed(2)}px) scale(${(plan.fromScale + 0.18).toFixed(3)})`,
      opacity: 1,
      offset: 0.12,
    },
    {
      transform: `translate(${(dx * 0.62).toFixed(2)}px,${(dy * 0.58 - plan.arc).toFixed(2)}px) rotate(${plan.rot}deg) scale(${Math.min(1, plan.toScale * 2).toFixed(3)})`,
      opacity: 1,
      offset: 0.62,
      easing: 'cubic-bezier(.4,.1,.4,1)',
    },
    {
      transform: `translate(${dx.toFixed(2)}px,${dy.toFixed(2)}px) rotate(0deg) scale(${plan.toScale.toFixed(3)})`,
      opacity: plan.fadeEnd ? 0 : 1,
      offset: 1,
    },
  ];
}

/**
 * 把一行**压成 0 高**（落行前）。
 *
 * 为什么不用 React 状态：这一行已经由 store 的 `reloadLog` 渲染出来了，动画只需要把它
 * 暂时折起来、再展开 —— 直接写内联样式最快，也不会打断 React 的 diff。
 */
export function collapseRow(row: HTMLElement): void {
  const height = row.getBoundingClientRect().height;
  row.dataset.landHeight = String(height > 0 ? height : ROW_H);
  row.style.height = '0px';
  row.style.opacity = '0';
  void row.offsetHeight;
}

/**
 * 让一行从 0 高长出来（第 28 条也调这个）。
 *
 * `fresh` 为真时再加 `is-fresh`（左侧位置条 + 扫光），并在 700ms 后自己摘掉 ——
 * 与提交那条 `is-new` 是同一套语言，只是名字不同（历史行的既有类）。
 */
export function landRow(row: HTMLElement, reduceMotion: boolean, timers?: number[]): void {
  const height = Number(row.dataset.landHeight ?? ROW_H);
  if (reduceMotion) {
    row.style.height = '';
    row.style.opacity = '';
    row.classList.add('is-landed');
    return;
  }
  row.style.height = `${height}px`;
  row.style.opacity = '1';
  row.classList.add('is-landed', 'is-fresh');
  const release = (): void => {
    row.style.height = '';
    row.style.opacity = '';
    delete row.dataset.landHeight;
  };
  const clear = (): void => row.classList.remove('is-fresh');
  if (timers === undefined) {
    window.setTimeout(release, 240);
    window.setTimeout(clear, 700);
    return;
  }
  timers.push(window.setTimeout(release, 240));
  timers.push(window.setTimeout(clear, 700));
}

/**
 * 从起手到「可以再点一次」的总时长（三条路线各自的实测口径）。
 *
 * v0.4.7 起含**聚集段**：多条时先聚到统一聚集点、打捆、站住（`DOCK.gather` + `DOCK.pop`
 * + `DOCK.hold`），再按路线散出去；单条没有这一段（规范「如果是一条则没有
 * 此步骤」），公式跟着分叉，否则按钮会多禁用半秒。
 *
 * v0.4.9：聚集与展开都改成「同一帧出发」，所以这两个加数与条数无关 ——
 * 只剩展开那层很薄的 `unfoldGap` 还会随 n 涨（且被 `MAX_SPREAD` 封顶）。
 */
export function planMs(route: PullRoute, count: number): number {
  const n = Math.max(0, Math.trunc(count));
  const gather = needsBundle(n) ? DOCK.gather + DOCK.pop + DOCK.hold : 0;
  if (route === 'list') {
    /*
     * v0.4.9：多条改成「一束飞出来再展开」，与推送那边的「一束收拢」互为镜像。
     * 于是列表路线**不再随条数线性变长** —— 展开是同一帧起步，只叠一层很薄的
     * 错峰（`unfoldGap`），且最多展开 `MAX_SPREAD` 片。
     * 单条没有聚集/展开这两段，公式照旧分叉（规范「如果是一条则没有此步骤」）。
     */
    if (!needsBundle(n)) {
      return PULL_T.press + PULL_T.lead + PULL_T.flyRow + PULL_T.tailRow;
    }
    return (
      PULL_T.press +
      PULL_T.lead +
      gather +
      PULL_T.spread +
      PULL_T.unfold +
      Math.max(0, Math.min(n, MAX_SPREAD) - 1) * PULL_T.unfoldGap +
      PULL_T.tailRow
    );
  }
  if (route === 'tab') {
    return (
      PULL_T.press +
      PULL_T.lead +
      gather +
      Math.max(0, n - 1) * PULL_T.tabGap +
      PULL_T.flyTab +
      PULL_T.tailTab
    );
  }
  return (
    PULL_T.press +
    PULL_T.lead +
    gather +
    Math.max(0, n - 1) * PULL_T.tagGap +
    PULL_T.flyTag +
    PULL_T.tailTag
  );
}

/**
 * 这次拉取要演哪几条 / 几片（从「拉取前后」的差集里挑）。
 *
 * 只演**新来的**：`git pull` 之后日志顶部多出来的提交、标签集合里新增的名字。
 * 顺序保持「最新在最前」—— 落行时 index 递增，落到列表顶端往下第 0、1、2 行。
 */
export function freshItems<T>(before: readonly T[], after: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set(before.map(key));
  return after.filter((item) => !seen.has(key(item)));
}

/**
 * 这一轮真正**带回来**的提交（v1.2.6 · 修「列表加载中被拉取，整页历史重放一遍」）。
 *
 * 纯 hash 差集有一个致命前提：拉取前那一刻的日志是可信的。而列表**还在加载**时
 * （切标签 / 切仓库 / bootstrap 期间）`log` 是空的 —— 差集于是把拉取后读到的
 * **整页历史**（一页 100 条）全当成「刚拉回来的」：先聚成一捆、再展开成十六片、
 * 剩下的一次性长出来。读起来就是「我只点了一下拉取，历史被重放了一遍」。
 *
 * 所以先认**锚点**：拉取前的当前分支 HEAD。拉取后它在新日志里的位置（index）**之上**
 * 的条目，才是这次带进来的；它就在最顶上（index 0）就是一条都没带回。
 *
 * 锚点找不到（变基 / force push 改写了 hash、或者列表被文件范围 / 搜索过滤过）
 * 才退回差集 —— 这两种情况下 `before` 里本来有数据，差集是安全的。
 *
 * @param before     拉取前的日志 hash（可能为空：列表还在加载）
 * @param after      拉取后的日志（最新在最前）
 * @param beforeHead 拉取前的当前分支 HEAD（拿不到为 null）
 */
export function freshLog<T extends { hash: string }>(
  before: readonly string[],
  after: readonly T[],
  beforeHead: string | null,
): T[] {
  // 快照一点都不可信（HEAD 和历史都没到手）：宁可一场不演，也不谎报「拉回一整页」
  if (beforeHead === null && before.length === 0) {
    return [];
  }
  if (beforeHead !== null) {
    const anchor = after.findIndex((commit) => commit.hash === beforeHead);
    if (anchor >= 0) {
      return after.slice(0, anchor);
    }
  }
  const seen = new Set(before);
  return after.filter((commit) => !seen.has(commit.hash));
}
