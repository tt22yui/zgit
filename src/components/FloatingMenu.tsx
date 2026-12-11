/**
 * 统一浮层：定位 / 外部点击 / Esc / 子菜单 hover 展开（v0.3 D4 / §5.5）。
 *
 * 四类菜单共用同一套定位与关闭逻辑，只是内容不同：
 * `RepoMenu`（仓库列表 + 动作）、`BranchPick` 的切换菜单（`menu-switch`）、
 * `BranchFilter` 的分支面板（`menu-branch`，带搜索框 → 用 `header` 插槽）、
 * `ChangeContextMenu`（`menu-ctx` + 子菜单）。
 *
 * 定位：`clampToViewport`（`lib/menu.ts`）→ 越界回收到窗口内距边 8px。
 * 首帧高度未知：先渲染成 `visibility:hidden` 量 `offsetHeight` 再定位（`useLayoutEffect`）。
 * `rect` 锚点的下缝由 `anchorOffset` 给（默认 6，工具行两个下拉传 4 以补贴着按钮的观感）；
 * clamp 之后把「有没有被推左」写进 `data-align`，CSS 据此把入场原点换到贴着按钮的那一侧。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';

import { isEditableTarget } from '../lib/dom';
import { clampToViewport } from '../lib/menu';
import { IconCheck, IconSubArrow } from './Icons';
import { tip, type TipProps, type TipSpec } from './Tooltip';

/** 一个菜单项（可带子菜单）。 */
export interface MenuItem {
  key: string;
  label: string;
  /** 右侧小字 / 子菜单箭头 */
  sub?: boolean;
  children?: MenuItem[];
  disabled?: boolean;
  /** 「放弃」这类危险动作用警示色 */
  danger?: boolean;
  /** tooltip 主行（禁用原因写这里，D-10 ③） */
  title?: string;
  /**
   * tooltip 第二段（说明行，11px `--text-3`）。
   *
   * 主行只管「这一项是什么 / 为什么不能点」，一句解释放这里 —— 全压主行会折成三行大字。
   * 与 `desc` 不同：那个是**菜单行内**的第二行文字，这个是**气泡里**的。
   */
  tipDesc?: string;
  /** 分组标题（不可点，渲染成 `.mb-group`） */
  group?: boolean;
  /**
   * 分割线（v0.8）。
   *
   * 三处菜单用到：历史列表的提交菜单（`CommitContextMenu`，按同类客户端布局把 11 项切成
   * 「创建 / 改写 / 合并」三组）、侧栏的贮藏菜单（`Sidebar` 的 `STASH_MENU_ITEMS`）、
   * 侧栏的本地分支菜单（`RefContextMenu`）。
   * `label` 是必填字段，分隔项传空串即可 —— 它不渲染文字，只渲染一条 1px 线。
   *
   * v0.3.17（计划第 8 条）：**新代码别再手写这一项**，用 {@link withGroups} 声明分组，
   * 线由它统一插。上面那三处已经换过去了；仍有直接写 `sep: true` 的只有 `Toolbar` 的
   * 同步 / 推送菜单与侧栏的排序菜单（都不在本条范围内），改它们时顺手一起换。
   */
  sep?: boolean;
  /**
   * 勾选态（v0.1.9，只给「下拉选择」用，见 `Select`）。
   *
   * 渲染成右侧的 ✓。不用「整行变色」表达选中：编辑器 / 终端这类候选动辄十来条，
   * 满屏高亮反而找不到当前值，一个 ✓ 更好扫。
   */
  checked?: boolean;
  /**
   * 行首色标（v0.1.0）：`CSS color` 值，传令牌或字面量都行。
   *
   * 目前只有「移动到分组」的分组项用它 —— 色号与标签连块同源（`groups` 下标 % 6），
   * 用户才能把菜单里的「my」和标签条上那块蓝对上。**别在这里算色号**：调用方算好传值，
   * 菜单只管画一个方块。
   */
  swatch?: string;
  /**
   * 「这一层有色标列，本行没有颜色」的空槽（v0.3.20，只给 `Select` 的「不分组」用）。
   *
   * 为什么需要它：`swatch` 是「画一块颜色」，而「没有颜色」也是一个**位置**。
   * 同一层里别行都有 9px 方块时，这行不画就是文字左移 18px（9px + `.menu-item` 的 9px
   * `gap`），一眼就看出参差。`true` 时渲染一个同样 9px 的**虚线空框**（不给底色），
   * 与 `clone-group.html` 原型里「不分组」的画法一致：占位但明说「没有颜色」。
   *
   * 与 `icon` 的空槽（`.mi-ico.is-empty`）是两条独立通道：那一列是 16px 图标槽，
   * 由 `FloatingMenu` 按整层自动补；这一列由**调用方**决定要不要补 —— 只有
   * 「选项里混着有色 / 无色」的下拉才需要，菜单不该替别处猜。
   */
  swatchEmpty?: boolean;
  /**
   * 主行下方的第二行小字（v1.3，等宽）：目前只有设置 → 工具的下拉在用。
   *
   * 为什么需要：「只列本机装了的」之后，菜单项只剩一个程序名，用户不知道它到底指向
   * 哪个 exe；「未找到」档更需要把**原来存的那个路径**亮出来，否则排不出问题。
   * 传了它，这一行的主行会包一层 `.mi-lab`（文字省略落在那层，否则两行会一起被吃掉）。
   */
  desc?: string;
  /** `desc` 用警示色（`未找到 · <path>`）。 */
  descWarn?: boolean;
  /**
   * 不可点的说明行（v1.3，渲染成 `.menu-foot`，不参与 ↑↓ 导航、不触发 `onPick`）。
   *
   * 为什么要一条「菜单里的说明」：下拉被过滤后，用户的第一反应是「我装了啊」。
   * 这句话必须长在菜单里（而不是设置页底部），因为疑问就在那一瞬间产生。
   */
  note?: boolean;
  /**
   * 行首图标（v0.2.0）。
   *
   * 调用方传一个**已带好 `currentColor`** 的 svg 元素（`Icons.tsx` 里那些都满足）。
   * 尺寸不在这里定：`.menu-item svg` 统一收成 15px，槽位由 `.mi-ico` 定宽 16px，
   * 这样同一份菜单里有没有图标的行，文字左缘都是同一条线。
   *
   * 只有「拉取 / 推送」这两个 caret 菜单在用；`undefined` 时不渲染任何占位，
   * 其余菜单的排版一个字都不动。
   */
  icon?: ReactNode;
}

/**
 * 菜单项的气泡 props：`tip()` 的那一套 handler，外加 `data-tip`（文案的 DOM 出口）。
 *
 * 为什么多一个 `data-tip`：气泡由 `TooltipLayer` 统一画，行元素上不再有原文；
 * 测试与排障需要「这一行的说明是什么」，读属性比悬停等 480ms 可靠得多。
 */
interface MenuTipProps extends Partial<TipProps> {
  'data-tip'?: string;
}

/** 锚点：矩形（挂在按钮下面）或鼠标点（右键菜单）。 */
export type MenuAnchor =
  | { kind: 'point'; x: number; y: number }
  | { kind: 'rect'; rect: { left: number; top: number; width: number; height: number } };

/**
 * 把「分组」摊平成一层 `MenuItem[]`，组间自动插 `.menu-sep`（v0.3.17，计划第 8 条）。
 *
 * 用法：调用方只声明**组**，不声明线 ——
 *
 * ```ts
 * items: withGroups([[查看与复制…], [这个菜单的主用途…], [danger…]])
 * ```
 *
 * 为什么是「数组的数组」而不是给 `MenuItem` 加一个 `section: number` 字段：
 *
 * 1. `MenuItem` 上那个 `group` 字段已经被「分组标题」占了（渲染成 `.mb-group`），再放一个
 *    也叫「组」的字段，读代码的人必然混；
 * 2. 分隔线只有 `.menu-sep` 一种画法，`sep` 就是它的开关（`Toolbar` 的同步 / 推送菜单、
 *    侧栏排序菜单还在直接写）。再发明一套「第几组」的写法，同一个菜单系统里就有两种
 *    分组方式，后面改的人要同时会两套；
 * 3. **空组要能整组消失**：过滤掉条件项之后组里可能一个不剩，`withGroups` 直接跳过，
 *    既不会让「首条是分隔线」，也不会在末尾多留一条 —— 手写 `sep` 最容易犯的正是这个
 *    （`TabContextMenu` 里那句 `...(groups.length > 0 ? [sep] : [])` 就是在防它）。
 *
 * 分隔线的 key 由序号生成：它不参与 `onPick`、也不是 `data-row`，React 只要求同级唯一。
 * 前缀带 `__` 是为了和真实菜单项的 key（`ignore` / `close` /
 * `ignore-ext:.ts` …）彻底错开 —— 撞 key 的后果是两个分隔线互相顶掉、少画一条线。
 */
export function withGroups(groups: readonly (readonly MenuItem[])[]): MenuItem[] {
  const out: MenuItem[] = [];
  for (const group of groups) {
    if (group.length === 0) {
      continue;
    }
    if (out.length > 0) {
      out.push({ key: `__group-sep-${out.length}`, label: '', sep: true });
    }
    out.push(...group);
  }
  return out;
}

/**
 * `rect` 锚点的默认下缝（v0.2.1）。
 *
 * 6px 是「菜单浮在按钮下方」的既有口径，`BranchPick` / `BranchFilter` / `Select`
 * 都在用它；工具行的两个 caret 菜单要的是「从按钮里长出来」，所以自己传 4。
 * 抽成常量是为了让单测能钉住「不传时仍然是 6」这条兼容性 —— 手写 `6` 的断言
 * 看不出这个数从哪来。
 */
export const DEFAULT_ANCHOR_OFFSET = 6;

export interface FloatingMenuProps {
  anchor: MenuAnchor;
  items: MenuItem[];
  onPick: (key: string, item: MenuItem) => void;
  onClose: () => void;
  className?: string;
  /** 用于 clamp 估算（默认 240） */
  width?: number;
  /**
   * `rect` 锚点下菜单与锚点下沿的间隙（px，默认 {@link DEFAULT_ANCHOR_OFFSET}）。
   *
   * 只作用于 `rect` 锚点：右键菜单（`point`）贴着鼠标点弹才是对的，
   * 给它加间隙会让菜单"飘"在光标下方。
   */
  anchorOffset?: number;
  /** 渲染在 items 之前的自定义头部（`BranchFilter` 的搜索框 / 标签菜单的分组组头） */
  header?: ReactNode;
  /**
   * 有 `header` 时是否仍把初始焦点放到第一行（默认 `false`）。
   *
   * 默认不抢焦点是给 `BranchFilter` 定的：它的头部就是搜索框，那才是主入口。
   * 但「标签右键菜单的组头」只是一条横幅（按钮不是主入口），焦点仍该落在第一项，
   * 否则键盘用户打开菜单后还得先 Tab 一下 —— 传 `true` 恢复老行为。
   */
  focusFirstRow?: boolean;
  /** 菜单根节点的额外类名（`menu-branch` / `menu-ctx` / `menu-switch`） */
  role?: string;
  /** 额外的内联样式（`Select` 用它让面板跟锚点按钮同宽） */
  style?: CSSProperties;
}

/**
 * 锚点 → 初始左上角坐标。
 *
 * `offset` 只参与 `rect` 分支（见 {@link FloatingMenuProps.anchorOffset}）。
 */
function anchorPoint(anchor: MenuAnchor, offset: number): { x: number; y: number } {
  if (anchor.kind === 'point') {
    return { x: anchor.x, y: anchor.y };
  }
  return { x: anchor.rect.left, y: anchor.rect.top + anchor.rect.height + offset };
}

export function FloatingMenu({
  anchor,
  items,
  onPick,
  onClose,
  className = 'menu',
  width = 240,
  anchorOffset = DEFAULT_ANCHOR_OFFSET,
  header,
  focusFirstRow = false,
  role = 'menu',
  style,
}: FloatingMenuProps): ReactElement {
  const menuRef = useRef<HTMLDivElement | null>(null);
  /** `side` 记录菜单最终落在锚点上方还是下方：`clampToViewport` 在下方空间不够时会把它顶上去，
   *  动效要跟着方向走（从下往上弹的菜单不该用"从上滑下"的入场）。
   *  `align` 记录水平方向有没有被窗口挤动：菜单本来与锚点左对齐，被推左说明右缘先到墙，
   *  入场原点要跟着换到右边（见 `styles.css` 里 `.menu-tool[data-align="right"]`）。 */
  const [pos, setPos] = useState<{
    left: number;
    top: number;
    side: 'above' | 'below';
    align: 'left' | 'right';
  } | null>(null);
  /**
   * 当前用**键盘**展开的子菜单 key（v0.9）。
   *
   * 和 hover 展开是两条独立通道：hover 靠 CSS（`.has-sub:hover > .sub`），键盘靠这个
   * state（渲染成 `.is-sub-open`）。不合并成一条，是因为 hover 每次鼠标划过都改 state
   * 会带来没必要的重渲染，而且两者要表达的意图不同（「鼠标在这」vs「键盘要进去」）。
   */
  const [openSub, setOpenSub] = useState<string | null>(null);

  useLayoutEffect(() => {
    const node = menuRef.current;
    if (node === null) {
      return;
    }
    const point = anchorPoint(anchor, anchorOffset);
    const box = node.getBoundingClientRect();
    const measuredWidth = box.width > 0 ? box.width : width;
    const measuredHeight = node.offsetHeight;
    const next = clampToViewport(point.x, point.y, measuredWidth, measuredHeight, 8);
    setPos({
      ...next,
      side: next.top < point.y - 1 ? 'above' : 'below',
      // 被窗口推左 = 右边顶到墙了，菜单比锚点更靠左 → 原点挪到右边
      align: next.left < point.x ? 'right' : 'left',
    });
  }, [anchor, anchorOffset, width, items, header]);

  // 外部点击关闭（`Esc` 由本组件自己处理，保证「先菜单、后弹窗」）
  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target === null) {
        return;
      }
      if (menuRef.current !== null && menuRef.current.contains(target)) {
        return;
      }
      // 点菜单的锚点按钮时不关闭，交给按钮自己的 toggle 逻辑
      if (target.closest('[data-menu-anchor]') !== null) {
        return;
      }
      onClose();
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [onClose]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {      if (event.key !== 'Escape') {
        return;
      }
      // 键盘展开着子菜单时，Esc **先收子菜单**（PRD CTX-04「逐级返回」），
      // 不能一次把整个菜单关掉 —— 那样用户在子菜单里按 Esc 会连上级一起丢。
      if (openSub !== null) {
        event.preventDefault();
        event.stopPropagation();
        setOpenSub(null);
        const row = menuRef.current?.querySelector<HTMLElement>(
          `.has-sub[data-sub-key="${CSS.escape(openSub)}"]`,
        );
        row?.focus();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    // capture 阶段：先于全局快捷键收掉菜单
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [onClose, openSub]);

  // 窗口失焦就关（PRD CTX-01③）：alt-tab 出去再回来，菜单不该还挂在那儿。
  // 所有菜单共用这一条，行为统一；`blur` 只在窗口层触发，子元素聚焦不会误关。
  useEffect(() => {
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);

  /**
   * 键盘可达的「行」（v0.9 §2 CTX-04）：顶层按钮 + 可展开的子菜单行 + **已展开**子菜单里的按钮。
   *
   * 为什么按 `data-row` 取而不是 `button`：子菜单的父行是 `div`（里面既有文字也有
   * 子菜单容器），把 `button` 塞进去会引入嵌套可交互元素的问题；这里给它 `tabIndex=0`
   * + `role="menuitem"`，视觉与语义都成立。
   * 折叠中的子菜单行必须排除：`display:none` 的元素在浏览器里能 `focus()` 但拿不到焦点，
   * 键盘会「卡住」。
   */
  const rows = (): HTMLElement[] => {
    const node = menuRef.current;
    if (node === null) {
      return [];
    }
    return Array.from(node.querySelectorAll<HTMLElement>('[data-row="1"]')).filter((el) => {
      if (el.hasAttribute('disabled')) {
        return false;
      }
      const sub = el.closest('.sub');
      return sub === null || sub.parentElement?.classList.contains('is-sub-open') === true;
    });
  };

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    /*
     * 守卫：事件源是**输入控件**时整段跳过（v0.9 回归修复）。
     *
     * `BranchFilter` 的搜索框就在菜单里（`header`），不守卫的话在输入框里按 ↑/↓
     * 会被当成行导航 → 焦点跳到第一个 `.menu-item` → 之后继续打字全部丢失
     * （用户看到的是「搜了两个字就再也输不进去」）。
     * 用事件源判断而不是 `header !== undefined`：`header` 只表示「有没有自定义头部」，
     * 语义不等于「焦点在输入框里」（头部里也可能是纯文本，那时 ↑↓ 仍该导航）。
     */
    if (isEditableTarget(event.target)) {
      return;
    }
    const list = rows();
    if (list.length === 0) {
      return;
    }
    const current = document.activeElement as HTMLElement | null;
    const index = current === null ? -1 : list.indexOf(current);
    const focusAt = (next: number): void => {
      const target = list[(next + list.length) % list.length];
      target?.focus();
    };
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusAt(index + 1);
        return;
      case 'ArrowUp':
        event.preventDefault();
        focusAt(index <= 0 ? list.length - 1 : index - 1);
        return;
      case 'ArrowRight':
      case 'Enter': {
        // 只有「可展开的行」需要自己处理：普通行的 Enter 由原生 button 触发 click
        const row = current as HTMLElement | null;
        if (row === null || !row.classList.contains('has-sub')) {
          return;
        }
        event.preventDefault();
        const key = row.dataset['subKey'] ?? null;
        if (key !== null) {
          setOpenSub(key);
        }
        return;
      }
      case 'ArrowLeft': {
        const sub = current?.closest('.sub');
        if (sub === null || sub === undefined) {
          return;
        }
        event.preventDefault();
        setOpenSub(null);
        (sub.parentElement as HTMLElement | null)?.focus();
        return;
      }
      default:
    }
  };

  // 键盘展开子菜单后把焦点送进去（PRD CTX-04「→ 进子菜单」）。
  // 只在 `openSub` 变化时跑：hover 展开不会走到这里，焦点不会被鼠标抢走。
  useEffect(() => {
    if (openSub === null) {
      return;
    }
    const first = menuRef.current?.querySelector<HTMLElement>(
      `.has-sub[data-sub-key="${CSS.escape(openSub)}"] .sub [data-row="1"]:not([disabled])`,
    );
    first?.focus();
  }, [openSub]);

  // 打开菜单时把焦点放到第一行：键盘用户不必先 Tab 一下才知道焦点在哪。
  // 有自定义头部（`BranchFilter` 的搜索框）时不抢焦点 —— 那个输入框才是主入口；
  // `focusFirstRow` 是给「头部只是横幅」的菜单（标签右键菜单的组头）留的出口。
  //
  // 选择器只认 `.menu-item`：组头里的 ✎ / 🗑 也带 `data-row="1"`（要参与 ↑↓ 导航），
  // 但初始焦点仍应落在第一条**菜单项**上，而不是那颗改名按钮。
  useEffect(() => {
    if (header !== undefined && !focusFirstRow) {
      return;
    }
    const first = menuRef.current?.querySelector<HTMLElement>(
      '.menu-item[data-row="1"]:not([disabled])',
    );
    first?.focus();
  }, [header, focusFirstRow]);

  const renderItems = (list: readonly MenuItem[]): ReactElement[] => {
    /*
     * 「这一层里有没有图标」决定没有图标的行要不要补一个空气槽。
     *
     * 补槽是为了对齐：有图标的行文字被推开 16px 槽位 + 9px 间距，同一层里没图标的行
     * 不补，文字左缘就会参差。判断按**整层**做而不是按单项：全层都没有图标时一个槽
     * 都不渲染，本来就没图标的菜单（仓库列表 / 下拉选择 / 各种右键菜单）排版零变化。
     */
    const hasIconColumn = list.some((entry) => entry.icon !== undefined);
    const iconSlot = (item: MenuItem): ReactElement | null => {
      if (item.icon === undefined) {
        return hasIconColumn ? <span className="mi-ico is-empty" aria-hidden="true" /> : null;
      }
      return (
        <span className="mi-ico" aria-hidden="true">
          {item.icon}
        </span>
      );
    };
    /*
     * 菜单项的提示（2026-12-10）：**自绘气泡**，不再是原生 `title`。
     *
     * 之前这里连着两处注释「故意保留原生 title，因为 .tip(190) 会遮住上面那一行」——
     * 那个「遮挡」是真问题，但结论错了：气泡改成往**右侧**弹出（`place: 'right'`）之后
     * 它跟菜单并排，一行都不盖，原生那块浅灰方角气泡也就没有理由留下。
     *
     * `focus: false` 也是必需的：菜单一打开就把焦点放到第一行，`onFocus` 会让一个
     * 没人请求的气泡自己冒出来，↑↓ 换行时还跟着一路弹。
     */
    const tipProps = (entry: MenuItem): MenuTipProps => {
      if (entry.title === undefined || entry.title === '') {
        return {};
      }
      const spec: TipSpec =
        entry.tipDesc === undefined
          ? { title: entry.title }
          : { title: entry.title, desc: entry.tipDesc };
      return {
        /*
         * `data-tip` 是提示文案在 **DOM 里**的唯一出口：气泡本体由 `TooltipLayer`
         * 画在别处，原文不再落在行元素上（原生 `title` 已经撤掉了）。
         * 它同时是测试与排障的抓手 —— 想知道「这一行为什么不能点」，看一眼属性即可，
         * 不必去悬停等 480ms。两段用「·」连起来，读到的是完整的一句话。
         */
        'data-tip': entry.tipDesc === undefined ? entry.title : `${entry.title} · ${entry.tipDesc}`,
        ...tip(spec, { place: 'right', focus: false }),
      };
    };

    /*
     * 主行的画法（v1.3）：文字包进 `.mi-lab`，可选的第二行 `.mi-desc` 跟在后面。
     *
     * 为什么文字要单独一层：`text-overflow` 只对**块级 / inline-block** 生效，
     * 一旦同一个盒子里还有第二个 span，省略号就再也落不到文字上（两行会一起被切）。
     * 没有 `desc` 时这一层是个纯块级包一层 —— 文字、省略、对齐都与从前一致。
     */
    const mainCell = (entry: MenuItem): ReactElement => (
      <span className="mi-main">
        <span className="mi-lab">{entry.label}</span>
        {entry.desc === undefined ? null : (
          <span className={entry.descWarn === true ? 'mi-desc is-warn' : 'mi-desc'}>{entry.desc}</span>
        )}
      </span>
    );
    return list.map((item) => {
      // 分割线要排在 group 判断之前：两者都是「不可点」的行，但渲染的标签不同
      if (item.sep === true) {
        return <div key={item.key} className="menu-sep" role="separator" />;
      }
      // 说明行（v1.3）：纯文本、不可点、不进键盘序列（没有 `data-row`）
      if (item.note === true) {
        return (
          <div key={item.key} className="menu-foot">
            {item.label}
          </div>
        );
      }
      if (item.group === true) {
        return (
          <div key={item.key} className="mb-group">
            {item.label}
          </div>
        );
      }
      if (item.children !== undefined && item.children.length > 0) {
        // 可展开项也可能被禁用（例如「复制仓库地址」有多个 remote 但标签还没加载）：
        // 这时不能渲染成可展开行，否则 `→` 还能进一个空子菜单。
        if (item.disabled === true) {
          return (
            <button
              key={item.key}
              className="menu-item"
              type="button"
              data-row="1"
              disabled
              {...tipProps(item)}
            >
              {iconSlot(item)}
              {mainCell(item)}
            </button>
          );
        }
        return (
          <div
            key={item.key}
            className={
              openSub === item.key ? 'menu-item has-sub is-sub-open' : 'menu-item has-sub'
            }
            data-row="1"
            data-sub-key={item.key}
            role="menuitem"
            tabIndex={0}
            aria-haspopup="true"
            aria-expanded={openSub === item.key}
            onKeyDown={(event) => {
              // `Enter` / `Space` 在可展开行上等价于「进子菜单」（原生 div 不会触发 click）
              if (event.key === ' ' || event.key === 'Spacebar') {
                event.preventDefault();
                setOpenSub(item.key);
              }
            }}
          >
            {iconSlot(item)}
            {mainCell(item)}
            <IconSubArrow className="sub-arrow" />
            <div className="sub" role="menu">
              {renderItems(item.children)}
            </div>
          </div>
        );
      }
      return (
        <button
          key={item.key}
          className={item.checked === true ? 'menu-item is-checked' : 'menu-item'}
          type="button"
          data-row="1"
          disabled={item.disabled === true}
          /* 气泡走 `tipProps`：贴右侧自绘，见上面那块注释 */
          {...tipProps(item)}
          data-danger={item.danger === true ? '1' : '0'}
          onClick={() => {
            onPick(item.key, item);
          }}
        >
          {item.swatch === undefined && item.swatchEmpty !== true ? null : (
            <span
              className={item.swatch === undefined ? 'mi-swatch is-empty' : 'mi-swatch'}
              style={item.swatch === undefined ? undefined : { background: item.swatch }}
              aria-hidden="true"
            />
          )}
          {iconSlot(item)}
          {mainCell(item)}
          {item.checked === true ? <IconCheck className="mi-check" /> : null}
        </button>
      );
    });
  };

  return (
    <div
      ref={menuRef}
      className={className}
      role={role}
      data-side={pos?.side ?? 'below'}
      data-align={pos?.align ?? 'left'}
      onKeyDown={onMenuKeyDown}
      style={{
        left: pos === null ? 0 : `${pos.left}px`,
        top: pos === null ? 0 : `${pos.top}px`,
        visibility: pos === null ? 'hidden' : 'visible',
        ...style,
      }}
    >
      {header}
      {renderItems(items)}
    </div>
  );
}
