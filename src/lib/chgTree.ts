/**
 * 变更列表的「树 / 平铺」行构建（v0.3.1，纯函数）。
 *
 * 为什么单独成模块：`ChangeList` 里那套虚拟滚动只吃**扁平行数组**
 * （`count` + `index → 行`），所以树必须先在数据层拍平；而「单链压缩」「聚合
 * `+N/-M`」「折叠」这三件事都是纯计算，抽出来就能单测，不必挂 jsdom 画 DOM。
 *
 * 三个刻意规则：
 * 1. **平铺模式原样透传**：`tree === false` 时按调用方给的顺序出 `file` 行、
 *    `depth = 0` —— 「未暂存」框里冲突文件置顶的排序不能因为这次改动丢掉；
 * 2. **单链压缩**：`a/b/c` 三层只有一个子目录、且中间层没有文件时，合成一行
 *    `a/b/c`。仓库里 `packages/foo/src/...` 这种长前缀不压缩的话，树里全是
 *    「只有一个孩子」的目录行，比平铺还费地方；
 * 3. **目录在前、文件在后**（各自 `localeCompare`）：和资源管理器一致，
 *    用户扫目录比扫文件名快；
 * 4. **树顶有一条根行**（v0.9，参照同类客户端）：仓库文件夹名当 `depth = 0`，其余整体
 *    下移一级 —— 没有它，第一层目录会顶到最左边，看不出「这些相对谁」。
 *
 * 冲突（`status === 'U'`）行**不进树**：那是「需要你处理」的东西，必须置顶平铺；
 * 由调用方先挑出来单独渲染（见 `ChangeList`）。
 */
import type { FileChange } from './types';

/**
 * 树视图「根行」的哨兵路径（v0.9 参照同类客户端的变更树）。
 *
 * 根行代表仓库文件夹本身，没有真实路径。为什么哨兵取**空串**：目录路径由
 * [`childDir`] 逐段拼出来，而 `path.split('/')` 已经滤掉空段，所以任何真实目录的
 * `path` 都不可能为空 —— `''` 在这里是**唯一**且不会歧义的值，折叠状态表
 * （`chgCollapsed`）直接把它当作普通 key 记账即可（折叠根 == 折叠全部）。
 */
export const CHG_ROOT_PATH = '';

/** 树 / 平铺模式下的一行（虚拟滚动只认这两种）。 */
export type ChgRow =
  | { kind: 'file'; key: string; path: string; depth: number; change: FileChange }
  | {
      kind: 'dir';
      key: string;
      /** 目录路径（折叠状态按它记；也用作 key）；根行是 [`CHG_ROOT_PATH`] */
      path: string;
      /** 显示名：单链压缩后可能是 `a/b/c`；根行是仓库文件夹名 */
      name: string;
      depth: number;
      /** 子树里的文件数（不含目录本身） */
      count: number;
      /**
       * 子树里**已知**新增行数之和；`null` = 一个已知值都没有。
       *
       * 与 `partial` 一起表达 [`statParts`] 的四态：
       * `null` → `+?`、`partial` → `+N?`、正常 → `+N`、0 → 空串。
       */
      add: number | null;
      /** 子树里**已知**删除行数之和；语义同 `add` */
      del: number | null;
      /** 子树里存在取不到行数的文件（二进制 / 超限 / 未算完） */
      partial: boolean;
      /**
       * 是不是树顶那条「仓库文件夹」行（`depth === 0`、`path === CHG_ROOT_PATH`）。
       *
       * 单独一个布尔而不是让渲染侧去比 `path === ''`：哨兵值只应该出现在
       * 这个模块里，`ChangeList` 不该知道它的字面量。
       */
      isRoot?: boolean;
    };

/** 树节点（只在本模块内用）。 */
interface DirNode {
  name: string;
  path: string;
  dirs: Map<string, DirNode>;
  files: FileChange[];
}

/** 建一个空目录节点。 */
function makeDir(name: string, path: string): DirNode {
  return { name, path, dirs: new Map(), files: [] };
}

/** 取（必要时新建）子目录节点。 */
function childDir(parent: DirNode, name: string): DirNode {
  const existing = parent.dirs.get(name);
  if (existing !== undefined) {
    return existing;
  }
  const created = makeDir(name, parent.path === '' ? name : `${parent.path}/${name}`);
  parent.dirs.set(name, created);
  return created;
}

/** 子树聚合：文件数 + 已知行数和 + 是否有未知行数。 */
function aggregate(node: DirNode): { count: number; add: number | null; del: number | null; partial: boolean } {
  let count = 0;
  let add = 0;
  let del = 0;
  let addKnown = false;
  let delKnown = false;
  let partial = false;

  const visit = (current: DirNode): void => {
    for (const file of current.files) {
      count += 1;
      if (file.add === null) {
        partial = true;
      } else {
        addKnown = true;
        add += file.add;
      }
      if (file.del === null) {
        partial = true;
      } else {
        delKnown = true;
        del += file.del;
      }
    }
    for (const dir of current.dirs.values()) {
      visit(dir);
    }
  };
  visit(node);

  return {
    count,
    add: addKnown ? add : null,
    del: delKnown ? del : null,
    partial,
  };
}

/** 文件行按路径排序（同一目录下按文件名，等价于整个路径的字典序）。 */
function byPath(left: FileChange, right: FileChange): number {
  return left.path.localeCompare(right.path);
}

/** 递归产出目录行 + 文件行。 */
function walk(node: DirNode, depth: number, collapsed: readonly string[], out: ChgRow[]): void {
  const dirs = [...node.dirs.values()].sort((left, right) => left.name.localeCompare(right.name));
  for (const dir of dirs) {
    // 单链压缩：没有直属文件、且只有一个子目录 → 名字接起来
    let visible = dir;
    let label = dir.name;
    while (visible.files.length === 0 && visible.dirs.size === 1) {
      const only = [...visible.dirs.values()][0];
      if (only === undefined) {
        break;
      }
      label = `${label}/${only.name}`;
      visible = only;
    }

    const stat = aggregate(visible);
    out.push({
      kind: 'dir',
      key: `d:${visible.path}`,
      path: visible.path,
      name: label,
      depth,
      count: stat.count,
      add: stat.add,
      del: stat.del,
      partial: stat.partial,
    });
    // 折叠：只留目录行本身（子树整棵不出现，也不占虚拟高度）
    if (collapsed.includes(visible.path)) {
      continue;
    }
    walk(visible, depth + 1, collapsed, out);
  }

  for (const change of [...node.files].sort(byPath)) {
    out.push({
      kind: 'file',
      key: `${change.staged ? 's' : 'u'}-${change.path}`,
      path: change.path,
      depth,
      change,
    });
  }
}

/**
 * 把一框文件列表拍平成可渲染的行数组。
 *
 * @param files 该框的文件（**不含**冲突行；调用方先挑出去平铺）
 * @param collapsed 已折叠的目录路径（仅 `tree === true` 时生效；含
 *   [`CHG_ROOT_PATH`] 表示连根一起折叠 == 整棵树收起）
 * @param tree `false` = 平铺（原样透传），`true` = 树视图
 * @param rootLabel 仓库文件夹名；**非空**时树顶多一行 `isRoot` 根行（`depth = 0`），
 *   其余目录 / 文件整体下移一级（`depth + 1`）。空串 = 不画根行（没有仓库信息时）
 */
export function buildChgRows(
  files: FileChange[],
  collapsed: readonly string[],
  tree: boolean,
  rootLabel = '',
): ChgRow[] {
  if (!tree) {
    return files.map((change) => ({
      kind: 'file',
      key: `${change.staged ? 's' : 'u'}-${change.path}`,
      path: change.path,
      depth: 0,
      change,
    }));
  }

  // 空列表不产生幽灵根行：调用方那边本来就会渲染空态文案
  if (files.length === 0) {
    return [];
  }

  const root = makeDir('', '');
  for (const file of files) {
    const segments = file.path.split('/').filter((segment) => segment !== '');
    if (segments.length === 0) {
      // 空路径只可能来自脏数据：塞在根下当文件行，别把它悄悄吞掉
      root.files.push(file);
      continue;
    }
    let node = root;
    for (let index = 0; index < segments.length - 1; index += 1) {
      node = childDir(node, segments[index] as string);
    }
    node.files.push(file);
  }

  const rows: ChgRow[] = [];
  let topDepth = 0;
  if (rootLabel !== '') {
    const rootStat = aggregate(root);
    rows.push({
      kind: 'dir',
      key: `d:${CHG_ROOT_PATH}`,
      path: CHG_ROOT_PATH,
      name: rootLabel,
      depth: 0,
      count: rootStat.count,
      add: rootStat.add,
      del: rootStat.del,
      partial: rootStat.partial,
      isRoot: true,
    });
    // 折叠根 == 整棵树收起（根行自己留着，用户得能点回来）
    if (collapsed.includes(CHG_ROOT_PATH)) {
      return rows;
    }
    topDepth = 1;
  }

  walk(root, topDepth, collapsed, rows);
  return rows;
}

/**
 * 目录行的 `+N/-M` 文案（[`statParts`] 的四态）。
 *
 * 单独导出是因为 `partial` 这个信号只有这里知道怎么用：
 * 「有未知项但还有已知和」要渲染成 `+12?`，而不是 `+12` 也不是 `+?`。
 */
export function dirStatText(row: Extract<ChgRow, { kind: 'dir' }>): { add: string; del: string } {
  const format = (value: number | null, sign: '+' | '-'): string => {
    if (value === null) {
      // 一个已知值都没有 → 完全未知
      return `${sign}?`;
    }
    if (row.partial) {
      // 部分已知（子树里有二进制 / 行数还没算完）→ `+12?`；连 0 都没数出来就是 `+?`
      return value > 0 ? `${sign}${value}?` : `${sign}?`;
    }
    // 0 不渲染（与 `statParts` 一致：`+0` 会被读成「没有新增」这种错信息）
    return value > 0 ? `${sign}${value}` : '';
  };
  return { add: format(row.add, '+'), del: format(row.del, '-') };
}
