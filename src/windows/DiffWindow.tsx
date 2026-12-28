/**
 * 对比窗口（改动后：**只有一个窗口，多个文件用标签页**）。
 *
 * 路由：`index.html?win=diff`（由 Rust 侧 `diff_window::open` 创建，**不再带 label**）。
 * 数据：首帧 `get_diff_tabs()` 拉全部标签，**不走主窗口的 store**——
 * 这样即使主窗口关闭 / 刷新，对比窗口仍能独立展示，也不会有一份过期数据被两边共享。
 *
 * 增量：主窗口再次点文件时，Rust 侧把新 payload 注册成新标签（`tab-N`），
 * 然后 `emit_to("diff", "diff:open", { tabId })`；这里收到事件就重拉标签列表并切到该标签。
 *
 * 结构：
 * ```text
 * .diff-win
 *   .diff-win-bar   38px 拖拽区，一行三段：
 *     .diff-tabs          标签条（flex: 1 1 auto，横向滚动；active 底边 2px var(--accent)）
 *     .diff-tools         差异导航（图标按钮，贴右）
 *     WindowControls      自绘三键（mac 上不渲染）
 *   .diff-win-main  1fr  <DiffColumns/>
 * ```
 *
 * v0.4.4（界面对齐）：
 * - 标题栏左侧那个「当前文件名」删掉：标签条就在同一行，激活标签已经写明是哪个文件，
 *   再放一个同名标题是重复信息，而且它会把标签条往右挤；
 * - 标签条右侧的 `contextLabel`（`a45e1ff · 未暂存 1 加入了…`）删掉：它是 git 的提交摘要，
 *   混在窗口控件旁边既读不懂也不属于这个窗口的操作范围；
 * - 标签条下面那一行 34px 的工具条并进标题栏右段，四颗文字按钮全换成 24×24 图标按钮 ——
 *   省一整行高度给 diff 正文，且「上一处 / 下一处 / 整份 / 忽略空白」都是高频小动作，
 *   图标比整词更快认。
 *
 * 失败态：
 * - `PATH_MISSING` →「比对已过期，请回主窗口重新打开」；
 * - 其它 → 错误标题 + 可展开的原始 stderr。
 *
 * `Esc` 关闭整个窗口（`getCurrentWindow().close()`）；点标签上的 × 只关那个标签，
 * 关掉最后一个标签时由 Rust 侧连带关窗（`close_diff_tab` 返回 `true`）。
 *
 * v0.3.2：
 * - 标签条下列了一行工具条（34px）：上一个 / 下一个差异 + 计数 + 忽略空白。
 *   跳转只改「当前差异段」状态与 `.sbs` 的 `scrollTop`，不重建 DOM；
 * - 「忽略空白」不是前端藏行：调 `set_diff_ws` 让 Rust 用 `git diff -w` 重算，
 *   回来的是新 payload（hunk 头行号与改动段数都会变）；
 * - 窗口首帧从**左边缘**擦开入场（`is-enter`），并在首帧后立刻 `revealWindow(0)` ——
 *   以前这里靠 `main.tsx` 的 400ms 兜底才显示，那 400ms 就是「点了没反应」的来源。
 *
 * v0.3.10：
 * - 工具条多一颗「全文件」（**默认开**）：`git diff` 默认只给改动块 ±3 行上下文，
 *   文件中间没改的部分不在数据里，看起来就像「没显示全」。开 = `-U999999` 铺开整份文件；
 * - **导航单元换成「连续改动段」**（`DiffColumns` 侧的 `groupRuns`）：`-U999999` 会把
 *   整份文件合成一个 hunk，若仍按 hunk 数算，计数永远是 `1 / 1`、两颗按钮永远 disabled ——
 *   「全文件」与「能逐处跳转」就互斥了。现在 1 个 hunk 里有 3 段改动 → `1 / 3`~`3 / 3`。
 *   hunk 模式（`fullContext=false`）用的是同一套口径，一个 hunk 里被上下文隔开的改动
 *   会各自成段，计数比 v0.3.2 更细（这是刻意的，不是回归）；
 * - 大文件的整份 diff 会越过后端行数上限，Rust 侧自动退回 hunk 视图（回读的
 *   `fullContext` 为 false，按钮随之显示为关），不会退化成「已省略展示」；
 * - 切「忽略空白」与切「全文件」共用 `applyRecalculated`，两条路径的处理完全一致。
 *
 * v0.3.17（计划第 13 条）：
 * - 打开一个标签后**视口自动落到第 1 段改动**。之前只做了一半：换标签时游标已经重置成 0，
 *   但视口仍停在文件开头 —— 改动在第 800 行时，看到的是开头一段上下文，得自己往下找；
 * - 每个标签只跳一次、首段已在可视区内就不动、重算不重跳（细节见下方那条 layout effect）。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type WheelEvent as ReactWheelEvent,
} from 'react';

import { listen } from '@tauri-apps/api/event';

import { DiffColumns } from '../components/DiffColumns';
import { IconClose } from '../components/Icons';
import { WindowControls } from '../components/WindowControls';
import { useDragRegion } from '../hooks/useDragRegion';
import { useWindowDrag } from '../hooks/useWindowDrag';
import { useWindowMaxAttr } from '../hooks/useWindowMaxAttr';
import { AppError, errorDetail, errorInfoOf, errorText } from '../lib/err';
import { logger } from '../lib/logger';
import { wheelToScrollX } from '../lib/hscroll';
import * as ipc from '../lib/ipc';
import { applyPrefsToDom, subscribeCrossWindowPrefs } from '../lib/prefs';
import { selectAllTextNatively } from '../lib/selectAllText';
import { closeWindow, revealWindow, setWindowTitle } from '../lib/window';
import type { DiffPayload } from '../lib/types';
import { tip } from '../components/Tooltip';

/** 后端 `diff:open` 事件载荷（Rust 侧 `DiffOpenEvent`）。 */
interface DiffOpenEvent {
  tabId: string;
}

/** 页面级落点（标签列表拿到之前 / 之后）。 */
type Phase = 'loading' | 'ready' | 'expired' | 'error';

/** 取路径的文件名（`a/b/c.txt` → `c.txt`，兼容 `\`）。 */
export function baseName(path: string): string {
  const segments = path.split(/[\\/]/);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const segment = segments[i];
    if (segment !== undefined && segment !== '') {
      return segment;
    }
  }
  return path;
}

/**
 * 按 `tabId` 去重。
 *
 * Rust 注册表本身保证唯一，这里是**前端兜底**：`diff:open` 事件乱序 / 重投、
 * 或首帧与事件两次请求返回同一批标签时，都不会在标签条上堆出重复项。
 */
export function dedupeTabs(tabs: DiffPayload[]): DiffPayload[] {
  const seen = new Set<string>();
  const result: DiffPayload[] = [];
  for (const tab of tabs) {
    if (seen.has(tab.tabId)) {
      continue;
    }
    seen.add(tab.tabId);
    result.push(tab);
  }
  return result;
}

/** 工具条上的「上一个 / 下一个」小箭头（12px 描边，只在这一处用，不值得进 `Icons.tsx`）。 */
function IconStep({ dir }: { dir: 'up' | 'down' }): ReactElement {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path
        d={dir === 'up' ? 'M3 7.2 6 4.2l3 3' : 'M3 4.8 6 7.8l3-3'}
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 「全文件」图标：文档轮廓（圆角矩形）+ 3 条内横线。
 *
 * 为什么是这个字形：这个开关做的是「把整份文件铺开」，不是「放大 / 展开」——
 * 放大会被读成缩放（和状态栏的字体缩放撞语义），双箭头会被读成「展开全部」；
 * 一张写满字的纸是唯一能直接读成「整份」的形状。
 * 3 条线不多不少：2 条像「等号」，4 条在 12px 上会糊成一块灰。
 */
function IconFile(): ReactElement {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <rect
        x="2.3"
        y="1.3"
        width="7.4"
        height="9.4"
        rx="1.4"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinejoin="round"
      />
      <path
        d="M4.3 4.3h3.4M4.3 6h3.4M4.3 7.7h3.4"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * 「忽略空白」图标：空格符轮廓 —— 两条竖腿 + 一条横梁，开口朝下。
 *
 * 为什么是这个字形：`-w` 抹掉的正是「看不见的字符」，所以取「把空白可见化之后」
 * 那个通用符号（␣ 的骨架），而不是在上面划一道斜线 —— 斜线在本仓库里已经固定表示
 * 「已删除 / 不可用」（`.dl.del`），叠上来会读成「空白被禁用了」。
 */
function IconSpace(): ReactElement {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path
        d="M3.1 8.6V3.5h5.8v5.1"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 加载骨架：只占位不闪烁，避免首帧白屏。 */
function Skeleton(): ReactElement {
  return (
    <div className="diff-win-main">
      <div className="sbs-head">
        <span className="sh">
          <b>旧版本</b>正在读取…
        </span>
        <span className="sh">
          <b>新版本</b>正在读取…
        </span>
      </div>
      <div className="sbs">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((index) => (
          <div key={index} className="sbs-row is-same" style={{ opacity: 0.35 }}>
            <span className="ln">{index + 1}</span>
            <span className="code is-blank" />
            <span className="ln">{index + 1}</span>
            <span className="code is-blank" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function DiffWindow(): ReactElement {
  const [tabs, setTabs] = useState<DiffPayload[]>([]);
  const [activeId, setActiveId] = useState<string>('');
  const [phase, setPhase] = useState<Phase>('loading');
  const [error, setError] = useState<AppError | null>(null);
  const [showDetail, setShowDetail] = useState(false);
  /* v0.3.2 工具条状态：当前差异段 / 段总数 / 忽略空白重算中（v0.3.10：单元＝连续改动段） */
  const [curRun, setCurRun] = useState(0);
  const [runCount, setRunCount] = useState(0);
  const [wsBusy, setWsBusy] = useState(false);
  /* v0.3.10：全文件开关的重算中状态（默认开启，见下方 `fullContext`） */
  const [fullBusy, setFullBusy] = useState(false);
  /* 首帧入场动画：窗口真显示出来之后才加类，否则动画在隐藏状态里就跑完了 */
  const [entering, setEntering] = useState(false);
  /** `.diff-win-main`：跳差异时要靠它拿到 `.sbs` 的滚动容器 */
  const mainRef = useRef<HTMLDivElement | null>(null);
  /**
   * v0.3.17：已经自动跳到过首段的标签（`tabId`）。用 ref 不用 state —— 记账本身不该触发渲染。
   * 只增不减：标签被关掉后 `tabId` 不再复用（Rust 侧 `tab-N` 自增），留着也不会误判。
   */
  const jumpedTabs = useRef<Set<string>>(new Set<string>());
  const dragRegion = useDragRegion();
  /**
   * v0.3.14：内容区「空白处」也能拖窗口（与主窗口 `.app` 是同一套判定）。
   *
   * 为什么不能只用标题栏那套 `data-tauri-drag-region`：裸属性是 **self-only**
   * （只认鼠标正点在带属性的那个元素上），挂到根节点等于「只有最外圈能拖」；
   * `="deep"` 又把整棵子树交给 Tauri —— 按钮点不动、代码也选不中。
   * 所以这里复用 `useWindowDrag`：它按落点自己判「算不算空白」，判通过才发 IPC。
   *
   * 与标题栏不会重复 `startDragging` —— hook 里的 `dragOwner()` 复刻了 Tauri
   * `drag.js` 的判定，两者刚好互补，一次按下只会有一次 startDragging。三种落点：
   * - 落在 `.diff-win-bar` **自己**身上：裸属性 self-only 命中 → 归 Tauri 管，
   *   `dragOwner()` 返回 `tauri`，hook 让路；
   * - 落在标题栏内**没有自己文本**的子元素上（`.diff-tabs` 标签条的空隙、`.diff-tools`
   *   这条工具条的间隙就是这种）：Tauri 的裸属性只认 self、不认子树 ——
   *   它判 false 且就此 `return`，所以反过来由 hook 接手（`hasOwnText` 为假 → 算空白）；
   * - 落在**有自己文本**的地方（如今只剩 `.dt-count` 计数胶囊）：Tauri 不接，
   *   hook 也被 `hasOwnText` 挡下 —— 两边都不拖。工具条里的四颗按钮则由
   *   `INTERACTIVE_SELECTOR` 的 `button` 挡住，所以不需要额外挂 `data-no-drag`。
   */
  const windowDrag = useWindowDrag();
  // 对比窗口也是无边框 + 透明窗口：最大化时同样要去掉 `.diff-win` 的圆角
  useWindowMaxAttr();

  // 事件回调里要读「当前」的标签与激活项，用 ref 兜住闭包里的旧值
  const tabsRef = useRef<DiffPayload[]>([]);
  const activeRef = useRef<string>('');

  /**
   * `refresh()` 的序号：**只认最后发起的那一次**。
   *
   * 起因是一个真实竞态（v0.4.12 修「点 × 没反应」时挖出来的）：
   * 首帧的 `refresh()` 与 `diff:open` 触发的 `refresh()` 可能同时在飞，**先发的后回**时
   * 会用旧的列表覆盖新的 —— 界面上明明显示着新标签，`tabsRef` 里却没有它。
   * 于是点这页的 × 命中 `findIndex < 0`，原来的实现直接 `return`：什么都不发生。
   * 序号守卫让「过期的那次」连 ref 都不写，视图与 ref 不再打架。
   */
  const refreshSeq = useRef(0);

  /** 重新拉取标签列表；`activate` 指定要切到的标签（不存在时退回第一个）。 */
  const refresh = useCallback(async (activate?: string): Promise<void> => {
    const seq = refreshSeq.current + 1;
    refreshSeq.current = seq;
    try {
      const list = dedupeTabs(await ipc.getDiffTabs());
      // 这次请求已经过期（期间又发起过更新的一次）→ 丢弃，别把旧列表盖回去
      if (seq !== refreshSeq.current) {
        return;
      }
      tabsRef.current = list;
      setTabs(list);
      setPhase('ready');
      setError(null);
      setActiveId((previous) => {
        const wanted = activate ?? previous;
        if (wanted !== '' && list.some((tab) => tab.tabId === wanted)) {
          activeRef.current = wanted;
          return wanted;
        }
        const fallback = list.length > 0 ? list[0]!.tabId : '';
        activeRef.current = fallback;
        return fallback;
      });
    } catch (e: unknown) {
      if (seq !== refreshSeq.current) {
        return;
      }
      const err = e instanceof AppError ? e : new AppError('GIT_FAILED', '读取比对数据失败', String(e));
      setError(err);
      setPhase(err.code === 'PATH_MISSING' ? 'expired' : 'error');
    }
  }, []);

  /* --------------------------- 首帧：拉全部标签 --------------------------- */
  useEffect(() => {
    // 重拉期间组件的 state 更新都发生在 `refresh` 内部，卸载后 React 会忽略，
    // 这里不需要额外的 alive 标记（StrictMode 双挂载只会多一次幂等请求）
    void refresh();
  }, [refresh]);

  /*
   * 首帧：显示窗口 + 入场动画（v0.3.2）。
   *
   * 顺序很重要：
   * 1. `revealWindow(0)` 立刻 show —— 以前这个窗口只靠 `main.tsx` 的 400ms 兜底，
   *    用户点了文件之后要盯着一个不存在的窗口等 0.4 秒，「感觉没点上」就是它造成的；
   * 2. 双 rAF（与 `revealWindow` 内部同一节奏）之后再加 `is-enter` 类：
   *    show() 是异步落到系统窗口上的，提前加类会让前几十毫秒的动画白播；
   * 3. 入场结束（`--dur-slow` 之后）摘掉类 —— `clip-path` 不能长期留在窗口根上，
   *    最大化 / 圆角切换时它会参与合成。
   */
  useEffect(() => {
    revealWindow(0);
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => {
        setEntering(true);
      });
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, []);

  useEffect(() => {
    if (!entering) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setEntering(false);
    }, 320);
    return () => {
      window.clearTimeout(timer);
    };
  }, [entering]);

  /* ------------------- 主题：跟随主窗口的偏好写入（v0.7） -------------------
   * 本窗口没有主题入口，`data-theme` 只在首帧由 `index.html` 的内联脚本置一次。
   * 主窗口切主题后，这里靠 `storage` 事件补上，否则已打开的这个窗口会一直停在旧配色。 */
  useEffect(
    () => subscribeCrossWindowPrefs((prefs, resolved) => applyPrefsToDom(prefs, resolved)),
    [],
  );

  /* ------------------ 增量：主窗口点新文件 → diff:open ------------------ */
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    // 非 Tauri 环境（浏览器预览）里 listen 会 reject：降级为「只在首帧拉一次」，不阻断渲染
    void (async () => {
      try {
        const off = await listen<DiffOpenEvent>('diff:open', (event) => {
          void refresh(event.payload.tabId);
        });
        if (disposed) {
          // StrictMode 下 effect 会先挂载→卸载→再挂载：兑现时已卸载就立刻退订
          off();
        } else {
          unlisten = off;
        }
      } catch (e: unknown) {
        if (!disposed) {
          console.warn('[zgit] 订阅 diff:open 失败（只在首帧拉取标签）', e);
        }
      }
    })();
    return () => {
      disposed = true;
      if (unlisten !== null) {
        unlisten();
      }
    };
  }, [refresh]);

  /* --------------- macOS：⌘A 走自建菜单事件，本窗口只补原生全选 ---------------
   * 对比窗口没有变更列表，也没有挂 `useShortcuts`；macOS 的 ⌘A 被菜单接走后
   * 若不补这一手，diff 正文里按 ⌘A 选文字会完全没反应。 */
  useEffect(() => ipc.onMenuSelectAll(selectAllTextNatively), []);

  /* ------------------------------ 派生状态 ------------------------------ */
  const active = useMemo<DiffPayload | null>(
    () => tabs.find((tab) => tab.tabId === activeId) ?? null,
    [tabs, activeId],
  );

  useEffect(() => {
    activeRef.current = activeId;
  }, [activeId]);

  /* 换标签 = 换一份 diff：游标回到第一段（与「重算后回到第一段」同一口径） */
  useEffect(() => {
    setCurRun(0);
  }, [activeId]);

  /** 当前段序号（段数变少时自动收口，不越界）。 */
  const cur = runCount === 0 ? 0 : Math.min(curRun, runCount - 1);
  const canPrev = runCount > 0 && cur > 0;
  const canNext = runCount > 0 && cur < runCount - 1;
  const ignoreWs = active?.ignoreWs === true;
  /** 全文件模式（v0.3.10）：以后端回读的 `fullContext` 为准，缺省按「开」理解 */
  const fullContext = active?.fullContext !== false;

  /**
   * 跳到第 `next` 段连续改动。
   *
   * 只动滚动位置与高亮，**不重建 DOM**：`.sbs-row` 是同一个节点，滚过去就行。
   * 滚动用 `scrollTop` 而不是 `scrollIntoView` —— 后者会把外层一起滚，
   * 表头（`.sbs-head`）就跟着跑掉了。
   *
   * 落点取 `[data-run="n"]`，它只挂在每段**第一行**（`DiffColumns` 的 `groupRuns`
   * 保证段内唯一），所以滚过去就是这一段的开头，不会停在段中间。
   */
  const gotoRun = useCallback(
    (next: number) => {
      if (runCount === 0) {
        return;
      }
      const target = Math.min(Math.max(0, next), runCount - 1);
      setCurRun(target);
      const root = mainRef.current;
      if (root === null) {
        return;
      }
      const scroller = root.querySelector<HTMLElement>('.sbs');
      const head = root.querySelector<HTMLElement>(`[data-run="${target}"]`);
      if (scroller === null || head === null) {
        return;
      }
      const offset = head.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      scroller.scrollTop = Math.max(0, scroller.scrollTop + offset - 24);
    },
    [runCount],
  );

  /**
   * v0.3.17（计划第 13 条）：打开一个标签后，视口自动落到第 1 段改动。
   *
   * 为什么还要这一步：换标签时游标已经被重置成 0（见上方 `[activeId]` 那条 effect），
   * 但**视口没动** —— 改动在第 800 行时，用户看到的是文件开头的一段上下文，
   * 「游标在首段、视口在顶部」就是这件事「只做了一半」的那一半。
   *
   * 四条约束（每条都对应一个真会踩的坑）：
   * 1. **每个 `activeId` 只跳一次**（`jumpedTabs`）：切走再切回不重跳；「忽略空白 / 全文件」
   *    重算（`applyRecalculated` 只重置游标、`activeId` 不变）也不重跳 —— 重算后行内容变了，
   *    但「我读到哪」不该被抢走。
   * 2. **首段已在可视区内就不动**：改动就在文件开头时，再去「对齐到段首」等于白抖一下。
   *    判据是「整行完整落在 `.sbs` 的 rect 里」，用 `getBoundingClientRect()` 而不是
   *    `scrollTop`（`.sbs` 不在窗口顶部，两者不是同一个坐标系）。
   * 3. **时序靠 `runCount` 当就绪信号**：`DiffColumns` 用 `useLayoutEffect` 上抛段数，
   *    子组件的 layout effect 先于父组件执行，所以进到这里时 `[data-run="0"]` 已经在 DOM 上 ——
   *    不用 rAF 轮询，也不会出现「先画在顶部再跳过去」那一次闪动。段数为 0（数据未到 /
   *    二进制 / 整份都是上下文行）时什么都不做。
   * 4. **落点算法复用 `gotoRun`**（顶部对齐、减 24px），不另写一套；`pickRun` 也不动 ——
   *    轨道点选只同步游标，由 `DiffRail` 自己居中。
   */
  useLayoutEffect(() => {
    if (activeId === '' || runCount === 0 || jumpedTabs.current.has(activeId)) {
      return;
    }
    const root = mainRef.current;
    const scroller = root?.querySelector<HTMLElement>('.sbs') ?? null;
    const head = root?.querySelector<HTMLElement>('[data-run="0"]') ?? null;
    if (scroller === null || head === null) {
      // 锚点还没上屏（极少见：段数已回传但行没渲染出来）—— 不记账，等下一次段数变化再试
      return;
    }
    const view = scroller.getBoundingClientRect();
    const target = head.getBoundingClientRect();
    jumpedTabs.current.add(activeId);
    const fullyVisible = target.top >= view.top && target.bottom <= view.bottom;
    if (!fullyVisible) {
      gotoRun(0);
    }
  }, [activeId, runCount, gotoRun]);

  /**
   * 轨道上点了一处（v0.3.14）＝只同步游标，**不滚动**。
   *
   * 滚动由 `DiffRail` 自己把那一处放到视口中间；这里若再走 `gotoRun`（顶部对齐、
   * 减 24px），等于把人刚点的位置又推上去，两套定位互相打架。夹一次范围是因为
   * 段数可能刚好在这一帧变少（切标签 / 忽略空白重算）。
   */
  const pickRun = useCallback(
    (index: number) => {
      if (runCount === 0) {
        return;
      }
      setCurRun(Math.min(Math.max(0, index), runCount - 1));
    },
    [runCount],
  );

  // 窗口标题跟随当前激活标签：`<文件名> — 泽吉`（任务栏 / Alt-Tab 里能分辨）
  useEffect(() => {
    const name = active === null ? '' : baseName(active.path);
    setWindowTitle(name === '' ? '比对 — 泽吉' : `${name} — 泽吉`);
  }, [active]);

  /* ------------------------------- 交互 ------------------------------- */

  /**
   * 标签条溢出后：竖向滚轮 → 横向滚动（v0.4.5）。
   *
   * 同时开十几个文件的人，标签条末尾那几张只能靠拖 6px 的横向滚动条才能看到，而
   * Windows 鼠标只有一颗竖轮 —— 竖轮落在标签条上等于是死的。这里把 `deltaY` 折成
   * `scrollLeft`：判定（溢出阈值 / 触控板 `deltaX` / `deltaMode` 折算）与主窗口的
   * 仓库标签条共用 `lib/hscroll.ts`，不在第二个地方写第二套。
   *
   * 不 `preventDefault()`：`.diff-tabs` 是 `overflow-y: hidden`，纵向滚轮在它身上本来
   * 就没有默认效果，往外冒也没有可滚的祖先；而 React 的 `onWheel` 是 passive 通道
   * （同 `DiffRail` 的滚轮转发注释），拦也拦不住。
   */
  const onTabsWheel = (event: ReactWheelEvent<HTMLDivElement>): void => {
    wheelToScrollX(event.currentTarget, event);
  };

  const selectTab = useCallback((tabId: string): void => {
    activeRef.current = tabId;
    setActiveId(tabId);
  }, []);

  /**
   * 关闭一个标签。
   *
   * 本地先结算（UI 立刻响应），再让 Rust 侧删注册表；关掉最后一个标签时
   * `close_diff_tab` 返回 `true` 表示窗口已被关闭，此时不需要再做任何跳转。
   * 失败则重拉一次（以注册表为准回滚乐观更新）。
   */
  const closeTab = useCallback(
    (tabId: string): void => {
      const current = tabsRef.current;
      const index = current.findIndex((tab) => tab.tabId === tabId);
      if (index < 0) {
        /*
         * 本地列表里没有这条 = 视图与后端注册表不同步（`diff:open` 竞态、重拉失败留下的旧列表）。
         * v0.4.12 以前这里是**静默 return** —— 用户看到的就是「点 × 没反应，窗口也关不掉」。
         * 现在照样让后端裁决，并留一条日志（落文件，不靠开 devtools 才看得见）。
         */
        logger.warn(`[diff] 要关的标签不在本地列表里：${tabId}（改由后端裁决）`);
      }

      const remaining = current.filter((tab) => tab.tabId !== tabId);
      tabsRef.current = remaining;
      setTabs(remaining);
      if (activeRef.current === tabId) {
        // 目标行为：优先右侧邻居（原 index），没有右侧就退回左侧
        const neighbour = remaining[Math.min(index, remaining.length - 1)];
        const next = neighbour === undefined ? '' : neighbour.tabId;
        activeRef.current = next;
        setActiveId(next);
      }
      void ipc
        .closeDiffTab(tabId)
        .then((closedWindow) => {
          /*
           * `closedWindow === true`：后端注册表已空、窗口也关掉了，前端不用再做什么。
           * `false` 但我们本地已经空了：说明两边不一致（后端还留着别的标签），
           * 拉一次对齐 —— 别留下一个「一页都没有」的空壳。
           */
          if (!closedWindow && remaining.length === 0) {
            void refresh();
          }
        })
        .catch((e: unknown) => {
          /*
           * 关闭失败**不把标签放回去**（放回去恰好就是「点了没反应」这个表象）。
           * 本地视图保持已关闭；最后一页时自己关窗，避免留一个关不掉的空壳。
           */
          logger.warn(`[diff] 关闭比对标签失败：${tabId} · ${String(e)}`);
          if (remaining.length === 0) {
            closeWindow();
          }
        });
    },
    [refresh],
  );

  /**
   * 用重算结果替换某个标签（保持顺序与 `tabId` 不变），差异游标回到第一段。
   *
   * 切「忽略空白」与切「全文件」共用：两次重算返回的都是完整 payload，
   * 差别只在「让 Rust 换哪个开关」，UI 侧的处理一字不差。
   */
  const applyRecalculated = useCallback((payload: DiffPayload): void => {
    tabsRef.current = tabsRef.current.map((tab) =>
      tab.tabId === payload.tabId ? payload : tab,
    );
    setTabs(tabsRef.current);
    setCurRun(0);
  }, []);

  /**
   * 切「忽略空白」（v0.3.2）。
   *
   * 走 IPC 让 Rust 用 `git diff -w` 重算，拿回来的 payload 直接替换该标签 ——
   * 不前端藏行：hunk 头行号与改动段数都变了，藏行只会让两栏对不上。
   *
   * 失败只 warn + 保持原样：比对窗口没有 toast 宿主，弹一个"重算失败"也没地方放，
   * 用户再点一次就好（下一次点击会重新发请求）。
   */
  const toggleWs = useCallback((): void => {
    const tabId = activeRef.current;
    if (tabId === '' || wsBusy) {
      return;
    }
    const next = !ignoreWs;
    setWsBusy(true);
    void ipc
      .setDiffWs(tabId, next)
      .then(applyRecalculated)
      .catch((e: unknown) => {
        console.warn('[zgit] 重算「忽略空白」失败，保持原样', e);
      })
      .finally(() => {
        setWsBusy(false);
      });
  }, [applyRecalculated, ignoreWs, wsBusy]);

  /**
   * 切「全文件」（v0.3.10，**默认就是开的**）。
   *
   * 走 IPC 让 Rust 用 `git diff -U999999` 重算：git 默认只给改动块 ±3 行，
   * 文件中间没改的部分压根不在 diff 文本里 —— 前端拿到的数据里就没有，铺不出来。
   *
   * 关掉 = 回到 hunk 视图，方便一眼只看改动。
   * 回读的 `fullContext` 可能被后端降级成 `false`（全文件文本越过行数上限时自动退回
   * hunk 视图），以 payload 为准，不假设等于 `next`。
   */
  const toggleFull = useCallback((): void => {
    const tabId = activeRef.current;
    if (tabId === '' || fullBusy) {
      return;
    }
    const next = !fullContext;
    setFullBusy(true);
    void ipc
      .setDiffFull(tabId, next)
      .then(applyRecalculated)
      .catch((e: unknown) => {
        console.warn('[zgit] 重算「全文件」失败，保持原样', e);
      })
      .finally(() => {
        setFullBusy(false);
      });
  }, [applyRecalculated, fullBusy, fullContext]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeWindow();
        return;
      }
      // Alt+↑/↓：跳到上/下一段差异（与工具条两颗按钮同一口径）
      if (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        gotoRun(cur + (event.key === 'ArrowDown' ? 1 : -1));
      }
    },
    [cur, gotoRun],
  );

  useEffect(() => {
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onKeyDown]);

  const openFolder = (): void => {
    if (active === null) {
      return;
    }
    // 对比窗口没有主窗口的 store，仓库根由主窗口写入 localStorage（见 store.applyRepo）
    let repoPath = '';
    try {
      repoPath = localStorage.getItem('zgit.repoPath') ?? '';
    } catch {
      repoPath = '';
    }
    if (repoPath === '') {
      return;
    }
    void ipc.openInShell(repoPath, 'dir').catch((e: unknown) => {
      console.warn('[zgit] 打开目录失败', e);
    });
  };

  /* ------------------------------- 渲染 ------------------------------- */

  return (
    /*
     * v0.3.14：`onMouseDown={windowDrag}` 挂在根节点上，用**冒泡**接住内容区的空白处 ——
     * 按钮 / 输入框 / 可点行 / 自己有文本的元素（代码行）都由 hook 的判定排除，
     * 所以这里不需要（也不应该）给 `.diff-win-main` 加 `data-no-drag`：
     * 那会把「内容区的留白也能拖」这条需求本身一起封死。
     */
    <div
      className={entering ? 'diff-win is-enter' : 'diff-win'}
      onMouseDown={windowDrag}
    >
      <header
        className="diff-win-bar"
        data-tauri-drag-region=""
        onMouseDown={dragRegion.onMouseDown}
        onDoubleClick={dragRegion.onDoubleClick}
      >
        {/*
         * v0.3.9（计划第 7 条）：标签条搬进标题栏，省掉原本独立的 32px 一行。
         *
         * 顺序是 `.diff-tabs` → `.diff-tools` → 三键。工具条排在标签条**之后**：
         * `.diff-tabs` 的 `flex: 1 1 auto` 会把剩余空间吃光，工具条自然被推到右端；
         * 若排在标签前面，`flex-grow` 会让标签条从工具条右边开始长，工具条就被夹在中间了。
         * 标签不可滚动（或干脆没有标签）时标签条不再吃空间，靠 `.diff-tools` 自己的
         * `margin-left: auto` 兜住「仍然贴右」这条观感。
         */}
        {tabs.length > 0 ? (
          <div className="diff-tabs" role="tablist" aria-label="比对标签" onWheel={onTabsWheel}>
          {tabs.map((tab) => {
            const isActive = tab.tabId === activeId;
            const name = baseName(tab.path);
            return (
              <div
                key={tab.tabId}
                role="tab"
                aria-selected={isActive}
                tabIndex={0}
                className={isActive ? 'diff-tab is-active' : 'diff-tab'}
                {...tip(tab.path)}
                data-tab-id={tab.tabId}
                /* 标题栏整条是拖拽区：不阻断 mousedown 的话，点标签会变成拖窗口 */
                onMouseDown={(event) => event.stopPropagation()}
                onClick={() => selectTab(tab.tabId)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    selectTab(tab.tabId);
                  }
                }}
              >
                <span className="dt-name">{name}</span>
                <button
                  className="diff-tab-x"
                  type="button"
                  aria-label={`关闭 ${name}`}
                  {...tip({ title: '关闭这个标签', desc: '只关窗口里的这一页，不影响仓库' })}
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    closeTab(tab.tabId);
                  }}
                >
                  <IconClose />
                </button>
              </div>
            );
          })}
          </div>
        ) : null}

        {/*
         * v0.4.4：工具条并入标题栏右段，四颗按钮全换成 24×24 图标按钮。
         *
         * v0.3.2 当初把它放在标签条下面，理由是「标题栏是拖拽区，放按钮会和按住拖窗口
         * 抢手势」。那个顾虑其实由两处既有判定各自兜住了，不需要靠「另起一行」来规避：
         * - `useDragRegion` 的 `CLICKABLE_SELECTOR` 含 `button`，双击不会误最大化；
         * - 根节点的 `useWindowDrag` 也跳过 `button`，按下不会变成拖窗口。
         * 所以按钮上**不要**再挂 `onMouseDown={stopPropagation}`（标签条是另一回事，
         * 它是 `role="tab"` 的容器、需要自己拦），多加一处只会让三处判定不同步。
         *
         * v0.3.10：计数与按钮都以「连续改动段」为准（1 个 hunk 里可以有 3 段），
         * 口径见 `DiffColumns` 的 `groupRuns`。
         *
         * 按钮顺序 `[↑] [1 / 3] [↓] │ [整份] [空白]`：计数夹在「上一处 / 下一处」中间，
         * 因为它就是这两颗按钮的读数（按一次变成几）；分隔线右边的两颗是开关，
         * 一按就换一份重算后的数据，不属于「在同一份数据里移动」。
         */}
        {phase === 'ready' && active !== null ? (
          <div className="diff-tools" role="toolbar" aria-label="差异导航">
            <button
              className="dt-btn"
              type="button"
              aria-label="上一个差异"
              disabled={!canPrev}
              {...tip({ title: '上一个差异', desc: 'Alt+↑' })}
              onClick={() => {
                gotoRun(cur - 1);
              }}
            >
              <IconStep dir="up" />
            </button>
            <span className="dt-count" aria-live="polite" {...tip('当前差异段 / 差异段总数')}>
              {runCount === 0 ? '0 / 0' : `${cur + 1} / ${runCount}`}
            </span>
            <button
              className="dt-btn"
              type="button"
              aria-label="下一个差异"
              disabled={!canNext}
              {...tip({ title: '下一个差异', desc: 'Alt+↓' })}
              onClick={() => {
                gotoRun(cur + 1);
              }}
            >
              <IconStep dir="down" />
            </button>

            <span className="dt-sep" />

            {/*
             * v0.3.10「全文件」：默认开。开 = `git diff -U999999`（整份文件一个 hunk），
             * 关 = git 默认的 ±3 行上下文（只看改动块）。
             * 放在「忽略空白」左边：它是「看多少内容」，后者是「怎么算差异」，粒度更外一层。
             *
             * v0.4.4：重算中不再换文案（图标按钮没有文案可换），改成 `.is-busy` 的呼吸
             * 动画（见 `styles.css` 的 `dtBusy`）+ 保持 `disabled` —— 鼠标指针、
             * 可读状态、视觉三处说的是同一件事。
             */}
            <button
              className={`dt-btn${fullContext ? ' is-on' : ''}${fullBusy ? ' is-busy' : ''}`}
              type="button"
              aria-label="全文件"
              aria-pressed={fullContext}
              disabled={fullBusy || active.binary}
              {...tip({
                title: '整份文件铺开',
                desc: '默认开。大文件自动退回改动块视图',
                cmd: 'git diff -U999999',
              })}
              onClick={toggleFull}
            >
              <IconFile />
            </button>

            <button
              className={`dt-btn${ignoreWs ? ' is-on' : ''}${wsBusy ? ' is-busy' : ''}`}
              type="button"
              aria-label="忽略空白"
              aria-pressed={ignoreWs}
              disabled={wsBusy || active.binary}
              {...tip({
                title: '忽略空白差异',
                desc: '重算一遍，只有缩进 / 空行变化的段落不再算改动。大文件被截断时也值得试一次',
                cmd: 'git diff -w',
              })}
              onClick={toggleWs}
            >
              <IconSpace />
            </button>
          </div>
        ) : null}

        <WindowControls compact />
      </header>

      {phase === 'loading' ? <Skeleton /> : null}

      {phase === 'expired' ? (
        <div className="diff-trunc">
          <div>
            <div className="dt-t">比对已过期，请回主窗口重新打开</div>
            <div className="dt-m">对比窗口已经关闭并重新打开过，之前的标签不再保留</div>
            <div className="dt-actions">
              <button className="btn" type="button" onClick={closeWindow}>
                关闭这个窗口
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {phase === 'error' && error !== null ? (
        <div className="diff-trunc">
          <div>
            <div className="dt-t">{errorInfoOf(error).title}</div>
            <div className="dt-m">{errorText(error)}</div>
            <div className="dt-actions">
              <button className="btn" type="button" onClick={() => setShowDetail((prev) => !prev)}>
                {showDetail ? '收起详细输出' : '查看详细输出'}
              </button>
              <button className="btn" type="button" onClick={closeWindow}>
                关闭这个窗口
              </button>
            </div>
            {showDetail ? <pre className="nonff-detail">{errorDetail(error)}</pre> : null}
          </div>
        </div>
      ) : null}

      {/* 窗口还开着但一个标签都没有：Rust 侧会直接关窗，这里仍留兜底文案 */}
      {phase === 'ready' && tabs.length === 0 ? (
        <div className="diff-trunc">
          <div>
            <div className="dt-t">没有正在比对的文件</div>
            <div className="dt-m">回到主窗口点一个文件，就会在这里以标签页打开</div>
            <div className="dt-actions">
              <button className="btn" type="button" onClick={closeWindow}>
                关闭这个窗口
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {phase === 'ready' && active !== null ? (
        <div className="diff-win-main" ref={mainRef}>
          <DiffColumns
            payload={active}
            onOpenFolder={openFolder}
            activeRun={runCount === 0 ? null : cur}
            onRunCount={setRunCount}
            onPickRun={pickRun}
          />
        </div>
      ) : null}
    </div>
  );
}
