/**
 * D 区：历史列表（v0.3 D-03~D-07 + R-4 修正）。
 *
 * 五列栅格：泳道 / 提交信息 / 时间 / 作者 / 哈希，全部走 CSS 变量。
 * 关键点：
 * - **表头移进滚动容器**（`sticky` 吸顶）；表头与行体的宽度**只认 `--list-w`**
 *   这一个读数（由 `useListWidth` 量 `.hist-scroll` 得到），不各自求解 —— 见该文件
 *   里「为什么列会错位」的说明。列被拖宽、轨道总和超出容器时 grid 自身溢出，
 *   横向滚动 + 表头跟随仍然成立（风险 2）；
 * - 哈希列显示 **7 位短 sha**（`hash.slice(0, 7)`）；完整 40 位只在右侧详情里，
 *   行内**不挂气泡**（v1.2.8：与时间 / 作者一起撤掉，那些提示都在复述行里已有的字）；
 * - ref chip 固定最多 3 个（`REF_CHIP_LIMIT`），剩余收成 `+N`（`title` 给全量名单）；
 *   名条 / chip 只有在**文字真被 CSS 截断**时才挂气泡（判据 `isEllipsized`，与提交信息
 *   同一个口子）—— 没截断的徽标弹出来只是把行里已有的字重复一遍；
 * - 列宽拖动 / 双击复位见 `useColResize`；≤1280px 隐藏作者列且**保持 4 列**（R-4）。
 * - > 500 行才启用虚拟滚动（R-10）；虚拟层的绝对定位容器同样带 `max-content`。
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';

import {
  computeGraph,
  graphGeometry,
  laneLineVar,
  laneTintVar,
  type GraphRow,
  type GraphTerminal,
} from '../lib/graph';
import { buildRefChips, capChips, splitPrimaryBranch, type RefChip } from '../lib/refs';
import { clipTip } from '../lib/clip';
import { isEllipsized } from '../lib/ellipsis';
import { baseName, dirName } from '../lib/paths';
import { rememberScroll, takeScroll } from '../lib/scrollMemory';
import { fmtListTime } from '../lib/time';
import { useColResize } from '../hooks/useColResize';
import { useListWidth } from '../hooks/useListWidth';
import { useVirtualRows } from '../hooks/useVirtualRows';
import { VIRTUAL_THRESHOLD, isBusyFor, isHeadCommit, useAppStore } from '../store';
import { logger } from '../lib/logger';
import { CommitContextMenu } from './CommitContextMenu';
import { IconClose, IconCommit, IconEmpty, IconFileDoc, IconSearch } from './Icons';
import { tip } from './Tooltip';

/** 行高基准（与 `styles.css` 的 `--row-h-hist: 34px`、`useShortcuts` 的估算口径一致）。 */
const ROW_HEIGHT = 34;
/**
 * 没有 ref chips 的行的空数组。
 *
 * 必须是常量：`chipsByHash.get(hash) ?? []` 每次渲染都会造一个新数组，
 * `memo` 的浅比较当场失效（等于没 memo）。
 */
const EMPTY_CHIPS: RefChip[] = [];

/** 切换超过这个时长才升级成「进度条 + 已用时长」（本地正常切换 100~200ms 就结束了）。 */
const SLOW_SWITCH_MS = 500;
/** 超过这个时长再补一句解释，免得用户以为卡死。 */
const VERY_SLOW_SWITCH_MS = 6000;
/**
 * 「落点脉冲」的窗口（v0.3.17）。
 *
 * CSS 里是 `landRing 430ms × 2`（两下呼吸）→ 900ms 兜住两下；到点就把 `is-landing`
 * 摘掉，行不会一直挂着动画类（虚拟滚动复用行时容易把动画播到别的行上）。
 */
const LAND_MS = 900;
/**
 * 「上方提交退后」的错开：第一行 90ms 起，每往上一行 +26ms（与原型一致）。 */
const OFF_DELAY_START_MS = 90;
const OFF_DELAY_STEP_MS = 26;

/**
 * 只取提交信息的第一行（气泡里只放标题行）。
 *
 * `split(/\r?\n/, 1)` 一次拿到首段，比 `split('\n').join(...)` 之类少造一个数组；
 * `?? msg` 只是给 `noUncheckedIndexedAccess` 一个落点（空串时 `[0]` 是 `''`，照样返回）。
 */
function firstLine(msg: string): string {
  return msg.split(/\r?\n/, 1)[0] ?? msg;
}

interface HistoryRowProps {
  row: GraphRow;
  index: number;
  selected: boolean;
  chips: RefChip[];
  timeMode: 'relative' | 'absolute';
  /** 行高（与虚拟化 estimateSize 必须同一个值，泳道几何按它推导） */
  rowHeight: number;
  /**
   * 未推送提交的 hash 集合。
   *
   * 必须是**稳定引用**（上层 `useMemo` 一次建好）：`memo(HistoryRow)` 是浅比较，
   * 每次渲染现造一个 Set 等于把它废掉。
   */
  pushSet: ReadonlySet<string>;
  /**
   * 「已经不在任何 ref 上」（被 reset 丢弃）的提交集合（后端 `Commit.orphaned`）。
   *
   * 与 `pushSet` 同样要求**稳定引用**（`useMemo` 一次建好）：`memo(HistoryRow)` 是浅比较。
   * 这一档的优先级**高于**「未推送」—— 这些提交已经不在任何会前进的历史里，
   * 画成空心圆（= 等着推上去）同样是错的。
   */
  orphanedSet: ReadonlySet<string>;
  /**
   * 上一行的提交 hash，用来判上半段那端的「子」还在不在本地。
   *
   * 单独判上半段是因为它的两端分属两行：上端是上一行那条泳道在等的提交，
   * 下端是本行在等的 hash。只拿得到本行时，跨界的那条边会被误判成「已推送」。
   */
  prevHash: string | null;
  /**
   * 「不在 HEAD 祖先链上」的提交集合（后端 `Commit.offChain`，v0.3.17）。
   *
   * 与 `pushSet` / `orphanedSet` 同形：同样要求**稳定引用**（`useMemo`），
   * 否则 `memo(HistoryRow)` 的浅比较每帧都失效。
   */
  offChainSet: ReadonlySet<string>;
  /** 这一行是不是 HEAD（当前位置）—— 泳道列的箭头与信息加粗都只看它（v1.2.8 起不再有徽标） */
  isHead: boolean;
  /**
   * 这一行「退后」的时间（ms）：落点后上方各行由近及远逐个开始变淡。
   *
   * 由上层按「到 HEAD 行的距离」算好传进来（26ms 一行、90ms 起），这里只交给 CSS 变量
   * `--off-delay`。不在这里用 setTimeout 逐行改类名：列表是虚拟滚动的，行元素会被复用，
   * 定时器一旦赶上卸载 / 复用就会把延迟打到别的行上。
   */
  offDelay: number;
  /** 这一行是不是「刚落到这儿」的 HEAD（900ms 瞬态）：播两下内描边脉冲 */
  landing: boolean;
  /**
   * 这一行是不是整份历史的尽头（`'first'` 首行 / `'root'` 根提交），见 `lib/graph.ts`。
   *
   * 由上层按「真的到头了」判定：搜索 / 文件范围截断的首行、还有下一页的末行一律 null。
   * 是字符串不是对象 —— 它进 `memo(HistoryRow)` 的浅比较，必须是稳定值。
   */
  terminal: GraphTerminal | null;
  /**
   * 上一行是不是也处于选中（v1.2.12）：连续选中时把顶角收平，与上一行融成一块。
   * 只有整段选中的最上一行保留上圆角。
   */
  selJoinUp?: boolean;
  /** 下一行是不是也处于选中（v1.2.12）：连续选中时把底角收平，给整段选中的最下一行保留圆角 */
  selJoinDown?: boolean;
  /** 点击行：`mode` 由修饰键决定（普通 / Ctrl·Cmd 切换 / Shift 连选） */
  onPick: (hash: string, mode: 'single' | 'toggle' | 'range') => void;
  /** 右键：保持已选行、或把未选中的行退成单选，然后弹出提交菜单（位置用视口坐标） */
  onContext: (hash: string, x: number, y: number) => void;
}

/**
 * 「当前位置」箭头的路径：9×11 的**圆角**三角，背边在 `x = -12`，尖在 `x = -3`。
 *
 * 为什么不是 `<polygon>`：直角三角在 34px 的行高里像一枚碎玻璃片子，
 * 三个尖还会在深色底上「扎」出来（子像素抗锯齿把角画成硬刺）。这里三个顶点各切一刀、
 * 用二次贝塞尔接回去 —— 尖角也一起圆，只磨外面两个角的话指向那一头仍然是针尖。
 *
 * 圆角半径 2.4 是试出来的：1.6 只像被砂纸蹭了一下，3.2 就钝到读不出「朝右」
 * （原型 `prototype/head-arrow-real.html` 三个档位并排）。改尺寸要同步
 * `HistoryList.test.tsx` 的形状契约（三点对称 / 不越界 / 高度 11）。
 *
 * `cy` 由调用方给（行高中点），因为箭头必须正对节点那一行 —— 写成常量的话，
 * 行高常量一动（`--row-h-hist` / `ROW_H`）箭头就偏出去了。
 */
function headArrowPath(cy: number): string {
  /*
   * 切角落点是「顶点沿两条邻边各退 2.4」算出来的，尺寸固定所以写死：
   * 背边只留中段 ±3.1，斜边从 ±4.25 走到 ±1.25，尖角切在 (-5.05, ±1.25)。
   * 唯一的动态量是 `cy`；`y()` 顺手把浮点尾巴收成两位，`d` 读起来不吓人。
   */
  const y = (offset: number): number => Math.round((cy + offset) * 100) / 100;
  return (
    `M-12,${y(-3.1)} L-12,${y(3.1)}` +
    ` Q-12,${y(5.5)} -9.95,${y(4.25)}` +
    ` L-5.05,${y(1.25)}` +
    ` Q-3,${y(0)} -5.05,${y(-1.25)}` +
    ` L-9.95,${y(-4.25)}` +
    ` Q-12,${y(-5.5)} -12,${y(-3.1)}Z`
  );
}

/**
 * 泳道列的表头图形：**蘑菇**（伞盖 + 柄 + 两颗白斑，用户 2026-12-13 选定的卡通方向）。
 *
 * 从 v1.2.9 的「一梗三杈三包」换形，但**硬约束一条没动**：
 *   - 柄的中轴仍落在 `x = 9`（= `laneX(0)`），`path.ink` 依旧从 `M9,26` 起笔、压到表头
 *     底边，和首行 lane 0 的线接成一条竖线；伞盖最宽到 x=16.5，不撞 lane 1（x=22）。
 *   - `bottom: -1px`（见 styles.css）让柄压过表头那 1px 的 `border-bottom`。
 *   - `pointer-events: none`：这一格里还挂着改列宽的 `.col-res` 热区，别挡它。
 *
 * 配色按「融合竖线 + 跟随主题」分三档，全部走现成令牌、不新增固有色：
 *   - 柄 `.ink` 是一条纯描边竖线，`stroke: var(--lane-0)` + `stroke-width: 1.5` ——和
 *     行里的泳道线**同一条线、同一个色、同一个粗细**（泳道线就是 1.5px），接缝处既不
 *     换色也不换粗细。旧版曾把柄画成填充块，3~4 倍于泳道线，接起来明显突兀，故改成纯线。
 *   - 伞盖 `.cap` 取 `--accent`、斑点 `.leaf` 取 `--bg`：都随三套主题走（深蓝 / 石墨深蓝
 *     / 暖沙蓝），斑点是主题底色「挖空」，深底深斑、浅底浅斑，整颗蘑菇跟着界面变。
 *
 * 类名沿用 `.ink`（柄）/ `.cap`（伞盖）/ `.leaf`（斑点）的分工：CSS 契约测试按这三类
 * 断言「各自走自己的令牌」，换形不改这条约定。
 */
function LaneTreeHead() {
  return (
    <svg className="tree" width={66} height={26} viewBox="0 0 66 26" aria-hidden="true">
      {/* 柄：一条纯描边竖线 `M9,26 → (9,15.2)`，stroke-width 由 CSS 钉成 1.5 ——和
          行里的泳道线（`strokeWidth={1.5}`）同一规格、同一个色，接缝处既不换色也不换粗细。
          顶端画到 15.2（伞盖下沿）被伞盖盖住，不会露出断头。 */}
      <path className="ink" d="M9,26 L9,15.2" />
      {/* 伞盖：半椭圆穹顶，盖住柄的上沿。棕色填充 + 深棕描边 */}
      <path className="cap" d="M2.1,14.2 Q2.1,5.6 9,5.6 Q15.9,5.6 15.9,14.2 Q12.5,15.6 9,15.2 Q5.5,15.6 2.1,14.2 Z" />
      {/* 两颗白斑：大者偏左、小者偏右，压在棕盖上 */}
      <ellipse className="leaf spot" cx="6.1" cy="9.1" rx="1.7" ry="1" transform="rotate(-22 6.1 9.1)" />
      <circle className="leaf spot" cx="11.9" cy="10.4" r="0.72" />
    </svg>
  );
}

/**
 * 单行：泳道 SVG + 描述（ref chips + 提交信息）+ 时间 + 作者 + 哈希。
 *
 * **导出只为用例**（`memo` 的浅比较是这一块的核心风险，必须能直接渲染一行来钉住）。
 * 应用代码只经 `HistoryList` 使用它，别在别处直接渲染 —— 行依赖虚拟滚动的
 * `index` / `rowHeight` / 稳定引用集合，外部没法正确供给。
 */
export const HistoryRow = memo(function HistoryRow({
  row,
  index,
  selected,
  selJoinUp,
  selJoinDown,
  chips,
  timeMode,
  rowHeight,
  pushSet,
  orphanedSet,
  prevHash,
  offChainSet,
  isHead,
  offDelay,
  landing,
  terminal,
  onPick,
  onContext,
}: HistoryRowProps): ReactElement {
  const geometry = graphGeometry(
    row,
    selected,
    /* 空心节点的填充必须跟行背景同源（hover / 选中各一档），
       写死 `--bg` 会让每个空心圆中心留一块更深的「芯」 */
    'var(--row-bg)',
    rowHeight,
    pushSet,
    prevHash,
    orphanedSet,
    offChainSet,
    terminal,
  );
  const commit = row.commit;
  const short = commit.hash.slice(0, 7);
  /*
   * 气泡里只放**标题行**。
   *
   * 后端的 `msg` 是 `%s`（本就是首行），这里再切一刀是为了不依赖那个格式：哪天换成
   * `%B`（带正文）而这里忘了改，气泡会突然变四五倍高、还盖住半屏历史。
   */
  const subject = firstLine(commit.msg);
  /*
   * 泳道名条（v0.3.17，计划第 21 条）：分支头那一行在提交信息**最前面**放一枚名条，
   * 被它占用的那个分支因此不再出 chip（一行只说一次）。
   *
   * 顺序很重要：**先剔 primary 再 `capChips`** —— 否则名条会白占一个 chip 额度，
   * 一行挂 5 个 ref 时用户看到的 chip 数会比以前少一个，而 `+N` 会少算一个。
   * 名条自己不受 3 个额度约束（它是「这条线是谁」，不是众多 ref 里的一个）。
   */
  const { primary, rest } = splitPrimaryBranch(chips);
  const { shown, hidden, hiddenNames } = capChips(rest);
  /*
   * 三档状态的**优先级**：已不在任何 ref 上（orphaned）> 未推送 > 普通。
   *
   * 这些提交（被 reset 丢弃的那一截）`unpushed` 由后端按
   * `rev-list <分支> --not <上游>` 算，而它们已经不在分支上 → 一律 `false`。
   * 照 `unpushed` 画就是实心圆点 = 「已推送、还在分支上」，正好是最错的一句话；
   * 按「未推送」画（空心）也不对 —— 它们已经推不上去了，只剩 reflog。
   * 所以这一档两样都不是，单独画（见 `lib/graph.ts::graphGeometry` 的第三档说明）。
   */
  const orphaned = commit.orphaned === true;
  const unpushed = !orphaned && commit.unpushed;
  /*
   * 「不在当前链上」（v0.3.17）：reset / checkout 之后被留在上面的那几行。
   *
   * 它**不是**第四种节点形态 —— 节点照旧按上面三档画（这一档落在「实心」里），
   * 只有消息与泳道线跟着「未推送」一起收淡。所以它只加一个类、不参与几何判断。
   */
  const offChain = commit.offChain === true;

  return (
    <div
      className={`hist-row ${selected ? 'is-sel' : ''} ${
        selJoinUp ? 'is-sel-up' : ''
      } ${selJoinDown ? 'is-sel-down' : ''} ${isHead ? 'is-head' : ''} ${
        unpushed ? 'is-unpushed' : ''
      } ${orphaned ? 'is-orphaned' : ''} ${offChain ? 'is-off' : ''} ${
        landing ? 'is-landing' : ''
      }`}
      data-hist-index={index}
      data-hash={commit.hash}
      /* 逐行错开的「退后」起播时间：只有 `is-off` 的色/线过渡会读它（见 styles.css） */
      style={{ ['--off-delay' as string]: `${offDelay}ms` }}
      role="button"
      tabIndex={0}
      /*
       * 位置语义只留这一个出口（v1.2.8）：视觉上的「当前」现在是泳道列里那枚小箭头，
       * 而泳道图整格 `aria-hidden`，读屏拿不到它。`aria-current` 是这类「列表里的
       * 当前项」标准属性，代价为零；原来的「当前」徽标反而把这份语义做成了视觉噪音。
       */
      aria-current={isHead ? 'true' : undefined}
      /*
       * 行根**不挂气泡**（2026-12-10）：原来这里按四档说话（已丢弃 / 不在链上 / 未推送 /
       * 「短 sha · 提交信息」），四种行的悬停结果于是变成四种不同的东西，而未推送那几十行
       * 更是只剩同一句话 —— 扫视历史时它既不给信息、还把下面几行挡住。
       *
       * 现在状态说明只留在**能指认状态的元素**上：`已丢弃` 角标自己带气泡（含 reflog 与
       * 右键重置），未推送 / 不在链上靠泳道与压淡表达，要看细节就点开右侧详情（状态一栏
       * 有完整说明）。行根只保留一个用途 —— 提交信息被截断时展开全文（见下面 `.msg`）。
       */
      onMouseDown={(event) => {
        /*
         * 带修饰键（Shift / Ctrl / Cmd）点选时阻止行抢焦点（v1.2.12）：
         * 浏览器会把「带键盘修饰键的鼠标按下」判成键盘交互，随后的 focus 命中全局
         * `[tabindex]:focus-visible`，于是多选时行上多出一圈蓝色焦点线。
         * 只拦左键且只拦焦点获取 —— click 照常触发、选中逻辑不受影响；
         * 普通点击、右键手动 focus、Tab / Enter / Space 的键盘焦点环保持原样。
         */
        if (event.button === 0 && (event.shiftKey || event.ctrlKey || event.metaKey)) {
          event.preventDefault();
        }
      }}
      onClick={(event) => {
        const mode = event.shiftKey
          ? 'range'
          : event.ctrlKey || event.metaKey
            ? 'toggle'
            : 'single';
        onPick(commit.hash, mode);
      }}
      onContextMenu={(event) => {
        // 右键先要阻止浏览器默认菜单，再把这一行设为选中（菜单头部的「提交 …」才对得上）
        event.preventDefault();
        /*
         * 右键也要把**焦点**挪到这一行（计划第 19 条）：浏览器的右键不会移动焦点，
         * 于是选中换了、焦点还停在上一次点过的那一行上。之后按 Esc 或方向键时，
         * 键盘操作落在旧行 —— 与视觉上的选中行不一致。主流列表都这么做。
         */
        event.currentTarget.focus();
        onContext(commit.hash, event.clientX, event.clientY);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          const mode = event.shiftKey
            ? 'range'
            : event.ctrlKey || event.metaKey
              ? 'toggle'
              : 'single';
          onPick(commit.hash, mode);
        }
      }}
    >
      <div className="g">
        {/* 泳道只是视觉编码，信息由行内文字承载 → 对读屏隐藏。
            ⚠️ 不能省掉这个 `div`：栅格是五列模板，少一个格子后面的列会整体左移。 */}
        <svg
          width={geometry.width}
          height={geometry.height}
          viewBox={`0 0 ${geometry.width} ${geometry.height}`}
          fill="none"
          aria-hidden="true"
        >
          {geometry.upper.map((line, lineIndex) => (
            <line
              key={`u${lineIndex}`}
              /* 三档线：已不在任何 ref 上（`.orphaned`，最淡）> 还没推送（`.un`）> 已推送（实线）。
                 分界靠不透明度的跳变自己表达，不额外画线 */
              className={line.orphaned ? 'orphaned' : line.dim ? 'un' : undefined}
              x1={line.x}
              y1={line.y1}
              x2={line.x}
              y2={line.y2}
              stroke={line.color}
              strokeWidth={1.5}
            />
          ))}
          {geometry.lower.map((line, lineIndex) => (
            <line
              key={`l${lineIndex}`}
              className={line.orphaned ? 'orphaned' : line.dim ? 'un' : undefined}
              x1={line.x}
              y1={line.y1}
              x2={line.x}
              y2={line.y2}
              stroke={line.color}
              strokeWidth={1.5}
            />
          ))}
          {geometry.curves.map((curve, curveIndex) => (
            <path
              key={`c${curveIndex}`}
              className={curve.orphaned ? 'orphaned' : curve.dim ? 'un' : undefined}
              d={curve.d}
              fill="none"
              stroke={curve.color}
              strokeWidth={1.5}
            />
          ))}
          {/*
            端头收口（2026-12-10）：整份历史的最顶 / 最底那一行不再是硬切。

            - 首行 → 一段从行顶下来的桩子（`start`）。
            - 根提交 → 一条横杠当地基（`end`）。那才是真的到头了（永远不会再有父提交）。

            v1.2.9：首行那根桩子**不再渐隐**。表头泳道列里长了一棵三杈小树
            （见下方表头 JSX 的 `.h-graph`），树梗落在 `laneX(0)` 上、从表头底边
            垂下来；桩子必须是实线才能与它接成一条 —— 留着 0→0.5→1 的渐变，
            「树梗 → 桩子」这一处就会露出半截淡出的断口，正是这次要修的东西。

            顶端那个平头看不见：它被表头的 1px 分隔线压住，再往上是树梗。

            压淡仍由 CSS 控（`.cap-start.un` / `.cap-start.orphaned`），那是整条线的
            状态，与「有没有渐变」无关；横杠照旧不吃压淡 —— 它是符号，不是历史线。
          */}
          {geometry.cap === null ? null : (
            <>
              <line
                className={
                  geometry.cap.kind === 'end'
                    ? 'cap-end'
                    : orphaned
                      ? 'cap-start orphaned'
                      : unpushed
                        ? 'cap-start un'
                        : 'cap-start'
                }
                x1={geometry.cap.x}
                y1={geometry.cap.y1}
                x2={geometry.cap.x}
                y2={geometry.cap.y2}
                stroke={geometry.cap.color}
                strokeWidth={1.5}
                strokeLinecap="round"
              />
              {geometry.cap.kind === 'end' ? (
                <line
                  className="cap-end"
                  x1={geometry.cap.x - geometry.cap.half}
                  y1={geometry.cap.y2}
                  x2={geometry.cap.x + geometry.cap.half}
                  y2={geometry.cap.y2}
                  stroke={geometry.cap.color}
                  strokeWidth={2}
                  strokeLinecap="round"
                />
              ) : null}
            </>
          )}
          {/*
            当前位置箭头（v1.2.8，原型 `prototype/head-arrow.html` 方案 A）。

            原来「我在哪」有两处：行首一条 3px 竖条（`.is-head::before`）+ 行尾一枚实心
            「当前」徽标。两处说的是同一件事，而徽标又长又抢眼，把右端那一簇（名条 / chip）
            挤得更散。现在只留这一枚 9×11 的实心小箭头，尖朝右指向这条泳道的节点。

            - **负 x 落在行的左内边距里**（14px padding + 2px 透明边框），靠
              `.hist-row .g svg { overflow: visible }` 才画得出来 —— 这也是它敢与泳道
              下标无关的原因：lane0 与 lane5 的箭头都在同一个位置。
              反过来「贴着节点画」在深泳道上会横穿邻道竖线，还会被描述列的不透明底色
              齐边切掉（原型里 C 方案就是这么废的）。
            - `cy` 取 `geometry.node.cy`（行高的中点）而不是写死 17：行高常量哪天变，
              箭头跟着变，不会偏出一条。
            - 形状走 `headArrowPath()`（圆角三角，三个顶点各切一刀）：
              直角那版在深色底上像一枚碎玻璃片子。
            - 静息态不动；换到新行时才滑入一次（`headArrowIn` 200ms），
              语义与原来那条竖条的 `barGrow` 一致。对读屏来说位置只剩行根上的
              `aria-current`（泳道图整格 `aria-hidden`）。
          */}
          {isHead ? (
            <path className="head-arrow" d={headArrowPath(geometry.node.cy)} />
          ) : null}
          <circle
            cx={geometry.node.cx}
            cy={geometry.node.cy}
            r={geometry.node.r}
            fill={geometry.node.fill}
            stroke={geometry.node.stroke}
            strokeWidth={geometry.node.strokeWidth}
            /* 「已不在任何 ref 上」的节点用虚线：这一圈表示的历史已经不成立了 */
            strokeDasharray={geometry.node.dash ?? undefined}
            /* 选中节点保持实心满色（焦点优先）；只有未选中的未推送节点才跟着淡 */
            className={geometry.node.dim && !selected ? 'un' : undefined}
          />
          {geometry.mergeDot === null ? null : (
            <circle
              cx={geometry.mergeDot.cx}
              cy={geometry.mergeDot.cy}
              r={geometry.mergeDot.r}
              fill={geometry.mergeDot.fill}
              className={geometry.mergeDot.dim ? 'un-dot' : undefined}
            />
          )}
        </svg>
      </div>
      <div className="m">
        {/*
          提交信息：**只有被截断时才**挂气泡，且只放标题行（2026-12-10）。

          - 判据是 `isEllipsized`（`scrollWidth - clientWidth > 1`），在悬停那一刻算，
            不是渲染期算的 —— 列宽被拖动、虚拟行被回收都不需要重新测量；
          - 没截断就不弹：文字已经在行里看全了，弹出来只是把同一句话重复一遍，
            还挡住下面两行历史；
          - `wide` 把气泡放宽到 460px：一句 60 字的提交信息折两行就能读完，
            默认 300px 会折成一根四行的竖条。
          - **主行最多 500 字**（2026-12-14，`clipTip`）：「切了首行就够了」在
            「把整段日志写进 `-m`」面前不成立 —— 首行本身就能几千字，460px 宽的气泡
            当场折成几十行、糊住半屏历史。超出的不进气泡，也不做「看更多」入口。

          spread 在组件自己的 render 里是安全的：`memo` 只浅比较**父传进来的 props**，
          这些 handler 不进 props、不参与比较（反过来的写法才有问题 —— 见 `FileRow`）。

          **它必须是 `.m` 的第一个孩子**（v1.2.8，徽标整体右对齐之后）：右端那一簇
          （名条 / 状态 / ref chip）一律 `flex: none`，吃剩余宽度的责任只剩它一个
          （CSS `.hist-row .msg { flex: 1 1 auto }`），于是徽标贴在列右边而不是行首。
        */}
        <span
          className="msg"
          {...tip(clipTip(subject, { clipHint: '完整内容请复制日志查看' }), {
            when: isEllipsized,
          })}
        >
          {commit.msg}
        </span>
        {/*
          名条（v0.3.17，计划第 21 条）：分支头那一行标出「这条线是哪个分支」，
          被它占用的那条分支不再出 chip（一行只说一次）。

          v1.2.8 起它跟着徽标一起挪到行尾（原本贴泳道列 2px）。认亲的线索因此少了一条，
          只剩**同色淡底 + 同色描边**（`--lane-N-tint` / `--lane-N-line`，与这一行的
          泳道严格同源）；引线仍然不画 —— 它要从节点横穿到列边界，节点在 lane0 时会跨过
          其它泳道的竖线，跟真正的父子边抢读法。

          行内占位、不做绝对定位：绝对定位一旦算错就会压住提交信息。

          **只在被截断时挂气泡**（2026-12-14 回调）：名条 `max-width: 210px`，长分支名
          （`feature/2026-12/xxx`）在这个宽度里必然出省略号，而行内又没有别的地方能看全名 ——
          与提交信息同一个判据（`isEllipsized`），没截断就不弹，不重复行里已有的字。
        */}
        {primary === null ? null : (
          <span
            className="nametag"
            /* 只读令牌：淡底 / 描边与这一行的泳道同色（`--lane-N-tint` / `--lane-N-line`） */
            style={{
              ['--name-bg' as string]: laneTintVar(row.lane),
              ['--name-line' as string]: laneLineVar(row.lane),
            }}
            {...tip(primary.label, { when: isEllipsized })}
          >
            {primary.label}
          </span>
        )}
        {/*
          「已不在任何 ref 上」的显式标记：只靠泳道节点变淡太容易被当成「未推送」，
          而这两件事的后果完全不同（一个能推、一个只剩 reflog），所以给一个词。

          位置：名条之后、ref chip 之前 —— 它描述的是这一行的状态，不是某个 ref。
          （v1.2.8 起它前面不再有「当前」徽标：那个位置改由泳道列的小箭头承担，
          见上面 `<polygon>` 的注释。）

          解释（30 天后清理 / 右键重置找回）留在右侧详情面板的状态一栏 ——
          那里是「这一行到底怎么了」的固定出口，与行内徽标同挂一份说明是两处维护。
        */}
        {orphaned ? <span className="ref orphaned">已丢弃</span> : null}
        {/* chip 的顺序由 `compareChips` 排好（本地 → 远程 → 标签，组内当前 / main / 名称）；
            单个 chip 被 `max-width: 150px` 截断时挂气泡给全名 —— 分支名越长越可能是
            唯一能区分它的那段（`feature/fix-xxx` 们的前缀全一样），省略号一盖就分不清了。 */}
        {shown.map((chip) => (
          <span
            key={`${chip.kind}-${chip.name}`}
            className={`ref ${chip.kind}`}
            {...tip(chip.label, { when: isEllipsized })}
          >
            {chip.label}
          </span>
        ))}
        {/* `+N` 的气泡是**无条件**的（与上面两个「截断才弹」不同）：被折叠掉的那些 ref 名
            行里根本看不见，别处（详情面板的分支栏）也只列当前这条提交的 ref —— 去掉等于没入口。 */}
        {hidden > 0 ? (
          <span className="ref more" {...tip(hiddenNames.join(', '))}>
            +{hidden}
          </span>
        ) : null}
      </div>
      <div className="time">{fmtListTime(commit.ts, timeMode)}</div>
      <div className="author">{commit.author}</div>
      {/* 哈希列也不挂气泡（v1.2.8）：完整 40 位在右侧详情里，行里只要「能不能认出来」 */}
      <div className="hash">{short}</div>
    </div>
  );
});

export function HistoryList(): ReactElement {
  const log = useAppStore((state) => state.log);
  const branches = useAppStore((state) => state.branches);
  const commit = useAppStore((state) => state.commit);
  const commitSel = useAppStore((state) => state.commitSel);
  const q = useAppStore((state) => state.q);
  const hasMore = useAppStore((state) => state.hasMore);
  const logLoading = useAppStore((state) => state.logLoading);
  const moreLoading = useAppStore((state) => state.moreLoading);
  const prefs = useAppStore((state) => state.prefs);
  const cols = useAppStore((state) => state.cols);
  const selectCommit = useAppStore((state) => state.selectCommit);
  const loadMore = useAppStore((state) => state.loadMore);
  const setQuery = useAppStore((state) => state.setQuery);
  const menu = useAppStore((state) => state.menu);
  const setMenu = useAppStore((state) => state.setMenu);
  const switching = useAppStore(
    // 带一层 `isBusyFor`：切到一半用户换标签时，别把**另一个仓库**的历史也压暗
    (state) => state.switching && isBusyFor(state.busy, state.repo?.path ?? null),
  );
  const switchEpoch = useAppStore((state) => state.switchEpoch);
  const markSwitchSeen = useAppStore((state) => state.markSwitchSeen);

  /**
   * 「已经播到哪个 epoch」放在 store 里而不是本地 `useState`。
   *
   * 本地 state 有两个致命场景：① 用户停在「变更」视图切分支时本组件是卸载状态，
   * 重新挂载时初值就等于新 epoch，入场动画一次都不播；② 组件被卸载再挂回来，
   * 标记跟着丢。`switchSeen` 跨挂载存活，`playEnter` 才靠得住。
   *
   * 两个信号各管一件事：
   * - `key={switchEpoch}` 负责「每次都从头播」——元素重建，CSS 动画必然重新开始，
   *   哪怕上一次动画还剩 200ms 没走完（快切）也不会被复用；
   * - `playEnter` 负责「别的时候不播」——只有这一轮没播过才挂类名。
   */
  const switchSeen = useAppStore((state) => state.switchSeen);
  const playEnter = switchEpoch > switchSeen;
  /**
   * 当前激活标签（v0.9 C-6）：滚动位置的「桶」。
   *
   * 只订阅这一个字段，不订阅 `tabMeta` / `log` 之类 —— 还原只在**切标签那一次**做，
   * 依赖越少越不会被无关刷新打断（后台合并行数、脏点更新都会改别的字段）。
   */
  const activeTab = useAppStore((state) => state.activeTab);
  const switchTarget = useAppStore((state) => state.switchTarget);

  /**
   * 慢切换的升级点。
   *
   * 500ms 之前什么都不显示 —— 本地切换 100~200ms 就完事，提前上进度条等于闪一下。
   * 一旦超过 500ms，原来那套「整块列表压到 0.55 然后一动不动」就开始像卡死：
   * 大仓库上 `git switch` 要改写整个工作区，几秒钟里没有任何动的东西，
   * 用户只能猜是不是挂了。所以从这一刻起换成「顶部进度条 + 目标分支 + 已用时长」。
   *
   * 这里只回答「什么时候升级 UI」，不参与任何数据等待 —— 计时器不会拖慢切换本身。
   */
  const [slowMs, setSlowMs] = useState<number | null>(null);
  useEffect(() => {
    if (!switching) {
      setSlowMs(null);
      return;
    }
    const startedAt = performance.now();
    let tick: number | undefined;
    const kick = window.setTimeout(() => {
      setSlowMs(performance.now() - startedAt);
      tick = window.setInterval(() => {
        setSlowMs(performance.now() - startedAt);
      }, 250);
    }, SLOW_SWITCH_MS);
    return () => {
      window.clearTimeout(kick);
      if (tick !== undefined) {
        window.clearInterval(tick);
      }
    };
  }, [switching]);
  const slow = slowMs !== null;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const resize = useColResize(headRef);

  /**
   * `.hist-scroll` 的节点镜像，宽度单一来源就挂在它身上（见 `useListWidth`）。
   *
   * 为什么用「回调 ref + state」而不是 `useEffect` 里读 `scrollRef.current`：
   * 本组件有三个 return 分支（加载中 / 空态 / 列表），`.hist-scroll` 只在列表分支
   * 存在；effect 依赖表很难表达「节点刚出现」这个时机，而回调 ref 拿到的正是
   * React 保证的「挂上 / 摘下」时刻。代价是列表首次挂载多一次 re-render，
   * 行都是 `memo(HistoryRow)`、props 全稳定，这一次不会重渲任何一行。
   *
   * `null` 也照写：state 与 DOM 是**一一对应**的，节点摘下的那一刻观察器就该摘掉
   * （`useListWidth` 见到 `null` 立即早退）。曾经为了省一次 re-render 而不写 `null`，
   * 结果是切到空态后 state 还指着一个已脱离文档的节点、观察器继续挂在它身上 ——
   * 功能上无害，但「state 说还有节点、实际没有」这种含糊迟早害到下一个人。
   */
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const bindScroll = useCallback((node: HTMLDivElement | null): void => {
    // `useVirtualRows` 的 `parentRef` 仍然要这个可变引用（它读 `.current`）
    scrollRef.current = node;
    setScrollEl(node);
  }, []);
  // 把宽度写进 `--list-w`：表头与行体随后都按同一个数字排版，列不可能再错位
  useListWidth(scrollEl);

  /*
   * 当前位置：HEAD 行的泳道箭头与 `aria-current` 都靠它判定（选中是临时的，位置是长期的）。
   *
   * 判定必须走 `isHeadCommit`：`repo.headHash` 来自 `git rev-parse --short HEAD`，是 7 位**短** hash，
   * 而 `log[].hash` 是完整 hash —— 直接 `===` 永远为假（v0.3.12 上线后竖条和徽标一次都没亮过；
   * 单测没抓到，是因为 mock 的 `headHash` 抄了完整 hash，与后端形状不一致）。
   */
  const repo = useAppStore((state) => state.repo);

  const chipsByHash = useMemo(() => buildRefChips(branches), [branches]);
  const rows = useMemo(() => computeGraph(log), [log]);
  /* 多选集合转 Set 供每行 O(1) 查；必须在提前 return 之前（hooks 顺序固定） */
  const selectedSet = useMemo(() => new Set(commitSel), [commitSel]);

  /**
   * 未推送提交的 hash 集合（`commit.unpushed` 由后端按 `rev-list <ref> --not <upstream>` 算）。
   *
   * 用 Set 而不是让每行自己查 `log`：泳道线是按**边的两端**判定的，每个 row 的每条线都要查两次，
   * 数组查找会把一次渲染拖成 O(n²)（500 行的仓库正好卡在虚拟滚动的门槛上）。
   * 引用必须稳定 —— 它是 `memo(HistoryRow)` 的 prop。
   */
  const pushSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of log) {
      if (item.unpushed) {
        set.add(item.hash);
      }
    }
    return set;
  }, [log]);

  /**
   * 「已经不在任何 ref 上」（被 reset 丢弃的那一截）的提交集合。
   *
   * 判据在**后端**（`log.rs::mark_orphaned` 用一次 `rev-list <rev> --not --all` 算好、
   * 随 `get_log` 一起回来），前端只做聚合：泳道线要按**边的两端**判，每个 row 的每条线
   * 都查两次，数组查找会把一次渲染拖成 O(n²)（与 `pushSet` 同一套理由），所以先摊成 Set。
   * 引用必须稳定 —— 它是 `memo(HistoryRow)` 的 prop。
   */
  const orphanedSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of log) {
      if (item.orphaned === true) {
        set.add(item.hash);
      }
    }
    return set;
  }, [log]);

  /**
   * 「不在 HEAD 祖先链上」的提交集合（v0.3.17，计划第 20 条）。
   *
   * 事实同样来自后端（`log.rs::mark_off_chain`：一次 `rev-list --not HEAD --stdin`），
   * 前端只聚合 —— 理由与 `orphanedSet` 逐字相同：泳道线按边的两端判，摊成 Set 才不是 O(n²)，
   * 而且引用必须稳定（它是 `memo(HistoryRow)` 的 prop）。
   */
  const offChainSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of log) {
      if (item.offChain === true) {
        set.add(item.hash);
      }
    }
    return set;
  }, [log]);

  /**
   * HEAD 行在列表里的下标（-1 = 当前列表里没有 HEAD，例如正在看别的分支）。
   *
   * 「上方」是按**位置**算的：错开的先后、以及哪些行算「在 HEAD 上面」都要这个下标。
   * 至于「哪几行该退后」，判据仍是后端的祖先链事实（`offChainSet`），不是行序 ——
   * 行序只用来决定**动画先后**，这一段错了顶多涟漪方向不对，不会把状态标错。
   */
  const headIndex = useMemo(
    () => rows.findIndex((row) => isHeadCommit(repo, branches, row.commit.hash)),
    [rows, repo, branches],
  );

  /**
   * 列对齐自检：表头与首行同一列的 x 必须相等。
   *
   * 为什么留在代码里（而不是排查完删掉）：这类错位的现场只在**用户那台机器、那个窗口
   * 宽度**下出现，我们复现不出来。把判据写进日志，下次它再犯，日志里就带着
   * 哪一列、差多少、两边模板、两边宽度 —— 不必再加临时浮层或让用户开 DevTools。
   * 只在「不一致且不一致的形态变了」时写一条 WARN，不做任何自动修复。
   */
  const alignSigRef = useRef('');
  useEffect(() => {
    const check = (): void => {
      const head = document.querySelector<HTMLElement>('.hist-head');
      const row = document.querySelector<HTMLElement>('.hist-row');
      if (head === null || row === null) {
        return;
      }
      const specs: [string, string, string][] = [
        ['泳道', '.h-graph', '.g'],
        ['提交信息', '.h-desc', '.m'],
        ['哈希', '.h-hash', '.hash'],
        ['作者', '.h-author', '.author'],
        ['时间', '.h-time', '.time'],
      ];
      const bad: string[] = [];
      for (const [name, headSel, rowSel] of specs) {
        const hx = head.querySelector(headSel)?.getBoundingClientRect().x;
        const rx = row.querySelector(rowSel)?.getBoundingClientRect().x;
        if (hx === undefined || rx === undefined) {
          continue;
        }
        const delta = Math.round(hx - rx);
        if (delta !== 0) {
          bad.push(`${name} 差 ${delta}px`);
        }
      }
      const sig = bad.join('｜');
      if (sig === '' || sig === alignSigRef.current) {
        return;
      }
      alignSigRef.current = sig;
      const panel = head.closest<HTMLElement>('.panel-body');
      logger.warn(
        `历史列表列错位：${bad.join('，')}｜desc=${panel?.dataset.desc ?? '?'}｜` +
          `宽 ${Math.round(head.getBoundingClientRect().width)}/${Math.round(row.getBoundingClientRect().width)}｜` +
          `表头 ${getComputedStyle(head).gridTemplateColumns}｜行 ${getComputedStyle(row).gridTemplateColumns}`,
      );
    };
    // 800ms 等布局稳定（首帧时字体/滚动条可能还没定），窗口缩放时再测一次
    const timer = window.setTimeout(check, 800);
    window.addEventListener('resize', check);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('resize', check);
    };
  }, [rows, cols]);

  const wantVirtual = rows.length > VIRTUAL_THRESHOLD;

  const virtualizer = useVirtualRows({
    count: rows.length,
    estimateSize: ROW_HEIGHT,
    parentRef: scrollRef,
    enabled: wantVirtual,
    /*
     * v1.2.6：首帧先按「一屏 40 行」估算可见窗口。
     *
     * 不给的话，渲染时 `scrollRef.current` 还是 null → `getVirtualItems()` 为空 →
     * 下面的兜底退回**全量渲染**：首屏 500 行、一次加载更多后 1000 行，每行都是
     * 泳道 SVG + 五列文本，一帧就是几百毫秒。真机上那一帧虽然立刻被虚拟渲染替换，
     * 但成本已经付出去了。
     *
     * 40 行 ≈ 1440×900 下滚出两屏还有余量，第二帧真实高度一到就换成真实区间。
     */
    initialRows: 40,
  });

  /*
   * 兜底：虚拟器连估算视口都拿不到时 `getVirtualItems()` 仍是空的
   * （目前只在面板尺寸恒为 0 的极端情况下发生）。这时退回全量渲染 ——
   * 宁可多挂一帧 DOM，也不能让用户看到一张空白列表。
   * 与 `ChangeList` 的 `virtual = wantVirtual && virtualItems.length > 0` 同一口径。
   */
  const virtualItems = virtualizer.getVirtualItems();
  const virtual = wantVirtual && virtualItems.length > 0;

  /**
   * 「跳转到该标签」的落地：把目标行滚到眼前。
   *
   * 走一次性信号 `revealHash` 而不是直接操作 DOM —— 超过 500 行时列表是虚拟滚动的，
   * 只有虚拟器知道那一行的偏移；非虚拟模式退回 `scrollIntoView`。
   * 行还没出现（更老的标签要先重拉）就保留信号，等 `rows` 变了再试；滚到了才清。
   */
  const revealHash = useAppStore((state) => state.revealHash);
  /* 单文件历史（v0.3.17，计划第 5 条）：范围条的状态与「清除」入口 */
  const fileScope = useAppStore((state) => state.fileScope);
  const clearFileScope = useAppStore((state) => state.clearFileScope);
  /**
   * `revealHash` 的对齐方式（v0.3.17）：
   * - `center`（默认，标签跳转）：滚到正中，用户点的是「去那儿」；
   * - `auto`（重置 / 检出）：**只在目标行不在视口里时**才滚，居中会把用户正在读的
   *   上下文弹走 —— 刚做完操作，列表跳一下比「没滚到正中」更打断人。
   */
  const revealAlign = useAppStore((state) => state.revealAlign);
  /** 刚落点的 HEAD 行（900ms 瞬态）：播两下内描边脉冲，过后自己收掉 */
  const [landHash, setLandHash] = useState<string | null>(null);
  const landTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (landTimer.current !== null) {
        window.clearTimeout(landTimer.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (revealHash === null) {
      return;
    }
    const index = rows.findIndex((row) => row.commit.hash === revealHash);
    if (index < 0) {
      return;
    }
    if (virtual) {
      virtualizer.scrollToIndex(index, { align: revealAlign === 'auto' ? 'auto' : 'center' });
    } else {
      scrollRef.current
        ?.querySelector(`[data-hash="${revealHash}"]`)
        ?.scrollIntoView({ block: revealAlign === 'auto' ? 'nearest' : 'center' });
    }
    /*
     * 只有「刚落到这儿」（`auto` = 重置 / 检出）才播落点脉冲；标签跳转不播 ——
     * 那是「去读某一段历史」，不是「当前位置变了」。
     */
    if (revealAlign === 'auto') {
      setLandHash(revealHash);
      if (landTimer.current !== null) {
        window.clearTimeout(landTimer.current);
      }
      landTimer.current = window.setTimeout(() => {
        landTimer.current = null;
        setLandHash(null);
      }, LAND_MS);
    }
    useAppStore.setState({ revealHash: null });
  }, [revealHash, revealAlign, rows, virtual, virtualizer]);

  // 稳定引用：`memo(HistoryRow)` 才能让"选中某一行"不牵动其它行
  const onPick = useCallback(
    (hash: string, mode: 'single' | 'toggle' | 'range'): void => {
      void selectCommit(hash, mode);
    },
    [selectCommit],
  );

  /*
   * 右键：命中已选中的行 → 保持整批；命中未选中的行 → 退成单选。
   * 多选列表按当前日志行序收集（新 → 旧），菜单据此决定回滚 / 拣选的顺序。
   */
  const onContext = useCallback(
    (hash: string, x: number, y: number): void => {
      const state = useAppStore.getState();
      const currentSel = state.commitSel.length > 0 ? state.commitSel : state.commit === null ? [] : [state.commit];
      if (!currentSel.includes(hash)) {
        void state.selectCommit(hash, 'single');
        setMenu({ kind: 'commitCtx', x, y, hash });
        return;
      }
      const selectedSet = new Set(currentSel);
      const hashes = state.log
        .map((item) => item.hash)
        .filter((item) => selectedSet.has(item));
      const ordered = hashes.includes(hash) ? hashes : [hash, ...hashes.filter((item) => item !== hash)];
      if (ordered.length > 1) {
        setMenu({ kind: 'commitCtx', x, y, hash, hashes: ordered });
      } else {
        setMenu({ kind: 'commitCtx', x, y, hash });
      }
    },
    [setMenu],
  );

  /** 滚动位置的 rAF 句柄（同帧内多次 scroll 只写一次）。 */
  const scrollWriteRef = useRef<number | null>(null);

  const onScroll = (): void => {
    const element = scrollRef.current;
    if (element === null) {
      return;
    }
    // 位置记忆走 rAF 节流：`onScroll` 每帧都可能触发，直接写会白白占主线程
    // （而且这个 Map 写的是「当前标签」，不需要每一帧都精确 —— 下一帧覆盖即可）
    const path = useAppStore.getState().activeTab;
    if (path !== null && scrollWriteRef.current === null) {
      const top = element.scrollTop;
      scrollWriteRef.current = requestAnimationFrame(() => {
        scrollWriteRef.current = null;
        rememberScroll(path, top);
      });
    }
    if (element.scrollTop + element.clientHeight >= element.scrollHeight - 240) {
      void loadMore();
    }
  };

  /**
   * 切标签后还原滚动位置（v0.9 C-6 / PERF-02「不跳一下」）。
   *
   * 三条纪律：
   * 1. `useLayoutEffect`：在绘制前把 `scrollTop` 摆好，用户看不到「先到顶再跳回去」；
   * 2. **只在 `activeTab` 变化时跑**：列宽（`--list-w`）变化、`log` 追加、行数变化都**不**
   *    重放 —— 否则拖一下列宽就把用户的滚动位置弹回上次切标签的位置；
   * 3. clamp 到 `scrollHeight - clientHeight`：切回来时列表可能变短了（换了筛选 / 提交被
   *    rebase 掉），直接赋值会被浏览器截断到最大值，但拿它算出的值仍然要自己夹一下，
   *    免得把「越界值」记进 Map 下次接着用。
   */
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null) {
      return;
    }
    if (activeTab === null) {
      element.scrollTop = 0;
      return;
    }
    const saved = takeScroll(activeTab);
    if (saved === null) {
      // 第一次进这个标签：回到顶部（否则会沿用上一个仓库的滚动位置）
      element.scrollTop = 0;
      return;
    }
    const max = Math.max(0, element.scrollHeight - element.clientHeight);
    element.scrollTop = Math.min(saved, max);
    // 依赖只列 activeTab：列宽 / 列表内容变化不得重置滚动（见上面第 2 条）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  /**
   * 入场动画播完 → 记下这个 epoch，类名摘掉。
   *
   * 摘掉是必须的：留着就说明「这一轮已经播过了」，下一次切分支时 epoch 再变才会重新挂上。
   * 这里只挂监听、不等任何计时器，动画时长完全由 CSS 的 `--dur-slow` 决定
   * （`prefers-reduced-motion` 下时长被压到 0.01ms，事件照常派发，标记不会卡住）。
   */
  const onEnterEnd = (event: { target: unknown; currentTarget: unknown }): void => {
    // 行内没有任何 animation，但将来加了子级动画也别让它把我这次标记提前用掉
    if (event.target !== event.currentTarget) {
      return;
    }
    markSwitchSeen(switchEpoch);
  };

  /**
   * 文件范围条（v0.3.17，计划第 5 条）：紧贴列表上方，32px。
   *
   * 它不是「列表之外的一个筛选器」，而是「列表**现在只装这个文件的历史**」——
   * 所以长在列表面板上（左边一道 2px accent），而不是飘进工具行。没有它，
   * 用户从详情面板点进来只会看到列表变短，却不知道是被什么收窄了。
   */
  const scopeBar =
    fileScope === null ? null : (
      <div className="scope-bar" role="status">
        <IconFileDoc />
        <span className="scope-path" {...tip(fileScope)}>
          {/* 目录淡一档、文件名正常：长路径里一眼能认出是哪个文件 */}
          <span className="dir">{dirName(fileScope) === '' ? '' : `${dirName(fileScope)}/`}</span>
          {baseName(fileScope)}
        </span>
        <span className="scope-cnt" {...tip(`已载入 ${rows.length} 条碰过这个文件的提交`)}>
          {rows.length}
        </span>
        <button
          className="scope-clear"
          type="button"
          {...tip('清除文件范围，回到整条历史')}
          onClick={() => {
            void clearFileScope();
          }}
        >
          <IconClose />
          清除
        </button>
      </div>
    );

  /* ------------------------------ 加载中 ------------------------------
     `activate()` 给新标签的切片是空的（log: []），数据要等 `refreshActiveTab` 回来。
     这段时间原来会落到下面的空态分支，显示「这个仓库还没有提交」—— 一个几秒钟的假消息。
     现在先给占位：转圈 + 一句在做什么，数据到了自然被列表替换。 */
  if (logLoading && rows.length === 0) {
    return (
      <div className="panel-body">
        {scopeBar}
        <div className="empty" role="status" aria-live="polite">
          <div className="loading-spin" aria-hidden="true" />
          <div className="t">正在读取提交历史…</div>
          <div className="d">正在从 git 读取当前分支的提交记录。</div>
        </div>
      </div>
    );
  }

  /* ------------------------------ 空态 ------------------------------ */

  if (!logLoading && rows.length === 0) {
    /*
     * 文件范围的空态（v0.3.17）：新文件还没提交过、或者改动只在工作区 —— 不是错误，
     * 但也不能白屏。范围条照常显示，用户可以直接「清除」回到整条历史。
     */
    if (fileScope !== null) {
      return (
        <div className="panel-body">
          {scopeBar}
          <div className="empty">
            <div className="ico">
              <IconFileDoc />
            </div>
            <div className="t">这个文件还没有提交历史</div>
            <div className="d">它可能是刚新建还没提交，或者改动还没进入任何提交。</div>
          </div>
        </div>
      );
    }
    if (q.trim() !== '') {
      return (
        <div className="panel-body">
          <div className="empty">
            <div className="ico">
              <IconSearch />
            </div>
            <div className="t">没有匹配的提交</div>
            <div className="d">没有找到包含「{q.trim()}」的提交信息、作者或哈希。</div>
            <button
              className="btn"
              type="button"
              onClick={() => {
                setQuery('');
              }}
            >
              清除搜索
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="panel-body">
        <div className="empty">
          <div className="ico">
            <IconCommit />
          </div>
          <div className="t">这个仓库还没有提交</div>
          <div className="d">创建第一个提交后，历史会出现在这里。</div>
        </div>
      </div>
    );
  }

  /* ------------------------------ 列表 ------------------------------ */

  const style = {
    ['--c-hash' as string]: `${cols.hash}px`,
    ['--c-author' as string]: `${cols.author}px`,
    // 时间列同样可拖；老 prefs 里没有这个字段时不写，走 CSS 的 --c-meta 兜底
    ...(cols.time === undefined ? {} : { ['--c-time' as string]: `${cols.time}px` }),
    ...(cols.desc === undefined ? {} : { ['--c-desc' as string]: `${cols.desc}px` }),
    // 泳道列宽：没设过就不写，走 CSS 兜底 66px（双击复位 = 删掉该字段）
    ...(cols.graph === undefined ? {} : { ['--graph-w' as string]: `${cols.graph}px` }),
  };

  /**
   * 这一行的「退后」延迟：HEAD 上面第一行 90ms，越往远越晚（每行 +26ms）。
   *
   * HEAD 下面（或列表里没有 HEAD）一律 0ms —— 那些行不是「从落点往外推开」的一环。
   */
  const offDelayOf = (index: number): number => {
    if (headIndex <= 0 || index >= headIndex) {
      return 0;
    }
    return OFF_DELAY_START_MS + (headIndex - 1 - index) * OFF_DELAY_STEP_MS;
  };

  /**
   * 这一行是不是「真的到头」—— 决定泳道端头要不要收口（2026-12-10）。
   *
   * 判据必须是**真的到头**，不是「这一行位于列表两端」：
   * - 搜索词或文件范围生效时，整份列表只是历史的一个子集，上下都被截断 —— 两端都不收口；
   * - 末行还要 `parents.length === 0`（根提交）。分页只加载了一页时末行照样有父提交，
   *   线该继续往下画，收口会谎报「这里就是最早的提交」。
   *
   * 首行不必再判「上面没有更多」：`log` 是 `--date-order` 的时间序，第一行必然是最新提交。
   */
  const graphFiltered = q.trim() !== '' || fileScope !== null;
  const terminalOf = (row: GraphRow, index: number): GraphTerminal | null => {
    if (graphFiltered) {
      return null;
    }
    if (index === 0) {
      return 'first';
    }
    if (index === rows.length - 1 && row.commit.parents.length === 0) {
      return 'root';
    }
    return null;
  };

  /** 某一行当前是否高亮（多选集合为空时退回单选的 `commit`） */
  const isRowSelected = (index: number): boolean => {
    const row = rows[index];
    if (row === undefined) {
      return false;
    }
    return selectedSet.size > 0
      ? selectedSet.has(row.commit.hash)
      : row.commit.hash === commit;
  };

  const rowProps = (row: GraphRow, index: number): HistoryRowProps => ({
    row,
    index,
    selected: isRowSelected(index),
    // 相邻行也选中时把接缝一侧的圆角收平，连续选中才是一条圆角块而不是一串独立圆角条
    selJoinUp: isRowSelected(index) && isRowSelected(index - 1),
    selJoinDown: isRowSelected(index) && isRowSelected(index + 1),
    chips: chipsByHash.get(row.commit.hash) ?? EMPTY_CHIPS,
    timeMode: prefs.time,
    rowHeight: ROW_HEIGHT,
    pushSet,
    orphanedSet,
    offChainSet,
    /* 首行没有上一行 → null（那一段上半格本来就是空的） */
    prevHash: rows[index - 1]?.commit.hash ?? null,
    isHead: isHeadCommit(repo, branches, row.commit.hash),
    /*
     * 「退后」的错开时间：离 HEAD 越近越早开始（90ms 起、每行 +26ms）。
     *
     * HEAD 上面那一行 = 90ms，再往上一行 = 116ms…… 由近及远正是「一圈涟漪往外推」的
     * 观感，也是原型里 `90 + order * 26` 的口径。HEAD 下面的行（别的分支）没有先后
     * 关系，一律 0ms —— 否则它们会跟着逐个延迟，像在排队。
     */
    offDelay: offDelayOf(index),
    landing: landHash !== null && row.commit.hash === landHash,
    terminal: terminalOf(row, index),
    onPick,
    onContext,
  });

  return (
    <div
      className={`panel-body${switching ? ' is-switching' : ''}${slow ? ' is-slow' : ''}`}
      data-desc={cols.desc === undefined ? 'auto' : 'fixed'}
      style={style}
    >
      {/* 文件范围条（v0.3.17）：紧贴列表上方，不在 `.hist-scroll` 里 —— 它不该跟着列表滚走 */}
      {scopeBar}
      {/* 慢切换（>500ms）：零高度、sticky 的挂载点，只放绝对定位的进度条和浮动提示，
          不进 flex 流，所以出现/消失在布局上是零位移的。 */}
      {slow ? (
        <div className="switch-busy" role="status" aria-live="polite">
          <span className="switch-busy-bar" aria-hidden="true" />
          <div className="switch-busy-note">
            <span className="switch-busy-line">
              <span className="switch-busy-dot" aria-hidden="true" />
              <span className="switch-busy-text">
                正在切换到 <b>{switchTarget ?? '新分支'}</b>
              </span>
              <span className="switch-busy-time">{((slowMs ?? 0) / 1000).toFixed(1)}s</span>
            </span>
            {slowMs !== null && slowMs >= VERY_SLOW_SWITCH_MS ? (
              <span className="switch-busy-hint">仓库较大时首次切换要改写整个工作区，等它跑完，别关窗口</span>
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="hist-scroll" ref={bindScroll} onScroll={onScroll}>
        <div className="hist-head" ref={headRef}>
          <div className="h-graph">
            {/* 泳道列的头：三杈各顶一颗包，梗与首行 lane 0 的线是一条线（v1.2.9） */}
            <LaneTreeHead />
            <span
              className={`col-res ${resize.dragging === 'graph' ? 'is-drag' : ''}`}
              data-col="graph"
              {...tip({ title: '拖动调整泳道宽度', desc: '双击恢复默认' })}
              onPointerDown={(event) => {
                event.preventDefault();
                resize.onPointerDown('graph', event);
              }}
              onDoubleClick={() => {
                resize.onDoubleClick('graph');
              }}
            />
          </div>
          <div className="h-desc">
            提交信息
            <span
              className={`col-res ${resize.dragging === 'desc' ? 'is-drag' : ''}`}
              data-col="desc"
              {...tip({ title: '拖动调整「提交信息」列宽度', desc: '双击恢复默认' })}
              onPointerDown={(event) => {
                event.preventDefault();
                resize.onPointerDown('desc', event);
              }}
              onDoubleClick={() => {
                resize.onDoubleClick('desc');
              }}
            />
          </div>
          <div className="h-time">
            时间
            <span
              className={`col-res ${resize.dragging === 'time' ? 'is-drag' : ''}`}
              data-col="time"
              {...tip({ title: '拖动调整「时间」列宽度', desc: '双击恢复默认' })}
              onPointerDown={(event) => {
                event.preventDefault();
                resize.onPointerDown('time', event);
              }}
              onDoubleClick={() => {
                resize.onDoubleClick('time');
              }}
            />
          </div>
          <div className="h-author">
            作者
            <span
              className={`col-res ${resize.dragging === 'author' ? 'is-drag' : ''}`}
              data-col="author"
              {...tip({ title: '拖动调整「作者」列宽度', desc: '双击恢复默认' })}
              onPointerDown={(event) => {
                event.preventDefault();
                resize.onPointerDown('author', event);
              }}
              onDoubleClick={() => {
                resize.onDoubleClick('author');
              }}
            />
          </div>
          <div className="h-hash">
            哈希
            <span
              className={`col-res ${resize.dragging === 'hash' ? 'is-drag' : ''}`}
              data-col="hash"
              {...tip({ title: '拖动调整「哈希」列宽度', desc: '双击恢复默认' })}
              onPointerDown={(event) => {
                event.preventDefault();
                resize.onPointerDown('hash', event);
              }}
              onDoubleClick={() => {
                resize.onDoubleClick('hash');
              }}
            />
          </div>
        </div>

        {/* key 跟着 switchEpoch 换 → 元素重建 → 入场动画必然从头播：
            快切时上一轮还没播完也不会被复用（真快切也播满一次）。 */}
        {virtual ? (
          <div
            key={`vr${switchEpoch}`}
            className={`hist-rows is-virtual${playEnter ? ' is-switch-in' : ''}`}
            onAnimationEnd={onEnterEnd}
            style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}
          >
            {virtualItems.map((item) => {
              const row = rows[item.index];
              if (row === undefined) {
                return null;
              }
              return (
                <div
                  key={item.key}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    // 宽度由 CSS 的 `.hist-rows.is-virtual > div` 统一给
                    // （`var(--list-w, 100%)`）：JS 里不写宽度，才不会出现
                    // 「两处各算一遍」——那正是列错位的成因（见 `useListWidth`）。
                    height: `${item.size}px`,
                    transform: `translateY(${item.start}px)`,
                  }}
                >
                  <HistoryRow {...rowProps(row, item.index)} />
                </div>
              );
            })}
          </div>
        ) : (
          <div
            key={`r${switchEpoch}`}
            className={`hist-rows${playEnter ? ' is-switch-in' : ''}`}
            onAnimationEnd={onEnterEnd}
          >
            {rows.map((row, index) => (
              <HistoryRow key={row.commit.hash} {...rowProps(row, index)} />
            ))}
          </div>
        )}

        <div className="list-end">
          {moreLoading ? (
            '正在加载更多…'
          ) : hasMore ? (
            <>
              <IconEmpty /> 已显示 {rows.length} 个提交 · 滚动到底继续加载
            </>
          ) : (
            `已显示 ${rows.length} 个提交 · 全部加载完毕`
          )}
        </div>
      </div>

      {/* v0.7：提交行右键菜单（挂在列表面板内，位置用视口坐标） */}
      {menu !== null && menu.kind === 'commitCtx' && menu.hash !== undefined ? (
        <CommitContextMenu
          x={menu.x ?? 0}
          y={menu.y ?? 0}
          hash={menu.hash}
          hashes={menu.hashes}
          onClose={() => {
            setMenu(null);
            /*
             * 关掉菜单把焦点还给那一行（计划第 19 条）。
             *
             * 右键时行已拿到焦点（`HistoryRow` 的 `onContextMenu`），但菜单一挂载就把焦点
             * 抢到第一项去了；关掉时不还回来，焦点会落到 `body` —— 之后按 ↑↓ 什么也不发生，
             * 键盘用户得重新 Tab 进列表。还到「打开菜单的那一行」才接得上。
             */
            const row = scrollRef.current?.querySelector<HTMLElement>(
              `.hist-row[data-hash="${menu.hash}"]`,
            );
            row?.focus();
          }}
        />
      ) : null}
    </div>
  );
}
