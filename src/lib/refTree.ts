/**
 * 侧栏的分支名 → 目录树（v0.2.2）。
 *
 * 动机：git 的分支名本身就是路径（`feat/uds-dem-multicast`、`release/2024/01`），
 * 平铺成一行行会把公共前缀重复 N 遍，还把真正区分彼此的后半截挤到省略号里。
 * 参照同类客户端：按 `/` 折成目录，`feat` 只出现一次，子项只显示叶子名。
 *
 * 规则：
 * - 拆分用 `/`，空段丢掉（`a//b` → `a` / `b`，`a/` → `a`）；
 * - **不改顺序**：每个层级按「第一次出现」的顺序排，git 给的是排好序的，所以
 *   目录自然落在它第一个孩子的位置上（不在最后补一排目录）；
 * - **不合并同名**：`feat` 目录和叫 `feat` 的分支可以并存，后者挂在目录的 `self` 上，
 *   渲染时排在该目录孩子的第一位（丢掉它 = 那个分支再也切不过去）；
 * - 单层名字（`main`）直接是叶子，不套目录。
 *
 * 这个模块不碰 React、不碰 store，纯函数，好测。
 */

/** 树上的叶子：一个真实条目（分支 / 标签）。 */
export interface RefLeaf<T> {
  type: 'leaf';
  /** 叶子自身那一段名字（`feat/x` 里是 `x`） */
  label: string;
  /** 完整名字，用作 React key 与「点开谁」的依据 */
  key: string;
  item: T;
}

/** 树上的目录：由名字里的 `/` 折出来，本身没有对应的 git 对象。 */
export interface RefFolder<T> {
  type: 'folder';
  /** 本段名字（`feat/x/y` 里的中间层是 `x`） */
  name: string;
  /** 从根到这里的完整路径，用作 key 与折叠状态 */
  path: string;
  key: string;
  /** 名字恰好等于本目录路径的那个条目（`feat` 分支 + `feat/x` 分支并存时） */
  self: RefLeaf<T> | null;
  children: RefNode<T>[];
}

export type RefNode<T> = RefLeaf<T> | RefFolder<T>;

export interface RefTreeOptions<T> {
  /** 取完整名字（一般就是 `item.name`） */
  nameOf: (item: T) => string;
  /**
   * 叶子显示什么。默认取最后一段（`feat/x` → `x`）；
   * 想显示完整名就传 `nameOf` 自己。
   */
  labelOf?: (item: T, name: string, segment: string) => string;
}

/** 把一组条目折成目录树。 */
export function buildRefTree<T>(
  items: readonly T[],
  { nameOf, labelOf }: RefTreeOptions<T>,
): RefNode<T>[] {
  const roots: RefNode<T>[] = [];

  const makeLeaf = (item: T, name: string, segment: string): RefLeaf<T> => ({
    type: 'leaf',
    label: labelOf === undefined ? segment : labelOf(item, name, segment),
    key: name,
    item,
  });

  for (const item of items) {
    const name = nameOf(item);
    const parts = name.split('/').filter((part) => part !== '');
    // key 用规范化后的路径：`a/` 和 `a` 是同一个 ref，不能一个进目录、一个留在外面
    const norm = parts.join('/');
    if (parts.length <= 1) {
      roots.push(makeLeaf(item, norm === '' ? name : norm, parts[0] ?? name));
      continue;
    }

    let level = roots;
    let path = '';
    // 最后一段是叶子，前面每段都是目录
    for (const segment of parts.slice(0, -1)) {
      path = path === '' ? segment : `${path}/${segment}`;
      let folder = level.find(
        (node): node is RefFolder<T> => node.type === 'folder' && node.name === segment,
      );
      if (folder === undefined) {
        folder = { type: 'folder', name: segment, path, key: `dir:${path}`, self: null, children: [] };
        level.push(folder);
      }
      level = folder.children;
    }
    level.push(makeLeaf(item, norm, parts[parts.length - 1] as string));
  }

  adoptSelfLeaves(roots);
  return roots;
}

/**
 * 把「名字等于同级目录路径」的叶子收进目录的 `self`。
 *
 * 放在建完之后做，是因为插入顺序不影响结果：`feat` 分支可能先于 `feat/x` 出现。
 */
function adoptSelfLeaves<T>(nodes: RefNode<T>[]): void {
  for (const node of nodes) {
    if (node.type === 'folder') {
      adoptSelfLeaves(node.children);
    }
  }
  const folders = new Map<string, RefFolder<T>>();
  for (const node of nodes) {
    if (node.type === 'folder') {
      folders.set(node.path, node);
    }
  }
  if (folders.size === 0) {
    return;
  }
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i];
    if (node === undefined || node.type !== 'leaf') {
      continue;
    }
    const folder = folders.get(node.key);
    if (folder !== undefined) {
      folder.self = node;
      nodes.splice(i, 1);
    }
  }
}

/** 目录里一共有多少个叶子（含 `self` 与所有后代）。折叠时标题右侧要显示条数。 */
export function countLeaves<T>(node: RefNode<T>): number {
  if (node.type === 'leaf') {
    return 1;
  }
  let total = node.self === null ? 0 : 1;
  for (const child of node.children) {
    total += countLeaves(child);
  }
  return total;
}
