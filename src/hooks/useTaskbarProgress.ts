import { useEffect } from 'react';

import { sameRepo } from '../lib/paths';
import { setTaskbarProgress, type TaskbarProgress } from '../lib/window';
import { useAppStore } from '../store';

/** 把 `overall` 夹进 0~100（后端算出来的整数也照样夹一次，防脏数据把进度条顶到天上）。 */
function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(100, Math.max(0, value));
}

/**
 * 把当前任务的进度写到**任务栏（Windows）/ Dock（macOS）**上。
 *
 * ## 为什么只跟「唯一那一个」任务
 *
 * 任务栏只有一条进度条，而 `busy` 是**全局单例**（同一时刻只跑一个写操作，见 `store.ts`
 * 的 `BusyState` 注释），所以这里不需要排队：拿到 `busy` 就知道该画什么，
 * 拿不到就收起 —— 不存在「两条进度抢一条槽位」的问题。
 *
 * ## 为什么还要看 `onboard`
 *
 * 「打开 / 初始化 / 克隆仓库」不走 `busy`（打开没有写锁，初始化与克隆的标签还没建出来，
 * 克隆的 `busy.path` 是空串）。但它们确实是用户在等的事，任务栏上同样该有「在动」的反馈 ——
 * 否则窗口最小化之后，用户完全不知道刚才点的那一下有没有生效。它们没有 tick，
 * 一律报 `indeterminate`，交给下面那 350ms 的延迟门槛挡掉「快开闪一下」。
 *
 * ## 为什么要求「那个仓库还开着标签」
 *
 * `busy` 的生命周期比标签长：用户可以在推送途中把标签关掉（关标签不看 `busy`），
 * 那时 `busy` 要等 git 跑完才会清空。若不在这一步拦一下，**关掉标签之后任务栏上还挂着
 * 一条永远走不完的进度**，用户会以为应用卡住了。所以判据是
 * 「`busy.path` 还在 `openTabs` 里」——不在了就当没有这事。
 *
 * ## 两种状态
 *
 * - 有对应仓库的 tick（`progress.path` 与 `busy.path` 同仓库、且 `kind` 一致）→ `normal` + `overall`；
 * - 只有 `busy`（或只有 `onboard`）、还没有 tick → `indeterminate`：
 *   任务已经开始了（按钮上已经写「推送中」/ 等待层已经盖着），只是暂时没有可算的百分比。
 *
 * `progress.kind` 要一起比：`setProgress` 只在下一条写操作开始时才清空，
 * 而 `fetch` 之类也会发进度事件 —— 只用 path 比会把「拉取的进度」画到「提交」上。
 */
export function useTaskbarProgress(): void {
  const busy = useAppStore((state) => state.busy);
  const progress = useAppStore((state) => state.progress);
  const openTabs = useAppStore((state) => state.openTabs);
  const onboard = useAppStore((state) => state.onboard);

  useEffect(() => {
    const next = taskbarStateOf(busy, progress, openTabs, onboard);
    /*
     * 不确定态**延迟 350ms** 再画。
     *
     * 提交 / 暂存 / 忽略这类动作 `busy` 只挂几十毫秒（真正常驻的是它们的动画，不是 git），
     * 直接画会在任务栏上闪一下 —— 比什么都不画更像 bug。真实进度（`normal`）不延迟：
     * 第一帧 tick 到达时已经证明这是一次值得看进度的操作。
     *
     * 清理函数同时负责「还没到 350ms 就结束了」：计时器被取消，任务栏不会补画那一下。
     */
    if (next !== null && next.status === 'indeterminate') {
      const timer = window.setTimeout(() => {
        setTaskbarProgress(next);
      }, 350);
      return () => {
        window.clearTimeout(timer);
      };
    }
    setTaskbarProgress(next);
    return undefined;
  }, [busy, progress, openTabs, onboard]);

  /*
   * 卸载时收起：对比窗口 / 热重载 / 整棵树重挂都会走到这里。
   * 不收起的话，窗口没了那条进度会留在任务栏上直到进程退出。
   */
  useEffect(() => {
    return () => {
      setTaskbarProgress(null);
    };
  }, []);
}

/**
 * 纯计算：给定的 store 片段 → 任务栏进度状态（`null` = 收起）。
 *
 * 抽成导出函数是为了能单测（`useTaskbarProgress` 的 effect 只是把它接到 IPC 上）。
 */
export function taskbarStateOf(
  busy: { kind: string; path: string } | null,
  progress: { kind: string; path: string; overall: number } | null,
  openTabs: readonly string[],
  onboard: { kind: string } | null = null,
): TaskbarProgress | null {
  /*
   * 1. 写操作，且它所属的标签还开着 → 有 tick 画 tick，没有就画「在动」。
   *    标签被关掉（`busy.path` 不在 `openTabs` 里）不能进这一支，见上面的注释。
   */
  if (busy !== null && openTabs.some((tab) => sameRepo(tab, busy.path))) {
    if (progress !== null && sameRepo(progress.path, busy.path) && progress.kind === busy.kind) {
      return { status: 'normal', progress: clampPercent(progress.overall) };
    }
    return { status: 'indeterminate' };
  }
  /*
   * 2. 新增项目（打开 / 初始化 / 克隆）：标签还没建出来，`busy` 也可能没有（打开）
   *    或不属于任何标签（克隆的 `path` 是空串）。`onboard` 在，就说明用户正在等这件事。
   */
  if (onboard !== null) {
    return { status: 'indeterminate' };
  }
  return null;
}
