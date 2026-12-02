/**
 * `lib/align.ts` 单测（v0.3.17 · 计划第 15 条）。
 *
 * 钉的是「块内怎么配对」这件事本身；`parseDiffRows` 的端到端效果在 `diff.test.ts`。
 *
 * 为什么必须有这份文件：jsdom 什么都量不到，而这个模块的每个分支都只有一个可观测结果
 * ——「这行是 mod 还是 del / add」。所以每条用例都要能说清「新语义下这里应该是什么、
 * 为什么这比 zip 更对」，不许写成永真断言。
 *
 * 矩阵（对应方案 §5 的新增用例）：插入型 / 多出的行落在真正的位置 / 无关行不配对 /
 * 护栏一（m×n 超限）/ 护栏二（整块重写）/ 同分优先对角 / 退化输入。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  alignLines,
  exceedsCellBudget,
  lineSimilarity,
  MAX_CELLS,
  REWRITE_RATIO,
  TAU,
  zipAlign,
  type AlignLine,
  type AlignPair,
} from './align';

/** 造一侧：行号从 1 起连续，和 `parseDiffRows` 的口径一致。 */
function side(texts: readonly string[], start = 1): AlignLine[] {
  return texts.map((text, index) => ({ line: start + index, text }));
}

/** 把对齐结果压成 `mod(a|b)` / `del(a)` / `add(b)` 形式，断言时一眼能读。 */
function shape(pairs: readonly AlignPair[]): string[] {
  return pairs.map((pair) => {
    if (pair.type === 'mod') {
      return `mod(${pair.left.text}|${pair.right.text})`;
    }
    return pair.type === 'del' ? `del(${pair.left.text})` : `add(${pair.right.text})`;
  });
}

/** 只取类型序列。 */
function types(pairs: readonly AlignPair[]): string[] {
  return pairs.map((pair) => pair.type);
}

describe('lineSimilarity · 打分（方案 2.2）', () => {
  it('两侧都空 → 1；只有一侧空 → 0（空行只配空行）', () => {
    expect(lineSimilarity('', '')).toBe(1);
    expect(lineSimilarity('   ', '\t')).toBe(1);
    expect(lineSimilarity('', '有内容')).toBe(0);
    expect(lineSimilarity('有内容', '   ')).toBe(0);
  });

  it('长度差超过 max(8, 0.6×长边) → 0（省掉后面的计算）', () => {
    expect(lineSimilarity('short', 'a much much much longer line here')).toBe(0);
  });

  it('短行用字符集 Dice：`旧一` vs `新一` 恰好 0.5，`旧` vs `新` 是 0', () => {
    // 两个 2 字行共享一个「一」：2×1/(2+2) = 0.5 —— 正好踩在阈值上，**会配对**
    expect(lineSimilarity('旧一', '新一')).toBeCloseTo(TAU, 10);
    // 单字行没有共同字符
    expect(lineSimilarity('旧', '新')).toBe(0);
    expect(lineSimilarity('甲', '乙')).toBe(0);
  });

  it('中文用 bigram，不需要分词：`旧的一行` vs `新的一行` ≈ 0.67', () => {
    // 交集 {的一, 一行} → 2×2/(3+3)。这正是 `MODIFY_DIFF` 保持 mod 的依据
    expect(lineSimilarity('旧的一行', '新的一行')).toBeCloseTo(2 / 3, 3);
  });

  it('代码行：改一个字符 ≈ 0.9（bigram + 8 字符前缀加成）', () => {
    expect(lineSimilarity('const a = 1;', 'const a = 2;')).toBeGreaterThan(0.85);
    expect(lineSimilarity('const 相同的很长的标识符名字 = 1;', 'const 相同的很长的标识符名字 = 2;')).toBe(1);
  });

  it('完全无关的行 → 0（不会因为都是字母就凑出分数）', () => {
    expect(lineSimilarity('apple', 'zzzzz')).toBe(0);
    expect(lineSimilarity('abc', 'xyz')).toBe(0);
  });
});

describe('alignLines · 插入型改动（方案 §5 用例 1）', () => {
  /*
   * 这是第 1 节的问题 1：`-` 侧 3 行、`+` 侧 4 行，zip 会得到
   * `mod, mod, mod, add` —— 右栏整体下移一格，三行代码看起来全变了。
   * 相似度对齐必须把多出的那一行**插在它真正的位置**（这里是开头），然后三行照旧配对。
   */
  const dels = [
    'const a = compute(1);',
    'const b = compute(2);',
    'const c = compute(3);',
  ];
  const adds = [
    '// 这一行是新增的说明文字',
    'const a = compute(10);',
    'const b = compute(20);',
    'const c = compute(30);',
  ];

  it('新增行排在最前，其余三行仍是 mod', () => {
    expect(shape(alignLines(side(dels), side(adds)))).toEqual([
      'add(// 这一行是新增的说明文字)',
      'mod(const a = compute(1);|const a = compute(10);)',
      'mod(const b = compute(2);|const b = compute(20);)',
      'mod(const c = compute(3);|const c = compute(30);)',
    ]);
  });

  it('对照：zip 会把它压成 mod, mod, mod, add（下移一格的由来）', () => {
    expect(types(zipAlign(side(dels), side(adds)))).toEqual(['mod', 'mod', 'mod', 'add']);
  });

  it('配对保持保序：左右行号各自严格递增', () => {
    const pairs = alignLines(side(dels), side(adds));
    let lastLeft = 0;
    let lastRight = 0;
    for (const pair of pairs) {
      if (pair.type !== 'add') {
        expect(pair.left.line).toBeGreaterThan(lastLeft);
        lastLeft = pair.left.line;
      }
      if (pair.type !== 'del') {
        expect(pair.right.line).toBeGreaterThan(lastRight);
        lastRight = pair.right.line;
      }
    }
  });
});

describe('alignLines · 多出的行落在真正的位置（方案第 1 节问题 2）', () => {
  it('中间插入一行 → add 出现在中间，不再永远沉到段尾', () => {
    const pairs = alignLines(
      side(['alpha = 1;', 'beta = 2;', 'gamma = 3;']),
      side(['alpha = 1;', '// 中间插入的一行', 'beta = 2;', 'gamma = 3;']),
    );
    expect(types(pairs)).toEqual(['mod', 'add', 'mod', 'mod']);
    expect(shape(pairs)[1]).toBe('add(// 中间插入的一行)');
  });

  it('两侧都多出行时按各自位置插入，不互相挤位', () => {
    const pairs = alignLines(
      side(['alpha = 1;', 'beta = 2;', 'gamma = 3;']),
      side(['alpha = 1;', 'beta = 22;', 'gamma = 3;', 'delta = 4;']),
    );
    // delta 与三行都不像 → 排在最后；beta 仍是配对
    expect(types(pairs)).toEqual(['mod', 'mod', 'mod', 'add']);
    expect(shape(pairs)[3]).toBe('add(delta = 4;)');
  });
});

describe('alignLines · 无关行不配对（方案第 1 节问题 3）', () => {
  it('块里多数行能配上时，那一对无关行留在 del / add，不硬凑 mod', () => {
    const pairs = alignLines(
      side(['one = 1;', 'two = 2;', 'three = 3;', 'WXYZ-QQQ-111']),
      side(['one = 11;', 'two = 22;', 'three = 33;', 'abc-xyz-222']),
    );
    expect(types(pairs)).toEqual(['mod', 'mod', 'mod', 'del', 'add']);
    expect(shape(pairs).slice(3)).toEqual(['del(WXYZ-QQQ-111)', 'add(abc-xyz-222)']);
  });
});

describe('alignLines · 护栏一：m×n 超限退回 zip（方案 2.4）', () => {
  let debug: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // 预期分支只记 debug；这里吞掉输出，同时断言它确实打了（不是静默降级）
    debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => {
    debug.mockRestore();
  });

  it('600×600（360k 格 > 250k）→ 整块按下标配对，并记一条 debug', () => {
    const dels = Array.from({ length: 600 }, (_, index) => `old line ${index}`);
    const adds = Array.from({ length: 600 }, (_, index) => `new line ${index}`);
    expect(dels.length * adds.length).toBeGreaterThan(MAX_CELLS);

    const pairs = alignLines(side(dels), side(adds));
    // zip 的指纹：行数 = max(m,n)，且每行都是 mod（一一对应）
    expect(pairs).toHaveLength(600);
    expect(types(pairs).every((type) => type === 'mod')).toBe(true);
    expect(debug).toHaveBeenCalledTimes(1);
  });

  it('500×500（恰好 250k）不降级，500×501（250 500 格）才降级（`>` 而非 `>=`）', () => {
    expect(exceedsCellBudget(500, 500)).toBe(false);
    expect(exceedsCellBudget(501, 500)).toBe(true);
    expect(exceedsCellBudget(600, 600)).toBe(true);
    expect(exceedsCellBudget(0, 5000)).toBe(false);
  });

  it('没超限时走 DP：200 行逐行相似 → 200 个 mod，不降级、也不误判成整块重写', () => {
    const size = 200;
    const dels = Array.from({ length: size }, (_, index) => `const value${index} = compute(${index});`);
    const adds = Array.from({ length: size }, (_, index) => `const value${index} = compute(${index + 1});`);
    const pairs = alignLines(side(dels), side(adds));
    expect(pairs).toHaveLength(size);
    expect(types(pairs).every((type) => type === 'mod')).toBe(true);
    expect(debug).not.toHaveBeenCalled();
  });

  it('已知局限：`-400 行 +1 行` 这种极度不平衡的块会被护栏判成整块重写（已上报）', () => {
    /*
     * 未配对比例 401/402 ≈ 100% > 60%，于是护栏生效、退回 zip —— 第一行被配成 mod，
     * 真正相似的那一行反而沉在 del 里。行数并不会翻倍（zip 401 行、DP 也是 401 行），
     * 所以这条护栏在这个形状下没有收益。这里把现状钉住，改口径时要连着看这条。
     */
    const dels = Array.from({ length: 400 }, (_, index) => `const value${index} = compute(${index});`);
    const adds = ['const value200 = compute(999);'];
    const pairs = alignLines(side(dels), side(adds));
    expect(types(pairs)).toEqual(['mod', ...Array.from({ length: 399 }, () => 'del')]);
    expect(shape(pairs)[0]).toBe('mod(const value0 = compute(0);|const value200 = compute(999);)');
  });
});

describe('alignLines · 护栏二：整块重写退回 zip（方案 2.5）', () => {
  let debug: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => {
    debug.mockRestore();
  });

  it('全都配不上（4/4 行未配对 > 60%）→ 退回 zip：2 行 mod，而不是 4 行', () => {
    const pairs = alignLines(side(['apple-one', 'banana-two']), side(['zebra-three', 'yak-four']));
    expect(shape(pairs)).toEqual(['mod(apple-one|zebra-three)', 'mod(banana-two|yak-four)']);
    expect(debug).toHaveBeenCalledTimes(1);
  });

  it('边界：未配对恰好 60% 时**不**降级（与 `isDense` 同口径的 `>` 而非 `>=`）', () => {
    const dels = ['same-ish line one', 'WXYZ-QQQ-111'];
    const adds = ['same-ish line one!', 'abc-xyz-222', 'lmn-opq-333'];
    // 3 行未配对 / 5 行总数 = 0.6，不满足 `> REWRITE_RATIO`
    expect(3 / (dels.length + adds.length)).toBeCloseTo(REWRITE_RATIO, 10);
    const pairs = alignLines(side(dels), side(adds));
    expect(types(pairs)).toEqual(['mod', 'del', 'add', 'add']);
    expect(debug).not.toHaveBeenCalled();
  });
});

describe('alignLines · 同分优先对角（方案 2.3）', () => {
  it('行数相等且两两相似 → 全部对角配对，不出现 del / add', () => {
    const pairs = alignLines(
      side(['aa = 1;', 'bb = 2;', 'cc = 3;']),
      side(['aa = 11;', 'bb = 22;', 'cc = 33;']),
    );
    expect(types(pairs)).toEqual(['mod', 'mod', 'mod']);
    expect(shape(pairs)[0]).toBe('mod(aa = 1;|aa = 11;)');
  });

  it('两侧完全相同的行也走对角（不是「先全删再全加」）', () => {
    const pairs = alignLines(side(['x = 1;', 'x = 1;']), side(['x = 1;', 'x = 1;']));
    expect(types(pairs)).toEqual(['mod', 'mod']);
    expect(shape(pairs)[1]).toBe('mod(x = 1;|x = 1;)');
  });
});

describe('alignLines · 退化输入', () => {
  it('两侧都空 → 空结果', () => {
    expect(alignLines([], [])).toEqual([]);
  });

  it('只有旧侧 → 全 del；只有新侧 → 全 add', () => {
    expect(types(alignLines(side(['a', 'b']), []))).toEqual(['del', 'del']);
    expect(types(alignLines([], side(['a', 'b', 'c'])))).toEqual(['add', 'add', 'add']);
  });

  it('单行块（1×1）配成 mod —— 走的是「整块重写」护栏，不是相似度', () => {
    // `旧` vs `新` 的相似度是 0，配对不成立；但 2/2 行未配对 > 60% → 整块重写 → zip → mod。
    // 这正是把「一整行替换」保持在 1 行（而不是 del + add 两行）的原因
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    expect(types(alignLines(side(['旧']), side(['新'])))).toEqual(['mod']);
    expect(debug).toHaveBeenCalledTimes(1);
    debug.mockRestore();
  });
});
