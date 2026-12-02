/**
 * ZGit · 比对窗口右侧的「全文件差异位置」轨道（v0.3.14 · 方案 B「自绘轨道」）。
 *
 * 原型：`prototype/diff-scrollbar-map.html`（2026-11-16 定案方案 B）。与原型的差异只有
 * 一处刻意的实现选择，见下。
 *
 * ```text
 * .sbs-wrap                position: relative，右侧留 --dm-w 的通道
 *   .sbs                   滚动区（原生滚动条已隐藏：见 styles.css）
 *   .dm                    自绘轨道，绝对定位铺满那条通道
 *     .dm-band             视口带（你现在看到的是整份文件的哪一段）
 *     .dm-marks > .dm-mark 每段改动的标记（近邻并簇）
 *     .dm-thumb            自绘滑块（半透明、pointer-events: none）
 * ```
 *
 * **为什么不用「原生滚动条涂透明、轨道盖在槽位上」**（原型就是这么写的）：
 * Chromium 的 `::-webkit-scrollbar` 是绘制在元素之上的独立部件，命中测试也优先给它，
 * 轨道拿不到 `pointerdown` —— 在原型里看不出来，是因为自测用合成事件直接派发到轨道。
 * 所以这里让 `.sbs` 彻底不要原生滚动条（`scrollbar-width: none`），在 `.sbs-wrap` 上
 * 用 padding 留出同样的通道，轨道自己接管点击 / 拖动 / 滚轮。视觉与原型一致，交互才是真的。
 *
 * 滚轮必须手动转发：轨道是绝对定位的**兄弟节点**，滚轮不会冒泡到滚动容器里。
 * 键盘不接管（`aria-hidden`）：键盘用户走工具条的「上一个 / 下一个差异」。
 *
 * v0.3.17（本次只补细节，交互契约一条没改）：
 * - 滑块方框改用 `lib/diffRail.ts` 的 `thumbGeometry`：下限 24px 与「夹在轨道内」
 *   合并成一处计算，超长文件滚到底部时滑块不再越过轨道下缘；
 * - `--dm-band` / `--dm-band-line` / `--dm-thumb` / `--dm-thumb-hover` 从
 *   `color-mix()` 改成三套主题各自的显式 rgba（旧 WebView2 不认 `color-mix`，
 *   而自定义属性上的「两行兜底」并不生效，详见 `styles.css` 的令牌注释）；
 * - QA P3：视口带 / 滑块 / 点击换算改用它原本就该用的**内容高**（`scrollHeight`
 *   扣掉上下内边距），与标记共用一种刻度 —— 旧实现让同一根轨道有两种刻度，
 *   中段系统性偏 1 个 padding（≈14px）。见 `contentHeightOf`。
 *
 * v0.3.17（轨道收口）：标记从「行号比例」改成**真像素**。
 * 标记位置原来是 `run.start / rowCount × railHeight`，可 `.sbs-row .code` 是
 * `pre-wrap + overflow-wrap: anywhere`，长行会折成两三行 —— 行号与像素不再等比，
 * 800 行里 100 处折行时底部能漂掉 5%~10% 轨道高度，标记与滑块对不上。
 * 现在由 `readRailMetrics` 量出真实几何（内容总高 + 每段边界行的真实上沿），
 * 再交给纯函数 `markBoxes`；量不到就整份退回比例（`layoutClusters`）。
 * 重算时机只有三处：`rows` 变化、轨道 / 滚动容器尺寸变化（`ResizeObserver`）、
 * 窗口 resize（拿不到 `ResizeObserver` 时的兜底）—— 没有定时轮询。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
} from 'react';

import type { DiffRow } from '../lib/diff';
import {
  clampScrollTop,
  clusterOfRun,
  describeCluster,
  isDense,
  layoutClusters,
  markBoxes,
  nearestRunIndex,
  scrollTopForRatio,
  thumbGeometry,
  type DiffRun,
  type RailMetrics,
} from '../lib/diffRail';

/** 代码行高，与 `styles.css` 的 `.sbs { line-height: 18px }` 一致（算「视口中心段」用）。 */
const ROW_HEIGHT = 18;

/** 提示框离轨道左缘的距离：轨道 14px + 4px 缝（与 `.dm-tip { right: calc(var(--dm-w) + 4px) }` 对齐）。 */
const TIP_GAP = 18;

/** 提示框估算高度（三行 ≈ 78px），只用于把它夹在窗口内。 */
const TIP_HEIGHT = 78;

/**
 * 元素上下的内边距（px）。量不到（jsdom、样式还没落地）时按 0 处理。
 *
 * 为什么需要它：`.sbs { padding-bottom: 14px }` 是给「滚到底时最后一行不贴边」留的
 * 呼吸位，可它被算进了 `scrollHeight` —— 直接拿 `scrollHeight` 当内容总高，所有标记
 * 会被整体压缩约 0.5%，而「改到文件尾」的那一段下沿还会多算这 14px。
 */
function paddingOf(element: Element): { top: number; bottom: number } {
  if (typeof getComputedStyle !== 'function') {
    return { top: 0, bottom: 0 };
  }
  const style = getComputedStyle(element);
  const top = Number.parseFloat(style.paddingTop);
  const bottom = Number.parseFloat(style.paddingBottom);
  return {
    top: Number.isFinite(top) ? top : 0,
    bottom: Number.isFinite(bottom) ? bottom : 0,
  };
}

/**
 * 内容总高 = `scrollHeight` **扣掉上下内边距**（v0.3.17 · QA P3：轨道只有一种刻度）。
 *
 * 为什么必须扣：`.sbs { padding-bottom: 14px }` 是给「滚到底时最后一行不贴边」留的
 * 呼吸位，它被算进了 `scrollHeight`。标记（`markBoxes`）用的是扣掉 padding 的内容高，
 * 而视口带 / 滑块 / 点击换算原来用原始 `scrollHeight` —— 同一根轨道于是有**两种刻度**，
 * 轨道中段能差出最多一个 padding（≈14px），两端因为都贴底才看不太出来。
 * 现在四处（标记、视口带、滑块、点击换算）统一用这一个数。
 *
 * 退化保护：内容比 padding 还矮（或 `scrollHeight` 还没量到）时返回 1，避免除零；
 * 需要「量不到就退回比例」的那条路径不在这里，见 [`readRailMetrics`]。
 */
function contentHeightOf(element: HTMLDivElement, padding: { top: number; bottom: number }): number {
  return element.scrollHeight - padding.top - padding.bottom;
}

/**
 * 量一次轨道标记要的几何（v0.3.17 轨道收口）。
 *
 * 三个数来自三处真实布局：内容总高（`.sbs.scrollHeight` **减去上下内边距**，
 * 折行已算进去）、轨道高（`.dm.clientHeight`）、以及每段边界行在**内容坐标系**
 * 里的上沿。
 *
 * 行的上沿为什么用 `getBoundingClientRect()` 相减而不是 `offsetTop`：`.sbs` 本身
 * 没有 `position`（见 `styles.css`），`offsetTop` 的基准是最近的定位祖先
 * `.sbs-wrap` —— 今天两者顶边重合所以数值相同，但哪天 `.sbs-wrap` 加了上内边距，
 * 所有标记就会整体下移一截。`rect.top - scrollerRect.top + scrollTop` 与
 * `offsetParent` 无关，且天然落在内容坐标系里（滚动位置被加回来了），再减去
 * `paddingTop` 才是**内容**坐标的原点（内容盒从内边距之内开始）。
 *
 * 返回 `null` 的三种情形（调用方据此退回行号比例，**不是**错误）：
 * 1. 还没量到尺寸（首帧 / `Notice` 分支）；
 * 2. `.sbs` 的子节点数不等于行数 —— 说明结构对不上（例如以后加了占位节点），
 *    按下标取元素就不再安全，宁可不猜；
 * 3. 末行的上沿量出来是 0（jsdom、或布局还没落地）：所有行挤在原点时「真像素」
 *    只会把每颗标记都压到顶部，那是比比例更坏的错。
 */
function readRailMetrics(
  scroller: HTMLDivElement,
  railHeight: number,
  rowCount: number,
  runs: readonly DiffRun[],
): RailMetrics | null {
  const scrollHeight = scroller.scrollHeight;
  if (railHeight <= 0 || scrollHeight <= 0 || rowCount <= 0) {
    return null;
  }
  if (scroller.children.length !== rowCount) {
    return null;
  }
  const padding = paddingOf(scroller);
  const contentHeight = contentHeightOf(scroller, padding);
  if (contentHeight <= 0) {
    return null;
  }
  const scrollerRect = scroller.getBoundingClientRect();
  const scrollTop = scroller.scrollTop;
  /** 行下标 → 内容坐标系上沿（同一行只量一次；`NaN` 表示量不到） */
  const cache = new Map<number, number>();
  const readTop = (index: number): number => {
    const hit = cache.get(index);
    if (hit !== undefined) {
      return hit;
    }
    const element = scroller.children[index];
    const top =
      element instanceof HTMLElement
        ? element.getBoundingClientRect().top - scrollerRect.top + scrollTop - padding.top
        : Number.NaN;
    cache.set(index, top);
    return top;
  };

  const rowTopOf = (index: number): number | null => {
    // 越过末行 = 内容底：改到文件最后一行的那段，下沿就是内容下沿
    if (index >= rowCount) {
      return contentHeight;
    }
    const top = readTop(index);
    return Number.isFinite(top) ? top : null;
  };

  // 段边界先一次性读完：所有读集中在写之前，避免读写交替把布局反复打回重算
  for (const run of runs) {
    readTop(run.start);
    if (run.end + 1 < rowCount) {
      readTop(run.end + 1);
    }
  }
  if (rowCount > 1 && !(readTop(rowCount - 1) > 0)) {
    return null;
  }

  return { rowCount, contentHeight, railHeight, rowTopOf };
}

export interface DiffRailProps {
  /** `.sbs` 的 ref（滚动、行元素定位都要它） */
  scrollerRef: RefObject<HTMLDivElement | null>;
  /** 已解析的行（提示里的真实行号要从这里取） */
  rows: readonly DiffRow[];
  /** `groupRuns` 切好的段 */
  runs: readonly DiffRun[];
  /** 行总数（`rows.length`；单独传是为了不依赖数组身份） */
  rowCount: number;
  /** 工具条当前游标（`null` = 没有游标，高亮交给滚动位置） */
  activeRun?: number | null;
  /**
   * 点标记后同步工具条游标。**只同步状态，不滚动** —— 滚动由本组件做（居中），
   * 若父组件再滚一次（`gotoRun` 是顶部对齐）会互相覆盖。
   */
  onPickRun?: ((index: number) => void) | undefined;
}

export function DiffRail({
  scrollerRef,
  rows,
  runs,
  rowCount,
  activeRun = null,
  onPickRun,
}: DiffRailProps): ReactElement {
  const railRef = useRef<HTMLDivElement | null>(null);
  const marksRef = useRef<HTMLDivElement | null>(null);
  const bandRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);

  const [railHeight, setRailHeight] = useState(0);
  /**
   * 实测几何（`null` = 还没量到 / 量不出来）。
   *
   * 与 `railHeight` 并存而不是合并成一个 state：`railHeight` 是**轨道高**（视口带 /
   * 滑块的换算比例尺，`sync()` 每次滚动都要读）；`metrics` 是**标记**的像素尺，量一次
   * 要碰二十来行 DOM。分开之后「量不到像素」时标记仍能按比例画出来，两条路互不牵连。
   * 但两者用的是**同一个内容高刻度**（`contentHeightOf`，v0.3.17 · QA P3）。
   */
  const [metrics, setMetrics] = useState<RailMetrics | null>(null);
  /**
   * 缓存的上下内边距（v0.3.17 · QA P3）。
   *
   * 只在 `measure()` 里刷新（那时本来就已经在读计算样式）；`sync()` 每帧都要用它算
   * 内容总高，绝不能在滚动回调里再碰一次 `getComputedStyle` —— 那是一次强制同步布局，
   * 2 万行的文件上每帧来一次就是可见的卡顿。
   */
  const paddingRef = useRef({ top: 0, bottom: 0 });
  /** 悬停的簇下标 + 提示框的 top（相对轨道） */
  const [tip, setTip] = useState<{ cluster: number; top: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  /** 拖动状态用 ref 读：`pointermove` 可能在同一帧里连发，state 还没落地 */
  const draggingRef = useRef(false);
  /**
   * 视口中心所在的段（-1 = 没有段）。
   *
   * 刻意**不进 React state**：滚动时每变一次段号就重渲染整份 `.sbs-row` 列表，
   * 2 万行的文件会掉帧。这里只就地切 `.dm-mark.is-cur` 的 class，React 不参与。
   */
  const activeRef = useRef(-1);

  const clusters = useMemo(
    () => (metrics === null ? layoutClusters(runs, rowCount, railHeight) : markBoxes(runs, metrics)),
    [runs, rowCount, railHeight, metrics],
  );
  const dense = useMemo(() => isDense(runs, rowCount), [runs, rowCount]);

  /* ------------------------------ 测量 ------------------------------ */
  /**
   * 量轨道高 + 标记几何，并在「可能改变折行 / 高度」的时机重来一次。
   *
   * 三个触发源（都不含定时轮询）：
   * 1. 依赖里的 `rows` / `runs`：换了一份 diff、或「忽略空白 / 全文件」重算回来；
   * 2. `ResizeObserver`：观察**轨道**（高度变了要重算比例尺）与**滚动容器**
   *    （宽度变了 → 长行折行数变 → 内容总高与每行上沿全变）；
   * 3. `ResizeObserver` 缺失时（jsdom、旧 WebView2）退回 window resize ——
   *    拖窗口时至少能对齐，不会一直停在首帧的几何上。
   *
   * 为什么观察 `.sbs` 而不是「它的内容容器」：这里没有内层包裹节点（行是 `.sbs` 的
   * 直接子节点），而 `ResizeObserver` 在滚动容器上报的是**边框盒**，宽度变化照样会
   * 触发 —— 折行只跟宽度有关，够用。字体 / 主题切换导致的折行变化不在观察范围内，
   * 那种情况用户会看到标记在下一次滚动相关的重排后才对齐（可接受，且没有轮询代价）。
   */
  useLayoutEffect(() => {
    const rail = railRef.current;
    const scroller = scrollerRef.current;
    if (rail === null || scroller === null) {
      return undefined;
    }
    const measure = (): void => {
      const height = rail.clientHeight;
      // 内边距先落进 ref：`sync()` 与 `scrollToRatio()` 都要用它换算内容总高
      paddingRef.current = paddingOf(scroller);
      setRailHeight(height);
      setMetrics(readRailMetrics(scroller, height, rows.length, runs));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => {
        window.removeEventListener('resize', measure);
      };
    }
    const observer = new ResizeObserver(measure);
    observer.observe(rail);
    observer.observe(scroller);
    return () => {
      observer.disconnect();
    };
  }, [rows, runs, scrollerRef]);

  /* --------------------- 视口带 / 滑块 / 当前段 --------------------- */
  /** 点亮某一簇（`runIndex < 0` 时全部熄灭）。 */
  const paint = useCallback(
    (runIndex: number): void => {
      const marks = marksRef.current;
      if (marks === null) {
        return;
      }
      for (const element of marks.querySelectorAll('.dm-mark.is-cur')) {
        element.classList.remove('is-cur');
      }
      if (runIndex < 0) {
        return;
      }
      const cluster = clusterOfRun(clusters, runIndex);
      if (cluster < 0) {
        return;
      }
      marks.querySelector(`.dm-mark[data-cluster="${cluster}"]`)?.classList.add('is-cur');
    },
    [clusters],
  );

  /**
   * 同步视口带、滑块与「当前段」。
   *
   * 只改 `transform` / `height` / `class`，不重排、不 setState —— 滚动事件里每帧都会调。
   *
   * v0.3.17（QA P3）：比例尺从 `scrollHeight` 换成**扣掉内边距的内容总高**，与标记
   * （`markBoxes`）同一个刻度 —— 否则同一根轨道上「标记」与「视口带 / 滑块」会各算一套，
   * 中段系统性偏 1 个 padding。
   */
  const sync = useCallback((): void => {
    const scroller = scrollerRef.current;
    const rail = railRef.current;
    if (scroller === null || rail === null) {
      return;
    }
    const height = rail.clientHeight;
    if (height <= 0) {
      return;
    }
    const contentHeight = Math.max(1, contentHeightOf(scroller, paddingRef.current));
    const top = (scroller.scrollTop / contentHeight) * height;
    const visible = Math.min(height, Math.max(10, (scroller.clientHeight / contentHeight) * height));

    if (bandRef.current !== null) {
      // 夹到「整条轨道以内」：内容刻度比滚动刻度略小，滚到真底时比值会略大于 1，
      // 不夹就会让视口带探出轨道下缘（亚像素级，但没有理由留着）
      const bandTop = Math.min(Math.max(0, top), Math.max(0, height - visible));
      bandRef.current.style.transform = `translateY(${bandTop.toFixed(1)}px)`;
      bandRef.current.style.height = `${visible.toFixed(1)}px`;
    }
    if (thumbRef.current !== null) {
      /*
       * 滑块比视口带更矮会给「可拖的把手」一个下限，太细的话按不住（24px）。
       * v0.3.17：下限 + 轨道内夹取一起交给 `thumbGeometry` —— 直接写
       * `top = scrollTop / scrollHeight * railHeight` 时，超长文件滚到底部
       * 滑块会越过轨道下缘（`.dm` 不能 overflow:hidden，会裁掉当前段探出的标记）。
       */
      const box = thumbGeometry(
        scroller.scrollTop,
        contentHeight,
        scroller.clientHeight,
        height,
      );
      thumbRef.current.style.transform = `translateY(${box.top.toFixed(1)}px)`;
      thumbRef.current.style.height = `${box.height.toFixed(1)}px`;
    }

    const midRow = (scroller.scrollTop + scroller.clientHeight / 2) / ROW_HEIGHT;
    const next = nearestRunIndex(runs, midRow);
    if (next !== activeRef.current) {
      activeRef.current = next;
      paint(next);
    }
  }, [paint, runs, scrollerRef]);

  const scrollToRatio = useCallback(
    (clientY: number): void => {
      const scroller = scrollerRef.current;
      const rail = railRef.current;
      if (scroller === null || rail === null) {
        return;
      }
      const rect = rail.getBoundingClientRect();
      const ratio = rect.height <= 0 ? 0 : (clientY - rect.top) / rect.height;
      /*
       * v0.3.17（QA P3）：比例尺与标记 / 视口带同一个刻度（内容高，扣掉内边距）。
       * 于是「按在轨道最底」落在**内容底**而不是多出来的那 14px 呼吸位上 —— 最后一行
       * 正好贴着视口下沿，这是用户按到底想看到的东西。
       */
      const contentHeight = Math.max(1, contentHeightOf(scroller, paddingRef.current));
      scroller.scrollTop = scrollTopForRatio(ratio, contentHeight, scroller.clientHeight);
      sync();
    },
    [scrollerRef, sync],
  );

  /** 跳到某一段并让它居中（点标记 / 提示里点一下）。 */
  const jumpToRun = useCallback(
    (runIndex: number): void => {
      const scroller = scrollerRef.current;
      if (scroller === null) {
        return;
      }
      const row = scroller.querySelector<HTMLElement>(`[data-run="${runIndex}"]`);
      if (row === null) {
        return;
      }
      const scrollerRect = scroller.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const offset = rowRect.top - scrollerRect.top;
      const centered = offset - (scroller.clientHeight - rowRect.height) / 2;
      scroller.scrollTop = clampScrollTop(
        scroller.scrollTop + centered,
        scroller.scrollHeight,
        scroller.clientHeight,
      );
      onPickRun?.(runIndex);
      sync();
    },
    [scrollerRef, onPickRun, sync],
  );

  /* --------------------------- 滚动订阅 --------------------------- */
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) {
      return undefined;
    }
    let frame = 0;
    const schedule = (): void => {
      if (frame !== 0) {
        return;
      }
      frame = requestAnimationFrame(() => {
        frame = 0;
        sync();
      });
    };
    scroller.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      if (frame !== 0) {
        cancelAnimationFrame(frame);
      }
    };
  }, [scrollerRef, sync]);

  // 重算标记 / 换段后补一次：React 重渲染会重置 className，`is-cur` 得重新挂上
  useLayoutEffect(() => {
    sync();
    paint(activeRef.current);
  }, [sync, paint, clusters]);

  // 工具条游标变化（上一个 / 下一个差异）：把轨道亮度对齐到它
  useLayoutEffect(() => {
    if (activeRun === null) {
      return;
    }
    activeRef.current = activeRun;
    paint(activeRun);
  }, [activeRun, paint]);

  /* --------------------------- 滚轮转发 ---------------------------
   * 必须手动挂（不能用 React 的 onWheel）：React 把 wheel 注册成 passive，
   * `preventDefault()` 会失效，页面会跟着滚一屏。
   */
  useEffect(() => {
    const rail = railRef.current;
    const scroller = scrollerRef.current;
    if (rail === null || scroller === null) {
      return undefined;
    }
    const onWheel = (event: WheelEvent): void => {
      scroller.scrollTop += event.deltaY;
      event.preventDefault();
    };
    rail.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      rail.removeEventListener('wheel', onWheel);
    };
  }, [scrollerRef]);

  /* ----------------------------- 交互 ----------------------------- */
  const clusterAt = (target: EventTarget | null): number => {
    if (!(target instanceof Element)) {
      return -1;
    }
    const mark = target.closest<HTMLElement>('.dm-mark');
    if (mark === null) {
      return -1;
    }
    const value = Number(mark.dataset.cluster);
    return Number.isInteger(value) ? value : -1;
  };

  const showTip = (clientY: number, cluster: number): void => {
    const rail = railRef.current;
    if (rail === null) {
      return;
    }
    const rect = rail.getBoundingClientRect();
    const top = Math.min(Math.max(4, clientY - rect.top - TIP_HEIGHT / 2), Math.max(4, rect.height - TIP_HEIGHT - 4));
    setTip({ cluster, top });
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const cluster = clusterAt(event.target);
    if (cluster >= 0) {
      // 点在标记上：跳该段，别顺手把滚动位置擦洗掉。
      // 不依赖随后的 click —— 下面的 `preventDefault()` 在部分平台会抑制兼容 mouse 事件
      const target = clusters[cluster];
      if (target !== undefined) {
        jumpToRun(target.firstRun);
      }
      event.preventDefault();
      return;
    }
    draggingRef.current = true;
    setDragging(true);
    scrollToRatio(event.clientY);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 合成事件（单测）没有真实指针，捕获会抛；「点哪儿到哪儿」不受影响
    }
    event.preventDefault();
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (draggingRef.current) {
      scrollToRatio(event.clientY);
      return;
    }
    const cluster = clusterAt(event.target);
    if (cluster < 0) {
      setTip(null);
      return;
    }
    showTip(event.clientY, cluster);
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) {
      return;
    }
    draggingRef.current = false;
    setDragging(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // 同上：没有捕获过就没有可释放的
    }
  };

  const onClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    const cluster = clusterAt(event.target);
    if (cluster >= 0) {
      const target = clusters[cluster];
      if (target !== undefined) {
        jumpToRun(target.firstRun);
      }
      setTip(null);
      return;
    }
    // 轨道空白处：按比例跳（`pointerdown` 已经做过一次，这里是键盘/程序化 click 的兜底）
    scrollToRatio(event.clientY);
    setTip(null);
  };

  const tipData = useMemo(() => {
    if (tip === null) {
      return null;
    }
    const cluster = clusters[tip.cluster];
    if (cluster === undefined) {
      return null;
    }
    const text = describeCluster(cluster, runs, rows, runs.length);
    if (text === null) {
      return null;
    }
    return { ...text, top: tip.top };
  }, [tip, clusters, runs, rows]);

  return (
    <div
      ref={railRef}
      className={`dm${dense ? ' is-dense' : ''}${dragging ? ' is-drag' : ''}`}
      aria-hidden="true"
      /*
       * v0.3.14：拖滑块是轨道**自己**的手势，不能被窗口拖动抢走。
       * 对比窗口的根节点挂了「空白处拖窗口」，而轨道本身没有直接文本；
       * 少了这个标记，`pointerdown` 落在这里会同时 startDragging，擦洗就废了。
       */
      data-no-drag=""
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onPointerLeave={() => {
        setTip(null);
      }}
      onClick={onClick}
    >
      <div className="dm-band" ref={bandRef} />
      <div className="dm-marks" ref={marksRef}>
        {clusters.map((cluster, index) => (
          <div
            key={`${cluster.firstRun}-${index}`}
            className={`dm-mark is-${cluster.kind}`}
            data-cluster={index}
            data-run={cluster.firstRun}
            style={{ top: cluster.top, height: cluster.height }}
          />
        ))}
      </div>
      <div className="dm-thumb" ref={thumbRef} />
      {tipData === null ? null : (
        <div className="dm-tip is-on" style={{ top: tipData.top, right: TIP_GAP }}>
          <div>{tipData.title}</div>
          <div className="tn">
            {tipData.stats}
            <span className="tp">{tipData.lines}</span>
          </div>
          <div className="tp">点击跳到这一处</div>
        </div>
      )}
    </div>
  );
}

export default DiffRail;
