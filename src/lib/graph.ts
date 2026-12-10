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

/**
 * 端头：整份历史**最顶那一行 / 最底那一行**要不要收口。
 *
 * - `first`：列表首行。它上面本来就没有更早的提交，而现在的画法是硬切 —— 与
 *   「还有更多、只是被视口裁掉」同形。画一段**渐隐桩**（行顶透明 → 节点上缘实色），
 *   读作「历史从这里开始」。
 * - `root`：根提交（`parents` 为空）且是列表末行。它下面再也不会长出东西 —— 画一条
 *   **横杠**当地基，读作「到此为止」。
 *
 * 两端故意不对称，因为语义本来就不同：底部是**绝对终点**（永远不会再有父提交），
 * 顶部只是**当前最新**（将来还会往上长），所以顶部用柔和的渐隐，不谎称「到头」。
 *
 * 由调用方按「真的到头了」判断后传入：首行被搜索 / 文件范围截断、末行还有更多页时
 * 一律不传（那种情况线该继续硬切，因为它确实还会往下长）。
 */
export type GraphTerminal = 'first' | 'root';

/** 端头的绘制参数（一个 geometry 里最多一条，`start` 与 `end` 互斥）。 */
export interface GraphCap {
  /** `start` = 首行上方渐隐桩；`end` = 根提交下方横杠 */
  kind: 'start' | 'end';
  /** 节点所在泳道的中线 */
  x: number;
  color: string;
  /** 桩子 / 竖线的纵向区间：`start` 是行顶 → 节点上缘，`end` 是节点下缘 → 横杠 */
  y1: number;
  y2: number;
  /** 横杠半宽；`start`（渐隐，没有横杠）为 0 */
  half: number;
}

/**
 * 端头横杠离行底留多高。
 *
 * 不能贴着行底：`.list` 自己还有 2px padding，横杠落在行底会跟容器边线糊在一起，
 * 而且下一行的上半段（如果还有）会从横杠上直接长出来。4px 是行内唯一能同时容下
 * 「1.5px 竖线 + 2px 横杠 + 一点留白」的档位。
 */
const CAP_BASE_INSET = 4;
/** 横杠半宽：左右各 6.5px，比节点直径（8）宽出一档，才是「封口」而不是「线头」。 */
const CAP_HALF = 6.5;

export interface GraphGeometry {
  width: number;
  height: number;
  /** 上半段垂直线 */
  upper: GraphLine[];
  /** 下半段垂直线 */
  lower: GraphLine[];
  /** 贝塞尔弯线（merges + extra） */
  curves: GraphCurve[];
  /** 端头收口（首行渐隐 / 根提交横杠）；`null` = 这一行不是尽头，照旧硬切 */
  cap: GraphCap | null;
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
 * 弯线落到泳道竖线上之后，还要竖直走多长才收笔。
 *
 * 这一段**必须存在**：两条泳道隔开 13px 时，S 形在纵向上只有十来 px 可用，曲线
 * 到端点前一直是斜的。斜着收笔会露出两处「毛刺」——
 *   1. 收在圆环内侧：圆环在斜线中途把它切断，圆右侧留下一个三角尖；
 *   2. 收在下一行的竖线顶端：斜线以 40° 撞上竖线，接点是个折角。
 * 两端各留一小截竖直段（切线本来就是竖直的），斜的一段就落在竖线上，肉眼只看到
 * 「竖直 → S → 竖直」，看不出接点。数值小到不影响观感，又能吃掉抗锯齿的半个像素。
 */
const CURVE_TAIL = 3;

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
 * @param terminal 这一行是不是整份历史的尽头（`'first'` 首行 / `'root'` 根提交）。
 *   不传 = 不画端头，几何与改动前逐字段一致（老调用方与老用例不受影响）。
 *   **只在真的到头时传**：被搜索 / 文件范围截断的首行、还有下一页的末行，都该继续硬切。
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
  terminal?: GraphTerminal | null,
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
   * 节点半径先算出来：弯线要贴着圆环收笔，几何必须知道圆有多大。
   * （形态只编码「已推送 / 未推送 / 已丢弃」，选中只是半径 +1，见下方节点那一段。）
   */
  const compact = rowHeight < 28;
  const r = selected ? (compact ? 4.4 : 5) : compact ? 3.5 : 4;

  /*
   * 一条边只画一次 —— 否则同一条边会被「竖线 + 弯线」画两遍，露出半截多余的线头：
   * 1. 上半段：本行收敛走的泳道（`merges.from`）由弯线表达，再画竖线会画到中线悬空；
   * 2. 下半段：这一格**没有从上面延续下来的线**时（本行之前它是空的，或者它等的正是
   *    本行的这个节点、已经收敛掉了），弯线负责把它接到下一行，再补一根「中线→行底」
   *    的竖线，顶端就是一根悬空的平头短线，紧挨着节点冒出来。
   */
  const mergedAway = new Set(row.merges.map((merge) => merge.from));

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
    /*
     * 「这一格有没有一条从上面贯下来的线」：只有节点自己那条泳道（节点 → 第一父），
     * 或者本行之前就在等同一个提交的泳道（竖线原样穿过本行）。其余情况（本行新建 /
     * 本行收敛）都由弯线表达，补竖线只会多出线头。
     */
    const continuous = index === row.lane || row.before[index] === hash;
    if (hash === null || !continuous) {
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
  /*
   * 收敛边（上方泳道 → 本节点）。
   *
   * 画法：从行首竖直下来 → S 形横移 → 在圆环外侧收成竖直 → 直线收进圆心（被圆盖住）。
   * 收在圆心而不是圆环内侧：圆环边缘是弧，斜线在那儿被切断就会在圆右侧留下三角尖；
   * 收进圆心后可见部分一律是竖直的，圆再盖住最后几 px，接点彻底看不出来。
   */
  for (const merge of row.merges) {
    const from = laneX(merge.from);
    const to = laneX(merge.to);
    /* S 的终点：正好落在圆环边缘，再竖直进圆心 —— 可见部分全是竖直的，圆边切不出尖角 */
    const bend = Math.max(mid - r, 2);
    const dy = bend / 2;
    curves.push({
      d: `M${from},0 C${from},${dy.toFixed(2)} ${to},${(bend - dy).toFixed(2)} ${to},${bend.toFixed(2)} L${to},${mid}`,
      /*
       * 用**源泳道**的颜色：这条边从上面那条泳道的竖线接着往下走，同色才连得上。
       * 用目标泳道的颜色会在行首凭空换色（绿线走到一半变蓝），看着像画错了。
       */
      color: color(merge.from),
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
   *
   * 两端各留一截竖直：起点在圆环下沿（竖着离开圆，不从圆边斜着扎出来），
   * 终点在行底上方 `CURVE_TAIL` px 处收成竖直，再接行底 —— 斜线不会以 40° 撞上下一行的竖线。
   */
  for (const extra of row.extra) {
    const from = laneX(extra.from);
    const to = laneX(extra.to);
    const start = mid + r;
    const bend = height - CURVE_TAIL;
    const dy = Math.max((bend - start) / 2, 0.5);
    curves.push({
      d: `M${from},${start.toFixed(2)} C${from},${(start + dy).toFixed(2)} ${to},${(bend - dy).toFixed(2)} ${to},${bend.toFixed(2)} L${to},${height}`,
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
   *
   * 半径 `r` / `compact` 在上面就算好了：弯线要贴着圆环收笔，几何必须先知道圆多大。
   */

  /*
   * 端头收口（2026-12-10）。
   *
   * 桩子两端都留 1px 空隙：贴死节点会盖住圆环的抗锯齿边，贴死行顶 / 横杠会在接缝上
   * 露出一个平头。渐隐桩的**颜色照旧给泳道色**，透明度交给 CSS 按行的状态压
   * （`.is-unpushed` → `--lane-un-op`）—— 与「线」是同一套浓淡语言，不在 JS 里判状态。
   *
   * 横杠相反，**不吃压淡**：它是个符号，不是一段历史线。跟着压到 0.3 就等于没画，
   * 而首行 / 末行恰恰经常是未推送的提交。
   */
  const cap: GraphCap | null =
    terminal === 'first'
      ? {
          kind: 'start',
          x: laneX(row.lane),
          color: color(row.lane),
          y1: 0,
          y2: Math.max(mid - r - 1, 0),
          half: 0,
        }
      : terminal === 'root'
        ? {
            kind: 'end',
            x: laneX(row.lane),
            color: color(row.lane),
            y1: mid + r + 1,
            y2: height - CAP_BASE_INSET,
            half: CAP_HALF,
          }
        : null;

  return {
    width,
    height,
    upper,
    lower,
    curves,
    cap,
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
