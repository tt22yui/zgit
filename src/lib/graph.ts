/**
 * ZGit · 提交泳道图计算（纯函数，零依赖）
 *
 * 移植自 `prototype/app.js:computeGraph`（105~142 行），语义完全一致：
 * - 输入是**已经排好序**的 `Commit[]`（git `--date-order` 输出）；
 * - 泳道用「该泳道当前期待的下一个提交 hash」表示，`null` 表示空闲槽位；
 * - 同一提交被多条泳道引用时必须收敛到一条（`merges`），否则会出现重复节点；
 * - 合并提交的第二个及以后父提交若已在泳道里则复用，否则占用空闲槽位（`extra`）。
 *
 * 不使用 `git log --graph`：图前缀会污染 `\x1f/\x1e` 分隔符解析，且无法参与虚拟滚动定位。
 */
import type { Commit } from './types';

/** 泳道调色板大小，与 `styles.css` 的 `--lane-0..4` 一致。 */
export const LANE_COLOR_COUNT = 5;

/** 一条连线（泳道下标 → 泳道下标）。 */
export interface GraphEdge {
  from: number;
  to: number;
}

/** 提交节点类型：普通 / 合并。 */
export type GraphNodeType = 'normal' | 'merge';

/** 一行泳道图的完整绘制数据。 */
export interface GraphRow {
  /** 该行的提交 */
  commit: Commit;
  /** 节点所在泳道下标 */
  lane: number;
  /** 本行绘制前的泳道快照（上半段连线） */
  before: Array<string | null>;
  /** 本行绘制后的泳道快照（下半段连线） */
  after: Array<string | null>;
  /** 需要收敛的重复泳道（从 `from` 弯到本节点 `to`） */
  merges: GraphEdge[];
  /** 合并提交的额外父提交连线（从本节点 `from` 弯到父提交泳道 `to`） */
  extra: GraphEdge[];
  /** 本行需要绘制的泳道数（至少 1） */
  laneCount: number;
  /** 节点颜色，形如 `var(--lane-2)` */
  color: string;
  /** 节点类型 */
  type: GraphNodeType;
}

/**
 * 泳道下标 → 调色板槽位（0..LANE_COLOR_COUNT-1，负数也能安全取模）。
 *
 * 三个 `lane*` 函数共用它：颜色 / 名条淡底 / 名条描边必须是同一档，
 * 否则第 6 条泳道会拿到「lane-1 的底色 + lane-2 的描边」这种串色的名条。
 */
function laneSlot(index: number): number {
  return ((index % LANE_COLOR_COUNT) + LANE_COLOR_COUNT) % LANE_COLOR_COUNT;
}

/** 泳道下标 → CSS 变量色（与原型 `color()` 一致，负数也能安全取模）。 */
export function laneColor(index: number): string {
  return `var(--lane-${laneSlot(index)})`;
}

/** 泳道下标 → 名条淡底令牌（`--lane-N-tint`，16%）—— **读令牌，不在 JS 里拼 rgba**。 */
export function laneTintVar(index: number): string {
  return `var(--lane-${laneSlot(index)}-tint)`;
}

/** 泳道下标 → 名条描边令牌（`--lane-N-line`，34%）。 */
export function laneLineVar(index: number): string {
  return `var(--lane-${laneSlot(index)}-line)`;
}

/**
 * 计算整份提交列表的泳道布局。
 *
 * @param commits 已排序的提交列表（首条通常是最新提交）
 * @returns 与输入等长的行数据；空输入返回空数组
 */
export function computeGraph(commits: readonly Commit[]): GraphRow[] {
  /** 每条泳道期待的下一个提交 hash；null = 空闲 */
  const lanes: Array<string | null> = [];
  const rows: GraphRow[] = [];

  for (const commit of commits) {
    // 1) 决定本提交落在哪条泳道：已有泳道引用它 → 复用；否则找空闲槽位；再否则新增
    let lane = lanes.indexOf(commit.hash);
    if (lane === -1) {
      lane = lanes.indexOf(null);
      if (lane === -1) {
        lane = lanes.length;
      }
    }

    const before = lanes.slice();
    const merges: GraphEdge[] = [];

    // 2) 其它泳道也在等待本提交 → 收敛到本泳道（分叉汇合点）
    for (let i = 0; i < lanes.length; i += 1) {
      if (i !== lane && lanes[i] === commit.hash) {
        merges.push({ from: i, to: lane });
        lanes[i] = null;
      }
    }

    // 3) 第一个父提交接管本泳道
    const firstParent = commit.parents.length > 0 ? commit.parents[0] ?? null : null;
    lanes[lane] = firstParent;

    // 4) 其余父提交：已在泳道里则复用，否则占空闲槽位，再否则新增泳道
    const extra: GraphEdge[] = [];
    for (const parent of commit.parents.slice(1)) {
      let parentLane = lanes.indexOf(parent);
      if (parentLane === -1) {
        parentLane = lanes.indexOf(null);
        if (parentLane === -1) {
          lanes.push(parent);
          parentLane = lanes.length - 1;
        } else {
          lanes[parentLane] = parent;
        }
      }
      extra.push({ from: lane, to: parentLane });
    }

    // 5) 把尾部空闲泳道裁掉，避免图越来越宽
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
      lanes.pop();
    }

    rows.push({
      commit,
      lane,
      before,
      after: lanes.slice(),
      merges,
      extra,
      laneCount: Math.max(before.length, lanes.length, lane + 1, 1),
      color: laneColor(lane),
      type: commit.parents.length > 1 ? 'merge' : 'normal',
    });
  }

  return rows;
}

/**
 * 生成一行泳道 SVG 的 path/线元素（不含 `<svg>` 壳）。
 *
 * 与原型 `graphSvg()` 的几何完全一致：行高 30、中线 15、横向步长 13、起点 9。
 * 返回的是 React 可直接渲染的几何参数，避免在前端组件里复制贴图逻辑。
 */
export interface GraphLine {
  x: number;
  y1: number;
  y2: number;
  color: string;
  /** 这一段属于「还没推送」的区间 → 渲染时压一档不透明度（`--lane-un-op`） */
  dim: boolean;
  /**
   * 这一段的两端有一条**已经不在任何 ref 上**（被 reset 丢弃）→ 再压一档（`--lane-orphan-op`）。
   *
   * 与 `dim` 分开而不是复用：`dim` 说的是「还没推送」（还会被推上去），
   * `orphaned` 说的是「已经不在这条历史里」（永远推不上去了）。两种未来，不该共用一个
   * 令牌 —— 调其中一个的浓淡时，不该被迫连另一个一起动。
   */
  orphaned: boolean;
}

export interface GraphCurve {
  /** SVG `d` 属性 */
  d: string;
  color: string;
  /** 同 `GraphLine.dim` */
  dim: boolean;
  /** 同 `GraphLine.orphaned` */
  orphaned: boolean;
}

export interface GraphGeometry {
  width: number;
  height: number;
  /** 上半段垂直线 */
  upper: GraphLine[];
  /** 下半段垂直线 */
  lower: GraphLine[];
  /** 贝塞尔弯线（merges + extra） */
  curves: GraphCurve[];
  /** 节点圆 */
  node: {
    cx: number;
    cy: number;
    r: number;
    fill: string;
    stroke: string;
    strokeWidth: number;
    dim: boolean;
    /**
     * 虚线段长（`stroke-dasharray`）；`null` = 实线。
     *
     * 只给「已不在任何 ref 上」（`Commit.orphaned`）的节点用：那些提交已经不在任何
     * 会前进的历史里，虚线 + 灰描边是「这一圈不成立」的通用画法，也不会和
     * 「实心/空心」这套推送语义抢通道（推送与否继续由实心/空心表达）。
     */
    dash: string | null;
  };
  /** 合并提交的内点（未选中时才有） */
  mergeDot: { cx: number; cy: number; r: number; fill: string; dim: boolean } | null;
}

/** 默认行高：仅 `graphGeometry()` 未收到 `rowHeight` 时兜底（真机由 `HistoryList`
 *  的 `ROW_HEIGHT` 传入）。数值与 `--row-h-hist` 保持一致，免得单测拿默认值算出
 *  与实际渲染不同的几何。 */
const DEFAULT_ROW_HEIGHT = 34;
const X_STEP = 13;
const X_START = 9;

/**
 * 曲线在节点圆里「藏」多深。
 *
 * 旧实现把 merges 画到圆心、extra 从圆心出发。曲线在圆心处切线竖直，但只要有斜率，
 * 它离开圆的半径 `r` 处已经横向偏出去 1~2px —— 露在圆环外的第一段就是个小三角尖，
 * 看起来像节点的「毛刺」。现在把端点收进圆环内侧（`mid ± r`），曲线从圆的
 * 正上/正下方竖直冒出来，圆环盖住衔接处，肉眼看不到折角。
 */
const NODE_CLEAR = 3.7;

/**
 * 弯线的控制点，按半行高的比例取。
 *
 * 旧值贴着端点（`mid - 7`）：两条泳道隔得远时，曲线在极短的一段里完成横向位移，
 * 拐出来是个折角。改成 0.62 / 0.38 之后两端切线都竖直，中间 24% 完成横移，才是顺的 S 形。
 */
const CURVE_HEAD = 0.62;
const CURVE_TAIL = 0.38;

/** 泳道下标 → 横坐标。 */
export function laneX(index: number): number {
  return X_START + index * X_STEP;
}

/**
 * 计算泳道 SVG 几何。
 *
 * @param row `computeGraph` 的一行
 * @param selected 是否是当前选中行（选中时节点实心、无内点）
 * @param background 节点未选中时的填充色。**必须等于该行的实际背景**，
 *   否则空心节点中心会露出一块不同深浅的「芯」（`--bg` 比行背景 `--bg-sub` 深一档）。
 *   行背景随 hover / 选中变化，所以统一用行上定义的 `--row-bg` 变量，不在 JS 里判状态。
 * @param rowHeight 行高（必须与列表行高的**实际值**一致，现在是 30）。
 *   **不能写死** —— 以前「紧凑」密度把行高压到 24 时，几何仍按 30 画就会让相邻行的 SVG
 *   上下各溢 3px，跨行的合并弯线在重叠带里接不上。v0.3.17 删掉密度设置后只剩 30 这一档，
 *   但参数保留：它是纯函数与 `styles.css`（`--row-h-hist`）之间唯一的耦合点。
 * @param pushSet 未推送提交的 hash 集合；不传 = 全都不算未推送（既有的「全实线」观感）
 * @param prevHash 上一行的提交 hash，用来判上半段那端的「子」还在不在本地
 * @param orphanedSet 「已经不在任何 ref 上」（后端 `Commit.orphaned`）的 hash 集合；
 *   不传 = 没有这一档，几何与改动前逐字段一致（老调用方与老用例不受影响）
 * @param offChainSet 「不在 HEAD 祖先链上」（后端 `Commit.offChain`）的 hash 集合；
 *   不传 = 没有这一档。它只压**线**的浓度（与「未推送」共用一个令牌），
 *   **不动节点形态** —— 那几行的节点要留在「实心」，说的是「提交还在，只是这条路不是当前的」。
 */
export function graphGeometry(
  row: GraphRow,
  selected: boolean,
  background: string = 'var(--row-bg)',
  rowHeight: number = DEFAULT_ROW_HEIGHT,
  pushSet?: ReadonlySet<string>,
  prevHash?: string | null,
  orphanedSet?: ReadonlySet<string>,
  offChainSet?: ReadonlySet<string>,
): GraphGeometry {
  const height = rowHeight;
  const mid = rowHeight / 2;
  const width = laneX(row.laneCount - 1) + X_START;
  const color = laneColor;
  const upper: GraphLine[] = [];
  const lower: GraphLine[] = [];
  const curves: GraphCurve[] = [];

  /**
   * 「这一段算不算还没推送」的判据：**两端任一端没推送就算**。
   *
   * 只看父端（它连向谁）是不够的：最后一个本地提交连向它已发布的父时，那条边一端在本地、
   * 一端已出门。按父端判会让它保持实色 —— 正好亮在最需要读「从哪断」的那一行上，
   * 反而是整张图最扎眼的一段。
   */
  const unpushed = (hash: string | null | undefined): boolean =>
    hash !== undefined && hash !== null && pushSet !== undefined && pushSet.has(hash);
  const selfDim = unpushed(row.commit.hash);
  const prevDim = unpushed(prevHash);

  /**
   * 「这一端已经不在当前分支上」——判据同样是**两端任一端**，理由与 `unpushed` 一致：
   * 被丢弃的提交连向它还在分支上的父时，那条边跨越了「已经没有了」和「还在」的分界，
   * 整条压淡才能把这个跳变读出来。
   */
  const orphaned = (hash: string | null | undefined): boolean =>
    hash !== undefined && hash !== null && orphanedSet !== undefined && orphanedSet.has(hash);
  const selfOrphaned = orphaned(row.commit.hash);
  const prevOrphaned = orphaned(prevHash);

  /**
   * 「这一端不在当前链上」（v0.3.17）。
   *
   * 与 `unpushed` **共用同一个淡化档**（`--lane-un-op`）—— 两者说的都是「这段线不是
   * 当前要走的路」，只是原因不同（一个还没推、一个不在 HEAD 链上）。判据同样是
   * **两端任一端**：那条跨越分界的边要整条压淡，跳变才读得出来。
   */
  const offChain = (hash: string | null | undefined): boolean =>
    hash !== undefined && hash !== null && offChainSet !== undefined && offChainSet.has(hash);
  const selfOff = offChain(row.commit.hash);
  const prevOff = offChain(prevHash);

  /*
   * 一条边只画一次 —— 否则同一条边会被「竖线 + 弯线」画两遍，露出半截多余的线头：
   * 1. 本行收敛走的泳道（`merges.from`）：这条边由弯线表达，竖线画到中线就悬空了；
   * 2. 本行被第二父边新建的泳道（`extra.to` 且本行之前不存在）：弯线已经从节点走到行底，
   *    再补一根「中线→行底」的竖线，它的顶端会在弯线接点上方冒出一个小尖。
   */
  const mergedAway = new Set(row.merges.map((merge) => merge.from));
  const bornHere = new Set(
    row.extra.filter((edge) => row.before[edge.to] == null).map((edge) => edge.to),
  );

  row.before.forEach((hash, index) => {
    if (hash === null || mergedAway.has(index)) {
      return;
    }
    upper.push({
      x: laneX(index),
      y1: 0,
      y2: mid,
      color: color(index),
      dim: unpushed(hash) || prevDim || offChain(hash) || prevOff,
      orphaned: orphaned(hash) || prevOrphaned,
    });
  });
  row.after.forEach((hash, index) => {
    if (hash === null || bornHere.has(index)) {
      return;
    }
    lower.push({
      x: laneX(index),
      y1: mid,
      y2: height,
      color: color(index),
      dim: selfDim || unpushed(hash) || selfOff || offChain(hash),
      orphaned: selfOrphaned || orphaned(hash),
    });
  });
  for (const merge of row.merges) {
    const from = laneX(merge.from);
    const to = laneX(merge.to);
    // 终点收进圆环（`mid - NODE_CLEAR`），圆盖住衔接处，见 NODE_CLEAR 注释
    const end = mid - NODE_CLEAR;
    curves.push({
      d: `M${from},0 C${from},${(end * CURVE_HEAD).toFixed(2)} ${to},${(end * CURVE_TAIL).toFixed(2)} ${to},${end.toFixed(2)}`,
      color: color(merge.to),
      dim: selfDim || prevDim || selfOff || prevOff,
      orphaned: selfOrphaned || prevOrphaned,
    });
  }
  /*
   * 合并提交的「第二父提交」边。
   *
   * 旧实现控制点与端点同在 `y = ROW_MID`，画出来是一条**水平直线**：合并点右侧伸出一小截
   * 悬空横线，而不是走向另一条泳道的曲线（原型数据里没有 merge 提交，所以没暴露）。
   * 现在改成 git 标准画法：从合并点向下、向外弯，落到目标泳道的**行底**（`y = ROW_HEIGHT`），
   * 与下一行该泳道的竖线严丝合缝地接上，视觉上不可能出现「悬空圆点 / 断头线」。
   */
  for (const extra of row.extra) {
    const from = laneX(extra.from);
    const to = laneX(extra.to);
    // 起点从圆心往下挪到圆环内侧，避免斜着从圆边「扎」出来，见 NODE_CLEAR 注释
    const start = mid + NODE_CLEAR;
    const dy = (height - start) / 2;
    curves.push({
      d: `M${from},${start.toFixed(2)} C${from},${(start + dy).toFixed(2)} ${to},${(height - dy).toFixed(2)} ${to},${height}`,
      color: color(extra.to),
      /* 这条边的父提交就是 `after[to]`（extra 的作用正是把它放进那条泳道） */
      dim: selfDim || unpushed(row.after[extra.to]) || selfOff || offChain(row.after[extra.to]),
      orphaned: selfOrphaned || orphaned(row.after[extra.to]),
    });
  }

  /*
   * 节点只编码两件事（v0.3.12，原型 lane-and-reset-app）：
   *   已推送 → 实心圆（无描边）
   *   未推送 → 空心圆（填充吃 `--row-bg`，描边 2）
   *   选中   → 只是半径 +1，实心/空心与配色一律不动
   *
   * 之前是「未选中一律空心 + 未推送再降透明度」，于是**选中态会顺手把「未推送」这条
   * 信息抹掉**（选中就实心满色）；再叠一圈焦点环，等同同一件事讲三遍。
   * 现在形态本身就是信息，透明度只留给泳道线（`GraphLine.dim`），不再作用于圆点。
   *
   * v1.x 新增**第三档**（不改上面两档的含义）：`已不在当前分支上`（被 reset 丢弃）
   * → 空心 + **虚线** + 灰描边。为什么不能沿用「实心/空心」：
   *   - 实心会说「已推送、还在分支上」（最错）；
   *   - 空心会说「还没推送、等着推」（也不对，它们已经不在分支上了）。
   * 虚线是「这一圈不成立」的通用画法，且**优先于**空心：两者同时成立时按这一档画。
   */
  const compact = rowHeight < 28;
  const r = selected ? (compact ? 4.4 : 5) : compact ? 3.5 : 4;

  return {
    width,
    height,
    upper,
    lower,
    curves,
    node: {
      cx: laneX(row.lane),
      cy: mid,
      r,
      // 丢弃的节点也必须挖空：填充实色 + 虚线描边会读成「已推送 + 有个圈」
      fill: selfDim || selfOrphaned ? background : color(row.lane),
      stroke: selfOrphaned ? 'var(--text-3)' : selfDim ? color(row.lane) : 'none',
      strokeWidth: 2,
      dash: selfOrphaned ? '3 2' : null,
      dim: false,
    },
    // 合并提交不再画内点：形态通道只表达「推送与否」，多一个点等于多认一次
    mergeDot: null,
  };
}
