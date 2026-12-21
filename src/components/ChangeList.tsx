/**
 * D 区：变更列表（v0.3 D-08~D-11）。
 *
 * 手势：
 * - 单击 → 只选中（不再弹比对，**220ms 延迟 hack 已删**）；
 * - `Ctrl`/`Cmd` + 单击 → 加减选（至少保留 1 个）；
 * - `Shift` + 单击 → 从锚点到当前行的闭区间；
 * - 双击 → 在新窗口比对（不改暂存状态）；
 * - 右键 → 若该行未选中先切选中，再开 4 组上下文菜单。
 *
 * 布局与「两框各自独立滚动 + 提交框常驻」的一期结论保持不变。
 *
 * 性能（v0.8 B 批：只改成本，不改行为）：
 * - `ChangeRow` 用 `memo` 包住，props 全是原始值 + 稳定回调 —— 选中一个文件时其余行不重渲染；
 * - 选中集合先转 `Set`，避免每行 `sel.includes()` 的 O(n)（1000 文件 = 100 万次字符串比较）；
 * - 行数超过 `CHG_VIRTUAL_THRESHOLD` 时按需渲染（两个框各有自己的滚动容器与虚拟化）；
 * - `is-busy` 只打在**正在写的那一行**，不再靠 `disabled` 顺带把整片列表压暗。
 *
 * v0.9（参照同类客户端的变更树，只改树视图的观感）：
 * - 树顶一条「仓库文件夹名」根行，折叠它 == 收起整棵树（`CHG_ROOT_PATH` 哨兵）；
 * - 每行按 `depth` 画竖向点线引导线（绝对定位装饰，不参与布局）；
 * - 展开/折叠标记换成实心三角，状态换成 14×14 彩色徽标，目录行只留 caret + 名字。
 *
 * v0.9.1：状态徽标（图示 + 配色 + 读屏文案）搬到 `StatusBadge.tsx`，这里只 import ——
 * 详情面板的三处也换成了同一颗徽标，两份实现各维护一套图标迟早会走样。
 *
 * v0.3.18：两个框的组头顺序改成「视图切换按钮（最左）→ 组名 → 数量 → 提示 → 右侧批量动作」。
 * `IconTree` / `IconFlat` 已提到 `Icons.tsx`（详情面板的文件清单标题也用它俩）。
 *
 * v0.4.4：**口径反转**（上一版那条「展开/收起仍留在右侧」作废）——「全部展开 / 全部收起」
 * 跟着视图切换一起挪到组头**左侧**，并从文字按钮改成图标按钮。顺序变成
 * 「视图切换 → 全部展开 → 全部收起 → 组名 → 计数 → 提示 →（右侧只剩整组进出暂存区）」。
 *
 * 为什么改：用户明确要求「『展开/收起』也放到左边去」+「也改成图标」。三颗按钮做的是
 * 同一件事 —— **这一列的呈现方式**（怎么分组、分几层看），挨在一起读起来才是「先选视角、
 * 再看内容」；改完后右侧只留真正的批量动作（`IconAllDown` / `IconAllUp`），形状与语义不再混。
 *
 * 图标化的代价是**失去文字**，所以两条兜底不能省：
 * 1）可读名字只能靠 `aria-label` / `title`——图标按钮里一个字都没有，`aria-label` 是读屏
 *    唯一入口；`data-act` / `data-pane` 也保留（多个契约测试靠它们定位）。
 * 2）字形必须与右侧那对三支箭头**明显不同**——两处相距不到 30px，见 `IconUnfoldAll`。
 *
 * v0.3.20：**行组件搬去 `./FileRow`**（`FileRow` / `DirRow`），与详情面板的文件清单共用
 * 同一颗组件 —— 此前两处是两份长得一样的实现，两版下来轮流走样。这里只剩「按行模型
 * 组装 props」：缩进 / 引导线 / 状态类 / 行内暂存按钮各自由 props 表达，
 * `CHG_PAD_X` / `CHG_INDENT` 等几何常数一并搬进 `FileRow.tsx`（`ROW_*`）。
 */
import { useCallback, useEffect, useMemo, useRef, type ReactElement } from 'react';

import { useVirtualRows } from '../hooks/useVirtualRows';
import { buildChgRows, CHG_ROOT_PATH, dirStatText, type ChgRow } from '../lib/chgTree';
import { baseName } from '../lib/paths';
import { useAppStore, type ChangePaneKey } from '../store';
import type { FileChange } from '../lib/types';
import { ChangeContextMenu } from './ChangeContextMenu';
import { DirRow, FileRow, type RowPickMods } from './FileRow';
import { IconAllDown, IconAllUp, IconArrowDown, IconArrowUp, IconFlat, IconTree } from './Icons';
import { tip } from './Tooltip';

/** 单个框内超过这么多行才启用虚拟滚动（两框各占半屏，120 行 ≈ 3600px，已经够长）。 */
const CHG_VIRTUAL_THRESHOLD = 120;
/**
 * 「文件过多」的阈值（v0.4.11，产品定的 50 行）。
 *
 * 超过它就**强制树视图 + 全部收起**：原来那条路是后端把未跟踪文件藏起来
 * （`--untracked-files=no`）+ 顶部橙色横幅，副作用是新文件在客户端里根本不存在。
 * 现在数据照常取全，改成「默认只看目录」——50 行≈两屏，收起后通常只剩十几个目录行。
 *
 * 为什么不做成 `prefs`：这是「当前这份列表有多大」的临时判断，不是用户偏好；
 * 写进 prefs 会在下次打开小仓库时仍然强制树视图。
 */
const CHG_DENSE_ROWS = 50;
/** 行高，与 `.list-row { height: 30px }`（v0.3.18 起变更行 / 详情文件行共用）一致（虚拟化按它算总高）。 */
const CHG_ROW_HEIGHT = 30;

/**
 * 「全部展开」图标（v0.4.4）。
 *
 * 只在本组件用（先例：`DiffWindow` 的 `IconStep` —— 一处用不上 `Icons.tsx`；`IconTree` /
 * `IconFlat` 提上去是因为详情面板的文件清单标题也要同一对图形）。
 *
 * 字形：一对 chevron。两颗图标**各自**关于 y=7 上下自对称（上笔与下笔互为 y=7 镜像），
 * 共享同一个内间距 **g = 4.4** 单位，**尖端方向相反**：
 * - `IconUnfoldAll`（全部展开）尖端**朝外**（上 1.8 / 下 12.2），开口落在 4.8 / 9.2；
 * - `IconFoldAll`（全部收起）尖端**朝内**（上 4.8 / 下 9.2），开口落在 1.8 / 12.2。
 *
 * ⚠️ 别把它俩写成「一颗是另一颗的镜像」—— 这句**可证伪**：两颗本身都已关于 y=7 对称，
 * 把 Unfold 的 6 个点代入 `(x, 14−y)` 得到的还是 Unfold 自己，不是 Fold。
 * 判方向只能看「尖端相对开口的位置」——`RowAlign.v0318.test.tsx` 的「①附」就是这么判的
 * （真按「互为镜像」写断言，通过的那种形态恰恰是两颗同向）。
 * 这一版两者墨迹完全等量（x 3.2~10.8、y 1.2~12.8，跨度 11.6；面积 ~18.96 vs 18.97），
 * 线宽也同为 1.2 —— 13px 下读成同一对。
 *
 * 为什么不画「⇕ 双箭头」那种「竖杆 + 箭头尖」：同一行右侧 30px 内就是「全部暂存 /
 * 全部取消暂存」那对 `IconAllDown` / `IconAllUp`（三支并列的竖箭头，表达「整组进出
 * 暂存区」）。这里再画一支带头竖箭头，13px 下两颗按钮必然读混 —— 所以这里**只留 V 形
 * 折线，不画竖杆、不画实心箭头尖**：chevron 的开合方向自己就说明了「张开 / 收拢」，
 * 与「三支带杆箭头」在轮廓上完全不同（一个有杆、一个只有折角）。
 *
 * viewBox 统一 14×14（= `IconTree` / `IconFlat` 的口径，13px 渲染），线宽 **1.2** ——
 * 与左邻 `IconTree` / `IconFlat` 同档（三颗并排成簇，线宽必须同档）。注意：**1.3 在现在
 * 这组坐标下也过得了下面那条判据**（`4.4 × cos43.2° − 1.3 = 1.91`），选 1.2 不是为了凑
 * 净空，纯粹是跟左邻对齐 —— 别把这条读成「1.3 算不过」。
 *
 * 坐标与判据（v0.4.4 第二版 —— 第一版在这里栽过一次，别重犯）：
 *
 * ⚠️ **判据：`g · cosθ − strokeWidth ≥ 1.5` 单位**（13px 渲染下约 1.4px 白）。
 * 这是两条折线**互不粘连**的底线 —— 净空一旦 ≤0，两条线就并成一根实心菱形。
 * 第一版写的是「开口 6.5 / 7.5」（g = 1.0）+ 线宽 1.3：中心线最近距离只有 1.0 单位，
 * 比线宽 1.3 还窄 —— 白色净空 **−0.30 单位**（按法向口径 `g·cos45.8° = 0.70` 算更惨），
 * 也就是两条线的墨迹直接叠在一起，13px 下必然糊成「◇」。
 * 当时靠 2× 放大光栅目测以为分得开 —— 放大后抗锯齿会把粘连糊成圆角，肉眼看不出来；
 * 换成真实尺寸栅格（1 像素 = 1 单位 ×14/13 的二值化）才现形。现在这组的实测值：
 * 两颗的斜率都是 43.2°，代入得 `4.4 × cos43.2° − 1.2 = 2.01`（Unfold / Fold 同值），
 * 最小中心线距离都是 4.40 单位（13px 下 4.09px），白色净空 3.20 单位（2.97px）。
 * 改这里的坐标或线宽前，先把这条式子代进去算一遍。
 */
function IconUnfoldAll(): ReactElement {
  return (
    <svg viewBox="0 0 14 14" width="13" height="13" fill="none" aria-hidden="true">
      <path
        d="M3.8 4.8 7 1.8 10.2 4.8M3.8 9.2 7 12.2 10.2 9.2"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 「全部收起」：与 `IconUnfoldAll` 同一对 chevron、同一个内间距 g = 4.4，
 * 但**尖端朝内**（上笔尖 4.8 / 下笔尖 9.2，开口在 1.8 / 12.2）—— 两颗是「同向对称、
 * 方向相反」，不是互为镜像（原因与判据见 `IconUnfoldAll` 的注释）。
 */
function IconFoldAll(): ReactElement {
  return (
    <svg viewBox="0 0 14 14" width="13" height="13" fill="none" aria-hidden="true">
      <path
        d="M3.8 1.8 7 4.8 10.2 1.8M3.8 12.2 7 9.2 10.2 12.2"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 一行文件的**数据 props**（v0.3.20）。
 *
 * 与事件回调分开：行组件（`./FileRow`）已经和详情面板共用，单击 / 双击 / 右键的语义
 * 由各自的调用方决定 —— 变更列表这一份在 `fileRow()` 里就地组装（要先补上 `change`
 * 这个上下文），所以这里只放「每行会变的那几个值」。
 */
interface ChangeRowData {
  /** 树视图的层级（决定缩进与引导线条数）；平铺恒为 0 */
  depth: number;
  /**
   * 是否在文件名前面带目录前缀。
   *
   * 树视图传 `false`（路径已经由层级表达，再写一遍只是噪音），平铺传 `true`
   * —— 平铺是唯一的路径信息来源，不能一起改掉。
   */
  showDir: boolean;
  selected: boolean;
  /** 有写操作在进行中 → 行内按钮禁用（行的点击选中不受影响） */
  disabled: boolean;
  /** 正在写的就是**这一行** → 压暗 + 按钮显示省略号 */
  busy: boolean;
}

/** 变更行的四个手势（都带 `change` 上下文，与其它列表的动作签名一致）。 */
interface ChangeRowHandlers {
  onPick: (change: FileChange, event: RowPickMods) => void;
  onOpen: (change: FileChange) => void;
  onToggleStage: (change: FileChange) => void;
  onContext: (target: ChangeContextTarget, x: number, y: number) => void;
}

/**
 * 右键命中的目标（v0.3.0）。
 *
 * 文件行 → 菜单作用于「选中的那批文件」；目录行 → 作用于「该目录下所有变更文件」
 * （含子目录，由 `ChangeContextMenu` 按路径前缀展开）。`path === ''` 是根行的哨兵，
 * 表示整个仓库。
 */
export interface ChangeContextTarget {
  path: string;
  isDir: boolean;
}

/** 未合并（冲突）文件排在最前面（R-8：冲突文件以 U 置顶）。 */
function sortUnstaged(list: FileChange[]): FileChange[] {
  return [...list].sort((left, right) => {
    const leftConflict = left.status === 'U' ? 0 : 1;
    const rightConflict = right.status === 'U' ? 0 : 1;
    return leftConflict - rightConflict;
  });
}

type DirRowModel = Extract<ChgRow, { kind: 'dir' }>;

/**
 * 树视图一行目录的 `title`（v0.9 起把「N 个文件 / +N -M」全收进这里）。
 *
 * 为什么留在 `ChangeList` 而不是 `DirRow`：这些数字来自树模型（`chgTree.ts` 的
 * `dirStatText`），是**变更树自己的信息口径**。详情树的目录行把数量显示在行尾
 * （`.d-dir-count`），两边对「目录上还该显示什么」的答案不同，所以组装留在各自的调用方。
 */
function dirTitle(row: DirRowModel, folded: boolean): string {
  const parts = dirStatText(row);
  const stat = [parts.add, parts.del].filter((part) => part !== '').join(' ');
  // 根行的「路径」是哨兵空串，title 里换成仓库名，别给用户看一个空字符串
  const where = row.isRoot === true ? row.name : row.path;
  return `${where}（${row.count} 个文件${stat === '' ? '' : ` · ${stat}`} · 点击${
    folded ? '展开' : '折叠'
  }）`;
}

interface ChangePaneProps {
  /** 哪个框（树开关、折叠状态都按它分） */
  pane: ChangePaneKey;
  title: string;
  list: FileChange[];
  actionLabel: string;
  hint: string;
  emptyText: string;
  extraClass: string;
  /** 批量操作进行中（`pendingStage === '*'`） */
  bulkBusy: boolean;
  /** 有任意写操作在进行中（禁用行内按钮与批量按钮） */
  locked: boolean;
  /** 工作区状态还没读回来（`status === null`）→ 空列表要显示"正在读取"而不是"工作区干净" */
  loading: boolean;
  /** 正在写的单行路径（`null` = 没有单行操作，或正在批量操作） */
  busyPath: string | null;
  selSet: Set<string>;
  /** 树视图（来自 `prefs.changeTree*`，或「文件过多」强制打开） */
  tree: boolean;
  /**
   * 「文件过多」强制树视图（v0.4.11）：为 true 时视图切换按钮禁用 ——
   * 切回平铺会让 50+ 行铺满两屏，正是这次要治的东西。
   */
  dense: boolean;
  /** 已折叠的目录路径 */
  collapsed: readonly string[];
  /**
   * 树顶根行的名字（仓库文件夹名）。空串 = 不画根行 —— 只在「没有仓库信息」时为空，
   * 正常打开仓库后一定有值。
   */
  rootLabel: string;
  /**
   * 置顶平铺的冲突行（v0.3.1，只有「未暂存」框会传）。
   *
   * 为什么不并进 `list`：冲突行必须**不进树**（见 `lib/chgTree.ts` 的说明），
   * 也不该被虚拟滚动切片带走（冲突通常就一两条，用户必须立刻看见）。
   */
  pinned?: FileChange[];
  onBulk: () => void;
  onToggleTree: () => void;
  /** 全部展开 / 全部收起（v0.3.17 散条；只在树视图出现） */
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onToggleDir: (path: string) => void;
  onPick: ChangeRowHandlers['onPick'];
  onOpen: ChangeRowHandlers['onOpen'];
  onToggleStage: ChangeRowHandlers['onToggleStage'];
  /** 带上 `pane`：右键菜单要按「哪个框」限定作用域（v0.3.1） */
  onContext: (target: ChangeContextTarget, x: number, y: number, pane: ChangePaneKey) => void;
}

/** 一个框（未暂存 / 已暂存）：标题行 + 自有滚动容器（必要时虚拟化）。 */
function ChangePane({
  pane,
  title,
  list,
  actionLabel,
  hint,
  emptyText,
  extraClass,
  bulkBusy,
  locked,
  loading,
  busyPath,
  selSet,
  tree,
  dense,
  collapsed,
  rootLabel,
  pinned,
  onBulk,
  onToggleTree,
  onExpandAll,
  onCollapseAll,
  onToggleDir,
  onPick,
  onOpen,
  onToggleStage,
  onContext,
}: ChangePaneProps): ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedList = pinned ?? [];
  const total = list.length + pinnedList.length;
  /*
   * 树视图先把文件拍平成行数组（`buildChgRows` 是纯函数，单测覆盖）；
   * 平铺模式**不经过它** —— 那条路径必须与以前逐帧一致（含冲突行置顶的顺序）。
   */
  const rows = useMemo(
    () => (tree ? buildChgRows(list, collapsed, true, rootLabel) : []),
    [tree, list, collapsed, rootLabel],
  );
  const rowCount = tree ? rows.length : list.length;
  const wantVirtual = rowCount > CHG_VIRTUAL_THRESHOLD;
  const virtualizer = useVirtualRows({
    count: rowCount,
    estimateSize: CHG_ROW_HEIGHT,
    parentRef: scrollRef,
    enabled: wantVirtual,
  });
  /*
   * 兜底：虚拟器在首帧还没量到滚动容器时 `getVirtualItems()` 是空的
   * （jsdom 里没有任何尺寸度量，永远是空）。这时退回全量渲染 ——
   * 宁可多挂一帧 DOM，也不能让用户看到"列表是空的"。
   */
  const virtualItems = virtualizer.getVirtualItems();
  const virtual = wantVirtual && virtualItems.length > 0;

  /** 一行的「数据 props」（v0.3.20：行组件与详情面板共用，这里只补场景差异）。 */
  const rowProps = (change: FileChange, depth = 0, showDir = true): ChangeRowData => ({
    depth,
    showDir,
    selected: selSet.has(change.path),
    disabled: locked,
    busy: busyPath === change.path,
  });

  /**
   * 一行文件（v0.3.20）。
   *
   * 事件语义全在这里定：单击**只选中**（带 shift/ctrl/meta）、双击**开比对**、
   * 右键带上 `{path, isDir:false}` 交给本框的菜单、行尾放暂存按钮 —— 这些是变更列表
   * 的语义，`FileRow` 本身不认识它们。
   *
   * 右键那两侧都带上本框的 `pane`：`status.changes` 是两个框共用的全量，菜单若不自报
   * 家门，就会出现「在已暂存框右键、菜单却把未暂存的文件也数进去」。
   */
  const fileRow = (
    key: string,
    change: FileChange,
    depth: number,
    showDir: boolean,
  ): ReactElement => {
    const actionLabel = change.staged ? '取消暂存' : '暂存';
    return (
      <FileRow
        key={key}
        className="chg-row"
        dataPath={change.path}
        status={change.status}
        path={change.path}
        add={change.add}
        del={change.del}
        // 变更树每一层都画点线（平铺时 depth 恒为 0，`Guides` 自己就不画）
        guides
        /*
         * 这里传的是**字符串 prop**，不是 `{...tip()}` 的结果：`FileRow` / `DirRow` 是
         * `memo(...)`，把 5 个 handler 当 props 传进去会每帧破一次浅比较。
         * 气泡由行组件在**自己的** render 里展开（内部 spread 不进 props，安全）。
         */
        title={change.path}
        {...rowProps(change, depth, showDir)}
        onPick={(mods: RowPickMods) => {
          onPick(change, mods);
        }}
        onDoubleClick={() => {
          onOpen(change);
        }}
        onContextMenu={(x: number, y: number) => {
          onContext({ path: change.path, isDir: false }, x, y, pane);
        }}
        trailing={({ disabled, busy }) => (
          <button
            className="row-act ico"
            type="button"
            disabled={disabled}
            aria-label={`${actionLabel} ${change.path}`}
            /*
             * 行内气泡挂在 `FileRow` 的 `.p`（路径 span）上，**不是行根** —— 所以这颗
             * 按钮在 `locked`（别处写操作在跑）时虽然 `disabled`，悬停看到的仍是它自己的
             * 「暂存 / 取消暂存」，不会被行根那条顶掉（与侧栏 `.side-name` 同一手法，
             * 见 `ai/02-lessons.md` 的坑 1）。
             */
            {...tip(actionLabel)}
            onClick={(event) => {
              // 按钮是「行内动作」：不冒泡成选中 / 开比对
              event.stopPropagation();
              onToggleStage(change);
            }}
          >
            {busy ? (
              <span className="loading-spin is-sm" aria-hidden="true" />
            ) : change.staged ? (
              <IconArrowUp />
            ) : (
              <IconArrowDown />
            )}
          </button>
        )}
      />
    );
  };

  /** 按「行模型」渲染一行：树 / 平铺两种来源在这里收口。 */
  const renderRow = (row: ChgRow): ReactElement => {
    if (row.kind === 'dir') {
      const folded = collapsed.includes(row.path);
      return (
        <DirRow
          key={row.key}
          className="chg-row"
          name={row.name}
          path={row.path}
          depth={row.depth}
          guides
          folded={folded}
          isRoot={row.isRoot === true}
          /* 同上：传字符串 prop，气泡在 `DirRow` 内部展开 */
          title={dirTitle(row, folded)}
          onClick={() => {
            onToggleDir(row.path);
          }}
          onContextMenu={(x, y) => {
            // 目录不进 `sel`：菜单按路径前缀自己展开「该目录下所有变更文件」
            onContext({ path: row.path, isDir: true }, x, y, pane);
          }}
        />
      );
    }
    // 树里不重复目录前缀（层级已经表达了路径），缩进 + 引导线顶替了它
    return fileRow(row.key, row.change, row.depth, false);
  };

  /** 平铺模式的第 index 行（保持老实现：直接取 list）。 */
  const flatRow = (index: number): ReactElement | null => {
    const change = list[index];
    return change === undefined
      ? null
      : fileRow(`${change.staged ? 's' : 'u'}-${change.path}`, change, 0, true);
  };

  /** 当前模式下第 index 行。 */
  const rowAt = (index: number): ReactElement | null => {
    if (!tree) {
      return flatRow(index);
    }
    const row = rows[index];
    return row === undefined ? null : renderRow(row);
  };

  return (
    <div className={`chg-pane ${extraClass} ${total === 0 ? 'is-empty' : ''}`}>
      <div className="chg-group-title">
        {/*
         * 视图切换按钮在最左（v0.3.18）。
         *
         * 需求原话「视图切换按钮放到左边」—— 它改的是**这一列的呈现方式**，
         * 位置在组名之前读起来才是「先选视角、再看内容」；原来挂在右侧动作区里，
         * 与「全部暂存」那几个**动作**按钮混在一起，形状和语义都对不上。
         * 空的框（`total === 0`）仍然不渲染它：没有行可分组，切了也没有任何变化。
         */}
        {total === 0 ? null : (
          <button
            className="chg-view-btn"
            type="button"
            data-pane={pane}
            // 图标按钮必须有可读名字：读屏用户看不到那个小方块
            aria-label={tree ? '切换为平铺视图' : '切换为树视图'}
            aria-pressed={tree}
            disabled={dense}
            {...tip(
              dense
                ? {
                    title: '已固定为树视图',
                    desc: `文件超过 ${CHG_DENSE_ROWS} 个，按目录收起显示；点目录可以逐个展开`,
                  }
                : tree
                  ? '切换为平铺视图'
                  : { title: '切换为树视图', desc: '按目录分组' },
            )}
            onClick={onToggleTree}
          >
            {tree ? <IconFlat /> : <IconTree />}
          </button>
        )}
        {/*
         * 「全部展开 / 全部收起」（v0.3.17 散条起只在**树视图**出现；v0.4.4 挪到左侧 + 图标化）。
         *
         * 位置：紧挨视图切换那颗、在组名之前 —— 三颗都是「这一列的呈现方式」，读成同一簇；
         * 尺寸口径也一致（`.chg-fold-btn` 与 `.chg-view-btn` 共用同一条规则），
         * 间距直接用组头自己的 `gap: 6px`，不再为这一簇单独写 margin。
         *
         * 图标化后**没有文字**，所以 `aria-label`（读屏唯一入口）与 `title`（鼠标提示）
         * 一个都不能省；`data-act` / `data-pane` 是多个契约测试的定位锚点，也保留。
         * 字形上与右侧「全部暂存 / 取消暂存」那对三支箭头刻意区分（见 `IconUnfoldAll`）。
         *
         * 幂等：已经是全展开时点「展开」不做任何事（见本文件 `setAllDirs`）。
         */}
        {total === 0 || !tree ? null : (
          <>
            <button
              className="chg-fold-btn"
              type="button"
              data-pane={pane}
              data-act="expand-all"
              aria-label={`全部展开${title}的目录`}
              {...tip('全部展开目录')}
              onClick={onExpandAll}
            >
              <IconUnfoldAll />
            </button>
            <button
              className="chg-fold-btn"
              type="button"
              data-pane={pane}
              data-act="collapse-all"
              aria-label={`全部收起${title}的目录`}
              {...tip({ title: '全部收起目录', desc: '只留文件，目录折起来' })}
              onClick={onCollapseAll}
            >
              <IconFoldAll />
            </button>
          </>
        )}
        <span className="g-name">{title}</span>
        <span className="g-count">{total}</span>
        <span className="g-hint">{hint}</span>
        {total === 0 ? null : (
          <span className="chg-head-actions">
            {/*
             * v0.4.4：这一组里**只剩**「整组进出暂存区」那一颗。
             * 视图切换与「全部展开 / 全部收起」都已搬到组头左侧 —— 它们改的是呈现方式，
             * 不是动作；`margin-left: auto` 留在这里，负责把这一颗压到最右端。
             */}
            <button
              className="chg-bulk ico"
              type="button"
              disabled={locked || bulkBusy}
              aria-label={actionLabel}
              {...tip(actionLabel)}
              onClick={onBulk}
            >
              {bulkBusy ? (
                <span className="loading-spin is-sm" aria-hidden="true" />
              ) : pane === 'unstaged' ? (
                <IconAllDown />
              ) : (
                <IconAllUp />
              )}
            </button>
          </span>
        )}
      </div>
      {/* 冲突行：置顶平铺，不进树，也不进虚拟滚动（必须一眼看到） */}
      {pinnedList.length === 0 ? null : (
        <div className="chg-pinned" role="group" aria-label="未解决的冲突">
          {pinnedList.map((change) => fileRow(`u-${change.path}`, change, 0, true))}
        </div>
      )}
      {list.length === 0 ? (
        // 状态还没读回来 → 这不是"没有改动"，是"还不知道"（原来会闪一下「工作区干净」）
        total > 0 ? null : loading ? (
          <div className="chg-empty is-loading" role="status" aria-live="polite">
            <span className="loading-spin is-sm" aria-hidden="true" />
            正在读取工作区状态…
          </div>
        ) : (
          <div className="chg-empty">{emptyText}</div>
        )
      ) : (
        <div className="chg-rows" ref={scrollRef}>
          {virtual ? (
            <div
              className="chg-rows-inner"
              style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}
            >
              {virtualItems.map((item) => {
                const content = rowAt(item.index);
                if (content === null) {
                  return null;
                }
                return (
                  <div
                    key={item.key}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: `${item.size}px`,
                      transform: `translateY(${item.start}px)`,
                    }}
                  >
                    {content}
                  </div>
                );
              })}
            </div>
          ) : tree ? (
            rows.map((row) => renderRow(row))
          ) : (
            list.map((change) => fileRow(`${change.staged ? 's' : 'u'}-${change.path}`, change, 0, true))
          )}
        </div>
      )}
    </div>
  );
}

export function ChangeList(): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const status = useAppStore((state) => state.status);
  const statusLoading = useAppStore((state) => state.statusLoading);
  const sel = useAppStore((state) => state.sel);
  const pendingStage = useAppStore((state) => state.pendingStage);
  const selectChange = useAppStore((state) => state.selectChange);
  const stageFile = useAppStore((state) => state.stageFile);
  const unstageFile = useAppStore((state) => state.unstageFile);
  const stageAllFiles = useAppStore((state) => state.stageAllFiles);
  const unstageAllFiles = useAppStore((state) => state.unstageAllFiles);
  const openFileDiff = useAppStore((state) => state.openFileDiff);
  const setMenu = useAppStore((state) => state.setMenu);
  const treeUnstaged = useAppStore((state) => state.prefs.changeTreeUnstaged);
  const treeStaged = useAppStore((state) => state.prefs.changeTreeStaged);
  const chgCollapsed = useAppStore((state) => state.chgCollapsed);
  const toggleChgView = useAppStore((state) => state.toggleChgView);
  const toggleChgDir = useAppStore((state) => state.toggleChgDir);

  const menu = useAppStore((state) => state.menu);
  const changes = status?.changes ?? [];

  /*
   * 树顶根行的名字（v0.9）：仓库文件夹名。
   *
   * 后端 `RepoSnapshot.name` 已经是目录名，理论上不会空；空的时候退回
   * 「`repo.path` 的最后一段」兜住（比如用户直接 `open_repo` 到某个盘根）。
   * 没有仓库（首屏 / 关闭标签页后）时给空串 —— `buildChgRows` 见到空串就不画根行。
   */
  const rootLabel = useMemo(() => {
    if (repo === null) {
      return '';
    }
    return repo.name !== '' ? repo.name : baseName(repo.path);
  }, [repo]);

  /*
   * 分桶 + 排序只算一次：每次 store 变动（选中、菜单开合…）都重排一遍没有意义。
   *
   * v0.3.1：冲突行（`status === 'U'`）先单独挑出来 —— 它们**不进树**，
   * 在校验 / 解决冲突之前，「目录分组」对它们没有任何帮助，而置顶平铺才看得见。
   */
  const conflicts = useMemo(
    () => sortUnstaged(changes.filter((change) => change.status === 'U')),
    [changes],
  );
  const conflictSet = useMemo(
    () => new Set(conflicts.map((change) => change.path)),
    [conflicts],
  );
  const staged = useMemo(() => changes.filter((change) => change.staged), [changes]);
  const unstaged = useMemo(
    () =>
      sortUnstaged(
        changes.filter((change) => !change.staged && !conflictSet.has(change.path)),
      ),
    [changes, conflictSet],
  );
  const selSet = useMemo(() => new Set(sel), [sel]);

  /*
   * 「文件过多」→ 强制树视图 + 全部收起（v0.4.11）。
   *
   * 为什么阈值在这里而不是后端：后端现在**永远**把未跟踪文件列全（原来的
   * `--untracked-files=no` 降级会把新建文件整批藏起来，用户只能回命令行 `git add`）。
   * 「多到铺不下」是**显示问题**，就在这里收：超过 50 行 → 树视图 + 只留目录行。
   * 用户随后点目录照常展开，展开后的行数仍由虚拟滚动兜住。
   */
  const denseUnstaged = unstaged.length > CHG_DENSE_ROWS;
  const denseStaged = staged.length > CHG_DENSE_ROWS;
  const treeUnstagedShown = treeUnstaged || denseUnstaged;
  const treeStagedShown = treeStaged || denseStaged;

  /**
   * v1.2.12：当前两框**从上到下实际渲染出来的文件行顺序**（`Shift` 连选的切片依据）。
   *
   * 为什么不复用 store 的 `visibleOrder`：平铺视图两者一致，但树视图里文件按目录分组、
   * 目录内按名字排、折叠目录的子行不渲染 —— 用平铺顺序切出来的区间在树里视觉上会断成
   * 几段（既有问题）。这里用和渲染**同一个** `buildChgRows`（含折叠、根行、未暂存冲突置顶）
   * 把两框拍平，顺序天然与眼睛看到的一致。
   *
   * 冲突行置顶平铺在未暂存框最上面，且不进 `unstaged`，所以先放全部冲突、再放未暂存树的
   * 文件行、最后放已暂存框。`seen` 兜底去重（理论上冲突文件未暂存；若后端给了
   * `staged=true` 的冲突条，`staged` 里也会有它，别让同一路径出现两次）。
   */
  const displayOrder = useMemo(() => {
    const order: string[] = [];
    const seen = new Set<string>();
    const push = (path: string): void => {
      if (!seen.has(path)) {
        seen.add(path);
        order.push(path);
      }
    };
    const filesOf = (list: FileChange[], tree: boolean, collapsed: string[]): void => {
      if (tree) {
        for (const row of buildChgRows(list, collapsed, true, rootLabel)) {
          if (row.kind === 'file') {
            push(row.path);
          }
        }
      } else {
        for (const change of list) {
          push(change.path);
        }
      }
    };
    for (const change of conflicts) {
      push(change.path);
    }
    filesOf(unstaged, treeUnstagedShown, chgCollapsed.unstaged);
    filesOf(staged, treeStagedShown, chgCollapsed.staged);
    return order;
  }, [
    conflicts,
    unstaged,
    staged,
    treeUnstagedShown,
    treeStagedShown,
    chgCollapsed,
    rootLabel,
  ]);

  /*
   * 进入「文件过多」的那一刻自动全部收起。
   *
   * 只在**换仓库**或**首次变密集**时收一次（`denseKeyRef` 记的是仓库路径）：
   * 每次刷新都收会把用户刚展开的目录按回去 —— 那是比铺满两屏更烦的事。
   * `setChgCollapsed` 是一次 set（逐个 `toggleChgDir` 会 set 上百次）。
   */
  const setChgCollapsed = useAppStore((state) => state.setChgCollapsed);
  const denseKeyRef = useRef<{ unstaged: string; staged: string }>({ unstaged: '', staged: '' });
  useEffect(() => {
    const key = repo?.path ?? '';
    const plan: { pane: ChangePaneKey; dense: boolean; list: FileChange[] }[] = [
      { pane: 'unstaged', dense: denseUnstaged, list: unstaged },
      { pane: 'staged', dense: denseStaged, list: staged },
    ];
    for (const { pane, dense, list } of plan) {
      if (!dense) {
        denseKeyRef.current[pane] = '';
        continue;
      }
      if (denseKeyRef.current[pane] === key) {
        continue;
      }
      denseKeyRef.current[pane] = key;
      const dirs = buildChgRows(list, [], true, rootLabel)
        .filter((row) => row.kind === 'dir' && row.path !== CHG_ROOT_PATH)
        .map((row) => row.path);
      setChgCollapsed(pane, dirs);
    }
  }, [denseUnstaged, denseStaged, unstaged, staged, rootLabel, repo, setChgCollapsed]);

  const bulkBusy = pendingStage === '*';
  const locked = pendingStage !== null;
  const busyPath = pendingStage === null || pendingStage === '*' ? null : pendingStage;

  /**
   * 右键：该行不在选中集合里 → 先把它变成唯一选中（原型行为）。
   *
   * 用 ref 读最新 `sel`，避免把 `sel` 放进闭包导致回调身份变化（`memo` 会失效）。
   */
  const selRef = useRef(sel);
  useEffect(() => {
    selRef.current = sel;
  }, [sel]);

  const openDiff = useCallback(
    (change: FileChange): void => {
      void openFileDiff({
        path: change.path,
        status: change.status,
        source: change.staged ? 'worktreeStaged' : 'worktreeUnstaged',
        object: null,
        contextLabel: `工作区 · ${change.staged ? '已暂存' : '未暂存'}`,
      });
    },
    [openFileDiff],
  );

  const onPick = useCallback(
    (
      change: FileChange,
      event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean },
    ): void => {
      const mode = event.shiftKey ? 'range' : event.ctrlKey || event.metaKey ? 'toggle' : 'single';
      // v1.2.12：把当前实际渲染顺序一起给 store，`range` 在树视图里按可见行切片
      selectChange(change.path, mode, displayOrder);
    },
    [selectChange, displayOrder],
  );

  const onToggleStage = useCallback(
    (change: FileChange): void => {
      if (change.staged) {
        void unstageFile(change);
      } else {
        void stageFile(change);
      }
    },
    [stageFile, unstageFile],
  );

  const onContext = useCallback(
    (target: ChangeContextTarget, x: number, y: number, pane: ChangePaneKey): void => {
      /*
       * 只有文件行才「右键即选中」：目录行不进 `sel`（它不是一个文件路径），
       * 菜单里的批量动作由 `ChangeContextMenu` 按目录前缀自己展开。
       */
      if (!target.isDir && !selRef.current.includes(target.path)) {
        selectChange(target.path, 'single');
      }
      setMenu({ kind: 'changeCtx', x, y, path: target.path, isDir: target.isDir, pane });
    },
    [selectChange, setMenu],
  );

  const stageAll = useCallback((): void => {
    void stageAllFiles();
  }, [stageAllFiles]);

  const unstageAll = useCallback((): void => {
    void unstageAllFiles();
  }, [unstageAllFiles]);

  const toggleTreeUnstaged = useCallback((): void => {
    toggleChgView('unstaged');
  }, [toggleChgView]);

  const toggleTreeStaged = useCallback((): void => {
    toggleChgView('staged');
  }, [toggleChgView]);

  /**
   * 全部展开 / 全部收起（v0.3.17 散条）。
   *
   * 只调既有的 `toggleChgDir`（**不新增 store 动作**）：先算出这一框里所有目录路径，
   * 再对「当前状态与目标不一致」的那些各 toggle 一次 —— 因此**幂等**：
   * 已经全展开时再点「展开」一次也不会调任何东西，不会抖。
   *
   * 目录清单来自 `buildChgRows(list, [], true, rootLabel)` 的 `kind === 'dir'` 行
   * （与渲染树用的是同一个纯函数，不另算一套）。
   */
  const setAllDirs = useCallback(
    (pane: ChangePaneKey, expand: boolean): void => {
      const files = pane === 'unstaged' ? unstaged : staged;
      const collapsedNow = chgCollapsed[pane];
      const dirs = buildChgRows(files, [], true, rootLabel)
        .filter((row) => row.kind === 'dir')
        .map((row) => row.path)
        .filter((dir) => dir !== CHG_ROOT_PATH);
      for (const dir of dirs) {
        const isCollapsed = collapsedNow.includes(dir);
        if (expand ? isCollapsed : !isCollapsed) {
          toggleChgDir(pane, dir);
        }
      }
    },
    [chgCollapsed, rootLabel, staged, toggleChgDir, unstaged],
  );

  const expandAllUnstaged = useCallback((): void => {
    setAllDirs('unstaged', true);
  }, [setAllDirs]);
  const collapseAllUnstaged = useCallback((): void => {
    setAllDirs('unstaged', false);
  }, [setAllDirs]);
  const expandAllStaged = useCallback((): void => {
    setAllDirs('staged', true);
  }, [setAllDirs]);
  const collapseAllStaged = useCallback((): void => {
    setAllDirs('staged', false);
  }, [setAllDirs]);

  const toggleDirUnstaged = useCallback(
    (path: string): void => {
      toggleChgDir('unstaged', path);
    },
    [toggleChgDir],
  );

  const toggleDirStaged = useCallback(
    (path: string): void => {
      toggleChgDir('staged', path);
    },
    [toggleChgDir],
  );

  /** AC-7：空态文案逐字对齐 PRD（有改动 vs 工作区干净 两套）。 */
  const unstagedEmpty = changes.length
    ? '没有未暂存的改动'
    : '工作区干净 · 在编辑器里改点东西，这里就会出现';
  const stagedEmpty = changes.length
    ? '暂存区还没有文件 · 把上面的文件暂存进来（悬停行右侧，或右键菜单）'
    : '提交前先把文件暂存进来';

  return (
    <div className="chg-body">
      <div className="chg-panes">
        <ChangePane
          pane="unstaged"
          title="未暂存"
          list={unstaged}
          actionLabel="全部暂存"
          hint="改动仍在工作区"
          emptyText={unstagedEmpty}
          extraClass="is-unstaged"
          bulkBusy={bulkBusy}
          locked={locked}
          loading={statusLoading}
          busyPath={busyPath}
          selSet={selSet}
          tree={treeUnstagedShown}
          dense={denseUnstaged}
          collapsed={chgCollapsed.unstaged}
          rootLabel={rootLabel}
          onBulk={stageAll}
          onToggleTree={toggleTreeUnstaged}
          onExpandAll={expandAllUnstaged}
          onCollapseAll={collapseAllUnstaged}
          onToggleDir={toggleDirUnstaged}
          onPick={onPick}
          onOpen={openDiff}
          onToggleStage={onToggleStage}
          onContext={onContext}
          pinned={conflicts}
        />
        <ChangePane
          pane="staged"
          title="已暂存"
          list={staged}
          actionLabel="全部取消暂存"
          hint={staged.length === 0 ? '' : '这次提交会带上它们'}
          emptyText={stagedEmpty}
          extraClass="is-staged"
          bulkBusy={bulkBusy}
          locked={locked}
          loading={statusLoading}
          busyPath={busyPath}
          selSet={selSet}
          tree={treeStagedShown}
          dense={denseStaged}
          collapsed={chgCollapsed.staged}
          rootLabel={rootLabel}
          onBulk={unstageAll}
          onToggleTree={toggleTreeStaged}
          onExpandAll={expandAllStaged}
          onCollapseAll={collapseAllStaged}
          onToggleDir={toggleDirStaged}
          onPick={onPick}
          onOpen={openDiff}
          onToggleStage={onToggleStage}
          onContext={onContext}
        />
      </div>

      {/* 提交框已经搬到 E 区（`DetailPanel` 的变更分支顶部）：
          它跟着「这次要提交什么」走，而不是跟着左侧列表的滚动容器走 ——
          放在这里时它得挤在两个框下面，长列表一滚就离预览很远。 */}

      {/* 底部这条只在「已经有列表」时补一句：列表还空着的时候，两个框里已经各有一个
          转圈占位了，再叠一条就是同一句话说三遍 */}
      {statusLoading && changes.length > 0 ? (
        <div className="chg-loading">正在读取工作区状态…</div>
      ) : null}

      {menu?.kind === 'changeCtx' && menu.path !== undefined ? (
        <ChangeContextMenu
          x={menu.x ?? 0}
          y={menu.y ?? 0}
          path={menu.path}
          isDir={menu.isDir === true}
          pane={menu.pane}
          onClose={() => {
            setMenu(null);
          }}
        />
      ) : null}
    </div>
  );
}
