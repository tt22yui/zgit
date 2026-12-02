import { describe, expect, it } from 'vitest';

import { parseBlocks, replaceRange } from './conflict';

/**
 * 与 Rust 侧 `conflict::parse_blocks` 的用例**一一对应**：
 * 两份实现必须对同一段文本切出同样的块，否则前端算的区间会和后端写盘的内容错位。
 */
describe('parseBlocks', () => {
  it('切出两方冲突的块，区间正好覆盖整段标记', () => {
    const text = 'a\n<<<<<<< HEAD\nx\ny\n=======\nz\n>>>>>>> feat\nb\n';
    const blocks = parseBlocks(text);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.ours).toEqual(['x', 'y']);
    expect(blocks[0]?.theirs).toEqual(['z']);
    expect(blocks[0]?.base).toBeNull();
    expect(text.slice(blocks[0]!.start, blocks[0]!.end)).toBe(
      '<<<<<<< HEAD\nx\ny\n=======\nz\n>>>>>>> feat',
    );
    expect(blocks[0]?.oursStart).toBe(3);
    expect(blocks[0]?.theirsStart).toBe(6);
  });

  it('认得 diff3 的 base 段', () => {
    const text = '<<<<<<< HEAD\na\n||||||| base\nb\n=======\nc\n>>>>>>> other\n';
    const blocks = parseBlocks(text);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.base).toEqual(['b']);
    expect(blocks[0]?.ours).toEqual(['a']);
    expect(blocks[0]?.theirs).toEqual(['c']);
  });

  it('正文里提到 <<<<<<< 不算冲突（只认行首）', () => {
    expect(parseBlocks('用 <<<<<<< 表示开始\n')).toHaveLength(0);
    expect(parseBlocks('a\nb\nc\n')).toHaveLength(0);
  });

  it('多个块按顺序给出', () => {
    const text =
      '<<<<<<< A\na\n=======\nb\n>>>>>>> B\nmid\n<<<<<<< A\nc\n=======\nd\n>>>>>>> B\n';
    const blocks = parseBlocks(text);
    expect(blocks.map((b) => b.ours)).toEqual([['a'], ['c']]);
    expect(blocks[0]!.end).toBeLessThan(blocks[1]!.start);
  });

  /*
   * CRLF 文件（Windows 上的 C 头文件、从别的系统拷来的源码）必须照样切出块。
   *
   * 之前的实现拿 `row.text` 直接做精确比较，`'=======\r' !== '======='`，
   * 状态机永远进不了「远端」那一段 → 标记明明在、块却是 0 个，界面退化成一整篇
   * 带标记的文本，块级动作全部消失。这条用例就是钉这个的。
   */
  it('CRLF 文件同样能切出块，且两侧内容不含 \\r', () => {
    const text = 'a\r\n<<<<<<< HEAD\r\nx\r\ny\r\n=======\r\nz\r\n>>>>>>> feat\r\nb\r\n';
    const blocks = parseBlocks(text);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.ours).toEqual(['x', 'y']);
    expect(blocks[0]?.theirs).toEqual(['z']);
    // 区间要覆盖到 `>>>>>>>` 行尾的 \r，但不能吃掉换行
    expect(text.slice(blocks[0]!.start, blocks[0]!.end)).toBe(
      '<<<<<<< HEAD\r\nx\r\ny\r\n=======\r\nz\r\n>>>>>>> feat\r',
    );
  });

  it('CRLF 文件替换后不残留 \\r（区间与内容口径一致）', () => {
    const text = 'head\r\n<<<<<<< A\r\na\r\n=======\r\nb\r\n>>>>>>> B\r\ntail\r\n';
    const [block] = parseBlocks(text);
    const next = replaceRange(text, block!.start, block!.end, 'a');
    expect(next).toBe('head\r\na\ntail\r\n');
    expect(next).not.toContain('\r\r');
  });
});

describe('replaceRange', () => {
  it('只替换给定区间，前后文本一字不动', () => {
    const text = 'head\n<<<<<<< A\na\n=======\nb\n>>>>>>> B\ntail\n';
    const [block] = parseBlocks(text);
    const next = replaceRange(text, block!.start, block!.end, 'a');
    expect(next).toBe('head\na\ntail\n');
    // 替换后不再是冲突块
    expect(parseBlocks(next)).toHaveLength(0);
  });
});
