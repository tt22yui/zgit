/**
 * 变更列表「树 / 平铺」行构建（v0.3.1，纯函数）。
 *
 * 五件事：平铺顺序、单链压缩、目录在前文件在后、聚合 `+N/-M` 的四态、折叠、
 * 以及空列表。全部不碰 DOM。
 */
import { describe, expect, it } from 'vitest';

import { buildChgRows, CHG_ROOT_PATH, dirStatText, type ChgRow } from './chgTree';
import type { FileChange } from './types';

/** 造一个文件行（`add`/`del` 传 `null` 表示「取不到行数」）。 */
function file(
  path: string,
  options: { staged?: boolean; add?: number | null; del?: number | null } = {},
): FileChange {
  return {
    path,
    origPath: null,
    status: 'M',
    add: options.add === undefined ? 1 : options.add,
    del: options.del === undefined ? 0 : options.del,
    binary: false,
    staged: options.staged ?? false,
  };
}

/** 只取行上的关键信息，方便断言（也顺带钉住字段名）。 */
function shape(rows: ChgRow[]): string[] {
  return rows.map((row) =>
    row.kind === 'dir' ? `d ${row.depth} ${row.name} (${row.count})` : `f ${row.depth} ${row.path}`,
  );
}

describe('buildChgRows · 平铺', () => {
  it('tree=false → 按传入顺序逐行输出，depth 都是 0', () => {
    const files = [file('b.txt'), file('a/z.txt'), file('a.txt')];
    const rows = buildChgRows(files, [], false);
    expect(shape(rows)).toEqual(['f 0 b.txt', 'f 0 a/z.txt', 'f 0 a.txt']);
  });

  it('tree=false 时 collapsed 完全不生效', () => {
    const rows = buildChgRows([file('a/b.txt')], ['a'], false);
    expect(rows).toHaveLength(1);
  });
});

describe('buildChgRows · 树', () => {
  it('目录在前、文件在后；同层按 localeCompare 排', () => {
    const files = [file('zzz.txt'), file('src/b.ts'), file('aaa.txt'), file('src/a.ts')];
    const rows = buildChgRows(files, [], true);
    expect(shape(rows)).toEqual([
      'd 0 src (2)',
      'f 1 src/a.ts',
      'f 1 src/b.ts',
      'f 0 aaa.txt',
      'f 0 zzz.txt',
    ]);
  });
  it('单链压缩：中间层没有文件时合成一行 a/b/c', () => {
    const rows = buildChgRows([file('packages/foo/src/deep/x.ts')], [], true);
    expect(shape(rows)).toEqual(['d 0 packages/foo/src/deep (1)', 'f 1 packages/foo/src/deep/x.ts']);
    const dir = rows[0] as Extract<ChgRow, { kind: 'dir' }>;
    expect(dir.path).toBe('packages/foo/src/deep');
  });

  it('中间层有文件时不压缩（否则那个文件就没地方放了）', () => {
    const rows = buildChgRows([file('a/mid.txt'), file('a/b/deep.txt')], [], true);
    expect(shape(rows)).toEqual(['d 0 a (2)', 'd 1 b (1)', 'f 2 a/b/deep.txt', 'f 1 a/mid.txt']);
  });

  it('折叠：目录行还在，子树整棵消失', () => {
    const files = [file('a/x.txt'), file('a/y.txt'), file('b.txt')];
    const open = buildChgRows(files, [], true);
    expect(shape(open)).toEqual(['d 0 a (2)', 'f 1 a/x.txt', 'f 1 a/y.txt', 'f 0 b.txt']);

    const folded = buildChgRows(files, ['a'], true);
    expect(shape(folded)).toEqual(['d 0 a (2)', 'f 0 b.txt']);
  });

  it('空列表 → 空行数组（不产生幽灵目录行）', () => {
    expect(buildChgRows([], [], true)).toEqual([]);
    expect(buildChgRows([], ['a'], true)).toEqual([]);
  });

  it('根级文件与目录混排：目录先出', () => {
    const rows = buildChgRows([file('readme.md'), file('src/a.ts')], [], true);
    expect(shape(rows)).toEqual(['d 0 src (1)', 'f 1 src/a.ts', 'f 0 readme.md']);
  });
});

describe('目录行的聚合统计', () => {
  it('count / add / del 是整棵子树的合计', () => {
    const rows = buildChgRows(
      [
        file('src/a.ts', { add: 3, del: 1 }),
        file('src/deep/b.ts', { add: 5, del: 2 }),
      ],
      [],
      true,
    );
    const dir = rows[0] as Extract<ChgRow, { kind: 'dir' }>;
    expect(dir.count).toBe(2);
    expect(dir.add).toBe(8);
    expect(dir.del).toBe(3);
    expect(dir.partial).toBe(false);
    expect(dirStatText(dir)).toEqual({ add: '+8', del: '-3' });
  });

  it('有取不到行数的文件 → partial，渲染成 +N? / -M?', () => {
    const rows = buildChgRows(
      [file('src/a.ts', { add: 3, del: 1 }), file('src/bin.dat', { add: null, del: null })],
      [],
      true,
    );
    const dir = rows[0] as Extract<ChgRow, { kind: 'dir' }>;
    expect(dir.partial).toBe(true);
    expect(dirStatText(dir)).toEqual({ add: '+3?', del: '-1?' });
  });

  it('全部取不到 → +? / -?（与 statParts 同口径）', () => {
    const rows = buildChgRows([file('src/bin.dat', { add: null, del: null })], [], true);
    const dir = rows[0] as Extract<ChgRow, { kind: 'dir' }>;
    expect(dir.add).toBeNull();
    expect(dir.del).toBeNull();
    expect(dirStatText(dir)).toEqual({ add: '+?', del: '-?' });
  });

  it('已知值为 0 → 不渲染 +0（那是错信息）', () => {
    const rows = buildChgRows([file('src/a.ts', { add: 0, del: 0 })], [], true);
    const dir = rows[0] as Extract<ChgRow, { kind: 'dir' }>;
    expect(dirStatText(dir)).toEqual({ add: '', del: '' });
  });
});

describe('行 key 的稳定性', () => {
  it('文件行 key 带暂存侧前缀（同一个路径在两个框里不冲突）', () => {
    const unstaged = buildChgRows([file('a.txt', { staged: false })], [], false)[0];
    const staged = buildChgRows([file('a.txt', { staged: true })], [], false)[0];
    expect(unstaged?.key).toBe('u-a.txt');
    expect(staged?.key).toBe('s-a.txt');
  });

  it('目录行 key 用**可见行**的完整路径（压缩后是 a/b，不是 a）', () => {
    const rows = buildChgRows([file('a/b/c.txt')], [], true);
    const dir = rows[0] as Extract<ChgRow, { kind: 'dir' }>;
    expect(dir.name).toBe('a/b');
    expect(dir.key).toBe('d:a/b');
    expect(dir.path).toBe('a/b');
  });
});

describe('根行（v0.9，参照同类客户端）', () => {
  it('rootLabel 非空 → 树顶多一行 depth 0，其余整体下移一级', () => {
    const rows = buildChgRows([file('a/x.txt'), file('b.txt')], [], true, 'zgit');
    expect(shape(rows)).toEqual(['d 0 zgit (2)', 'd 1 a (1)', 'f 2 a/x.txt', 'f 1 b.txt']);
    const root = rows[0] as Extract<ChgRow, { kind: 'dir' }>;
    expect(root.isRoot).toBe(true);
    expect(root.path).toBe(CHG_ROOT_PATH);
    expect(root.key).toBe(`d:${CHG_ROOT_PATH}`);
    // 下面几行都不是根行
    expect(rows.slice(1).every((row) => row.kind === 'file' || row.isRoot === undefined)).toBe(true);
  });

  it('rootLabel 为空 → 不画根行（没有仓库信息时的老口径）', () => {
    const rows = buildChgRows([file('a/x.txt')], [], true);
    expect(shape(rows)).toEqual(['d 0 a (1)', 'f 1 a/x.txt']);
    expect((rows[0] as Extract<ChgRow, { kind: 'dir' }>).isRoot).toBeUndefined();
  });

  it('平铺模式永远没有根行（即使传了 rootLabel）', () => {
    const rows = buildChgRows([file('a/x.txt')], [], false, 'zgit');
    expect(shape(rows)).toEqual(['f 0 a/x.txt']);
  });

  it('根行的聚合统计是整棵树（count / add / del / partial）', () => {
    const rows = buildChgRows(
      [file('a/x.ts', { add: 3, del: 1 }), file('b/y.dat', { add: null, del: null })],
      [],
      true,
      'zgit',
    );
    const root = rows[0] as Extract<ChgRow, { kind: 'dir' }>;
    expect(root.count).toBe(2);
    expect(root.add).toBe(3);
    expect(root.del).toBe(1);
    expect(root.partial).toBe(true);
    expect(dirStatText(root)).toEqual({ add: '+3?', del: '-1?' });
  });

  it('折叠根 == 折叠全部：只剩根行自己（哨兵 CHG_ROOT_PATH）', () => {
    const files = [file('a/x.txt'), file('b/y.txt')];
    const rows = buildChgRows(files, [CHG_ROOT_PATH], true, 'zgit');
    expect(shape(rows)).toEqual(['d 0 zgit (2)']);
  });

  it('空列表不产生幽灵根行', () => {
    expect(buildChgRows([], [], true, 'zgit')).toEqual([]);
  });
});
