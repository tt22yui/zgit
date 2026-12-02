/**
 * 自绘 tooltip（v0.1.9，v0.3.x 升级为方案 C 三段式）。
 *
 * ## 为什么不用原生 `title`
 *
 * `title` 的气泡是 WebView2 用**系统控件**画的：方角、系统字体、约 1 秒的延迟且不可调，
 * 最要命的是不跟主题 —— 暗色界面上弹出一块浅灰白，跟应用的 `.menu` / `.modal` 完全两套语言。
 *
 * ## 用法
 *
 * ```tsx
 * <button type="button" {...tip('最小化')}>
 * <button type="button" {...tip({ title: '推送', desc: '3 个待推送提交', cmd: 'git push' })}>
 * ```
 *
 * 字符串形式是对象形式的语法糖（`normalize()` 负责转换），19 处存量调用一个字都不用改。
 *
 * 返回的 props 里**带 `aria-label`**（只有 `tipIcon` 给）：原生 `title` 顺带承担了可访问名，
 * 换掉之后必须补回来，否则读屏软件读到的就是一个无名按钮。原来写了 `aria-label` 的地方
 * 直接删掉，别重复。
 *
 * ## 实现
 *
 * 模块级单例 + `useSyncExternalStore`：状态不经过 React 树，所以任意组件都能在不加
 * Provider 的情况下触发；全局只有一个气泡节点（`TooltipLayer`），不会因为列表项多而变重。
 * 定位在两帧之后量宽度再夹到窗口内 —— 气泡宽度取决于文案，无法事先算。
 *
 * ## 方案 C：三段式（title / desc / cmd）
 *
 * 单行 `title` 撑不下「这是什么 + 为什么不能点 + 对应命令」三层信息，而堆成一长串又会
 * 在 280px 里折成 4 行。三段各自有字号与色阶，扫一眼就能分出主次。
 *
 * ## 关于 `onPointerDown`
 *
 * 早期实现把 `hideTip` 注入成 `onPointerDown` 挂在每个触发元素上。这在 73 处 `title=`
 * 里的 5 处**列宽手柄**（`HistoryList.tsx` 的 `{...tip(...)} onPointerDown={startDrag}`）
 * 上会静默覆盖拖拽 —— JSX spread 在前、显式 prop 在后，谁在后面谁赢，改一处 tooltip
 * 就悄悄弄坏一处拖拽。现在改由 `TooltipLayer` 在 window 上以 capture 模式监听
 * `pointerdown`：全局收气泡，与触发元素解耦，也不可能和任何元素自己的 handler 打架。
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';

/** 气泡内容规格。三段全空等价于「不弹」。 */
export interface TipSpec {
  /** 主行，13px / 500 —— 这个按钮到底做什么。 */
  title: string;
  /** 说明行，11px / `--text-3` —— 为什么现在是这样、为什么不能点。 */
  desc?: string;
  /** 命令行，mono 10.5px / `--text-2` —— 等价的手工命令，方便验证或脚本化。 */
  cmd?: string;
  /** `'warn'` = 危险变体（底色边框与主行走警示色）。 */
  tone?: 'warn';
}

/** `tip()` / `tipIcon()` 接受的形式：字符串是 `{ title }` 的简写。 */
export type TipLabel = string | TipSpec;

interface TipState {
  spec: TipSpec;
  /** 触发元素的视口矩形（在 `show` 时快照，不持有元素引用，避免卸载后泄漏） */
  anchor: { left: number; top: number; width: number; height: number };
}

/** 悬停多久之后弹出。原生 `title` 是 ~1000ms，太快会跟着鼠标乱闪，这里取一半。 */
const DELAY = 480;
/** 气泡距离触发元素（上方弹出时）的间距，也是贴窗口边的最小留白。 */
const GAP = 8;

let current: TipState | null = null;
const listeners = new Set<() => void>();
let timer: number | null = null;

function emit(next: TipState | null): void {
  current = next;
  for (const fn of listeners) {
    fn();
  }
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function getSnapshot(): TipState | null {
  return current;
}

/**
 * 把 `TipLabel` 归一成 `TipSpec`，并逐字段 `trim`。
 *
 * 全空（`title` / `desc` / `cmd` 皆空）时返回 `null`，等价于旧实现的 `text === ''` 判空：
 * 调用方传空串是常态（比如 `tip(cond ? '有文案' : '')`），不该弹个空气泡。
 */
function normalize(label: TipLabel): TipSpec | null {
  if (typeof label === 'string') {
    const title = label.trim();
    return title === '' ? null : { title };
  }
  const title = label.title.trim();
  const desc = label.desc?.trim() ?? '';
  const cmd = label.cmd?.trim() ?? '';
  if (title === '' && desc === '' && cmd === '') {
    return null;
  }
  // 只有给到才写回字段：`undefined` 与 `''` 在渲染条件上等价，少两个键更省心
  const spec: TipSpec = { title };
  if (desc !== '') {
    spec.desc = desc;
  }
  if (cmd !== '') {
    spec.cmd = cmd;
  }
  if (label.tone === 'warn') {
    spec.tone = 'warn';
  }
  return spec;
}

/** 立刻收起（点下去、滚轮、切窗口时都要收）。 */
export function hideTip(): void {
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
  if (current !== null) {
    emit(null);
  }
}

function schedule(spec: TipSpec | null, el: HTMLElement): void {
  if (spec === null) {
    return;
  }
  if (timer !== null) {
    window.clearTimeout(timer);
  }
  timer = window.setTimeout(() => {
    timer = null;
    const box = el.getBoundingClientRect();
    emit({ spec, anchor: { left: box.left, top: box.top, width: box.width, height: box.height } });
  }, DELAY);
}

/** `tip()` / `tipIcon()` 返回的 props。 */
export interface TipProps {
  /**
   * 只有 `tipIcon()` 会给。
   *
   * `aria-label` 会**覆盖**元素自己的文本**成为**可访问名，所以带可见文字的按钮
   * （「拉取」「推送」）绝对不能加 —— 那会让读屏软件把整段 tooltip 当按钮名念出来。
   * 纯图标按钮没有文字可念，才需要它补一个名字。
   */
  'aria-label'?: string;
  onMouseEnter?: (event: { currentTarget: HTMLElement }) => void;
  onMouseOver?: (event: { currentTarget: HTMLElement; relatedTarget: unknown }) => void;
  onMouseLeave: () => void;
  onFocus: (event: { currentTarget: HTMLElement }) => void;
  onBlur: () => void;
}

function handlers(label: TipLabel): Omit<TipProps, 'aria-label'> {
  const spec = normalize(label);
  return {
    onMouseEnter: (event) => {
      schedule(spec, event.currentTarget);
    },
    /**
     * `onMouseEnter` 的兜底，**不是冗余**。
     *
     * React 对 `disabled` 的表单控件会跳过鼠标合成事件（`shouldPreventMouseEvent`），
     * 于是「拉取 / 推送 / 更新旁支」在没有 remote 时全都 disabled —— 而它们的 tooltip
     * 恰恰是解释「为什么不能点」的唯一入口，反而看不到。`mouseover` 不在拦截名单里，
     * 用 `relatedTarget` 排除「在子元素之间移动」的重复触发。
     */
    onMouseOver: (event) => {
      const el = event.currentTarget;
      const related = event.relatedTarget;
      if (related instanceof Node && el.contains(related)) {
        return;
      }
      schedule(spec, el);
    },
    onMouseLeave: hideTip,
    // 键盘 Tab 过来也要能看到（原生 title 在这种情况下根本不出）
    onFocus: (event) => {
      schedule(spec, event.currentTarget);
    },
    onBlur: hideTip,
  };
}

/**
 * 给**有可见文字**的元素挂 tooltip（按钮文字本身就是可访问名，不补 `aria-label`）。
 *
 * @param label 气泡规格，字符串即 `{ title: 字符串 }`
 */
export function tip(label: TipLabel): TipProps {
  return handlers(label);
}

/**
 * 给**纯图标**元素挂 tooltip，并补上 `aria-label` —— 没有可见文字时它是唯一的可访问名。
 *
 * @param label 气泡规格，字符串即 `{ title: 字符串 }`
 * @param ariaLabel 可访问名，默认取 `spec.title`（对象形式不能直接 `String(label)`，
 *   否则会念成 `[object Object]`）。文案带了长解释时单独给个短名字，别让读屏软件念一整串。
 */
export function tipIcon(label: TipLabel, ariaLabel?: string): TipProps {
  const spec = normalize(label);
  return { 'aria-label': ariaLabel ?? spec?.title ?? '', ...handlers(label) };
}

/**
 * 气泡本体。挂在 `App` 根部一次即可（两个 return 分支都要挂）。
 *
 * 不渲染 Portal：`#root` 本身没有 `transform` / `overflow`，固定定位在这里等价于挂 body，
 * 少一层 DOM 也少一次跨树事件问题。
 */
export function TooltipLayer(): ReactElement | null {
  const state = useSyncExternalStore(subscribe, getSnapshot);
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; side: 'above' | 'below'; arrowLeft: number } | null>(
    null,
  );

  useLayoutEffect(() => {
    if (state === null) {
      setPos(null);
      return;
    }
    const node = ref.current;
    if (node === null) {
      return;
    }
    const width = node.offsetWidth;
    const height = node.offsetHeight;
    const { anchor } = state;
    // 水平居中在触发元素上，再夹进窗口（左右各留 8px）
    const left = Math.max(GAP, Math.min(anchor.left + anchor.width / 2 - width / 2, window.innerWidth - width - GAP));
    // 上方优先；顶部放不下就翻到下面
    const above = anchor.top - height - GAP;
    const side: 'above' | 'below' = above >= GAP ? 'above' : 'below';
    const top = side === 'above' ? above : anchor.top + anchor.height + GAP;
    // 小箭头钉在**触发元素中心**上（而不是气泡中心）：气泡被窗口边夹过之后两者会错开，
    // 钉错位置箭头就指着空气。再夹进气泡内部，留 10px 圆角余量。
    const cx = anchor.left + anchor.width / 2 - left;
    const arrowLeft = Math.min(Math.max(cx - 4, 10), Math.max(10, width - 18));
    setPos({ left, top, side, arrowLeft });
  }, [state]);

  // 滚动之后气泡就跟元素脱节了：直接收掉，不重算（用户已经在移动视口了）。
  // `pointerdown` 用 capture：任何元素按下都先收气泡，与元素自身的 handler 无冲突
  // （旧实现把 `hideTip` 注入成每个元素的 `onPointerDown`，会盖掉列宽手柄的拖拽）。
  useEffect(() => {
    window.addEventListener('scroll', hideTip, true);
    window.addEventListener('blur', hideTip);
    window.addEventListener('pointerdown', hideTip, true);
    return () => {
      window.removeEventListener('scroll', hideTip, true);
      window.removeEventListener('blur', hideTip);
      window.removeEventListener('pointerdown', hideTip, true);
    };
  }, []);

  if (state === null) {
    return null;
  }

  const { spec } = state;

  return (
    <div
      ref={ref}
      className="tip"
      role="tooltip"
      data-side={pos === null ? 'above' : pos.side}
      data-tone={spec.tone}
      style={{
        left: pos === null ? 0 : `${pos.left}px`,
        top: pos === null ? 0 : `${pos.top}px`,
        visibility: pos === null ? 'hidden' : 'visible',
      }}
    >
      <div className="ti-t">{spec.title}</div>
      {spec.desc ? <div className="ti-d">{spec.desc}</div> : null}
      {spec.cmd ? <div className="ti-c">{spec.cmd}</div> : null}
      <span className="arw" aria-hidden="true" style={{ left: pos === null ? 0 : `${pos.arrowLeft}px` }} />
    </div>
  );
}
