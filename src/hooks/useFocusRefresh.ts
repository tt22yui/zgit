/**
 * 窗口焦点刷新（架构 §A6-4）。
 *
 * 规则：窗口重新激活、**当前仓库**不忙、距上次刷新 > 800ms 时，
 * 300ms trailing debounce 后执行一次 `refreshActiveTab()`（v0.3 起只刷**当前激活标签**，
 * 不刷全部标签），并**顺带 `refreshOpState()` 探一次中间态** —— 理由见 `arm()` 里那段
 * 「工作区干净也可能停在 `MERGE_HEAD` 上」的注释；连续 focus/blur（例如点 diff 窗口再回来）
 * 只会触发一次。
 * diff 子窗口在 `main.tsx` 里是另一个入口，不会挂载本 hook。
 *
 * 两处 v0.2.8 修正：
 * 1. **busy 判定从全局改成「当前仓库」**：`busy` 是跨仓库的单值，原来 A 仓库在 fetch
 *    时切到 B 仓库再切回窗口，B 的刷新会被直接丢掉。改成 `isBusyFor(busy, activeTab)`
 *    后只拦自己这个仓库（UI 里十几个组件早就是这个口径，这里是漏改）。
 * 2. **节流窗口内的信号不再丢弃**：原来 `< 800ms` 直接 return，快速 alt-tab 往返
 *    （看一眼别的窗口就回来）这一次信号就永久蒸发了，界面停在旧快照。现在记一次
 *    待补刷新，节流窗口结束后合并执行一次。
 * 3. **`busy` 时也不再丢弃**：长 fetch / push 期间切回来很常见，原来这次信号直接
 *    消失、`busy` 结束后也不补（只能再切一次窗口）。现在记 `waitingIdle`，
 *    订阅 store，等当前仓库闲下来立刻补跑（仍走 300ms 防抖 / 800ms 节流）。
 *
 * 为什么是**双通道**（v0.7 缺陷修复）：
 * 之前只监听 DOM 的 `window.onfocus`。但用户从终端 / 脚本（外部进程执行 `git commit`）
 * 切回主窗口时，WebView2 的 DOM 焦点事件并不可靠：事件可能根本不派发，或者派发时
 * `document.hasFocus()` 仍为 false —— 两种都会在 `document.hasFocus()` 这个守卫上
 * 被静默吞掉，界面就一直停在旧快照（提交历史、ahead 角标、状态栏哈希都不变），
 * 只有按 F5 才更新。应用**没有** `.git` 监听，外部提交只能靠"窗口重新激活"发现，
 * 所以这条链路一旦断掉，那条路径就完全失效。
 *
 * 现在的分工：
 * 1. **原生通道（主）**：`onWindowFocusChanged` 来自 Tauri 的 `WindowEvent::Focused`，
 *    由窗口系统直接投递，不经过 DOM 焦点状态 —— `focused === true` 即视为窗口激活，
 *    **不再**检查 `document.hasFocus()`；
 * 2. **DOM 通道（兜底）**：保留 `window.onfocus` + `document.hasFocus()` 守卫，
 *    服务浏览器预览（`npm run dev`）与 jsdom 单测等非 Tauri 环境。
 *
 * 两条通道共用同一份 debounce / 节流 / `busy` 判定（都在 `schedule()` 里），
 * 所以同一时刻只会刷一次；仍然只刷激活标签。
 */
import { useEffect } from 'react';

import { onWindowFocusChanged, type Unlisten } from '../lib/window';
import { isBusyFor, useAppStore } from '../store';

/** 两次自动刷新之间的最小间隔（防止抖动）。 */
const MIN_INTERVAL_MS = 800;
/** 尾随防抖时长。 */
const DEBOUNCE_MS = 300;
/** 静默跳过的日志前缀（`console.debug`，不污染 warn/error 通道）。 */
const SKIP_TAG = '[zgit] focus-refresh skip: ';

/** 触发来源：原生窗口事件，还是 DOM 兜底事件。 */
type FocusSource = 'native' | 'dom';

export function useFocusRefresh(): void {
  useEffect(() => {
    /** 待执行的那次刷新（尾随防抖）。 */
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** 被节流挡下、等窗口结束再补跑的那一次（多次信号合并成一个定时器）。 */
    let deferred: ReturnType<typeof setTimeout> | null = null;
    /** 上一次真正发起刷新的时间戳（节流用）。 */
    let lastRefreshAt = Date.now();
    /** 组件是否已卸载：Promise 兑现晚于卸载时据此直接退订，避免监听泄漏。 */
    let disposed = false;
    /** 原生监听的退订函数（订阅是 async 的，兑现后才有值）。 */
    let unlisten: Unlisten | null = null;
    /**
     * 有一次焦点信号因为 `busy` 被挡下了，等这个仓库闲下来要补跑。
     *
     * 为什么不能直接丢：`busy` 期间（长 fetch / push）用户从终端切回来是很常见的，
     * 原来这次信号直接蒸发、`busy` 结束后也不会补 —— 界面要等下一次切窗口或 F5。
     * 这里只记「有没有」，不记次数：合并成一次就够。
     */
    let waitingIdle = false;

    /**
     * 守卫 → 排尾随防抖。
     *
     * `busy` 只判**当前仓库**（`isBusyFor`）：别的仓库在 pull/push 不该拦住这里。
     * `repo === null`（还没打开仓库）没什么可刷的，静默返回；但 busy 不同 ——
     * 信号先记账（`waitingIdle`），由下面的 store 订阅在 busy 结束时补跑。
     */
    const arm = (): void => {
      const state = useAppStore.getState();
      if (state.repo === null) {
        console.debug(`${SKIP_TAG}no-repo`);
        return;
      }
      if (isBusyFor(state.busy, state.activeTab)) {
        waitingIdle = true;
        console.debug(`${SKIP_TAG}busy`);
        return;
      }
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        if (disposed) {
          return;
        }
        // 防抖窗口内状态可能又变了（例如用户点了推送），真正执行前复查一次
        const now = useAppStore.getState();
        if (now.repo === null) {
          console.debug(`${SKIP_TAG}no-repo`);
          return;
        }
        if (isBusyFor(now.busy, now.activeTab)) {
          // 刚刚被写操作抢走了：同样记账，等它结束再补
          waitingIdle = true;
          console.debug(`${SKIP_TAG}busy`);
          return;
        }
        lastRefreshAt = Date.now();
        void now.refreshActiveTab();
        /*
         * 刷完读数再探一次中间态 —— 语义正好是「我从终端回来了」。
         *
         * 为什么必须在这里补：`applyRepo` 的探测已经条件化成「工作区脏 / 已知停在
         * 中间态」，而存在一种**工作区干净却仍在中间态**的现场 —— 合并冲突后
         * `git checkout --ours -- a.txt && git add a.txt`：`status --porcelain` 为空，
         * `.git/MERGE_HEAD` 还在。这次合并若不是在应用里发起的（`opState` 仍为 idle），
         * 那两个条件一个都不成立，界面永远不会提示「完成合并」。
         *
         * 这不是新行为：条件化之前 `applyRepo` 是无条件探的，顺手覆盖了它；现在由这条
         * 更准的入口接手（它就是「外部世界可能刚动过仓库」的那个信号）。
         *
         * 只加在「真的刷新了一次」这一支（`arm()` 里过完守卫、防抖到期那段），
         * 不在每次 focus 都无脑探 —— 否则刚省下的开销原封不动还回去。
         */
        void now.refreshOpState();
      }, DEBOUNCE_MS);
    };

    /**
     * 一次"可能是激活"的信号：做守卫 → 节流 → 排防抖。
     *
     * 两个通道的唯一入口，因此 debounce / 节流 / busy 判定天然共享。
     *
     * @param source `'native'` 表示来自原生窗口事件（不做 DOM 焦点判定）；
     *   `'dom'` 表示来自 `window.onfocus` 兜底（保留 `document.hasFocus()` 守卫）。
     */
    const schedule = (source: FocusSource): void => {
      // 只有 DOM 兜底通道才依赖 DOM 焦点状态（这正是本次修复的核心差异）
      if (source === 'dom' && !document.hasFocus()) {
        console.debug(`${SKIP_TAG}document-unfocused`);
        return;
      }
      const wait = MIN_INTERVAL_MS - (Date.now() - lastRefreshAt);
      if (wait > 0) {
        // 节流窗口内：**不丢弃**，窗口结束后补跑一次。
        // 只留一个定时器 —— 窗口内的多次信号（原生 + DOM、连点任务栏）合并成一次。
        if (deferred === null) {
          deferred = setTimeout(() => {
            deferred = null;
            if (disposed) {
              return;
            }
            arm();
          }, wait);
        }
        return;
      }
      arm();
    };

    /** DOM 兜底通道：浏览器预览 / 非 Tauri 环境。 */
    const onDomFocus = (): void => {
      schedule('dom');
    };
    window.addEventListener('focus', onDomFocus);

    /** 原生通道（主）：Tauri `WindowEvent::Focused`，focused=false（失焦）时无需刷新。 */
    void onWindowFocusChanged((focused: boolean) => {
      if (!focused) {
        return;
      }
      schedule('native');
    })
      .then((off: Unlisten) => {
        if (disposed) {
          // 订阅兑现前组件已卸载（StrictMode）→ 立刻退订，否则监听会一直挂着
          off();
          return;
        }
        unlisten = off;
      })
      .catch((error: unknown) => {
        // `onWindowFocusChanged` 内部已 try/catch，这里只是兜底：不让订阅失败变成 unhandled rejection
        console.warn('[zgit] focus-refresh 订阅原生焦点失败', error);
      });

    /*
     * busy 结束的补跑：`arm` 里被挡下的那次信号不能就这么丢了。
     *
     * 订阅整个 store 而不是只监听 `busy`：`busy` 是 `null` 时也会因为 status / log
     * 落地而触发，多几次空转无所谓（`waitingIdle` 为假时第一行就返回）；
     * 换成 `subscribeWithSelector` 要给 store 加中间件，为一个 hook 不值。
     */
    const unsubscribeBusy = useAppStore.subscribe((state) => {
      if (!waitingIdle) {
        return;
      }
      if (state.repo === null) {
        // 仓库在等待期间被关掉了：这次信号已经没有意义，别带到下一个仓库上
        waitingIdle = false;
        return;
      }
      if (isBusyFor(state.busy, state.activeTab)) {
        return;
      }
      waitingIdle = false;
      arm();
    });

    return () => {
      disposed = true;
      unsubscribeBusy();
      waitingIdle = false;
      window.removeEventListener('focus', onDomFocus);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (deferred !== null) {
        clearTimeout(deferred);
        deferred = null;
      }
      if (unlisten !== null) {
        unlisten();
        unlisten = null;
      }
    };
  }, []);
}
