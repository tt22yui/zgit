/**
 * 冷启动启动层（v0.3.4）。
 *
 * 它替换掉原来两张「转圈 + 标题 + 说明」的卡片（`ProbingScreen` / `LoadingScreen`）：
 * 同一棵树里只换文案，所以「检测 Git → 打开仓库」之间不跳高度、不闪第二张脸。
 *
 * 三条硬约束来自仓库本身，不是审美：
 * 1. **只占标题栏以下**：窗口是 `decorations:false`，A 区那三个自绘键是唯一的关闭入口。
 *    启动层盖满整窗，等于这一秒里关不掉应用 —— 和守卫页必须带标题栏是同一条规矩。
 * 2. **首帧就是它**：窗口 `visible:false` 等 React 首帧才 show，所以描线动画的起点
 *    不会先闪一层白底。
 * 3. **不加渐变**：应用图标是蓝→紫，但标题栏那块牌子在 2026-11-06 就刻意改成了单一锚色。
 *    启动层是唯一能把品牌放大的地方，也只放大几何（三节点），不把渐变搬回来。
 */
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';

/**
 * 这棵树的四种状态：探测 git / 读仓库（冷启动），克隆 / 初始化（新增项目的等待层）。
 *
 * 后两种不是新动画：`App` 只在 `onboard` 上换阶段，字形、品牌、走带全复用 ——
 * 三个入口看到的是同一个仪式，只换说法。
 */
export type SplashStage = 'probing' | 'loading' | 'cloning' | 'initializing';

/** `in` = 盖着；`out` = 界面已就绪、正在淡出（这一帧 UI 已经在下面画好了）。 */
export type SplashPhase = 'hidden' | 'in' | 'out';

/**
 * 等待层要显示的实时进度（`git:progress` 里 `kind === 'clone'` 的那条）。
 *
 * 只取渲染需要的四个字段。克隆与 pull / push 共用同一份事件，但等待层不关心
 * 归属仓库（`path`）—— 克隆时它还是父目录，标签都还没建出来。
 */
export interface SplashProgress {
  /** 阶段中文名，如「接收对象」 */
  phase: string;
  /** 当前**阶段内**百分比 0~100 */
  percent: number;
  /** `450/1000` 这类计数，可能为空串 */
  detail: string;
  /** 映射到整件事的百分比（进度条宽度用它） */
  overall: number;
}

/** `450/1000` → 「450 / 共 1,000 个对象」；不是计数形状返回 null。 */
function cloneCountLine(progress: SplashProgress): string | null {
  const match = /^(\d+)\s*\/\s*(\d+)$/.exec(progress.detail);
  if (match === null) {
    return null;
  }
  const done = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isFinite(done) || !Number.isFinite(total) || total === 0) {
    return null;
  }
  /*
   * 单位跟着阶段走，不硬凑成「文件数」：
   * - 「接收对象」的分母是对象数（blob / tree / commit 混在一起）；
   * - 「检出文件」的分母才是真正的文件数。
   * 分母是多少就说多少，不把对象数伪装成文件数。
   */
  const unit = progress.phase === '检出文件' ? '个文件' : '个对象';
  return `${done.toLocaleString()} / 共 ${total.toLocaleString()} ${unit}`;
}

/**
 * 最短驻留：界面就绪得太快时也至少让字标画完。
 * 低于 560 会在「字标刚浮起来一半」时被换掉，比多等 200ms 更像卡了一下。
 */
const MIN_DWELL_MS = 560;

/** 交接淡出时长。**与 `styles.css` 里 `.splash-layer` 的 transition 同值**，改一处必须改另一处。 */
const EXIT_MS = 160;

/**
 * 启动层开关（含最短驻留与淡出）。
 *
 * 为什么不是「不 booting 就卸载」：那样是硬切 —— 界面「啪」地出现，而启动层描的线停在半路。
 * 这里保留一层 `out` 相：UI 已经在下面挂好，启动层 160ms 淡出，视觉上是「揭开」而不是「换页」。
 *
 * `active` 由调用方按「还在探测 / 还在读仓库」算出来，本 hook 不碰 store。
 *
 * `hold`：要不要等满最短驻留。**只有冷启动要** —— 启动时多等 200ms 换一个完整的品牌帧是划算的；
 * 切到未加载标签时再等就成了拖慢，那种情况下直接走 160ms 淡出。
 */
export function useSplashGate(active: boolean, hold = true): SplashPhase {
  const [phase, setPhase] = useState<SplashPhase>(active ? 'in' : 'hidden');
  /** 本次 `in` 的起始时刻（`Date.now()`，不是 performance.now：要和 setTimeout 同一时钟）。 */
  const since = useRef<number>(active ? Date.now() : 0);

  useEffect(() => {
    if (active) {
      // 回到「进行中」（例如启动失败后重启探测）：重新计时，别拿上一次的残留时间
      if (phase === 'hidden') {
        since.current = Date.now();
        setPhase('in');
      }
      return;
    }
    if (phase !== 'in') {
      return;
    }
    const dwell = hold ? MIN_DWELL_MS : 0;
    const left = Math.max(0, dwell - (Date.now() - since.current));
    const timer = window.setTimeout(() => setPhase('out'), left);
    return () => {
      window.clearTimeout(timer);
    };
  }, [active, phase, hold]);

  useEffect(() => {
    if (phase !== 'out') {
      return;
    }
    const timer = window.setTimeout(() => setPhase('hidden'), EXIT_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [phase]);

  return phase;
}

/**
 * 512 网格的三节点字形：**与应用图标同一套几何**（`prototype/app-icon.svg`），
 * 去掉圆角底板与渐变。描线动画靠 `pathLength={1}` 归一化 —— 不手算路径长度，
 * 换路径时不用跟着改 dasharray。
 *
 * 2026-11-28（方案 A）：节点统一实心；主干用 `lane-0` 蓝、分支用 `lane-1` 绿，
 * 与应用内泳道同色。启动层画在 `--bg` 上，两色都够亮，不再退回单色。
 */
function SplashGlyph(): ReactElement {
  return (
    <svg className="splash-glyph" viewBox="0 0 512 512" fill="none" aria-hidden="true">
      {/* 连线先画，节点压在上面（与 Icons.tsx 的 IconMark 同层次） */}
      <path
        className="sp-lane"
        pathLength={1}
        d="M178 160V352"
        stroke="var(--lane-0)"
        strokeWidth="26"
        strokeLinecap="round"
      />
      <path
        className="sp-branch"
        pathLength={1}
        d="M178 160H270Q330 160 330 220V248"
        stroke="var(--lane-1)"
        strokeWidth="26"
        strokeLinecap="round"
      />
      {/* 三个节点统一实心：左侧两颗跟主干同蓝，右侧一颗跟分支同绿 */}
      <circle className="sp-n1" cx="178" cy="160" r="46" fill="var(--lane-0)" />
      <circle className="sp-n2" cx="178" cy="352" r="46" fill="var(--lane-0)" />
      <circle className="sp-n3" cx="330" cy="248" r="46" fill="var(--lane-1)" />
    </svg>
  );
}

/**
 * 启动层本体。
 *
 * 文案只认四件事：在探测、在克隆、在初始化、在读哪个仓库。
 *
 * **克隆是唯一有真实进度的**（v1.2.3）：后端把 `Receiving objects: 45% (450/1000)`
 * 这类行解析后逐条 emit，这里换成确定态进度条 + 「阶段 45% · 450 / 共 1000 个对象」。
 * 其余三种（探测 / 打开 / 初始化）仍是单次 IPC，拿不到 tick，走带保持不确定态 ——
 * 编一个百分比只会骗人。
 */
export function SplashScreen({
  stage,
  repoName,
  leaving,
  progress = null,
}: {
  stage: SplashStage;
  /** 正在读的仓库名；未知时传 null（探测阶段、或标签还没恢复出来）。克隆时传的是地址。 */
  repoName: string | null;
  /** true = 正在淡出（此时 UI 已经在下面挂好了） */
  leaving: boolean;
  /**
   * 克隆的实时进度（`kind === 'clone'`）。只在 `stage === 'cloning'` 且有真实
   * tick 时换成确定态；为 null 时回到不确定态走带（「点了有反应」而不是「编一个数」）。
   */
  progress?: SplashProgress | null;
}): ReactElement {
  /** 只有克隆阶段才画真实进度：其它阶段即使拿到残留 tick 也不认。 */
  const live = stage === 'cloning' ? progress : null;
  const countLine = live === null ? null : cloneCountLine(live);
  /** 0% 时也留一小截：和「还在等」区分开，又不至于让人以为快完了。 */
  const barWidth = live === null ? 0 : Math.max(2, Math.min(100, live.overall));
  // 状态行：四段文案长度接近，`min-height` 保证它们互相切换时不跳高度
  const status =
    stage === 'probing'
      ? '正在检测 Git…'
      : stage === 'cloning'
        ? '正在克隆仓库…'
        : stage === 'initializing'
          ? '正在初始化仓库…'
          : '正在打开仓库…';

  /*
   * 说明行。克隆 / 初始化把「叫什么」放在前半句：它们的信息量主要在对象上，
   * 而「正在做什么」已经由状态行说过了。两种操作都各有不具名时的通用句 ——
   * 宁可少一个名字，也不要留一条空行（`min-height` 会留出一块空白，像坏了一半）。
   */
  let detail: ReactNode;
  if (stage === 'probing') {
    detail = '检查本机 git.exe 是否可用';
  } else if (stage === 'cloning') {
    detail =
      repoName === null || repoName === '' ? (
        '从远端取回对象与文件'
      ) : (
        <>
          从 <b>{repoName}</b> 取回对象与文件
        </>
      );
  } else if (stage === 'initializing') {
    detail =
      repoName === null || repoName === '' ? (
        '创建 .git 与初始配置'
      ) : (
        <>
          在 <b>{repoName}</b> 中创建 .git 与初始配置
        </>
      );
  } else {
    detail =
      repoName === null || repoName === '' ? (
        '读取分支、历史与工作区状态'
      ) : (
        <>
          读取 <b>{repoName}</b> 的分支、历史与工作区状态
        </>
      );
  }

  return (
    <div
      className={leaving ? 'splash-layer is-out' : 'splash-layer'}
      role="status"
      aria-live="polite"
      aria-busy={!leaving}
    >
      <div className="splash">
        <div className="splash-mark">
          <SplashGlyph />
        </div>
        <div className="splash-id">
          <span className="splash-name">泽吉</span>
          <span className="splash-ver">v{__APP_VERSION__}</span>
        </div>
        <p className="splash-status">{status}</p>
        <p className="splash-detail">{detail}</p>
        {/* 进度条：`aria-live="off"` 是因为 tick 几十毫秒一条，
            不让读屏软件把每个百分比都念一遍（状态行本身仍是 polite） */}
        {live === null ? (
          <div className="splash-track" aria-hidden="true">
            <i />
          </div>
        ) : (
          <div
            className="splash-bar"
            role="progressbar"
            aria-label="克隆进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(live.overall)}
            aria-live="off"
          >
            <i style={{ width: `${barWidth}%` }} />
          </div>
        )}
        {/*
         * 克隆阶段**始终占住这一行**（没 tick 时是空的）。
         * 第一条 tick 到达时才挂上来会把整块内容顶高 27px —— 居中的等待层会当场
         * 往上跳一下，比少一行说明更像出了故障。
         */}
        {stage === 'cloning' ? (
          <p className="splash-progline" aria-live="off">
            {live === null ? null : (
              <>
                <span className="splash-phase">{live.phase}</span>
                <span className="splash-pct">{live.percent}%</span>
                {countLine === null ? null : <span className="splash-count">{countLine}</span>}
              </>
            )}
          </p>
        ) : null}
      </div>
    </div>
  );
}
