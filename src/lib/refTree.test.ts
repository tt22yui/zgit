/**
 * `lib/refTree.ts` 单测：分支名按 `/` 折成目录树（v0.2.2）。
 */
import { describe, expect, it } from 'vitest';

import { buildRefTree, countLeaves, type RefFolder, type RefNode } from './refTree';

const tree = (names: readonly string[]): RefNode<string>[] =>
  buildRefTree(names, { nameOf: (name) => name });

/** 把树压成便于断言的字符串：目录用 `名称/`，叶子用名称，层级用 `>` 连接。 */
function shape(nodes: readonly RefNode<string>[]): string[] {
  const out: string[] = [];
  const walk = (list: readonly RefNode<string>[], prefix: string): void => {
    for (const node of list) {
      if (node.type === 'folder') {
        out.push(`${prefix}${node.name}/`);
        if (node.self !== null) {
          out.push(`${prefix}${node.name}>${node.self.label}`);
        }
        walk(node.children, `${prefix}${node.name}>`);
      } else {
        out.push(`${prefix}${node.label}`);
      }
    }
  };
  walk(nodes, '');
  return out;
}

describe('buildRefTree', () => {
  it('没有斜线的名字保持平铺，不凭空造目录', () => {
    expect(shape(tree(['main', 'zzj', 'zzj2']))).toEqual(['main', 'zzj', 'zzj2']);
  });

  it('同名前缀折成一个目录，叶子只留最后一段', () => {
    expect(shape(tree(['feat/a', 'feat/b', 'main']))).toEqual(['feat/', 'feat>a', 'feat>b', 'main']);
  });

  it('多级路径逐层折开', () => {
    expect(shape(tree(['release/2024/01', 'release/2024/02']))).toEqual([
      'release/',
      'release>2024/',
      'release>2024>01',
      'release>2024>02',
    ]);
  });

  it('顺序按第一次出现，不在末尾另起一排目录', () => {
    // git 是排好序给的（feat/... 在 main 前面），折完目录就该留在原位
    expect(shape(tree(['feat/a', 'main', 'zzz']))).toEqual(['feat/', 'feat>a', 'main', 'zzz']);
    // 反过来给也按给的顺序来，不重新排序
    expect(shape(tree(['main', 'feat/a', 'zzz']))).toEqual(['main', 'feat/', 'feat>a', 'zzz']);
  });

  it('分支名与目录同名时，挂成目录的 self（不丢分支）', () => {
    const nodes = tree(['feat', 'feat/x']);
    expect(shape(nodes)).toEqual(['feat/', 'feat>feat', 'feat>x']);
    const folder = nodes[0] as RefFolder<string>;
    expect(folder.self?.item).toBe('feat');
  });

  it('self 的插入顺序无关（目录可能先建好）', () => {
    const nodes = tree(['feat/x', 'feat']);
    expect(shape(nodes)).toEqual(['feat/', 'feat>feat', 'feat>x']);
  });

  it('空段被丢掉（a//b、a/ 不算两层）', () => {
    expect(shape(tree(['a//b', 'a/']))).toEqual(['a/', 'a>a', 'a>b']);
  });

  it('叶子 key 是完整名字，目录 key 用 dir: 前缀，两者不会撞', () => {
    const nodes = tree(['feat', 'feat/x']);
    const folder = nodes[0] as RefFolder<string>;
    expect(folder.key).toBe('dir:feat');
    expect(folder.children[0]?.key).toBe('feat/x');
    expect(folder.self?.key).toBe('feat');
  });

  it('labelOf 可以改叶子的显示名（远端剥掉 remote 前缀时用得上）', () => {
    const nodes = buildRefTree(['origin/feat/x'], {
      nameOf: (name) => name,
      labelOf: (_item, _name, segment) => segment.toUpperCase(),
    });
    const folder = nodes[0] as RefFolder<string>;
    expect(folder.name).toBe('origin');
    const inner = folder.children[0] as RefFolder<string>;
    expect(inner.children[0]?.type === 'leaf' && inner.children[0].label).toBe('X');
  });
});

describe('countLeaves', () => {
  it('目录条数含 self 与所有后代', () => {
    const nodes = tree(['feat', 'feat/x', 'feat/sub/y', 'main']);
    const folder = nodes[0] as RefFolder<string>;
    expect(countLeaves(folder)).toBe(3);
    expect(countLeaves(nodes[1] as RefNode<string>)).toBe(1);
  });
});
