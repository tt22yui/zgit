/**
 * 两个「文件清单」共用的行组件（v0.3.20）。
 *
 * ## 为什么要合并
 *
 * 变更列表（D 区）与详情面板（E 区）的文件清单是**同一件事**：一行 = 一个文件，
 * 左边一颗状态徽标 + 一颗类型图标，中间「目录（次要色）+ 文件名」，右边 `+N -M`。
 * v0.3.18 把几何收进了 `.list-row`、v0.3.19 把 `.p` / `.n` 也升进基类，但**组件仍是两个**
 * （`ChangeList.tsx` 的 `ChangeRow` / `DirRow` 与 `DetailPanel.tsx` 的 `FileRow`）：
 * 长相是抄齐了，可只要有两条渲染路径，下一次改动就会有一条被落下 —— 这两版轮流
 * 走样的正是这个形态。这一版把「一行」收成一颗组件，场景差异全部由 props 表达。
 *
 * ## 场景差异怎么表达（不写 if/else 大分支）
 *
 * | 差异 | 表达方式 | 变更列表 | 详情面板 |
 * | --- | --- | --- | --- |
 * | 根类名 | `className`（必填） | `chg-row` | `d-file` |
 * | 点线引导线 | `guides` | 传（树视图逐层画） | 不传（详情树只有一层，线会悬空） |
 * | 行尾操作区 | `trailing`（渲染函数） | 传（暂存 / 取消暂存按钮） | 不传 |
 * | 「本文件」角标 | `tag` | 不传 | 传（`tag-scope`） |
 * | 文件范围 / 加重 | `scope` / `emph` | 不传 | 传（`is-scope` / `is-emph`） |
 * | 改名行 | `originalPath` | 不传（只显示新路径，一直是这个行为） | 传（`旧 → 新`） |
 * | 单击语义 | `onPick` | 选中（带 shift/ctrl/meta） | 开比对 |
 * | 双击 | `onDoubleClick` | 传（开比对） | 不传（单击就是开比对） |
 * | 右键 | `onContextMenu(x, y)` | 包一层带上 `{path, isDir:false}` | 只交坐标 |
 *
 * `memo` 保留：变更列表会虚拟滚动，同一行被复用时不该因为别处的 state 变动重渲染。
 *
 * 类名契约（样式表与既有用例都按它查询）：
 * - 行根元素 = 场景类 + `list-row` + 状态类；
 * - 子元素依次是 `st is-badge` → `chg-ico` → `p` → `n`（+ 可选 `row-act`）；
 * - 目录行 = `chg-caret` → `chg-ico is-dir` → `p > .dir`（+ 可选 `.d-dir-count`）。
 *   目录名**不分场景**地只挂 `dir`：以前它按场景改名（`.chg-dir` 一个、`.d-dir-name` 一个），
 *   于是两棵树各有一份省略号规则，还会把详情的 `d-` 类串进左侧的 DOM。
 */
import { memo, type MouseEvent as ReactMouseEvent, type ReactElement, type ReactNode } from 'react';

import { useClickAnim } from '../hooks/useClickAnim';
import { baseName, dirName, statParts } from '../lib/paths';
import type { FileStatus } from '../lib/types';
import { FileIcon } from './FileIcon';
import { StatusBadge } from './StatusBadge';
import { tip } from './Tooltip';

/** 行左右内边距，与 `.list-row { padding: 0 10px }` 一致（缩进在它之上叠加）。 */
export const ROW_PAD_X = 10;
/**
 * 树视图每层的缩进步长（v0.9：14 → 16）。
 *
 * 16 而不是 14 是为了给引导线留出「看得清的空隙」：引导线落在上一层 caret 的中心，
 * 与下一层内容起点之间有 `ROW_INDENT - ROW_CARET_W / 2` 的距离，14 时只剩 8px，
 * 竖线会贴上文字。`styles.css` 的 `.chg-dir` 注释同步写着这个数。
 */
export const ROW_INDENT = 16;
/** caret 的盒子宽度，与 `.chg-caret { width: 12px }` 一致（引导线要对其中心）。 */
export const ROW_CARET_W = 12;
/**
 * 第 0 层引导线的 x 坐标 = 根行 caret 的中心（`ROW_PAD_X + ROW_CARET_W / 2`）。
 *
 * 之后每层加一个 `ROW_INDENT`，于是「某个祖先的 caret 中心」与「它后代那一层的
 * 引导线」永远重合 —— 这就是视觉上「线从 caret 底下穿过去」的来源。
 * （1px 线取整数左边，实际中心偏 0.5px，肉眼无差。）
 */
export const ROW_GUIDE_LEFT = ROW_PAD_X + ROW_CARET_W / 2;

/**
 * 单击时带出来的修饰键（v0.3.20）。
 *
 * 不提 `MouseEvent` 而是只描述用得上的三个布尔：这样「鼠标单击」与「键盘 Enter/Space」
 * 可以走同一个回调（键盘事件补一组全 `false`），调用方也不必知道事件类型。
 * 真实的 `MouseEvent` / `KeyboardEvent` 都结构兼容这个形状。
 */
export interface RowPickMods {
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}

/** 键盘触发的「选中 / 打开」：没有修饰键。 */
const NO_MODS: RowPickMods = { shiftKey: false, ctrlKey: false, metaKey: false };

/** 行尾操作槽的渲染上下文（按钮由调用方组装，`FileRow` 只负责槽位与状态）。 */
export interface FileTrailingState {
  /** 有写操作在进行中（批量或别的行）→ 按钮禁用 */
  disabled: boolean;
  /** 正在写的就是**这一行** → 按钮显示转圈 */
  busy: boolean;
}

/**
 * 一行文件改动的 props。
 *
 * 必填项刻意压到最少（状态 / 路径 / 两处统计 / 场景类名 / 单击回调），其余都是
 * 「不传就没有」的开关 —— 这样一条 `FileRow` 在两种场景里读起来仍然是「一行文件」。
 */
export interface FileRowProps {
  /** 改动语义（徽标形状 + 配色 + 读屏文案） */
  status: FileStatus;
  /** 文件路径（同时是类型图标的推断依据） */
  path: string;
  /** 新增行数（`null` = 取不到，显示 `+?`） */
  add: number | null;
  /** 删除行数（`null` = 取不到，显示 `-?`） */
  del: number | null;
  /**
   * 场景类名（必填）：变更列表传 `chg-row`，详情面板传 `d-file`。
   *
   * 行的几何 / 悬停 / 选中全在共用的 `.list-row` 上，这个类只承接场景专有的
   * `gap` 与状态修饰（`.chg-row.is-busy` / `.d-file.is-scope` …），既有用例也靠它定位。
   */
  className: string;
  /**
   * 改名前的旧路径（v0.3.19）；不是改名行时传 `null` / 不传。
   *
   * 变更列表**一直只显示新路径**，所以它不传这个 prop —— 两边「显示不显示箭头」
   * 这件事因此变成一处数据差异，而不是组件里的一个分支。
   */
  originalPath?: string | null;
  /** 树视图层级（决定内联缩进） */
  depth?: number;
  /** 是否在文件名前带目录前缀（树视图传 false，路径已由层级表达） */
  showDir?: boolean;
  /** 选中（`is-sel`；变更列表另挂一个同色的 `is-active`） */
  selected?: boolean;
  /** 详情面板：这一行就是「正在看历史的那个文件」（`is-scope`，只有标记不带行为） */
  scope?: boolean;
  /** 详情面板：加重（多文件时才给，铺淡底 + 文件名加粗） */
  emph?: boolean;
  /** 详情面板：`emph` 时那颗「本文件」角标 */
  tag?: boolean;
  /** 要不要画逐层点线引导线（变更树的树视图才需要） */
  guides?: boolean;
  /** 正在写的就是这一行（压暗 + 槽位转圈） */
  busy?: boolean;
  /** 有写操作在进行中（只影响行尾按钮，行的点击不受影响） */
  disabled?: boolean;
  /** 行尾操作槽：变更列表传，用来放行内暂存按钮 */
  trailing?: (state: FileTrailingState) => ReactNode;
  /**
   * `data-path`（变更列表必须传：右键菜单、折叠记忆、用例都按它找行）。
   *
   * 详情面板的行没有这个属性（它原来就没有），所以这里是可选的 —— `undefined`
   * 时 React 不会输出该属性。
   */
  dataPath?: string;
  /**
   * 悬浮提示**的文字**（不是 `tip()` 的 handler）；不传时用路径本身。
   *
   * 这里刻意只收字符串：`memo(FileRow)` 是浅比较，把 `{...tip()}` 的 5 个 handler
   * 当 props 传进来会每帧都破一次比较。气泡在本组件**内部**渲染时才展开
   * （见 `.p` 那处 `{...tip(title ?? display)}`）。
   */
  title?: string;
  /** 单击（鼠标那一下带上 shift/ctrl/meta；键盘 Enter/Space 走同一个回调，修饰键全 false） */
  onPick: (mods: RowPickMods) => void;
  /** 双击（只有变更列表传：它用双击开比对，详情面板单击就开） */
  onDoubleClick?: () => void;
  /** 右键（`preventDefault` 已由本组件做过，这里只接坐标） */
  onContextMenu?: (x: number, y: number) => void;
}

/**
 * 一行的竖向点线引导线（v0.9）：每层祖先一条，`depth` 条。
 *
 * 为什么是绝对定位的装饰块而不是 `border-left` / `::before`：
 * - 缩进由行内 `padding-left` 给出，这里只画线，**不能**再影响布局（虚线间距在
 *   不同浏览器里不一致，且宽度会被算进盒宽）；
 * - 点线必须由 `linear-gradient` + `background-size: 1px 4px` 画（见 `.chg-guide`），
 *   于是每条线都是一个独立元素、可以按层级给不同 `left`。
 *
 * `data-guide` 是给测试用的可断言属性（条数 == depth）。
 */
function Guides({ depth }: { depth: number }): ReactElement | null {
  if (depth <= 0) {
    return null;
  }
  return (
    <>
      {Array.from({ length: depth }, (_unused, level) => (
        <span
          key={level}
          className="chg-guide"
          data-guide={level}
          aria-hidden="true"
          style={{ left: `${ROW_GUIDE_LEFT + level * ROW_INDENT}px` }}
        />
      ))}
    </>
  );
}

/** 实心三角（展开/折叠标记）：朝右，CSS 靠 `rotate` 换成朝下 / 朝上。 */
function IconTri(): ReactElement {
  return (
    <svg viewBox="0 0 12 12" width="9" height="9" fill="none" aria-hidden="true">
      <path d="M3.5 2L9 6l-5.5 4z" fill="currentColor" />
    </svg>
  );
}

/** 一段目录前缀（`src/app/`）；空串时不渲染空壳。 */
function DirSeg({ value }: { value: string }): ReactElement | null {
  if (value === '') {
    return null;
  }
  return <span className="dir">{`${value}/`}</span>;
}

/**
 * 一行「显示 / 播报用的路径」（v0.3.20 导出）。
 *
 * 改名行是 `旧路径 → 新路径`，其余就是路径本身。抽成纯函数是为了让调用方拼
 * `title` 时不必把「空串不算改名」这条判据再抄一遍 —— 抄第二遍就一定会有一次抄错。
 */
export function displayPath(path: string, originalPath: string | null = null): string {
  const renamed = originalPath !== null && originalPath !== '';
  return renamed ? `${originalPath} → ${path}` : path;
}

/**
 * 一行文件：状态徽标 + 类型图标 + 路径（可选改名 `旧 → 新`）+ `+N -M`。
 *
 * 事件语义由调用方决定（`onPick` / `onDoubleClick` / `onContextMenu` 都是「交出去」），
 * 组件自己只负责两件所有场景都要的事：点击回执动画、`Enter`/`Space` 与鼠标一致。
 */
export const FileRow = memo(function FileRow({
  status,
  path,
  add,
  del,
  className,
  originalPath = null,
  depth = 0,
  showDir = true,
  selected = false,
  scope = false,
  emph = false,
  tag = false,
  guides = false,
  busy = false,
  disabled = false,
  trailing,
  dataPath,
  title,
  onPick,
  onDoubleClick,
  onContextMenu,
}: FileRowProps): ReactElement {
  const parts = statParts(add, del);
  /*
   * 改名判定（v0.3.19）：`origPath` 非 `null` 且非空串就是改名行。
   *
   * 这里**不再判 `status === 'R'`**：后端只在 R / C（重命名 / 复制）上产出 `origPath`，
   * 拿到非空 `origPath` 本身就已经说明是改名；再加一条 `status === 'R'` 只会把 C 判成
   * 「不是改名」而把旧路径吞掉。空串那条判据与 `lib/paths.ts::changeDisplayPath` 一致，
   * 免得出现「变更列表没有箭头、详情里却有一个只剩新路径的箭头」这种自相矛盾的画面。
   */
  const renamed = originalPath !== null && originalPath !== '';
  /** 旧路径（非改名行时是空串）—— 取成 `string` 之后 JSX 里不必再做窄化。 */
  const from = renamed ? originalPath : '';
  const display = displayPath(path, originalPath);
  /*
   * 目录 / 文件名分段（v0.3.19）：两边都用**同一对纯函数**（`dirName` / `baseName`），
   * 不在这里手写 `lastIndexOf('/')` —— 各写一份迟早会在尾斜杠 / 反斜杠上分岔。
   */
  const dir = dirName(path);
  const origDir = dirName(from);
  /*
   * 点击回执（v0.3.2）：`is-tap` 150ms 的「缩一下 + 左竖条」。
   *
   * 为什么放在行里而不是提到父级：双击（变更）或单击（详情）会去**新建一个系统窗口**，
   * 建窗的几十~几百毫秒里主窗口必须立刻给出「我收到了」，否则就像点空了。
   * 用 `event.currentTarget` 而不是查 DOM —— 虚拟滚动下同一行会被复用，
   * 按选择器找会打到别的行上。
   */
  const tap = useClickAnim('is-tap');

  /*
   * 状态类拼装（v0.3.20）：`is-sel is-active` 由 `selected` 一次给出。
   *
   * `is-active` 是 `.chg-row.is-active { background: var(--bg-active) }` 那条老状态
   * （「选中但不是多选锚点」），颜色与 `is-sel` 相同、只在 `.chg-row` 下命中，所以详情行
   * 多挂一个它是**惰性**的；留着是为了让变更行的 DOM 与合并前逐字节一致。
   */
  const classes = [
    className,
    'list-row',
    selected ? 'is-sel is-active' : '',
    scope ? 'is-scope' : '',
    emph ? 'is-emph' : '',
    busy ? 'is-busy' : '',
  ]
    .filter((item) => item !== '')
    .join(' ');

  return (
    <div
      className={classes}
      role="button"
      tabIndex={0}
      data-path={dataPath}
      // 缩进是每行的**运行时层级**，不是行的固定几何：基类给 10px，这里按 depth 叠加
      style={{ paddingLeft: `${ROW_PAD_X + depth * ROW_INDENT}px` }}
      /*
       * 行内所有原生 `title` 都换成自绘气泡（在组件自己的 render 里 spread 不破 `memo`：
       * 浅比较只比父传的 props，这 5 个 handler 不进 props）。
       *
       * ⚠️ 气泡挂在下面的 `.p`（路径 span）上，**不是**行根：行根的 `trailing` 槽里
       * 有「暂存 / 取消暂存」按钮，它在别处写操作进行中时是 `disabled`，而 React 会跳过
       * disabled 元素的 enter 派发、祖先照常派发 —— 挂行根就会把「为什么不能点」顶成
       * 行根那句（`ai/02-lessons.md` 的坑 1）。挂 `.p` 与侧栏 `.side-name` 同手法。
       * 顺带：`.p` 本身就是 `text-overflow: ellipsis` 的容器，气泡正好承担「看完整路径」。
       */
      onClick={(event: ReactMouseEvent<HTMLDivElement>) => {
        tap(event.currentTarget, 160);
        onPick(event);
      }}
      /*
       * 双击：只有调用方传了才绑定（变更列表靠它开比对；详情面板单击就开，没有双击语义）。
       * 回执动画与单击同一套 —— 建窗期间主窗口必须立刻有反应。
       */
      onDoubleClick={
        onDoubleClick === undefined
          ? undefined
          : (event: ReactMouseEvent<HTMLDivElement>) => {
              tap(event.currentTarget, 160);
              onDoubleClick();
            }
      }
      /*
       * 右键：与 `ChangeList` / `HistoryList` 的骨架一致 —— 先 `preventDefault()` 压掉
       * 系统菜单，再把鼠标坐标交给上层开浮层。**不**顺带改选中：菜单的两项都作用在
       * 「被右键的那一行」上，把高亮挪走反而像是在说「菜单作用于高亮那行」。
       */
      onContextMenu={
        onContextMenu === undefined
          ? undefined
          : (event: ReactMouseEvent<HTMLDivElement>) => {
              event.preventDefault();
              onContextMenu(event.clientX, event.clientY);
            }
      }
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onPick(NO_MODS);
        }
      }}
    >
      <Guides depth={guides ? depth : 0} />
      <StatusBadge status={status} />
      {/*
       * 文件类型图标（v0.3.19）：位置两处逐个对齐 —— `StatusBadge` 之后、路径之前。
       * 图标按**新路径**推类型（改名时用户要看的是「改名后这个文件」）。
       */}
      <FileIcon path={path} />
      {/* 气泡挂在这里（不是行根），理由见行根上方那段注释 */}
      <span className="p" {...tip(title ?? display)}>
        {tag ? (
          <span className="tag-scope" {...tip('当前历史列表正在看这个文件')}>
            本文件
          </span>
        ) : null}
        {renamed ? (
          /*
           * 改名行：旧路径 → 新路径，**两侧各自分段**（目录次要色 + 文件名），箭头单独一段。
           * 少任何一段，用户就看不出「从哪改到哪」—— 那正是这一行存在的理由。
           */
          <>
            <DirSeg value={origDir} />
            {baseName(from)}
            <span className="arrow" aria-hidden="true">
              {' → '}
            </span>
            <DirSeg value={dir} />
            {baseName(path)}
          </>
        ) : (
          <>
            {showDir ? <DirSeg value={dir} /> : null}
            {baseName(path)}
          </>
        )}
      </span>
      <span className="n">
        <span className="a">{parts.add}</span>
        <span className="d">{parts.del}</span>
      </span>
      {trailing === undefined ? null : trailing({ disabled, busy })}
    </div>
  );
});

/** 一行目录的 props（场景差异同样由可选 props 表达）。 */
export interface DirRowProps {
  /**
   * 场景类名：变更树传 `chg-row`（与 `chg-dir` 一起构成 `.chg-row.chg-dir`），
   * 详情树传 `d-dir-row`。`chg-dir` / `list-row` 由本组件自己挂。
   */
  className: string;
  /** 目录显示名（单链压缩后可能是 `a/b/c`；根行是仓库文件夹名） */
  name: string;
  /**
   * 层级。`undefined` = **不内联缩进**（详情树只有一层，目录行停在内边距上），
   * 也意味着这一行不画引导线。
   */
  depth?: number;
  /** collapsed（`is-folded`，caret 转回 0°） */
  folded?: boolean;
  /** 要不要画逐层点线引导线（变更树传；详情树不传 —— 详情没有根行可连，线会悬空） */
  guides?: boolean;
  /**
   * 子树文件数（`.d-dir-count`）。**详情树独有**，变更树不传 —— 数量不属于「统一」的
   * 范畴：变更树的目录行 v0.9 起刻意只留 caret + 名字 + 图标（同样的信息收在 `title`）。
   */
  count?: number;
  /** 树顶的「仓库文件夹名」根行 */
  isRoot?: boolean;
  /** 目录路径（`data-path` 与折叠键）；详情树不传（它没有 `data-path`） */
  path?: string;
  /** 悬浮提示的文字（同 `FileRowProps.title`：只收字符串，气泡在组件内部展开） */
  title?: string;
  /** 单击：折叠 / 展开 */
  onClick: () => void;
  /** 右键（坐标交给上层；变更树用来开「该目录下所有变更文件」的菜单） */
  onContextMenu?: (x: number, y: number) => void;
}

/**
 * 一行目录：caret + 文件夹图标 + 目录名（+ 可选的数量）。
 *
 * 与文件行的三处不同（两种场景都一样）：
 * - 点击只折叠 / 展开，**不写 `sel`** —— 目录不是「一个文件」，把它塞进多选会让
 *   批量暂存 / 放弃拿到一个不存在的路径；
 * - 没有状态徽标、没有 `+N -M`、没有行内按钮（不能「暂存一个目录」）；
 * - caret 用 `IconTri`（SVG）而不是伪元素三角：伪元素会随 `::before` 的 `content`
 *   在字体里取字形，不同平台的点阵宽度不一样，与图标列对不齐。
 */
export const DirRow = memo(function DirRow({
  className,
  name,
  depth,
  folded = false,
  guides = false,
  count,
  isRoot = false,
  path,
  title,
  onClick,
  onContextMenu,
}: DirRowProps): ReactElement {
  const classes = [
    className,
    'chg-dir',
    'list-row',
    isRoot ? 'is-root' : '',
    folded ? 'is-folded' : '',
  ]
    .filter((item) => item !== '')
    .join(' ');

  return (
    <div
      className={classes}
      role="button"
      tabIndex={0}
      aria-expanded={!folded}
      data-path={path}
      /* 同上：组件内部 spread `tip()` 安全，`memo` 只看父传的 props */
      {...tip(title ?? '')}
      /*
       * 缩进与文件行同一个算式，但**只在给了 depth 时才内联**：详情树的目录行没有层级
       * 参数，内联一个 `10px` 会与基类的值重复（也违反「几何只写在 `.list-row` 里」）。
       */
      style={depth === undefined ? undefined : { paddingLeft: `${ROW_PAD_X + depth * ROW_INDENT}px` }}
      onClick={onClick}
      onContextMenu={
        onContextMenu === undefined
          ? undefined
          : (event: ReactMouseEvent<HTMLDivElement>) => {
              event.preventDefault();
              onContextMenu(event.clientX, event.clientY);
            }
      }
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onClick();
        }
      }}
    >
      <Guides depth={guides && depth !== undefined ? depth : 0} />
      <span className="chg-caret" aria-hidden="true">
        <IconTri />
      </span>
      <FileIcon kind="folder" />
      <span className="p">
        {/* 名字只挂共用的 `dir`：类名不再分场景，省略号 / 配色由 `.list-row .p` 一套给 */}
        <span className="dir">{name}</span>
      </span>
      {count === undefined ? null : <span className="d-dir-count">{count}</span>}
    </div>
  );
});
