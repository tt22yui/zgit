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
 * 第二个参数是**触发条件**（`TipOptions.when`）：默认悬停即弹；给了 `when` 就等触发那一刻
 * 求值，返回 `false` 则连排队都不排。目前唯一的用法是历史行的提交信息 —— 文字没被截断时
 * 弹出来只是把行里已有的字重复一遍（见 `HistoryList.tsx` 的 `.msg`）。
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
 *
 * ## 「莫名其妙弹出来」的两条防线（2026-12-08）
 *
 * 症状：焦点切回窗口时，偶尔在别处（甚至窗口左上角）冒出一个跟任何元素都对不上的气泡。
 * 成因是两条独立的：
 * 1. **锚点没了**：焦点刷新 / 切标签会重建列表（`switchEpoch` 连容器都换），React 卸载
 *    元素不派发 `mouseleave`，排队中的 timer 照常到点 → 拿一个**已卸载元素**的矩形（全 0）
 *    定位 → 气泡落在左上角。现在 emit 前校验 `anchorUsable()`，挂着期间也每 250ms 复核一次。
 * 2. **`mouseover` 是浏览器补发的**：窗口重新激活时浏览器会补一次合成鼠标事件恢复 hover
 *    态，焦点刷新又把光标底下那块 DOM 换掉，两件事凑一起就足以让刚回来的窗口自己弹一个
 *    气泡，而用户一动没动。判据是 `syntheticAfterActivation()`：激活后有过真实指针活动
 *    才认这次 `mouseover`；键盘 `onFocus` 不设这道门槛。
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
  /**
   * 加宽变体：460px（默认 300px）。
   *
   * 默认那档是给按钮 / 徽标的一两句短说明定的。整段文字（如历史行的提交信息全文）
   * 塞进 300px 会折成 4~5 行的一根竖条，读起来比截断还累；加宽之后同样字数折 2~3 行。
   */
  wide?: boolean;
}

/** `tip()` / `tipIcon()` 接受的形式：字符串是 `{ title }` 的简写。 */
export type TipLabel = string | TipSpec;

/** `tip()` 的**触发**选项（与「气泡长什么样」无关，所以不进 `TipSpec`）。 */
export interface TipOptions {
  /**
   * 触发时求值，返回 `false` 就不弹。
   *
   * 给「值不值得展开」取决于元素**当下状态**的场景用 —— 目前只有历史行的提交信息：
   * 文字没被截断就没有可看的东西，弹出来只是重复一遍行内已有的字。
   * 判据在触发那一刻算（不是渲染期），行被回收 / 列宽被拖动都不会用到过期结果。
   */
  when?: (el: HTMLElement) => boolean;
  /**
   * 气泡落在触发元素的哪一侧。
   *
   * - `'auto'`（默认）：上方优先，顶部放不下翻到下方 —— 按钮 / 徽标这类**孤立**元素用；
   * - `'right'`：贴右侧、垂直居中，右边放不下翻到左边 —— **菜单项**专用。
   *
   * 为什么菜单项必须换一侧：菜单是一列等高行，气泡从上方弹出会盖住**上面那一行**
   * （`.tip` 是 z-index 190，`.menu` 只有 90，`pointer-events: none` 不挡点击但挡视线），
   * 而用户此刻正盯着那一片；往右让开这一列，才谈得上「提示是补充，不是遮挡」。
   */
  place?: 'auto' | 'right';
  /**
   * 要不要给键盘焦点也挂气泡（默认挂）。
   *
   * 菜单里必须传 `false`：菜单一打开就把焦点放到第一行，`onFocus` 会让一个没人请求的
   * 气泡在 480ms 后自己冒出来；↑↓ 换行时它还跟着一路弹。原生 `title` 在焦点下本来
   * 也不出，关掉才是行为一致。
   */
  focus?: boolean;
}

interface TipState {
  spec: TipSpec;
  /** 触发元素的视口矩形（在 `show` 时快照） */
  anchor: { left: number; top: number; width: number; height: number };
  /** 落点（`TipOptions.place`，已归一成具体值；`'auto'` 在这里表示「上方优先」） */
  place: 'auto' | 'right';
  /**
   * 触发元素本身，**弱引用**：只用来在气泡挂着的这段时间里判断「它还在不在 DOM 里」。
   *
   * 为什么需要它（2026-12-08 修）：列表刷新 / 切标签会把整块行换掉，`switchEpoch`
   * 一换连容器都重建，React 卸载元素**不会派发 `mouseleave`** —— 于是气泡既不会收，
   * 也拿不到新的锚点，就孤零零停在原地。弱引用不持有元素，卸载后自然可回收。
   */
  el: WeakRef<HTMLElement>;
}

/** 悬停多久之后弹出。原生 `title` 是 ~1000ms，太快会跟着鼠标乱闪，这里取一半。 */
const DELAY = 480;
/**
 * 手势期间的整体压制（v1.2.8）。
 *
 * 拖标签换位时指针会一路划过别的标签，每张都派 `mouseover` → 480ms 后跳出气泡，
 * 而用户此刻正盯着落点。手势结束后由调用方复位（`RepoTabs` 的 `finish()`），
 * 所以这里只存一个布尔，不做引用计数 —— 同时只会有一个拖动在跑。
 */
let suppressed = false;
/** 气泡距离触发元素（上方弹出时）的间距，也是贴窗口边的最小留白。 */
const GAP = 8;
/** 气泡挂着期间校验锚点是否还在的间隔（`isConnected` 一次读取，代价可忽略）。 */
const ANCHOR_CHECK = 250;
/**
 * 窗口刚重新激活后的这段时间里，鼠标触发的气泡要「用户真的动过指针」才认。
 *
 * 480ms 的等待期内，浏览器会**自己补发** `mouseover`：窗口重新激活时它会补一次合成
 * 鼠标事件恢复 hover 态，焦点刷新又把光标底下那块 DOM 换掉，两件事凑一起就足以让
 * 一个刚回来的窗口自己弹出一个气泡 —— 用户一动没动，看到的就是「莫名其妙的 tip」。
 *
 * 判据取「激活后有没有真实指针活动」（`lastPointerAt >= activatedAt`），不用固定时长截断
 * 鼠标移动：只要动过就放行，所以正常悬停（先移动再停住）永远不受影响。
 */
const REACTIVATION_GUARD = 1200;

let current: TipState | null = null;
const listeners = new Set<() => void>();
let timer: number | null = null;
/** 最近一次**真实**指针活动（移动 / 按下）的 `performance.now()`；`0` = 本次会话还没见过。 */
let lastPointerAt = 0;
/** 最近一次窗口重新激活的 `performance.now()`；`0` = 还没激活过（首次加载 / 单测环境）。 */
let activatedAt = 0;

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
  if (label.wide === true) {
    spec.wide = true;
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

/**
 * 手势期间压制气泡：`true` 起、`false` 落（v1.2.8）。
 *
 * 目前唯一的调用方是标签条拖动 —— 指针一路划过别的标签时不该弹气泡。
 * 起的时候顺手把已经挂着的收掉，不然「刚起拖、气泡还在原地」比不压更怪。
 */
export function suppressTip(on: boolean): void {
  suppressed = on;
  if (on) {
    hideTip();
  }
}

function schedule(
  spec: TipSpec | null,
  el: HTMLElement,
  from: 'pointer' | 'focus',
  place: 'auto' | 'right',
): void {
  if (spec === null) {
    return;
  }
  if (timer !== null) {
    window.clearTimeout(timer);
  }
  timer = window.setTimeout(() => {
    timer = null;
    // 鼠标触发的：刚切回窗口、用户还没动过指针 → 这次 `mouseover` 是浏览器补发的
    if (from === 'pointer' && syntheticAfterActivation()) {
      return;
    }
    // 触发元素已经不在了（或整块被 `display:none` 藏起来）：此时矩形全是 0，
    // 气泡会定位到窗口左上角、箭头指着空气 —— 用户看到的就是「莫名其妙弹一下」。
    if (!anchorUsable(el)) {
      return;
    }
    const box = el.getBoundingClientRect();
    emit({
      spec,
      place,
      el: new WeakRef(el),
      anchor: { left: box.left, top: box.top, width: box.width, height: box.height },
    });
  }, DELAY);
}

/**
 * 锚点还能不能挂气泡：必须还在文档里，且**真的被渲染**（`display:none` 的子树里
 * `isConnected` 仍为真，矩形却全是 0）。
 *
 * `checkVisibility` 是 Chromium 105+ 的 API，WebView2 有；jsdom 没有 —— 缺它就当作
 * 可见，因为 jsdom 里所有元素的矩形都是 0，不能拿矩形判死，否则整个测试套件全红。
 */
function anchorUsable(el: HTMLElement): boolean {
  if (!el.isConnected) {
    return false;
  }
  return typeof el.checkVisibility === 'function' ? el.checkVisibility() : true;
}

/**
 * 这次鼠标触发的气泡，是否属于「刚回到窗口、用户一动没动」时浏览器补发的那一类。
 *
 * 三道放行条件，任意一条成立就照常弹（宁可多弹，不可漏弹）：
 * 1. 还没见过窗口激活（首帧、单测、浏览器预览）—— 没有「切回来」这件事可言；
 * 2. 激活之后有过真实指针活动（`pointermove` / `pointerdown`）—— 用户的意图；
 * 3. 已经过了 `REACTIVATION_GUARD` —— 补发只发生在刚激活的那一下，之后一律当真的。
 */
function syntheticAfterActivation(): boolean {
  if (activatedAt === 0) {
    return false;
  }
  if (lastPointerAt >= activatedAt) {
    return false;
  }
  return performance.now() - activatedAt < REACTIVATION_GUARD;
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
  /**
   * 键盘触发（`focus` / `blur`）**可选**：`TipOptions.focus === false` 时整个不给
   * （菜单项那一条路 —— 菜单一打开就替用户把焦点放到第一行，焦点气泡纯属噪音）。
   * 不给就等于「这个元素不支持键盘气泡」，原生 `title` 在焦点下本来也不出。
   */
  onFocus?: (event: { currentTarget: HTMLElement }) => void;
  onBlur?: () => void;
}

function handlers(label: TipLabel, options?: TipOptions): Omit<TipProps, 'aria-label'> {
  const spec = normalize(label);
  const place = options?.place === 'right' ? 'right' : 'auto';
  /**
   * 所有触发路径的唯一入口：先问 `options.when`（如果给了），再排延迟。
   *
   * 不放行时**顺手 `hideTip()`** —— 光标从「截断的那一行」挪到「没截断的那一行」，
   * 上一颗气泡（或还在 480ms 倒计时里的 timer）必须跟着走；否则用户看到的是
   * 上一个元素的文案挂在新元素旁边，比不弹更糊涂。
   */
  const open = (el: HTMLElement, from: 'pointer' | 'focus'): void => {
    if (suppressed) {
      hideTip();
      return;
    }
    if (options?.when !== undefined && !options.when(el)) {
      hideTip();
      return;
    }
    schedule(spec, el, from, place);
  };
  return {
    onMouseEnter: (event) => {
      open(event.currentTarget, 'pointer');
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
      open(el, 'pointer');
    },
    onMouseLeave: hideTip,
    // 键盘 Tab 过来也要能看到（原生 title 在这种情况下根本不出）：不设「重新激活」门槛
    ...(options?.focus === false
      ? {}
      : {
          onFocus: (event: { currentTarget: HTMLElement }) => {
            open(event.currentTarget, 'focus');
          },
          onBlur: hideTip,
        }),
  };
}

/**
 * 给**有可见文字**的元素挂 tooltip（按钮文字本身就是可访问名，不补 `aria-label`）。
 *
 * @param label 气泡规格，字符串即 `{ title: 字符串 }`
 * @param options 触发条件（`when`），不给就是「悬停即弹」
 */
export function tip(label: TipLabel, options?: TipOptions): TipProps {
  return handlers(label, options);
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
  const [pos, setPos] = useState<{
    left: number;
    top: number;
    side: 'above' | 'below' | 'left' | 'right';
    /** 上 / 下方落点用：小箭头的水平位置（相对气泡左缘） */
    arrowLeft: number;
    /** 左 / 右侧落点用：小箭头的垂直位置（相对气泡上缘） */
    arrowTop: number;
  } | null>(null);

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
    /*
     * 菜单项专用（`place: 'right'`）：贴**右侧**、垂直居中。
     *
     * 为什么不复用上方那条路：菜单是一列等高行，气泡从上面弹出必然盖住上一行
     * （`.tip` 190 > `.menu` 90），提示反而挡住用户正在看的那一片。往右让开这一列，
     * 气泡与菜单并排，谁都不遮谁。
     *
     * 右侧放不下（菜单贴窗口右缘）就翻到左边 —— 翻过去之后箭头改画在气泡右缘。
     * 垂直方向只夹进窗口，不翻：气泡高度远小于菜单，夹一下顶端/底端即可。
     */
    if (state.place === 'right') {
      const right = anchor.left + anchor.width + GAP;
      const side: 'left' | 'right' = right + width <= window.innerWidth - GAP ? 'right' : 'left';
      const left = side === 'right' ? right : Math.max(GAP, anchor.left - width - GAP);
      const cy = anchor.top + anchor.height / 2;
      const top = Math.max(GAP, Math.min(cy - height / 2, window.innerHeight - height - GAP));
      // 箭头钉在**锚点垂直中心**，再夹进气泡内部（留 10px 圆角余量）
      const arrowTop = Math.min(Math.max(cy - top - 4, 10), Math.max(10, height - 18));
      setPos({ left, top, side, arrowLeft: 0, arrowTop });
      return;
    }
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
    setPos({ left, top, side, arrowLeft, arrowTop: 0 });
  }, [state]);

  // 滚动之后气泡就跟元素脱节了：直接收掉，不重算（用户已经在移动视口了）。
  // `pointerdown` 用 capture：任何元素按下都先收气泡，与元素自身的 handler 无冲突
  // （旧实现把 `hideTip` 注入成每个元素的 `onPointerDown`，会盖掉列宽手柄的拖拽）。
  //
  // `focus` / `visibilitychange` 是「切窗口」的两个通道（2026-12-08 补）：WebView2 的
  // DOM `blur` 并不总在失焦时派发（见 `useFocusRefresh` 顶部那段），只靠它会让气泡
  // 跟着窗口一起「藏起来又露出来」。window 的 `focus` 只在窗口激活时派发，元素自身
  // 获得焦点不会冒到 window，所以不会误伤键盘路径。
  useEffect(() => {
    const onPointer = (): void => {
      lastPointerAt = performance.now();
    };
    const onPointerDown = (): void => {
      // 按下既是「真实指针活动」，也照旧立刻收气泡（capture，不影响元素自己的 handler）
      lastPointerAt = performance.now();
      hideTip();
    };
    const onWindowFocus = (): void => {
      // 记下激活时刻：`mouseover` 是否属于浏览器补发，就看激活后动没动过指针
      activatedAt = performance.now();
      hideTip();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') {
        hideTip();
      }
    };
    window.addEventListener('pointermove', onPointer, { capture: true, passive: true });
    window.addEventListener('scroll', hideTip, true);
    window.addEventListener('blur', hideTip);
    window.addEventListener('focus', onWindowFocus);
    window.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pointermove', onPointer, true);
      window.removeEventListener('scroll', hideTip, true);
      window.removeEventListener('blur', hideTip);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  /*
   * 气泡挂着期间盯着锚点：列表刷新 / 切标签会把行整块换掉（React 卸载元素不派发
   * `mouseleave`），气泡会停在一个已经不存在的元素上方。定时校验 `isConnected`
   * 把它收掉 —— 250ms 一次、只读一个布尔值，比在 `body` 上挂 MutationObserver 便宜得多。
   */
  useEffect(() => {
    if (state === null) {
      return;
    }
    const id = window.setInterval(() => {
      // 只在「它还是当前这颗气泡、且没有新气泡在排队」时才敢收：
      // `hideTip()` 会连 pending timer 一起清掉，若此时用户已经把鼠标挪到别的元素上
      // （新气泡正在 480ms 倒计时里），这里一收就把它连根拔掉，表现是「hover 了却不出」。
      if (getSnapshot() !== state || timer !== null) {
        return;
      }
      const el = state.el.deref();
      if (el === undefined || !anchorUsable(el)) {
        hideTip();
      }
    }, ANCHOR_CHECK);
    return () => {
      window.clearInterval(id);
    };
  }, [state]);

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
      data-wide={spec.wide === true ? '' : undefined}
      style={{
        left: pos === null ? 0 : `${pos.left}px`,
        top: pos === null ? 0 : `${pos.top}px`,
        visibility: pos === null ? 'hidden' : 'visible',
      }}
    >
      <div className="ti-t">{spec.title}</div>
      {spec.desc ? <div className="ti-d">{spec.desc}</div> : null}
      {spec.cmd ? <div className="ti-c">{spec.cmd}</div> : null}
      {/*
        箭头位置两套：上 / 下方落点调 `left`（钉在锚点水平中心），左 / 右侧落点调 `top`
        （钉在锚点垂直中心）。**不能全都写进 inline style** —— inline 的 `left` 会盖掉
        CSS 里 `.tip[data-side='right'] .arw { left: -5px }`，箭头就被拉回气泡里面了。
      */}
      <span
        className="arw"
        aria-hidden="true"
        style={
          pos === null
            ? undefined
            : pos.side === 'left' || pos.side === 'right'
              ? { top: `${pos.arrowTop}px` }
              : { left: `${pos.arrowLeft}px` }
        }
      />
    </div>
  );
}
