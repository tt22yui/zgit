/**
 * `lib/wordDiff.ts` 单测（v0.3.17 · 计划第 16 条 · 方案 v1）。
 *
 * 钉的是「哪几个字符该亮」。这个模块的输出只影响观感，所以要靠断言把每条边界写清楚：
 * 宁可在用例里啰嗦，也别让人下次调阈值时只能靠肉眼。
 *
 * 覆盖：纯前后缀相同 / 前缀相同后缀也相同 / 中文无空格 / 只有空白变化 / 一边为空 /
 * 短行跳过 / 边界回退到标识符边界 / 超长行不切 / 拼接恒等于原文。
 */
import { describe, expect, it } from 'vitest';

import { MAX_LINE, segmentsText, splitChanged, type WordSegment } from './wordDiff';

/** 只取「亮了哪几个字符」，断言时一眼能读。 */
function changed(segments: readonly WordSegment[]): string[] {
  return segments.filter((segment) => segment.changed).map((segment) => segment.text);
}

/** 拍平成 `前缀[变化]后缀` 的形状。 */
function shape(segments: readonly WordSegment[]): string {
  return segments
    .map((segment) => (segment.changed ? `[${segment.text}]` : segment.text))
    .join('');
}

describe('splitChanged · 常规前后缀', () => {
  it('前缀相同、后缀也相同：只亮中间那段', () => {
    const diff = splitChanged('const a = 1;', 'const a = 2;');
    expect(diff.left).toEqual([
      { text: 'const a = ', changed: false },
      { text: '1', changed: true },
      { text: ';', changed: false },
    ]);
    expect(changed(diff.right)).toEqual(['2']);
  });

  it('只有前缀相同（尾部整体改了）：亮到行尾', () => {
    // 后缀只剩末尾的 `)`，所以「变化段」一直亮到倒数第一个字符
    const diff = splitChanged('return foo(x)', 'return bar(y)');
    expect(shape(diff.left)).toBe('return [foo(x])');
    expect(shape(diff.right)).toBe('return [bar(y])');
  });

  it('只有后缀相同（头部整体改了）', () => {
    // 公共后缀是 `a();`（4 个字里 3 个相同），前缀一个字符都不剩
    const diff = splitChanged('alpha();', 'beta();');
    // `alph|a` 会切在标识符 `alpha` 中间 → 向外扩到整个标识符
    expect(shape(diff.left)).toBe('[alpha]();');
    expect(shape(diff.right)).toBe('[beta]();');
  });

  it('两行完全相同 → 不切分（相同行本来就是 same，这里只是防御）', () => {
    const diff = splitChanged('same line', 'same line');
    expect(diff.left).toEqual([{ text: 'same line', changed: false }]);
    expect(diff.right).toEqual([{ text: 'same line', changed: false }]);
  });
});

describe('splitChanged · 中文（无空格语言）', () => {
  it('逐字高亮，不需要分词：`旧的一行` → `新的一行` 只亮首字', () => {
    const diff = splitChanged('旧的一行', '新的一行');
    expect(shape(diff.left)).toBe('[旧]的一行');
    expect(shape(diff.right)).toBe('[新]的一行');
  });

  it('中文长句里只改中间几个字 → 只亮那几个字', () => {
    const diff = splitChanged('这是第一段说明文字', '这是第二段说明文字');
    expect(shape(diff.left)).toBe('这是第[一]段说明文字');
    expect(shape(diff.right)).toBe('这是第[二]段说明文字');
  });
});

describe('splitChanged · 空白与短行', () => {
  it('只有空白变化：插入的那个空格亮，另一侧没有可亮的东西', () => {
    const diff = splitChanged('a = 1', 'a  = 1');
    // 左行只是「少一个空格」，没有任何字符被替换 → 左行不产生变化段
    expect(diff.left).toEqual([{ text: 'a = 1', changed: false }]);
    // 右行多出来的那个空格被点亮 —— 有底色才看得见「空白也算改动」
    // 被点亮的就是多出来的那个空格，后面的 `= 1` 仍是原文
    expect(shape(diff.right)).toBe('a [ ]= 1');
  });

  it('短行且没有任何公共头尾 → 不切分（整行都在变，包一层等于整行染色）', () => {
    for (const [left, right] of [
      ['旧', '新'],
      ['旧一', '新二'],
      ['abc', 'xyz'],
      ['1', '2'],
    ] as const) {
      expect(splitChanged(left, right).left, `${left} / ${right}`).toEqual([
        { text: left, changed: false },
      ]);
    }
  });

  it('短行但有公共后缀 → 仍然切（`旧一` / `新一` 只亮首字）', () => {
    const diff = splitChanged('旧一', '新一');
    expect(shape(diff.left)).toBe('[旧]一');
    expect(shape(diff.right)).toBe('[新]一');
  });
});

describe('splitChanged · 一边为空', () => {
  it('左侧为空 → 左侧没有片段，右侧整行不亮（不切分）', () => {
    const diff = splitChanged('', 'abc');
    expect(diff.left).toEqual([]);
    expect(diff.right).toEqual([{ text: 'abc', changed: false }]);
  });

  it('两侧都空 → 两侧都是空数组，不抛错', () => {
    expect(splitChanged('', '')).toEqual({ left: [], right: [] });
  });
});

describe('splitChanged · 边界回退到标识符边界', () => {
  it('切点落在标识符中间 → 向外扩到整个 token（`bar` / `baz` 整段亮）', () => {
    // 极大前缀是 `foo(ba`，会把 `bar` / `baz` 从中间切开
    const diff = splitChanged('foo(bar)', 'foo(baz)');
    expect(shape(diff.left)).toBe('foo([bar])');
    expect(shape(diff.right)).toBe('foo([baz])');
  });

  it('整个标识符都变了 → 不切分（回退到 token 边界后没有上下文可留）', () => {
    // `getUserName` / `getUserId` 的 token 边界只有 0 与行尾：回退即整行都在变，
    // 再包一层等于整行染色，所以直接不切 —— 这是「不回退就会从中间切断标识符」的代价
    const diff = splitChanged('getUserName', 'getUserId');
    expect(diff.left).toEqual([{ text: 'getUserName', changed: false }]);
    expect(diff.right).toEqual([{ text: 'getUserId', changed: false }]);
  });

  it('中文不做标识符回退（一字一 token）：切点落在中文之间不再外扩', () => {
    const diff = splitChanged('名字叫张三', '名字叫李四');
    expect(shape(diff.left)).toBe('名字叫[张三]');
    expect(shape(diff.right)).toBe('名字叫[李四]');
  });
});

describe('splitChanged · 超长行', () => {
  it(`${MAX_LINE} 字符以内照常切分`, () => {
    // 用「y␣」铺长度：末尾保持一个非标识符字符，切点才不会触发 token 回退
    const head = 'y '.repeat(997);
    expect(head.length + 1).toBeLessThanOrEqual(MAX_LINE);
    const diff = splitChanged(`${head}a`, `${head}b`);
    expect(changed(diff.left)).toEqual(['a']);
    expect(changed(diff.right)).toEqual(['b']);
  });

  it('超过阈值直接不切（压缩后的 JS / base64 没有「词」可言）', () => {
    const long = 'y '.repeat(Math.ceil((MAX_LINE + 1) / 2));
    const diff = splitChanged(`${long}a`, `${long}b`);
    expect(diff.left).toEqual([{ text: `${long}a`, changed: false }]);
    expect(diff.right).toEqual([{ text: `${long}b`, changed: false }]);
  });
});

describe('splitChanged · 不变量', () => {
  const pairs: Array<[string, string]> = [
    ['const a = 1;', 'const a = 2;'],
    ['旧的一行', '新的一行'],
    ['a = 1', 'a  = 1'],
    ['', 'abc'],
    ['旧', '新'],
    ['foo(bar)', 'foo(baz)'],
    ['getUserName', 'getUserId'],
    ['', ''],
    ['\tindented();', '        indented();'],
  ];

  it('两侧拼回去恒等于原文（高亮不能改文本，否则复制 / 读屏都错）', () => {
    for (const [left, right] of pairs) {
      const diff = splitChanged(left, right);
      expect(segmentsText(diff.left), `左：${left}`).toBe(left);
      expect(segmentsText(diff.right), `右：${right}`).toBe(right);
    }
  });

  it('每侧最多 3 段（前缀 / 变化 / 后缀），且空段不产出', () => {
    for (const [left, right] of pairs) {
      const diff = splitChanged(left, right);
      expect(diff.left.length).toBeLessThanOrEqual(3);
      expect(diff.right.length).toBeLessThanOrEqual(3);
      for (const segment of [...diff.left, ...diff.right]) {
        expect(segment.text).not.toBe('');
      }
    }
  });
});
