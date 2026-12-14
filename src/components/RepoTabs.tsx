/**
 * A 区：仓库标签条（v0.3 A-01 / A-02 / A-06，v0.9 T-01/T-02/T-03）。
 *
 * 一张标签一个仓库，末尾 `+` 打开更多（复用 `RepoMenu`）。
 *
 * **两区结构**（T-02）：固定区常驻不滚动，其余标签在 `.rt-scroll` 里横向滚动。
 * 顺序**不重排 `openTabs`**：`visualOrder()` 把「固定 → 未分组 → 各分组」算出来，
 * 标签条的渲染顺序只是它的结果（架构 09 §2.1：视觉顺序是派生量）。
 *
 * 单个标签的内容：`[图钉?][脏点][名称][×?]`
 * - 名称优先别名（ALS-04），tooltip 在别名后补完整路径；
 * - 图钉只给固定标签（PIN-01），固定标签**不进分组连块**（PRD 4.3 末条：固定优先），
 *   但它的 `group` 归属仍在 `tabMeta` 里，取消固定后回到该组；
 * - 分组靠 `.rt-grp` 容器表达：同组共用一块底色、组内 0 间距、组间留白（GRP-03 v0.1.0）；
 * - `×` 必须走 `showsCloseButton()`（v0.3.18 起 = 「非固定即渲染」，它是唯一的关闭入口）；
 * - 载入中额外铺一层 `.rt-veil`（整块填充 + 前沿亮线，v0.3.3 起替代原来的 9px 转圈）。
 *   它是**背景层**：`pointer-events: none`，所有手势仍打在 `.rt` 自身上。
 *
 * 拖动排序（v1.2.8 重写）：浮层、落点浮标（`.rt-seam`）都是**挂在 body 上的独立层**，
 * 每帧只写 `transform`；标签条自身的 DOM 与布局在拖动过程中一动不动。三条约束的
 * 缘由写在下面「拖动排序」一节的顶部，改这里之前先读那六行。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type WheelEvent as ReactWheelEvent,
} from 'react';

import { wheelToScrollX } from '../lib/hscroll';
import { baseName } from '../lib/paths';
import {
  sameZone,
  segmentsOf,
  showsCloseButton,
  visualOrder,
  zoneOf,
  type TabZone,
} from '../lib/tabs';
import { sameRepo, useAppStore } from '../store';
import { IconClose, IconPin, IconPlus } from './Icons';
import { RepoMenu } from './RepoMenu';
import { TabContextMenu } from './TabContextMenu';
import { tip, tipIcon, suppressTip } from './Tooltip';

/**
 * 拖动排序的落点：插到 `anchor` 的哪一侧。
 *
 * 用「锚点 + 侧」而不是像素坐标：坐标在插入位变化时会跟着抖，
 * 而锚点只在跨过某张标签的中线时才变一次，天然稳定。
 */
interface DropTarget {
  anchor: string;
  where: 'before' | 'after';
}

/** 一帧的落点计算结果。全部来自「读」——不含任何写操作，见 `beginDrag` 里的 `probe()`。 */
interface Probe {
  /** 落点；`null` = 这帧没有可放的位置（压在别的区上 / 没有同区标签） */
  target: DropTarget | null;
  /** 浮标该画在哪条竖线上（视口 x 坐标）；`null` = 不画 */
  seamX: number | null;
  /** 指针压在对面的区上（要显式拒绝） */
  blocked: boolean;
  /** 这一帧该横向滚多少（px/帧），`0` = 不在边缘或已到头 */
  scrollDx: number;
}

/** 启拖阈值。小于它仍按点击处理 —— 否则轻点切换标签会失灵。 */
const DRAG_THRESHOLD = 4;

/**
 * 边缘自动滚。
 *
 * 原来的实现把「滚多少」挂在 `pointermove` 上：指针停住就停滚，想滚到最右边得一直
 * 抖鼠标。现在改成 rAF 每帧滚一次，速度按「贴边有多深」在 `MIN`~`MAX` 之间插值 ——
 * 蹭到边缘是慢移，压到底是一屏一屏地赶，和浏览器里拖标签的手感一致。
 */
const AUTOSCROLL_ZONE = 32;
const AUTOSCROLL_MIN = 2;
const AUTOSCROLL_MAX = 12;

/** 落点浮标：3px 宽，比标签条上下各探出 3px（像一枚插进缝里的书签）。 */
const SEAM_W = 3;
const SEAM_OVERHANG = 3;

/**
 * 溢出渐隐的两侧开关（v1.2.10 · 方案 C 动态双侧，规则见 `styles.css` 的 `.rt-scroll`）。
 *
 * 只在「那一侧还有被藏住的标签」时给 `.rt-scroll` 挂 `.can-left` / `.can-right`
 * （CSS 里分别对应 `--fl` / `--fr` 的渐隐宽度）；两侧都到头就都撤掉，边缘恢复锐利。
 * 直接切 class 不走 React state：滚动时每帧都会调，走 state 等于每帧重渲整条标签条。
 * 阈值 1px 吸收亚像素取整（scrollLeft / clientWidth 可能是小数）。
 */
function syncScrollFades(el: HTMLElement): void {
  // 浏览器会把 scrollLeft 夹在 [0, max] 内；测试环境（jsdom）不做钳制，会读出负数
  // （「激活标签自动可见」里那段减法造成），先夹一下再判，避免把负偏移误判成「右侧还有内容」
  const left = Math.max(0, el.scrollLeft);
  const canLeft = left > 1;
  const canRight = left + el.clientWidth < el.scrollWidth - 1;
  el.classList.toggle('can-left', canLeft);
  el.classList.toggle('can-right', canRight);
}

/** 右键菜单的挂载状态（位置 + 命中的标签）。 */
interface CtxState {
  x: number;
  y: number;
  path: string;
}

export function RepoTabs(): ReactElement {
  const openTabs = useAppStore((state) => state.openTabs);
  const activeTab = useAppStore((state) => state.activeTab);
  const tabMeta = useAppStore((state) => state.tabMeta);
  const groups = useAppStore((state) => state.groups);
  const repo = useAppStore((state) => state.repo);
  // 非激活标签的「未推送提交数」只能从这里拿：`repo` 只镜像当前标签
  const perRepo = useAppStore((state) => state.perRepo);
  const overlay = useAppStore((state) => state.overlay);
  const switchTab = useAppStore((state) => state.switchTab);
  const openLazyTab = useAppStore((state) => state.openLazyTab);
  const closeTab = useAppStore((state) => state.closeTab);
  const setOverlay = useAppStore((state) => state.setOverlay);

  const addRef = useRef<HTMLButtonElement | null>(null);
  /** 滚动区（`.rt-scroll`）：滚轮映射与「激活标签自动可见」都挂在它上面。 */
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [ctx, setCtx] = useState<CtxState | null>(null);
  /**
   * 关掉弹窗后要把焦点还给谁。
   *
   * 别名 / 新建分组两个弹窗都从右键菜单里打开，菜单一关焦点就落到 `body` 上了 ——
   * 键盘用户再想回到那张标签得从头 Tab 一遍（可访问性要求「关闭后焦点回到触发标签」）。
   * 目标直接取自 `overlay.path`：弹窗自己知道自己改的是哪个标签，不必再造一个状态。
   */
  const focusBackRef = useRef<string | null>(null);

  const menuOpen = overlay === 'repoMenu';

  // 弹窗关闭（overlay 变回 null）后把焦点还给触发的那张标签
  useEffect(() => {
    if (
      typeof overlay === 'object' &&
      overlay !== null &&
      (overlay.kind === 'tabAlias' || overlay.kind === 'tabGroup')
    ) {
      focusBackRef.current = overlay.path;
      return;
    }
    if (overlay !== null) {
      return;
    }
    const path = focusBackRef.current;
    if (path === null) {
      return;
    }
    focusBackRef.current = null;
    document.querySelector<HTMLElement>(`[data-tab="${CSS.escape(path)}"]`)?.focus();
  }, [overlay]);

  const visual = visualOrder(openTabs, tabMeta, groups);
  const fixed = visual.filter((path) => zoneOf(path, tabMeta, groups).kind === 'fixed');
  const rest = visual.filter((path) => zoneOf(path, tabMeta, groups).kind !== 'fixed');
  /**
   * 滚动区的渲染分段：未分组标签各自成段，同组连续标签合成一段（v0.1.0 分组连块）。
   *
   * 分组靠**组内 0 间距 / 组间留白**表达，所以必须有这层容器；`visualOrder` 的分组
   * 天然连续，切段只是顺序扫一遍（`segmentsOf`）。容器只负责间距和 `--gc`，
   * 不参与点击 / 焦点逻辑 —— 所有手势仍绑在 `.rt` 上，别在这里再挂事件。
   */
  const segments = segmentsOf(rest, tabMeta, groups);

  /**
   * 激活的标签必须自己滚进可视区。
   *
   * 标签一多，切到的仓库很可能在滚动区外面（右键菜单、`+` 菜单、懒加载、快捷键都会改
   * `activeTab`）—— 切完看不见自己在哪，是最容易被当成「没切成」的那类 bug。
   * 不用 `scrollIntoView`：它会连带滚动祖先（含窗口），只按滚动区自己的矩形算偏移。
   */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null || activeTab === null) {
      return;
    }
    const node = el.querySelector<HTMLElement>(`[data-tab="${CSS.escape(activeTab)}"]`);
    if (node === null) {
      return;
    }
    const strip = el.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const pad = 8;
    if (box.left < strip.left + pad) {
      el.scrollLeft -= strip.left + pad - box.left;
    } else if (box.right > strip.right - pad) {
      el.scrollLeft += box.right - (strip.right - pad);
    }
    // 滚完立刻同步两侧渐隐：不等异步的 scroll 事件，避免闪一帧「该淡的没淡」
    syncScrollFades(el);
  }, [activeTab]);

  /**
   * 两侧渐隐跟随滚动位置 / 可视宽度变化（v1.2.10 · 方案 C）。
   *
   * 依赖 `openTabs` / `tabMeta` / `groups`：标签增删、改名、分组都可能改变内容宽度，
   * 而滚动事件只在滚动时来 —— 内容刚被塞到溢出、用户还没滚时，右侧就该先淡起来。
   * `ResizeObserver` 兜住窗口缩放 / 固定区变宽这种容器尺寸变化。
   */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null) {
      return;
    }
    const sync = (): void => {
      syncScrollFades(el);
    };
    sync();
    el.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('resize', sync);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    observer?.observe(el);
    return () => {
      el.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
      observer?.disconnect();
    };
  }, [openTabs, tabMeta, groups]);

  /* ------------------------------ 拖动排序 ------------------------------ */
  /*
   * 交互层在 v1.2.8 整体重写，三条约束缺一条就会退化回「拖起来发滞 / 看不清拖到哪」：
   *
   * 1. **一帧只算一次**：`pointermove` 只把最新坐标塞进闭包里的 `pending`，真正的
   *    计算在 `requestAnimationFrame` 里做。高轮询鼠标一秒能派 1000 个 `pointermove`，
   *    按事件算落点等于一秒重排一千次 —— 事件再多，屏幕也只有 60 帧。
   * 2. **先读后写**：一帧里先量完所有标签的矩形（纯读），再写浮层的 `transform`。
   *    反过来的话，每次 `getBoundingClientRect()` 都要为「上一行刚写进去的 transform」
   *    做一次同步样式计算 + 布局，一秒几百次强制重排 —— 这才是「不跟手」的机械原因，
   *    不是 DOM 查询太慢。
   * 3. **落点是一枚不参与布局的浮标**（`.rt-seam`），不再靠撑开间距表达：
   *    撑间距会让整条标签条重排、被拖的标签从指针底下溜走；浮标 `position: fixed` +
   *    只写 `transform`，既不动任何标签的位置，又因为 `z-index: 215 >` 浮层的 `200`
   *    而**永远画在被拖的浮层上面**。这一条正是「看不清拖到哪」的解法 ——
   *    原来那两条 2px 插入线画在两张标签之间的缝里，而浮层的边缘恰好压在那条缝上，
   *    越接近落点越看不见。
   */

  const moveTab = useAppStore((state) => state.moveTab);
  /**
   * 正在拖的标签。
   *
   * 只留渲染真正要用的两个字段：`path` 决定哪张标签降透明，`blocked` 决定整条容器
   * 换 `not-allowed` 光标。**落点不进 state** —— 浮标与浮层都是每帧直接写 DOM，
   * 走 state 等于每跨过一条中线就重渲染一次整条标签条。
   */
  const [drag, setDrag] = useState<{ path: string; blocked: boolean } | null>(null);
  /**
   * 松手后紧跟着的那次 click 要吞掉，否则会被当成「切到这张标签」。
   *
   * 存的是**置位时刻**而不是布尔：松手落点不在标签上时（空白条 / 拖动区边缘），
   * 浏览器把 click 派给最近的公共祖先，标签自己的 `onClick` 根本不会执行，
   * 布尔标记就没人复位 —— 下一次正常点击会被无声吞掉一次。带时间戳自过期，
   * 不依赖「谁来回调这个标记」。
   */
  const swallowClickAtRef = useRef(0);
  /** 超过这个窗口的 click 不再是「拖动的副产品」。 */
  const SWALLOW_CLICK_MS = 250;
  /**
   * 收掉当前拖动的句柄。
   *
   * 拖到一半标签条被卸载（切仓库 / 进冲突视图）时，`pointermove` 还挂在 window 上、
   * `body.is-tab-dragging` 与浮层也都还在：窗口会一直停在「抓着东西」的手感里。
   * 同 `usePaneResize` 的清理。
   */
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  /**
   * 指针按下：先只记起点，位移超过阈值才真进入拖动。
   *
   * 阈值不能省 —— 标签的 `role="tab"` 要能靠单击切换，4px 以内一律当点击。
   */
  const beginDrag = (path: string, event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) {
      return;
    }
    const zone = zoneOf(path, tabMeta, groups);
    // 固定区的顺序由 `pin` 决定，改 `openTabs` 对它无效 —— 第一步不做，直接不接
    if (zone.kind === 'fixed') {
      return;
    }
    // 上一次拖动没收干净（理论上不会）时先收掉，避免两套监听同时活着
    cleanupRef.current?.();

    const startX = event.clientX;
    const startY = event.clientY;
    const tile = event.currentTarget;
    const box = tile.getBoundingClientRect();
    /*
     * 抓取点相对标签左上角的偏移。浮层按它定位，指针才不会「跳」到标签正中 ——
     * 把手放在哪儿，标签就还在哪儿，这是「跟手」的全部含义。
     */
    const grabX = event.clientX - box.left;
    const grabY = event.clientY - box.top;

    let ghost: HTMLElement | null = null;
    let seam: HTMLElement | null = null;
    /** 浮标顶边（视口坐标）：标签条本身不动，激活时量一次就够 */
    let seamTop = 0;
    let active = false;
    /** 最新指针坐标。`pointermove` 只写它，读它的是下一帧。 */
    let pending: { x: number; y: number } | null = null;
    /** 最近一帧的指针位置（指针停住时，自动滚仍要按它算） */
    let lastX = startX;
    let lastY = startY;
    /** 最近一帧算出的落点（松手时提交它） */
    let live: DropTarget | null = null;
    /** 最近一帧的自动滚速度；`0` = 不在边缘，帧里可以整段跳过 */
    let scrollDx = 0;
    /** 最近一帧的「落点被拒」，只在翻转时才通知 React 换光标 */
    let blockedNow = false;
    /** 已排的帧句柄，`0` = 没排 */
    let frame = 0;

    /**
     * 量一帧的落点。**只读**：不改样式、不改 state、不滚。
     *
     * 一趟扫完所有标签，每张只取一次矩形；同区收进 `boxes`，别区只判「指针压没压上」。
     * 旧实现分两趟（`some` 判越区 + `find` 找插入点）把同一个矩形读了两遍，中间还夹着
     * 一个 `peers.includes()` 的 O(n²) 查找。
     */
    const probe = (clientX: number): Probe => {
      const scroll = scrollRef.current;
      if (scroll === null) {
        return { target: null, seamX: null, blocked: false, scrollDx: 0 };
      }
      const boxes: { path: string; left: number; right: number; prevRight: number | null }[] = [];
      let blocked = false;
      /** 前一张（**含被拖的那张**）的右缘：浮标要落在两张之间的缝正中 */
      let prevRight: number | null = null;
      for (const el of scroll.querySelectorAll<HTMLElement>('[data-tab]')) {
        const other = el.dataset.tab;
        if (other === undefined) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (!sameRepo(other, path)) {
          if (!sameZone(zoneOf(other, tabMeta, groups), zone)) {
            // 指针压在某张别的区的标签上 → 明确拒绝（不画浮标，指针带 not-allowed）
            if (clientX >= rect.left && clientX <= rect.right) {
              blocked = true;
            }
            prevRight = rect.right;
            continue;
          }
          boxes.push({ path: other, left: rect.left, right: rect.right, prevRight });
        }
        /*
         * 被拖的那张也要过一遍这一行：它是 DOM 里真实存在的一张，浮标算「缝在哪」时
         * 必须把它当左边那张（否则插到自己原位前后时，浮标会贴在邻标签的边线上）。
         */
        prevRight = rect.right;
      }

      /*
       * 落点：「第一个中线在指针右边」的标签 → 插在它前面；都不过 → 插在末尾。
       * 浮标落在这条缝的**正中**（用左右两张的真实边缘算），组内 0 间距也对得上；
       * 左侧没有邻标签（它是整条的第一张）就贴它自己的左缘。
       */
      let target: DropTarget | null = null;
      let seamX: number | null = null;
      for (let i = 0; i < boxes.length; i += 1) {
        const hit = boxes[i];
        if (hit === undefined || clientX >= (hit.left + hit.right) / 2) {
          continue;
        }
        target = { anchor: hit.path, where: 'before' };
        seamX = hit.prevRight === null ? hit.left : (hit.prevRight + hit.left) / 2;
        break;
      }
      if (target === null) {
        const last = boxes[boxes.length - 1];
        if (last !== undefined) {
          target = { anchor: last.path, where: 'after' };
          seamX = last.right;
        }
      }
      if (blocked) {
        // 压在对面的区上：不接，浮标一起收掉 —— 半截提示比没有提示更让人糊涂
        target = null;
        seamX = null;
      }

      /*
       * 边缘自动滚的方向与速度。越贴边滚得越快；已经到头的方向返回 0，
       * 免得空转（`scrollLeft` 到顶再减就是个无效写，还会让下一帧多一次布局）。
       */
      const strip = scroll.getBoundingClientRect();
      let dx = 0;
      if (clientX < strip.left + AUTOSCROLL_ZONE) {
        if (scroll.scrollLeft > 0) {
          const depth = Math.min((strip.left + AUTOSCROLL_ZONE - clientX) / AUTOSCROLL_ZONE, 1);
          dx = -Math.round(AUTOSCROLL_MIN + (AUTOSCROLL_MAX - AUTOSCROLL_MIN) * depth);
        }
      } else if (
        clientX > strip.right - AUTOSCROLL_ZONE &&
        scroll.scrollLeft < scroll.scrollWidth - scroll.clientWidth - 1
      ) {
        const depth = Math.min((clientX - (strip.right - AUTOSCROLL_ZONE)) / AUTOSCROLL_ZONE, 1);
        dx = Math.round(AUTOSCROLL_MIN + (AUTOSCROLL_MAX - AUTOSCROLL_MIN) * depth);
      }
      return { target, seamX, blocked, scrollDx: dx };
    };

    /** 挂浮层与浮标。**只在跨过阈值这一下建一次**，之后每帧只写 `transform`。 */
    const activate = (x: number, y: number): void => {
      active = true;
      /*
       * 跟手的浮层：cloneNode + `position: fixed`。
       *
       * 不走 React state —— 每帧 setState 会把整条标签条重渲染一遍，而这里要的只是
       * 「一张图跟着手走」。原地那张 meanwhile 由 `.is-dragging` 变淡，表示「它原本在这儿」。
       *
       * 摘掉 `tabindex` / `role` 再挂：不然无障碍树里会多出一张不存在的「标签」。
       */
      ghost = tile.cloneNode(true) as HTMLElement;
      ghost.classList.add('rt-ghost');
      ghost.setAttribute('aria-hidden', 'true');
      ghost.removeAttribute('tabindex');
      ghost.removeAttribute('role');
      ghost.style.width = `${box.width}px`;
      ghost.style.height = `${box.height}px`;
      ghost.style.transform = `translate3d(${x - grabX}px, ${y - grabY}px, 0)`;
      document.body.appendChild(ghost);

      const strip = scrollRef.current?.getBoundingClientRect();
      if (strip !== undefined) {
        seamTop = strip.top - SEAM_OVERHANG;
        seam = document.createElement('div');
        seam.className = 'rt-seam';
        seam.setAttribute('aria-hidden', 'true');
        seam.style.height = `${strip.height + SEAM_OVERHANG * 2}px`;
        seam.style.opacity = '0';
        document.body.appendChild(seam);
      }

      // 整窗换成抓取光标：拖到内容区上也得还是「抓着东西」
      document.body.classList.add('is-tab-dragging');
      // 拖动中指针会划过一串标签，每个 `mouseover` 都在排一颗 480ms 后的气泡 —— 全压掉
      suppressTip(true);
      setDrag({ path, blocked: false });
    };

    /**
     * 一帧的全部工作，顺序是「先读，再写」。
     *
     * `probe()` 必须跑在任何一次样式写之前：否则写进浮层的 `transform` 会让下一次
     * 量矩形变成一次强制布局，一秒钟几百次。
     */
    const tick = (): void => {
      frame = 0;
      if (!active) {
        return;
      }
      const point = pending;
      pending = null;
      /*
       * 指针没动、也不在边缘：这一帧什么都不用做。
       * 循环不退出 —— 指针压在边缘上按住不动，也要一直滚。
       */
      if (point === null && scrollDx === 0) {
        frame = window.requestAnimationFrame(tick);
        return;
      }
      if (point !== null) {
        lastX = point.x;
        lastY = point.y;
      }

      // —— 读 ——
      const result = probe(lastX);
      scrollDx = result.scrollDx;
      live = result.target;

      // —— 写（都不引发布局，只动合成层）——
      if (ghost !== null && point !== null) {
        ghost.style.transform = `translate3d(${lastX - grabX}px, ${lastY - grabY}px, 0)`;
      }
      if (seam !== null) {
        if (result.seamX === null) {
          seam.style.opacity = '0';
        } else {
          seam.style.opacity = '1';
          seam.style.transform = `translate3d(${result.seamX - SEAM_W / 2}px, ${seamTop}px, 0)`;
        }
      }
      // 自动滚放在所有测量之后：它会让布局变脏，而这一帧已经没有别的「读」了
      if (result.scrollDx !== 0) {
        const scroll = scrollRef.current;
        if (scroll !== null) {
          scroll.scrollLeft += result.scrollDx;
        }
      }
      // 只有「落点被拒」翻转时才通知 React —— 换的是光标，落点本身不进 state
      if (result.blocked !== blockedNow) {
        blockedNow = result.blocked;
        setDrag({ path, blocked: blockedNow });
      }

      frame = window.requestAnimationFrame(tick);
    };

    const onMove = (moveEvent: PointerEvent): void => {
      if (!active) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < DRAG_THRESHOLD) {
          return;
        }
        activate(moveEvent.clientX, moveEvent.clientY);
      }
      pending = { x: moveEvent.clientX, y: moveEvent.clientY };
      // 只负责「叫醒下一帧」，坐标已经交出去了；连派的 1000 个事件只会排一次帧
      if (frame === 0) {
        frame = window.requestAnimationFrame(tick);
      }
    };

    const finish = (commit: boolean): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onCancel);
      if (frame !== 0) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      }
      ghost?.remove();
      ghost = null;
      seam?.remove();
      seam = null;
      document.body.classList.remove('is-tab-dragging');
      suppressTip(false);
      cleanupRef.current = null;
      /*
       * 快速甩一下就松手时，最后一帧还没跑到（`pending` 里还压着坐标），
       * 直接读 `live` 会拿到上一帧的落点、甚至空值 —— 补算一次再提交。
       */
      if (commit && pending !== null) {
        live = probe(pending.x).target;
      }

      const target = live;
      const moved = active;
      live = null;
      pending = null;
      active = false;
      if (moved) {
        setDrag(null);
        /*
         * 只要真拖过，就吞掉紧接着的那次 click —— **不管有没有提交**。
         * 拖到空白处 / 拖到别的区放手时用户并不想切标签，而 pointerup 之后浏览器
         * 照样会派一次 click。
         */
        swallowClickAtRef.current = Date.now();
      }
      if (!commit || !moved || target === null) {
        return;
      }
      moveTab(path, target.anchor, target.where);
    };

    const onUp = (): void => {
      finish(true);
    };
    /** Esc 放弃、系统收回指针（`pointercancel`）、窗口失焦：都按「不提交」收尾。 */
    const onCancel = (): void => {
      finish(false);
    };
    const onKey = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key === 'Escape') {
        finish(false);
      }
    };

    cleanupRef.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onCancel);
      if (frame !== 0) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      }
      ghost?.remove();
      seam?.remove();
      document.body.classList.remove('is-tab-dragging');
      suppressTip(false);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', onCancel);
  };

  /**
   * 同区内挪一格（Alt+←/→）。
   *
   * 与拖动、右键菜单走同一个 `moveTab`：一处实现，三条入口。
   * 到头了就什么都不做 —— 不弹 toast，键盘操作里「按了没反应」比「弹一个提示」安静。
   */
  const nudge = (path: string, delta: -1 | 1): void => {
    const zone = zoneOf(path, tabMeta, groups);
    if (zone.kind === 'fixed') {
      return;
    }
    const peers = visual.filter((tab) => sameZone(zoneOf(tab, tabMeta, groups), zone));
    const target = peers[peers.indexOf(path) + delta];
    if (target !== undefined) {
      moveTab(path, target, delta < 0 ? 'before' : 'after');
    }
  };

  /**
   * 竖向滚轮映射成横向滚动。
   *
   * Windows 鼠标只有竖轮（横滚要按 Shift），而标签条本身没有纵向可滚的内容 ——
   * 不映射的话，溢出之后滑轮完全没反应。触控板双指横滑自带 `deltaX`，直接放行。
   *
   * v0.4.5：判定挪进 `lib/hscroll.ts` —— 对比窗口的标签条（`.diff-tabs`）要同一套规则，
   * 「溢出阈值 / 触控板 `deltaX` / `deltaMode` 折算」三条只写一遍，两处不会走偏。
   */
  const onStripWheel = (event: ReactWheelEvent<HTMLDivElement>): void => {
    const el = scrollRef.current;
    if (el !== null) {
      wheelToScrollX(el, event);
    }
  };

  const renderTab = (path: string): ReactElement => {
    const on = path === activeTab;
    const meta = tabMeta[path];
    // 跨重启恢复出来的标签只有元信息：`loaded=false` 表示数据片还没拉
    const loaded = meta?.loaded !== false;
    const loading = meta?.loading === true;
    const fallbackName = on && repo !== null ? repo.name : (meta?.name ?? baseName(path));
    const alias = meta?.alias ?? null;
    const name = alias ?? fallbackName;
    const pin = meta?.pin ?? null;
    const zone: TabZone = zoneOf(path, tabMeta, groups);

    // 色条只在「分组区里的非固定标签」上出现（color 由 zoneOf 给出，0..5 循环复用）
    const color = zone.kind === 'group' ? zone.color : null;

    /*
     * 悬浮提示里的两个「个数」（2026-12-14）。
     *
     * - 未提交文件：`tabMeta.changeCount` 对激活 / 非激活都一样准 —— 它由 `applyStatus`
     *   和 `saveCurrent` 两条路同步维护，不必再单独读 `status`（少一个订阅，也就少一次
     *   全标签条重渲染）；
     * - 未推送提交：只有激活标签的 `repo.ahead` 是实时的，其余标签在上次切走时存进了
     *   `perRepo[path].data.repo`。`null` = 没有上游（数字没有意义）→ 按 0 处理。
     *
     * 为 0 的那一项不占行：只有真正有东西时才在提示里加一行，两个都干净就只剩路径。
     */
    const changeCount = meta?.changeCount ?? 0;
    const ahead = on ? (repo?.ahead ?? 0) : (perRepo[path]?.data.repo?.ahead ?? 0);
    const counts: string[] = [];
    if (loaded && changeCount > 0) {
      counts.push(`${changeCount} 个未提交文件`);
    }
    if (loaded && ahead > 0) {
      counts.push(`${ahead} 个未推送提交`);
    }

    /*
     * 拖动中：自己降透明（CSS 只降内容、不降底色，见 styles.css），表示「它原本在这儿」。
     * 落点**不在这张标签上表达** —— 那枚浮标（`.rt-seam`）是挂在 body 上的独立层，
     * 见文件上半段「拖动排序」那三条约束。
     */
    const dragging = drag !== null && sameRepo(drag.path, path);

    return (
      <div
        key={path}
        className={`rt ${on ? 'is-on' : ''} ${loaded ? '' : 'is-pending'} ${
          loading ? 'is-loading' : ''
        } ${pin !== null ? 'is-pinned' : ''}${dragging ? ' is-dragging' : ''}`}
        role="tab"
        aria-selected={on}
        tabIndex={0}
        data-tab={path}
        data-loaded={loaded ? '1' : '0'}
        data-pinned={pin !== null ? '1' : '0'}
        data-zone={zone.kind}
        data-color={color === null ? undefined : String(color)}
        data-group={zone.kind === 'group' ? zone.name : undefined}
        /*
         * 主行放**标签上显示的那个名字**（别名优先），说明行放完整路径 + 加载状态：
         * 路径塞进主行会把 280px 的气泡撑满两行，一眼看不出「这是哪个仓库」。
         * 这个元素自带 `onPointerDown`（拖拽换位）—— `tip()` 只注入鼠标 / 焦点
         * 五种 handler，不含 `onPointerDown`，spread 不会盖掉拖拽
         * （见 `Tooltip.tsx` 顶部「关于 onPointerDown」）。
         */
        {...tip({
          title: name,
          // 说明行第一行仍是完整路径（或未加载提示），两个计数各占一行，读起来不挤
          desc: [loaded ? path : `${path}（未加载，点击打开）`, ...counts].join('\n'),
        })}
        onPointerDown={(event) => {
          beginDrag(path, event);
        }}
        onClick={() => {
          // 拖动刚结束：这一次 click 是 pointerup 的副产品，不能当成「切到这张标签」
          if (Date.now() - swallowClickAtRef.current < SWALLOW_CLICK_MS) {
            swallowClickAtRef.current = 0;
            return;
          }
          // 未加载的标签走懒加载（会先 open_repo 再激活）
          if (!loaded) {
            void openLazyTab(path);
            return;
          }
          switchTab(path);
        }}
        onKeyDown={(event) => {
          /*
           * Alt+←/→：同区内挪一格。挂在标签自身上而不是全局热键 ——
           * 全局会抢掉编辑器里「按词移动」这类原生绑定。
           */
          if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
            event.preventDefault();
            nudge(path, event.key === 'ArrowLeft' ? -1 : 1);
            return;
          }
          // 标签是 `role="tab"` 且可聚焦：Enter / Space 等价于点击（键盘用户的唯一切换入口）
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (!loaded) {
              void openLazyTab(path);
              return;
            }
            switchTab(path);
          }
        }}
        onContextMenu={(event) => {
          // 右键**不切换**激活标签、不触发加载（CTX-01④）
          event.preventDefault();
          event.stopPropagation();
          setCtx({ x: event.clientX, y: event.clientY, path });
        }}
      >
        {pin !== null ? <IconPin className="rt-pin" /> : null}
        <span className="rt-name">{name}</span>
        {loading ? <span className="rt-veil" aria-hidden="true" /> : null}
        {showsCloseButton(openTabs.length, pin) ? (
          <button
            className="rt-x"
            type="button"
            {...tipIcon('关闭标签', `关闭标签 ${name}`)}
            onClick={(event) => {
              event.stopPropagation();
              closeTab(path);
            }}
          >
            <IconClose />
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <>
      <div className="repotabs" role="tablist" aria-label="已打开的仓库">
        {/* 固定区：不参与横向滚动；>4 张时自身可滚（PIN-02） */}
        {fixed.length > 0 ? (
          <div className="rt-fixed" data-region="fixed">
            {fixed.map(renderTab)}
          </div>
        ) : null}
        <div
          className={`rt-scroll${drag === null ? '' : drag.blocked ? ' is-drag-blocked' : ' is-dragging'}`}
          data-region="scroll"
          ref={scrollRef}
          onWheel={onStripWheel}
        >
          {segments.map((seg) =>
            seg.kind === 'group' ? (
              <div
                key={`grp:${seg.name}`}
                className="rt-grp"
                // 纯布局容器：`role="tablist"` 的子级必须是 tab，这层要透传掉，
                // 否则读屏会把分组当成 tablist 与 tab 之间的一道语义屏障
                role="presentation"
                data-group={seg.name}
                // 组色写进自定义属性：`--gc` 由子标签的底色 / 分隔线共用，色号从 `zoneOf()` 来
                style={{ '--gc': `var(--tag-g${seg.color})` } as CSSProperties}
              >
                {seg.paths.map(renderTab)}
              </div>
            ) : (
              renderTab(seg.path)
            ),
          )}
        </div>
        {/*
          `+` 放在两个区**外面**：它必须位置恒定（T-02②）。
          放进 `.rt-scroll` 里会跟着标签一起滚走 —— 开满 8 张时用户就找不到它了。
        */}
        <button
          ref={addRef}
          className="rt-add"
          type="button"
          data-menu-anchor=""
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          {...tipIcon('打开其他仓库')}
          onClick={() => {
            setOverlay(menuOpen ? null : 'repoMenu');
          }}
        >
          <IconPlus />
        </button>
      </div>
      {menuOpen ? <RepoMenu anchor={addRef} /> : null}
      {ctx !== null ? (
        <TabContextMenu
          x={ctx.x}
          y={ctx.y}
          path={ctx.path}
          onClose={() => {
            setCtx(null);
          }}
        />
      ) : null}
    </>
  );
}
