/**
 * ZGit · 比对窗口右侧「全文件差异位置」轨道的纯计算（v0.3.14）。
 *
 * 数据口径沿用 v0.3.10 的「连续改动段」(`groupRuns`)：轨道上**一颗标记 = 一段连续改动**，
 * 不是一行、也不是 git hunk —— 全文件模式（`git diff -U999999`）整份文件只有一个 hunk，
 * 按 hunk 标只能得到一根柱子，用户看不出「哪几处改了」。
 *
 * 这里只放**不碰 DOM 的算法**（段切分 / 标记几何 / 近邻合并 / 当前段 / 覆盖率），
 * 交互与测量在 `components/DiffRail.tsx`。拆开的理由：几何与合并规则是本功能唯一的
 * 易错点（2px 内并簇、覆盖过半压淡、视口中心段），jsdom 量不出像素，只能对纯函数钉死。
 *
 * v0.3.17：把滑块的方框计算从 `DiffRail.sync()` 收进 `thumbGeometry` —— 原来那两行
 * 在超长文件上会让滑块戳出轨道下缘（详见该函数的注释），而「戳出多少」正是 jsdom
 * 量不到、只能靠纯函数钉的东西。
 *
 * v0.3.17（轨道收口）：标记位置从「行号比例」改成**真像素映射**（`markBoxes`）。
 * `.sbs-row .code` 是 `pre-wrap + overflow-wrap: anywhere`，长行会折成两行甚至三行 ——
 * 行号比例与真实像素从此不再等比，800 行里 100 处折行时底部能漂掉 5%~10% 轨道高度，
 * 标记与滑块对不上。现在按「该段首行在滚动内容里的真实上沿 ÷ 内容总高」换算。
 * `layoutClusters` 保留为**比例降级**路径（量不到像素时用它，口径一个字没改）。
 */
import type { DiffRow } from './diff';

/** 一段改动的颜色档：纯增 / 纯删 / 增删混（修改行算「一删一加」）。 */
export type RunKind = 'add' | 'del' | 'mod';

/** 一段连续改动（行下标区间，含两端）。 */
export interface DiffRun {
  /** 段首行在 `rows` 里的下标；一定是改动行（不会落在 hunk 头上） */
  start: number;
  /** 段尾行下标（含） */
  end: number;
  /** 新增行数（`mod` 也计 1） */
  add: number;
  /** 删除行数（`mod` 也计 1） */
  del: number;
  /** 由 `add` / `del` 推出，渲染直接用 */
  kind: RunKind;
}

/** 每行与「连续改动段」的对应关系（`groupRuns` 的返回值）。 */
export interface RunGroups {
  /** 每行归属的段序号；`-1` = 不属于任何段（`same` 行，或后面没有改动的 hunk 头）。 */
  runOfRow: number[];
  /** 每行的跳转锚点：只有每段**第一行**是它的段号，其余是 `null`。 */
  anchorOfRow: Array<number | null>;
  /** 段总数；没有任何改动行时是 0。 */
  count: number;
  /** 段本身（几何 / 提示文案都用它） */
  runs: DiffRun[];
}

/**
 * 把解析后的行切成「连续改动段」。
 *
 * 口径（v0.3.10，两种模式统一）：
 * - 一段 = 连续的非 `same` 行（`mod` / `del` / `add` 都算改动），中间隔了至少一行
 *   `same` 就断开成新的一段；
 * - hunk 头不占编号、也不作跳转落点，但它**归属紧随其后的那段改动** —— 只为了
 *   高亮时头行跟着亮（用户看到的「一处改动」是「@@ 头 + 它下面那几行」）；
 * - 锚点只挂每段第一行：段内重复挂的话 `querySelector('[data-run="n"]')` 命中的
 *   可能是段中间那行，跳转就会滚歪。
 *
 * 为什么不改 `lib/diff.ts` 往 `DiffRow` 上加字段：那个解析器有 20 多条单测，
 * 而「第几段」纯粹是渲染层要的编号 —— 扫一遍比改契约便宜，也不会让纯函数
 * 多一个只在 UI 里成立的字段。
 */
export function groupRuns(rows: readonly DiffRow[]): RunGroups {
  const runOfRow: number[] = new Array<number>(rows.length).fill(-1);
  const anchorOfRow: Array<number | null> = new Array<number | null>(rows.length).fill(null);
  const runs: DiffRun[] = [];
  /** 还没认领到段号的 hunk 头：等紧随其后的那段改动出现时一起点亮 */
  let pendingHunks: number[] = [];
  let insideRun = false;

  rows.forEach((row, index) => {
    if (row.type === 'hunk') {
      // 段在 hunk 头处一定断开：跨 hunk 的两处改动本来就不是同一处
      insideRun = false;
      pendingHunks.push(index);
      return;
    }
    if (row.type === 'same') {
      insideRun = false;
      return;
    }
    if (!insideRun) {
      insideRun = true;
      const run: DiffRun = { start: index, end: index, add: 0, del: 0, kind: 'add' };
      runs.push(run);
      anchorOfRow[index] = runs.length - 1;
      for (const hunkIndex of pendingHunks) {
        runOfRow[hunkIndex] = runs.length - 1;
      }
      pendingHunks = [];
    }
    const run = runs[runs.length - 1] as DiffRun;
    run.end = index;
    // 修改行 = 一条删 + 一条加：两个计数都要加，否则「修改集中」的文件会全标成红/绿
    if (row.type !== 'del') {
      run.add += 1;
    }
    if (row.type !== 'add') {
      run.del += 1;
    }
    run.kind = run.add > 0 && run.del > 0 ? 'mod' : run.add > 0 ? 'add' : 'del';
    runOfRow[index] = runs.length - 1;
  });

  // 后面没有改动的 hunk 头（只含 `same` 的 hunk）留在 `-1`：不亮、也不是落点
  return { runOfRow, anchorOfRow, count: runs.length, runs };
}

/** 轨道上的一颗标记（可能由多段并成）。 */
export interface RailCluster {
  /** 距轨道顶部的像素 */
  top: number;
  /** 像素高度（≥ `minHeight`） */
  height: number;
  /** 颜色档；并簇时取簇内第一段 */
  kind: RunKind;
  /** 簇内段下标（升序）；只有一段时长度 1 */
  runs: number[];
  /** 是否由两段以上并成（提示文案写「已合并」） */
  merged: boolean;
  /** 簇首段的段号（点击跳转用） */
  firstRun: number;
}

export interface RailClusterOptions {
  /** 段间像素距离小于等于它并成一颗（默认 2；10px 轨道上两段会糊成一片） */
  minGap?: number;
  /** 标记最小像素高度（默认 3；1px 的标记在 14px 轨道上点不中） */
  minHeight?: number;
}

/**
 * 标记几何的**测量输入**（v0.3.17：行号比例 → 真像素）。
 *
 * 为什么把它做成参数而不是让 `markBoxes` 自己去摸 DOM：jsdom 量不出像素，而这套
 * 几何是本功能唯一「一改就漂」的东西 —— 把测量挡在外面，纯函数就能喂假 metrics
 * 逐条钉死（见 `diffRail.test.ts` 里「前 3 行每行 3 倍高」那条回归护栏）。
 * 真实测量留在 `components/DiffRail.tsx` 的 `readRailMetrics`。
 */
export interface RailMetrics {
  /** 行总数；某段量不到像素时按它换算「比例降级」的坐标 */
  rowCount: number;
  /** 滚动内容的**总高**（`.sbs` 的 `scrollHeight`，含折行后的真实高度） */
  contentHeight: number;
  /** 轨道高（`.dm` 的 `clientHeight`） */
  railHeight: number;
  /**
   * 第 `index` 行在**内容坐标系**里的上沿（px）。
   *
   * 约定：`index >= rowCount` 时返回 `contentHeight`（「越过末行 = 内容底」，
   * 这样一段改到文件尾时它的下沿就是内容底）；量不到（还没渲染 / 未布局）返回 `null`。
   */
  rowTopOf: (index: number) => number | null;
}

/**
 * 比例口径的 metrics：把「1 行 = 1px」当成内容，于是任何量测都退化成行号比例。
 *
 * 存在的意义：`layoutClusters` 的老口径（以及它那 20 多条单测）由它原样转述给
 * `markBoxes`，合并规则与几何只有一处实现，不会出现「比例路径和像素路径各算一套」。
 */
export function ratioMetrics(rowCount: number, railHeight: number): RailMetrics {
  const count = rowCount > 0 ? rowCount : 0;
  return {
    rowCount: count,
    // 1 行 1px：内容高 = 行数，于是 `top / contentHeight * railHeight` 就是老的比例公式
    contentHeight: count,
    railHeight,
    rowTopOf: (index: number): number | null => (index >= count ? count : index),
  };
}

/**
 * 把段换算成轨道上的标记几何，并把近邻的段并成一颗。
 *
 * 为什么要合并：全文件 diff 里「改一段、留两行、再改一段」很常见，两段在轨道上
 * 只差 1~2px，画成两根就变成一条毛边；合并后提示文案会说明「共 K 处相邻改动」。
 *
 * `railHeight <= 0`（首帧还没量到高度 / `Notice` 分支）时返回空数组，调用方不必判空。
 *
 * 这是**比例口径**的入口（保留给 `DiffRail` 的降级路径与既有单测）：真实标记位置
 * 走 `markBoxes` + 实测 metrics。
 */
export function layoutClusters(
  runs: readonly DiffRun[],
  rowCount: number,
  railHeight: number,
  options: RailClusterOptions = {},
): RailCluster[] {
  if (rowCount <= 0 || railHeight <= 0) {
    return [];
  }
  return markBoxes(runs, ratioMetrics(rowCount, railHeight), options);
}

/**
 * 把段换算成轨道上的标记几何（**真像素**），并把近邻的段并成一颗。
 *
 * 一条标记 = 该段首行的上沿 → 段尾行的下沿（= 下一行的上沿），中间隔了多少折行
 * 都按真实高度算，所以长行折行之后标记与滑块仍然对得上。
 *
 * 三条边界：
 * - `railHeight <= 0` / `contentHeight <= 0`（首帧还没量到）：返回空数组，调用方不必判空；
 * - **单段降级**：某段的首行还没进 DOM、或量出来是 0 高（`rowTopOf` 返回 null /
 *   `bottom <= top`）时，**这一段**退回行号比例 —— 这是降级不是主路径：全文件模式
 *   一次渲染全部行，正常情况下量得到；宁可让那一颗标记按比例站一次，也不要它消失；
 * - 合并规则（`minGap` / `minHeight`）与原来完全一致：它们作用在像素区间上，
 *   换了来源但语义不变（2px 内并簇、至少 3px 高）。
 */
export function markBoxes(
  runs: readonly DiffRun[],
  metrics: RailMetrics,
  options: RailClusterOptions = {},
): RailCluster[] {
  const { minGap = 2, minHeight = 3 } = options;
  const { rowCount, contentHeight, railHeight } = metrics;
  if (railHeight <= 0 || contentHeight <= 0) {
    return [];
  }
  /** 比例降级：与 `layoutClusters` 的老口径逐字一致（`rowCount <= 0` 不做除法） */
  const ratioTop = (row: number): number =>
    rowCount > 0 ? (row / rowCount) * railHeight : 0;
  const ratioHeight = (length: number): number =>
    rowCount > 0 ? (length / rowCount) * railHeight : 0;

  const clusters: RailCluster[] = [];
  runs.forEach((run, index) => {
    const length = run.end - run.start + 1;
    const topPx = metrics.rowTopOf(run.start);
    const bottomPx = metrics.rowTopOf(run.end + 1);
    let top: number;
    let height: number;
    if (
      topPx !== null &&
      bottomPx !== null &&
      Number.isFinite(topPx) &&
      Number.isFinite(bottomPx) &&
      bottomPx > topPx
    ) {
      // 主路径：真像素（折行吃进 `contentHeight`，比值自然就对了）
      top = (topPx / contentHeight) * railHeight;
      height = Math.max(minHeight, ((bottomPx - topPx) / contentHeight) * railHeight);
    } else {
      // 降级：这一段量不到像素，退回行号比例（见函数注释里的「单段降级」）
      top = ratioTop(run.start);
      height = Math.max(minHeight, ratioHeight(length));
    }

    const last = clusters[clusters.length - 1];
    if (last !== undefined && top <= last.top + last.height + minGap) {
      last.height = Math.max(last.height, top + height - last.top);
      last.runs.push(index);
      last.merged = true;
      return;
    }
    clusters.push({ top, height, kind: run.kind, runs: [index], merged: false, firstRun: index });
  });
  return clusters;
}

/**
 * 改动覆盖的行数占比是否过半（默认 60%）。
 *
 * 整份新增 / 整份删除的文件覆盖 100%，若照常画就是一整条实心绿柱 —— 那既不像
 * 「位置标记」，也和轨道的 thumb 混在一起。此时压淡标记、只在起头留 3px 实心 tick。
 */
export function isDense(runs: readonly DiffRun[], rowCount: number, threshold = 0.6): boolean {
  if (rowCount <= 0) {
    return false;
  }
  const covered = runs.reduce((sum, run) => sum + (run.end - run.start + 1), 0);
  return covered / rowCount > threshold;
}

/**
 * 视口中心落在哪一段（返回段号，没有段时 -1）。
 *
 * 取「段中点离视口中心最近」而不是「段首行在视口里」：一段 30 行的改动铺满一屏时，
 * 段首早滚出视口了，但它显然还是「你正在看的那一处」。
 */
export function nearestRunIndex(runs: readonly DiffRun[], midRow: number): number {
  let best = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  runs.forEach((run, index) => {
    const distance = Math.abs((run.start + run.end) / 2 - midRow);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  });
  return best;
}

/** 段号 → 它所在的簇下标（并簇后点高亮要走这一步）；找不到返回 -1。 */
export function clusterOfRun(clusters: readonly RailCluster[], runIndex: number): number {
  for (let i = 0; i < clusters.length; i += 1) {
    if (clusters[i]?.runs.includes(runIndex) === true) {
      return i;
    }
  }
  return -1;
}

/** 把滚动位置夹进合法区间（`scrollHeight - clientHeight` 可能为负：内容比视口短）。 */
export function clampScrollTop(value: number, scrollHeight: number, clientHeight: number): number {
  const max = Math.max(0, scrollHeight - clientHeight);
  return Math.min(max, Math.max(0, value));
}

/**
 * 比例 → `scrollTop`：轨道上点哪儿 / 拖到哪儿，内容就滚到哪一段。
 *
 * 减半个视口高是为了「点到的那一行落在视口中间」，与 `scrollToRun` 的居中口径一致。
 */
export function scrollTopForRatio(ratio: number, scrollHeight: number, clientHeight: number): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
  return clampScrollTop(clamped * scrollHeight - clientHeight / 2, scrollHeight, clientHeight);
}

/** 自绘滑块在轨道上的方框（像素，相对轨道顶部）。 */
export interface ThumbBox {
  /** 距轨道顶部的像素；`top + height` 永不超过轨道高度 */
  top: number;
  /** 像素高度；永不小于 `minHeight`（除非轨道本身比它还矮） */
  height: number;
}

/**
 * 算自绘滑块的位置与高度（v0.3.17 从 `DiffRail.sync()` 抽出来的纯函数）。
 *
 * 为什么单独抽：原型那两行（`top = scrollTop / scrollHeight * railHeight`、
 * `height = max(24, visible)`）在**超长文件**上会画出轨：内容有 60 屏时视口带只有
 * `railHeight / 60`，被 24px 的下限顶到 24px，滚到底部时 `top = railHeight - 视口带`
 * 再加 24px 就超出轨道下缘 —— `.dm` 又不能 `overflow: hidden`（会裁掉当前段向两侧
 * 探出的标记），于是滑块会在窗口底部戳出一截。这里把 `top` 夹到 `railHeight - height`，
 * 底部对齐、上不越过顶端。
 *
 * 三条边界：
 * - `railHeight <= 0`（首帧还没量到）：返回全零，调用方不必判空；
 * - 内容比视口矮（`clientHeight >= scrollHeight`）：滑块铺满整条轨道，`top = 0`；
 * - `scrollTop` 越界 / NaN：按比例夹到 `[0, 1]`，不把滑块顶出轨道。
 */
export function thumbGeometry(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  railHeight: number,
  minHeight = 24,
): ThumbBox {
  if (railHeight <= 0) {
    return { top: 0, height: 0 };
  }
  const content = scrollHeight > 0 ? scrollHeight : 1;
  const scrolled = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
  const ratio = Math.min(1, scrolled / content);
  const visible = (Math.max(0, clientHeight) / content) * railHeight;
  const height = Math.min(railHeight, Math.max(minHeight, visible));
  const top = Math.min(ratio * railHeight, railHeight - height);
  return { top: Math.max(0, top), height };
}

/** 轨道悬停提示的三行内容（`lines` 为空串表示两侧都没有行号，理论上不会发生）。 */
export interface RailTip {
  /** 「第 3 处 / 共 12 处」或「第 3 处起 · 共 4 处相邻改动（已合并）」 */
  title: string;
  /** 「+12 −3」 */
  stats: string;
  /** 「旧 45–48 · 新 45–49」 */
  lines: string;
}

/** 取一段里某一侧的行号跨度（段内可能夹着另一侧为空的 add / del 行）。 */
function lineSpan(rows: readonly DiffRow[], start: number, end: number, side: 'o' | 'n'): string | null {
  let first: number | null = null;
  let last: number | null = null;
  for (let i = start; i <= end; i += 1) {
    const row = rows[i];
    if (row === undefined || row.type === 'hunk') {
      continue;
    }
    const value = side === 'o' ? ('o' in row ? row.o : null) : ('n' in row ? row.n : null);
    if (value === null) {
      continue;
    }
    if (first === null) {
      first = value;
    }
    last = value;
  }
  if (first === null || last === null) {
    return null;
  }
  return first === last ? `${first}` : `${first}–${last}`;
}

/**
 * 一颗标记的悬停提示。
 *
 * 并簇要把**整簇的起止**都算进去：只报首段的行号会让「共 4 处相邻改动」看起来像
 * 只改了一行。行号优先报真实行号（`DiffRow.o/n`），不报 `rows` 下标 —— 用户认的是
 * 编辑器里的行号。
 */
export function describeCluster(
  cluster: RailCluster,
  runs: readonly DiffRun[],
  rows: readonly DiffRow[],
  runTotal: number,
): RailTip | null {
  const first = runs[cluster.firstRun];
  const lastRunIndex = cluster.runs[cluster.runs.length - 1];
  const last = lastRunIndex === undefined ? undefined : runs[lastRunIndex];
  if (first === undefined || last === undefined) {
    return null;
  }

  let adds = 0;
  let dels = 0;
  for (const index of cluster.runs) {
    const run = runs[index];
    if (run === undefined) {
      continue;
    }
    adds += run.add;
    dels += run.del;
  }

  const title = cluster.merged
    ? `第 ${cluster.firstRun + 1} 处起 · 共 ${cluster.runs.length} 处相邻改动（已合并）`
    : `第 ${cluster.firstRun + 1} 处 / 共 ${runTotal} 处`;

  const stats = `${adds > 0 ? `+${adds}` : ''}${adds > 0 && dels > 0 ? ' ' : ''}${dels > 0 ? `−${dels}` : ''}`;

  const oldSpan = lineSpan(rows, first.start, last.end, 'o');
  const newSpan = lineSpan(rows, first.start, last.end, 'n');
  const parts: string[] = [];
  if (oldSpan !== null) {
    parts.push(`旧 ${oldSpan}`);
  }
  if (newSpan !== null) {
    parts.push(`新 ${newSpan}`);
  }

  return { title, stats: stats === '' ? '—' : stats, lines: parts.join(' · ') };
}
