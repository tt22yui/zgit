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
import { tip, tipIcon } from './Tooltip';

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

/** 启拖阈值。小于它仍按点击处理 —— 否则轻点切换标签会失灵。 */
const DRAG_THRESHOLD = 4;

/** 指针离滚动区边缘多近开始自动滚、每次滚多少（简化版：跟着 pointermove 走）。 */
const AUTOSCROLL_ZONE = 24;
const AUTOSCROLL_STEP = 8;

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
  const perRepo = useAppStore((state) => state.perRepo);
  const groups = useAppStore((state) => state.groups);
  const repo = useAppStore((state) => state.repo);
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
  }, [activeTab]);

  /**
   * 竖向滚轮映射成横向滚动。
   *
   * Windows 鼠标只有竖轮（横滚要按 Shift），而标签条本身没有纵向可滚的内容 ——
   * 不映射的话，溢出之后滑轮完全没反应。触控板双指横滑自带 `deltaX`，直接放行。
   */
  /* ------------------------------ 拖动排序 ------------------------------ */

  const moveTab = useAppStore((state) => state.moveTab);
  /**
   * 正在拖的标签 + 当前落点。
   *
   * 只放渲染要用的字段：`zone` / 起点坐标留在闭包里，不进 state ——
   * 每帧写一次 state 会把整条标签条重渲染，而拖动只关心「落点变没变」。
   */
  const [drag, setDrag] = useState<{ path: string; target: DropTarget | null; blocked: boolean } | null>(
    null,
  );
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
  /** 最新落点（松手时读它，避免闭包读旧值） */
  const targetRef = useRef<DropTarget | null>(null);
  /**
   * 上一次**真正渲染出来**的拖动状态。
   *
   * 用它挡掉「指针动了但落点没变」的那些 setState —— 不挡的话每次 pointermove 都会
   * 让整条标签条重渲染（10 张标签 × renderTab 全跑一遍），60fps 下直接吃掉一帧的预算，
   * 表现出来就是「拖起来发滞、不跟手」。
   */
  const dragViewRef = useRef<{ path: string; target: DropTarget | null; blocked: boolean } | null>(
    null,
  );

  /**
   * 按指针算落点。
   *
   * 只看**同区**的标签：`sameZone` 判不过就一律不接，并且把 `blocked` 置上 ——
   * 「拖到别的组上什么都不发生」是最让人困惑的反馈，必须显式拒绝。
   */
  const updateTarget = (clientX: number, zone: TabZone, dragged: string): void => {
    const scroll = scrollRef.current;
    if (scroll === null) {
      return;
    }
    const tiles = [...scroll.querySelectorAll<HTMLElement>('[data-tab]')].filter(
      (el) => el.dataset.tab !== undefined && !sameRepo(el.dataset.tab, dragged),
    );
    const peers = tiles.filter((el) =>
      sameZone(zoneOf(el.dataset.tab as string, tabMeta, groups), zone),
    );

    // 指针压在某张别的区的标签上 → 明确拒绝（不画线，指针带 not-allowed）
    const overOther = tiles.some((el) => {
      if (peers.includes(el)) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return clientX >= rect.left && clientX <= rect.right;
    });

    let next: DropTarget | null = null;
    if (peers.length > 0) {
      // 第一个「中线在指针右边」的标签，就是插入点；都不过就是整段末尾
      const first = peers.find((el) => {
        const rect = el.getBoundingClientRect();
        return clientX < rect.left + rect.width / 2;
      });
      if (first !== undefined) {
        next = { anchor: first.dataset.tab as string, where: 'before' };
      } else {
        const last = peers[peers.length - 1] as HTMLElement;
        next = { anchor: last.dataset.tab as string, where: 'after' };
      }
    }

    const resolved = overOther ? null : next;
    targetRef.current = resolved;
    const prev = dragViewRef.current;
    if (
      prev === null ||
      prev.path !== dragged ||
      prev.blocked !== overOther ||
      prev.target?.anchor !== resolved?.anchor ||
      prev.target?.where !== resolved?.where
    ) {
      const view = { path: dragged, target: resolved, blocked: overOther };
      dragViewRef.current = view;
      setDrag(view);
    }

    // 边缘自动滚：跟着指针走，不做 rAF 常驻循环（指针停住就不滚，够用且省电）
    const box = scroll.getBoundingClientRect();
    if (clientX < box.left + AUTOSCROLL_ZONE) {
      scroll.scrollLeft -= AUTOSCROLL_STEP;
    } else if (clientX > box.right - AUTOSCROLL_ZONE) {
      scroll.scrollLeft += AUTOSCROLL_STEP;
    }
  };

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
    const startX = event.clientX;
    const startY = event.clientY;
    const tile = event.currentTarget;
    const box = tile.getBoundingClientRect();
    /*
     * 抓取点相对标签左上角的偏移。浮层按它定位，鼠标才不会「跳」到标签正中 ——
     * 把手放在哪儿，标签就还在哪儿，这是「跟手」的全部含义。
     */
    const grabX = event.clientX - box.left;
    const grabY = event.clientY - box.top;
    let ghost: HTMLElement | null = null;
    let active = false;

    const onMove = (moveEvent: PointerEvent): void => {
      if (!active) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < DRAG_THRESHOLD) {
          return;
        }
        active = true;
        /*
         * 跟手的浮层：cloneNode + `position: fixed`，之后每帧只写 `transform`。
         *
         * 不走 React state —— 每帧 setState 会把整条标签条重渲染一遍，而这里
         * 要的只是「一张图跟着手走」。原地那张 meanwhile 由 `.is-dragging` 变淡，
         * 表示「它原本在这儿」。
         */
        ghost = tile.cloneNode(true) as HTMLElement;
        ghost.classList.add('rt-ghost');
        ghost.style.width = `${box.width}px`;
        ghost.style.height = `${box.height}px`;
        ghost.style.transform = `translate3d(${box.left}px, ${box.top}px, 0)`;
        document.body.appendChild(ghost);
      }
      if (ghost !== null) {
        ghost.style.transform = `translate3d(${moveEvent.clientX - grabX}px, ${moveEvent.clientY - grabY}px, 0)`;
      }
      updateTarget(moveEvent.clientX, zone, path);
    };

    const finish = (commit: boolean): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('keydown', onKey);
      ghost?.remove();
      ghost = null;
      dragViewRef.current = null;
      const target = targetRef.current;
      targetRef.current = null;
      setDrag(null);
      if (!commit || !active || target === null) {
        return;
      }
      swallowClickAtRef.current = Date.now();
      moveTab(path, target.anchor, target.where);
    };

    const onUp = (): void => {
      finish(true);
    };
    const onKey = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key === 'Escape') {
        finish(false);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('keydown', onKey);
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
    /*
     * 版本库类型（v0.4.11）：标签条里 git 与 svn 混排，光看目录名分不出谁是谁。
     * 激活标签以 `repo.vcs` 为准，其余标签读各自的数据片；**未加载的标签没有数据**
     * （`perRepo[path]` 还没有快照）→ 不打标，等它加载完自然出现，不猜。
     */
    const vcs = (on ? repo?.vcs : perRepo[path]?.data.repo?.vcs) ?? null;
    const isSvnTab = vcs === 'svn';

    // 色条只在「分组区里的非固定标签」上出现（color 由 zoneOf 给出，0..5 循环复用）
    const color = zone.kind === 'group' ? zone.color : null;

    // 拖动中：自己降透明（CSS 只降内容、不降底色，见 styles.css），落点画插入线
    const dragging = drag !== null && sameRepo(drag.path, path);
    const dropSide =
      drag !== null && drag.target !== null && sameRepo(drag.target.anchor, path)
        ? drag.target.where === 'before'
          ? ' is-drop-before'
          : ' is-drop-after'
        : '';

    return (
      <div
        key={path}
        className={`rt ${on ? 'is-on' : ''} ${loaded ? '' : 'is-pending'} ${
          loading ? 'is-loading' : ''
        } ${pin !== null ? 'is-pinned' : ''}${dragging ? ' is-dragging' : ''}${dropSide}`}
        role="tab"
        aria-selected={on}
        tabIndex={0}
        data-tab={path}
        data-loaded={loaded ? '1' : '0'}
        data-pinned={pin !== null ? '1' : '0'}
        data-vcs={isSvnTab ? 'svn' : undefined}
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
          desc: loaded ? path : `${path}（未加载，点击打开）`,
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
        {isSvnTab ? (
          /* 只有一个字母（v0.4.11）：三个字母在小标签上抢名字的宽度，语义靠气泡补 */
          <span className="rt-vcs" {...tip('SVN 工作副本')}>
            S
          </span>
        ) : null}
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
