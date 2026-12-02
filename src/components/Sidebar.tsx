/**
 * C 区：侧栏（v0.3 C-01~C-05）。
 *
 * 结构：`[side-filter（按需）] [side-scroll: 4 个可折叠分区]` —— **底部横条已删除**（C-04）。
 *
 * 规则：
 * - 折叠：每个分区标题是 `data-act="fold"` 的按钮，状态按「仓库 + 分区」记（C-01）；
 * - 过滤：条目总数 > 20 或过滤词非空时显示过滤框（C-02）；命中数为 0 的分区不渲染；
 * - 远程行显示**完整名**（`origin/feature/x`，C-03）；
 * - 0 条目分区：**默认收起**（v0.3.17，计划散条「侧栏几个列表如果是空的则默认收起」）——
 *   标题行、计数 0、`+` / 排序按钮都还在，点标题就展开看空态文案；收起是「视觉收起」，
 *   不是把入口藏起来。筛选态（`q` 非空）不适用这条：那时命中 0 的分区整段不渲染，
 *   用户正在找东西，块自己收起来反而像 bug。
 */
import {
  Fragment,
  useDeferredValue,
  useMemo,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from 'react';

import { branchFlag } from '../lib/refs';
import { buildRefTree, type RefFolder, type RefLeaf, type RefNode } from '../lib/refTree';
import { DEFAULT_SORT, isTimeSort, sortRefs, type SortMode } from '../lib/sort';
import { defaultStashMessage } from '../lib/stashMessage';
import { shortTime } from '../lib/time';
import { isBusyFor, useAppStore, type Section } from '../store';
import {
  IconArchive,
  IconCaret,
  IconCheck,
  IconClose,
  IconCloud,
  IconDesktop,
  IconPlus,
  IconSearch,
  IconSort,
  IconTag,
} from './Icons';
import { RefContextMenu } from './RefContextMenu';
import { FloatingMenu, withGroups, type MenuItem } from './FloatingMenu';
import { tip, tipIcon } from './Tooltip';

/**
 * 分区里超过这个条数就**默认**收起来（v0.2.0）。
 *
 * 「默认」是关键：只在用户没对这个分区表过态时生效。点过一次标题（收或展）之后
 * `fold[path][section]` 就有值，规则不再插手 —— 否则用户费力展开一个 30 条的分支
 * 列表，任何一次重渲染都会被重新折回去。
 *
 * 条数按**过滤后**算：搜「feat」只剩 3 条时不该还折着；搜完清空又回到 100 条，
 * 自然折回去。折叠态下标题旁的 `count` 徽标一直可见，收起也不至于「不知道有几条」。
 *
 * v0.3.17 起「**0 条也收起**」走的是同一条三态规则（见 `foldedOf`），阈值只管
 * 「多到该收」的那一头。
 */
const AUTO_FOLD_OVER = 10;

/**
 * 贮藏行的右键菜单（v0.1.6；v0.3.17 按计划第 8 条重排分组）。
 *
 * 组序照「看得多 → 改得多 → 改坏」：
 * 1. 恢复 · 恢复并删除 —— 这个菜单存在的理由，点得最多；
 * 2. 重命名 —— 改的是这条贮藏自己的名字，不碰工作区；
 * 3. 删除 · 删除所有的贮藏 —— 不可逆，单独一组并置底（两条都是 danger）。
 *
 * 「恢复」排在「恢复并删除」前面：两者结果只差「这条贮藏还在不在」，
 * 危险的那个靠后，误点的代价小一半。
 *
 * 「批量下载文件」没做 —— 那需要「导出若干个文件到目录」，zgit 现在只有单文件补丁。
 */
const STASH_MENU_ITEMS: MenuItem[] = withGroups([
  [
    { key: 'apply', label: '恢复' },
    { key: 'apply-drop', label: '恢复并删除' },
  ],
  [{ key: 'rename', label: '重命名' }],
  [
    { key: 'drop', label: '删除', danger: true },
    { key: 'clear', label: '删除所有的贮藏', danger: true },
  ],
]);

/**
 * 侧栏分区的排序菜单（计划第 14 条，方案 A）。
 *
 * 四档两两一组，中间一条分隔线（名称是「找一条」的排法，时间是「看最近」的排法，
 * 两种意图不该混在一堆）。当前项打 ✓，方向由措辞自带（A→Z / 新→旧），不另画箭头。
 */
const SORT_MENU_ITEMS: MenuItem[] = [
  { key: 'name-asc', label: '名称 A→Z' },
  { key: 'name-desc', label: '名称 Z→A' },
  { key: 'sep-sort', label: '', sep: true },
  { key: 'time-desc', label: '时间 新→旧' },
  { key: 'time-asc', label: '时间 旧→新' },
];

/** 排序菜单项 → `SortMode`（菜单 key 与模式同名，这里只做收窄）。 */
function asSortMode(key: string): SortMode {
  return key === 'name-asc' || key === 'name-desc' || key === 'time-asc' || key === 'time-desc'
    ? key
    : DEFAULT_SORT;
}

/** 排序模式的短标签（按钮 title 用，让用户悬停就看到当前排序）。 */
const SORT_LABEL: Record<SortMode, string> = {
  'name-asc': '名称 A→Z',
  'name-desc': '名称 Z→A',
  'time-desc': '时间 新→旧',
  'time-asc': '时间 旧→新',
};

/**
 * 排序用的取值器。
 *
 * 定义在模块级：`useMemo` 的依赖里只有列表与模式，若每次渲染现造一个对象，
 * 排序本身没问题，但语义上等于「访问器也变了」，读代码的人会以为它该进依赖。
 */
const TAG_SORT_KEYS = {
  name: (tag: { name: string }) => tag.name,
  time: (tag: { creatorDate: string }) => tag.creatorDate,
};
const STASH_SORT_KEYS = {
  name: (entry: { item: { msg: string } }) => entry.item.msg,
  time: (entry: { item: { ts: string } }) => entry.item.ts,
};

/** 一个可折叠分区的外壳。 */
function SectionShell({
  section,
  title,
  count,
  folded,
  onToggle,
  extra,
  icon,
  children,
}: {
  section: Section;
  title: string;
  count: number;
  folded: boolean;
  onToggle: () => void;
  extra?: ReactElement | null;
  /** 分组头左侧的小图标（本地=显示器 / 远端=云），与 v0.1.7 的视觉对齐 */
  icon?: ReactElement | null;
  children: ReactElement | ReactElement[];
}): ReactElement {
  return (
    <div className={`side-section ${folded ? 'is-folded' : ''}`} data-section={section}>
      <div
        className="side-title"
        data-act="fold"
        data-sec={section}
        role="button"
        tabIndex={0}
        /*
         * 提示挂在**分区名**上，不能挂在整行 `.side-title` 上：
         * 这一行里还有 ⇅ 与 `+`（它们自己带 tip），而 React 对 `disabled` 的表单控件
         * 会跳过 enter 合成事件 —— 于是「`+` 被禁用时鼠标停在它上面」会把整行的
         * `onMouseEnter` 留到最后执行，把「为什么不能点」的那条说明顶掉，只剩
         * 「展开 / 收起」。挂到分区名上，行内的子按钮就不再是「带提示的祖先的后代」，
         * 各自的说明（新建分支 / 新建标签 / 新建贮藏 / 排序）都能正常弹出。
         */
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onToggle();
          }
        }}
      >
        <IconCaret className="fold-caret" />
        {icon === undefined || icon === null ? null : <span className="side-ico">{icon}</span>}
        <span className="side-name" {...tip(folded ? '展开' : '收起')}>
          {title}
        </span>
        <span className="count">{count}</span>
        {extra ?? null}
      </div>
      <div className="side-rows">{children}</div>
    </div>
  );
}

/**
 * 一行的深度（`--d` 决定左缩进），叶子与目录共用同一套栅格。
 *
 * v0.3.8：层级**只由缩进表达**。原先这里还有一个 `Guides` 组件，按层数铺
 * 绝对定位的 1px 竖线（`.tw-guide`）；6px 的步进下三层线只隔 12px，
 * 在 26px 行高的列表里读起来像一片竖栅栏，比它要说明的层级更抢眼。
 * 删掉之后栅格一个字没动 —— `padding-left: calc(34px + var(--d) * 6px)` 还在，
 * 叶子行之间的左缘错位仍然看得出三层。
 */
const depthStyle = (depth: number): CSSProperties => ({ '--d': depth }) as CSSProperties;

/**
 * 侧栏的目录树（v0.2.2）。
 *
 * 只负责「目录行 + 递归」，叶子长什么样交给调用方：分支、标签、贮藏三种行的
 * 结构差得远，硬合并成一个组件会变成一堆 if。
 */
function Tree<T>({
  nodes,
  depth,
  scope,
  isFolded,
  onToggle,
  renderLeaf,
}: {
  nodes: readonly RefNode<T>[];
  depth: number;
  /** 折叠状态的作用域（仓库 + 分区），目录存的是自己那一段路径 */
  scope: string;
  isFolded: (scope: string, path: string) => boolean;
  onToggle: (scope: string, path: string) => void;
  renderLeaf: (leaf: RefLeaf<T>, depth: number) => ReactElement;
}): ReactElement {
  return (
    <>
      {nodes.map((node) => {
        if (node.type === 'leaf') {
          return renderLeaf(node, depth);
        }
        const folder = node as RefFolder<T>;
        const folded = isFolded(scope, folder.path);
        return (
          <Fragment key={folder.key}>
            <div
              className={`tree-row is-folder ${folded ? 'is-folded' : ''}`}
              style={depthStyle(depth)}
              role="button"
              tabIndex={0}
              aria-expanded={!folded}
              {...tip({ title: folder.path, desc: `单击${folded ? '展开' : '收起'}这个目录` })}
              onClick={() => {
                onToggle(scope, folder.path);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onToggle(scope, folder.path);
                }
              }}
            >
              <IconCaret className="tw-caret" />
              {/* v0.2.3：目录不再带文件夹图标 —— 行内图标全部去掉之后，这个图标是唯一
                  还在撑宽缩进的东西（caret 10 + 图标 13 + 两个 gap 让目录名比同级行
                  右移 35px，而这一列的空白正是「缩进过大」的来源）。层级由 caret + 缩进表达。 */}
              <span className="tw-label">{folder.name}</span>
            </div>
            {folded ? null : (
              <>
                {folder.self === null ? null : renderLeaf(folder.self, depth + 1)}
                <Tree
                  nodes={folder.children}
                  depth={depth + 1}
                  scope={scope}
                  isFolded={isFolded}
                  onToggle={onToggle}
                  renderLeaf={renderLeaf}
                />
              </>
            )}
          </Fragment>
        );
      })}
    </>
  );
}

/**
 * 排序按钮：分区标题行上、`+` 左边（18px，与 `+` 同款 `.add-btn`）。
 *
 * `what` 只进 `aria-label`：读屏念一颗光秃秃的「排序」不知道排的是什么，得带上
 * 分区主语（«排序标签» / «排序贮藏»）。气泡主行仍是「排序」，说明行给当前档位。
 */
function SortButton({
  mode,
  what,
  disabled,
  onOpen,
}: {
  mode: SortMode;
  /** 排的是什么（分区名）：只用于可访问名。 */
  what: string;
  disabled: boolean;
  onOpen: (rect: DOMRect) => void;
}): ReactElement {
  return (
    <button
      className="add-btn sort-btn"
      type="button"
      /*
       * 纯图标按钮：必须用 `tipIcon` —— 它顺带补 `aria-label`。原生 `title` 之前
       * **兼作可访问名**，换成 `tip()` 而不补名字，读屏读到的就是一颗无名按钮。
       */
      {...tipIcon({ title: '排序', desc: `当前：${SORT_LABEL[mode]}` }, `排序${what}`)}
      disabled={disabled}
      onClick={(event) => {
        // 标题行整行是折叠热区，按钮的点击不能把它一起点掉
        event.stopPropagation();
        onOpen(event.currentTarget.getBoundingClientRect());
      }}
    >
      <IconSort />
    </button>
  );
}

export function Sidebar(): ReactElement {
  const repo = useAppStore((state) => state.repo);
  const branches = useAppStore((state) => state.branches);
  const stashList = useAppStore((state) => state.stashList);
  const remoteTags = useAppStore((state) => state.remoteTags);
  const status = useAppStore((state) => state.status);
  const filter = useAppStore((state) => state.filter);
  const stash = useAppStore((state) => state.stash);
  const busy = useAppStore((state) => state.busy);
  const activeTab = useAppStore((state) => state.activeTab);
  // 侧栏的「更新 / 切换 / 贮藏 / 弹出」都只受**当前仓库**的写操作影响
  const busyHere = isBusyFor(busy, activeTab);
  const sideQ = useAppStore((state) => state.sideQ);
  const fold = useAppStore((state) => state.fold);
  /* v0.3.17：「空分区默认收起」要等数据读过一轮，判据见 `loaded` 的注释 */
  const lastRefreshAt = useAppStore((state) => state.lastRefreshAt);
  const prefs = useAppStore((state) => state.prefs);
  const setPref = useAppStore((state) => state.setPref);
  const setSideQuery = useAppStore((state) => state.setSideQuery);
  const setFold = useAppStore((state) => state.setFold);
  const selectStash = useAppStore((state) => state.selectStash);
  const setOverlay = useAppStore((state) => state.setOverlay);
  const stashPop = useAppStore((state) => state.stashPop);
  const stashApply = useAppStore((state) => state.stashApply);
  /**
   * 贮藏行的右键菜单（v0.1.6）：`{x,y}` 是视口坐标，`index` 是 `stash@{n}` 的 n。
   * 原来这里是一个 hover 才出现的「弹出」按钮，现在全部动作收进右键菜单。
   */
  const [stashMenu, setStashMenu] = useState<{
    x: number;
    y: number;
    index: number;
    msg: string;
  } | null>(null);
  /** 折叠起来的远端分组名（v0.1.7：`origin` / `upstream` 各自可收） */
  const [foldedRemotes, setFoldedRemotes] = useState<Set<string>>(() => new Set());
  /**
   * 排序菜单的锚点（计划第 14 条）：点的是哪个分区的 ⇅，菜单就从那颗按钮下方弹出。
   *
   * 存 `DOMRect` 而不是按钮节点：`FloatingMenu` 的 `rect` 锚点只吃矩形，
   * 且菜单开着这段时间里侧栏可能因为列表刷新重渲染（按钮节点会换新引用）。
   */
  const [sortMenu, setSortMenu] = useState<{ section: 'tags' | 'stash'; rect: DOMRect } | null>(
    null,
  );
  /**
   * 折叠起来的目录（v0.2.2）。key 是 `仓库:分区:路径` —— 只按路径记的话，
   * 切仓库后同名的 `feat` 会莫名其妙处于收起状态。
   */
  const [foldedDirs, setFoldedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const isDirFolded = (scope: string, path: string): boolean => foldedDirs.has(`${scope}:${path}`);
  const toggleDir = (scope: string, path: string): void => {
    setFoldedDirs((prev) => {
      const key = `${scope}:${path}`;
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };
  const checkoutBranch = useAppStore((state) => state.checkout);
  const menu = useAppStore((state) => state.menu);
  const setMenu = useAppStore((state) => state.setMenu);
  const switchEpoch = useAppStore((state) => state.switchEpoch);

  /**
   * ✓ 的弹出动画要**由切换驱动**，不能靠「`IconCheck` 一挂载就播」。
   *
   * 后者在开应用、开仓库、侧栏搜索把行过滤掉再恢复、分区折叠再展开时都会重播一次 ——
   * 那些时刻用户根本没换分支。这里用 `switchEpoch` 判断：只有比上次播过的更新才挂
   * `is-switch-pop`，播完（animationend）再记账。
   *
   * 标记可以放本地 state：侧栏是常驻组件，不像 `HistoryList` 会在「变更」视图被卸载。
   */
  const [poppedEpoch, setPoppedEpoch] = useState(switchEpoch);
  const popNow = switchEpoch > poppedEpoch;
  const onPopEnd = (event: { target: unknown; currentTarget: unknown }): void => {
    // 只认 ✓ 自己的动画收尾（子级将来的动画会冒上来，别让它提前把标记用掉）
    if (event.target !== event.currentTarget) {
      return;
    }
    setPoppedEpoch(switchEpoch);
  };

  /**
   * 右键某个分支 / 标签行 → 打开侧栏右键菜单（v0.6）。
   *
   * 位置用 `clientX/clientY`（视口坐标），与 `ChangeList` 的变更右键一致；
   * 越界由 `FloatingMenu` 的 `clampToViewport` 收口。
   */
  const openRefMenu = (
    event: { preventDefault: () => void; clientX: number; clientY: number },
    refKind: 'local' | 'remote' | 'tag',
    name: string,
  ): void => {
    event.preventDefault();
    setMenu({ kind: 'refCtx', x: event.clientX, y: event.clientY, ref: { kind: refKind, name } });
  };

  /**
   * 某个 tag 是否「仅本地存在」。
   *
   * 只有**确认过**远端（`ok === true`）才敢下结论：
   * 无 remote / 离线 / 超时（`ok=false`）或还没拿到（`null`）→ 一律 false（不显示徽标）。
   */
  const isLocalOnly = (name: string): boolean =>
    remoteTags !== null && remoteTags.ok && !remoteTags.names.includes(name);

  const totalChanges = status?.changes.length ?? 0;
  /**
   * 「当前提交」的完整 hash（侧栏的 `+` 要拿它当基点）。
   *
   * 分支的 `commitHash` 优先：它是 `for-each-ref %(objectname)` 的完整 40 位，
   * `repo.headHash` 是 `rev-parse --short` 的短 hash —— 只有当没有当前分支
   * （游离 HEAD）时才需要退回后者。两者都空（空仓库、还没加载完）时给空串，
   * 由调用方把按钮禁用掉。
   */
  const currentBranch = branches.local.find((branch) => branch.isCurrent) ?? null;
  const headRev = currentBranch?.commitHash ?? repo?.headHash ?? '';
  const total =
    branches.local.length + branches.remote.length + branches.tags.length + stashList.length;
  // 过滤用延迟值：仓库有几百个分支时，每敲一个字符同步过滤整份列表会顶掉输入手感。
  // 输入框仍绑 `sideQ`（即时回显），列表晚一帧跟上。
  const deferredQ = useDeferredValue(sideQ);
  const q = deferredQ.trim().toLowerCase();
  const showFilter = total > 20 || sideQ.trim() !== '';
  const hit = (...values: readonly string[]): boolean =>
    q === '' || values.some((value) => value.toLowerCase().includes(q));
  /**
   * 「这个标签的数据已经读过一轮没有」。
   *
   * `lastRefreshAt` 是「上次 **full** 刷新完成」的时刻（store 里有注释：probe 不续期）。
   * 用它当「加载完」的判据，是因为刚 addTab 的那一帧 `branches` / `stashList` 还是空数组
   * （`refreshTab` 的请求还没回来）—— 那时按「空」收起，用户会看到四个分区先收起、
   * 数据回来再弹开的闪烁；等它 > 0 再判，就只在「真的读过一遍、确实没有」时收。
   */
  const loaded = lastRefreshAt > 0;
  /**
   * 这个分区当前是否收起。
   *
   * 三态：用户明确收/展过就用他的（`fold` 里的布尔），没表过态才给默认值 ——
   * **空 → 收起**（v0.3.17），**超过 10 条 → 收起**（v0.2.0）。
   *
   * 三条边界：
   * - `q !== ''`（筛选态）不按「空」收：此时 `count` 是被筛过的数，且命中 0 的分区
   *   本来就不渲染（见下面的 `if (... || q === '')`），这条只是兜底；
   * - `loaded === false`（数据还没回来）不按「空」收，理由见上面 `loaded` 的注释；
   * - 用户点过标题之后 `fold[path][section]` 就有值，本函数不再插手 —— 于是「我手动
   *   展开了一个空的标签区」这件事在本次会话内一直有效，刷新多少次都不会被收回去
   *   （`fold` 只存在内存里、不进 prefs，所以这是「本次会话」的粒度，不是永久偏好）。
   */
  const foldedOf = (section: Section, count: number): boolean => {
    const explicit = fold[repo?.path ?? '']?.[section];
    if (explicit !== undefined) {
      return explicit;
    }
    if (loaded && q === '' && count === 0) {
      return true;
    }
    return count > AUTO_FOLD_OVER;
  };
  /**
   * 切换分区折叠态。
   *
   * 必须写成 `setFold(..., !foldedOf(...))` 而不是 store 里的 `!current` 取反：
   * 默认折叠时 `current` 是 `undefined`，`!undefined` 是 `true` —— 点「展开」会
   * 再收一次，永远展不开。
   */
  const toggle = (section: Section, count: number): void => {
    if (repo !== null) {
      setFold(repo.path, section, !foldedOf(section, count));
    }
  };

  const locals = branches.local.filter((branch) => hit(branch.name));
  const remotes = branches.remote.filter((branch) => hit(branch.name));
  /*
   * 标签 / 贮藏：**先筛后排**（计划第 14 条）。
   *
   * `sortRefs` 每次都返回新数组、绝不就地 `sort()` —— 入参是 store 里的原数组，
   * 就地排会把 store 改了（列表刷新时顺序还会被后端顺序覆盖，看着像「排序没生效」）。
   * 依赖只列 `branches.tags` / `stashList` / `q` / 模式：侧栏其余状态的变动不重排。
   */
  const tagMode = prefs.sort.tags;
  const stashMode = prefs.sort.stash;
  /** 时间排序生效时，标签行才补时间（见下面标签行的注释） */
  const timeSort = isTimeSort(tagMode);
  const tags = useMemo(
    () => sortRefs(branches.tags.filter((tag) => hit(tag.name)), tagMode, TAG_SORT_KEYS),
    // `hit` 只依赖 `q`（函数每次新建，不能直接进依赖数组），所以依赖里写 `q`
    [branches.tags, q, tagMode],
  );
  const stashes = useMemo(
    () =>
      sortRefs(
        stashList
          .map((item, index) => ({ item, index }))
          .filter(({ item }) => hit(item.msg, item.branch)),
        stashMode,
        STASH_SORT_KEYS,
      ),
    [stashList, q, stashMode],
  );

  /**
   * 远端分支按 remote 名分组（v0.1.7）：`origin/main` → 组 `origin`、行 `main`。
   *
   * 后端给的 `Branch.name` 是**完整名**（`origin/main`，可能还有 `upstream/...`），
   * 这里按第一个 `/` 切开。切不出 remote 的（少见，比如直接叫 `main`）自成一组。
   */
  const remoteGroups = useMemo(() => {
    const map = new Map<string, { branch: (typeof remotes)[number]; short: string }[]>();
    for (const branch of remotes) {
      const slash = branch.name.indexOf('/');
      const group = slash > 0 ? branch.name.slice(0, slash) : branch.name;
      const short = slash > 0 ? branch.name.slice(slash + 1) : branch.name;
      const list = map.get(group);
      if (list === undefined) {
        map.set(group, [{ branch, short }]);
      } else {
        list.push({ branch, short });
      }
    }
    return [...map.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, list]) => ({
        name,
        // v0.2.2：remote 名已经提到分组标题上，剩下的 `feat/x` 再按 `/` 折成目录
        tree: buildRefTree(list, { nameOf: (entry) => entry.short }),
      }));
  }, [remotes]);

  /** 本地分支的目录树（v0.2.2）。顺序沿用后端给的顺序，不重排。 */
  const localTree = buildRefTree(locals, { nameOf: (branch) => branch.name });

  /* docs/14 §3.3 白名单 14：SVN 下只做三件事 —— ①「本地」标题改「分支」；
     ② 不推「远端」区；③ 不推「贮藏」区。分区组件、树渲染、折叠状态、行样式全部复用。 */
  const isSvn = repo?.vcs === 'svn';
  /** 折叠状态的作用域：仓库 + 分区。 */
  const dirScope = (section: Section): string => `${repo?.path ?? ''}:${section}`;

  const sections: ReactElement[] = [];

  /*
   * 本地：`locals.length > 0 || q === ''`（v0.3.2 起与标签 / 贮藏一致）。
   *
   * 原来 0 条时整段不渲染，而「一个本地分支都没有」（刚 init 的空仓库、或只检出过一个
   * 标签的仓库）恰恰最需要「先建个分支」—— 标题连同 `+` 一起消失，等于把唯一的出路藏了。
   * 过滤词非空时不渲染：那时用户是在找东西。
   */
  if (locals.length > 0 || q === '') {
    sections.push(
      <SectionShell
        key="local"
        section="local"
        title={isSvn ? '分支' : '本地'}
        icon={<IconDesktop />}
        count={locals.length}
        folded={foldedOf('local', locals.length)}
        onToggle={() => {
          toggle('local', locals.length);
        }}
        extra={
          /*
           * svn 下**不给** `+`（不是禁用）：svn 的分支就是目录，建分支 = `svn copy`，
           * 本轮明确不做。留一颗禁用的按钮等于在界面上挂一个「这里本该有功能」的承诺，
           * 而侧栏要表达的是「这份工作副本挂在哪个目录上」这件事本身。
           */
          isSvn ? undefined : (
            <button
              className="add-btn"
              type="button"
              // 还没有任何提交时 `git switch -c` 无从下手：禁用并说明，别让人点了才发现
              {...tipIcon(
                headRev === '' ? { title: '新建分支', desc: '还没有提交，建不了分支' } : '新建分支',
              )}
              disabled={repo === null || headRev === ''}
              onClick={(event) => {
                event.stopPropagation();
                setOverlay('newBranch');
              }}
            >
              <IconPlus />
            </button>
          )
        }
      >
        {locals.length === 0 ? (
          <div className="side-empty">{isSvn ? '没有分支' : '没有本地分支 · 点 + 建一个'}</div>
        ) : (
          /*
            v0.2.2：本地分支按目录树渲染（`feat/x` 折成 `feat` 目录）。
            行内不再有分支图标 —— 只剩当前分支的 ✓，它走绝对定位，不占文字列。
          */
          <Tree
            nodes={localTree}
            depth={0}
            scope={dirScope('local')}
            isFolded={isDirFolded}
            onToggle={toggleDir}
            renderLeaf={(leaf, depth) => {
              const branch = leaf.item;
              const isFiltered =
                filter !== null &&
                filter.kind === 'local' &&
                filter.name === branch.name &&
                filter.short !== 'current';
              const flag = branchFlag(branch);
              return (
                <div
                  key={leaf.key}
                  className={`branch-row tree-row ${branch.isCurrent ? 'is-current' : ''} ${
                    isFiltered ? 'is-filtered' : ''
                  } ${branch.behind > 0 ? 'is-behind' : ''} ${
                    branch.isCurrent && popNow ? 'is-switch-pop' : ''
                  }`}
                  style={depthStyle(depth)}
                  /*
                   * v0.3.17（计划第 28 条收口）：给分支行一个**稳定的选择器**。
                   * 之前「获取更新」的胶囊要靠分支名文本匹配落点，本地 `main` 与
                   * 远端 `origin/main` 同时存在时会命中错的那一行。
                   * 本地行写**本地名**（`main`），远端行写**完整名**（`origin/main`），两者不撞。
                   */
                  data-branch={branch.name}
                  /*
                   * svn：这一行是**只读信息**（工作副本挂在哪），不是可操作的分支。
                   * 所以不给 `role="button"` / `tabIndex` / 双击 / 右键 —— 能聚焦却按不动
                   * 的「按钮」比一行纯文本更让人误会。
                   */
                  role={isSvn ? undefined : 'button'}
                  tabIndex={isSvn ? -1 : 0}
                  {...tip({
                    title: branch.name,
                    /* 当前分支**必须说实话**：双击在 `isCurrent` 时是 early-return，
                       原来那句「双击切换」对它就是假话。上游名两种情况都留着。 */
                    desc: isSvn
                      ? '工作副本当前所在目录（svn 下不切换分支）'
                      : (branch.upstream === null ? '' : `上游 ${branch.upstream} · `) +
                        (branch.isCurrent ? '当前分支，双击不会切换' : '双击切换到这个分支'),
                  })}
                  // 点击分支**不再联动历史列表**（D 区选择器保持不动），切换动作交给双击。
                  // `is-filtered` 只由 D 区选择器驱动，所以这里不再有 onClick。
                  {...(isSvn
                    ? {}
                    : {
                        onDoubleClick: () => {
                          if (busyHere || branch.isCurrent) {
                            return;
                          }
                          void checkoutBranch(branch.name);
                        },
                        onContextMenu: (event: ReactMouseEvent) => {
                          openRefMenu(event, 'local', branch.name);
                        },
                        onKeyDown: (event: ReactKeyboardEvent) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            if (!busyHere && !branch.isCurrent) {
                              void checkoutBranch(branch.name);
                            }
                          }
                        },
                      })}
                >
                  {branch.isCurrent ? (
                    <span className="b-ico">
                      <IconCheck onAnimationEnd={onPopEnd} />
                    </span>
                  ) : null}
                  <span className="b-name">{leaf.label}</span>
                  {flag === '' ? null : (
                    <span className={`b-flag ${flag.startsWith('↑') ? 'is-badge' : ''}`}>
                      {flag}
                    </span>
                  )}
                </div>
              );
            }}
          />
        )}
      </SectionShell>,
    );
  }

  // svn 没有 remote 表：强行渲染会出「没有远程分支」的假消息空态卡（docs/14 §2）
  if (!isSvn && remotes.length > 0) {
    sections.push(
      <SectionShell
        key="remote"
        section="remote"
        title="远端"
        icon={<IconCloud />}
        count={remotes.length}
        folded={foldedOf('remote', remotes.length)}
        onToggle={() => {
          toggle('remote', remotes.length);
        }}
      >
        {remoteGroups.map(({ name: remoteName, tree }) => (
          <div className="remote-group" key={remoteName}>
            <div
              className="remote-title"
              role="button"
              tabIndex={0}
              {...tip(foldedRemotes.has(remoteName) ? `展开 ${remoteName}` : `收起 ${remoteName}`)}
              onClick={() => {
                setFoldedRemotes((prev) => {
                  const next = new Set(prev);
                  if (next.has(remoteName)) {
                    next.delete(remoteName);
                  } else {
                    next.add(remoteName);
                  }
                  return next;
                });
              }}
            >
              <IconCaret className={`fold-caret ${foldedRemotes.has(remoteName) ? 'is-folded' : ''}`} />
              <IconCloud />
              <span>{remoteName}</span>
            </div>
            {foldedRemotes.has(remoteName) ? null : (
              // 分组标题已经占了一层，行从 depth=1 起，视觉上真的「在 origin 里面」
              <Tree
                nodes={tree}
                depth={1}
                scope={dirScope('remote')}
                isFolded={isDirFolded}
                onToggle={toggleDir}
                renderLeaf={(leaf, depth) => {
                  const branch = leaf.item.branch;
                  /*
                   * 远端行的稳定标识用**完整名**（`origin/main`）：这一层按 remote 分了组，
                   * 行内显示的是短名（`main`），直接用 `branch.name` 会和本地 `main` 撞。
                   * 两种表示（带前缀 / 不带前缀）都兼容。
                   */
                  const remoteFullName = branch.name.startsWith(`${remoteName}/`)
                    ? branch.name
                    : `${remoteName}/${branch.name}`;
                  const isFiltered =
                    filter !== null && filter.kind === 'remote' && filter.name === branch.name;
                  return (
                    <div
                      key={leaf.key}
                      className={`branch-row tree-row ${isFiltered ? 'is-filtered' : ''}`}
                      style={depthStyle(depth)}
                      /* 远端行用**完整名**（`origin/main`），与本地 `main` 分开 */
                      data-branch={remoteFullName}
                      role="button"
                      tabIndex={0}
                      {...tip({ title: branch.name, desc: '右键查看这条远端分支的历史' })}
                      // v0.1.6：侧栏**不再和历史列表联动**（历史左上方的选择器只由它自己控制）。
                      // 远程分支的唯一入口变成右键菜单里的「查看历史」。
                      onContextMenu={(event) => {
                        openRefMenu(event, 'remote', branch.name);
                      }}
                    >
                      {/* 分组把 remote 名提到了标题上，行内只显示剥掉 remote 与目录后的叶子名 */}
                      <span className="b-name">{leaf.label}</span>
                      <span className="b-flag" />
                    </div>
                  );
                }}
              />
            )}
          </div>
        ))}
      </SectionShell>,
    );
  } else if (!isSvn && q === '') {
    // Q-3：没有远程分支时保留标题 + 空态
    // svn 下整段不推：这条空态说的是「没有配置 remote 或从未 fetch」，对工作副本
    // 是**假消息**（svn 既没有 remote 也没有 fetch）。上面那个 if 已经把「有远端」
    // 挡住，这里必须同样挡住「没有远端」这条 else 分支，否则 svn 下会漏出这张卡。
    sections.push(
      <SectionShell
        key="remote"
        section="remote"
        title="远端"
        icon={<IconCloud />}
        count={0}
        folded={foldedOf('remote', remotes.length)}
        onToggle={() => {
          toggle('remote', remotes.length);
        }}
      >
        <div className="side-empty">
          <span className="b-ico">
            <IconCloud />
          </span>
          没有远程分支（还没有配置 remote 或从未 fetch）
        </div>
      </SectionShell>,
    );
  }

  /*
   * 标签：**始终渲染**（v0.3.2，与贮藏一致）。
   *
   * 原来只在 `tags.length > 0` 时出现 —— 而「一个标签都没有」恰恰是最需要「打一个」
   * 的时候，标题连 `+` 一起消失，等于把入口藏在了「先有标签」之后。
   * 过滤词非空时不渲染：那时用户是在找东西，不是在新建。
   */
  if (tags.length > 0 || q === '') {
    sections.push(
      <SectionShell
        key="tags"
        section="tags"
        title="标签"
        icon={<IconTag />}
        count={tags.length}
        folded={foldedOf('tags', tags.length)}
        onToggle={() => {
          toggle('tags', tags.length);
        }}
        extra={
          /* svn 的标签恒为空（不 `svn list tags/`）：排序与 `+` 都没有对象，整组不渲染 */
          isSvn ? undefined : (
            <span className="side-actions">
              {/* 0 条时随 `+` 一起灰掉、不隐藏（v0.3.2 的口径：常在的入口才有人用） */}
              <SortButton
                mode={tagMode}
                what="标签"
                disabled={tags.length === 0}
                onOpen={(rect) => {
                  setSortMenu({ section: 'tags', rect });
                }}
              />
              <button
                className="add-btn"
                type="button"
                {...tipIcon(
                  headRev === ''
                    ? { title: '新建标签', desc: '当前还没有提交，无处打标签' }
                    : {
                        title: '新建标签',
                        desc: `在当前提交 ${headRev.slice(0, 7)} 上打一个标签`,
                      },
                )}
                disabled={repo === null || headRev === ''}
                onClick={(event) => {
                  event.stopPropagation();
                  setOverlay({
                    kind: 'newTag',
                    rev: headRev,
                    shortHash: headRev.slice(0, 7),
                    branch: currentBranch?.name,
                  });
                }}
              >
                <IconPlus />
              </button>
            </span>
          )
        }
      >
        {tags.length === 0 ? (
          /* 没有 + 就没有「点 + …」：svn 下这句是空指引 */
          <div className="side-empty">
            {isSvn ? '没有标签' : '没有标签 · 点 + 在当前提交上打一个标签'}
          </div>
        ) : (
          tags.map((tag) => {
            const isFiltered = filter !== null && filter.kind === 'tag' && filter.name === tag.name;
            return (
              <div
                key={tag.name}
                className={`tag-row tree-row ${isFiltered ? 'is-filtered' : ''}`}
                style={depthStyle(0)}
                role="button"
                tabIndex={0}
                {...tip(tag.name)}
                // v0.1.6：标签行同样不再联动历史；右键菜单里保留「查看历史」。
                onContextMenu={(event) => {
                  openRefMenu(event, 'tag', tag.name);
                }}
              >
                {/* v0.2.2：行内图标去掉，文字直接落在与分支行同一条文字列上 */}
                <span className="tag-name">{tag.name}</span>
                {isLocalOnly(tag.name) ? (
                  <span className="tag-local" {...tip('远端没有这个标签（还没推送）')}>
                    本地
                  </span>
                ) : null}
                {/*
                  时间排序生效时才显示时间（计划第 14 条 ③）：按时间排完，
                  用户得看得出「为什么是这个顺序」。名称排序时宽度还给标签名。
                */}
                {timeSort ? (
                  <span className="tag-time" {...tip(tag.creatorDate)}>
                    {shortTime(tag.creatorDate)}
                  </span>
                ) : null}
              </div>
            );
          })
        )}
      </SectionShell>,
    );
  }

  // 贮藏：即使 0 条也保留标题 + `+`（Q-3）
  // svn 没有贮藏这个概念：svn 下整段不推（否则是一条永远为 0 的空区）
  if (!isSvn && (stashes.length > 0 || q === '')) {
    sections.push(
      <SectionShell
        key="stash"
        section="stash"
        title="贮藏"
        icon={<IconArchive />}
        count={stashes.length}
        folded={foldedOf('stash', stashes.length)}
        onToggle={() => {
          toggle('stash', stashes.length);
        }}
        extra={
          <span className="side-actions">
            <SortButton
              mode={stashMode}
              what="贮藏"
              disabled={stashes.length === 0}
              onOpen={(rect) => {
                setSortMenu({ section: 'stash', rect });
              }}
            />
            <button
              className="add-btn"
              type="button"
              {...tipIcon(
                totalChanges === 0
                  ? { title: '新建贮藏', desc: '工作区没有改动，没什么可贮藏' }
                  : { title: '新建贮藏', desc: '把当前改动收起来，会先确认' },
              )}
              disabled={repo === null || busyHere || totalChanges === 0}
              onClick={(event) => {
                event.stopPropagation();
                /*
                 * v0.3.2：不再直接 `stashCreate()` —— 贮藏会立刻清空工作区，改动从
                 * 「变更」里消失，先给一步确认（消息可改）比「点了就没了」稳。
                 *
                 * 文案现取现算：它依赖当前分支 / HEAD / 最新提交，而这三样的变化频率
                 * 比侧栏高一个量级 —— 放进 `useAppStore` 订阅会让整个侧栏跟着历史列表重渲。
                 */
                const now = useAppStore.getState();
                const branch = now.branches.local.find((item) => item.isCurrent) ?? null;
                setOverlay({
                  kind: 'newStash',
                  message: defaultStashMessage({
                    branch: branch?.name ?? null,
                    baseHash: branch?.commitHash ?? now.repo?.headHash ?? '',
                    subject: now.log[0]?.msg ?? null,
                  }),
                });
              }}
            >
              <IconPlus />
            </button>
          </span>
        }
      >
        {stashes.length === 0 ? (
          <div className="side-empty">没有贮藏 · 点 + 收纳当前改动</div>
        ) : (
          stashes.map(({ item, index }) => (
            <div
              key={`${item.index}-${item.msg}`}
              className={`stash-row tree-row ${stash === index ? 'is-sel' : ''}`}
              style={depthStyle(0)}
              role="button"
              tabIndex={0}
              {...tip({ title: item.msg, desc: '右键有恢复 / 删除 / 重命名' })}
              onClick={() => {
                void selectStash(stash === index ? null : index);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                setStashMenu({ x: event.clientX, y: event.clientY, index, msg: item.msg });
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  void selectStash(stash === index ? null : index);
                }
              }}
            >
              {/* v0.2.2：贮藏行也去掉了箱子图标，文字与分支名同列 */}
              <span className="s-main">
                <span className="s-msg">{item.msg}</span>
                <span className="s-meta">
                  stash@{item.index} · {item.fileCount} 个文件 · {shortTime(item.ts)}
                </span>
              </span>
            </div>
          ))
        )}
      </SectionShell>,
    );
  }

  return (
    <aside className="sidebar" data-region="C">
      {showFilter ? (
        <div className="side-filter">
          <IconSearch />
          <input
            id="sideFilter"
            type="text"
            value={sideQ}
            placeholder="过滤分支 / 标签 / 贮藏"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setSideQuery(event.target.value);
            }}
          />
          {sideQ === '' ? null : (
            <button
              className="sf-clear"
              type="button"
              /* 纯图标（×）：没有可见文字，必须靠 `tipIcon` 的 `aria-label` 当可访问名
                 （不传第二参时默认取 `spec.title`，与 `tipIcon('清除过滤', '清除过滤')` 等价） */
              {...tipIcon('清除过滤')}
              onClick={() => {
                setSideQuery('');
              }}
            >
              <IconClose />
            </button>
          )}
        </div>
      ) : null}

      <div className="side-scroll">
        {sections.length === 0 ? (
          <div className="side-empty">
            {q === '' ? '这个仓库还没有分支' : `没有匹配「${deferredQ}」的分支 / 标签 / 贮藏`}
          </div>
        ) : (
          sections
        )}
      </div>

      {/* 排序菜单（计划第 14 条）：窄变体，四档 + 当前项 ✓ */}
      {sortMenu === null ? null : (
        <FloatingMenu
          anchor={{ kind: 'rect', rect: sortMenu.rect }}
          // 窄变体：`.menu` 是 264px 起，四档两字词项挂上去太空，也会盖掉半个主区
          className="menu menu-sort"
          width={152}
          items={SORT_MENU_ITEMS.map((item) =>
            item.sep === true
              ? item
              : {
                  ...item,
                  checked:
                    item.key ===
                    (sortMenu.section === 'tags' ? prefs.sort.tags : prefs.sort.stash),
                },
          )}
          onClose={() => {
            setSortMenu(null);
          }}
          onPick={(key) => {
            const section = sortMenu.section;
            setSortMenu(null);
            setPref('sort', { ...prefs.sort, [section]: asSortMode(key) });
          }}
        />
      )}

      {/* v0.6：分支 / 标签的右键菜单（挂在侧栏内，位置用视口坐标） */}
      {menu !== null &&
      menu.kind === 'refCtx' &&
      menu.ref !== undefined &&
      menu.x !== undefined &&
      menu.y !== undefined ? (
        <RefContextMenu
          x={menu.x}
          y={menu.y}
          refKind={menu.ref.kind}
          name={menu.ref.name}
          onClose={() => {
            setMenu(null);
          }}
        />
      ) : null}

      {/*
        贮藏右键菜单（v0.1.6）。取代了原来 hover 才出现的「弹出」按钮：
        贮藏的动作比一个按钮多得多，藏进右键更干净，也不会挤掉文件数/时间那行小字。
        「批量下载文件」没有做 —— 那是导出补丁/文件包的能力，zgit 现在是单文件补丁。
      */}
      {stashMenu === null ? null : (
        <FloatingMenu
          anchor={{ kind: 'point', x: stashMenu.x, y: stashMenu.y }}
          className="menu menu-ctx"
          width={180}
          items={STASH_MENU_ITEMS}
          onClose={() => {
            setStashMenu(null);
          }}
          onPick={(key) => {
            const { index, msg } = stashMenu;
            setStashMenu(null);
            switch (key) {
              case 'apply':
                void stashApply(index);
                return;
              case 'apply-drop':
                void stashPop(index);
                return;
              case 'drop':
                // v0.1.9：原来是 window.confirm —— 原生对话框不跟主题走，还会阻塞渲染线程
                setOverlay({ kind: 'confirmStash', action: 'drop', index });
                return;
              case 'clear':
                setOverlay({ kind: 'confirmStash', action: 'clear' });
                return;
              case 'rename':
                // 预填旧消息，改名后 git 会把这条贮藏移到最前面（弹窗里也说了）
                setOverlay({ kind: 'renameStash', index, message: msg });
                return;
              default:
                return;
            }
          }}
        />
      )}
    </aside>
  );
}
