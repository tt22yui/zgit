/**
 * `withGroups`：菜单分组的唯一入口（v0.3.17，计划第 8 条）。
 *
 * 八个右键菜单现在都只声明「组」（`[[组一…], [组二…]]`），分隔线由这里生成。
 * 所以这条纯函数的四条性质就是**全站分隔线正确性**的地基：
 *
 * 1. 组间各插一条，首尾绝不插；
 * 2. 空组整组消失（条件项被过滤后组里可能一个不剩，不能让线跑到首/尾）；
 * 3. 只有一组时不插线（`DetailFileContextMenu` 那种两项菜单）；
 * 4. 生成的分隔线 key 唯一且不与真实菜单项撞（撞了 React 会少渲染一条线）。
 */
import { describe, expect, it } from 'vitest';

import { withGroups, type MenuItem } from '../FloatingMenu';

/** 造一个可点的普通菜单项。 */
function item(key: string): MenuItem {
  return { key, label: key };
}

/** 摊平结果 → 便于比对的字符串序列（分隔线记成 `---`）。 */
function shape(items: MenuItem[]): string[] {
  return items.map((node) => (node.sep === true ? '---' : node.key));
}

describe('withGroups', () => {
  it('组间各插一条分隔线，首尾都不插', () => {
    expect(shape(withGroups([[item('a'), item('b')], [item('c')], [item('d')]]))).toEqual([
      'a',
      'b',
      '---',
      'c',
      '---',
      'd',
    ]);
  });

  it('空组整组消失：中间 / 队首 / 队尾都不会留下孤零零的线', () => {
    expect(shape(withGroups([[item('a')], [], [item('b')]]))).toEqual(['a', '---', 'b']);
    expect(shape(withGroups([[], [item('a')], [item('b')]]))).toEqual(['a', '---', 'b']);
    expect(shape(withGroups([[item('a')], [item('b')], []]))).toEqual(['a', '---', 'b']);
    // 全空 → 空菜单（不会渲染一个只有线的壳）
    expect(withGroups([[], []])).toEqual([]);
    expect(withGroups([])).toEqual([]);
  });

  it('只有一组时不插线（两项菜单不该被一条线劈开）', () => {
    expect(shape(withGroups([[item('reveal'), item('open-file')]]))).toEqual([
      'reveal',
      'open-file',
    ]);
  });

  it('分隔线的 key 同级唯一，且不与真实菜单项撞', () => {
    /*
     * 真实菜单项的 key 全是「手写语义名」：`ignore` / `delete-tag` /
     * `ignore-ext:.ts` / `group:前端` / `copy:origin` …，没有任何一条以 `__` 开头；
     * `withGroups` 生成的线一律 `__group-sep-N`，两套命名空间天然错开。
     * 这里用一轮真实 key 复核唯一性（撞了 React 会少渲染一条线，肉眼很难发现）。
     */
    const real = ['ignore', 'delete-tag', 'ignore-ext:.ts', 'group:前端', 'copy:origin'];
    const items = withGroups([real.map(item), [item('close')], [item('remove')]]);
    const keys = items.map((node) => node.key);
    expect(new Set(keys).size).toBe(keys.length);
    // 分隔线本身不带 label（渲染层只画一条 1px 线）
    for (const node of items) {
      if (node.sep === true) {
        expect(node.label).toBe('');
        expect(node.key.startsWith('__group-sep-')).toBe(true);
      }
    }
  });
});
